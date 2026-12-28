/// Per-sender sliding-window rate limiter & invalid-signature cooldown guard.
///
/// Mitigates DoS / broadcast storm and battery-drain attacks (`SECURITY.md` §1).
class SenderRateLimiter {
  SenderRateLimiter({
    this.maxPacketsPerWindow = 3,
    this.windowMs = 60 * 1000,
    this.invalidSigThreshold = 3,
    this.cooldownMs = 5 * 60 * 1000,
    int Function()? nowMs,
  }) : _nowMs = nowMs ?? (() => DateTime.now().millisecondsSinceEpoch);

  final int maxPacketsPerWindow;
  final int windowMs;
  final int invalidSigThreshold;
  final int cooldownMs;
  final int Function() _nowMs;

  final Map<String, List<int>> _timestamps = <String, List<int>>{};
  final Map<String, int> _invalidSigCounts = <String, int>{};
  final Map<String, int> _cooldownUntil = <String, int>{};

  /// Returns `true` if [senderKey] is currently in invalid-signature cooldown.
  bool isBlocked(String senderKey) {
    final until = _cooldownUntil[senderKey];
    if (until == null) return false;
    final now = _nowMs();
    if (now >= until) {
      _cooldownUntil.remove(senderKey);
      _invalidSigCounts.remove(senderKey);
      return false;
    }
    return true;
  }

  /// Checks and records an accepted packet from [senderKey].
  ///
  /// Returns `true` if allowed, `false` if rate limit exceeded or blocked.
  bool allow(String senderKey) {
    if (isBlocked(senderKey)) return false;

    final now = _nowMs();
    final list = _timestamps.putIfAbsent(senderKey, () => <int>[]);
    list.removeWhere((int ts) => now - ts > windowMs);

    if (list.length >= maxPacketsPerWindow) {
      return false;
    }

    list.add(now);
    return true;
  }

  /// Records an invalid signature from [senderKey]. Places sender on temporary
  /// cooldown after [invalidSigThreshold] failures.
  void recordInvalidSignature(String senderKey) {
    final count = (_invalidSigCounts[senderKey] ?? 0) + 1;
    _invalidSigCounts[senderKey] = count;
    if (count >= invalidSigThreshold) {
      _cooldownUntil[senderKey] = _nowMs() + cooldownMs;
    }
  }

  void clear() {
    _timestamps.clear();
    _invalidSigCounts.clear();
    _cooldownUntil.clear();
  }
}
