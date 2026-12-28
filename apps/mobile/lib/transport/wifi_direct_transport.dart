import 'dart:async';
import 'dart:typed_data';

import 'package:flutter/services.dart';

import 'mesh_transport.dart';

/// Platform channel identifiers shared with Android `WifiDirectPlugin.kt`.
const String kWifiDirectMethodChannel = 'com.cnw.mesh/wifi_direct';
const String kWifiDirectEventChannel = 'com.cnw.mesh/wifi_direct_events';

/// Length-prefixed TCP framing helper for Wi-Fi Direct batch streaming (`PROTOCOL.md` §5).
///
/// Format per packet: `[uint32 BE length (4 bytes) | binary packet bytes (N bytes)]`.
class WifiDirectBatchFramer {
  const WifiDirectBatchFramer();

  /// Encodes a batch of binary mesh packets into a single length-prefixed stream buffer.
  Uint8List encodeBatch(List<Uint8List> packets) {
    var totalLen = 0;
    for (final packet in packets) {
      totalLen += 4 + packet.length;
    }
    final out = Uint8List(totalLen);
    final view = ByteData.sublistView(out);
    var offset = 0;
    for (final packet in packets) {
      view.setUint32(offset, packet.length, Endian.big);
      offset += 4;
      out.setRange(offset, offset + packet.length, packet);
      offset += packet.length;
    }
    return out;
  }

  /// Decodes a length-prefixed buffer back into individual binary packets.
  List<Uint8List> decodeBatch(Uint8List streamBytes) {
    final packets = <Uint8List>[];
    final view = ByteData.sublistView(streamBytes);
    var offset = 0;
    while (offset + 4 <= streamBytes.length) {
      final len = view.getUint32(offset, Endian.big);
      offset += 4;
      if (len == 0 || offset + len > streamBytes.length) {
        throw FormatException(
          'Invalid Wi-Fi Direct frame length $len at offset $offset',
        );
      }
      packets.add(Uint8List.fromList(streamBytes.sublist(offset, offset + len)));
      offset += len;
    }
    return packets;
  }
}

/// Wi-Fi Direct (Layer 2 — high-bandwidth, 100–200m range) [MeshTransport].
///
/// Bridges Flutter Dart code to native Android `WifiP2pManager` (in
/// `android/app/src/main/kotlin/com/cnw/mesh/WifiDirectPlugin.kt`) via
/// [MethodChannel] and [EventChannel].
class WifiDirectTransport implements MeshTransport {
  WifiDirectTransport({
    MethodChannel? methodChannel,
    EventChannel? eventChannel,
    WifiDirectBatchFramer? framer,
  })  : _methodChannel =
            methodChannel ?? const MethodChannel(kWifiDirectMethodChannel),
        _eventChannel =
            eventChannel ?? const EventChannel(kWifiDirectEventChannel),
        _framer = framer ?? const WifiDirectBatchFramer();

  final MethodChannel _methodChannel;
  final EventChannel _eventChannel;
  final WifiDirectBatchFramer _framer;

  TransportState _state = TransportState.stopped;
  bool _survivalMode = false;

  final Map<String, PeerDevice> _peers = <String, PeerDevice>{};
  final StreamController<IncomingFrame> _incomingController =
      StreamController<IncomingFrame>.broadcast();
  final StreamController<List<PeerDevice>> _peersController =
      StreamController<List<PeerDevice>>.broadcast();

  StreamSubscription<dynamic>? _eventSub;

  @override
  TransportType get type => TransportType.wifiDirect;

  @override
  TransportState get state => _state;

  @override
  Stream<IncomingFrame> get incomingFrames => _incomingController.stream;

  @override
  Stream<List<PeerDevice>> get peersStream => _peersController.stream;

  @override
  List<PeerDevice> get currentPeers =>
      List<PeerDevice>.unmodifiable(_peers.values);

  @override
  Future<void> start() async {
    if (_state == TransportState.running ||
        _state == TransportState.survivalMode) {
      return;
    }

    _state = TransportState.starting;
    _eventSub = _eventChannel.receiveBroadcastStream().listen(
      _onNativeEvent,
      onError: (_) {
        _state = TransportState.error;
      },
    );

    try {
      await _methodChannel
          .invokeMethod<void>('startDiscovery')
          .timeout(const Duration(seconds: 3));
      _state =
          _survivalMode ? TransportState.survivalMode : TransportState.running;
    } on PlatformException {
      _state = TransportState.error;
    } on MissingPluginException {
      // Allows graceful operation on platforms without Wi-Fi Direct plugin (e.g. unit tests / desktop).
      _state = TransportState.stopped;
    } on TimeoutException {
      _state = TransportState.stopped;
    }
  }

