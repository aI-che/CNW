import { describe, expect, it } from 'vitest';
import {
  createSignedPacket,
  DeduplicationCache,
  generateKeyPair,
  PriorityQueue,
  RateLimiter,
  type AckPayload,
  type BeaconPayload,
  type SafePayload,
  type SosPayload,
} from '../src/index.js';

describe('DeduplicationCache (LRU + TTL)', () => {
  it('detects duplicates, promotes on hit, evicts LRU, and expires by TTL', () => {
    const cache = new DeduplicationCache({ maxEntries: 3, ttlMs: 1000 });
    expect(cache.checkAndAdd('p1', 100)).toBe(false);
    expect(cache.checkAndAdd('p2', 110)).toBe(false);
    expect(cache.checkAndAdd('p3', 120)).toBe(false);
    expect(cache.checkAndAdd('p1', 130)).toBe(true); // promotes p1 to MRU; LRU is now p2

    cache.add('p4', 140); // evicts p2
    expect(cache.has('p2', 150)).toBe(false);
    expect(cache.has('p1', 150)).toBe(true);
    expect(cache.has('p3', 150)).toBe(true);
    expect(cache.has('p4', 150)).toBe(true);

    // Expire all after TTL
    expect(cache.has('p1', 2000)).toBe(false);
    expect(cache.prune(2000)).toBe(2); // p3 and p4 pruned
    expect(cache.size).toBe(0);
  });

  it('computes identical summary hash regardless of insertion order', () => {
    const c1 = new DeduplicationCache();
    const c2 = new DeduplicationCache();
    c1.add('a', 100);
    c1.add('b', 100);
    c2.add('b', 100);
    c2.add('a', 100);
    expect(c1.computeSummaryHash(200)).toBe(c2.computeSummaryHash(200));
    expect(c1.computeSummaryHash(200)).toMatch(/^[0-9a-f]{16}$/);
  });
});

