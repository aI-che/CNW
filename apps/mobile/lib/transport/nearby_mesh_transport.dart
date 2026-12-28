import 'dart:async';
import 'dart:typed_data';

import 'package:flutter/services.dart';

import 'mesh_transport.dart';

/// Platform channel identifiers shared with Android `MeshTransportPlugin.kt`.
const String kNearbyMeshMethodChannel = 'com.cnw.mesh/nearby_mesh';
const String kNearbyMeshEventChannel = 'com.cnw.mesh/nearby_mesh_events';

/// Offline Android mesh transport backed by Google Nearby Connections
/// (`ConnectionsClient`, `Strategy.P2P_CLUSTER`) via `MeshTransportPlugin.kt`.
///
/// Requests Android 12+ runtime permissions (`BLUETOOTH_SCAN`,
/// `BLUETOOTH_ADVERTISE`, `BLUETOOTH_CONNECT`, `NEARBY_WIFI_DEVICES`,
/// `ACCESS_FINE_LOCATION`) on startup and exchanges raw CNW binary packets
/// with nearby Android ULAK devices without internet access.
class NearbyMeshTransport implements MeshTransport {
  NearbyMeshTransport({
    MethodChannel? methodChannel,
    EventChannel? eventChannel,
    this.endpointName = 'ULAK-Node',
  })  : _methodChannel =
            methodChannel ?? const MethodChannel(kNearbyMeshMethodChannel),
        _eventChannel =
            eventChannel ?? const EventChannel(kNearbyMeshEventChannel);

  final MethodChannel _methodChannel;
  final EventChannel _eventChannel;
  final String endpointName;

  TransportState _state = TransportState.stopped;
  bool _survivalMode = false;
  bool _isAdvertising = false;
  bool _isDiscovering = false;
  String _statusDetail = 'Beklemede';
  String? _lastError;

  final Map<String, PeerDevice> _peers = <String, PeerDevice>{};
  final StreamController<IncomingFrame> _incomingController =
      StreamController<IncomingFrame>.broadcast();
  final StreamController<List<PeerDevice>> _peersController =
      StreamController<List<PeerDevice>>.broadcast();
  final StreamController<String> _statusController =
      StreamController<String>.broadcast();

  StreamSubscription<dynamic>? _eventSub;

  @override
  TransportType get type => TransportType.nearby;

  @override
  TransportState get state => _state;

  bool get isAdvertising => _isAdvertising;
  bool get isDiscovering => _isDiscovering;
  String get statusDetail => _statusDetail;
  String? get lastError => _lastError;
  Stream<String> get statusStream => _statusController.stream;

  @override
  Stream<IncomingFrame> get incomingFrames => _incomingController.stream;

  @override
  Stream<List<PeerDevice>> get peersStream => _peersController.stream;

  @override
  List<PeerDevice> get currentPeers =>
      List<PeerDevice>.unmodifiable(_peers.values);

  /// Requests Android 12+ Nearby / BLE / Wi-Fi / Location runtime permissions.
  Future<bool> requestPermissions() async {
    try {
      final granted = await _methodChannel
          .invokeMethod<bool>('requestPermissions')
          .timeout(const Duration(seconds: 3));
      return granted ?? false;
    } on MissingPluginException {
      return false;
    } on PlatformException {
      return false;
    } on TimeoutException {
      return false;
    }
  }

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
      final granted = await requestPermissions();
      if (!granted) {
        _state = TransportState.stopped;
        _lastError = 'Nearby/BLE izinleri verilmedi';
        _updateStatus('İzin Gerekli (Bluetooth & Yakın Cihazlar)');
        return;
      }

      await _methodChannel
          .invokeMethod<bool>(
            'startMesh',
            <String, dynamic>{'endpointName': endpointName},
          )
          .timeout(const Duration(seconds: 3));
      _state =
          _survivalMode ? TransportState.survivalMode : TransportState.running;
      _lastError = null;
      _updateStatus('Aktif (P2P_CLUSTER)');
    } on PlatformException catch (err) {
      _state = TransportState.error;
      _lastError = err.message ?? err.code;
      _updateStatus('Hata: ${_lastError!}');
    } on MissingPluginException {
      // Gracefully inactive on non-Android platforms (e.g. Linux desktop / tests).
      _state = TransportState.stopped;
      _updateStatus('Bu platformda devre dışı');
    } on TimeoutException {
      _state = TransportState.stopped;
      _lastError = 'Başlatma zaman aşımı';
      _updateStatus('Zaman aşımı — tekrar deneyin');
    }
  }

  @override
  Future<void> stop() async {
    await _eventSub?.cancel();
    _eventSub = null;
    try {
      await _methodChannel.invokeMethod<bool>('stopMesh');
    } catch (_) {}
    _peers.clear();
    _state = TransportState.stopped;
    _emitPeers();
  }

  @override
  Future<void> setSurvivalMode(bool enabled) async {
    _survivalMode = enabled;
    if (_state != TransportState.running &&
        _state != TransportState.survivalMode) {
      return;
    }
    try {
      await _methodChannel.invokeMethod<bool>(
        'setSurvivalMode',
        <String, dynamic>{'enabled': enabled},
      );
      _state = enabled ? TransportState.survivalMode : TransportState.running;
    } catch (_) {}
  }

  @override
  Future<int> broadcast(Uint8List packetBytes) async {
    if (_state != TransportState.running &&
        _state != TransportState.survivalMode) {
      return 0;
    }
    if (_peers.isEmpty) return 0;
    try {
      final count = await _methodChannel.invokeMethod<int>(
        'broadcastPacket',
        <String, dynamic>{'payload': packetBytes},
      );
      return count ?? 0;
    } catch (_) {
      return 0;
    }
  }

  @override
  Future<bool> sendToPeer(String peerId, Uint8List packetBytes) async {
    if (_state != TransportState.running &&
        _state != TransportState.survivalMode) {
      return false;
    }
    try {
      final ok = await _methodChannel.invokeMethod<bool>(
        'sendPacket',
        <String, dynamic>{
          'endpointId': peerId,
          'payload': packetBytes,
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
          final endpointId = raw['endpointId'] as String? ?? '';
          if (endpointId.isEmpty) continue;
          final name = raw['name'] as String? ?? 'ULAK-$endpointId';
          _peers[endpointId] = PeerDevice(
            id: endpointId,
            name: name,
            transport: TransportType.nearby,
            rssi: -55,
            supportsWifiDirect: true,
            lastSeenAtMs: now,
          );
        }
      }
      _emitPeers();
    } else if (eventType == 'packetReceived') {
      final endpointId = event['endpointId'] as String? ?? 'nearby-peer';
      final rawBytes = event['payload'];
      if (rawBytes is Uint8List && rawBytes.isNotEmpty) {
        if (!_incomingController.isClosed) {
          _incomingController.add(
            IncomingFrame(
              peerId: endpointId,
              transport: TransportType.nearby,
              bytes: rawBytes,
              receivedAtMs: DateTime.now().millisecondsSinceEpoch,
            ),
          );
        }
      }
    } else if (eventType == 'statusChanged') {
      _isAdvertising = event['advertising'] as bool? ?? _isAdvertising;
      _isDiscovering = event['discovering'] as bool? ?? _isDiscovering;
      _lastError = event['error'] as String?;
      final msg = event['message'] as String?;
      if (msg != null && msg.isNotEmpty) {
        _updateStatus(msg);
      }
    }
  }

  void _updateStatus(String detail) {
    _statusDetail = detail;
    if (!_statusController.isClosed) {
      _statusController.add(detail);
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
    await _statusController.close();
  }
}
