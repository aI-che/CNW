import { MeshPacket, Priority, SosPayload } from './types.js';

export const DEFAULT_QUEUE_MAX_SIZE = 1000;
export const DEFAULT_QUEUE_MAX_AGE_MS = 48 * 60 * 60 * 1000; // 48 hours (SECURITY.md Section 3)

export interface PriorityQueueOptions {
  /** Maximum stored packets before eviction (default 1000) */
  maxSize?: number;
  /** Maximum packet retention age in ms (default 48h) */
  maxAgeMs?: number;
}

export interface QueuedPacket {
  packet: MeshPacket;
  enqueuedAt: number;
  uploadedAt: number | null;
  forwardCount: number;
}

export interface EnqueueResult {
  accepted: boolean;
  reason?: 'duplicate' | 'queue_full';
  evictedPacketId?: string;
}

function getUrgencyRank(packet: MeshPacket): number {
  if (packet.type === 'SOS') {
    return (packet.payload as SosPayload).urgency; // 1 (most urgent) < 2 < 3
  }
  return 99;
}

/**
 * Comparator sorting highest-priority items first:
 * 1. Lower priority number first: P0 (SOS) > P1 (SAFE) > P2 (ACK) > P3 (BEACON)
 * 2. For SOS: urgency 1 > 2 > 3
 * 3. Older enqueuedAt first (FIFO fairness within same priority/urgency)
 */
function compareQueued(a: QueuedPacket, b: QueuedPacket): number {
  if (a.packet.priority !== b.packet.priority) {
    return a.packet.priority - b.packet.priority;
  }
  const urgA = getUrgencyRank(a.packet);
  const urgB = getUrgencyRank(b.packet);
  if (urgA !== urgB) {
    return urgA - urgB;
  }
  if (a.enqueuedAt !== b.enqueuedAt) {
    return a.enqueuedAt - b.enqueuedAt;
  }
  return a.packet.createdAt - b.packet.createdAt;
}

/**
 * Priority Store-Carry-Forward (DTN) Packet Queue.
 * Ordering: P0 (SOS) > P1 (SAFE) > P2 (ACK) > P3 (BEACON).
 * Eviction protects SOS packets: lowest priority (BEACON -> ACK -> SAFE) oldest items
 * are evicted first; lower-priority incoming packets are rejected rather than evicting
 * higher-priority stored packets.
 */
export class PriorityQueue {
  private readonly maxSize: number;
  private readonly maxAgeMs: number;
  private readonly items = new Map<string, QueuedPacket>();

  constructor(options: PriorityQueueOptions = {}) {
    this.maxSize = Math.max(1, options.maxSize ?? DEFAULT_QUEUE_MAX_SIZE);
    this.maxAgeMs = Math.max(1, options.maxAgeMs ?? DEFAULT_QUEUE_MAX_AGE_MS);
  }

  get size(): number {
    return this.items.size;
  }

  has(packetId: string): boolean {
    return this.items.has(packetId);
  }

  get(packetId: string): QueuedPacket | undefined {
    return this.items.get(packetId);
  }

  /**
   * Enqueues a packet with priority-aware eviction.
   */
  enqueue(packet: MeshPacket, nowMs = Date.now()): EnqueueResult {
    if (this.items.has(packet.packetId)) {
      return { accepted: false, reason: 'duplicate' };
    }

    this.pruneExpired(nowMs);

    let evictedPacketId: string | undefined;
    if (this.items.size >= this.maxSize) {
      const victim = this.findEvictionVictim(packet.priority);
      if (!victim) {
        return { accepted: false, reason: 'queue_full' };
      }
      this.items.delete(victim.packet.packetId);
      evictedPacketId = victim.packet.packetId;
    }

    this.items.set(packet.packetId, {
      packet,
      enqueuedAt: nowMs,
      uploadedAt: null,
      forwardCount: 0,
    });

    return { accepted: true, ...(evictedPacketId ? { evictedPacketId } : {}) };
  }

