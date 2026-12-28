import 'dart:async';
import 'dart:convert';

import 'package:http/http.dart' as http;

import '../protocol/packet.dart';
import 'local_packet_store.dart';

/// Result of a Gateway batch upload attempt.
class GatewaySyncResult {
  const GatewaySyncResult({
    required this.attemptedCount,
    required this.acceptedIds,
    required this.duplicateIds,
    required this.rejectedIds,
    required this.acks,
    this.errorMessage,
  });

  final int attemptedCount;
  final List<String> acceptedIds;
  final List<String> duplicateIds;
  final List<String> rejectedIds;
  final List<AckPayload> acks;
  final String? errorMessage;

  bool get isSuccess => errorMessage == null;
  int get syncedCount => acceptedIds.length + duplicateIds.length;
}

/// Callback invoked when the gateway receives ACKs that should be broadcast
/// back into the mesh so origin devices know their SOS/SAFE reached the center.
typedef AckCallback = Future<void> Function(AckPayload ack);

/// Automatic Gateway Sync Service (`ARCHITECTURE.md` §4 & `PRD.md` FR-06).
///
/// Detects internet availability (by probing backend health endpoint or
/// injected probe) and automatically batch-uploads pending Store-Carry-Forward
/// packets to `POST /api/v1/gateway/packets` idempotently.
class GatewaySyncService {
  GatewaySyncService({
    required this.store,
    required this.gatewayId,
    this.baseUrl = 'http://localhost:4000',
    http.Client? httpClient,
    Future<bool> Function()? connectivityProbe,
    this.onAckReceived,
    this.pollInterval = const Duration(seconds: 20),
    this.batchSize = 50,
  })  : _client = httpClient ?? http.Client(),
        _ownsClient = httpClient == null,
        _connectivityProbe = connectivityProbe;

  final LocalPacketStore store;
  final String gatewayId;
  final String baseUrl;
  final http.Client _client;
  final bool _ownsClient;
  final Future<bool> Function()? _connectivityProbe;
  final AckCallback? onAckReceived;
  final Duration pollInterval;
  final int batchSize;

  Timer? _timer;
  bool _isSyncing = false;
  bool _hasInternet = false;
  int _totalUploadedCount = 0;
  DateTime? _lastSyncAt;

  bool get hasInternet => _hasInternet;
  bool get isSyncing => _isSyncing;
  int get totalUploadedCount => _totalUploadedCount;
  DateTime? get lastSyncAt => _lastSyncAt;

  final StreamController<bool> _internetController =
      StreamController<bool>.broadcast();
  Stream<bool> get internetStream => _internetController.stream;

  void startAutoSync() {
    _timer?.cancel();
    _timer = Timer.periodic(pollInterval, (_) {
      unawaited(syncIfOnline());
    });
    unawaited(syncIfOnline());
  }

  void stopAutoSync() {
    _timer?.cancel();
    _timer = null;
  }

  /// Checks whether the CNW backend is currently reachable.
  Future<bool> checkInternetConnectivity() async {
    bool online;
    if (_connectivityProbe != null) {
      online = await _connectivityProbe();
    } else {
      try {
        final uri = Uri.parse('$baseUrl/api/v1/health');
        final response =
            await _client.get(uri).timeout(const Duration(seconds: 4));
        online = response.statusCode >= 200 && response.statusCode < 300;
      } catch (_) {
        online = false;
      }
    }

    if (online != _hasInternet) {
      _hasInternet = online;
      if (!_internetController.isClosed) {
        _internetController.add(online);
      }
    }
    return online;
  }

  /// Checks connectivity and uploads all pending packets if online.
  Future<GatewaySyncResult?> syncIfOnline() async {
    final online = await checkInternetConnectivity();
    if (!online) return null;
    return syncPendingPackets();
  }

