import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type {
  BeaconPayload,
  MeshPacket,
  PacketPayload,
  PacketType,
  Priority,
  SafePayload,
  SosPayload,
  Urgency,
} from '@cnw/protocol';
import type {
  EventMeta,
  EventNotificationStatus,
  EventStats,
  NodeRole,
  NotificationChannel,
  NotificationDeliveryStatus,
  NotificationRecord,
  SightingRecord,
  StoredEvent,
} from './types.js';

interface EventRow {
  packet_id: string;
  type: string;
  priority: number;
  ttl: number;
  hop_count: number;
  created_at: number;
  received_at: number;
  sender_pub_key: string;
  signature: string;
  gateway_id: string;
  lat: number | null;
  lng: number | null;
  accuracy_m: number | null;
  battery_pct: number | null;
  urgency: number | null;
  people_count: number | null;
  note: string | null;
  contact_hashes_json: string;
  trace_json: string;
  payload_json: string;
  alt_gateways_json: string;
  duplicate_count: number;
  ack_received: number;
  ack_at: number | null;
  notifications_sent: number;
  notification_status: string;
  meta_json?: string | null;
}

interface SightingRow {
  id: number;
  packet_id: string;
  gateway_id: string;
  hop_count: number;
  ttl: number;
  trace_json: string;
  is_duplicate: number;
  received_at: number;
}

interface NotificationRow {
  id: number;
  packet_id: string;
  event_type: string;
  contact_hash: string;
  channel: string;
  status: string;
  message: string;
  created_at: number;
}

function safeParseJson<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function inferNodeRole(type: string, meta: EventMeta): NodeRole | undefined {
  if (meta.nodeRole === 'SOS' || meta.nodeRole === 'SAFE' || meta.nodeRole === 'GATEWAY') {
    return meta.nodeRole;
  }
  if (type === 'SOS') return 'SOS';
  if (type === 'SAFE') return 'SAFE';
  if (type === 'BEACON') return 'GATEWAY';
  return undefined;
}

function rowToEvent(row: EventRow): StoredEvent {
  const meta = safeParseJson<EventMeta>(row.meta_json, {});
  const nodeRole = inferNodeRole(row.type, meta);

  return {
    packetId: row.packet_id,
    type: row.type as PacketType,
    priority: row.priority as Priority,
    ttl: row.ttl,
    hopCount: row.hop_count,
    createdAt: row.created_at,
    receivedAt: row.received_at,
    senderPubKey: row.sender_pub_key,
    signature: row.signature,
    gatewayId: row.gateway_id,
    lat: row.lat,
    lng: row.lng,
    accuracyM: row.accuracy_m,
    batteryPct: row.battery_pct,
    urgency: row.urgency !== null ? (row.urgency as Urgency) : undefined,
    peopleCount: row.people_count !== null ? row.people_count : undefined,
    note: row.note ?? meta.noteOverride ?? undefined,
    contactHashes: safeParseJson<string[]>(row.contact_hashes_json, []),
    trace: safeParseJson<string[]>(row.trace_json, []),
    payload: safeParseJson<PacketPayload>(row.payload_json, {} as PacketPayload),
    altGateways: safeParseJson<string[]>(row.alt_gateways_json, []),
    duplicateCount: row.duplicate_count,
    ackReceived: row.ack_received === 1,
    ackAt: row.ack_at ?? undefined,
    notificationsSent: row.notifications_sent,
    notificationStatus: (row.notification_status as EventNotificationStatus) || 'none',
    ...(meta.displayId ? { displayId: meta.displayId } : {}),
    ...(meta.category ? { category: meta.category } : {}),
    ...(meta.statusLabel ? { statusLabel: meta.statusLabel } : {}),
    ...(meta.locationName ? { locationName: meta.locationName } : {}),
    ...(meta.distanceLabel ? { distanceLabel: meta.distanceLabel } : {}),
    ...(meta.rssiDbm !== undefined ? { rssiDbm: meta.rssiDbm } : {}),
    ...(meta.priorityLabel ? { priorityLabel: meta.priorityLabel } : {}),
    ...(nodeRole ? { nodeRole } : {}),
  };
}

