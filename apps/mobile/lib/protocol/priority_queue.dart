import 'packet.dart';

/// Priority-ordered Store-Carry-Forward packet queue.
///
/// Ordering:
/// 1. Lower priority number first (`P0 SOS < P1 SAFE < P2 ACK < P3 BEACON`).
/// 2. Fewer hops first (fresh nearby emergencies before distant relays).
/// 3. Newer `createdAt` first for ties.
///
/// Eviction policy (`PROTOCOL.md` §6.4):
/// When full (`maxSize`, default 1,000), evict lowest-priority (highest priority
/// number) and oldest packet first (`BEACON` -> `ACK` -> oldest `SAFE`),
/// protecting `SOS` packets above all else.
class MeshPriorityQueue {
  MeshPriorityQueue({this.maxSize = 1000})
      : assert(maxSize > 0, 'maxSize must be positive');

  final int maxSize;
  final Map<String, MeshPacket> _byId = <String, MeshPacket>{};

  int get length => _byId.length;
  bool get isEmpty => _byId.isEmpty;
  bool get isNotEmpty => _byId.isNotEmpty;

  bool contains(String packetId) => _byId.containsKey(packetId);

  MeshPacket? getById(String packetId) => _byId[packetId];

  /// Enqueues [packet], deduplicating by `packetId`.
  ///
  /// Returns `true` if inserted, `false` if already present or rejected because
  /// the queue is full of strictly higher-priority packets.
  bool enqueue(MeshPacket packet) {
    if (_byId.containsKey(packet.packetId)) {
      return false;
    }

    if (_byId.length >= maxSize) {
      final victim = _selectEvictionVictim();
      if (victim == null) {
        return false;
      }
      // Never evict an SOS packet to make room for a lower-priority packet.
      if (victim.priority < packet.priority) {
        return false;
      }
      // If same priority, only evict if the incoming packet is newer.
      if (victim.priority == packet.priority &&
          victim.createdAt >= packet.createdAt) {
        return false;
      }
      _byId.remove(victim.packetId);
    }

    _byId[packet.packetId] = packet;
    return true;
  }

  /// Removes and returns the highest-priority packet, or `null` if empty.
  MeshPacket? dequeue() {
    if (_byId.isEmpty) return null;
    final sorted = toSortedList();
    final top = sorted.first;
    _byId.remove(top.packetId);
    return top;
  }

  /// Peeks the highest-priority packet without removing it.
  MeshPacket? peek() {
    if (_byId.isEmpty) return null;
    return toSortedList().first;
  }

  /// Removes a specific packet by [packetId].
  bool remove(String packetId) => _byId.remove(packetId) != null;

  /// Removes packets older than [maxAgeMs] relative to [nowMs].
  int pruneExpired({
    required int nowMs,
    int maxAgeMs = 48 * 60 * 60 * 1000,
  }) {
    final toRemove = <String>[];
    for (final packet in _byId.values) {
      if (nowMs - packet.createdAt > maxAgeMs) {
        toRemove.add(packet.packetId);
      }
    }
    for (final id in toRemove) {
      _byId.remove(id);
    }
    return toRemove.length;
  }

  /// Returns all queued packets sorted in transmission priority order.
  List<MeshPacket> toSortedList() {
    final list = _byId.values.toList();
    list.sort(_compareTransmissionOrder);
    return list;
  }

  /// Returns up to [limit] packets missing from [knownIds] in priority order.
  /// Used for Store-Carry-Forward summary vector delta sync.
  List<MeshPacket> diffMissing(Set<String> knownIds, {int? limit}) {
    final missing = toSortedList()
        .where((MeshPacket p) => !knownIds.contains(p.packetId))
        .toList();
    if (limit != null && missing.length > limit) {
      return missing.sublist(0, limit);
    }
    return missing;
  }

  void clear() => _byId.clear();

  /// Counts queued packets grouped by [PacketType].
  Map<PacketType, int> countByType() {
    final counts = <PacketType, int>{
      for (final t in PacketType.values) t: 0,
    };
    for (final p in _byId.values) {
      counts[p.type] = (counts[p.type] ?? 0) + 1;
    }
    return counts;
  }

  MeshPacket? _selectEvictionVictim() {
    MeshPacket? victim;
    for (final packet in _byId.values) {
      if (victim == null) {
        victim = packet;
        continue;
      }
      // Prefer evicting higher priority number (3 BEACON > 2 ACK > 1 SAFE > 0 SOS).
      if (packet.priority > victim.priority) {
        victim = packet;
      } else if (packet.priority == victim.priority &&
          packet.createdAt < victim.createdAt) {
        // Same priority: evict oldest first.
        victim = packet;
      }
    }
    return victim;
  }

  static int _compareTransmissionOrder(MeshPacket a, MeshPacket b) {
    final prioCmp = a.priority.compareTo(b.priority);
    if (prioCmp != 0) return prioCmp;
    final hopCmp = a.hopCount.compareTo(b.hopCount);
    if (hopCmp != 0) return hopCmp;
    return b.createdAt.compareTo(a.createdAt);
  }
}
