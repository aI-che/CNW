import 'dart:async';
import 'dart:convert';
import 'dart:io';
import 'dart:math';
import 'dart:typed_data';

import 'mesh_transport.dart';

/// Default UDP broadcast port shared between Android phone and Linux desktop
/// ULAK instances on the same Wi-Fi LAN.
const int kUdpMeshPort = 41234;

/// LAN UDP Broadcast discovery & packet transport (default port `41234`).
///
/// Enables real-time peer discovery and CNW binary packet exchange between
/// an Android device and a Linux desktop Flutter instance on the same Wi-Fi
/// network without requiring internet access or a central server.
class UdpBroadcastTransport implements MeshTransport {
  UdpBroadcastTransport({
    String? nodeId,
    this.displayName = 'ULAK-LAN',
    this.port = kUdpMeshPort,
    this.broadcastPort,
    InternetAddress? bindAddress,
    InternetAddress? broadcastAddress,
    this.beaconInterval = const Duration(seconds: 3),
    this.survivalBeaconInterval = const Duration(seconds: 12),
    this.peerTimeoutMs = 15000,
  })  : nodeId = nodeId ?? _generateLocalNodeId(),
        _bindAddress = bindAddress ?? InternetAddress.anyIPv4,
        _broadcastAddress =
            broadcastAddress ?? InternetAddress('255.255.255.255');

  static const String _helloPrefix = 'ULAK_HELLO:';
  static const String _packetPrefix = 'ULAK_PKT:';

  final String nodeId;
  final String displayName;
  final int port;
  final int? broadcastPort;
  final InternetAddress _bindAddress;
  final InternetAddress _broadcastAddress;
  final Duration beaconInterval;
  final Duration survivalBeaconInterval;
  final int peerTimeoutMs;

  RawDatagramSocket? _socket;
  StreamSubscription<RawSocketEvent>? _socketSub;
  Timer? _beaconTimer;

  TransportState _state = TransportState.stopped;
  bool _survivalMode = false;

  final Map<String, PeerDevice> _peers = <String, PeerDevice>{};
  final Map<String, ({InternetAddress address, int port})> _peerEndpoints =
      <String, ({InternetAddress address, int port})>{};

  final StreamController<IncomingFrame> _incomingController =
      StreamController<IncomingFrame>.broadcast();
  final StreamController<List<PeerDevice>> _peersController =
      StreamController<List<PeerDevice>>.broadcast();

  /// Actual bound local UDP port (useful when binding to ephemeral port `0`).
  int get boundPort => _socket?.port ?? port;

  @override
  TransportType get type => TransportType.udpBroadcast;

  @override
  TransportState get state => _state;

  @override
  Stream<IncomingFrame> get incomingFrames => _incomingController.stream;

  @override
  Stream<List<PeerDevice>> get peersStream => _peersController.stream;

  @override
  List<PeerDevice> get currentPeers =>
      List<PeerDevice>.unmodifiable(_peers.values);

  static String _generateLocalNodeId() {
    final rng = Random();
    final bytes = List<int>.generate(4, (_) => rng.nextInt(256));
    return bytes
        .map((int b) => b.toRadixString(16).padLeft(2, '0'))
        .join();
  }

  /// Encodes a LAN discovery HELLO datagram (`ULAK_HELLO:<nodeId>:<displayName>`).
  static Uint8List encodeHello(String nodeId, String displayName) {
    final safeName = displayName.replaceAll(':', '_');
    return Uint8List.fromList(utf8.encode('$_helloPrefix$nodeId:$safeName'));
  }

  /// Encodes a CNW binary packet wrapped with sender `nodeId` so local UDP
  /// broadcast loopback frames are ignored cleanly.
  static Uint8List encodePacketDatagram(String nodeId, Uint8List packetBytes) {
    final header = utf8.encode('$_packetPrefix$nodeId:');
    final out = Uint8List(header.length + packetBytes.length);
    out.setRange(0, header.length, header);
    out.setRange(header.length, out.length, packetBytes);
    return out;
  }

