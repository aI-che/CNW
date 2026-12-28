import 'dart:math';
import 'dart:typed_data';

import 'package:uuid/uuid.dart';

import 'binary_codec.dart';
import 'crypto_service.dart';
import 'dedup_cache.dart';
import 'packet.dart';
import 'priority_queue.dart';
import 'rate_limiter.dart';

/// Rejection / drop reason when processing an incoming mesh packet.
enum PacketDropReason {
  invalidFormat,
  duplicate,
  expiredOrFutureTimestamp,
  invalidTtl,
  rateLimited,
  invalidSignature,
}

/// Decision returned by [MeshRouter.handleIncomingPacket] or [MeshRouter.handleIncomingBytes].
class RouteDecision {
  const RouteDecision({
    required this.accepted,
    required this.shouldForward,
    required this.shouldUploadToGateway,
    this.packet,
    this.forwardedPacket,
    this.forwardJitterMs = 0,
    this.dropReason,
  });

  const RouteDecision.dropped(this.dropReason)
      : accepted = false,
        shouldForward = false,
        shouldUploadToGateway = false,
        packet = null,
        forwardedPacket = null,
        forwardJitterMs = 0;

  final bool accepted;
  final bool shouldForward;
  final bool shouldUploadToGateway;
  final MeshPacket? packet;
  final MeshPacket? forwardedPacket;
  final int forwardJitterMs;
  final PacketDropReason? dropReason;
}

/// Core CNW Controlled Flooding + Store-Carry-Forward routing decision engine.
///
/// Implements all rules in `PROTOCOL.md` §6 and `SECURITY.md`:
/// - Magic/version check (via [BinaryCodec])
/// - LRU Deduplication ([DedupCache])
/// - Clock-skew-tolerant timestamp window (`-48h` .. `+10m`)
/// - `MAX_TTL = 20` enforcement
/// - Per-sender rate limiting & invalid-signature cooldown ([SenderRateLimiter])
/// - Ed25519 signature verification ([CryptoService])
/// - Priority Store-Carry-Forward queueing ([MeshPriorityQueue])
/// - TTL decrement (`ttl - 1`), `hopCount + 1`, relay `trace` append, and
///   100–600 ms random broadcast-storm jitter.
class MeshRouter {
  MeshRouter({
    required this.localShortId,
    CryptoService? crypto,
    DedupCache? dedupCache,
    MeshPriorityQueue? priorityQueue,
    SenderRateLimiter? rateLimiter,
    Random? random,
    int Function()? nowMs,
    this.maxPastAgeMs = 48 * 60 * 60 * 1000,
    this.maxFutureSkewMs = 10 * 60 * 1000,
    this.minJitterMs = 100,
    this.maxJitterMs = 600,
  })  : crypto = crypto ?? CryptoService(),
        dedupCache = dedupCache ?? DedupCache(nowMs: nowMs),
        priorityQueue = priorityQueue ?? MeshPriorityQueue(),
        rateLimiter = rateLimiter ?? SenderRateLimiter(nowMs: nowMs),
        _random = random ?? Random(),
        _nowMs = nowMs ?? (() => DateTime.now().millisecondsSinceEpoch);

  static const Uuid _uuid = Uuid();

  final String localShortId;
  final CryptoService crypto;
  final DedupCache dedupCache;
  final MeshPriorityQueue priorityQueue;
  final SenderRateLimiter rateLimiter;
  final Random _random;
  final int Function() _nowMs;

  final int maxPastAgeMs;
  final int maxFutureSkewMs;
  final int minJitterMs;
  final int maxJitterMs;

  int _relayedCount = 0;
  int _droppedCount = 0;

  int get relayedCount => _relayedCount;
  int get droppedCount => _droppedCount;

  /// Creates and signs a new outgoing [MeshPacket] originating from this device,
  /// records it in the dedup cache and priority queue so we do not re-process it.
  Future<MeshPacket> createSignedPacket({
    required CnwKeyPair identity,
    required PacketType type,
    required MeshPayload payload,
    int ttl = kDefaultTtl,
    int? priority,
    String? packetId,
    int? createdAtMs,
  }) async {
    final safeTtl = ttl.clamp(1, kMaxTtl);
    final unsigned = MeshPacket(
      version: kProtocolVersion,
      packetId: packetId ?? _uuid.v7(),
      type: type,
      priority: priority ?? type.defaultPriority,
      ttl: safeTtl,
      hopCount: 0,
      createdAt: createdAtMs ?? _nowMs(),
      senderPubKey: identity.publicKeyHex,
      payload: payload,
      signature: '0' * 128,
      trace: <String>[identity.shortId],
    );

    final signed = await crypto.signPacket(unsigned, identity.keyPair);
    dedupCache.add(signed.packetId);
    priorityQueue.enqueue(signed);
    return signed;
  }

