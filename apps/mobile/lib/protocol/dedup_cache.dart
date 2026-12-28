import 'dart:collection';

/// LRU + TTL deduplication cache to prevent broadcast storms and routing loops.
///
/// Default capacity: 5,000 packet IDs, TTL: 24 hours per `PROTOCOL.md` §6.
class DedupCache {
  DedupCache({
    this.maxEntries = 5000,
    this.ttlMs = 24 * 60 * 60 * 1000,
    int Function()? nowMs,
  })  : assert(maxEntries > 0, 'maxEntries must be positive'),
        assert(ttlMs > 0, 'ttlMs must be positive'),
        _nowMs = nowMs ?? (() => DateTime.now().millisecondsSinceEpoch);

  final int maxEntries;
  final int ttlMs;
  final int Function() _nowMs;

  // LinkedHashMap preserves insertion order; we move touched items to the end.
  final LinkedHashMap<String, int> _seen = LinkedHashMap<String, int>();

  /// Number of entries currently stored (before lazy expiration pruning).
  int get length => _seen.length;

  /// Returns `true` if [packetId] has already been seen within [ttlMs].
  bool has(String packetId) {
    final ts = _seen[packetId];
    if (ts == null) return false;
    final now = _nowMs();
    if (now - ts > ttlMs) {
      _seen.remove(packetId);
      return false;
    }
    // Refresh LRU order.
    _seen.remove(packetId);
    _seen[packetId] = ts;
    return true;
  }

  /// Marks [packetId] as seen. Returns `true` if newly added, `false` if duplicate.
  bool add(String packetId) {
    final now = _nowMs();
    final existing = _seen[packetId];
    if (existing != null && now - existing <= ttlMs) {
      _seen.remove(packetId);
      _seen[packetId] = existing;
      return false;
    }

    _seen.remove(packetId);
    _seen[packetId] = now;
    _evictIfNeeded(now);
    return true;
  }

  /// Removes all expired entries and trims to [maxEntries].
  void prune() {
    _evictIfNeeded(_nowMs());
  }

  /// Clears the cache completely.
  void clear() {
    _seen.clear();
  }

  /// Returns all non-expired packet IDs currently tracked (useful for DTN sync).
  List<String> activeIds() {
    final now = _nowMs();
    _evictExpired(now);
    return _seen.keys.toList(growable: false);
  }

  void _evictExpired(int now) {
    final expiredKeys = <String>[];
    for (final entry in _seen.entries) {
      if (now - entry.value > ttlMs) {
        expiredKeys.add(entry.key);
      }
    }
    for (final key in expiredKeys) {
      _seen.remove(key);
    }
  }

  void _evictIfNeeded(int now) {
    if (_seen.length <= maxEntries) return;
    _evictExpired(now);
    while (_seen.length > maxEntries) {
      _seen.remove(_seen.keys.first);
    }
  }
}
