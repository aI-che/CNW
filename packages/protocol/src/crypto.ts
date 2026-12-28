import * as ed25519 from '@noble/ed25519';
import { sha256 } from '@noble/hashes/sha256';
import { sha512 } from '@noble/hashes/sha512';
import {
  buildSigningPreimage,
  bytesToHex,
  bytesToUuid,
  hexToBytes,
  uuidToBytes,
} from './binary.js';
import {
  CONTACT_HASH_BYTES,
  DEFAULT_CONTACT_SALT,
  DEFAULT_PRIORITY_BY_TYPE,
  DEFAULT_TTL,
  KeyPair,
  MeshPacket,
  PacketPayload,
  PacketType,
  Priority,
  PRIVATE_KEY_BYTES,
  PROTOCOL_VERSION,
  ProtocolError,
  PUBKEY_BYTES,
  SIGNATURE_SIZE,
  TRACE_ID_BYTES,
  UnsignedMeshPacket,
} from './types.js';

// Enable synchronous Ed25519 operations in both Node.js and Browser environments.
ed25519.etc.sha512Sync = (...messages: Uint8Array[]): Uint8Array =>
  sha512(ed25519.etc.concatBytes(...messages));
ed25519.etc.sha512Async = async (...messages: Uint8Array[]): Promise<Uint8Array> =>
  sha512(ed25519.etc.concatBytes(...messages));

const textEncoder = new TextEncoder();

export function randomBytes(length: number): Uint8Array {
  const out = new Uint8Array(length);
  globalThis.crypto.getRandomValues(out);
  return out;
}

/**
 * Generates a fresh Ed25519 keypair (hex-encoded 32-byte private seed and 32-byte public key).
 */
export function generateKeyPair(): KeyPair {
  const privBytes = ed25519.utils.randomPrivateKey();
  const pubBytes = ed25519.getPublicKey(privBytes);
  return {
    privateKey: bytesToHex(privBytes),
    publicKey: bytesToHex(pubBytes),
  };
}

/**
 * Derives an Ed25519 keypair deterministically from a 32-byte hex private key seed.
 */
export function keyPairFromPrivateKey(privateKeyHex: string): KeyPair {
  const privBytes = hexToBytes(privateKeyHex, PRIVATE_KEY_BYTES);
  const pubBytes = ed25519.getPublicKey(privBytes);
  return {
    privateKey: bytesToHex(privBytes),
    publicKey: bytesToHex(pubBytes),
  };
}

/**
 * Generates an RFC 9562 UUIDv7 (time-ordered 48-bit ms timestamp + 74 random bits).
 */
export function generatePacketId(timestampMs = Date.now()): string {
  if (!Number.isSafeInteger(timestampMs) || timestampMs < 0) {
    throw new ProtocolError('INVALID_TIMESTAMP', `Invalid UUIDv7 timestamp: ${timestampMs}`);
  }
  const bytes = randomBytes(16);
  // 48-bit big-endian Unix timestamp in ms
  const tsBig = BigInt(timestampMs);
  bytes[0] = Number((tsBig >> 40n) & 0xffn);
  bytes[1] = Number((tsBig >> 32n) & 0xffn);
  bytes[2] = Number((tsBig >> 24n) & 0xffn);
  bytes[3] = Number((tsBig >> 16n) & 0xffn);
  bytes[4] = Number((tsBig >> 8n) & 0xffn);
  bytes[5] = Number(tsBig & 0xffn);

  // Version 7 (0111)
  bytes[6] = (bytes[6]! & 0x0f) | 0x70;
  // Variant RFC 4122 (10xx)
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;

  return bytesToUuid(bytes);
}

/**
 * Extracts the 48-bit Unix ms timestamp from a UUIDv7 string.
 */
export function extractPacketIdTimestamp(packetId: string): number {
  const bytes = uuidToBytes(packetId);
  let ts = 0n;
  for (let i = 0; i < 6; i++) {
    ts = (ts << 8n) | BigInt(bytes[i]!);
  }
  return Number(ts);
}

/**
 * Derives a compact 4-byte (8 lowercase hex char) short relay ID from a 32-byte public key.
 */
