import { describe, expect, it } from 'vitest';
import {
  createSignedPacket,
  deriveShortNodeId,
  extractPacketIdTimestamp,
  generateKeyPair,
  generatePacketId,
  hashContact,
  keyPairFromPrivateKey,
  normalizeContact,
  signPacket,
  verifyPacketSignature,
  type SosPayload,
} from '../src/index.js';

describe('Crypto, Ed25519 signing, UUIDv7, and Contact Hashing', () => {
  it('generates valid Ed25519 keypairs and deterministic derivation from seed', () => {
    const kp1 = generateKeyPair();
    expect(kp1.privateKey).toMatch(/^[0-9a-f]{64}$/);
    expect(kp1.publicKey).toMatch(/^[0-9a-f]{64}$/);

    const kp2 = keyPairFromPrivateKey(kp1.privateKey);
    expect(kp2).toEqual(kp1);
    expect(deriveShortNodeId(kp1.publicKey)).toBe(kp1.publicKey.slice(0, 8));
  });

  it('generates monotonic RFC 9562 UUIDv7 packet IDs encoding timestamp', () => {
    const ts = 1_760_123_456_789;
    const id = generatePacketId(ts);
    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(extractPacketIdTimestamp(id)).toBe(ts);

    const later = generatePacketId(ts + 5000);
    expect(later > id).toBe(true);
  });

  it('signs and verifies packets; mutable relay fields do not invalidate signature', () => {
    const kp = generateKeyPair();
    const packet = createSignedPacket<SosPayload>(
      {
        type: 'SOS',
        payload: {
          lat: 41.0082,
          lng: 28.9784,
          accuracyM: 10,
          batteryPct: 45,
          urgency: 1,
          note: 'Yardım',
        },
        ttl: 15,
        hopCount: 0,
      },
      kp,
    );

    expect(verifyPacketSignature(packet)).toBe(true);

    // Relay modifies ttl, hopCount, trace -> signature MUST still verify
    const relayed = {
      ...packet,
      ttl: 10,
      hopCount: 5,
      trace: ['11223344', '55667788'],
    };
    expect(verifyPacketSignature(relayed)).toBe(true);
  });

  it('fails verification when any immutable field or signature is tampered', () => {
    const kp = generateKeyPair();
    const other = generateKeyPair();
    const packet = createSignedPacket<SosPayload>(
      {
        type: 'SOS',
        payload: {
          lat: 41.0082,
          lng: 28.9784,
          accuracyM: 10,
          batteryPct: 45,
          urgency: 1,
          note: 'Yardım',
        },
      },
      kp,
    );

    // Tampered coordinates
    expect(
      verifyPacketSignature({
        ...packet,
        payload: { ...packet.payload, lat: 41.0099 },
      }),
    ).toBe(false);

    // Tampered note
    expect(
      verifyPacketSignature({
        ...packet,
        payload: { ...packet.payload, note: 'Sahte not' },
      }),
    ).toBe(false);

    // Tampered timestamp
    expect(verifyPacketSignature({ ...packet, createdAt: packet.createdAt + 1 })).toBe(false);

    // Tampered priority
    expect(verifyPacketSignature({ ...packet, priority: 3 })).toBe(false);

    // Swapped senderPubKey
    expect(verifyPacketSignature({ ...packet, senderPubKey: other.publicKey })).toBe(false);

    // Corrupted signature byte
    const badSig = (packet.signature.startsWith('ff') ? '00' : 'ff') + packet.signature.slice(2);
    expect(verifyPacketSignature({ ...packet, signature: badSig })).toBe(false);

    // Signing with mismatched private key throws
    expect(() =>
      signPacket(
        {
          version: 1,
          packetId: packet.packetId,
          type: packet.type,
          priority: packet.priority,
          ttl: 15,
          hopCount: 0,
          createdAt: packet.createdAt,
          senderPubKey: kp.publicKey,
          payload: packet.payload,
        },
        other.privateKey,
      ),
    ).toThrow();
  });

  it('normalizes and hashes contacts deterministically into 8-byte prefixes', () => {
    expect(normalizeContact(' +90 (555) 123-45 67 ')).toBe('+905551234567');
    expect(normalizeContact('  Ali.Veli@Example.COM ')).toBe('ali.veli@example.com');

    const h1 = hashContact('+90 555 123 4567');
    const h2 = hashContact('+90(555)123-45-67');
    const hDiffSalt = hashContact('+905551234567', 'other-salt');

    expect(h1).toMatch(/^[0-9a-f]{16}$/);
    expect(h1).toBe(h2);
    expect(h1).not.toBe(hDiffSalt);
  });
});
