export const PROTOCOL_MAGIC = new Uint8Array([0x43, 0x4d]); // "CM"
export const PROTOCOL_VERSION = 1 as const;

export const DEFAULT_TTL = 15;
export const MAX_TTL = 20;

export const HEADER_SIZE = 65; // 2 magic + 1 ver + 1 type + 1 prio + 1 ttl + 1 hop + 16 id + 8 ts + 32 pub + 2 plen
export const SIGNATURE_SIZE = 64;
export const FIXED_OVERHEAD_SIZE = HEADER_SIZE + SIGNATURE_SIZE; // 129 bytes

export const UUID_BYTES = 16;
export const PUBKEY_BYTES = 32;
export const PRIVATE_KEY_BYTES = 32;
export const CONTACT_HASH_BYTES = 8;
export const SUMMARY_HASH_BYTES = 8;
export const TRACE_ID_BYTES = 4;

export const MAX_NOTE_BYTES = 80;
export const MAX_CONTACT_HASHES = 16;
export const MAX_GATEWAY_ID_BYTES = 64;
export const MAX_TRACE_ENTRIES = 32;

export const DEFAULT_CONTACT_SALT = 'cnw-v1-contact-salt';

export type PacketType = 'SOS' | 'SAFE' | 'ACK' | 'BEACON';

export const PACKET_TYPE_CODE: Readonly<Record<PacketType, number>> = {
  SOS: 0x01,
  SAFE: 0x02,
  ACK: 0x03,
  BEACON: 0x04,
};

export const CODE_TO_PACKET_TYPE: Readonly<Record<number, PacketType>> = {
  0x01: 'SOS',
  0x02: 'SAFE',
  0x03: 'ACK',
  0x04: 'BEACON',
};

/** 0 = highest (SOS), 1 = SAFE, 2 = ACK, 3 = BEACON */
export type Priority = 0 | 1 | 2 | 3;

export const DEFAULT_PRIORITY_BY_TYPE: Readonly<Record<PacketType, Priority>> = {
  SOS: 0,
  SAFE: 1,
  ACK: 2,
  BEACON: 3,
};

/** 1 = Critical/Rubble, 2 = Injured, 3 = Trapped/Stranded */
export type Urgency = 1 | 2 | 3;

export type TransportCapability = 'BLE' | 'WFD' | 'GW';

export const TRANSPORT_BIT: Readonly<Record<TransportCapability, number>> = {
  BLE: 0x01,
  WFD: 0x02,
  GW: 0x04,
};

export interface SosPayload {
  /** WGS84 latitude (-90..90), wire-encoded as int32 * 1e7 */
  lat: number;
  /** WGS84 longitude (-180..180), wire-encoded as int32 * 1e7 */
  lng: number;
  /** Horizontal accuracy in meters (uint16, 0..65535) */
  accuracyM: number;
  /** Battery percentage (uint8, 0..100) */
  batteryPct: number;
  /** 1: Critical/Rubble, 2: Injured, 3: Trapped/Stranded */
  urgency: Urgency;
  /** Optional number of people at location (uint8, 0..255) */
  peopleCount?: number;
  /** Optional short UTF-8 note (max 80 bytes) */
  note?: string;
  /** Optional 8-byte (16 hex char) salted SHA-256 contact hashes */
  contactHashes?: string[];
}

export interface SafePayload {
  lat?: number;
  lng?: number;
  accuracyM?: number;
  batteryPct: number;
  note?: string;
  contactHashes: string[];
}

export interface AckPayload {
  /** Original SOS/SAFE packetId confirmed by gateway/server */
  ackPacketId: string;
  /** Short identifier of the gateway that delivered the packet */
  gatewayId: string;
  /** Server acceptance timestamp in Unix ms */
  receivedAt: number;
}

export interface BeaconPayload {
  batteryPct: number;
  transports: TransportCapability[];
  /** Optional 8-byte (16 hex char) summary vector hash for SCF sync */
  summaryHash?: string;
  lat?: number;
  lng?: number;
}

export type PacketPayload = SosPayload | SafePayload | AckPayload | BeaconPayload;

export interface MeshPacket<T extends PacketPayload = PacketPayload> {
  version: 1;
  /** 16-byte UUIDv7 formatted as canonical lowercase hyphenated string */
  packetId: string;
  type: PacketType;
  priority: Priority;
  /** Remaining hops (default 15, max 20; decremented per relay, not forwarded at <= 1) */
  ttl: number;
  /** Number of hops traversed so far (starts at 0, incremented per relay) */
  hopCount: number;
  /** Unix timestamp in milliseconds */
  createdAt: number;
  /** 32-byte Ed25519 public key (64 lowercase hex characters) */
  senderPubKey: string;
  payload: T;
  /** 64-byte Ed25519 signature over immutable header + payload (128 lowercase hex characters) */
  signature: string;
  /** Optional list of 4-byte (8 lowercase hex char) relay node short IDs */
  trace?: string[];
}

export type UnsignedMeshPacket<T extends PacketPayload = PacketPayload> = Omit<
  MeshPacket<T>,
  'signature'
>;

export interface KeyPair {
  /** 32-byte Ed25519 public key (64 lowercase hex chars) */
  publicKey: string;
  /** 32-byte Ed25519 private seed (64 lowercase hex chars) */
  privateKey: string;
}

export class ProtocolError extends Error {
  public readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'ProtocolError';
    this.code = code;
  }
}
