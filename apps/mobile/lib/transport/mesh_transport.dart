import 'dart:typed_data';

/// Physical or simulated transport channel type.
enum TransportType {
  ble,
  wifiDirect,
  nearby,
  udpBroadcast,
  mock,
}

/// Lifecycle state of a [MeshTransport].
enum TransportState {
  stopped,
  starting,
  running,
  survivalMode,
  error,
}

/// Discovered neighboring mesh node.
class PeerDevice {
  const PeerDevice({
    required this.id,
    required this.name,
    required this.transport,
    this.rssi = -65,
    this.supportsWifiDirect = false,
    this.hasInternet = false,
    required this.lastSeenAtMs,
  });

  final String id;
  final String name;
  final TransportType transport;
  final int rssi;
  final bool supportsWifiDirect;
  final bool hasInternet;
  final int lastSeenAtMs;

  PeerDevice copyWith({
    String? name,
    int? rssi,
    bool? supportsWifiDirect,
    bool? hasInternet,
    int? lastSeenAtMs,
  }) {
    return PeerDevice(
      id: id,
      name: name ?? this.name,
      transport: transport,
      rssi: rssi ?? this.rssi,
      supportsWifiDirect: supportsWifiDirect ?? this.supportsWifiDirect,
      hasInternet: hasInternet ?? this.hasInternet,
      lastSeenAtMs: lastSeenAtMs ?? this.lastSeenAtMs,
    );
  }
}

/// Raw binary frame received over a [MeshTransport].
class IncomingFrame {
  const IncomingFrame({
    required this.peerId,
    required this.transport,
    required this.bytes,
    required this.receivedAtMs,
  });

  final String peerId;
  final TransportType transport;
  final Uint8List bytes;
  final int receivedAtMs;
}

/// Abstract mesh radio/network transport interface.
///
/// Allows protocol routing (`MeshRouter`) to work identically across BLE,
/// Wi-Fi Direct, and in-memory mock transports for automated testing.
abstract class MeshTransport {
  TransportType get type;

  TransportState get state;

  /// Stream of complete, reassembled CNW binary packet frames.
  Stream<IncomingFrame> get incomingFrames;

  /// Stream emitting the current discovered neighbor list whenever it changes.
  Stream<List<PeerDevice>> get peersStream;

  /// Snapshot of currently reachable neighbor peers.
  List<PeerDevice> get currentPeers;

  /// Starts radio discovery and listening for incoming packets.
  Future<void> start();

  /// Stops radio operations cleanly.
  Future<void> stop();

  /// Enables or disables low-power battery survival mode (<15% battery).
  Future<void> setSurvivalMode(bool enabled);

  /// Broadcasts a raw binary CNW packet to all reachable peers on this transport.
  /// Returns the number of peers to which transmission succeeded.
  Future<int> broadcast(Uint8List packetBytes);

  /// Sends a raw binary CNW packet directly to a specific [peerId].
  Future<bool> sendToPeer(String peerId, Uint8List packetBytes);

  /// Releases streams and platform resources.
  Future<void> dispose();
}
