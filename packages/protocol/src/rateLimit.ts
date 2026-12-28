import { PacketType } from './types.js';

export const DEFAULT_RATE_WINDOW_MS = 60_000; // 1 minute
export const DEFAULT_COOLDOWN_MS = 5 * 60_000; // 5 minutes
export const DEFAULT_MAX_INVALID_SIGNATURES = 3;

export const DEFAULT_LIMITS_BY_TYPE: Readonly<Record<PacketType, number>> = {
  SOS: 3, // SECURITY.md: max 3 SOS per minute per sender
  SAFE: 3, // SECURITY.md: max 3 SAFE per minute per sender
  ACK: 20,
  BEACON: 12,
};

export interface RateLimiterOptions {
  /** Sliding window duration in ms (default 60s) */
  windowMs?: number;
  /** Per-type max packets allowed within windowMs */
  limitsByType?: Partial<Record<PacketType, number>>;
  /** Global max packets across all types within windowMs per sender (default 30) */
  maxTotalPerWindow?: number;
  /** Invalid signature count within windowMs before temporary cooldown (default 3) */
  maxInvalidSignatures?: number;
  /** Cooldown duration in ms after exceeding invalid signature threshold (default 5m) */
  cooldownMs?: number;
}

interface SenderBucket {
  allTimestamps: number[];
  byType: Partial<Record<PacketType, number[]>>;
  invalidSigTimestamps: number[];
  blockedUntil: number;
}

/**
 * Per-sender sliding-window rate limiter with temporary invalid-signature cooldown
 * to prevent broadcast storms, DoS, and battery-drain attacks (SECURITY.md Section 1).
 */
export class RateLimiter {
  private readonly windowMs: number;
  private readonly limitsByType: Record<PacketType, number>;
  private readonly maxTotalPerWindow: number;
  private readonly maxInvalidSignatures: number;
  private readonly cooldownMs: number;
  private readonly buckets = new Map<string, SenderBucket>();

  constructor(options: RateLimiterOptions = {}) {
    this.windowMs = Math.max(1, options.windowMs ?? DEFAULT_RATE_WINDOW_MS);
    this.limitsByType = {
      ...DEFAULT_LIMITS_BY_TYPE,
      ...options.limitsByType,
    };
    this.maxTotalPerWindow = Math.max(1, options.maxTotalPerWindow ?? 30);
    this.maxInvalidSignatures = Math.max(1, options.maxInvalidSignatures ?? DEFAULT_MAX_INVALID_SIGNATURES);
    this.cooldownMs = Math.max(0, options.cooldownMs ?? DEFAULT_COOLDOWN_MS);
  }

  private getOrCreateBucket(senderId: string): SenderBucket {
    const key = senderId.toLowerCase();
    let bucket = this.buckets.get(key);
    if (!bucket) {
      bucket = {
        allTimestamps: [],
        byType: {},
        invalidSigTimestamps: [],
        blockedUntil: 0,
      };
      this.buckets.set(key, bucket);
    }
    return bucket;
  }

  private trimTimestamps(list: number[], cutoff: number): number[] {
    let firstValid = 0;
    while (firstValid < list.length && list[firstValid]! <= cutoff) {
      firstValid++;
    }
    return firstValid > 0 ? list.slice(firstValid) : list;
  }

  /**
   * Returns true if senderId is currently in a temporary cooldown blacklist.
   */
  isBlocked(senderId: string, nowMs = Date.now()): boolean {
    const bucket = this.buckets.get(senderId.toLowerCase());
    if (!bucket) return false;
    return nowMs < bucket.blockedUntil;
  }

  /**
   * Records an invalid signature event for senderId. Places sender into temporary
   * cooldown once maxInvalidSignatures is reached within windowMs.
   * Returns true if the sender is now blocked.
   */
  recordInvalidSignature(senderId: string, nowMs = Date.now()): boolean {
    const bucket = this.getOrCreateBucket(senderId);
    const cutoff = nowMs - this.windowMs;
    bucket.invalidSigTimestamps = this.trimTimestamps(bucket.invalidSigTimestamps, cutoff);
    bucket.invalidSigTimestamps.push(nowMs);

    if (bucket.invalidSigTimestamps.length >= this.maxInvalidSignatures && this.cooldownMs > 0) {
      bucket.blockedUntil = nowMs + this.cooldownMs;
      return true;
    }
    return nowMs < bucket.blockedUntil;
  }

  /**
   * Checks whether senderId is within rate limits without consuming quota.
   */
  check(senderId: string, type?: PacketType, nowMs = Date.now()): boolean {
    const bucket = this.buckets.get(senderId.toLowerCase());
    if (!bucket) return true;
    if (nowMs < bucket.blockedUntil) return false;

    const cutoff = nowMs - this.windowMs;
    bucket.allTimestamps = this.trimTimestamps(bucket.allTimestamps, cutoff);
    if (bucket.allTimestamps.length >= this.maxTotalPerWindow) {
      return false;
    }

    if (type !== undefined) {
      const limit = this.limitsByType[type];
      const typeList = bucket.byType[type];
      if (typeList) {
        const trimmed = this.trimTimestamps(typeList, cutoff);
        bucket.byType[type] = trimmed;
        if (trimmed.length >= limit) {
          return false;
        }
      }
    }

    return true;
  }

  /**
   * Checks and consumes one packet quota slot for senderId.
   * Returns true if allowed, false if rate-limited or blocked.
   */
  allow(senderId: string, type?: PacketType, nowMs = Date.now()): boolean {
    if (!this.check(senderId, type, nowMs)) {
      return false;
    }
    const bucket = this.getOrCreateBucket(senderId);
    bucket.allTimestamps.push(nowMs);
    if (type !== undefined) {
      if (!bucket.byType[type]) {
        bucket.byType[type] = [];
      }
      bucket.byType[type]!.push(nowMs);
    }
    return true;
  }

  /**
   * Prunes inactive sender buckets to keep memory bounded.
   */
  prune(nowMs = Date.now()): number {
    const cutoff = nowMs - this.windowMs;
    let removed = 0;

    for (const [key, bucket] of this.buckets) {
      bucket.allTimestamps = this.trimTimestamps(bucket.allTimestamps, cutoff);
      bucket.invalidSigTimestamps = this.trimTimestamps(bucket.invalidSigTimestamps, cutoff);
      for (const t of Object.keys(bucket.byType) as PacketType[]) {
        const trimmed = this.trimTimestamps(bucket.byType[t]!, cutoff);
        if (trimmed.length === 0) {
          delete bucket.byType[t];
        } else {
          bucket.byType[t] = trimmed;
        }
      }

      const empty =
        bucket.allTimestamps.length === 0 &&
        bucket.invalidSigTimestamps.length === 0 &&
        nowMs >= bucket.blockedUntil;
      if (empty) {
        this.buckets.delete(key);
        removed++;
      }
    }

    return removed;
  }

  reset(senderId?: string): void {
    if (senderId !== undefined) {
      this.buckets.delete(senderId.toLowerCase());
    } else {
      this.buckets.clear();
    }
  }
}