  /// Batch-uploads pending `SOS`/`SAFE` packets to `POST /api/v1/gateway/packets`.
  Future<GatewaySyncResult> syncPendingPackets() async {
    if (_isSyncing) {
      return const GatewaySyncResult(
        attemptedCount: 0,
        acceptedIds: <String>[],
        duplicateIds: <String>[],
        rejectedIds: <String>[],
        acks: <AckPayload>[],
      );
    }

    _isSyncing = true;
    try {
      final pending = await store.getPendingGatewayUploads(limit: batchSize);
      if (pending.isEmpty) {
        _lastSyncAt = DateTime.now();
        return const GatewaySyncResult(
          attemptedCount: 0,
          acceptedIds: <String>[],
          duplicateIds: <String>[],
          rejectedIds: <String>[],
          acks: <AckPayload>[],
        );
      }

      final uri = Uri.parse('$baseUrl/api/v1/gateway/packets');
      final body = jsonEncode(<String, dynamic>{
        'gatewayId': gatewayId,
        'sentAt': DateTime.now().millisecondsSinceEpoch,
        'packets': pending.map((StoredPacketRecord r) => r.packet.toJson()).toList(),
      });

      final response = await _client
          .post(
            uri,
            headers: const <String, String>{
              'Content-Type': 'application/json',
              'Accept': 'application/json',
            },
            body: body,
          )
          .timeout(const Duration(seconds: 10));

      if (response.statusCode < 200 || response.statusCode >= 300) {
        return GatewaySyncResult(
          attemptedCount: pending.length,
          acceptedIds: const <String>[],
          duplicateIds: const <String>[],
          rejectedIds: const <String>[],
          acks: const <AckPayload>[],
          errorMessage: 'HTTP ${response.statusCode}: ${response.body}',
        );
      }

      final now = DateTime.now().millisecondsSinceEpoch;
      final parsed = _parseGatewayResponse(response.body, pending, now);

      // Mark both newly accepted and idempotently duplicated packets as uploaded.
      final completedIds = <String>[
        ...parsed.acceptedIds,
        ...parsed.duplicateIds,
      ];
      await store.markUploaded(completedIds, uploadedAtMs: now);
      _totalUploadedCount += completedIds.length;
      _lastSyncAt = DateTime.now();

      for (final ack in parsed.acks) {
        await store.markAcknowledged(
          ack.ackPacketId,
          gatewayId: ack.gatewayId,
          receivedAtMs: ack.receivedAt,
        );
        if (onAckReceived != null) {
          await onAckReceived!(ack);
        }
      }

      return parsed;
    } catch (e) {
      return GatewaySyncResult(
        attemptedCount: 0,
        acceptedIds: const <String>[],
        duplicateIds: const <String>[],
        rejectedIds: const <String>[],
        acks: const <AckPayload>[],
        errorMessage: e.toString(),
      );
    } finally {
      _isSyncing = false;
    }
  }

  GatewaySyncResult _parseGatewayResponse(
    String rawBody,
    List<StoredPacketRecord> sent,
    int nowMs,
  ) {
    if (rawBody.trim().isEmpty) {
      final ids = sent.map((StoredPacketRecord r) => r.packet.packetId).toList();
      return GatewaySyncResult(
        attemptedCount: sent.length,
        acceptedIds: ids,
        duplicateIds: const <String>[],
        rejectedIds: const <String>[],
        acks: ids
            .map(
              (String id) => AckPayload(
                ackPacketId: id,
                gatewayId: gatewayId,
                receivedAt: nowMs,
              ),
            )
            .toList(),
      );
    }

    final decoded = jsonDecode(rawBody);
    if (decoded is! Map<String, dynamic>) {
      final ids = sent.map((StoredPacketRecord r) => r.packet.packetId).toList();
      return GatewaySyncResult(
        attemptedCount: sent.length,
        acceptedIds: ids,
        duplicateIds: const <String>[],
        rejectedIds: const <String>[],
        acks: const <AckPayload>[],
      );
    }

    final acceptedIds = _extractIdList(decoded['accepted']);
    final duplicateIds = _extractIdList(decoded['duplicates']);
    final rejectedIds = _extractIdList(decoded['rejected']);

    // Support backend response format that returns `results: [{packetId, status}]`.
    if (acceptedIds.isEmpty &&
        duplicateIds.isEmpty &&
        decoded['results'] is List<dynamic>) {
      for (final item in decoded['results'] as List<dynamic>) {
        if (item is Map<String, dynamic>) {
          final id = item['packetId'] as String?;
          final status = item['status'] as String?;
          if (id == null) continue;
          if (status == 'accepted' || status == 'created') {
            acceptedIds.add(id);
          } else if (status == 'duplicate') {
            duplicateIds.add(id);
          } else if (status == 'rejected' || status == 'invalid') {
            rejectedIds.add(id);
          }
        }
      }
    }

    // Parse explicit ACKs if backend included them; otherwise synthesize ACKs
    // for accepted/duplicate SOS & SAFE packets.
    final acks = <AckPayload>[];
    if (decoded['acks'] is List<dynamic>) {
      for (final rawAck in decoded['acks'] as List<dynamic>) {
        if (rawAck is Map<String, dynamic>) {
          acks.add(AckPayload.fromJson(rawAck));
        }
      }
    } else {
      final confirmedSet = <String>{...acceptedIds, ...duplicateIds};
      for (final rec in sent) {
        if (confirmedSet.contains(rec.packet.packetId) &&
            (rec.packet.type == PacketType.sos ||
                rec.packet.type == PacketType.safe)) {
          acks.add(
            AckPayload(
              ackPacketId: rec.packet.packetId,
              gatewayId: gatewayId,
              receivedAt: nowMs,
            ),
          );
        }
      }
    }

    return GatewaySyncResult(
      attemptedCount: sent.length,
      acceptedIds: acceptedIds,
      duplicateIds: duplicateIds,
      rejectedIds: rejectedIds,
      acks: acks,
    );
  }

  List<String> _extractIdList(dynamic raw) {
    if (raw is! List<dynamic>) return <String>[];
    final ids = <String>[];
    for (final item in raw) {
      if (item is String) {
        ids.add(item);
      } else if (item is Map<String, dynamic> && item['packetId'] is String) {
        ids.add(item['packetId'] as String);
      }
    }
    return ids;
  }

  Future<void> dispose() async {
    stopAutoSync();
    await _internetController.close();
    if (_ownsClient) {
      _client.close();
    }
  }
}