function rowToSighting(row: SightingRow): SightingRecord {
  return {
    id: row.id,
    packetId: row.packet_id,
    gatewayId: row.gateway_id,
    hopCount: row.hop_count,
    ttl: row.ttl,
    trace: safeParseJson<string[]>(row.trace_json, []),
    isDuplicate: row.is_duplicate === 1,
    receivedAt: row.received_at,
  };
}

function rowToNotification(row: NotificationRow): NotificationRecord {
  return {
    id: row.id,
    packetId: row.packet_id,
    eventType: row.event_type as 'SOS' | 'SAFE',
    contactHash: row.contact_hash,
    channel: row.channel as NotificationChannel,
    status: row.status as NotificationDeliveryStatus,
    message: row.message,
    createdAt: row.created_at,
  };
}

function extractPayloadColumns(packet: MeshPacket, meta?: EventMeta): {
  lat: number | null;
  lng: number | null;
  accuracyM: number | null;
  batteryPct: number | null;
  urgency: number | null;
  peopleCount: number | null;
  note: string | null;
  contactHashes: string[];
} {
  if (packet.type === 'SOS') {
    const p = packet.payload as SosPayload;
    return {
      lat: p.lat ?? null,
      lng: p.lng ?? null,
      accuracyM: p.accuracyM ?? null,
      batteryPct: p.batteryPct ?? null,
      urgency: p.urgency ?? null,
      peopleCount: p.peopleCount ?? null,
      note: p.note ?? meta?.noteOverride ?? null,
      contactHashes: p.contactHashes ?? [],
    };
  }
  if (packet.type === 'SAFE') {
    const p = packet.payload as SafePayload;
    return {
      lat: p.lat ?? null,
      lng: p.lng ?? null,
      accuracyM: p.accuracyM ?? null,
      batteryPct: p.batteryPct ?? null,
      urgency: null,
      peopleCount: null,
      note: p.note ?? meta?.noteOverride ?? null,
      contactHashes: p.contactHashes ?? [],
    };
  }
  if (packet.type === 'BEACON') {
    const p = packet.payload as BeaconPayload;
    return {
      lat: p.lat ?? null,
      lng: p.lng ?? null,
      accuracyM: null,
      batteryPct: p.batteryPct ?? null,
      urgency: null,
      peopleCount: null,
      note: meta?.noteOverride ?? null,
      contactHashes: [],
    };
  }
  return {
    lat: null,
    lng: null,
    accuracyM: null,
    batteryPct: null,
    urgency: null,
    peopleCount: null,
    note: meta?.noteOverride ?? null,
    contactHashes: [],
  };
}

export interface InsertEventResult {
  isDuplicate: boolean;
  event: StoredEvent;
  sighting: SightingRecord;
}

export interface InsertNotificationInput {
  packetId: string;
  eventType: 'SOS' | 'SAFE';
  contactHash: string;
  channel: NotificationChannel;
  status: NotificationDeliveryStatus;
  message: string;
  createdAt: number;
}

export class BackendDatabase {
  private readonly db: DatabaseSync;
  public readonly dbPath: string;

