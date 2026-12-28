import {
  decodePacket,
  encodePayload,
  isValidHex,
  isValidUuid,
} from './binary.js';
import { verifyPacketSignature } from './crypto.js';
import { DeduplicationCache, DedupOptions } from './dedup.js';
import { PriorityQueue, PriorityQueueOptions } from './queue.js';
import { RateLimiter, RateLimiterOptions } from './rateLimit.js';
import {
  MAX_TRACE_ENTRIES,
  MAX_TTL,
  MeshPacket,
  PACKET_TYPE_CODE,
  PROTOCOL_VERSION,
  PUBKEY_BYTES,
  SIGNATURE_SIZE,
  TRACE_ID_BYTES,
} from './types.js';

export const DEFAULT_MAX_FUTURE_SKEW_MS = 10 * 60 * 1000; // 10 minutes (PROTOCOL.md Section 6)
export const DEFAULT_MAX_PAST_AGE_MS = 48 * 60 * 60 * 1000; // 48 hours (PROTOCOL.md Section 6)
export const DEFAULT_MIN_JITTER_MS = 100;
export const DEFAULT_MAX_JITTER_MS = 600;
export const DEFAULT_MAX_TRACE_LENGTH = 16;

export type PacketDropReason =
  | 'invalid_format'
  | 'unsupported_version'
  | 'invalid_ttl'
  | 'invalid_payload'
  | 'duplicate'
  | 'future_timestamp'
  | 'expired_timestamp'
  | 'sender_blocked'
  | 'rate_limited'
  | 'invalid_signature'
  | 'queue_full';

export interface RouteDecision {
  accepted: boolean;
  reason?: PacketDropReason;
  /** The validated packet as received/stored locally */
  packet?: MeshPacket;
  /** True if the packet should be rebroadcast to neighbors (ttl > 1) */
  shouldForward: boolean;
  /** Ready-to-send packet with ttl-1, hopCount+1, and nodeId appended to trace */
  forwardedPacket?: MeshPacket;
  /** Random jitter delay (100-600ms) to avoid broadcast storms */
  forwardJitterMs?: number;
  /** True when node is a gateway and packet is SOS or SAFE */
  shouldUploadToGateway: boolean;
  /** Set if an older/lower-priority packet was evicted from the local queue */
  evictedPacketId?: string;
}

export interface MeshRouterOptions {
  /** 4-byte (8 lowercase hex char) short relay ID appended to trace */
  nodeId: string;
  /** Set true if this node currently has internet connectivity (Gateway mode) */
  isGateway?: boolean;
  /** Upper bound for incoming TTL to prevent flooding (default MAX_TTL = 20) */
  maxTtl?: number;
  /** Max allowed clock skew into the future in ms (default 10m) */
  maxFutureSkewMs?: number;
  /** Max allowed packet age in ms (default 48h) */
  maxPastAgeMs?: number;
  /** Minimum random forwarding jitter in ms (default 100ms) */
  minJitterMs?: number;
  /** Maximum random forwarding jitter in ms (default 600ms) */
  maxJitterMs?: number;
  /** Max relay IDs kept in packet.trace (default 16, capped at 32) */
  maxTraceLength?: number;
  /** Verify Ed25519 signatures on incoming packets (default true) */
  verifySignatures?: boolean;
  dedup?: DeduplicationCache | DedupOptions;
  queue?: PriorityQueue | PriorityQueueOptions;
  rateLimiter?: RateLimiter | RateLimiterOptions;
  /** Injectable RNG returning [0, 1) for deterministic tests */
  random?: () => number;
}

export interface RouterStats {
  received: number;
  accepted: number;
  forwarded: number;
  droppedByReason: Partial<Record<PacketDropReason, number>>;
}

function validateStructure(packet: unknown, maxTtl: number): PacketDropReason | null {
  if (!packet || typeof packet !== 'object') {
    return 'invalid_format';
  }
  const p = packet as Partial<MeshPacket>;
  if (p.version !== PROTOCOL_VERSION) {
    return 'unsupported_version';
  }
  if (typeof p.packetId !== 'string' || !isValidUuid(p.packetId)) {
    return 'invalid_format';
  }
  if (typeof p.type !== 'string' || PACKET_TYPE_CODE[p.type] === undefined) {
    return 'invalid_format';
  }
  if (p.priority !== 0 && p.priority !== 1 && p.priority !== 2 && p.priority !== 3) {
    return 'invalid_format';
  }
  if (typeof p.ttl !== 'number' || !Number.isInteger(p.ttl) || p.ttl < 0 || p.ttl > maxTtl) {
    return 'invalid_ttl';
  }
  if (
    typeof p.hopCount !== 'number' ||
    !Number.isInteger(p.hopCount) ||
    p.hopCount < 0 ||
    p.hopCount > 255
  ) {
    return 'invalid_format';
  }
  if (typeof p.createdAt !== 'number' || !Number.isSafeInteger(p.createdAt) || p.createdAt < 0) {
    return 'invalid_format';
  }
  if (typeof p.senderPubKey !== 'string' || !isValidHex(p.senderPubKey, PUBKEY_BYTES)) {
    return 'invalid_format';
  }
  if (typeof p.signature !== 'string' || !isValidHex(p.signature, SIGNATURE_SIZE)) {
    return 'invalid_format';
  }
  if (p.trace !== undefined) {
    if (!Array.isArray(p.trace) || p.trace.length > MAX_TRACE_ENTRIES) {
      return 'invalid_format';
    }
    for (const entry of p.trace) {
      if (typeof entry !== 'string' || !isValidHex(entry, TRACE_ID_BYTES)) {
        return 'invalid_format';
      }
    }
  }
  if (!p.payload || typeof p.payload !== 'object') {
    return 'invalid_payload';
  }

  // Validate payload conforms strictly to binary wire schema
  try {
    encodePayload(p.type, p.payload);
  } catch {
    return 'invalid_payload';
  }

  return null;
}

