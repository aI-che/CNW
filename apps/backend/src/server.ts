import fs from 'node:fs';
import path from 'node:path';
import cors from '@fastify/cors';
import websocket from '@fastify/websocket';
import Fastify, { type FastifyInstance } from 'fastify';
import {
  createSignedPacket,
  decodePacket,
  DEFAULT_MAX_FUTURE_SKEW_MS,
  DEFAULT_MAX_PAST_AGE_MS,
  DEFAULT_PRIORITY_BY_TYPE,
  DEFAULT_TTL,
  deriveShortNodeId,
  encodePayload,
  generateKeyPair,
  hashContact,
  hexToBytes,
  isValidHex,
  isValidUuid,
  MAX_TTL,
  PACKET_TYPE_CODE,
  PROTOCOL_MAGIC,
  PROTOCOL_VERSION,
  PUBKEY_BYTES,
  SIGNATURE_SIZE,
  verifyPacketSignature,
  type AckPayload,
  type KeyPair,
  type MeshPacket,
  type SafePayload,
  type SosPayload,
  type Urgency,
} from '@cnw/protocol';
import { buildSignedPacketsFromCsv, exportEventsToCsv } from './csv.js';
import { BackendDatabase } from './db.js';
import { RelativeNotificationService } from './notify.js';
import type {
  DemoEmitBody,
  EventMeta,
  GatewayUploadBody,
  GatewayUploadResponse,
  RejectedPacket,
  StoredEvent,
} from './types.js';
import { WsBroadcastHub } from './wsHub.js';

export interface BuildServerOptions {
  dbPath?: string;
  logger?: boolean;
  serverKeyPair?: KeyPair;
  maxFutureSkewMs?: number;
  maxPastAgeMs?: number;
  now?: () => number;
  webhookUrl?: string;
  telegramBotToken?: string;
  telegramChatId?: string;
  telegramApiBaseUrl?: string;
  hatayCsvPath?: string;
}

interface ParsedPacketResult {
  ok: true;
  packet: MeshPacket;
}

interface ParsedPacketError {
  ok: false;
  packetId?: string;
  reason: string;
  detail?: string;
}

function decodeStringFrame(raw: string): MeshPacket {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error('Empty binary frame string');
  }

  // Prefer hex when it is valid even-length hex starting with magic "CM" (0x43 0x4d)
  if (isValidHex(trimmed) && trimmed.toLowerCase().startsWith('434d')) {
    return decodePacket(hexToBytes(trimmed));
  }

  // Fallback to base64
  const buf = Buffer.from(trimmed, 'base64');
  if (
    buf.length < 2 ||
    buf[0] !== PROTOCOL_MAGIC[0] ||
    buf[1] !== PROTOCOL_MAGIC[1]
  ) {
    throw new Error('Frame is neither valid CNW hex nor valid CNW base64');
  }
  return decodePacket(new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength));
}