  @override
  Future<void> stop() async {
    await _eventSub?.cancel();
    _eventSub = null;
    try {
      await _methodChannel.invokeMethod<void>('stopDiscovery');
    } catch (_) {}
    _peers.clear();
    _state = TransportState.stopped;
    _emitPeers();
  }

  @override
  Future<void> setSurvivalMode(bool enabled) async {
    _survivalMode = enabled;
    // Per ARCHITECTURE.md §2, Wi-Fi Direct pauses continuous discovery in battery
    // survival mode and only wakes on demand for bulk bursts.
    if (enabled && _state == TransportState.running) {
      try {
        await _methodChannel.invokeMethod<void>('stopDiscovery');
      } catch (_) {}
      _state = TransportState.survivalMode;
    } else if (!enabled && _state == TransportState.survivalMode) {
      try {
        await _methodChannel.invokeMethod<void>('startDiscovery');
      } catch (_) {}
      _state = TransportState.running;
    }
  }

  @override
  Future<int> broadcast(Uint8List packetBytes) async {
    return broadcastBatch(<Uint8List>[packetBytes]);
  }

  /// Streams a batch of Store-Carry-Forward packets over Wi-Fi Direct TCP socket
  /// with 4-byte uint32 BE length prefixes (`PROTOCOL.md` §5).
  Future<int> broadcastBatch(List<Uint8List> packets) async {
    if (packets.isEmpty) return 0;
    if (_state != TransportState.running &&
        _state != TransportState.survivalMode) {
      return 0;
    }

    final framed = _framer.encodeBatch(packets);
    var sentPeers = 0;
    for (final peerId in _peers.keys.toList()) {
      final ok = await _sendFramedToPeer(peerId, framed);
      if (ok) sentPeers++;
    }
    return sentPeers;
  }

  @override
  Future<bool> sendToPeer(String peerId, Uint8List packetBytes) async {
    final framed = _framer.encodeBatch(<Uint8List>[packetBytes]);
    return _sendFramedToPeer(peerId, framed);
  }

  Future<bool> _sendFramedToPeer(String peerId, Uint8List framedBytes) async {
    try {
      final ok = await _methodChannel.invokeMethod<bool>(
        'sendPacket',
        <String, dynamic>{
          'peerAddress': peerId,
          'payload': framedBytes,
        },
      );
      return ok ?? false;
    } catch (_) {
      return false;
    }
  }

  void _onNativeEvent(dynamic event) {
    if (event is! Map<dynamic, dynamic>) return;
    final eventType = event['event'] as String?;

    if (eventType == 'peersChanged') {
      final rawPeers = event['peers'] as List<dynamic>? ?? const <dynamic>[];
      final now = DateTime.now().millisecondsSinceEpoch;
      _peers.clear();
      for (final raw in rawPeers) {
        if (raw is Map<dynamic, dynamic>) {
          final address = raw['deviceAddress'] as String? ?? '';
          if (address.isEmpty) continue;
          final name = raw['deviceName'] as String? ?? 'WiFiP2P-$address';
          _peers[address] = PeerDevice(
            id: address,
            name: name,
            transport: TransportType.wifiDirect,
            supportsWifiDirect: true,
            lastSeenAtMs: now,
          );
        }
      }
      _emitPeers();
    } else if (eventType == 'packetReceived') {
      final peerAddress = event['peerAddress'] as String? ?? 'wfd-peer';
      final rawBytes = event['payload'];
      if (rawBytes is Uint8List && rawBytes.isNotEmpty) {
        _handleIncomingFramedBytes(peerAddress, rawBytes);
      }
    }
  }

  void _handleIncomingFramedBytes(String peerId, Uint8List bytes) {
    final now = DateTime.now().millisecondsSinceEpoch;
    try {
      final packets = _framer.decodeBatch(bytes);
      for (final packet in packets) {
        if (!_incomingController.isClosed) {
          _incomingController.add(
            IncomingFrame(
              peerId: peerId,
              transport: TransportType.wifiDirect,
              bytes: packet,
              receivedAtMs: now,
            ),
          );
        }
      }
    } catch (_) {
      // Fallback: treat payload as a single unframed packet if magic "CM" is present.
      if (bytes.length >= 2 && bytes[0] == 0x43 && bytes[1] == 0x4D) {
        if (!_incomingController.isClosed) {
          _incomingController.add(
            IncomingFrame(
              peerId: peerId,
              transport: TransportType.wifiDirect,
              bytes: bytes,
              receivedAtMs: now,
            ),
          );
        }
      }
    }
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