  constructor(dbPath?: string) {
    const resolvedPath = dbPath ?? process.env.CNW_DB_PATH ?? './data/cnw.sqlite';
    this.dbPath = resolvedPath;

    if (resolvedPath !== ':memory:') {
      const dir = path.dirname(path.resolve(resolvedPath));
      fs.mkdirSync(dir, { recursive: true });
    }

    this.db = new DatabaseSync(resolvedPath);
    if (resolvedPath !== ':memory:') {
      this.db.exec('PRAGMA journal_mode = WAL;');
    }
    this.db.exec('PRAGMA foreign_keys = ON;');
    this.initSchema();
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS events (
        packet_id TEXT PRIMARY KEY,
        type TEXT NOT NULL,
        priority INTEGER NOT NULL,
        ttl INTEGER NOT NULL,
        hop_count INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        received_at INTEGER NOT NULL,
        sender_pub_key TEXT NOT NULL,
        signature TEXT NOT NULL,
        gateway_id TEXT NOT NULL,
        lat REAL,
        lng REAL,
        accuracy_m INTEGER,
        battery_pct INTEGER,
        urgency INTEGER,
        people_count INTEGER,
        note TEXT,
        contact_hashes_json TEXT NOT NULL DEFAULT '[]',
        trace_json TEXT NOT NULL DEFAULT '[]',
        payload_json TEXT NOT NULL DEFAULT '{}',
        alt_gateways_json TEXT NOT NULL DEFAULT '[]',
        duplicate_count INTEGER NOT NULL DEFAULT 0,
        ack_received INTEGER NOT NULL DEFAULT 0,
        ack_at INTEGER,
        notifications_sent INTEGER NOT NULL DEFAULT 0,
        notification_status TEXT NOT NULL DEFAULT 'none',
        meta_json TEXT NOT NULL DEFAULT '{}'
      );

      CREATE INDEX IF NOT EXISTS idx_events_type_received
        ON events (type, received_at DESC);

      CREATE INDEX IF NOT EXISTS idx_events_received
        ON events (received_at DESC);

      CREATE TABLE IF NOT EXISTS sightings (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        packet_id TEXT NOT NULL,
        gateway_id TEXT NOT NULL,
        hop_count INTEGER NOT NULL,
        ttl INTEGER NOT NULL,
        trace_json TEXT NOT NULL DEFAULT '[]',
        is_duplicate INTEGER NOT NULL DEFAULT 0,
        received_at INTEGER NOT NULL,
        FOREIGN KEY (packet_id) REFERENCES events(packet_id) ON DELETE CASCADE
      );

      CREATE INDEX IF NOT EXISTS idx_sightings_packet
        ON sightings (packet_id);

      CREATE TABLE IF NOT EXISTS notifications (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        packet_id TEXT NOT NULL,
        event_type TEXT NOT NULL,
        contact_hash TEXT NOT NULL,
        channel TEXT NOT NULL,
        status TEXT NOT NULL,
        message TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        FOREIGN KEY (packet_id) REFERENCES events(packet_id) ON DELETE CASCADE
      );

      CREATE INDEX IF NOT EXISTS idx_notifications_packet
        ON notifications (packet_id);

      CREATE INDEX IF NOT EXISTS idx_notifications_created
        ON notifications (created_at DESC, id DESC);
    `);

    // Graceful migration for pre-existing SQLite databases lacking meta_json
    const columns = this.db
      .prepare('PRAGMA table_info(events)')
      .all() as unknown as Array<{ name: string }>;
    if (!columns.some((col) => col.name === 'meta_json')) {
      this.db.exec(`ALTER TABLE events ADD COLUMN meta_json TEXT NOT NULL DEFAULT '{}';`);
    }
  }

  /**
   * Inserts a validated MeshPacket idempotently by packet_id.
   * First arrival inserts into `events` + `sightings` (is_duplicate=0).
   * Subsequent arrivals record an alternate sighting (is_duplicate=1) and increment duplicate_count.
   */
  public insertEventOrDuplicate(
    packet: MeshPacket,
    gatewayId: string,
    receivedAt: number,
    meta?: EventMeta,
  ): InsertEventResult {
    const existingRow = this.db
      .prepare('SELECT * FROM events WHERE packet_id = ?')
      .get(packet.packetId) as EventRow | undefined;

    const traceJson = JSON.stringify(packet.trace ?? []);

    if (existingRow) {
      const existing = rowToEvent(existingRow);
      const altGateways = [...existing.altGateways];
      if (
        gatewayId &&
        gatewayId !== existing.gatewayId &&
        !altGateways.includes(gatewayId)
      ) {
        altGateways.push(gatewayId);
      }

      const nextDupCount = existing.duplicateCount + 1;
      this.db
        .prepare(
          `UPDATE events
           SET duplicate_count = ?, alt_gateways_json = ?
           WHERE packet_id = ?`,
        )
        .run(nextDupCount, JSON.stringify(altGateways), packet.packetId);

      const sightingInfo = this.db
        .prepare(
          `INSERT INTO sightings (packet_id, gateway_id, hop_count, ttl, trace_json, is_duplicate, received_at)
           VALUES (?, ?, ?, ?, ?, 1, ?)`,
        )
        .run(
          packet.packetId,
          gatewayId,
          packet.hopCount,
          packet.ttl,
          traceJson,
          receivedAt,
        );

      const updatedEvent: StoredEvent = {
        ...existing,
        duplicateCount: nextDupCount,
        altGateways,
      };

      return {
        isDuplicate: true,
        event: updatedEvent,
        sighting: {
          id: Number(sightingInfo.lastInsertRowid),
          packetId: packet.packetId,
          gatewayId,
          hopCount: packet.hopCount,
          ttl: packet.ttl,
          trace: packet.trace ?? [],
          isDuplicate: true,
          receivedAt,
        },
      };
    }

    const cols = extractPayloadColumns(packet, meta);
    const metaJson = JSON.stringify(meta ?? {});

    this.db
      .prepare(
        `INSERT INTO events (
          packet_id, type, priority, ttl, hop_count, created_at, received_at,
          sender_pub_key, signature, gateway_id,
          lat, lng, accuracy_m, battery_pct, urgency, people_count, note,
          contact_hashes_json, trace_json, payload_json,
          alt_gateways_json, duplicate_count, ack_received, ack_at,
          notifications_sent, notification_status, meta_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '[]', 0, 0, NULL, 0, 'none', ?)`,
      )
      .run(
        packet.packetId,
        packet.type,
        packet.priority,
        packet.ttl,
        packet.hopCount,
        packet.createdAt,
        receivedAt,
        packet.senderPubKey,
        packet.signature,
        gatewayId,
        cols.lat,
        cols.lng,
        cols.accuracyM,
        cols.batteryPct,
        cols.urgency,
        cols.peopleCount,
        cols.note,
        JSON.stringify(cols.contactHashes),
        traceJson,
        JSON.stringify(packet.payload),
        metaJson,
      );

    const sightingInfo = this.db
      .prepare(
        `INSERT INTO sightings (packet_id, gateway_id, hop_count, ttl, trace_json, is_duplicate, received_at)
         VALUES (?, ?, ?, ?, ?, 0, ?)`,
      )
      .run(
        packet.packetId,
        gatewayId,
        packet.hopCount,
        packet.ttl,
        traceJson,
        receivedAt,
      );

    const insertedRow = this.db
      .prepare('SELECT * FROM events WHERE packet_id = ?')
      .get(packet.packetId) as unknown as EventRow;

    return {
      isDuplicate: false,
      event: rowToEvent(insertedRow),
      sighting: {
        id: Number(sightingInfo.lastInsertRowid),
        packetId: packet.packetId,
        gatewayId,
        hopCount: packet.hopCount,
        ttl: packet.ttl,
        trace: packet.trace ?? [],
        isDuplicate: false,
        receivedAt,
      },
    };
  }

  public markAck(packetId: string, ackAt: number): void {
    this.db
      .prepare(
        `UPDATE events
         SET ack_received = 1, ack_at = COALESCE(ack_at, ?)
         WHERE packet_id = ?`,
      )
      .run(ackAt, packetId);
  }

  public updateNotificationSummary(
    packetId: string,
    notificationsSent: number,
    status: EventNotificationStatus,
  ): void {
    this.db
      .prepare(
        `UPDATE events
         SET notifications_sent = ?, notification_status = ?
         WHERE packet_id = ?`,
      )
      .run(notificationsSent, status, packetId);
  }

  public insertNotification(input: InsertNotificationInput): NotificationRecord {
    const res = this.db
      .prepare(
        `INSERT INTO notifications (packet_id, event_type, contact_hash, channel, status, message, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.packetId,
        input.eventType,
        input.contactHash,
        input.channel,
        input.status,
        input.message,
        input.createdAt,
      );

    return {
      id: Number(res.lastInsertRowid),
      ...input,
    };
  }

