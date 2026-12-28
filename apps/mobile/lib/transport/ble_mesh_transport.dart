import 'dart:async';
import 'dart:typed_data';

import 'package:flutter_blue_plus/flutter_blue_plus.dart';

import '../protocol/ble_fragmenter.dart';
import 'mesh_transport.dart';

/// CNW Custom BLE GATT Service & Characteristic UUIDs.
const String kCnwBleServiceUuid = 'c4a00001-7e11-4b5a-9c83-2f9d4a6e0001';
const String kCnwBlePacketCharUuid = 'c4a00002-7e11-4b5a-9c83-2f9d4a6e0002';
const String kCnwBleBeaconCharUuid = 'c4a00003-7e11-4b5a-9c83-2f9d4a6e0003';

/// Target negotiated BLE MTU so <= 220-byte CNW packets fit in a single write.
const int kTargetBleMtu = 247;

/// BLE Mesh Transport (Layer 1 — always-on low-power discovery + GATT exchange).
///
/// Implements duty-cycle scanning, MTU negotiation (`requestMtu(247)`),
/// automatic 3-byte BLE 4.2 fragmentation via [BleFragmenter], and low-power
/// battery survival mode (<15% battery: longer sleep between scan bursts).
class BleMeshTransport implements MeshTransport {
  BleMeshTransport({
    BleFragmenter? fragmenter,
    this.normalScanDuration = const Duration(seconds: 6),
    this.normalScanInterval = const Duration(seconds: 12),
    this.survivalScanDuration = const Duration(seconds: 3),
    this.survivalScanInterval = const Duration(seconds: 35),
    this.peerExpiryDuration = const Duration(seconds: 90),
  }) : _fragmenter = fragmenter ?? BleFragmenter();

  final BleFragmenter _fragmenter;
  final Duration normalScanDuration;
  final Duration normalScanInterval;
  final Duration survivalScanDuration;
  final Duration survivalScanInterval;
  final Duration peerExpiryDuration;

  TransportState _state = TransportState.stopped;
  bool _survivalMode = false;

  final Map<String, PeerDevice> _peers = <String, PeerDevice>{};
  final Map<String, BluetoothDevice> _devices = <String, BluetoothDevice>{};
  final Map<String, int> _negotiatedChunkBytes = <String, int>{};

  final StreamController<IncomingFrame> _incomingController =
      StreamController<IncomingFrame>.broadcast();
  final StreamController<List<PeerDevice>> _peersController =
      StreamController<List<PeerDevice>>.broadcast();

  StreamSubscription<List<ScanResult>>? _scanSub;
  final List<StreamSubscription<List<int>>> _notifySubs =
      <StreamSubscription<List<int>>>[];
  Timer? _dutyCycleTimer;

  @override
  TransportType get type => TransportType.ble;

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

    _scanSub = FlutterBluePlus.scanResults.listen(_onScanResults);

    _state =
        _survivalMode ? TransportState.survivalMode : TransportState.running;

