import { describe, expect, it } from 'vitest';
import {
  bytesToHex,
  bytesToUuid,
  createSignedPacket,
  decodePacket,
  decodeWfdBatch,
  encodePacket,
  encodeWfdBatch,
  FIXED_OVERHEAD_SIZE,
  generateKeyPair,
  hashContact,
  hexToBytes,
  ProtocolError,
  uuidToBytes,
  type AckPayload,
  type BeaconPayload,
  type SafePayload,
  type SosPayload,
} from '../src/index.js';

describe('Binary wire codec', () => {
  const kp = generateKeyPair();

  it('encodes and decodes a full SOS packet within <= 220 bytes', () => {
    const sos: SosPayload = {
      lat: 41.0082376,
      lng: 28.9783589,
      accuracyM: 12,
      batteryPct: 37,
      urgency: 1,
      peopleCount: 3,
      note: 'Enkaz altındayım, 3 kişi!',
      contactHashes: [hashContact('+90 555 123 4567'), hashContact('aile@example.com')],
    };

    const packet = createSignedPacket(
      {
        type: 'SOS',
        payload: sos,
        createdAt: 1_760_000_000_000,
      },
      kp,
    );

    const wire = encodePacket(packet);
    // Magic "CM" + Version 1 + Type 0x01 + Priority 0
    expect(wire[0]).toBe(0x43);
    expect(wire[1]).toBe(0x4d);
    expect(wire[2]).toBe(1);
    expect(wire[3]).toBe(0x01);
    expect(wire[4]).toBe(0);
    expect(wire.length).toBeLessThanOrEqual(220);

    const decoded = decodePacket(wire);
    expect(decoded).toEqual(packet);
  });

  it('encodes minimal SOS packet with exact 129B overhead + 13B payload = 142B', () => {
    const packet = createSignedPacket<SosPayload>(
      {
        type: 'SOS',
        payload: {
          lat: 37.5858,
          lng: 36.9371,
          accuracyM: 25,
          batteryPct: 18,
          urgency: 2,
        },
        createdAt: 1_760_000_001_000,
      },
      kp,
    );

    const wire = encodePacket(packet);
    expect(wire.length).toBe(FIXED_OVERHEAD_SIZE + 13);
    expect(decodePacket(wire)).toEqual(packet);
  });

  it('encodes and decodes SAFE packets with and without optional location/note', () => {
    const fullSafe = createSignedPacket<SafePayload>(
      {
        type: 'SAFE',
        payload: {
          lat: 40.9876543,
          lng: 29.0234567,
          accuracyM: 8,
          batteryPct: 82,
          note: 'Toplanma alanındayım, iyiyim.',
          contactHashes: [hashContact('+905321112233')],
        },
        createdAt: 1_760_000_002_000,
      },
      kp,
    );

    const fullWire = encodePacket(fullSafe);
    expect(fullWire.length).toBeLessThanOrEqual(220);
    expect(decodePacket(fullWire)).toEqual(fullSafe);

    const minimalSafe = createSignedPacket<SafePayload>(
      {
        type: 'SAFE',
        payload: {
          batteryPct: 60,
          contactHashes: [],
        },
        createdAt: 1_760_000_003_000,
      },
      kp,
    );
    expect(decodePacket(encodePacket(minimalSafe))).toEqual(minimalSafe);
  });

  it('encodes and decodes ACK and BEACON packets', () => {
    const ack = createSignedPacket<AckPayload>(
      {
        type: 'ACK',
        payload: {
          ackPacketId: '019352f0-1234-7abc-8def-0123456789ab',
          gatewayId: 'gw-istanbul-01',
          receivedAt: 1_760_000_050_000,
        },
        createdAt: 1_760_000_050_100,
      },
      kp,
    );
    expect(decodePacket(encodePacket(ack))).toEqual(ack);

    const beacon = createSignedPacket<BeaconPayload>(
      {
        type: 'BEACON',
        ttl: 1,
        payload: {
          batteryPct: 95,
          transports: ['BLE', 'WFD', 'GW'],
          summaryHash: '0123456789abcdef',
          lat: 41.01,
          lng: 28.97,
        },
        createdAt: 1_760_000_060_000,
      },
      kp,
    );
    expect(decodePacket(encodePacket(beacon))).toEqual(beacon);
  });

  it('preserves optional relay trace on wire without breaking compact no-trace mode', () => {
    const packet = createSignedPacket<SosPayload>(
      {
        type: 'SOS',
        payload: { lat: 41.0, lng: 29.0, accuracyM: 10, batteryPct: 50, urgency: 3 },
        trace: ['a1b2c3d4', 'deadbeef', '00112233'],
        createdAt: 1_760_000_070_000,
      },
      kp,
    );

    const wire = encodePacket(packet);
    expect(wire.length).toBe(FIXED_OVERHEAD_SIZE + 13 + 1 + 3 * 4);
    expect(decodePacket(wire)).toEqual(packet);
  });

  it('rejects notes longer than 80 UTF-8 bytes and invalid coordinates', () => {
    const longNote = 'ğ'.repeat(41); // 82 UTF-8 bytes
    expect(() =>
      createSignedPacket<SosPayload>(
        {
          type: 'SOS',
          payload: {
            lat: 41,
            lng: 29,
            accuracyM: 5,
            batteryPct: 50,
            urgency: 1,
            note: longNote,
          },
        },
        kp,
      ),
    ).toThrow(ProtocolError);

    expect(() =>
      createSignedPacket<SosPayload>(
        {
          type: 'SOS',
          payload: { lat: 95, lng: 29, accuracyM: 5, batteryPct: 50, urgency: 1 },
        },
        kp,
      ),
    ).toThrow(ProtocolError);
  });

  it('rejects malformed frames on decode (bad magic, bad version, truncated)', () => {
    const packet = createSignedPacket<SosPayload>(
      {
        type: 'SOS',
        payload: { lat: 41, lng: 29, accuracyM: 5, batteryPct: 50, urgency: 1 },
      },
      kp,
    );
    const wire = encodePacket(packet);

    const badMagic = wire.slice();
    badMagic[0] = 0x00;
    expect(() => decodePacket(badMagic)).toThrow(ProtocolError);

    const badVersion = wire.slice();
    badVersion[2] = 2;
    expect(() => decodePacket(badVersion)).toThrow(ProtocolError);

    const truncated = wire.subarray(0, wire.length - 5);
    expect(() => decodePacket(truncated)).toThrow(ProtocolError);
  });

  it('supports UUID & hex round-trip and Wi-Fi Direct length-prefixed batch streaming', () => {
    const uuid = '019352f0-abcd-7123-8456-0123456789ef';
    expect(bytesToUuid(uuidToBytes(uuid))).toBe(uuid);
    expect(bytesToHex(hexToBytes('deadbeef', 4))).toBe('deadbeef');

    const p1 = encodePacket(
      createSignedPacket<SosPayload>(
        { type: 'SOS', payload: { lat: 41, lng: 29, accuracyM: 5, batteryPct: 50, urgency: 1 } },
        kp,
      ),
    );
    const p2 = encodePacket(
      createSignedPacket<SafePayload>(
        { type: 'SAFE', payload: { batteryPct: 80, contactHashes: [] } },
        kp,
      ),
    );

    const batch = encodeWfdBatch([p1, p2]);
    // Simulate partial TCP read splitting second frame in half
    const splitPoint = 4 + p1.length + 10;
    const part1 = decodeWfdBatch(batch.subarray(0, splitPoint));
    expect(part1.frames).toHaveLength(1);
    expect(part1.frames[0]).toEqual(p1);
    expect(part1.remainder.length).toBe(10);

    const combined = new Uint8Array(part1.remainder.length + (batch.length - splitPoint));
    combined.set(part1.remainder, 0);
    combined.set(batch.subarray(splitPoint), part1.remainder.length);

    const part2 = decodeWfdBatch(combined);
    expect(part2.frames).toHaveLength(1);
    expect(part2.frames[0]).toEqual(p2);
    expect(part2.remainder.length).toBe(0);
  });
});
