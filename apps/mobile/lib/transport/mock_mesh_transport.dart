import 'dart:async';
import 'dart:math';
import 'dart:typed_data';

import 'mesh_transport.dart';

/// 2D coordinates in meters for mock multi-hop topology simulation.
class MockNodePosition {
  const MockNodePosition(this.xMeters, this.yMeters);

  final double xMeters;
  final double yMeters;

  double distanceTo(MockNodePosition other) {
    final dx = xMeters - other.xMeters;
    final dy = yMeters - other.yMeters;
    return sqrt(dx * dx + dy * dy);
  }
}

/// Shared in-memory radio medium connecting multiple [MockMeshTransport] nodes.
///
/// Supports spatial radio range (BLE / Wi-Fi Direct), dynamic node movement
/// (Store-Carry-Forward DTN testing), simulated link latency, and optional
/// packet loss.
class MockRadioMedium {
  MockRadioMedium({
    this.defaultRangeMeters = 120.0,
    this.packetLossRate = 0.0,
    this.latencyMs = 5,
    Random? random,
  }) : _random = random ?? Random(42);

  final double defaultRangeMeters;
  final double packetLossRate;
  final int latencyMs;
  final Random _random;

  final Map<String, MockMeshTransport> _nodes = <String, MockMeshTransport>{};
  final Map<String, MockNodePosition> _positions = <String, MockNodePosition>{};
  final Map<String, double> _ranges = <String, double>{};

  /// Total raw frames transmitted across the medium (for test assertions).
  int totalTransmissions = 0;

  void registerNode(
    MockMeshTransport transport, {
    required MockNodePosition position,
    double? rangeMeters,
  }) {
    _nodes[transport.nodeId] = transport;
    _positions[transport.nodeId] = position;
    _ranges[transport.nodeId] = rangeMeters ?? defaultRangeMeters;
    _refreshAllPeers();
  }

  void unregisterNode(String nodeId) {
    _nodes.remove(nodeId);
    _positions.remove(nodeId);
    _ranges.remove(nodeId);
    _refreshAllPeers();
  }

  /// Moves [nodeId] to [newPosition] and immediately updates neighbor tables
  /// for all nodes (simulating DTN courier movement).
  void moveNode(String nodeId, MockNodePosition newPosition) {
    if (!_nodes.containsKey(nodeId)) return;
    _positions[nodeId] = newPosition;
    _refreshAllPeers();
  }

  /// Returns all active nodes currently within radio range of [senderId].
  List<MockMeshTransport> neighborsOf(String senderId) {
    final sender = _nodes[senderId];
    final senderPos = _positions[senderId];
    if (sender == null || senderPos == null || !sender.isActive) {
      return const <MockMeshTransport>[];
    }

    final senderRange = _ranges[senderId] ?? defaultRangeMeters;
    final result = <MockMeshTransport>[];

    for (final entry in _nodes.entries) {
      if (entry.key == senderId) continue;
      final peer = entry.value;
      if (!peer.isActive) continue;
      final peerPos = _positions[entry.key]!;
      final peerRange = _ranges[entry.key] ?? defaultRangeMeters;
      final effectiveRange = min(senderRange, peerRange);
      if (senderPos.distanceTo(peerPos) <= effectiveRange) {
        result.add(peer);
      }
    }
    return result;
  }

  Future<int> broadcastFrom(String senderId, Uint8List bytes) async {
    final neighbors = neighborsOf(senderId);
    var delivered = 0;
    for (final neighbor in neighbors) {
      final ok = await deliverDirect(senderId, neighbor.nodeId, bytes);
      if (ok) delivered++;
    }
    return delivered;
  }

  Future<bool> deliverDirect(
    String senderId,
    String targetId,
    Uint8List bytes,
  ) async {
    final sender = _nodes[senderId];
    final target = _nodes[targetId];
    if (sender == null || target == null || !sender.isActive || !target.isActive) {
      return false;
    }

    final senderPos = _positions[senderId]!;
    final targetPos = _positions[targetId]!;
    final effectiveRange = min(
      _ranges[senderId] ?? defaultRangeMeters,
      _ranges[targetId] ?? defaultRangeMeters,
    );
    if (senderPos.distanceTo(targetPos) > effectiveRange) {
      return false;
    }

    totalTransmissions++;
    if (packetLossRate > 0 && _random.nextDouble() < packetLossRate) {
      return false;
    }

    final copy = Uint8List.fromList(bytes);
    if (latencyMs > 0) {
      await Future<void>.delayed(Duration(milliseconds: latencyMs));
    }
    if (!target.isActive) return false;

    target._deliverIncoming(
      IncomingFrame(
        peerId: senderId,
        transport: target.type,
        bytes: copy,
        receivedAtMs: DateTime.now().millisecondsSinceEpoch,
      ),
    );
    return true;
  }