    await _runScanBurst();
    _scheduleNextScanBurst();
  }

  @override
  Future<void> stop() async {
    _dutyCycleTimer?.cancel();
    _dutyCycleTimer = null;

    try {
      await FlutterBluePlus.stopScan();
    } catch (_) {
      // Ignore platform errors if adapter is powered off.
    }

    await _scanSub?.cancel();
    _scanSub = null;

    for (final sub in _notifySubs) {
      await sub.cancel();
    }
    _notifySubs.clear();

    for (final device in _devices.values) {
      try {
        await device.disconnect();
      } catch (_) {}
    }
    _devices.clear();
    _peers.clear();
    _negotiatedChunkBytes.clear();
    _state = TransportState.stopped;
    _emitPeers();
  }

  @override
  Future<void> setSurvivalMode(bool enabled) async {
    if (_survivalMode == enabled) return;
    _survivalMode = enabled;
    if (_state == TransportState.running ||
        _state == TransportState.survivalMode) {
      _state =
          enabled ? TransportState.survivalMode : TransportState.running;
      _scheduleNextScanBurst();
    }
  }

  @override
  Future<int> broadcast(Uint8List packetBytes) async {
    if (_state != TransportState.running &&
        _state != TransportState.survivalMode) {
      return 0;
    }

    _pruneStalePeers();
    var sentCount = 0;
    for (final peerId in _peers.keys.toList()) {
      final ok = await sendToPeer(peerId, packetBytes);
      if (ok) sentCount++;
    }
    return sentCount;
  }

  @override
  Future<bool> sendToPeer(String peerId, Uint8List packetBytes) async {
    final device = _devices[peerId];
    if (device == null) return false;

    try {
      await device.connect(
        autoConnect: false,
        timeout: const Duration(seconds: 6),
      );

      final maxChunk = await _negotiateMtu(peerId, device);
      final services = await device.discoverServices();
      final packetChar = _findPacketCharacteristic(services);
      if (packetChar == null) {
        return false;
      }

      await _subscribeIfSupported(peerId, packetChar);

      final fragments = _fragmenter.fragment(
        packetBytes,
        maxChunkBytes: maxChunk,
      );

      for (final frag in fragments) {
        await packetChar.write(
          frag,
          withoutResponse: packetChar.properties.writeWithoutResponse,
        );
      }
      return true;
    } catch (_) {
      return false;
    } finally {
      try {
        await device.disconnect();
      } catch (_) {}
    }
  }

  /// Processes a raw BLE fragment received from [peerId] (via GATT notify or
  /// peripheral write callback) and emits the complete packet once reassembled.
  void handleIncomingBleFragment(String peerId, Uint8List fragmentBytes) {
    final assembled = _fragmenter.receiveFragment(peerId, fragmentBytes);
    if (assembled != null && !_incomingController.isClosed) {
      _incomingController.add(
        IncomingFrame(
          peerId: peerId,
          transport: TransportType.ble,
          bytes: assembled,
          receivedAtMs: DateTime.now().millisecondsSinceEpoch,
        ),
      );
    }
  }

  Future<int> _negotiateMtu(String peerId, BluetoothDevice device) async {
    final cached = _negotiatedChunkBytes[peerId];
    if (cached != null) return cached;

    var maxChunk = BleFragmenter.defaultBle42Payload;
    try {
      final mtu = await device.requestMtu(kTargetBleMtu);
      if (mtu >= 23) {
        maxChunk = mtu - 3;
      }
    } catch (_) {
      // Fallback to BLE 4.2 default ATT payload (20 bytes).
      maxChunk = BleFragmenter.defaultBle42Payload;
    }
    _negotiatedChunkBytes[peerId] = maxChunk;
    return maxChunk;
  }

  BluetoothCharacteristic? _findPacketCharacteristic(
    List<BluetoothService> services,
  ) {
    final targetService = Guid(kCnwBleServiceUuid);
    final targetChar = Guid(kCnwBlePacketCharUuid);

    for (final service in services) {
      if (service.uuid == targetService) {
        for (final characteristic in service.characteristics) {
          if (characteristic.uuid == targetChar) {
            return characteristic;
          }
        }
      }
    }
    return null;
  }

  Future<void> _subscribeIfSupported(
    String peerId,
    BluetoothCharacteristic characteristic,
  ) async {
    if (!characteristic.properties.notify &&
        !characteristic.properties.indicate) {
      return;
    }
    try {
      await characteristic.setNotifyValue(true);
      _notifySubs.add(
        characteristic.onValueReceived.listen((List<int> data) {
          if (data.isNotEmpty) {
            handleIncomingBleFragment(peerId, Uint8List.fromList(data));
          }
        }),
      );
    } catch (_) {}
  }

  Future<void> _runScanBurst() async {
    if (_state != TransportState.running &&
        _state != TransportState.survivalMode) {
      return;
    }

    final duration =
        _survivalMode ? survivalScanDuration : normalScanDuration;
    try {
      await FlutterBluePlus.startScan(
        withServices: <Guid>[Guid(kCnwBleServiceUuid)],
        timeout: duration,
      );
    } catch (_) {
      // BLE may be temporarily unavailable; duty-cycle will retry.
    }
    _pruneStalePeers();
  }

  void _scheduleNextScanBurst() {
    _dutyCycleTimer?.cancel();
    final interval =
        _survivalMode ? survivalScanInterval : normalScanInterval;
    _dutyCycleTimer = Timer.periodic(interval, (_) {
      unawaited(_runScanBurst());
    });
  }

  void _onScanResults(List<ScanResult> results) {
    final now = DateTime.now().millisecondsSinceEpoch;
    var changed = false;

    for (final result in results) {
      final peerId = result.device.remoteId.str;
      _devices[peerId] = result.device;

      // Advertisement service data byte 0 bitmask: bit 0 = Wi-Fi Direct, bit 1 = Internet.
      final serviceData = result.advertisementData.serviceData;
      var supportsWfd = false;
      var hasInternet = false;
      for (final bytes in serviceData.values) {
        if (bytes.isNotEmpty) {
          supportsWfd = (bytes[0] & 0x01) != 0;
          hasInternet = (bytes[0] & 0x02) != 0;
        }
      }

      final displayName = result.advertisementData.advName.isNotEmpty
          ? result.advertisementData.advName
          : 'CNW-${peerId.substring(0, peerId.length > 6 ? 6 : peerId.length)}';

      _peers[peerId] = PeerDevice(
        id: peerId,
        name: displayName,
        transport: TransportType.ble,
        rssi: result.rssi,
        supportsWifiDirect: supportsWfd,
        hasInternet: hasInternet,
        lastSeenAtMs: now,
      );
      changed = true;
    }

    if (changed) {
      _emitPeers();
    }
  }

  void _pruneStalePeers() {
    final cutoff = DateTime.now().millisecondsSinceEpoch -
        peerExpiryDuration.inMilliseconds;
    final staleIds = _peers.entries
        .where((MapEntry<String, PeerDevice> e) => e.value.lastSeenAtMs < cutoff)
        .map((MapEntry<String, PeerDevice> e) => e.key)
        .toList();

    if (staleIds.isEmpty) return;
    for (final id in staleIds) {
      _peers.remove(id);
      _devices.remove(id);
      _negotiatedChunkBytes.remove(id);
    }
    _emitPeers();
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