  /**
   * Selects the lowest-priority, oldest item to evict.
   * Never evicts a strictly higher-priority item than the incoming packet
   * (e.g. SOS is never evicted for SAFE/ACK/BEACON).
   */
  private findEvictionVictim(incomingPriority: Priority): QueuedPacket | null {
    let victim: QueuedPacket | null = null;

    for (const candidate of this.items.values()) {
      // Never evict a strictly higher-priority packet (lower numeric value)
      if (candidate.packet.priority < incomingPriority) {
        continue;
      }

      if (!victim) {
        victim = candidate;
        continue;
      }

      // Prefer evicting strictly lower priority (higher numeric value: 3 > 2 > 1 > 0)
      if (candidate.packet.priority > victim.packet.priority) {
        victim = candidate;
        continue;
      }

      if (candidate.packet.priority === victim.packet.priority) {
        // Within SOS, evict lower urgency first (3 before 2 before 1)
        const candUrg = getUrgencyRank(candidate.packet);
        const victUrg = getUrgencyRank(victim.packet);
        if (candUrg > victUrg) {
          victim = candidate;
          continue;
        }
        // Within same priority & urgency, evict oldest
        if (candUrg === victUrg && candidate.enqueuedAt < victim.enqueuedAt) {
          victim = candidate;
        }
      }
    }

    return victim;
  }

  /**
   * Returns and removes the highest-priority packet from the queue.
   */
  dequeue(): QueuedPacket | undefined {
    const top = this.peek();
    if (!top) return undefined;
    this.items.delete(top.packet.packetId);
    return top;
  }

  /**
   * Returns the highest-priority packet without removing it.
   */
  peek(): QueuedPacket | undefined {
    let best: QueuedPacket | undefined;
    for (const entry of this.items.values()) {
      if (!best || compareQueued(entry, best) < 0) {
        best = entry;
      }
    }
    return best;
  }

  /**
   * Returns all queued entries sorted in transmission priority order.
   */
  getAll(): QueuedPacket[] {
    return Array.from(this.items.values()).sort(compareQueued);
  }

  /**
   * Returns queued entries matching a specific priority level.
   */
  getByPriority(priority: Priority): QueuedPacket[] {
    return this.getAll().filter((entry) => entry.packet.priority === priority);
  }

  /**
   * Returns packets that have not yet been uploaded to the backend gateway,
   * ordered by priority (SOS first).
   */
  getPendingUpload(limit?: number): MeshPacket[] {
    const pending = this.getAll()
      .filter((entry) => entry.uploadedAt === null)
      .map((entry) => entry.packet);
    return limit !== undefined ? pending.slice(0, limit) : pending;
  }

  /**
   * Marks the given packet IDs as uploaded to the backend gateway.
   * Returns count of packets updated.
   */
  markUploaded(packetIds: Iterable<string>, nowMs = Date.now()): number {
    let updated = 0;
    for (const id of packetIds) {
      const entry = this.items.get(id);
      if (entry && entry.uploadedAt === null) {
        entry.uploadedAt = nowMs;
        updated++;
      }
    }
    return updated;
  }

  /**
   * Increments the forward counter for a stored packet.
   */
  markForwarded(packetId: string): boolean {
    const entry = this.items.get(packetId);
    if (!entry) return false;
    entry.forwardCount += 1;
    return true;
  }

  /**
   * Returns all stored packet IDs (for Store-Carry-Forward neighbor sync).
   */
  getPacketIds(): string[] {
    return Array.from(this.items.keys());
  }

  /**
   * Returns locally stored packets that are missing from a peer's known packet IDs,
   * sorted in transmission priority order (SOS first).
   */
  getMissing(remotePacketIds: Iterable<string>, limit?: number): MeshPacket[] {
    const remoteSet =
      remotePacketIds instanceof Set ? remotePacketIds : new Set<string>(remotePacketIds);
    const missing = this.getAll()
      .filter((entry) => !remoteSet.has(entry.packet.packetId))
      .map((entry) => entry.packet);
    return limit !== undefined ? missing.slice(0, limit) : missing;
  }

  remove(packetId: string): boolean {
    return this.items.delete(packetId);
  }

  /**
   * Removes packets older than maxAgeMs (based on createdAt or enqueuedAt).
   */
  pruneExpired(nowMs = Date.now()): number {
    let removed = 0;
    for (const [id, entry] of this.items) {
      if (nowMs - entry.packet.createdAt > this.maxAgeMs || nowMs - entry.enqueuedAt > this.maxAgeMs) {
        this.items.delete(id);
        removed++;
      }
    }
    return removed;
  }

  clear(): void {
    this.items.clear();
  }
}
