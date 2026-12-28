import {
  AckPayload,
  BeaconPayload,
  CODE_TO_PACKET_TYPE,
  CONTACT_HASH_BYTES,
  FIXED_OVERHEAD_SIZE,
  HEADER_SIZE,
  MAX_CONTACT_HASHES,
  MAX_GATEWAY_ID_BYTES,
  MAX_NOTE_BYTES,
  MAX_TRACE_ENTRIES,
  MeshPacket,
  PACKET_TYPE_CODE,
  PacketPayload,
  PacketType,
  Priority,
  PROTOCOL_MAGIC,
  PROTOCOL_VERSION,
  ProtocolError,
  PUBKEY_BYTES,
  SafePayload,
  SIGNATURE_SIZE,
  SosPayload,
  SUMMARY_HASH_BYTES,
  TRACE_ID_BYTES,
  TRANSPORT_BIT,
  TransportCapability,
  UnsignedMeshPacket,
  Urgency,
  UUID_BYTES,
} from './types.js';

export const COORD_SCALE = 1e7;

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder('utf-8', { fatal: true });

const HEX_REGEX = /^[0-9a-fA-F]+$/;
const UUID_REGEX = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

const SOS_FLAG_PEOPLE_COUNT = 0x01;
const SOS_FLAG_NOTE = 0x02;
const SOS_FLAG_CONTACTS = 0x04;

const SAFE_FLAG_LOCATION = 0x01;
const SAFE_FLAG_ACCURACY = 0x02;
const SAFE_FLAG_NOTE = 0x04;

const BEACON_FLAG_SUMMARY_HASH = 0x01;
const BEACON_FLAG_LOCATION = 0x02;

export function bytesToHex(bytes: Uint8Array): string {
  let hex = '';
  for (let i = 0; i < bytes.length; i++) {
    hex += bytes[i]!.toString(16).padStart(2, '0');
  }
  return hex;
}

export function isValidHex(hex: string, expectedBytes?: number): boolean {
  if (typeof hex !== 'string' || hex.length === 0 || hex.length % 2 !== 0) {
    return false;
  }
  if (expectedBytes !== undefined && hex.length !== expectedBytes * 2) {
    return false;
  }
  return HEX_REGEX.test(hex);
}

export function hexToBytes(hex: string, expectedBytes?: number): Uint8Array {
  if (!isValidHex(hex, expectedBytes)) {
    throw new ProtocolError(
      'INVALID_HEX',
      `Invalid hex string${expectedBytes !== undefined ? ` (expected ${expectedBytes} bytes)` : ''}`,
    );
  }
  const len = hex.length / 2;
  const out = new Uint8Array(len);
  for (let i = 0; i < len; i++) {
    out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

export function isValidUuid(uuid: string): boolean {
  return typeof uuid === 'string' && UUID_REGEX.test(uuid);
}

export function uuidToBytes(uuid: string): Uint8Array {
  if (!isValidUuid(uuid)) {
    throw new ProtocolError('INVALID_UUID', `Invalid UUID: ${uuid}`);
  }
  const stripped = uuid.replace(/-/g, '');
  return hexToBytes(stripped, UUID_BYTES);
}

export function bytesToUuid(bytes: Uint8Array): string {
  if (bytes.length !== UUID_BYTES) {
    throw new ProtocolError('INVALID_UUID', `Expected ${UUID_BYTES} bytes for UUID`);
  }
  const hex = bytesToHex(bytes);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

export function concatBytes(...chunks: Uint8Array[]): Uint8Array {
  let total = 0;
  for (const c of chunks) {
    total += c.length;
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.length;
  }
  return out;
}

function writeUint64BE(view: DataView, offset: number, value: number): void {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new ProtocolError('INVALID_TIMESTAMP', `Invalid uint64 timestamp: ${value}`);
  }
  view.setBigUint64(offset, BigInt(value), false);
}

function readUint64BE(view: DataView, offset: number): number {
  const big = view.getBigUint64(offset, false);
  if (big > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new ProtocolError('INVALID_TIMESTAMP', 'Timestamp exceeds JS safe integer range');
  }
  return Number(big);
}

function encodeCoord(value: number, min: number, max: number, fieldName: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) {
    throw new ProtocolError('INVALID_COORD', `Invalid ${fieldName}: ${value}`);
  }
  return Math.round(value * COORD_SCALE);
}

function decodeCoord(raw: number, min: number, max: number, fieldName: string): number {
  const value = raw / COORD_SCALE;
  if (value < min || value > max) {
    throw new ProtocolError('INVALID_COORD', `Decoded ${fieldName} out of range: ${value}`);
  }
  return value;
}

function validateUint8(value: number, max: number, fieldName: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > max) {
    throw new ProtocolError('INVALID_FIELD', `Invalid ${fieldName}: ${value} (expected 0..${max})`);
  }
  return value;
}

