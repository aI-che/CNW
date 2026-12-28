import { ProtocolError } from './types.js';

export const FRAGMENT_HEADER_SIZE = 3; // msgShortId[1] | fragIndex[1] | fragTotal[1]
export const DEFAULT_BLE_MAX_FRAGMENT_SIZE = 20; // BLE 4.2 default ATT payload (MTU 23 - 3)
export const MAX_FRAGMENTS = 255;

export interface FragmentOptions {
  /** Max bytes per fragment including 3-byte header (default 20 for BLE 4.2 MTU 23) */
  maxFragmentSize?: number;
  /** Optional 1-byte short message ID (0..255). Derived from payload if omitted. */
  msgShortId?: number;
}

/**
 * Derives a deterministic 1-byte short message ID from packet bytes.
 */
function deriveMsgShortId(data: Uint8Array): number {
  // XOR-fold bytes (for a CNW packet, packetId bytes 7..22 provide high entropy)
  let acc = 0;
  for (let i = 0; i < data.length; i++) {
    acc = (acc * 31 + data[i]!) & 0xff;
  }
  return acc;
}

/**
 * Splits a binary packet into BLE MTU-sized fragments with a 3-byte header:
 * [msgShortId (1B), fragIndex (1B), fragTotal (1B), ...chunk]
 */
export function fragmentPacket(data: Uint8Array, options: FragmentOptions = {}): Uint8Array[] {
  const maxFragmentSize = options.maxFragmentSize ?? DEFAULT_BLE_MAX_FRAGMENT_SIZE;
  if (!Number.isInteger(maxFragmentSize) || maxFragmentSize <= FRAGMENT_HEADER_SIZE) {
    throw new ProtocolError(
      'INVALID_MTU',
      `maxFragmentSize must be an integer > ${FRAGMENT_HEADER_SIZE}`,
    );
  }
  if (data.length === 0) {
    throw new ProtocolError('EMPTY_PACKET', 'Cannot fragment empty payload');
  }

  const chunkCapacity = maxFragmentSize - FRAGMENT_HEADER_SIZE;
  const fragTotal = Math.ceil(data.length / chunkCapacity);
  if (fragTotal > MAX_FRAGMENTS) {
    throw new ProtocolError(
      'TOO_MANY_FRAGMENTS',
      `Packet requires ${fragTotal} fragments (max ${MAX_FRAGMENTS})`,
    );
  }

  const msgShortId =
    options.msgShortId !== undefined ? options.msgShortId & 0xff : deriveMsgShortId(data);

  const fragments: Uint8Array[] = [];
  for (let i = 0; i < fragTotal; i++) {
    const start = i * chunkCapacity;
    const end = Math.min(start + chunkCapacity, data.length);
    const chunk = data.subarray(start, end);
    const frag = new Uint8Array(FRAGMENT_HEADER_SIZE + chunk.length);
    frag[0] = msgShortId;
    frag[1] = i;
    frag[2] = fragTotal;
    frag.set(chunk, FRAGMENT_HEADER_SIZE);
    fragments.push(frag);
  }
  return fragments;
}

export interface ReassemblerOptions {
  /** Timeout in ms before incomplete fragment buffers are evicted (default 30s) */
  timeoutMs?: number;
  /** Maximum concurrent incomplete messages tracked (default 64) */
  maxPending?: number;
}

interface PendingAssembly {
  fragTotal: number;
  chunks: Map<number, Uint8Array>;
  createdAt: number;
  updatedAt: number;
}

/**
 * Reassembles BLE MTU fragments back into complete binary packets.
 * Handles out-of-order delivery, duplicate fragments, peer scoping, and stale timeouts.
 */
export class FragmentReassembler {
  private readonly timeoutMs: number;
  private readonly maxPending: number;
  private readonly pending = new Map<string, PendingAssembly>();

  constructor(options: ReassemblerOptions = {}) {
    this.timeoutMs = options.timeoutMs ?? 30_000;
    this.maxPending = options.maxPending ?? 64;
  }

  get pendingCount(): number {
    return this.pending.size;
  }

  /**
   * Feeds a single BLE fragment. Returns the complete reassembled Uint8Array once all
   * fragments have arrived, or null while waiting for remaining fragments.
   */
  addFragment(
    fragment: Uint8Array,
    senderKey = 'default',
    nowMs = Date.now(),
  ): Uint8Array | null {
    if (!(fragment instanceof Uint8Array) || fragment.length <= FRAGMENT_HEADER_SIZE) {
      throw new ProtocolError('INVALID_FRAGMENT', 'Fragment too short');
    }

    const msgShortId = fragment[0]!;
    const fragIndex = fragment[1]!;
    const fragTotal = fragment[2]!;

    if (fragTotal === 0 || fragIndex >= fragTotal) {
      throw new ProtocolError(
        'INVALID_FRAGMENT',
        `Invalid fragment indices: ${fragIndex}/${fragTotal}`,
      );
    }

    const chunk = fragment.slice(FRAGMENT_HEADER_SIZE);

    // Fast path for single-fragment message
    if (fragTotal === 1) {
      return chunk;
    }

    this.prune(nowMs);

    const key = `${senderKey}:${msgShortId}`;
    let entry = this.pending.get(key);

    if (!entry || entry.fragTotal !== fragTotal) {
      if (!entry && this.pending.size >= this.maxPending) {
        // Evict oldest incomplete assembly to bound memory
        const oldestKey = this.pending.keys().next().value;
        if (oldestKey !== undefined) {
          this.pending.delete(oldestKey);
        }
      }
      entry = {
        fragTotal,
        chunks: new Map<number, Uint8Array>(),
        createdAt: nowMs,
        updatedAt: nowMs,
      };
      this.pending.set(key, entry);
    }

    entry.chunks.set(fragIndex, chunk);
    entry.updatedAt = nowMs;

    if (entry.chunks.size < entry.fragTotal) {
      return null;
    }

    // Assemble in index order
    let totalLen = 0;
    for (let i = 0; i < entry.fragTotal; i++) {
      const part = entry.chunks.get(i);
      if (!part) return null;
      totalLen += part.length;
    }

    const out = new Uint8Array(totalLen);
    let offset = 0;
    for (let i = 0; i < entry.fragTotal; i++) {
      const part = entry.chunks.get(i)!;
      out.set(part, offset);
      offset += part.length;
    }

    this.pending.delete(key);
    return out;
  }

  /**
   * Removes incomplete assemblies older than timeoutMs. Returns number pruned.
   */
  prune(nowMs = Date.now()): number {
    let removed = 0;
    for (const [key, entry] of this.pending.entries()) {
      if (nowMs - entry.updatedAt > this.timeoutMs) {
        this.pending.delete(key);
        removed++;
      }
    }
    return removed;
  }

  clear(): void {
    this.pending.clear();
  }
}
