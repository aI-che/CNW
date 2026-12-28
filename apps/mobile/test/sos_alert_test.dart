import 'package:cnw_mobile/protocol/protocol.dart';
import 'package:cnw_mobile/services/local_packet_store.dart';
import 'package:cnw_mobile/services/mesh_controller.dart';
import 'package:cnw_mobile/services/sos_alert_service.dart';
import 'package:cnw_mobile/transport/mesh_transport.dart';
import 'package:cnw_mobile/transport/mock_mesh_transport.dart';
import 'package:flutter_test/flutter_test.dart';

class _RecordingSosAlertService extends SosAlertService {
  int initializeCalls = 0;
  final List<MeshPacket> shownAlerts = <MeshPacket>[];

  @override
  Future<void> initialize() async {
    initializeCalls++;
  }

  @override
  Future<void> showSosAlert(MeshPacket packet) async {
    shownAlerts.add(packet);
  }
}

void main() {
  group('Offline Close-Range SOS Alarm (SosAlertService)', () {
    test('formatSosAlert includes sender ID, GPS coordinates, battery %, and note',
        () async {
      final crypto = CryptoService();
      final identity = await crypto.generateKeyPair();
      final router = MeshRouter(localShortId: identity.shortId, crypto: crypto);

      final sosPacket = await router.createSignedPacket(
        identity: identity,
        type: PacketType.sos,
        payload: const SosPayload(
          lat: 41.00825,
          lng: 28.97841,
          accuracyM: 8,
          batteryPct: 19,
          urgency: 1,
          note: '[ENKAZ] 2 kisi enkaz altinda',
        ),
      );

      final content = SosAlertService.formatSosAlert(sosPacket);
      expect(SosAlertService.channelId, 'ulak_sos_channel');
      expect(content.title, contains('ACİL SOS ALARMI'));
      expect(content.body, contains(identity.shortId.toUpperCase()));
      expect(content.body, contains('41.00825, 28.97841'));
      expect(content.body, contains('%19'));
      expect(content.body, contains('[ENKAZ] 2 kisi enkaz altinda'));
      expect(content.payload, sosPacket.packetId);
    });

    test('triggers local SOS alert offline for new external SOS, ignores duplicates, own packets, and SAFE',
        () async {
      final medium = MockRadioMedium(defaultRangeMeters: 120, latencyMs: 2);
      final senderTx = MockMeshTransport(nodeId: 'victim', medium: medium);
      final receiverTx = MockMeshTransport(
        nodeId: 'rescuer',
        medium: medium,
        hasInternet: false,
      );
      medium.registerNode(senderTx, position: const MockNodePosition(0, 0));
      medium.registerNode(receiverTx, position: const MockNodePosition(40, 0));

      final senderAlerts = _RecordingSosAlertService();
      final receiverAlerts = _RecordingSosAlertService();

      final sender = MeshController(
        transports: <MeshTransport>[senderTx],
        store: InMemoryLocalPacketStore(),
        sosAlertService: senderAlerts,
        enableForwardJitter: false,
        initialBatteryPct: 37,
        locationFetcher: () async => const LocationFix(
          lat: 40.99123,
          lng: 29.02345,
          accuracyM: 6,
          isCachedFallback: false,
        ),
      );
      final receiver = MeshController(
        transports: <MeshTransport>[receiverTx],
        store: InMemoryLocalPacketStore(),
        sosAlertService: receiverAlerts,
        enableForwardJitter: false,
      );

      await sender.initialize(startGatewayPolling: false);
      await receiver.initialize(startGatewayPolling: false);

      expect(senderAlerts.initializeCalls, 1);
      expect(receiverAlerts.initializeCalls, 1);
      expect(receiver.hasInternet, isFalse);

      // 1. Sender broadcasts an SOS packet over offline mesh.
      final sosPacket = await sender.sendSos(
        urgency: 1,
        note: 'Acil tibbi yardim',
      );
      await Future<void>.delayed(const Duration(milliseconds: 80));

      // Receiver (offline) must immediately trigger 1 local SOS alert; sender must NOT alert itself.
      expect(receiverAlerts.shownAlerts.length, 1);
      expect(receiverAlerts.shownAlerts.first.packetId, sosPacket.packetId);
      expect(senderAlerts.shownAlerts, isEmpty);

      // 2. Re-broadcasting the exact same SOS packet must NOT re-trigger alert.
      await senderTx.broadcast(BinaryCodec.encode(sosPacket));
      await Future<void>.delayed(const Duration(milliseconds: 50));
      expect(receiverAlerts.shownAlerts.length, 1);

      // 3. SAFE packet must NOT trigger an SOS alarm.
      await sender.sendSafe(note: 'Guvendeyim');
      await Future<void>.delayed(const Duration(milliseconds: 50));
      expect(receiverAlerts.shownAlerts.length, 1);

      sender.dispose();
      receiver.dispose();
    });
  });
}