function validateUint16(value: number, fieldName: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 0xffff) {
    throw new ProtocolError('INVALID_FIELD', `Invalid ${fieldName}: ${value} (expected 0..65535)`);
  }
  return Math.round(value);
}

function encodeUtf8Limited(value: string, maxBytes: number, fieldName: string): Uint8Array {
  if (typeof value !== 'string') {
    throw new ProtocolError('INVALID_FIELD', `${fieldName} must be a string`);
  }
  const encoded = textEncoder.encode(value);
  if (encoded.length > maxBytes) {
    throw new ProtocolError(
      'FIELD_TOO_LONG',
      `${fieldName} exceeds max ${maxBytes} UTF-8 bytes (got ${encoded.length})`,
    );
  }
  return encoded;
}

function encodeContactHashes(hashes: string[]): Uint8Array {
  if (!Array.isArray(hashes) || hashes.length > MAX_CONTACT_HASHES) {
    throw new ProtocolError(
      'INVALID_CONTACTS',
      `contactHashes must be an array of at most ${MAX_CONTACT_HASHES} items`,
    );
  }
  const out = new Uint8Array(1 + hashes.length * CONTACT_HASH_BYTES);
  out[0] = hashes.length;
  for (let i = 0; i < hashes.length; i++) {
    const h = hexToBytes(hashes[i]!, CONTACT_HASH_BYTES);
    out.set(h, 1 + i * CONTACT_HASH_BYTES);
  }
  return out;
}

function decodeContactHashes(
  bytes: Uint8Array,
  offset: number,
): { hashes: string[]; nextOffset: number } {
  if (offset >= bytes.length) {
    throw new ProtocolError('TRUNCATED_PAYLOAD', 'Unexpected end of payload reading contact count');
  }
  const count = bytes[offset]!;
  if (count > MAX_CONTACT_HASHES) {
    throw new ProtocolError('INVALID_CONTACTS', `Contact hash count ${count} exceeds maximum`);
  }
  const end = offset + 1 + count * CONTACT_HASH_BYTES;
  if (end > bytes.length) {
    throw new ProtocolError('TRUNCATED_PAYLOAD', 'Unexpected end of payload reading contact hashes');
  }
  const hashes: string[] = [];
  let cursor = offset + 1;
  for (let i = 0; i < count; i++) {
    hashes.push(bytesToHex(bytes.subarray(cursor, cursor + CONTACT_HASH_BYTES)));
    cursor += CONTACT_HASH_BYTES;
  }
  return { hashes, nextOffset: end };
}

