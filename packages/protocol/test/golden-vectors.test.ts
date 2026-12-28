import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  buildSigningPreimage,
  bytesToHex,
  decodePacket,
  encodePacket,
  hashContact,
  hexToBytes,
  keyPairFromPrivateKey,
  normalizeContact,
  signPacket,
  verifyPacketSignature,
  type MeshPacket,
} from '../src/index.js';

interface GoldenVectorsFile {
  version: number;
  description: string;
  contactSalt: string;
  keyPairs: Record<string, { privateKeyHex: string; publicKeyHex: string }>;
  contactHashes: Array<{ input: string; normalized: string; hashHex: string }>;
  packets: Array<{
    name: string;
    signer: string;
    packet: MeshPacket;
    signingPreimageHex: string;
    wireHex: string;
    wireByteLength: number;
  }>;
}

const currentDir = dirname(fileURLToPath(import.meta.url));
const vectorsPath = resolve(currentDir, '../test-vectors/golden-packets.json');
const vectors: GoldenVectorsFile = JSON.parse(readFileSync(vectorsPath, 'utf-8'));

describe('Golden Test Vectors (TS <-> Dart cross-compatibility)', () => {
  it('matches deterministic Ed25519 keypair derivation', () => {
    for (const [name, kp] of Object.entries(vectors.keyPairs)) {
      const derived = keyPairFromPrivateKey(kp.privateKeyHex);
      expect(derived.publicKey, `keyPair ${name}`).toBe(kp.publicKeyHex);
    }
  });

  it('matches deterministic contact normalization and SHA-256 8-byte hash prefixes', () => {
    for (const entry of vectors.contactHashes) {
      expect(normalizeContact(entry.input)).toBe(entry.normalized);
      expect(hashContact(entry.input, vectors.contactSalt)).toBe(entry.hashHex);
    }
  });

  for (const vec of vectors.packets) {
    it(`verifies golden vector: ${vec.name}`, () => {
      const signer = vectors.keyPairs[vec.signer]!;
      expect(signer).toBeDefined();

      // 1. Canonical signing preimage matches byte-for-byte
      const preimage = buildSigningPreimage(vec.packet);
      expect(bytesToHex(preimage)).toBe(vec.signingPreimageHex);

      // 2. Deterministic Ed25519 signature matches byte-for-byte
      const { signature: expectedSig, ...unsigned } = vec.packet;
      const reSigned = signPacket(unsigned, signer.privateKeyHex);
      expect(reSigned.signature).toBe(expectedSig);

      // 3. Signature verification succeeds (including after mutating ttl/hopCount)
      expect(verifyPacketSignature(vec.packet)).toBe(true);
      expect(
        verifyPacketSignature({
          ...vec.packet,
          ttl: Math.max(0, vec.packet.ttl - 3),
          hopCount: vec.packet.hopCount + 3,
        }),
      ).toBe(true);

      // 4. Binary wire encoding matches byte-for-byte
      const wire = encodePacket(vec.packet);
      expect(wire.length).toBe(vec.wireByteLength);
      expect(bytesToHex(wire)).toBe(vec.wireHex);

      if (vec.packet.type === 'SOS' || vec.packet.type === 'SAFE') {
        expect(wire.length).toBeLessThanOrEqual(220);
      }

      // 5. Decoding wire bytes reproduces the exact logical packet
      const decoded = decodePacket(hexToBytes(vec.wireHex));
      expect(decoded).toEqual(vec.packet);
      expect(verifyPacketSignature(decoded)).toBe(true);
    });
  }
});
