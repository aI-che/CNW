import { describe, expect, it } from 'vitest';
import {
  createSignedPacket,
  decodePacket,
  DEFAULT_BLE_MAX_FRAGMENT_SIZE,
  encodePacket,
  fragmentPacket,
  FragmentReassembler,
  generateKeyPair,
  ProtocolError,
  type SosPayload,
} from '../src/index.js';

describe('BLE MTU Fragmentation & Reassembly', () => {
  const kp = generateKeyPair();

  it('fragments a ~190B SOS packet for BLE 4.2 (20B ATT) and reassembles cleanly', () => {
    const packet = createSignedPacket<SosPayload>(
      {
        type: 'SOS',
        payload: {
          lat: 41.0082,
          lng: 28.9784,
          accuracyM: 15,
          batteryPct: 24,
          urgency: 1,
          peopleCount: 2,
          note: 'Enkaz altı 2 kişi',
        },
      },
      kp,
    );
    const wire = encodePacket(packet);
    const frags = fragmentPacket(wire);

    expect(frags.length).toBe(Math.ceil(wire.length / (DEFAULT_BLE_MAX_FRAGMENT_SIZE - 3)));
    for (const f of frags) {
      expect(f.length).toBeLessThanOrEqual(DEFAULT_BLE_MAX_FRAGMENT_SIZE);
      expect(f[2]).toBe(frags.length);
    }

    const reassembler = new FragmentReassembler();
    let result: Uint8Array | null = null;
    for (let i = 0; i < frags.length; i++) {
      result = reassembler.addFragment(frags[i]!, 'peer-a', 1000 + i * 10);
      if (i < frags.length - 1) {
        expect(result).toBeNull();
      }
    }

    expect(result).not.toBeNull();
    expect(result).toEqual(wire);
    expect(decodePacket(result!)).toEqual(packet);
    expect(reassembler.pendingCount).toBe(0);
  });

  it('handles out-of-order and duplicate fragments', () => {
    const data = new Uint8Array(60).map((_, i) => i);
    const frags = fragmentPacket(data, { maxFragmentSize: 20, msgShortId: 42 });
    expect(frags.length).toBe(4);

    const reassembler = new FragmentReassembler();
    expect(reassembler.addFragment(frags[2]!, 'peer-1', 100)).toBeNull();
    expect(reassembler.addFragment(frags[0]!, 'peer-1', 110)).toBeNull();
    // Duplicate of frag 2
    expect(reassembler.addFragment(frags[2]!, 'peer-1', 120)).toBeNull();
    expect(reassembler.addFragment(frags[3]!, 'peer-1', 130)).toBeNull();
    const assembled = reassembler.addFragment(frags[1]!, 'peer-1', 140);
    expect(assembled).toEqual(data);
  });

  it('isolates simultaneous peers using the same msgShortId and handles single-fragment fast path', () => {
    const d1 = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    const d2 = new Uint8Array([9, 8, 7, 6, 5, 4, 3, 2, 1, 0]);
    const f1 = fragmentPacket(d1, { maxFragmentSize: 8, msgShortId: 7 }); // 2 frags
    const f2 = fragmentPacket(d2, { maxFragmentSize: 8, msgShortId: 7 }); // 2 frags

    const reassembler = new FragmentReassembler();
    expect(reassembler.addFragment(f1[0]!, 'peer-1', 100)).toBeNull();
    expect(reassembler.addFragment(f2[0]!, 'peer-2', 100)).toBeNull();
    expect(reassembler.addFragment(f2[1]!, 'peer-2', 110)).toEqual(d2);
    expect(reassembler.addFragment(f1[1]!, 'peer-1', 120)).toEqual(d1);

    // Single fragment (e.g., MTU 247 negotiated)
    const single = fragmentPacket(d1, { maxFragmentSize: 244 });
    expect(single).toHaveLength(1);
    expect(reassembler.addFragment(single[0]!, 'peer-3', 200)).toEqual(d1);
  });

  it('prunes timed-out incomplete buffers and rejects invalid fragments', () => {
    const data = new Uint8Array(50).fill(0xaa);
    const frags = fragmentPacket(data, { maxFragmentSize: 20, msgShortId: 9 });
    const reassembler = new FragmentReassembler({ timeoutMs: 5000, maxPending: 2 });

    reassembler.addFragment(frags[0]!, 'peer-1', 1000);
    expect(reassembler.pendingCount).toBe(1);
    expect(reassembler.prune(7000)).toBe(1);
    expect(reassembler.pendingCount).toBe(0);

    expect(() => reassembler.addFragment(new Uint8Array([1, 0, 2]))).toThrow(ProtocolError);
    expect(() => reassembler.addFragment(new Uint8Array([1, 2, 2, 0xaa]))).toThrow(ProtocolError);
    expect(() => fragmentPacket(new Uint8Array(0))).toThrow(ProtocolError);
  });
});