function validateAndParsePacket(
  raw: unknown,
  nowMs: number,
  maxFutureSkewMs: number,
  maxPastAgeMs: number,
): ParsedPacketResult | ParsedPacketError {
  let packet: MeshPacket;

  if (typeof raw === 'string') {
    try {
      packet = decodeStringFrame(raw);
    } catch (err) {
      return {
        ok: false,
        reason: 'invalid_binary_frame',
        detail: err instanceof Error ? err.message : String(err),
      };
    }
  } else if (raw && typeof raw === 'object') {
    packet = raw as MeshPacket;
  } else {
    return {
      ok: false,
      reason: 'invalid_format',
      detail: 'Packet must be a MeshPacket object or hex/base64 binary string',
    };
  }

  const maybeId = typeof packet.packetId === 'string' ? packet.packetId : undefined;

  if (packet.version !== PROTOCOL_VERSION) {
    return { ok: false, packetId: maybeId, reason: 'unsupported_version' };
  }
  if (typeof packet.packetId !== 'string' || !isValidUuid(packet.packetId)) {
    return { ok: false, packetId: maybeId, reason: 'invalid_format', detail: 'Invalid packetId UUID' };
  }
  if (typeof packet.type !== 'string' || PACKET_TYPE_CODE[packet.type] === undefined) {
    return { ok: false, packetId: packet.packetId, reason: 'invalid_format', detail: 'Invalid packet type' };
  }
  if (
    packet.priority !== 0 &&
    packet.priority !== 1 &&
    packet.priority !== 2 &&
    packet.priority !== 3
  ) {
    return { ok: false, packetId: packet.packetId, reason: 'invalid_format', detail: 'Invalid priority' };
  }
  if (
    typeof packet.ttl !== 'number' ||
    !Number.isInteger(packet.ttl) ||
    packet.ttl < 0 ||
    packet.ttl > MAX_TTL
  ) {
    return { ok: false, packetId: packet.packetId, reason: 'invalid_ttl' };
  }
  if (
    typeof packet.hopCount !== 'number' ||
    !Number.isInteger(packet.hopCount) ||
    packet.hopCount < 0 ||
    packet.hopCount > 255
  ) {
    return { ok: false, packetId: packet.packetId, reason: 'invalid_format', detail: 'Invalid hopCount' };
  }
  if (
    typeof packet.createdAt !== 'number' ||
    !Number.isSafeInteger(packet.createdAt) ||
    packet.createdAt < 0
  ) {
    return { ok: false, packetId: packet.packetId, reason: 'invalid_format', detail: 'Invalid createdAt' };
  }
  if (packet.createdAt > nowMs + maxFutureSkewMs) {
    return { ok: false, packetId: packet.packetId, reason: 'future_timestamp' };
  }
  if (packet.createdAt < nowMs - maxPastAgeMs) {
    return { ok: false, packetId: packet.packetId, reason: 'expired_timestamp' };
  }
  if (!isValidHex(packet.senderPubKey, PUBKEY_BYTES)) {
    return { ok: false, packetId: packet.packetId, reason: 'invalid_format', detail: 'Invalid senderPubKey' };
  }
  if (!isValidHex(packet.signature, SIGNATURE_SIZE)) {
    return { ok: false, packetId: packet.packetId, reason: 'invalid_format', detail: 'Invalid signature hex' };
  }

  try {
    encodePayload(packet.type, packet.payload);
  } catch (err) {
    return {
      ok: false,
      packetId: packet.packetId,
      reason: 'invalid_payload',
      detail: err instanceof Error ? err.message : String(err),
    };
  }

  if (!verifyPacketSignature(packet)) {
    return { ok: false, packetId: packet.packetId, reason: 'invalid_signature' };
  }

  return { ok: true, packet };
}

function clampUrgency(val: unknown): Urgency {
  if (val === 1 || val === 2 || val === 3) return val;
  return 1;
}

function normalizeContactHashes(hashes: string[] | undefined): string[] {
  if (!Array.isArray(hashes) || hashes.length === 0) {
    return [hashContact('demo@example.org')];
  }
  const out: string[] = [];
  for (const h of hashes) {
    const trimmed = typeof h === 'string' ? h.trim() : '';
    if (!trimmed) continue;
    if (isValidHex(trimmed, 8)) {
      out.push(trimmed.toLowerCase());
    } else {
      out.push(hashContact(trimmed));
    }
  }
  return out;
}

function resolveHatayCsvPath(customPath?: string): string {
  const candidates = [
    customPath,
    path.resolve(process.cwd(), 'data/hatay-disaster-feed.csv'),
    path.resolve(process.cwd(), '../../data/hatay-disaster-feed.csv'),
    path.resolve(import.meta.dirname, '../../../data/hatay-disaster-feed.csv'),
  ].filter((p): p is string => Boolean(p));

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return candidates[0]!;
}