  public getEventById(packetId: string): StoredEvent | null {
    const row = this.db
      .prepare('SELECT * FROM events WHERE packet_id = ?')
      .get(packetId) as EventRow | undefined;
    return row ? rowToEvent(row) : null;
  }

  public listEvents(options?: { type?: string; limit?: number }): StoredEvent[] {
    const limit = Math.max(1, Math.min(1000, options?.limit ?? 200));
    const upperType = options?.type?.toUpperCase();

    if (upperType === 'GATEWAY') {
      const rows = this.db
        .prepare(
          `SELECT * FROM events
           WHERE type = 'BEACON' OR meta_json LIKE '%"nodeRole":"GATEWAY"%'
           ORDER BY received_at DESC
           LIMIT ?`,
        )
        .all(limit) as unknown as EventRow[];
      return rows.map(rowToEvent);
    }

    if (upperType) {
      const rows = this.db
        .prepare(
          `SELECT * FROM events
           WHERE type = ?
           ORDER BY received_at DESC
           LIMIT ?`,
        )
        .all(upperType, limit) as unknown as EventRow[];
      return rows.map(rowToEvent);
    }

    const rows = this.db
      .prepare(
        `SELECT * FROM events
         ORDER BY received_at DESC
         LIMIT ?`,
      )
      .all(limit) as unknown as EventRow[];
    return rows.map(rowToEvent);
  }