function encodeSosPayload(payload: SosPayload): Uint8Array {
  const latInt = encodeCoord(payload.lat, -90, 90, 'lat');
  const lngInt = encodeCoord(payload.lng, -180, 180, 'lng');
  const accuracy = validateUint16(payload.accuracyM, 'accuracyM');
  const battery = validateUint8(payload.batteryPct, 100, 'batteryPct');
  if (payload.urgency !== 1 && payload.urgency !== 2 && payload.urgency !== 3) {
    throw new ProtocolError('INVALID_FIELD', `Invalid urgency: ${String(payload.urgency)}`);
  }

  let flags = 0;
  let peopleCountByte: Uint8Array | null = null;
  if (payload.peopleCount !== undefined) {
    flags |= SOS_FLAG_PEOPLE_COUNT;
    peopleCountByte = new Uint8Array([validateUint8(payload.peopleCount, 255, 'peopleCount')]);
  }

  let noteChunk: Uint8Array | null = null;
  if (payload.note !== undefined && payload.note.length > 0) {
    flags |= SOS_FLAG_NOTE;
    const noteBytes = encodeUtf8Limited(payload.note, MAX_NOTE_BYTES, 'note');
    noteChunk = new Uint8Array(1 + noteBytes.length);
    noteChunk[0] = noteBytes.length;
    noteChunk.set(noteBytes, 1);
  }

  let contactsChunk: Uint8Array | null = null;
  if (payload.contactHashes !== undefined && payload.contactHashes.length > 0) {
    flags |= SOS_FLAG_CONTACTS;
    contactsChunk = encodeContactHashes(payload.contactHashes);
  }

  const fixed = new Uint8Array(13);
  const view = new DataView(fixed.buffer);
  view.setUint8(0, flags);
  view.setInt32(1, latInt, false);
  view.setInt32(5, lngInt, false);
  view.setUint16(9, accuracy, false);
  view.setUint8(11, battery);
  view.setUint8(12, payload.urgency);

  const parts: Uint8Array[] = [fixed];
  if (peopleCountByte) parts.push(peopleCountByte);
  if (noteChunk) parts.push(noteChunk);
  if (contactsChunk) parts.push(contactsChunk);
  return concatBytes(...parts);
}

