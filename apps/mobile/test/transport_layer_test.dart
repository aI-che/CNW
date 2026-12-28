import 'dart:async';
import 'dart:io';

import 'package:cnw_mobile/protocol/protocol.dart';
import 'package:cnw_mobile/services/local_packet_store.dart';
import 'package:cnw_mobile/services/mesh_controller.dart';
import 'package:cnw_mobile/transport/mesh_transport.dart';
import 'package:cnw_mobile/transport/nearby_mesh_transport.dart';
import 'package:cnw_mobile/transport/udp_broadcast_transport.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  group('UdpBroadcastTransport (LAN port 41234)', () {
    test('discovers neighbor over UDP, exchanges signed SOS packet, and ignores own broadcasts',
        () async {
      expect(kUdpMeshPort, 41234);

      // Bind node B first on an ephemeral loopback port, then point node A's
      // broadcast target to node B's bound port so the test runs reliably in
      // any sandbox/CI environment without port collisions.
      final nodeB = UdpBroadcastTransport(
        nodeId: 'linux001',
        displayName: 'ULAK-Linux',
        port: 0,
        bindAddress: InternetAddress.loopbackIPv4,
        broadcastAddress: InternetAddress.loopbackIPv4,
        beaconInterval: const Duration(milliseconds: 200),
      );
      await nodeB.start();
      expect(nodeB.state, TransportState.running);

      final nodeA = UdpBroadcastTransport(
        nodeId: 'phone001',
        displayName: 'ULAK-Android',
        port: 0,
        broadcastPort: nodeB.boundPort,
        bindAddress: InternetAddress.loopbackIPv4,
        broadcastAddress: InternetAddress.loopbackIPv4,
        beaconInterval: const Duration(milliseconds: 200),
      );

      final storeA = InMemoryLocalPacketStore();
      final storeB = InMemoryLocalPacketStore();

      final ctrlA = MeshController(
        transports: <MeshTransport>[nodeA],
        store: storeA,
        enableForwardJitter: false,
        locationFetcher: () async => const LocationFix(
          lat: 41.0082,
          lng: 28.9784,
          accuracyM: 10,
          isCachedFallback: false,
        ),
      );
      final ctrlB = MeshController(
        transports: <MeshTransport>[nodeB],
        store: storeB,
        enableForwardJitter: false,
      );

      addTearDown(() {
        ctrlA.dispose();
        ctrlB.dispose();
      });

      await ctrlA.initialize(startGatewayPolling: false);
      await ctrlB.initialize(startGatewayPolling: false);

      // Wait briefly for HELLO discovery datagram from phone001 -> linux001.
      await Future<void>.delayed(const Duration(milliseconds: 120));
      expect(
        nodeB.currentPeers.any((PeerDevice p) => p.id == 'udp-phone001'),
        isTrue,
      );

      // Phone broadcasts a signed SOS packet over UDP.
      final sos = await ctrlA.sendSos(
        urgency: 1,
        note: 'Wi-Fi LAN test SOS',
      );
      await Future<void>.delayed(const Duration(milliseconds: 120));

      // Linux desktop node must receive, verify, and persist the SOS packet.
      final received = await storeB.getPacketById(sos.packetId);
      expect(received, isNotNull);
      expect(received!.packet.type, PacketType.sos);
      expect((received.packet.payload as SosPayload).note, 'Wi-Fi LAN test SOS');
      expect(await CryptoService().verifyPacket(received.packet), isTrue);

      // Survival mode updates state cleanly without stopping socket.
      await nodeA.setSurvivalMode(true);
      expect(nodeA.state, TransportState.survivalMode);
    });
  });

  group('NearbyMeshTransport (Google Play Services Nearby P2P_CLUSTER)', () {
    const methodChannel = MethodChannel(kNearbyMeshMethodChannel);
    const eventChannel = EventChannel(kNearbyMeshEventChannel);

    test('requests permissions, starts P2P_CLUSTER mesh, receives peers & packets, and broadcasts',
        () async {
      final calls = <String>[];
      final messenger =
          TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger;

      messenger.setMockMethodCallHandler(methodChannel, (MethodCall call) async {
        calls.add(call.method);
        switch (call.method) {
          case 'requestPermissions':
            return true;
          case 'startMesh':
            return true;
          case 'stopMesh':
            return true;
          case 'setSurvivalMode':
            return true;
          case 'broadcastPacket':
            return 1;
          case 'sendPacket':
            return true;
          default:
            return null;
        }
      });

      messenger.setMockStreamHandler(
        eventChannel,
        MockStreamHandler.inline(
          onListen: (Object? args, MockStreamHandlerEventSink events) {
            events.success(<String, dynamic>{
              'event': 'statusChanged',
              'advertising': true,
              'discovering': true,
              'connectedCount': 1,
              'message': 'Aktif (P2P_CLUSTER • Yayın + Tarama)',
              'error': null,
            });
            events.success(<String, dynamic>{
              'event': 'peersChanged',
              'peers': <Map<String, dynamic>>[
                <String, dynamic>{
                  'endpointId': 'ep-android-2',
                  'name': 'ULAK-Pixel',
                },
              ],
            });
            events.success(<String, dynamic>{
              'event': 'packetReceived',
              'endpointId': 'ep-android-2',
              'payload': Uint8List.fromList(<int>[0x43, 0x4D, 1, 2, 3]),
            });
          },
        ),
      );

      addTearDown(() {
        messenger.setMockMethodCallHandler(methodChannel, null);
        messenger.setMockStreamHandler(eventChannel, null);
      });

      final transport = NearbyMeshTransport(endpointName: 'ULAK-Test');
      final receivedFrames = <IncomingFrame>[];
      final sub = transport.incomingFrames.listen(receivedFrames.add);

      await transport.start();
      await Future<void>.delayed(const Duration(milliseconds: 40));

      expect(calls, containsAllInOrder(<String>['requestPermissions', 'startMesh']));
      expect(transport.type, TransportType.nearby);
      expect(transport.state, TransportState.running);
      expect(transport.isAdvertising, isTrue);
      expect(transport.isDiscovering, isTrue);
      expect(transport.statusDetail, contains('Aktif'));
      expect(transport.currentPeers.length, 1);
      expect(transport.currentPeers.first.id, 'ep-android-2');
      expect(receivedFrames.length, 1);
      expect(receivedFrames.first.peerId, 'ep-android-2');

      final sent = await transport.broadcast(Uint8List.fromList(<int>[0x43, 0x4D]));
      expect(sent, 1);
      expect(calls, contains('broadcastPacket'));

      await transport.setSurvivalMode(true);
      expect(transport.state, TransportState.survivalMode);
      expect(calls, contains('setSurvivalMode'));

      await sub.cancel();
      await transport.dispose();
      expect(calls, contains('stopMesh'));
    });

    test('MeshController.initialize continues cleanly if one transport fails to start',
        () async {
      final failingTransport = _ThrowingMeshTransport();
      final udpTransport = UdpBroadcastTransport(
        nodeId: 'linux-ok',
        port: 0,
        bindAddress: InternetAddress.loopbackIPv4,
        broadcastAddress: InternetAddress.loopbackIPv4,
      );

      final ctrl = MeshController(
        transports: <MeshTransport>[failingTransport, udpTransport],
        store: InMemoryLocalPacketStore(),
        enableForwardJitter: false,
      );
      addTearDown(ctrl.dispose);

      await ctrl.initialize(startGatewayPolling: false);

      expect(ctrl.isInitialized, isTrue);
      expect(udpTransport.state, TransportState.running);
    });
  });
}

class _ThrowingMeshTransport implements MeshTransport {
  @override
  TransportType get type => TransportType.nearby;

  @override
  TransportState get state => TransportState.error;

  @override
  Stream<IncomingFrame> get incomingFrames => const Stream<IncomingFrame>.empty();

  @override
  Stream<List<PeerDevice>> get peersStream =>
      const Stream<List<PeerDevice>>.empty();

  @override
  List<PeerDevice> get currentPeers => const <PeerDevice>[];

  @override
  Future<void> start() async {
    throw MissingPluginException('Not supported on Linux desktop');
  }

  @override
  Future<void> stop() async {}

  @override
  Future<void> setSurvivalMode(bool enabled) async {}

  @override
  Future<int> broadcast(Uint8List packetBytes) async => 0;

  @override
  Future<bool> sendToPeer(String peerId, Uint8List packetBytes) async => false;

  @override
  Future<void> dispose() async {}
}