  @override
  Future<void> start() async {
    if (_state == TransportState.running ||
        _state == TransportState.survivalMode) {
      return;
    }

    _state = TransportState.starting;
    try {
      RawDatagramSocket socket;
      try {
        socket = await RawDatagramSocket.bind(
          _bindAddress,
          port,
          reuseAddress: true,
          reusePort: !Platform.isWindows,
        );
      } catch (_) {
        socket = await RawDatagramSocket.bind(
          _bindAddress,
          port,
          reuseAddress: true,
        );
      }

      socket.broadcastEnabled = true;
      _socket = socket;
      _socketSub = socket.listen(
        _onSocketEvent,
        onError: (Object error, StackTrace stack) {
          // UDP send errors can arrive on the stream after send() returns.
          // Leave the beacon timer active so discovery resumes on reconnect.
          if (error is SocketException) {
            stderr.writeln('UDP discovery unavailable: ${error.message}');
            return;
          }
          Error.throwWithStackTrace(error, stack);
        },
      );

      _state =
          _survivalMode ? TransportState.survivalMode : TransportState.running;

      _sendHelloBroadcast();
      _restartBeaconTimer();
    } catch (_) {
      _state = TransportState.error;
    }
  }

  @override
  Future<void> stop() async {
    _beaconTimer?.cancel();
    _beaconTimer = null;
    await _socketSub?.cancel();
    _socketSub = null;
    _socket?.close();
    _socket = null;

    _peers.clear();
    _peerEndpoints.clear();
    _state = TransportState.stopped;
    _emitPeers();
  }

  @override
  Future<void> setSurvivalMode(bool enabled) async {
    _survivalMode = enabled;
    if (_state == TransportState.running ||
        _state == TransportState.survivalMode) {
      _state = enabled ? TransportState.survivalMode : TransportState.running;
      _restartBeaconTimer();
    }
  }

  @override
  Future<int> broadcast(Uint8List packetBytes) async {
    final socket = _socket;
    if (socket == null ||
        (_state != TransportState.running &&
            _state != TransportState.survivalMode)) {
      return 0;
    }

    final datagram = encodePacketDatagram(nodeId, packetBytes);
    final targetPort = broadcastPort ?? boundPort;

    var sent = 0;
    try {
      final bytesSent = socket.send(datagram, _broadcastAddress, targetPort);
      if (bytesSent > 0) {
        sent = _peers.isEmpty ? 1 : _peers.length;
      }
    } catch (_) {
      // Broadcast may be blocked on some networks; fall back to known peer unicasts.
    }

    // Also deliver directly to discovered peers whose port/IP may differ from broadcast.
    var unicastSent = 0;
    for (final endpoint in _peerEndpoints.values.toList()) {
      try {
        final bytesSent =
            socket.send(datagram, endpoint.address, endpoint.port);
        if (bytesSent > 0) unicastSent++;
      } catch (_) {}
    }

    return unicastSent > sent ? unicastSent : sent;
  }

  @override
  Future<bool> sendToPeer(String peerId, Uint8List packetBytes) async {
    final socket = _socket;
    final endpoint = _peerEndpoints[peerId];
    if (socket == null || endpoint == null) return false;

    final datagram = encodePacketDatagram(nodeId, packetBytes);
    try {
      return socket.send(datagram, endpoint.address, endpoint.port) > 0;
    } catch (_) {
      return false;
    }
  }

  void _restartBeaconTimer() {
    _beaconTimer?.cancel();
    final interval = _survivalMode ? survivalBeaconInterval : beaconInterval;
    _beaconTimer = Timer.periodic(interval, (_) {
      _pruneStalePeers();
      _sendHelloBroadcast();
    });
  }

  void _sendHelloBroadcast() {
    final socket = _socket;
    if (socket == null) return;
    final hello = encodeHello(nodeId, displayName);
    final targetPort = broadcastPort ?? boundPort;
    try {
      socket.send(hello, _broadcastAddress, targetPort);
    } catch (_) {}
  }

  void _onSocketEvent(RawSocketEvent event) {
    if (event != RawSocketEvent.read) return;
    final socket = _socket;
    if (socket == null) return;

    while (true) {
      final dg = socket.receive();
      if (dg == null) break;
      _handleDatagram(dg);
    }
  }

