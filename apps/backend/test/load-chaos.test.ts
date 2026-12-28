import { performance } from 'node:perf_hooks';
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
  type KeyPair,
  type MeshPacket,
  type SafePayload,
  type SosPayload,
} from '@cnw/protocol';
import { buildServer } from '../src/server.js';

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Number(sorted[idx]!.toFixed(2));
}

function buildKeyPool(size: number): KeyPair[] {
  return Array.from({ length: size }, () => generateKeyPair());
}

function makeSignedSos(kp: KeyPair, index: number, createdAt = Date.now()): MeshPacket<SosPayload> {
  return createSignedPacket<SosPayload>(
    {
      type: 'SOS',
      hopCount: (index % 8) + 1,
      ttl: 15 - ((index % 8) + 1),
      createdAt,
      trace: ['aa11bb22', 'cc33dd44'],
      payload: {
        lat: 41.0082 + ((index % 50) - 25) * 0.0005,
        lng: 28.9784 + ((Math.floor(index / 50) % 50) - 25) * 0.0005,
        accuracyM: 12,
        batteryPct: 15 + (index % 75),
        urgency: ((index % 3) + 1) as 1 | 2 | 3,
        peopleCount: (index % 5) + 1,
        note: `SOS burst #${index}`,
        contactHashes: [hashContact(`+90555000${String(index).padStart(4, '0')}`)],
      },
    },
    kp,
  );
}

function makeSignedSafe(kp: KeyPair, index: number, createdAt = Date.now()): MeshPacket<SafePayload> {
  return createSignedPacket<SafePayload>(
    {
      type: 'SAFE',
      hopCount: (index % 5) + 1,
      ttl: 15 - ((index % 5) + 1),
      createdAt,
      trace: ['ee55ff66'],
      payload: {
        lat: 41.0182 + ((index % 40) - 20) * 0.0004,
        lng: 28.9884 + ((Math.floor(index / 40) % 40) - 20) * 0.0004,
        accuracyM: 18,
        batteryPct: 50 + (index % 50),
        note: `SAFE burst #${index}`,
        contactHashes: [hashContact(`safe-${index}@example.com`)],
      },
    },
    kp,
  );
}

