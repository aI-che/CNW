import { describe, expect, it } from 'vitest';
import {
  createSignedPacket,
  deriveShortNodeId,
  encodePacket,
  generateKeyPair,
  MeshRouter,
  verifyPacketSignature,
  type BeaconPayload,
  type SafePayload,
  type SosPayload,
} from '../src/index.js';

describe('MeshRouter', () => {
  const now = 1_760_000_000_000;
  const senderKp = generateKeyPair();
  const relay1Kp = generateKeyPair();
  const relay2Kp = generateKeyPair();
  const gwKp = generateKeyPair();

  it('validates, relays across multiple hops, preserves signature, and triggers gateway upload', () => {
    const relay1 = new MeshRouter({
      nodeId: deriveShortNodeId(relay1Kp.publicKey),
      random: () => 0.5,
    });
    const relay2 = new MeshRouter({
      nodeId: deriveShortNodeId(relay2Kp.publicKey),
      random: () => 0.0,
    });
    const gateway = new MeshRouter({
      nodeId: deriveShortNodeId(gwKp.publicKey),
      isGateway: true,
      random: () => 0.99,
    });

    const sos = createSignedPacket<SosPayload>(
      {
        type: 'SOS',
        ttl: 15,
        createdAt: now,
        payload: {
          lat: 41.0082,
          lng: 28.9784,
          accuracyM: 10,
          batteryPct: 33,
          urgency: 1,
          note: 'Enkaz!',
        },
      },
      senderKp,
    );

    // Hop 1 (via raw binary bytes)
    const d1 = relay1.processIncoming(encodePacket(sos), now + 100);
    expect(d1.accepted).toBe(true);
    expect(d1.shouldForward).toBe(true);
    expect(d1.shouldUploadToGateway).toBe(false);
    expect(d1.forwardJitterMs).toBeGreaterThanOrEqual(100);
    expect(d1.forwardJitterMs).toBeLessThanOrEqual(600);
    expect(d1.forwardedPacket!.ttl).toBe(14);
    expect(d1.forwardedPacket!.hopCount).toBe(1);
    expect(d1.forwardedPacket!.trace).toEqual([relay1.nodeId]);
    expect(verifyPacketSignature(d1.forwardedPacket!)).toBe(true);

    // Duplicate on relay1 is dropped silently
    const dup = relay1.processIncoming(encodePacket(sos), now + 200);
    expect(dup.accepted).toBe(false);
    expect(dup.reason).toBe('duplicate');

    // Hop 2
    const d2 = relay2.processIncoming(encodePacket(d1.forwardedPacket!), now + 400);
    expect(d2.accepted).toBe(true);
    expect(d2.shouldForward).toBe(true);
    expect(d2.forwardedPacket!.ttl).toBe(13);
    expect(d2.forwardedPacket!.hopCount).toBe(2);
    expect(d2.forwardedPacket!.trace).toEqual([relay1.nodeId, relay2.nodeId]);

    // Hop 3: Gateway receives packet
    const d3 = gateway.processIncoming(encodePacket(d2.forwardedPacket!), now + 700);
    expect(d3.accepted).toBe(true);
    expect(d3.shouldUploadToGateway).toBe(true);
    expect(d3.forwardedPacket!.hopCount).toBe(3);
    expect(d3.forwardedPacket!.trace).toEqual([relay1.nodeId, relay2.nodeId, gateway.nodeId]);
  });

  it('stores locally without forwarding when ttl=0 or ttl=1', () => {
    const router = new MeshRouter({ nodeId: '11223344' });

    const ttl0 = createSignedPacket<SosPayload>(
      {
        type: 'SOS',
        ttl: 0,
        createdAt: now,
        payload: { lat: 41, lng: 29, accuracyM: 5, batteryPct: 50, urgency: 2 },
      },
      senderKp,
    );
    const res0 = router.processIncoming(ttl0, now);
    expect(res0.accepted).toBe(true);
    expect(res0.shouldForward).toBe(false);
    expect(res0.forwardedPacket).toBeUndefined();
    expect(router.queue.has(ttl0.packetId)).toBe(true);

    const ttl1 = createSignedPacket<SosPayload>(
      {
        type: 'SOS',
        ttl: 1,
        createdAt: now,
        payload: { lat: 41, lng: 29, accuracyM: 5, batteryPct: 50, urgency: 2 },
      },
      senderKp,
    );
    const res1 = router.processIncoming(ttl1, now + 100);
    expect(res1.accepted).toBe(true);
    expect(res1.shouldForward).toBe(false);
    expect(router.queue.has(ttl1.packetId)).toBe(true);
  });

  it('drops invalid signature, expired/future timestamps, excessive TTL, bad binary, and rate-limited floods', () => {
    const router = new MeshRouter({
      nodeId: 'aabbccdd',
      rateLimiter: { limitsByType: { SOS: 2 }, maxInvalidSignatures: 2, cooldownMs: 60_000 },
    });

    // Invalid binary magic
    expect(router.processIncoming(new Uint8Array([0x00, 0x00, 1]), now).reason).toBe('invalid_format');

    // Excessive TTL (> MAX_TTL = 20)
    const badTtl = createSignedPacket<SosPayload>(
      {
        type: 'SOS',
        ttl: 25,
        createdAt: now,
        payload: { lat: 41, lng: 29, accuracyM: 5, batteryPct: 50, urgency: 1 },
      },
      senderKp,
    );
    expect(router.processIncoming(badTtl, now).reason).toBe('invalid_ttl');

    // Expired (> 48h old)
    const expired = createSignedPacket<SosPayload>(
      {
        type: 'SOS',
        createdAt: now - 49 * 60 * 60 * 1000,
        payload: { lat: 41, lng: 29, accuracyM: 5, batteryPct: 50, urgency: 1 },
      },
      senderKp,
    );
    expect(router.processIncoming(expired, now).reason).toBe('expired_timestamp');

    // Future (> 10m ahead)
    const future = createSignedPacket<SosPayload>(
      {
        type: 'SOS',
        createdAt: now + 11 * 60 * 1000,
        payload: { lat: 41, lng: 29, accuracyM: 5, batteryPct: 50, urgency: 1 },
      },
      senderKp,
    );
    expect(router.processIncoming(future, now).reason).toBe('future_timestamp');

    // Invalid signature -> after 2 invalid sigs sender enters cooldown
    const attackerKp = generateKeyPair();
    const forged1 = createSignedPacket<SosPayload>(
      {
        type: 'SOS',
        createdAt: now,
        payload: { lat: 41, lng: 29, accuracyM: 5, batteryPct: 50, urgency: 1 },
      },
      attackerKp,
    );
    forged1.payload = { ...forged1.payload, lat: 42 };
    expect(router.processIncoming(forged1, now).reason).toBe('invalid_signature');

    const forged2 = createSignedPacket<SosPayload>(
      {
        type: 'SOS',
        createdAt: now + 1,
        payload: { lat: 41, lng: 29, accuracyM: 5, batteryPct: 50, urgency: 1 },
      },
      attackerKp,
    );
    forged2.signature = '00'.repeat(64);
    expect(router.processIncoming(forged2, now + 1).reason).toBe('invalid_signature');

    // 3rd packet from attacker (even valid) is now blocked by cooldown
    const validFromAttacker = createSignedPacket<SosPayload>(
      {
        type: 'SOS',
        createdAt: now + 2,
        payload: { lat: 41, lng: 29, accuracyM: 5, batteryPct: 50, urgency: 1 },
      },
      attackerKp,
    );
    expect(router.processIncoming(validFromAttacker, now + 2).reason).toBe('sender_blocked');

    // Rate limiting on valid sender (limit = 2 SOS/min)
    const s1 = createSignedPacket<SosPayload>(
      { type: 'SOS', createdAt: now, payload: { lat: 41, lng: 29, accuracyM: 5, batteryPct: 50, urgency: 1 } },
      senderKp,
    );
    const s2 = createSignedPacket<SosPayload>(
      { type: 'SOS', createdAt: now + 1, payload: { lat: 41, lng: 29, accuracyM: 5, batteryPct: 50, urgency: 1 } },
      senderKp,
    );
    const s3 = createSignedPacket<SosPayload>(
      { type: 'SOS', createdAt: now + 2, payload: { lat: 41, lng: 29, accuracyM: 5, batteryPct: 50, urgency: 1 } },
      senderKp,
    );
    expect(router.processIncoming(s1, now + 10).accepted).toBe(true);
    expect(router.processIncoming(s2, now + 20).accepted).toBe(true);
    expect(router.processIncoming(s3, now + 30).reason).toBe('rate_limited');
  });

  it('does not trigger gateway upload for BEACON and supports originate()', () => {
    const gw = new MeshRouter({ nodeId: '12345678', isGateway: true });
    const beacon = createSignedPacket<BeaconPayload>(
      {
        type: 'BEACON',
        ttl: 1,
        createdAt: now,
        payload: { batteryPct: 90, transports: ['BLE', 'GW'] },
      },
      senderKp,
    );
    const d = gw.processIncoming(beacon, now);
    expect(d.accepted).toBe(true);
    expect(d.shouldUploadToGateway).toBe(false);

    const ownSafe = createSignedPacket<SafePayload>(
      {
        type: 'SAFE',
        createdAt: now,
        payload: { batteryPct: 75, contactHashes: [] },
      },
      gwKp,
    );
    const orig = gw.originate(ownSafe, now);
    expect(orig.accepted).toBe(true);
    expect(orig.shouldForward).toBe(true);
    expect(orig.shouldUploadToGateway).toBe(true);
    expect(orig.forwardedPacket!.trace).toEqual(['12345678']);
    expect(gw.getStats().accepted).toBe(1);
  });
});