export function deriveShortNodeId(pubKeyHex: string): string {
  const bytes = hexToBytes(pubKeyHex, PUBKEY_BYTES);
  return bytesToHex(bytes.subarray(0, TRACE_ID_BYTES));
}

/**
 * Signs the immutable header + payload of an unsigned packet with Ed25519.
 */
export function signPacket<T extends PacketPayload>(
  packet: UnsignedMeshPacket<T>,
  privateKeyHex: string,
): MeshPacket<T> {
  const privBytes = hexToBytes(privateKeyHex, PRIVATE_KEY_BYTES);
  const expectedPub = bytesToHex(ed25519.getPublicKey(privBytes));
  if (packet.senderPubKey.toLowerCase() !== expectedPub) {
    throw new ProtocolError(
      'KEY_MISMATCH',
      'senderPubKey does not match the provided privateKey',
    );
  }
  const preimage = buildSigningPreimage(packet);
  const sigBytes = ed25519.sign(preimage, privBytes);
  return {
    ...packet,
    senderPubKey: expectedPub,
    signature: bytesToHex(sigBytes),
  };
}

/**
 * Verifies the Ed25519 signature of a MeshPacket over its canonical immutable header + payload.
 * Returns false on any malformed key, signature, payload, or cryptographic mismatch.
 */
export function verifyPacketSignature(packet: MeshPacket): boolean {
  try {
    const pubBytes = hexToBytes(packet.senderPubKey, PUBKEY_BYTES);
    const sigBytes = hexToBytes(packet.signature, SIGNATURE_SIZE);
    const preimage = buildSigningPreimage(packet);
    return ed25519.verify(sigBytes, preimage, pubBytes);
  } catch {
    return false;
  }
}

export interface CreateSignedPacketParams<T extends PacketPayload> {
  type: PacketType;
  payload: T;
  priority?: Priority;
  ttl?: number;
  hopCount?: number;
  packetId?: string;
  createdAt?: number;
  trace?: string[];
}

/**
 * Convenience builder that creates and signs a complete MeshPacket from a keypair.
 */
export function createSignedPacket<T extends PacketPayload>(
  params: CreateSignedPacketParams<T>,
  keyPair: KeyPair,
): MeshPacket<T> {
  const createdAt = params.createdAt ?? Date.now();
  const unsigned: UnsignedMeshPacket<T> = {
    version: PROTOCOL_VERSION,
    packetId: params.packetId ?? generatePacketId(createdAt),
    type: params.type,
    priority: params.priority ?? DEFAULT_PRIORITY_BY_TYPE[params.type],
    ttl: params.ttl ?? DEFAULT_TTL,
    hopCount: params.hopCount ?? 0,
    createdAt,
    senderPubKey: keyPair.publicKey.toLowerCase(),
    payload: params.payload,
    ...(params.trace ? { trace: params.trace } : {}),
  };
  return signPacket(unsigned, keyPair.privateKey);
}

/**
 * Normalizes a phone number or email before hashing so senders and servers match reliably.
 * - Emails: trimmed and lowercased.
 * - Phone numbers: strips spaces, dashes, parens; keeps optional leading '+'.
 */
export function normalizeContact(contact: string): string {
  const trimmed = contact.trim();
  if (trimmed.includes('@')) {
    return trimmed.toLowerCase();
  }
  const hasPlus = trimmed.startsWith('+');
  const digits = trimmed.replace(/\D/g, '');
  return hasPlus ? `+${digits}` : digits;
}

/**
 * Computes the privacy-preserving 8-byte (16 lowercase hex char) salted SHA-256 prefix
 * for an emergency contact phone number or email (SECURITY.md Section 2).
 */
export function hashContact(contact: string, salt = DEFAULT_CONTACT_SALT): string {
  const normalized = normalizeContact(contact);
  if (normalized.length === 0) {
    throw new ProtocolError('INVALID_CONTACT', 'Contact must not be empty');
  }
  const digest = sha256(textEncoder.encode(`${normalized}${salt}`));
  return bytesToHex(digest.subarray(0, CONTACT_HASH_BYTES));
}

/**
 * Computes full SHA-256 hex digest of a string or byte array (Node & Browser compatible).
 */
export function sha256Hex(input: string | Uint8Array): string {
  const data = typeof input === 'string' ? textEncoder.encode(input) : input;
  return bytesToHex(sha256(data));
}