function decodeSosPayload(bytes: Uint8Array): SosPayload {
  if (bytes.length < 13) {
    throw new ProtocolError('TRUNCATED_PAYLOAD', 'SOS payload too short');
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const flags = view.getUint8(0);
  if ((flags & ~0x07) !== 0) {
    throw new ProtocolError('INVALID_PAYLOAD', `Unknown SOS flags: 0x${flags.toString(16)}`);
  }
  const lat = decodeCoord(view.getInt32(1, false), -90, 90, 'lat');
  const lng = decodeCoord(view.getInt32(5, false), -180, 180, 'lng');
  const accuracyM = view.getUint16(9, false);
  const batteryPct = view.getUint8(11);
  if (batteryPct > 100) {
    throw new ProtocolError('INVALID_PAYLOAD', `Invalid batteryPct: ${batteryPct}`);
  }
  const urgencyRaw = view.getUint8(12);
  if (urgencyRaw !== 1 && urgencyRaw !== 2 && urgencyRaw !== 3) {
    throw new ProtocolError('INVALID_PAYLOAD', `Invalid urgency: ${urgencyRaw}`);
  }
  const urgency: Urgency = urgencyRaw;

  const result: SosPayload = { lat, lng, accuracyM, batteryPct, urgency };
  let offset = 13;

  if (flags & SOS_FLAG_PEOPLE_COUNT) {
    if (offset >= bytes.length) {
      throw new ProtocolError('TRUNCATED_PAYLOAD', 'Missing peopleCount in SOS payload');
    }
    result.peopleCount = bytes[offset]!;
    offset += 1;
  }

  if (flags & SOS_FLAG_NOTE) {
    if (offset >= bytes.length) {
      throw new ProtocolError('TRUNCATED_PAYLOAD', 'Missing note length in SOS payload');
    }
    const noteLen = bytes[offset]!;
    offset += 1;
    if (noteLen > MAX_NOTE_BYTES || offset + noteLen > bytes.length) {
      throw new ProtocolError('INVALID_PAYLOAD', 'Invalid note length in SOS payload');
    }
    result.note = textDecoder.decode(bytes.subarray(offset, offset + noteLen));
    offset += noteLen;
  }

  if (flags & SOS_FLAG_CONTACTS) {
    const { hashes, nextOffset } = decodeContactHashes(bytes, offset);
    result.contactHashes = hashes;
    offset = nextOffset;
  }

  if (offset !== bytes.length) {
    throw new ProtocolError('TRAILING_BYTES', 'Unexpected trailing bytes in SOS payload');
  }
  return result;
}

function encodeSafePayload(payload: SafePayload): Uint8Array {
  const battery = validateUint8(payload.batteryPct, 100, 'batteryPct');
  const hasLat = payload.lat !== undefined;
  const hasLng = payload.lng !== undefined;
  if (hasLat !== hasLng) {
    throw new ProtocolError('INVALID_PAYLOAD', 'SAFE payload must provide both lat and lng or neither');
  }

  let flags = 0;
  const parts: Uint8Array[] = [];

  const header = new Uint8Array(2);
  parts.push(header);

  if (hasLat && hasLng) {
    flags |= SAFE_FLAG_LOCATION;
    const loc = new Uint8Array(8);
    const view = new DataView(loc.buffer);
    view.setInt32(0, encodeCoord(payload.lat!, -90, 90, 'lat'), false);
    view.setInt32(4, encodeCoord(payload.lng!, -180, 180, 'lng'), false);
    parts.push(loc);
  }

  if (payload.accuracyM !== undefined) {
    flags |= SAFE_FLAG_ACCURACY;
    const acc = new Uint8Array(2);
    new DataView(acc.buffer).setUint16(0, validateUint16(payload.accuracyM, 'accuracyM'), false);
    parts.push(acc);
  }

  if (payload.note !== undefined && payload.note.length > 0) {
    flags |= SAFE_FLAG_NOTE;
    const noteBytes = encodeUtf8Limited(payload.note, MAX_NOTE_BYTES, 'note');
    const chunk = new Uint8Array(1 + noteBytes.length);
    chunk[0] = noteBytes.length;
    chunk.set(noteBytes, 1);
    parts.push(chunk);
  }

  parts.push(encodeContactHashes(payload.contactHashes));

  header[0] = flags;
  header[1] = battery;

  return concatBytes(...parts);
}

function decodeSafePayload(bytes: Uint8Array): SafePayload {
  if (bytes.length < 3) {
    throw new ProtocolError('TRUNCATED_PAYLOAD', 'SAFE payload too short');
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const flags = view.getUint8(0);
  if ((flags & ~0x07) !== 0) {
    throw new ProtocolError('INVALID_PAYLOAD', `Unknown SAFE flags: 0x${flags.toString(16)}`);
  }
  const batteryPct = view.getUint8(1);
  if (batteryPct > 100) {
    throw new ProtocolError('INVALID_PAYLOAD', `Invalid batteryPct: ${batteryPct}`);
  }

  let offset = 2;
  const result: SafePayload = { batteryPct, contactHashes: [] };

  if (flags & SAFE_FLAG_LOCATION) {
    if (offset + 8 > bytes.length) {
      throw new ProtocolError('TRUNCATED_PAYLOAD', 'Truncated location in SAFE payload');
    }
    result.lat = decodeCoord(view.getInt32(offset, false), -90, 90, 'lat');
    result.lng = decodeCoord(view.getInt32(offset + 4, false), -180, 180, 'lng');
    offset += 8;
  }

  if (flags & SAFE_FLAG_ACCURACY) {
    if (offset + 2 > bytes.length) {
      throw new ProtocolError('TRUNCATED_PAYLOAD', 'Truncated accuracy in SAFE payload');
    }
    result.accuracyM = view.getUint16(offset, false);
    offset += 2;
  }

  if (flags & SAFE_FLAG_NOTE) {
    if (offset >= bytes.length) {
      throw new ProtocolError('TRUNCATED_PAYLOAD', 'Missing note length in SAFE payload');
    }
    const noteLen = bytes[offset]!;
    offset += 1;
    if (noteLen > MAX_NOTE_BYTES || offset + noteLen > bytes.length) {
      throw new ProtocolError('INVALID_PAYLOAD', 'Invalid note length in SAFE payload');
    }
    result.note = textDecoder.decode(bytes.subarray(offset, offset + noteLen));
    offset += noteLen;
  }

  const { hashes, nextOffset } = decodeContactHashes(bytes, offset);
  result.contactHashes = hashes;
  offset = nextOffset;

  if (offset !== bytes.length) {
    throw new ProtocolError('TRAILING_BYTES', 'Unexpected trailing bytes in SAFE payload');
  }
  return result;
}

function encodeAckPayload(payload: AckPayload): Uint8Array {
  const ackIdBytes = uuidToBytes(payload.ackPacketId);
  const gwBytes = encodeUtf8Limited(payload.gatewayId, MAX_GATEWAY_ID_BYTES, 'gatewayId');
  if (gwBytes.length === 0) {
    throw new ProtocolError('INVALID_PAYLOAD', 'gatewayId must not be empty');
  }
  const out = new Uint8Array(UUID_BYTES + 8 + 1 + gwBytes.length);
  out.set(ackIdBytes, 0);
  const view = new DataView(out.buffer);
  writeUint64BE(view, UUID_BYTES, payload.receivedAt);
  out[UUID_BYTES + 8] = gwBytes.length;
  out.set(gwBytes, UUID_BYTES + 9);
  return out;
}

function decodeAckPayload(bytes: Uint8Array): AckPayload {
  if (bytes.length < UUID_BYTES + 8 + 2) {
    throw new ProtocolError('TRUNCATED_PAYLOAD', 'ACK payload too short');
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const ackPacketId = bytesToUuid(bytes.subarray(0, UUID_BYTES));
  const receivedAt = readUint64BE(view, UUID_BYTES);
  const gwLen = bytes[UUID_BYTES + 8]!;
  if (gwLen === 0 || gwLen > MAX_GATEWAY_ID_BYTES || UUID_BYTES + 9 + gwLen !== bytes.length) {
    throw new ProtocolError('INVALID_PAYLOAD', 'Invalid gatewayId length in ACK payload');
  }
  const gatewayId = textDecoder.decode(bytes.subarray(UUID_BYTES + 9, UUID_BYTES + 9 + gwLen));
  return { ackPacketId, gatewayId, receivedAt };
}

function encodeBeaconPayload(payload: BeaconPayload): Uint8Array {
  const battery = validateUint8(payload.batteryPct, 100, 'batteryPct');
  if (!Array.isArray(payload.transports)) {
    throw new ProtocolError('INVALID_PAYLOAD', 'transports must be an array');
  }
  let transportMask = 0;
  for (const t of payload.transports) {
    const bit = TRANSPORT_BIT[t];
    if (bit === undefined) {
      throw new ProtocolError('INVALID_PAYLOAD', `Unknown transport capability: ${String(t)}`);
    }
    transportMask |= bit;
  }

  let flags = 0;
  const parts: Uint8Array[] = [];
  const header = new Uint8Array(3);
  parts.push(header);

  if (payload.summaryHash !== undefined) {
    flags |= BEACON_FLAG_SUMMARY_HASH;
    parts.push(hexToBytes(payload.summaryHash, SUMMARY_HASH_BYTES));
  }

  const hasLat = payload.lat !== undefined;
  const hasLng = payload.lng !== undefined;
  if (hasLat !== hasLng) {
    throw new ProtocolError('INVALID_PAYLOAD', 'BEACON payload must provide both lat and lng or neither');
  }
  if (hasLat && hasLng) {
    flags |= BEACON_FLAG_LOCATION;
    const loc = new Uint8Array(8);
    const view = new DataView(loc.buffer);
    view.setInt32(0, encodeCoord(payload.lat!, -90, 90, 'lat'), false);
    view.setInt32(4, encodeCoord(payload.lng!, -180, 180, 'lng'), false);
    parts.push(loc);
  }

  header[0] = flags;
  header[1] = battery;
  header[2] = transportMask;

  return concatBytes(...parts);
}

function decodeBeaconPayload(bytes: Uint8Array): BeaconPayload {
  if (bytes.length < 3) {
    throw new ProtocolError('TRUNCATED_PAYLOAD', 'BEACON payload too short');
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const flags = view.getUint8(0);
  if ((flags & ~0x03) !== 0) {
    throw new ProtocolError('INVALID_PAYLOAD', `Unknown BEACON flags: 0x${flags.toString(16)}`);
  }
  const batteryPct = view.getUint8(1);
  if (batteryPct > 100) {
    throw new ProtocolError('INVALID_PAYLOAD', `Invalid batteryPct: ${batteryPct}`);
  }
  const transportMask = view.getUint8(2);
  if ((transportMask & ~0x07) !== 0) {
    throw new ProtocolError('INVALID_PAYLOAD', `Unknown transport bitmask: 0x${transportMask.toString(16)}`);
  }
  const transports: TransportCapability[] = [];
  if (transportMask & TRANSPORT_BIT.BLE) transports.push('BLE');
  if (transportMask & TRANSPORT_BIT.WFD) transports.push('WFD');
  if (transportMask & TRANSPORT_BIT.GW) transports.push('GW');

  let offset = 3;
  const result: BeaconPayload = { batteryPct, transports };

  if (flags & BEACON_FLAG_SUMMARY_HASH) {
    if (offset + SUMMARY_HASH_BYTES > bytes.length) {
      throw new ProtocolError('TRUNCATED_PAYLOAD', 'Truncated summaryHash in BEACON payload');
    }
    result.summaryHash = bytesToHex(bytes.subarray(offset, offset + SUMMARY_HASH_BYTES));
    offset += SUMMARY_HASH_BYTES;
  }

  if (flags & BEACON_FLAG_LOCATION) {
    if (offset + 8 > bytes.length) {
      throw new ProtocolError('TRUNCATED_PAYLOAD', 'Truncated location in BEACON payload');
    }
    result.lat = decodeCoord(view.getInt32(offset, false), -90, 90, 'lat');
    result.lng = decodeCoord(view.getInt32(offset + 4, false), -180, 180, 'lng');
    offset += 8;
  }

  if (offset !== bytes.length) {
    throw new ProtocolError('TRAILING_BYTES', 'Unexpected trailing bytes in BEACON payload');
  }
  return result;
}

export function encodePayload(type: PacketType, payload: PacketPayload): Uint8Array {
  switch (type) {
    case 'SOS':
      return encodeSosPayload(payload as SosPayload);
    case 'SAFE':
      return encodeSafePayload(payload as SafePayload);
    case 'ACK':
      return encodeAckPayload(payload as AckPayload);
    case 'BEACON':
      return encodeBeaconPayload(payload as BeaconPayload);
    default:
      throw new ProtocolError('INVALID_TYPE', `Unsupported packet type: ${String(type)}`);
  }
}

export function decodePayload(type: PacketType, bytes: Uint8Array): PacketPayload {
  switch (type) {
    case 'SOS':
      return decodeSosPayload(bytes);
    case 'SAFE':
      return decodeSafePayload(bytes);
    case 'ACK':
      return decodeAckPayload(bytes);
    case 'BEACON':
      return decodeBeaconPayload(bytes);
    default:
      throw new ProtocolError('INVALID_TYPE', `Unsupported packet type: ${String(type)}`);
  }
}

/**
 * Builds the canonical byte preimage covered by the Ed25519 signature.
 * Excludes mutable relay fields (ttl, hopCount, trace):
 * version (1B) || type (1B) || priority (1B) || packetId (16B) || createdAt (8B BE)
 * || senderPubKey (32B) || payloadLen (2B BE) || payload (N bytes)
 */
export function buildSigningPreimage(packet: UnsignedMeshPacket | MeshPacket): Uint8Array {
  if (packet.version !== PROTOCOL_VERSION) {
    throw new ProtocolError('UNSUPPORTED_VERSION', `Unsupported version: ${String(packet.version)}`);
  }
  const typeCode = PACKET_TYPE_CODE[packet.type];
  if (typeCode === undefined) {
    throw new ProtocolError('INVALID_TYPE', `Unknown packet type: ${String(packet.type)}`);
  }
  const priority = validateUint8(packet.priority, 3, 'priority');
  const packetIdBytes = uuidToBytes(packet.packetId);
  const pubKeyBytes = hexToBytes(packet.senderPubKey, PUBKEY_BYTES);
  const payloadBytes = encodePayload(packet.type, packet.payload);
  if (payloadBytes.length > 0xffff) {
    throw new ProtocolError('PAYLOAD_TOO_LARGE', 'Encoded payload exceeds 65535 bytes');
  }

  const preimage = new Uint8Array(1 + 1 + 1 + UUID_BYTES + 8 + PUBKEY_BYTES + 2 + payloadBytes.length);
  const view = new DataView(preimage.buffer);
  let offset = 0;
  view.setUint8(offset++, PROTOCOL_VERSION);
  view.setUint8(offset++, typeCode);
  view.setUint8(offset++, priority);
  preimage.set(packetIdBytes, offset);
  offset += UUID_BYTES;
  writeUint64BE(view, offset, packet.createdAt);
  offset += 8;
  preimage.set(pubKeyBytes, offset);
  offset += PUBKEY_BYTES;
  view.setUint16(offset, payloadBytes.length, false);
  offset += 2;
  preimage.set(payloadBytes, offset);
  return preimage;
}

/**
 * Encodes a MeshPacket into the compact binary wire frame (PROTOCOL.md Section 4).
 * Without trace: strictly 129 + payloadBytes.length bytes.
 * With non-empty trace: appends 1-byte count + count * 4 bytes after the 64-byte signature.
 */
export function encodePacket(packet: MeshPacket): Uint8Array {
  if (packet.version !== PROTOCOL_VERSION) {
    throw new ProtocolError('UNSUPPORTED_VERSION', `Unsupported version: ${String(packet.version)}`);
  }
  const typeCode = PACKET_TYPE_CODE[packet.type];
  if (typeCode === undefined) {
    throw new ProtocolError('INVALID_TYPE', `Unknown packet type: ${String(packet.type)}`);
  }
  const priority = validateUint8(packet.priority, 3, 'priority');
  const ttl = validateUint8(packet.ttl, 255, 'ttl');
  const hopCount = validateUint8(packet.hopCount, 255, 'hopCount');
  const packetIdBytes = uuidToBytes(packet.packetId);
  const pubKeyBytes = hexToBytes(packet.senderPubKey, PUBKEY_BYTES);
  const payloadBytes = encodePayload(packet.type, packet.payload);
  if (payloadBytes.length > 0xffff) {
    throw new ProtocolError('PAYLOAD_TOO_LARGE', 'Encoded payload exceeds 65535 bytes');
  }
  const sigBytes = hexToBytes(packet.signature, SIGNATURE_SIZE);

  let traceBytes: Uint8Array | null = null;
  if (packet.trace && packet.trace.length > 0) {
    if (packet.trace.length > MAX_TRACE_ENTRIES) {
      throw new ProtocolError(
        'INVALID_TRACE',
        `Trace length ${packet.trace.length} exceeds max ${MAX_TRACE_ENTRIES}`,
      );
    }
    traceBytes = new Uint8Array(1 + packet.trace.length * TRACE_ID_BYTES);
    traceBytes[0] = packet.trace.length;
    for (let i = 0; i < packet.trace.length; i++) {
      const idBytes = hexToBytes(packet.trace[i]!, TRACE_ID_BYTES);
      traceBytes.set(idBytes, 1 + i * TRACE_ID_BYTES);
    }
  }

  const totalLen = FIXED_OVERHEAD_SIZE + payloadBytes.length + (traceBytes ? traceBytes.length : 0);
  const out = new Uint8Array(totalLen);
  const view = new DataView(out.buffer);

  out[0] = PROTOCOL_MAGIC[0]!;
  out[1] = PROTOCOL_MAGIC[1]!;
  out[2] = PROTOCOL_VERSION;
  out[3] = typeCode;
  out[4] = priority;
  out[5] = ttl;
  out[6] = hopCount;
  out.set(packetIdBytes, 7);
  writeUint64BE(view, 23, packet.createdAt);
  out.set(pubKeyBytes, 31);
  view.setUint16(63, payloadBytes.length, false);
  out.set(payloadBytes, HEADER_SIZE);
  out.set(sigBytes, HEADER_SIZE + payloadBytes.length);
  if (traceBytes) {
    out.set(traceBytes, FIXED_OVERHEAD_SIZE + payloadBytes.length);
  }

  return out;
}

/**
 * Decodes a compact binary wire frame into a MeshPacket.
 * Does NOT verify the Ed25519 signature (call verifyPacketSignature or MeshRouter).
 */
export function decodePacket(bytes: Uint8Array): MeshPacket {
  if (!(bytes instanceof Uint8Array) || bytes.length < FIXED_OVERHEAD_SIZE) {
    throw new ProtocolError(
      'FRAME_TOO_SHORT',
      `Frame must be at least ${FIXED_OVERHEAD_SIZE} bytes (got ${bytes?.length ?? 0})`,
    );
  }
  if (bytes[0] !== PROTOCOL_MAGIC[0] || bytes[1] !== PROTOCOL_MAGIC[1]) {
    throw new ProtocolError('INVALID_MAGIC', 'Invalid magic bytes (expected "CM")');
  }
  const version = bytes[2]!;
  if (version !== PROTOCOL_VERSION) {
    throw new ProtocolError('UNSUPPORTED_VERSION', `Unsupported protocol version: ${version}`);
  }
  const typeCode = bytes[3]!;
  const type = CODE_TO_PACKET_TYPE[typeCode];
  if (!type) {
    throw new ProtocolError('INVALID_TYPE', `Unknown packet type code: 0x${typeCode.toString(16)}`);
  }
  const priorityRaw = bytes[4]!;
  if (priorityRaw > 3) {
    throw new ProtocolError('INVALID_PRIORITY', `Invalid priority: ${priorityRaw}`);
  }
  const priority = priorityRaw as Priority;
  const ttl = bytes[5]!;
  const hopCount = bytes[6]!;

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const packetId = bytesToUuid(bytes.subarray(7, 23));
  const createdAt = readUint64BE(view, 23);
  const senderPubKey = bytesToHex(bytes.subarray(31, 63));
  const payloadLen = view.getUint16(63, false);

  const minExpectedLen = FIXED_OVERHEAD_SIZE + payloadLen;
  if (bytes.length < minExpectedLen) {
    throw new ProtocolError(
      'TRUNCATED_FRAME',
      `Frame truncated: expected at least ${minExpectedLen} bytes, got ${bytes.length}`,
    );
  }

  const payloadBytes = bytes.subarray(HEADER_SIZE, HEADER_SIZE + payloadLen);
  const payload = decodePayload(type, payloadBytes);
  const sigStart = HEADER_SIZE + payloadLen;
  const signature = bytesToHex(bytes.subarray(sigStart, sigStart + SIGNATURE_SIZE));

  const packet: MeshPacket = {
    version: PROTOCOL_VERSION,
    packetId,
    type,
    priority,
    ttl,
    hopCount,
    createdAt,
    senderPubKey,
    payload,
    signature,
  };

  if (bytes.length > minExpectedLen) {
    const traceCount = bytes[minExpectedLen]!;
    if (traceCount === 0 || traceCount > MAX_TRACE_ENTRIES) {
      throw new ProtocolError('INVALID_TRACE', `Invalid trace count: ${traceCount}`);
    }
    const expectedWithTrace = minExpectedLen + 1 + traceCount * TRACE_ID_BYTES;
    if (bytes.length !== expectedWithTrace) {
      throw new ProtocolError(
        'INVALID_FRAME_LENGTH',
        `Expected ${expectedWithTrace} bytes with trace, got ${bytes.length}`,
      );
    }
    const trace: string[] = [];
    let cursor = minExpectedLen + 1;
    for (let i = 0; i < traceCount; i++) {
      trace.push(bytesToHex(bytes.subarray(cursor, cursor + TRACE_ID_BYTES)));
      cursor += TRACE_ID_BYTES;
    }
    packet.trace = trace;
  }

  return packet;
}

/**
 * Encodes one or more binary packet frames with a 4-byte uint32 BE length prefix
 * for Wi-Fi Direct TCP socket batch streaming (PROTOCOL.md Section 5).
 */
export function encodeWfdBatch(frames: Uint8Array[]): Uint8Array {
  let total = 0;
  for (const frame of frames) {
    total += 4 + frame.length;
  }
  const out = new Uint8Array(total);
  const view = new DataView(out.buffer);
  let offset = 0;
  for (const frame of frames) {
    view.setUint32(offset, frame.length, false);
    offset += 4;
    out.set(frame, offset);
    offset += frame.length;
  }
  return out;
}

/**
 * Decodes length-prefixed Wi-Fi Direct frames from a TCP byte stream buffer.
 * Returns decoded complete frames and any trailing incomplete bytes as remainder.
 */
export function decodeWfdBatch(
  buffer: Uint8Array,
  maxFrameSize = 4096,
): { frames: Uint8Array[]; remainder: Uint8Array } {
  const view = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  const frames: Uint8Array[] = [];
  let offset = 0;

  while (offset + 4 <= buffer.length) {
    const len = view.getUint32(offset, false);
    if (len === 0 || len > maxFrameSize) {
      throw new ProtocolError('INVALID_WFD_FRAME', `Invalid WFD frame length: ${len}`);
    }
    if (offset + 4 + len > buffer.length) {
      break;
    }
    frames.push(buffer.slice(offset + 4, offset + 4 + len));
    offset += 4 + len;
  }

  return {
    frames,
    remainder: buffer.slice(offset),
  };
}