  /// Decodes raw binary wire bytes and evaluates routing rules.
  Future<RouteDecision> handleIncomingBytes(Uint8List rawBytes) async {
    final MeshPacket packet;
    try {
      packet = BinaryCodec.decode(rawBytes);
    } catch (_) {
      _droppedCount++;
      return const RouteDecision.dropped(PacketDropReason.invalidFormat);
    }
    return handleIncomingPacket(packet);
  }

  /// Validates, deduplicates, verifies, queues, and decides forwarding for [packet].
  Future<RouteDecision> handleIncomingPacket(MeshPacket packet) async {
    // 1. Version & TTL bounds check.
    if (packet.version != kProtocolVersion) {
      _droppedCount++;
      return const RouteDecision.dropped(PacketDropReason.invalidFormat);
    }
    if (packet.ttl < 0 || packet.ttl > kMaxTtl) {
      _droppedCount++;
      return const RouteDecision.dropped(PacketDropReason.invalidTtl);
    }

    // 2. Deduplication check.
    if (dedupCache.has(packet.packetId)) {
      _droppedCount++;
      return const RouteDecision.dropped(PacketDropReason.duplicate);
    }

    // 3. Timestamp window check (-48h .. +10m).
    final now = _nowMs();
    if (packet.createdAt > now + maxFutureSkewMs ||
        now - packet.createdAt > maxPastAgeMs) {
      _droppedCount++;
      return const RouteDecision.dropped(
        PacketDropReason.expiredOrFutureTimestamp,
      );
    }

    // 4. Invalid-signature blacklist / rate limit check (applies to SOS/SAFE flooding).
    if (rateLimiter.isBlocked(packet.senderPubKey)) {
      _droppedCount++;
      return const RouteDecision.dropped(PacketDropReason.rateLimited);
    }

    // 5. Cryptographic signature verification (Ed25519).
    final validSig = await crypto.verifyPacket(packet);
    if (!validSig) {
      rateLimiter.recordInvalidSignature(packet.senderPubKey);
      _droppedCount++;
      return const RouteDecision.dropped(PacketDropReason.invalidSignature);
    }

    // 6. Rate limiting for SOS/SAFE packets per sender.
    if ((packet.type == PacketType.sos || packet.type == PacketType.safe) &&
        !rateLimiter.allow(packet.senderPubKey)) {
      _droppedCount++;
      return const RouteDecision.dropped(PacketDropReason.rateLimited);
    }

    // 7. Accept packet: add to dedup cache & priority queue.
    dedupCache.add(packet.packetId);

    final shouldUpload = packet.type == PacketType.sos ||
        packet.type == PacketType.safe ||
        packet.type == PacketType.ack;

    // 8. Forwarding decision (`PROTOCOL.md` §6.3):
    //    ttl <= 1 -> store locally, do NOT forward.
    //    ttl > 1  -> decrement ttl, increment hopCount, append trace, jitter 100-600ms.
    if (packet.ttl <= 1 || packet.type == PacketType.beacon) {
      if (packet.type != PacketType.beacon) {
        priorityQueue.enqueue(packet);
      }
      return RouteDecision(
        accepted: true,
        shouldForward: false,
        shouldUploadToGateway: shouldUpload,
        packet: packet,
      );
    }

    final forwarded = packet.copyForForward(relayShortId: localShortId);
    priorityQueue.enqueue(forwarded);
    _relayedCount++;

    final jitterSpan = max(1, maxJitterMs - minJitterMs + 1);
    final jitterMs = minJitterMs + _random.nextInt(jitterSpan);

    return RouteDecision(
      accepted: true,
      shouldForward: true,
      shouldUploadToGateway: shouldUpload,
      packet: packet,
      forwardedPacket: forwarded,
      forwardJitterMs: jitterMs,
    );
  }
}