describe('PriorityQueue (Store-Carry-Forward)', () => {
  const kp = generateKeyPair();

  const makeSos = (urgency: 1 | 2 | 3, createdAt = 1_760_000_000_000) =>
    createSignedPacket<SosPayload>(
      {
        type: 'SOS',
        createdAt,
        payload: { lat: 41, lng: 29, accuracyM: 10, batteryPct: 40, urgency },
      },
      kp,
    );

  const makeSafe = (createdAt = 1_760_000_000_000) =>
    createSignedPacket<SafePayload>(
      { type: 'SAFE', createdAt, payload: { batteryPct: 80, contactHashes: [] } },
      kp,
    );

  const makeAck = (createdAt = 1_760_000_000_000) =>
    createSignedPacket<AckPayload>(
      {
        type: 'ACK',
        createdAt,
        payload: {
          ackPacketId: '019352f0-1234-7abc-8def-0123456789ab',
          gatewayId: 'gw-1',
          receivedAt: createdAt,
        },
      },
      kp,
    );

  const makeBeacon = (createdAt = 1_760_000_000_000) =>
    createSignedPacket<BeaconPayload>(
      { type: 'BEACON', createdAt, payload: { batteryPct: 90, transports: ['BLE'] } },
      kp,
    );

  it('dequeues strictly in P0 (SOS urgency 1>2>3) > P1 (SAFE) > P2 (ACK) > P3 (BEACON) order', () => {
    const q = new PriorityQueue({ maxSize: 10 });
    const b = makeBeacon(1000);
    const ack = makeAck(1001);
    const safe = makeSafe(1002);
    const sos3 = makeSos(3, 1003);
    const sos1 = makeSos(1, 1004);
    const sos2 = makeSos(2, 1005);

    q.enqueue(b, 1000);
    q.enqueue(ack, 1001);
    q.enqueue(safe, 1002);
    q.enqueue(sos3, 1003);
    q.enqueue(sos1, 1004);
    q.enqueue(sos2, 1005);

    expect(q.dequeue()?.packet.packetId).toBe(sos1.packetId);
    expect(q.dequeue()?.packet.packetId).toBe(sos2.packetId);
    expect(q.dequeue()?.packet.packetId).toBe(sos3.packetId);
    expect(q.dequeue()?.packet.packetId).toBe(safe.packetId);
    expect(q.dequeue()?.packet.packetId).toBe(ack.packetId);
    expect(q.dequeue()?.packet.packetId).toBe(b.packetId);
  });

  it('evicts BEACON -> ACK -> SAFE first and protects SOS from lower-priority packets', () => {
    const q = new PriorityQueue({ maxSize: 3 });
    const sos = makeSos(1, 1000);
    const safe = makeSafe(1001);
    const ack = makeAck(1002);

    q.enqueue(sos, 1000);
    q.enqueue(safe, 1001);
    q.enqueue(ack, 1002);

    // Incoming SOS evicts ACK (lowest priority)
    const sos2 = makeSos(2, 1003);
    const r1 = q.enqueue(sos2, 1003);
    expect(r1.accepted).toBe(true);
    expect(r1.evictedPacketId).toBe(ack.packetId);

    // Incoming SOS evicts SAFE
    const sos3 = makeSos(1, 1004);
    const r2 = q.enqueue(sos3, 1004);
    expect(r2.accepted).toBe(true);
    expect(r2.evictedPacketId).toBe(safe.packetId);

    // Now queue is 100% SOS; incoming SAFE/ACK/BEACON must be rejected!
    expect(q.enqueue(makeSafe(1005), 1005)).toEqual({ accepted: false, reason: 'queue_full' });
    expect(q.enqueue(makeAck(1006), 1006)).toEqual({ accepted: false, reason: 'queue_full' });
    expect(q.enqueue(makeBeacon(1007), 1007)).toEqual({ accepted: false, reason: 'queue_full' });
    expect(q.has(sos.packetId)).toBe(true);
  });

  it('tracks Gateway uploads, SCF missing packets, and 48h expiration', () => {
    const q = new PriorityQueue({ maxSize: 10, maxAgeMs: 5000 });
    const sos = makeSos(1, 1000);
    const safe = makeSafe(1000);
    q.enqueue(safe, 1000);
    q.enqueue(sos, 1000);

    expect(q.getPendingUpload().map((p) => p.packetId)).toEqual([sos.packetId, safe.packetId]);
    expect(q.markUploaded([sos.packetId], 1500)).toBe(1);
    expect(q.getPendingUpload().map((p) => p.packetId)).toEqual([safe.packetId]);

    // Peer already has safe -> missing returns sos
    expect(q.getMissing([safe.packetId]).map((p) => p.packetId)).toEqual([sos.packetId]);

    // Expire after 5000ms
    expect(q.pruneExpired(7000)).toBe(2);
    expect(q.size).toBe(0);
  });
});

describe('RateLimiter', () => {
  it('enforces per-type sliding window limits and resets after window passes', () => {
    const limiter = new RateLimiter({ windowMs: 60_000, limitsByType: { SOS: 3, SAFE: 3 } });
    const sender = 'a'.repeat(64);

    expect(limiter.allow(sender, 'SOS', 1000)).toBe(true);
    expect(limiter.allow(sender, 'SOS', 2000)).toBe(true);
    expect(limiter.allow(sender, 'SOS', 3000)).toBe(true);
    expect(limiter.allow(sender, 'SOS', 4000)).toBe(false); // 4th SOS within 60s blocked

    // SAFE still has its own budget
    expect(limiter.allow(sender, 'SAFE', 4000)).toBe(true);

    // After 60s from first SOS, slot opens up
    expect(limiter.allow(sender, 'SOS', 61_001)).toBe(true);
  });

  it('places senders with repeated invalid signatures into temporary cooldown', () => {
    const limiter = new RateLimiter({
      windowMs: 60_000,
      maxInvalidSignatures: 3,
      cooldownMs: 300_000,
    });
    const attacker = 'b'.repeat(64);

    expect(limiter.recordInvalidSignature(attacker, 1000)).toBe(false);
    expect(limiter.recordInvalidSignature(attacker, 2000)).toBe(false);
    expect(limiter.recordInvalidSignature(attacker, 3000)).toBe(true);
    expect(limiter.isBlocked(attacker, 4000)).toBe(true);
    expect(limiter.allow(attacker, 'SOS', 4000)).toBe(false);

    // After cooldown expires (3000 + 300_000)
    expect(limiter.isBlocked(attacker, 303_001)).toBe(false);
    expect(limiter.allow(attacker, 'SOS', 303_001)).toBe(true);
  });
});