/**
 * CNW MeshRouter — Transport-agnostic routing engine implementing Controlled Flooding
 * and Store-Carry-Forward (PROTOCOL.md Section 6 & SECURITY.md).
 */
export class MeshRouter {
  public readonly nodeId: string;
  public isGateway: boolean;
  public readonly dedup: DeduplicationCache;
  public readonly queue: PriorityQueue;
  public readonly rateLimiter: RateLimiter;

  private readonly maxTtl: number;
  private readonly maxFutureSkewMs: number;
  private readonly maxPastAgeMs: number;
  private readonly minJitterMs: number;
  private readonly maxJitterMs: number;
  private readonly maxTraceLength: number;
  private readonly verifySignatures: boolean;
  private readonly random: () => number;
  private readonly stats: RouterStats = {
    received: 0,
    accepted: 0,
    forwarded: 0,
    droppedByReason: {},
  };

  constructor(options: MeshRouterOptions) {
    if (!isValidHex(options.nodeId, TRACE_ID_BYTES)) {
      throw new Error(`nodeId must be a 4-byte (8 hex char) identifier, got: ${options.nodeId}`);
    }
    this.nodeId = options.nodeId.toLowerCase();
    this.isGateway = options.isGateway ?? false;
    this.maxTtl = options.maxTtl ?? MAX_TTL;
    this.maxFutureSkewMs = options.maxFutureSkewMs ?? DEFAULT_MAX_FUTURE_SKEW_MS;
    this.maxPastAgeMs = options.maxPastAgeMs ?? DEFAULT_MAX_PAST_AGE_MS;
    this.minJitterMs = options.minJitterMs ?? DEFAULT_MIN_JITTER_MS;
    this.maxJitterMs = options.maxJitterMs ?? DEFAULT_MAX_JITTER_MS;
    this.maxTraceLength = Math.min(MAX_TRACE_ENTRIES, options.maxTraceLength ?? DEFAULT_MAX_TRACE_LENGTH);
    this.verifySignatures = options.verifySignatures ?? true;
    this.random = options.random ?? Math.random;

    this.dedup =
      options.dedup instanceof DeduplicationCache
        ? options.dedup
        : new DeduplicationCache(options.dedup);
    this.queue =
      options.queue instanceof PriorityQueue
        ? options.queue
        : new PriorityQueue(options.queue);
    this.rateLimiter =
      options.rateLimiter instanceof RateLimiter
        ? options.rateLimiter
        : new RateLimiter(options.rateLimiter);
  }

  private drop(reason: PacketDropReason): RouteDecision {
    this.stats.droppedByReason[reason] = (this.stats.droppedByReason[reason] ?? 0) + 1;
    return {
      accepted: false,
      reason,
      shouldForward: false,
      shouldUploadToGateway: false,
    };
  }

  private computeJitter(): number {
    if (this.maxJitterMs <= this.minJitterMs) {
      return this.minJitterMs;
    }
    const span = this.maxJitterMs - this.minJitterMs + 1;
    return this.minJitterMs + Math.floor(this.random() * span);
  }

  private appendTrace(existingTrace?: string[]): string[] {
    const next = existingTrace ? [...existingTrace, this.nodeId] : [this.nodeId];
    if (next.length > this.maxTraceLength) {
      return next.slice(next.length - this.maxTraceLength);
    }
    return next;
  }

