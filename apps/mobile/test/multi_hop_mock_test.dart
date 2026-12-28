import 'dart:convert';
import 'dart:typed_data';

import 'package:cnw_mobile/protocol/protocol.dart';
import 'package:cnw_mobile/services/gateway_sync_service.dart';
import 'package:cnw_mobile/services/local_packet_store.dart';
import 'package:cnw_mobile/services/mesh_controller.dart';
import 'package:cnw_mobile/transport/mesh_transport.dart';
import 'package:cnw_mobile/transport/mock_mesh_transport.dart';
import 'package:cnw_mobile/transport/wifi_direct_transport.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';

void main() {
  group('Multi-Hop Mock Mesh & Store-Carry-Forward', () {
    test('SOS propagates across 5-node linear chain (4 hops) to Gateway with valid signature',
        () async {
      final medium = MockRadioMedium(defaultRangeMeters: 120, latencyMs: 2);
      final nodes = <MeshController>[];
      final stores = <InMemoryLocalPacketStore>[];

      for (var i = 0; i < 5; i++) {
        final transport = MockMeshTransport(
          nodeId: 'node-$i',
          medium: medium,
          hasInternet: i == 4,
        );
        medium.registerNode(
          transport,
          position: MockNodePosition(i * 100.0, 0), // 100m apart, 120m range
        );
        final store = InMemoryLocalPacketStore();
        stores.add(store);

        final ctrl = MeshController(
          transports: <MeshTransport>[transport],
          store: store,
          enableForwardJitter: false,
          locationFetcher: () async => const LocationFix(
            lat: 41.0082,
            lng: 28.9784,
            accuracyM: 10,
            isCachedFallback: false,
          ),
        );
        await ctrl.initialize(startGatewayPolling: false);
        nodes.add(ctrl);
      }

      // Node 0 emits SOS under rubble.
      final sos = await nodes.first.sendSos(
        urgency: 1,
        peopleCount: 2,
        note: 'Enkaz alti yardim',
      );

      // Allow 4 hops to traverse the in-memory medium.
      await Future<void>.delayed(const Duration(milliseconds: 120));

      final gatewayRecord = await stores.last.getPacketById(sos.packetId);
      expect(gatewayRecord, isNotNull);
      expect(gatewayRecord!.packet.type, PacketType.sos);
      // 3 intermediate relay hops (Node 1 -> Node 2 -> Node 3) into Gateway (Node 4).
      expect(gatewayRecord.packet.hopCount, 3);
      expect(gatewayRecord.packet.ttl, 12);
      expect(gatewayRecord.packet.trace.length, greaterThanOrEqualTo(4));
      expect(
        await CryptoService().verifyPacket(gatewayRecord.packet),
        isTrue,
      );

      for (final ctrl in nodes) {
        ctrl.dispose();
      }
    });

    test('Ring topology prevents broadcast loops via deduplication', () async {
      final medium = MockRadioMedium(defaultRangeMeters: 150, latencyMs: 2);
      final coords = <MockNodePosition>[
        const MockNodePosition(0, 0),
        const MockNodePosition(100, 0),
        const MockNodePosition(100, 100),
        const MockNodePosition(0, 100),
      ];
      final nodes = <MeshController>[];
      final stores = <InMemoryLocalPacketStore>[];

      for (var i = 0; i < 4; i++) {
        final transport = MockMeshTransport(nodeId: 'ring-$i', medium: medium);
        medium.registerNode(transport, position: coords[i]);
        final store = InMemoryLocalPacketStore();
        stores.add(store);

        final ctrl = MeshController(
          transports: <MeshTransport>[transport],
          store: store,
          enableForwardJitter: false,
          locationFetcher: () async => const LocationFix(
            lat: 41.01,
            lng: 28.98,
            accuracyM: 15,
            isCachedFallback: false,
          ),
        );
        await ctrl.initialize(startGatewayPolling: false);
        nodes.add(ctrl);
      }

      final safe = await nodes.first.sendSafe(note: 'Guvendeyim');
      await Future<void>.delayed(const Duration(milliseconds: 100));

      // All 4 nodes must have the packet, and each relay node forwards at most once.
      for (var i = 0; i < 4; i++) {
        final rec = await stores[i].getPacketById(safe.packetId);
        expect(rec, isNotNull);
        if (i > 0) {
          expect(nodes[i].relayedPacketCount, 1);
        }
      }
      // Transmissions remain bounded (no infinite storm).
      expect(medium.totalTransmissions, lessThan(20));

      for (final ctrl in nodes) {
        ctrl.dispose();
      }
    });

    test('Store-Carry-Forward (DTN): moving courier carries SOS from isolated victim to Gateway and returns ACK',
        () async {
      final medium = MockRadioMedium(defaultRangeMeters: 100, latencyMs: 2);

      final victimTx = MockMeshTransport(nodeId: 'victim', medium: medium);
      final courierTx = MockMeshTransport(nodeId: 'courier', medium: medium);
      final gwTx = MockMeshTransport(
        nodeId: 'gateway',
        medium: medium,
        hasInternet: true,
      );

      // Initially victim (0,0), courier (500,0), gateway (1000,0) are all isolated.
      medium.registerNode(victimTx, position: const MockNodePosition(0, 0));
      medium.registerNode(courierTx, position: const MockNodePosition(500, 0));
      medium.registerNode(gwTx, position: const MockNodePosition(1000, 0));

      final victimStore = InMemoryLocalPacketStore();
      final courierStore = InMemoryLocalPacketStore();
      final gwStore = InMemoryLocalPacketStore();

      final uploadedPacketIds = <String>[];
      final mockHttp = MockClient((http.Request request) async {
        if (request.url.path == '/api/v1/health') {
          return http.Response('{"status":"ok"}', 200);
        }
        if (request.url.path == '/api/v1/gateway/packets') {
          final body = jsonDecode(request.body) as Map<String, dynamic>;
          final packets = body['packets'] as List<dynamic>;
          final accepted = <String>[];
          for (final p in packets) {
            final id = (p as Map<String, dynamic>)['packetId'] as String;
            uploadedPacketIds.add(id);
            accepted.add(id);
          }
          return http.Response(
            jsonEncode(<String, dynamic>{
              'accepted': accepted,
              'duplicates': <String>[],
              'rejected': <String>[],
            }),
            200,
          );
        }
        return http.Response('Not Found', 404);
      });

      final victim = MeshController(
        transports: <MeshTransport>[victimTx],
        store: victimStore,
        enableForwardJitter: false,
        locationFetcher: () async => const LocationFix(
          lat: 41.005,
          lng: 28.975,
          accuracyM: 8,
          isCachedFallback: false,
        ),
      );
      final courier = MeshController(
        transports: <MeshTransport>[courierTx],
        store: courierStore,
        enableForwardJitter: false,
      );

      late final MeshController gateway;
      final gwSync = GatewaySyncService(
        store: gwStore,
        gatewayId: 'gw-dtn-01',
        httpClient: mockHttp,
        connectivityProbe: () async => true,
        onAckReceived: (AckPayload ack) async {
          // Gateway injects signed ACK back into mesh.
          final ackPkt = await gateway.router!.createSignedPacket(
            identity: gateway.identity!,
            type: PacketType.ack,
            payload: ack,
          );
          await gwStore.savePacket(ackPkt, isLocalOrigin: true);
          await gwTx.broadcast(BinaryCodec.encode(ackPkt));
        },
      );

      gateway = MeshController(
        transports: <MeshTransport>[gwTx],
        store: gwStore,
        gatewaySync: gwSync,
        enableForwardJitter: false,
      );

      await victim.initialize(startGatewayPolling: false);
      await courier.initialize(startGatewayPolling: false);
      await gateway.initialize(startGatewayPolling: false);

      // 1. Victim broadcasts SOS with 0 neighbors (queued locally).
      final sos = await victim.sendSos(urgency: 1, note: 'Izole bolge');
      expect(victim.neighborCount, 0);
      expect(await courierStore.getPacketById(sos.packetId), isNull);

      // 2. Courier walks into victim's range -> Store-Carry-Forward flushes SOS.
      medium.moveNode('courier', const MockNodePosition(50, 0));
      await Future<void>.delayed(const Duration(milliseconds: 50));
      expect(await courierStore.getPacketById(sos.packetId), isNotNull);

      // 3. Courier moves out of victim's range and into Gateway's range.
      medium.moveNode('courier', const MockNodePosition(950, 0));
      await Future<void>.delayed(const Duration(milliseconds: 50));
      expect(await gwStore.getPacketById(sos.packetId), isNotNull);

      // 4. Gateway uploads batch to backend -> emits ACK to courier.
      final syncResult = await gateway.triggerGatewaySync();
      expect(syncResult, isNotNull);
      expect(syncResult!.acceptedIds, contains(sos.packetId));
      expect(uploadedPacketIds, contains(sos.packetId));
      await Future<void>.delayed(const Duration(milliseconds: 50));

      // 5. Courier returns near victim -> delivers ACK back to victim.
      medium.moveNode('courier', const MockNodePosition(40, 0));
      await Future<void>.delayed(const Duration(milliseconds: 80));

      final victimRec = await victimStore.getPacketById(sos.packetId);
      expect(victimRec, isNotNull);
      expect(victimRec!.isAcknowledged, isTrue);
      expect(victimRec.ackGatewayId, 'gw-dtn-01');

      victim.dispose();
      courier.dispose();
      gateway.dispose();
    });

    test('WifiDirectBatchFramer encodes and decodes multiple packets cleanly',
        () {
      const framer = WifiDirectBatchFramer();
      final p1 = Uint8List.fromList(<int>[0x43, 0x4D, 1, 2, 3]);
      final p2 = Uint8List.fromList(<int>[0x43, 0x4D, 4, 5, 6, 7, 8]);

      final encoded = framer.encodeBatch(<Uint8List>[p1, p2]);
      expect(encoded.length, (4 + p1.length) + (4 + p2.length));

      final decoded = framer.decodeBatch(encoded);
      expect(decoded.length, 2);
      expect(decoded[0], equals(p1));
      expect(decoded[1], equals(p2));
    });
  });
}
