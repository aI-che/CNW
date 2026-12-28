import { afterEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import {
  bytesToHex,
  createSignedPacket,
  DEFAULT_MAX_FUTURE_SKEW_MS,
  DEFAULT_MAX_PAST_AGE_MS,
  encodePacket,
  generateKeyPair,
  hashContact,
  verifyPacketSignature,
  type AckPayload,
  type MeshPacket,
  type SafePayload,
  type SosPayload,
} from '@cnw/protocol';
import { buildServer } from '../src/server.js';

function makeSosPacket(overrides?: Partial<SosPayload>, createdAt?: number): MeshPacket<SosPayload> {
  const kp = generateKeyPair();
  return createSignedPacket<SosPayload>(
    {
      type: 'SOS',
      hopCount: 3,
      ttl: 12,
      createdAt: createdAt ?? Date.now(),
      trace: ['aabbccdd', '11223344', '55667788'],
      payload: {
        lat: 41.0082,
        lng: 28.9784,
        accuracyM: 15,
        batteryPct: 24,
        urgency: 1,
        peopleCount: 3,
        note: 'Enkaz altindayiz',
        contactHashes: [hashContact('demo@example.org'), hashContact('aile@example.com')],
        ...overrides,
      },
    },
    kp,
  );
}

function makeSafePacket(overrides?: Partial<SafePayload>): MeshPacket<SafePayload> {
  const kp = generateKeyPair();
  return createSignedPacket<SafePayload>(
    {
      type: 'SAFE',
      hopCount: 1,
      ttl: 14,
      trace: ['deadbeef'],
      payload: {
        lat: 41.015,
        lng: 28.985,
        accuracyM: 20,
        batteryPct: 82,
        note: 'Toplanma alanindayiz',
        contactHashes: [hashContact('other@example.org')],
        ...overrides,
      },
    },
    kp,
  );
}

describe('@cnw/backend integration', () => {
  const servers: FastifyInstance[] = [];

  async function createTestServer(): Promise<FastifyInstance> {
    const app = await buildServer({ dbPath: ':memory:', logger: false });
    servers.push(app);
    return app;
  }

  afterEach(async () => {
    while (servers.length > 0) {
      const srv = servers.pop();
      if (srv) {
        await srv.close();
      }
    }
  });

  it('serves GET /api/v1/health with status ok and initial stats', async () => {
    const app = await createTestServer();
    const res = await app.inject({ method: 'GET', url: '/api/v1/health' });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.status).toBe('ok');
    expect(typeof body.uptime).toBe('number');
    expect(body.stats.totalEvents).toBe(0);
    expect(body.stats.activeSos).toBe(0);
    expect(body.stats.safeCount).toBe(0);
  });

  it('accepts a batch of valid SOS & SAFE JSON packets, returns signed ACKs, and persists notifications', async () => {
    const app = await createTestServer();
    const sos = makeSosPacket();
    const safe = makeSafePacket();

    const uploadRes = await app.inject({
      method: 'POST',
      url: '/api/v1/gateway/packets',
      payload: {
        gatewayId: 'GW-IST-01',
        packets: [sos, safe],
      },
    });

    expect(uploadRes.statusCode).toBe(200);
    const uploadBody = uploadRes.json();
    expect(uploadBody.accepted).toEqual([sos.packetId, safe.packetId]);
    expect(uploadBody.duplicates).toEqual([]);
    expect(uploadBody.rejected).toEqual([]);
    expect(uploadBody.acks).toHaveLength(2);

    // Every ACK returned by the backend must have a valid Ed25519 signature
    for (const ack of uploadBody.acks as Array<MeshPacket<AckPayload>>) {
      expect(ack.type).toBe('ACK');
      expect(verifyPacketSignature(ack)).toBe(true);
      expect(ack.payload.gatewayId).toBe('GW-IST-01');
    }

    // Verify GET /api/v1/events and type filtering
    const eventsRes = await app.inject({ method: 'GET', url: '/api/v1/events' });
    expect(eventsRes.statusCode).toBe(200);
    const eventsBody = eventsRes.json();
    expect(eventsBody.events).toHaveLength(2);
    expect(eventsBody.stats.activeSos).toBe(1);
    expect(eventsBody.stats.safeCount).toBe(1);
    expect(eventsBody.stats.activeGateways).toBe(1);
    expect(eventsBody.stats.totalNotifications).toBe(3); // 2 SOS contacts + 1 SAFE contact

    const sosOnlyRes = await app.inject({ method: 'GET', url: '/api/v1/events?type=SOS&limit=10' });
    expect(sosOnlyRes.statusCode).toBe(200);
    expect(sosOnlyRes.json().events).toHaveLength(1);
    expect(sosOnlyRes.json().events[0].type).toBe('SOS');
    expect(sosOnlyRes.json().events[0].ackReceived).toBe(true);
    expect(sosOnlyRes.json().events[0].notificationsSent).toBe(2);

    // Verify GET /api/v1/notifications
    const notifRes = await app.inject({ method: 'GET', url: '/api/v1/notifications' });
    expect(notifRes.statusCode).toBe(200);
    expect(notifRes.json().notifications).toHaveLength(3);
  });

  it('decodes and ingests hex and base64 binary frames seamlessly', async () => {
    const app = await createTestServer();
    const sos = makeSosPacket();
    const safe = makeSafePacket();

    const sosHex = bytesToHex(encodePacket(sos));
    const safeBase64 = Buffer.from(encodePacket(safe)).toString('base64');

    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/gateway/packets',
      payload: {
        gatewayId: 'GW-BIN-01',
        packets: [sosHex, safeBase64, 'not-a-valid-frame'],
      },
    });

    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.accepted).toEqual([sos.packetId, safe.packetId]);
    expect(body.rejected).toHaveLength(1);
    expect(body.rejected[0].index).toBe(2);
    expect(body.rejected[0].reason).toBe('invalid_binary_frame');

    const eventsRes = await app.inject({ method: 'GET', url: '/api/v1/events' });
    expect(eventsRes.json().events).toHaveLength(2);
  });

  it('enforces idempotency on duplicate arrivals across gateways without re-notifying relatives', async () => {
    const app = await createTestServer();
    const sos = makeSosPacket();

    // First arrival via GW-1
    const first = await app.inject({
      method: 'POST',
      url: '/api/v1/gateway/packets',
      payload: { gatewayId: 'GW-01', packets: [sos] },
    });
    expect(first.statusCode).toBe(200);
    expect(first.json().accepted).toEqual([sos.packetId]);

    // Second arrival of the exact same packet via alternate gateway GW-2 (higher hopCount)
    const relayedCopy: MeshPacket<SosPayload> = {
      ...sos,
      ttl: sos.ttl - 2,
      hopCount: sos.hopCount + 2,
      trace: [...(sos.trace ?? []), '99887766'],
    };

    const second = await app.inject({
      method: 'POST',
      url: '/api/v1/gateway/packets',
      payload: { gatewayId: 'GW-02', packets: [relayedCopy] },
    });
    expect(second.statusCode).toBe(200);
    expect(second.json().accepted).toEqual([]);
    expect(second.json().duplicates).toEqual([sos.packetId]);
    expect(second.json().acks).toHaveLength(1);

    // Notifications must NOT be duplicated (still only 2 from first arrival)
    const notifRes = await app.inject({ method: 'GET', url: '/api/v1/notifications' });
    expect(notifRes.json().notifications).toHaveLength(2);

    // Event should record duplicateCount=1 and altGateways=['GW-02']
    const eventsRes = await app.inject({ method: 'GET', url: '/api/v1/events' });
    const eventsBody = eventsRes.json();
    expect(eventsBody.events).toHaveLength(1);
    expect(eventsBody.events[0].duplicateCount).toBe(1);
    expect(eventsBody.events[0].altGateways).toEqual(['GW-02']);
    expect(eventsBody.stats.activeGateways).toBe(2);
    expect(eventsBody.stats.totalSightings).toBe(2);
    expect(eventsBody.stats.duplicateSightings).toBe(1);
  });

  it('rejects tampered signatures, expired timestamps, and future timestamps', async () => {
    const app = await createTestServer();
    const valid = makeSosPacket();

    // Tamper with payload note after signing
    const tampered: MeshPacket<SosPayload> = {
      ...valid,
      payload: { ...valid.payload, note: 'Tampered payload!' },
    };

    // Expired (>48h old)
    const expired = makeSosPacket(undefined, Date.now() - DEFAULT_MAX_PAST_AGE_MS - 60_000);

    // Future (>10m ahead)
    const future = makeSosPacket(undefined, Date.now() + DEFAULT_MAX_FUTURE_SKEW_MS + 60_000);

    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/gateway/packets',
      payload: {
        gatewayId: 'GW-SEC-01',
        packets: [tampered, expired, future],
      },
    });

    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.accepted).toEqual([]);
    expect(body.rejected).toHaveLength(3);
    expect(body.rejected.map((r: { reason: string }) => r.reason)).toEqual([
      'invalid_signature',
      'expired_timestamp',
      'future_timestamp',
    ]);

    const eventsRes = await app.inject({ method: 'GET', url: '/api/v1/events' });
    expect(eventsRes.json().events).toHaveLength(0);
  });

  it('emits a real signed packet via POST /api/v1/demo/emit and stores it', async () => {
    const app = await createTestServer();
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/demo/emit',
      payload: {
        type: 'SOS',
        lat: 41.012,
        lng: 28.976,
        urgency: 2,
        batteryPct: 33,
        peopleCount: 4,
        note: 'Canli test paketi',
        gatewayId: 'GW-DEMO-99',
      },
    });

    expect(res.statusCode).toBe(201);
    const body = res.json();
    expect(body.event.type).toBe('SOS');
    expect(body.event.gatewayId).toBe('GW-DEMO-99');
    expect(body.event.urgency).toBe(2);
    expect(body.event.peopleCount).toBe(4);
    expect(body.event.ackReceived).toBe(true);
    expect(verifyPacketSignature(body.packet)).toBe(true);
    expect(verifyPacketSignature(body.ack)).toBe(true);

    const eventsRes = await app.inject({ method: 'GET', url: '/api/v1/events' });
    expect(eventsRes.json().events).toHaveLength(1);
    expect(eventsRes.json().events[0].packetId).toBe(body.event.packetId);
  });

  it('broadcasts packet:new, ack:new, and packet:duplicate to live WebSocket clients on /ws/events', async () => {
    const app = await createTestServer();
    const address = await app.listen({ port: 0, host: '127.0.0.1' });
    const wsUrl = address.replace(/^http/, 'ws') + '/ws/events';

    const received: Array<{ event: string; data: Record<string, unknown> }> = [];

    const ws = new WebSocket(wsUrl);
    await new Promise<void>((resolve, reject) => {
      ws.addEventListener('open', () => resolve(), { once: true });
      ws.addEventListener('error', (err) => reject(err), { once: true });
    });

    ws.addEventListener('message', (ev) => {
      received.push(JSON.parse(String(ev.data)) as { event: string; data: Record<string, unknown> });
    });

    const sos = makeSosPacket();

    // First upload -> expects packet:new + ack:new
    const res1 = await fetch(`${address}/api/v1/gateway/packets`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ gatewayId: 'GW-WS-1', packets: [sos] }),
    });
    expect(res1.status).toBe(200);

    // Duplicate upload -> expects packet:duplicate
    const res2 = await fetch(`${address}/api/v1/gateway/packets`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ gatewayId: 'GW-WS-2', packets: [sos] }),
    });
    expect(res2.status).toBe(200);

    // Wait briefly for all 3 WS frames to arrive
    const deadline = Date.now() + 3000;
    while (received.length < 3 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 20));
    }

    ws.close();

    const eventNames = received.map((m) => m.event);
    expect(eventNames).toContain('packet:new');
    expect(eventNames).toContain('ack:new');
    expect(eventNames).toContain('packet:duplicate');

    const newMsg = received.find((m) => m.event === 'packet:new');
    expect(newMsg?.data.packetId).toBe(sos.packetId);

    const dupMsg = received.find((m) => m.event === 'packet:duplicate');
    expect(dupMsg?.data.packetId).toBe(sos.packetId);
    expect(dupMsg?.data.gatewayId).toBe('GW-WS-2');
    expect(dupMsg?.data.duplicateCount).toBe(1);
  });
});