  public listSightings(packetId: string): SightingRecord[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM sightings
         WHERE packet_id = ?
         ORDER BY received_at ASC, id ASC`,
      )
      .all(packetId) as unknown as SightingRow[];
    return rows.map(rowToSighting);
  }

  public listNotifications(limit = 100): NotificationRecord[] {
    const clamped = Math.max(1, Math.min(1000, limit));
    const rows = this.db
      .prepare(
        `SELECT * FROM notifications
         ORDER BY created_at DESC, id DESC
         LIMIT ?`,
      )
      .all(clamped) as unknown as NotificationRow[];
    return rows.map(rowToNotification);
  }

  public getStats(): EventStats {
    const eventRows = this.db
      .prepare(
        `SELECT type, hop_count, gateway_id, alt_gateways_json, meta_json
         FROM events
         WHERE type IN ('SOS', 'SAFE', 'BEACON')`,
      )
      .all() as unknown as Array<{
      type: string;
      hop_count: number;
      gateway_id: string;
      alt_gateways_json: string;
      meta_json: string | null;
    }>;

    let activeSos = 0;
    let safeCount = 0;
    let hopSum = 0;
    let sosSafeCount = 0;
    const gateways = new Set<string>();

    for (const r of eventRows) {
      if (r.type === 'SOS') {
        activeSos += 1;
        hopSum += r.hop_count;
        sosSafeCount += 1;
      } else if (r.type === 'SAFE') {
        safeCount += 1;
        hopSum += r.hop_count;
        sosSafeCount += 1;
      }
      if (r.gateway_id) gateways.add(r.gateway_id);
      for (const alt of safeParseJson<string[]>(r.alt_gateways_json, [])) {
        if (alt) gateways.add(alt);
      }
      const meta = safeParseJson<EventMeta>(r.meta_json, {});
      if (meta.nodeRole === 'GATEWAY' && meta.displayId) {
        gateways.add(meta.displayId);
      }
    }

    const sightingStats = this.db
      .prepare(
        `SELECT
           COUNT(*) AS total,
           COALESCE(SUM(CASE WHEN is_duplicate = 1 THEN 1 ELSE 0 END), 0) AS duplicates
         FROM sightings`,
      )
      .get() as { total: number; duplicates: number };

    const notifStats = this.db
      .prepare('SELECT COUNT(*) AS total FROM notifications')
      .get() as { total: number };

    const avgHop = sosSafeCount > 0 ? Number((hopSum / sosSafeCount).toFixed(1)) : 0;

    return {
      totalEvents: sosSafeCount,
      activeSos,
      safeCount,
      avgHop,
      activeGateways: gateways.size,
      totalSightings: Number(sightingStats.total ?? 0),
      duplicateSightings: Number(sightingStats.duplicates ?? 0),
      totalNotifications: Number(notifStats.total ?? 0),
    };
  }

  public close(): void {
    this.db.close();
  }
}