  void _handleDatagram(Datagram dg) {
    final data = dg.data;
    if (data.isEmpty) return;

    final now = DateTime.now().millisecondsSinceEpoch;

    // 1. Discovery HELLO datagram: `ULAK_HELLO:<peerNodeId>:<peerName>`
    final helloHeaderBytes = utf8.encode(_helloPrefix);
    if (_startsWith(data, helloHeaderBytes)) {
      final decoded = utf8.decode(data, allowMalformed: true);
      final rest = decoded.substring(_helloPrefix.length);
      final sep = rest.indexOf(':');
      if (sep <= 0) return;

      final remoteNodeId = rest.substring(0, sep);
      if (remoteNodeId == nodeId) return; // Ignore own broadcast loopback.

      final remoteName = rest.substring(sep + 1).trim();
      _upsertPeer(
        remoteNodeId: remoteNodeId,
        remoteName: remoteName.isEmpty ? 'ULAK-$remoteNodeId' : remoteName,
        address: dg.address,
        remotePort: dg.port,
        nowMs: now,
      );
      return;
    }

    // 2. Wrapped CNW packet datagram: `ULAK_PKT:<senderNodeId>:<binaryPayload>`
    final pktHeaderBytes = utf8.encode(_packetPrefix);
    if (_startsWith(data, pktHeaderBytes)) {
      final colonIdx = data.indexOf(0x3A, pktHeaderBytes.length); // ':'
      if (colonIdx <= pktHeaderBytes.length || colonIdx + 1 >= data.length) {
        return;
      }
      final remoteNodeId = utf8.decode(
        data.sublist(pktHeaderBytes.length, colonIdx),
        allowMalformed: true,
      );
      if (remoteNodeId == nodeId) return; // Ignore own broadcast loopback.

      final peerId = _upsertPeer(
        remoteNodeId: remoteNodeId,
        remoteName: _peers['udp-$remoteNodeId']?.name ?? 'ULAK-$remoteNodeId',
        address: dg.address,
        remotePort: dg.port,
        nowMs: now,
      );
      final payload = Uint8List.fromList(data.sublist(colonIdx + 1));
      if (!_incomingController.isClosed && payload.isNotEmpty) {
        _incomingController.add(
          IncomingFrame(
            peerId: peerId,
            transport: TransportType.udpBroadcast,
            bytes: payload,
            receivedAtMs: now,
          ),
        );
      }
      return;
    }

    // 3. Fallback: raw CNW binary frame starting with magic "CM" (0x43, 0x4D).
    if (data.length >= 2 && data[0] == 0x43 && data[1] == 0x4D) {
      final peerId = 'udp-${dg.address.address}:${dg.port}';
      if (!_incomingController.isClosed) {
        _incomingController.add(
          IncomingFrame(
            peerId: peerId,
            transport: TransportType.udpBroadcast,
            bytes: Uint8List.fromList(data),
            receivedAtMs: now,
          ),
        );
      }
    }
  }

  String _upsertPeer({
    required String remoteNodeId,
    required String remoteName,
    required InternetAddress address,
    required int remotePort,
    required int nowMs,
  }) {
    final peerId = 'udp-$remoteNodeId';
    final isNew = !_peers.containsKey(peerId);
    _peers[peerId] = PeerDevice(
      id: peerId,
      name: remoteName,
      transport: TransportType.udpBroadcast,
      rssi: -48,
      lastSeenAtMs: nowMs,
    );
    _peerEndpoints[peerId] = (address: address, port: remotePort);
    if (isNew) {
      _emitPeers();
    }
    return peerId;
  }

  void _pruneStalePeers() {
    final cutoff = DateTime.now().millisecondsSinceEpoch - peerTimeoutMs;
    final staleIds = _peers.entries
        .where((MapEntry<String, PeerDevice> e) => e.value.lastSeenAtMs < cutoff)
        .map((MapEntry<String, PeerDevice> e) => e.key)
        .toList();
    if (staleIds.isEmpty) return;
    for (final id in staleIds) {
      _peers.remove(id);
      _peerEndpoints.remove(id);
    }
    _emitPeers();
  }

  bool _startsWith(Uint8List data, List<int> prefix) {
    if (data.length < prefix.length) return false;
    for (var i = 0; i < prefix.length; i++) {
      if (data[i] != prefix[i]) return false;
    }
    return true;
  }

  void _emitPeers() {
    if (!_peersController.isClosed) {
      _peersController.add(currentPeers);
    }
  }

  @override
  Future<void> dispose() async {
    await stop();
    await _incomingController.close();
    await _peersController.close();
  }
}