describe('@cnw/backend Phase 5 load & chaos benchmarks', () => {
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

  it('handles a 500-packet signed burst (JSON + hex + base64) and a 5x multi-gateway duplicate storm', async () => {
    const app = await createTestServer();
    const keyPool = buildKeyPool(50);

    const TOTAL_PACKETS = 500;
    const BATCH_SIZE = 25;
    const rawPackets: Array<MeshPacket<SosPayload | SafePayload>> = [];
    const wireItems: Array<MeshPacket | string> = [];

    for (let i = 0; i < TOTAL_PACKETS; i++) {
      const kp = keyPool[i % keyPool.length]!;
      const pkt = i % 5 < 3 ? makeSignedSos(kp, i) : makeSignedSafe(kp, i);
      rawPackets.push(pkt);

      // Mix of JSON objects (50%), hex frames (25%), and base64 frames (25%)
      if (i % 4 === 0) {
        wireItems.push(bytesToHex(encodePacket(pkt)));
      } else if (i % 4 === 1) {
        wireItems.push(Buffer.from(encodePacket(pkt)).toString('base64'));
      } else {
        wireItems.push(pkt);
      }
    }

    // 1. 500+ Signed Packet Burst in concurrent batches
    const batches: Array<Array<MeshPacket | string>> = [];
    for (let i = 0; i < wireItems.length; i += BATCH_SIZE) {
      batches.push(wireItems.slice(i, i + BATCH_SIZE));
    }

    const batchLatenciesMs: number[] = [];
    const burstStart = performance.now();

    const burstResponses = await Promise.all(
      batches.map(async (batch, idx) => {
        const t0 = performance.now();
        const res = await app.inject({
          method: 'POST',
          url: '/api/v1/gateway/packets',
          payload: {
            gatewayId: `gw-burst-${(idx % 4) + 1}`,
            packets: batch,
          },
        });
        batchLatenciesMs.push(performance.now() - t0);
        return res;
      }),
    );

    const burstElapsedMs = performance.now() - burstStart;
    const throughputPps = Number(((TOTAL_PACKETS / burstElapsedMs) * 1000).toFixed(1));
    const sortedLatencies = [...batchLatenciesMs].sort((a, b) => a - b);
    const p50 = percentile(sortedLatencies, 50);
    const p95 = percentile(sortedLatencies, 95);
    const p99 = percentile(sortedLatencies, 99);

    let totalAccepted = 0;
    let totalRejected = 0;
    let totalAcks = 0;
    for (const res of burstResponses) {
      expect(res.statusCode).toBe(200);
      const body = res.json();
      totalAccepted += body.accepted.length;
      totalRejected += body.rejected.length;
      totalAcks += body.acks.length;
      // Spot-check first ACK signature per batch
      expect(verifyPacketSignature(body.acks[0] as MeshPacket<AckPayload>)).toBe(true);
    }

    expect(totalAccepted).toBe(TOTAL_PACKETS);
    expect(totalRejected).toBe(0);
    expect(totalAcks).toBe(TOTAL_PACKETS);

    const healthAfterBurst = (await app.inject({ method: 'GET', url: '/api/v1/health' })).json();
    expect(healthAfterBurst.stats.totalEvents).toBe(TOTAL_PACKETS);
    expect(healthAfterBurst.stats.activeSos).toBe(300);
    expect(healthAfterBurst.stats.safeCount).toBe(200);
    expect(healthAfterBurst.stats.totalNotifications).toBe(TOTAL_PACKETS);
    expect(healthAfterBurst.stats.totalSightings).toBe(TOTAL_PACKETS);
    expect(healthAfterBurst.stats.duplicateSightings).toBe(0);

    // 2. Multi-Gateway Duplicate Storm (5x Idempotency Chaos)
    const STORM_PACKETS = rawPackets.slice(0, 100);
    const STORM_GATEWAYS = ['gw-1', 'gw-2', 'gw-3', 'gw-4', 'gw-5'];
    const stormStart = performance.now();

    const stormResponses = await Promise.all(
      STORM_GATEWAYS.map((gwId, gwIdx) =>
        app.inject({
          method: 'POST',
          url: '/api/v1/gateway/packets',
          payload: {
            gatewayId: gwId,
            packets: STORM_PACKETS.map((pkt) => ({
              ...pkt,
              ttl: Math.max(0, pkt.ttl - 1),
              hopCount: pkt.hopCount + 1 + gwIdx,
              trace: [...(pkt.trace ?? []), `0000000${gwIdx + 1}`],
            })),
          },
        }),
      ),
    );

    const stormElapsedMs = performance.now() - stormStart;

    let stormNewAccepted = 0;
    let stormDuplicates = 0;
    let stormRejected = 0;
    for (const res of stormResponses) {
      expect(res.statusCode).toBe(200);
      const body = res.json();
      stormNewAccepted += body.accepted.length;
      stormDuplicates += body.duplicates.length;
      stormRejected += body.rejected.length;
    }

    expect(stormNewAccepted).toBe(0);
    expect(stormDuplicates).toBe(500);
    expect(stormRejected).toBe(0);

    const healthAfterStorm = (await app.inject({ method: 'GET', url: '/api/v1/health' })).json();
    // 0 new duplicate events created
    expect(healthAfterStorm.stats.totalEvents).toBe(TOTAL_PACKETS);
    // 0 duplicate relative notifications triggered
    expect(healthAfterStorm.stats.totalNotifications).toBe(TOTAL_PACKETS);
    // All 500 duplicate sightings recorded accurately
    expect(healthAfterStorm.stats.totalSightings).toBe(TOTAL_PACKETS + 500);
    expect(healthAfterStorm.stats.duplicateSightings).toBe(500);

    // Spot-check an event from the duplicate storm
    const eventsRes = (
      await app.inject({ method: 'GET', url: '/api/v1/events?limit=1000' })
    ).json();
    const targetId = STORM_PACKETS[0]!.packetId;
    const stormEvent = eventsRes.events.find((e: { packetId: string }) => e.packetId === targetId);
    expect(stormEvent).toBeDefined();
    expect(stormEvent.duplicateCount).toBe(5);
    for (const gwId of STORM_GATEWAYS) {
      expect(stormEvent.altGateways).toContain(gwId);
    }

    console.log(
      [
        '',
        '=== @cnw/backend Phase 5 Load & Idempotency Benchmark ===',
        `  Burst Packets       : ${TOTAL_PACKETS} (300 SOS / 200 SAFE; JSON + hex + base64)`,
        `  Concurrent Batches  : ${batches.length} x ${BATCH_SIZE} packets`,
        `  Burst Elapsed       : ${burstElapsedMs.toFixed(1)} ms`,
        `  Throughput          : ${throughputPps} packets/sec`,
        `  Batch Latency       : p50=${p50} ms | p95=${p95} ms | p99=${p99} ms`,
        `  5x Duplicate Storm  : 100 pkts x 5 gateways = 500 dups in ${stormElapsedMs.toFixed(1)} ms`,
        `  Idempotency Check   : events=${healthAfterStorm.stats.totalEvents}, notifications=${healthAfterStorm.stats.totalNotifications}, dupSightings=${healthAfterStorm.stats.duplicateSightings}`,
        '=========================================================',
      ].join('\n'),
    );
  });

  it('survives an adversarial malformed flood while accepting 100% of valid SOS packets in the same batch', async () => {
    const app = await createTestServer();
    const keyPool = buildKeyPool(10);
    const now = Date.now();

    const validPackets: Array<MeshPacket<SosPayload>> = [];
    const mixedBatch: Array<unknown> = [];

    // 30 valid SOS packets
    for (let i = 0; i < 30; i++) {
      const pkt = makeSignedSos(keyPool[i % keyPool.length]!, i, now);
      validPackets.push(pkt);
      mixedBatch.push(pkt);
    }

    // 20 tampered-signature packets
    for (let i = 0; i < 20; i++) {
      const pkt = makeSignedSos(keyPool[i % keyPool.length]!, 1000 + i, now);
      mixedBatch.push({
        ...pkt,
        payload: { ...pkt.payload, note: `FORGED-${i}` },
      });
    }

    // 15 expired timestamp packets (>48h old)
    for (let i = 0; i < 15; i++) {
      mixedBatch.push(
        makeSignedSos(
          keyPool[i % keyPool.length]!,
          2000 + i,
          now - DEFAULT_MAX_PAST_AGE_MS - 120_000 - i * 1000,
        ),
      );
    }

    // 15 future timestamp packets (>10m ahead)
    for (let i = 0; i < 15; i++) {
      mixedBatch.push(
        makeSignedSos(
          keyPool[i % keyPool.length]!,
          3000 + i,
          now + DEFAULT_MAX_FUTURE_SKEW_MS + 120_000 + i * 1000,
        ),
      );
    }

    // 20 invalid binary/hex garbage and malformed objects
    const garbageSamples: unknown[] = [
      '',
      'deadbeef',
      '434d01ff00',
      '!!!not-base64!!!',
      'Q00B', // truncated magic
      null,
      42,
      {},
      { version: 99, packetId: 'not-a-uuid' },
      { version: 1, packetId: '00000000-0000-7000-8000-000000000001', type: 'UNKNOWN' },
    ];
    for (let i = 0; i < 20; i++) {
      mixedBatch.push(garbageSamples[i % garbageSamples.length]);
    }

    const t0 = performance.now();
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/gateway/packets',
      payload: {
        gatewayId: 'gw-chaos-1',
        packets: mixedBatch,
      },
    });
    const elapsedMs = performance.now() - t0;

    expect(res.statusCode).toBe(200);
    const body = res.json();

    expect(body.accepted).toHaveLength(30);
    expect(body.accepted).toEqual(validPackets.map((p) => p.packetId));
    expect(body.duplicates).toHaveLength(0);
    expect(body.rejected).toHaveLength(70);
    expect(body.acks).toHaveLength(30);

    const reasonCounts: Record<string, number> = {};
    for (const rej of body.rejected as Array<{ reason: string }>) {
      reasonCounts[rej.reason] = (reasonCounts[rej.reason] ?? 0) + 1;
    }

    expect(reasonCounts.invalid_signature).toBe(20);
    expect(reasonCounts.expired_timestamp).toBe(15);
    expect(reasonCounts.future_timestamp).toBe(15);
    expect(
      (reasonCounts.invalid_binary_frame ?? 0) +
        (reasonCounts.invalid_format ?? 0) +
        (reasonCounts.unsupported_version ?? 0),
    ).toBe(20);

    const eventsRes = (await app.inject({ method: 'GET', url: '/api/v1/events' })).json();
    expect(eventsRes.events).toHaveLength(30);
    expect(eventsRes.stats.activeSos).toBe(30);

    console.log(
      [
        '',
        '=== @cnw/backend Phase 5 Adversarial Flood Benchmark ===',
        `  Mixed Batch Size    : ${mixedBatch.length} (30 valid SOS + 70 adversarial)`,
        `  Accepted Valid SOS  : ${body.accepted.length}/30 (100%)`,
        `  Rejected Bad Packets: ${body.rejected.length}/70 (0 crashes)`,
        `  Rejection Breakdown : ${JSON.stringify(reasonCounts)}`,
        `  Batch Elapsed       : ${elapsedMs.toFixed(1)} ms`,
        '========================================================',
      ].join('\n'),
    );
  });
});