export async function buildServer(opts: BuildServerOptions = {}): Promise<FastifyInstance> {
  const db = new BackendDatabase(opts.dbPath);
  const wsHub = new WsBroadcastHub();
  const serverKeyPair = opts.serverKeyPair ?? generateKeyPair();
  const maxFutureSkewMs = opts.maxFutureSkewMs ?? DEFAULT_MAX_FUTURE_SKEW_MS;
  const maxPastAgeMs = opts.maxPastAgeMs ?? DEFAULT_MAX_PAST_AGE_MS;
  const now = opts.now ?? (() => Date.now());

  const app = Fastify({
    logger: opts.logger ?? false,
  });

  // Accept raw text/csv and text/plain bodies for POST /api/v1/import/csv
  app.addContentTypeParser(
    ['text/csv', 'text/plain'],
    { parseAs: 'string' },
    (_req, body, done) => {
      done(null, typeof body === 'string' ? body : body.toString('utf8'));
    },
  );

  const notificationService = new RelativeNotificationService(db, app.log, {
    webhookUrl: opts.webhookUrl,
    telegramBotToken: opts.telegramBotToken,
    telegramChatId: opts.telegramChatId,
    telegramApiBaseUrl: opts.telegramApiBaseUrl,
  });

  await app.register(cors, {
    origin: true,
    methods: ['GET', 'POST', 'OPTIONS'],
  });
  await app.register(websocket);

  function ingestValidatedPacket(
    packet: MeshPacket,
    gatewayId: string,
    receivedAt: number,
    meta?: EventMeta,
  ): {
    isDuplicate: boolean;
    event: StoredEvent;
    ack?: MeshPacket<AckPayload>;
  } {
    const { isDuplicate, event } = db.insertEventOrDuplicate(
      packet,
      gatewayId,
      receivedAt,
      meta,
    );

    if (isDuplicate) {
      wsHub.broadcast('packet:duplicate', {
        packetId: packet.packetId,
        gatewayId,
        hopCount: packet.hopCount,
        receivedAt,
        duplicateCount: event.duplicateCount,
        altGateways: event.altGateways,
      });

      let ack: MeshPacket<AckPayload> | undefined;
      if (packet.type === 'SOS' || packet.type === 'SAFE') {
        ack = createSignedPacket<AckPayload>(
          {
            type: 'ACK',
            payload: {
              ackPacketId: packet.packetId,
              gatewayId,
              receivedAt,
            },
            createdAt: receivedAt,
          },
          serverKeyPair,
        );
      }

      return { isDuplicate: true, event, ack };
    }

    // First arrival
    let enrichedEvent = event;
    let ack: MeshPacket<AckPayload> | undefined;

    if (packet.type === 'SOS' || packet.type === 'SAFE') {
      const notifications = notificationService.notifyForFirstArrival(packet, receivedAt);
      ack = createSignedPacket<AckPayload>(
        {
          type: 'ACK',
          payload: {
            ackPacketId: packet.packetId,
            gatewayId,
            receivedAt,
          },
          createdAt: receivedAt,
        },
        serverKeyPair,
      );

      db.markAck(packet.packetId, receivedAt);
      enrichedEvent = {
        ...event,
        ackReceived: true,
        ackAt: receivedAt,
        notificationsSent: notifications.length,
        notificationStatus: notifications.length > 0 ? 'sent' : 'none',
      };

      wsHub.broadcast('packet:new', enrichedEvent);
      wsHub.broadcast('ack:new', ack);
    } else if (packet.type === 'BEACON') {
      wsHub.broadcast('packet:new', enrichedEvent);
    } else if (packet.type === 'ACK') {
      const ackPayload = packet.payload as AckPayload;
      db.markAck(ackPayload.ackPacketId, ackPayload.receivedAt);
      wsHub.broadcast('ack:new', packet);
    }

    return { isDuplicate: false, event: enrichedEvent, ack };
  }

  function importCsvContent(csvText: string): StoredEvent[] {
    const nowMs = now();
    const items = buildSignedPacketsFromCsv(csvText, nowMs);
    const importedEvents: StoredEvent[] = [];

    for (let i = 0; i < items.length; i++) {
      const item = items[i]!;
      const res = ingestValidatedPacket(item.packet, item.gatewayId, nowMs + i, item.meta);
      importedEvents.push(res.event);
    }

    return importedEvents;
  }

  // Health endpoint
  app.get('/api/v1/health', async () => {
    return {
      status: 'ok',
      uptime: Number(process.uptime().toFixed(2)),
      serverPubKey: serverKeyPair.publicKey,
      wsClients: wsHub.clientCount,
      stats: db.getStats(),
    };
  });

  // Gateway batch packet upload
  app.post<{ Body: GatewayUploadBody }>('/api/v1/gateway/packets', async (req, reply) => {
    const body = req.body;
    if (!body || typeof body !== 'object') {
      return reply.code(400).send({ error: 'Request body must be a JSON object' });
    }
    const gatewayId =
      typeof body.gatewayId === 'string' && body.gatewayId.trim().length > 0
        ? body.gatewayId.trim()
        : '';
    if (!gatewayId) {
      return reply.code(400).send({ error: 'gatewayId is required' });
    }
    if (!Array.isArray(body.packets)) {
      return reply.code(400).send({ error: 'packets must be an array' });
    }

    const accepted: string[] = [];
    const duplicates: string[] = [];
    const rejected: RejectedPacket[] = [];
    const acks: Array<MeshPacket<AckPayload>> = [];
    const nowMs = now();

    for (let i = 0; i < body.packets.length; i++) {
      const rawPacket = body.packets[i];
      const parsed = validateAndParsePacket(rawPacket, nowMs, maxFutureSkewMs, maxPastAgeMs);
      if (!parsed.ok) {
        rejected.push({
          index: i,
          ...(parsed.packetId ? { packetId: parsed.packetId } : {}),
          reason: parsed.reason,
          ...(parsed.detail ? { detail: parsed.detail } : {}),
        });
        continue;
      }

      const result = ingestValidatedPacket(parsed.packet, gatewayId, nowMs);
      if (result.isDuplicate) {
        duplicates.push(parsed.packet.packetId);
      } else {
        accepted.push(parsed.packet.packetId);
      }
      if (result.ack) {
        acks.push(result.ack);
      }
    }

    const response: GatewayUploadResponse = {
      gatewayId,
      accepted,
      duplicates,
      rejected,
      acks,
    };

    return reply.code(200).send(response);
  });

  // Demo packet emitter — creates a real signed packet via @cnw/protocol and runs full ingest pipeline
  app.post<{ Body: DemoEmitBody }>('/api/v1/demo/emit', async (req, reply) => {
    const body = req.body ?? {};
    const type: 'SOS' | 'SAFE' = body.type === 'SAFE' ? 'SAFE' : 'SOS';
    const gatewayId =
      typeof body.gatewayId === 'string' && body.gatewayId.trim().length > 0
        ? body.gatewayId.trim()
        : 'GW-DEMO-01';

    const lat =
      typeof body.lat === 'number' && Number.isFinite(body.lat)
        ? body.lat
        : 41.0082 + (Math.random() - 0.5) * 0.02;
    const lng =
      typeof body.lng === 'number' && Number.isFinite(body.lng)
        ? body.lng
        : 28.9784 + (Math.random() - 0.5) * 0.02;
    const accuracyM =
      typeof body.accuracyM === 'number' && Number.isFinite(body.accuracyM)
        ? Math.max(0, Math.min(65535, Math.round(body.accuracyM)))
        : 12;
    const batteryPct =
      typeof body.batteryPct === 'number' && Number.isFinite(body.batteryPct)
        ? Math.max(0, Math.min(100, Math.round(body.batteryPct)))
        : 48;
    const hopCount =
      typeof body.hopCount === 'number' && Number.isInteger(body.hopCount)
        ? Math.max(0, Math.min(14, body.hopCount))
        : 2;
    const ttl = Math.max(1, DEFAULT_TTL - hopCount);
    const contactHashes = normalizeContactHashes(body.contactHashes);

    const senderKeyPair = generateKeyPair();
    const nowMs = now();
    const createdAt = Math.max(0, nowMs - hopCount * 450);

    const trace =
      Array.isArray(body.trace) && body.trace.length > 0
        ? body.trace.filter((t): t is string => typeof t === 'string' && t.trim().length > 0)
        : Array.from({ length: hopCount }, () => deriveShortNodeId(generateKeyPair().publicKey));

    let packet: MeshPacket;
    if (type === 'SOS') {
      const payload: SosPayload = {
        lat,
        lng,
        accuracyM,
        batteryPct,
        urgency: clampUrgency(body.urgency),
        ...(typeof body.peopleCount === 'number' && Number.isFinite(body.peopleCount)
          ? { peopleCount: Math.max(1, Math.min(255, Math.round(body.peopleCount))) }
          : { peopleCount: 2 }),
        note:
          typeof body.note === 'string' && body.note.trim().length > 0
            ? body.note.trim().slice(0, 70)
            : 'Demo SOS: Acil yardim gerekiyor',
        contactHashes,
      };
      packet = createSignedPacket<SosPayload>(
        {
          type: 'SOS',
          priority: DEFAULT_PRIORITY_BY_TYPE.SOS,
          ttl,
          hopCount,
          createdAt,
          payload,
          trace,
        },
        senderKeyPair,
      );
    } else {
      const payload: SafePayload = {
        lat,
        lng,
        accuracyM,
        batteryPct,
        note:
          typeof body.note === 'string' && body.note.trim().length > 0
            ? body.note.trim().slice(0, 70)
            : 'Demo Guvendeyim: Durumum iyi',
        contactHashes,
      };
      packet = createSignedPacket<SafePayload>(
        {
          type: 'SAFE',
          priority: DEFAULT_PRIORITY_BY_TYPE.SAFE,
          ttl,
          hopCount,
          createdAt,
          payload,
          trace,
        },
        senderKeyPair,
      );
    }

    const result = ingestValidatedPacket(packet, gatewayId, nowMs);
    return reply.code(201).send({
      event: result.event,
      packet,
      ack: result.ack,
    });
  });

  // Import disaster CSV (accepts `{ csv: string }` JSON or raw `text/csv` body)
  app.post('/api/v1/import/csv', async (req, reply) => {
    let csvText = '';
    if (typeof req.body === 'string') {
      csvText = req.body;
    } else if (
      req.body &&
      typeof req.body === 'object' &&
      'csv' in req.body &&
      typeof (req.body as { csv: unknown }).csv === 'string'
    ) {
      csvText = (req.body as { csv: string }).csv;
    }

    if (!csvText.trim()) {
      return reply.code(400).send({ error: 'CSV content is required (raw text/csv or { csv })' });
    }

    const events = importCsvContent(csvText);
    return reply.code(201).send({
      imported: events.length,
      events,
    });
  });

  // Load built-in Hatay/Antakya disaster CSV dataset
  app.post('/api/v1/demo/load-hatay', async (_req, reply) => {
    const csvPath = resolveHatayCsvPath(opts.hatayCsvPath);
    if (!fs.existsSync(csvPath)) {
      return reply.code(404).send({ error: `Hatay CSV file not found at ${csvPath}` });
    }
    const csvText = fs.readFileSync(csvPath, 'utf8');
    const events = importCsvContent(csvText);
    return reply.code(201).send({
      imported: events.length,
      events,
    });
  });

  // Export stored events in the 11-column Turkish CSV schema
  app.get('/api/v1/export/csv', async (_req, reply) => {
    const events = db.listEvents({ limit: 1000 });
    const csv = exportEventsToCsv(events, now());
    return reply
      .code(200)
      .header('Content-Type', 'text/csv; charset=utf-8')
      .header('Content-Disposition', 'attachment; filename="cnw-disaster-feed.csv"')
      .send(csv);
  });

  // List stored events
  app.get<{ Querystring: { type?: string; limit?: string } }>(
    '/api/v1/events',
    async (req) => {
      const rawType = req.query.type?.trim().toUpperCase();
      const type =
        rawType === 'SOS' || rawType === 'SAFE' || rawType === 'GATEWAY'
          ? rawType
          : undefined;
      const parsedLimit = req.query.limit ? Number.parseInt(req.query.limit, 10) : undefined;
      const limit =
        parsedLimit !== undefined && Number.isFinite(parsedLimit) && parsedLimit > 0
          ? parsedLimit
          : 200;

      const events = db.listEvents({ type, limit });
      const stats = db.getStats();
      return { events, stats };
    },
  );

  // List recent notifications
  app.get<{ Querystring: { limit?: string } }>('/api/v1/notifications', async (req) => {
    const parsedLimit = req.query.limit ? Number.parseInt(req.query.limit, 10) : undefined;
    const limit =
      parsedLimit !== undefined && Number.isFinite(parsedLimit) && parsedLimit > 0
        ? parsedLimit
        : 100;
    const notifications = db.listNotifications(limit);
    return { notifications, total: notifications.length };
  });

  // Connectivity test for configured Telegram Bot / Webhook channels
  app.post<{ Body: { message?: string } }>('/api/v1/notifications/test', async (req) => {
    const result = await notificationService.sendTestNotification(req.body?.message);
    return { ok: true, result };
  });

  // WebSocket live event stream
  app.get('/ws/events', { websocket: true }, (socket) => {
    wsHub.addClient(socket);
    socket.on('close', () => {
      wsHub.removeClient(socket);
    });
    socket.on('error', () => {
      wsHub.removeClient(socket);
    });
  });

  app.addHook('onClose', async () => {
    wsHub.closeAll();
    db.close();
  });

  return app;
}
