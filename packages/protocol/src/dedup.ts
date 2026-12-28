import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex } from './binary.js';
import { SUMMARY_HASH_BYTES } from './types.js';

export const DEFAULT_DEDUP_MAX_ENTRIES = 5000;
export const DEFAULT_DEDUP_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours (PROTOCOL.md Section 6)

export interface DedupOptions {
  /** Maximum packet IDs tracked before LRU eviction (default 5000) */
  maxEntries?: number;
  /** Time-to-live for each entry in ms (default 24h) */
  ttlMs?: number;
}

const textEncoder = new TextEncoder();

/**
 * LRU Deduplication Cache with TTL expiration.
 * Uses JavaScript Map insertion order (oldest at head, most-recently-used at tail).
 */
export class DeduplicationCache {
  private readonly maxEntries: number;
  private readonly ttlMs: number;
  private readonly entries = new Map<string, number>(); // packetId -> expiresAtMs

  constructor(options: DedupOptions = {}) {
    this.maxEntries = Math.max(1, options.maxEntries ?? DEFAULT_DEDUP_MAX_ENTRIES);
    this.ttlMs = Math.max(1, options.ttlMs ?? DEFAULT_DEDUP_TTL_MS);
  }

  get size(): number {
    return this.entries.size;
  }

  /**
   * Checks whether packetId is currently present and not expired.
   * Promotes entry to MRU on hit; evicts entry immediately if expired.
   */
  has(packetId: string, nowMs = Date.now()): boolean {
    const expiresAt = this.entries.get(packetId);
    if (expiresAt === undefined) {
      return false;
    }
    if (nowMs >= expiresAt) {
      this.entries.delete(packetId);
      return false;
    }
    // Promote to MRU
    this.entries.delete(packetId);
    this.entries.set(packetId, expiresAt);
    return true;
  }

  /**
   * Inserts or refreshes packetId with a new TTL, evicting the LRU entry if over capacity.
   */
  add(packetId: string, nowMs = Date.now()): void {
    const expiresAt = nowMs + this.ttlMs;
    if (this.entries.has(packetId)) {
      this.entries.delete(packetId);
    }
    this.entries.set(packetId, expiresAt);

    if (this.entries.size > this.maxEntries) {
      // First try removing expired entries from the oldest end
      for (const [id, exp] of this.entries) {
        if (this.entries.size <= this.maxEntries) break;
        if (nowMs >= exp) {
          this.entries.delete(id);
        } else {
          // Since TTL is fixed and entries are ordered by recency, evict LRU
          this.entries.delete(id);
        }
      }
    }
  }

  /**
   * Atomic check-and-insert: returns true if packetId was ALREADY seen (duplicate),
   * or false if new (and records it in the cache).
   */
  checkAndAdd(packetId: string, nowMs = Date.now()): boolean {
    if (this.has(packetId, nowMs)) {
      return true;
    }
    this.add(packetId, nowMs);
    return false;
  }

  /**
   * Removes all expired entries. Returns number of entries removed.
   */
  prune(nowMs = Date.now()): number {
    let removed = 0;
    for (const [id, expiresAt] of this.entries) {
      if (nowMs >= expiresAt) {
        this.entries.delete(id);
        removed++;
      }
    }
    return removed;
  }

  keys(nowMs = Date.now()): string[] {
    this.prune(nowMs);
    return Array.from(this.entries.keys());
  }

  /**
   * Computes a compact 8-byte (16 hex char) summary vector hash of known packet IDs
   * for BEACON / Store-Carry-Forward delta synchronization.
   */
  computeSummaryHash(nowMs = Date.now()): string {
    const sorted = this.keys(nowMs).sort();
    const digest = sha256(textEncoder.encode(sorted.join(',')));
    return bytesToHex(digest.subarray(0, SUMMARY_HASH_BYTES));
  }

  clear(): void {
    this.entries.clear();
  }
}