  void _refreshAllPeers() {
    final now = DateTime.now().millisecondsSinceEpoch;
    for (final entry in _nodes.entries) {
      final nodeId = entry.key;
      final node = entry.value;
      final myPos = _positions[nodeId];
      if (!node.isActive || myPos == null) {
        node._updatePeers(const <PeerDevice>[]);
        continue;
      }
      final peers = neighborsOf(nodeId).map((MockMeshTransport neighbor) {
        final dist = myPos.distanceTo(_positions[neighbor.nodeId]!);
        final rssi = (-45 - (dist * 0.45)).round().clamp(-105, -35);
        return PeerDevice(
          id: neighbor.nodeId,
          name: neighbor.displayName,
          transport: neighbor.type,
          rssi: rssi,
          supportsWifiDirect: neighbor.supportsWifiDirect,
          hasInternet: neighbor.hasInternet,
          lastSeenAtMs: now,
        );
      }).toList(growable: false);
      node._updatePeers(peers);
    }
  }
}

/// In-memory [MeshTransport] for deterministic unit and multi-hop integration tests.
class MockMeshTransport implements MeshTransport {
  MockMeshTransport({
    required this.nodeId,
    required this.medium,
    String? displayName,
    this.transportType = TransportType.mock,
    this.supportsWifiDirect = true,
    this.hasInternet = false,
  }) : displayName = displayName ?? nodeId;

  final String nodeId;
  final String displayName;
  final MockRadioMedium medium;
  final TransportType transportType;
  final bool supportsWifiDirect;
  bool hasInternet;

  TransportState _state = TransportState.stopped;
  List<PeerDevice> _peers = const <PeerDevice>[];

  final StreamController<IncomingFrame> _incomingController =
      StreamController<IncomingFrame>.broadcast();
  final StreamController<List<PeerDevice>> _peersController =
      StreamController<List<PeerDevice>>.broadcast();

  bool get isActive =>
      _state == TransportState.running || _state == TransportState.survivalMode;

  @override
  TransportType get type => transportType;

  @override
  TransportState get state => _state;

  @override
  Stream<IncomingFrame> get incomingFrames => _incomingController.stream;

  @override
  Stream<List<PeerDevice>> get peersStream => _peersController.stream;

  @override
  List<PeerDevice> get currentPeers => List<PeerDevice>.unmodifiable(_peers);

  @override
  Future<void> start() async {
    _state = TransportState.running;
    medium._refreshAllPeers();
  }

  @override
  Future<void> stop() async {
    _state = TransportState.stopped;
    _updatePeers(const <PeerDevice>[]);
    medium._refreshAllPeers();
  }

  @override
  Future<void> setSurvivalMode(bool enabled) async {
    if (!isActive) return;
    _state = enabled ? TransportState.survivalMode : TransportState.running;
  }

  @override
  Future<int> broadcast(Uint8List packetBytes) async {
    if (!isActive) return 0;
    return medium.broadcastFrom(nodeId, packetBytes);
  }

  @override
  Future<bool> sendToPeer(String peerId, Uint8List packetBytes) async {
    if (!isActive) return false;
    return medium.deliverDirect(nodeId, peerId, packetBytes);
  }

  void _deliverIncoming(IncomingFrame frame) {
    if (!_incomingController.isClosed) {
      _incomingController.add(frame);
    }
  }

  void _updatePeers(List<PeerDevice> peers) {
    _peers = peers;
    if (!_peersController.isClosed) {
      _peersController.add(currentPeers);
    }
  }

  @override
  Future<void> dispose() async {
    await stop();
    medium.unregisterNode(nodeId);
    await _incomingController.close();
    await _peersController.close();
  }
}