  /**
   * Processes an incoming packet (decoded MeshPacket or raw binary frame):
   * 1. Decode & validate structure (magic, version, TTL bounds, payload)
   * 2. Check LRU deduplication cache
   * 3. Validate timestamp window (+10m future skew / -48h past age)
   * 4. Check sender cooldown & rate limit
   * 5. Verify Ed25519 signature over immutable fields
   * 6. Record in dedup cache & Priority Store-Carry-Forward queue
   * 7. Decide forwarding (ttl > 1 => ttl-1, hopCount+1, trace append, jitter 100-600ms)
   */
  processIncoming(input: MeshPacket | Uint8Array, nowMs = Date.now()): RouteDecision {
    this.stats.received += 1;

    let packet: MeshPacket;
    if (input instanceof Uint8Array) {
      try {
        packet = decodePacket(input);
      } catch (err) {
        const code = err && typeof err === 'object' && 'code' in err ? String(err.code) : '';
        if (code === 'UNSUPPORTED_VERSION') {
          return this.drop('unsupported_version');
        }
        return this.drop('invalid_format');
      }
    } else {
      packet = input;
    }

    // 1. Structural & range validation
    const structureErr = validateStructure(packet, this.maxTtl);
    if (structureErr) {
      return this.drop(structureErr);
    }

    // 2. Deduplication check
    if (this.dedup.has(packet.packetId, nowMs)) {
      return this.drop('duplicate');
    }

    // 3. Timestamp window check
    if (packet.createdAt > nowMs + this.maxFutureSkewMs) {
      return this.drop('future_timestamp');
    }
    if (packet.createdAt < nowMs - this.maxPastAgeMs) {
      return this.drop('expired_timestamp');
    }

    // 4. Sender cooldown check before expensive crypto
    if (this.rateLimiter.isBlocked(packet.senderPubKey, nowMs)) {
      return this.drop('sender_blocked');
    }

    // 5. Rate-limit pre-check (does not consume quota until signature is verified)
    if (!this.rateLimiter.check(packet.senderPubKey, packet.type, nowMs)) {
      return this.drop('rate_limited');
    }

    // 6. Ed25519 signature verification
    if (this.verifySignatures && !verifyPacketSignature(packet)) {
      this.rateLimiter.recordInvalidSignature(packet.senderPubKey, nowMs);
      return this.drop('invalid_signature');
    }

    // Consume rate-limit slot now that sender authenticity is verified
    if (!this.rateLimiter.allow(packet.senderPubKey, packet.type, nowMs)) {
      return this.drop('rate_limited');
    }

    // 7. Record in dedup cache and priority queue
    this.dedup.add(packet.packetId, nowMs);
    const enqueueResult = this.queue.enqueue(packet, nowMs);
    if (!enqueueResult.accepted && enqueueResult.reason === 'queue_full') {
      return this.drop('queue_full');
    }

    this.stats.accepted += 1;

    // 8. Forwarding decision (PROTOCOL.md Section 6.3: ttl <= 1 stored locally, not forwarded)
    const shouldForward = packet.ttl > 1;
    let forwardedPacket: MeshPacket | undefined;
    let forwardJitterMs: number | undefined;

    if (shouldForward) {
      forwardedPacket = {
        ...packet,
        ttl: packet.ttl - 1,
        hopCount: packet.hopCount + 1,
        trace: this.appendTrace(packet.trace),
      };
      forwardJitterMs = this.computeJitter();
      this.stats.forwarded += 1;
    }

    const shouldUploadToGateway =
      this.isGateway && (packet.type === 'SOS' || packet.type === 'SAFE');

    return {
      accepted: true,
      packet,
      shouldForward,
      ...(forwardedPacket ? { forwardedPacket } : {}),
      ...(forwardJitterMs !== undefined ? { forwardJitterMs } : {}),
      shouldUploadToGateway,
      ...(enqueueResult.evictedPacketId ? { evictedPacketId: enqueueResult.evictedPacketId } : {}),
    };
  }

  /**
   * Registers a locally originated packet in dedup + queue and returns a broadcast decision.
   */
  originate(packet: MeshPacket, nowMs = Date.now()): RouteDecision {
    const structureErr = validateStructure(packet, this.maxTtl);
    if (structureErr) {
      return this.drop(structureErr);
    }
    if (this.verifySignatures && !verifyPacketSignature(packet)) {
      return this.drop('invalid_signature');
    }
    this.dedup.add(packet.packetId, nowMs);
    const enqueueResult = this.queue.enqueue(packet, nowMs);
    if (!enqueueResult.accepted && enqueueResult.reason === 'queue_full') {
      return this.drop('queue_full');
    }

    const shouldForward = packet.ttl >= 1;
    const forwardedPacket = shouldForward
      ? {
          ...packet,
          trace: this.appendTrace(packet.trace),
        }
      : undefined;

    return {
      accepted: true,
      packet,
      shouldForward,
      ...(forwardedPacket ? { forwardedPacket } : {}),
      forwardJitterMs: 0,
      shouldUploadToGateway:
        this.isGateway && (packet.type === 'SOS' || packet.type === 'SAFE'),
      ...(enqueueResult.evictedPacketId ? { evictedPacketId: enqueueResult.evictedPacketId } : {}),
    };
  }

  getStats(): RouterStats {
    return {
      received: this.stats.received,
      accepted: this.stats.accepted,
      forwarded: this.stats.forwarded,
      droppedByReason: { ...this.stats.droppedByReason },
    };
  }
}
