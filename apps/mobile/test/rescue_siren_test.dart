import 'package:cnw_mobile/main.dart';
import 'package:cnw_mobile/protocol/protocol.dart';
import 'package:cnw_mobile/services/local_packet_store.dart';
import 'package:cnw_mobile/services/mesh_controller.dart';
import 'package:cnw_mobile/services/rescue_siren_service.dart';
import 'package:cnw_mobile/services/sos_alert_service.dart';
import 'package:cnw_mobile/transport/mesh_transport.dart';
import 'package:cnw_mobile/transport/mock_mesh_transport.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';

class _FakeSirenAudioBackend implements SirenAudioBackend {
  int maximizeCalls = 0;
  int stopToneCalls = 0;
  int restoreCalls = 0;
  final List<({int durationMs, int frequencyHz})> bursts =
      <({int durationMs, int frequencyHz})>[];

  @override
  Future<void> saveAndMaximizeVolume() async {
    maximizeCalls++;
  }

  @override
  Future<void> playSosBurst({
    required int durationMs,
    required int frequencyHz,
  }) async {
    bursts.add((durationMs: durationMs, frequencyHz: frequencyHz));
  }

  @override
  Future<void> stopTone() async {
    stopToneCalls++;
  }

  @override
  Future<void> restoreVolume() async {
    restoreCalls++;
  }
}

class _CapturingSosAlertService extends SosAlertService {
  final List<MeshPacket> receivedPackets = <MeshPacket>[];

  @override
  Future<void> initialize() async {}

  @override
  Future<void> showSosAlert(MeshPacket packet) async {
    receivedPackets.add(packet);
  }
}

void main() {
  group('RescueSirenService — Volume, Duty Cycle, TDMA Slots & Silence', () {
    test('maximizes STREAM_ALARM on start, plays 3200 Hz 5s burst, and restores volume on stop',
        () async {
      final audio = _FakeSirenAudioBackend();
      final siren = RescueSirenService(
        audioBackend: audio,
        initialBatteryPct: 75,
        localNodeId: 'aaaa1111',
      );
      addTearDown(siren.dispose);

      expect(siren.currentSchedule.soundDuration, const Duration(seconds: 5));
      expect(siren.currentSchedule.silenceDuration, const Duration(seconds: 15));
      expect(siren.currentSchedule.isLowBatteryMode, isFalse);

      await siren.start();
      expect(siren.isActive, isTrue);
      expect(siren.isSounding, isTrue);
      expect(audio.maximizeCalls, 1);
      expect(audio.bursts.length, 1);
      expect(audio.bursts.first.frequencyHz, 3200);
      expect(audio.bursts.first.durationMs, 5000);

      await siren.stop();
      expect(siren.isActive, isFalse);
      expect(siren.isSounding, isFalse);
      expect(audio.restoreCalls, 1);
    });

    test('switches automatically to 3s sound / 45s silence when battery < 15%',
        () async {
      final audio = _FakeSirenAudioBackend();
      final siren = RescueSirenService(
        audioBackend: audio,
        initialBatteryPct: 12,
        localNodeId: 'aaaa1111',
      );
      addTearDown(siren.dispose);

      expect(siren.isLowBatteryMode, isTrue);
      expect(siren.currentSchedule.soundDuration, const Duration(seconds: 3));
      expect(siren.currentSchedule.silenceDuration, const Duration(seconds: 45));
      expect(siren.currentSchedule.cycleDuration, const Duration(seconds: 48));

      await siren.start();
      expect(audio.bursts.first.durationMs, 3000);
      expect(audio.bursts.first.frequencyHz, 3200);

      // Rising back above 15% returns to 5s / 15s duty cycle.
      siren.updateBatteryLevel(40);
      expect(siren.isLowBatteryMode, isFalse);
      expect(siren.currentSchedule.soundDuration, const Duration(seconds: 5));
      expect(siren.currentSchedule.silenceDuration, const Duration(seconds: 15));

      await siren.stop();
    });

    test('computes non-overlapping alphabetical nodeId TDMA slots for nearby ULAK devices',
        () {
      const peers = <String>['c3333333', 'a1111111'];

      final slotA = RescueSirenService.calculateSlotSchedule(
        localNodeId: 'a1111111',
        activePeerNodeIds: const <String>['b2222222', 'c3333333'],
        batteryPct: 80,
      );
      final slotB = RescueSirenService.calculateSlotSchedule(
        localNodeId: 'b2222222',
        activePeerNodeIds: peers,
        batteryPct: 80,
      );
      final slotC = RescueSirenService.calculateSlotSchedule(
        localNodeId: 'c3333333',
        activePeerNodeIds: const <String>['a1111111', 'b2222222'],
        batteryPct: 80,
      );

      expect(slotA.slotIndex, 0);
      expect(slotB.slotIndex, 1);
      expect(slotC.slotIndex, 2);
      expect(slotA.totalSlots, 3);
      expect(slotB.totalSlots, 3);
      expect(slotC.totalSlots, 3);

      // Sequential 5s slots: [0..5s], [5..10s], [10..15s] + 15s full silence = 30s cycle.
      expect(slotA.initialDelay, const Duration(seconds: 0));
      expect(slotB.initialDelay, const Duration(seconds: 5));
      expect(slotC.initialDelay, const Duration(seconds: 10));
      expect(slotA.cycleDuration, const Duration(seconds: 30));
      expect(slotB.cycleDuration, const Duration(seconds: 30));
      expect(slotC.cycleDuration, const Duration(seconds: 30));
    });

    test('SILENCE_SIRENS control packet over BLE/Mesh pauses active siren for 30 seconds',
        () async {
      final medium = MockRadioMedium(defaultRangeMeters: 150, latencyMs: 2);
      final victimTx = MockMeshTransport(nodeId: 'victim', medium: medium);
      final rescuerTx = MockMeshTransport(nodeId: 'rescuer', medium: medium);
      medium.registerNode(victimTx, position: const MockNodePosition(0, 0));
      medium.registerNode(rescuerTx, position: const MockNodePosition(30, 0));

      final victimAudio = _FakeSirenAudioBackend();
      final victimSiren = RescueSirenService(
        audioBackend: victimAudio,
        initialBatteryPct: 60,
      );

      final victim = MeshController(
        transports: <MeshTransport>[victimTx],
        store: InMemoryLocalPacketStore(),
        rescueSirenService: victimSiren,
        enableForwardJitter: false,
      );
      final rescuer = MeshController(
        transports: <MeshTransport>[rescuerTx],
        store: InMemoryLocalPacketStore(),
        enableForwardJitter: false,
      );

      await victim.initialize(startGatewayPolling: false);
      await rescuer.initialize(startGatewayPolling: false);

      // Victim activates rescue siren -> rescuer discovers active siren peer.
      await victim.startRescueSiren();
      await Future<void>.delayed(const Duration(milliseconds: 50));
      expect(victim.isSirenActive, isTrue);
      expect(victim.isSirenSilenced, isFalse);
      expect(rescuer.activeSirenPeerIds, contains(victim.identity!.shortId));

      // Rescue team sends SILENCE_SIRENS (30s) control packet.
      final silencePkt = await rescuer.broadcastSilenceSirens(durationSec: 30);
      expect(silencePkt.type, PacketType.control);
      expect(
        (silencePkt.payload as ControlPayload).command,
        ControlPayload.cmdSilenceSirens,
      );
      await Future<void>.delayed(const Duration(milliseconds: 50));

      expect(victim.isSirenActive, isTrue);
      expect(victim.isSirenSilenced, isTrue);
      expect(victim.isSirenSounding, isFalse);
      expect(victimAudio.stopToneCalls, greaterThanOrEqualTo(1));

      await victim.stopRescueSiren();
      victim.dispose();
      rescuer.dispose();
      victimSiren.dispose();
    });
  });

  group('Test / Drill Mode (Tatbikat Modu) & HomeScreen Controls', () {
    test('isTest flag round-trips via BinaryCodec and triggers silent test alert formatting',
        () async {
      final medium = MockRadioMedium(defaultRangeMeters: 150, latencyMs: 2);
      final senderTx = MockMeshTransport(nodeId: 'drill-tx', medium: medium);
      final receiverTx = MockMeshTransport(nodeId: 'drill-rx', medium: medium);
      medium.registerNode(senderTx, position: const MockNodePosition(0, 0));
      medium.registerNode(receiverTx, position: const MockNodePosition(25, 0));

      final rxAlerts = _CapturingSosAlertService();
      final sender = MeshController(
        transports: <MeshTransport>[senderTx],
        store: InMemoryLocalPacketStore(),
        enableForwardJitter: false,
        locationFetcher: () async => const LocationFix(
          lat: 41.0082,
          lng: 28.9784,
          accuracyM: 5,
          isCachedFallback: false,
        ),
      );
      final receiver = MeshController(
        transports: <MeshTransport>[receiverTx],
        store: InMemoryLocalPacketStore(),
        sosAlertService: rxAlerts,
        enableForwardJitter: false,
      );

      await sender.initialize(startGatewayPolling: false);
      await receiver.initialize(startGatewayPolling: false);

      // Enable Test / Drill mode on sender.
      sender.setTestMode(true);
      expect(sender.isTestMode, isTrue);

      final testSos = await sender.sendSos(
        urgency: 1,
        note: 'Tatbikat denemesi',
      );
      expect((testSos.payload as SosPayload).isTest, isTrue);

      await Future<void>.delayed(const Duration(milliseconds: 60));

      expect(rxAlerts.receivedPackets.length, 1);
      final received = rxAlerts.receivedPackets.first;
      expect((received.payload as SosPayload).isTest, isTrue);

      final formatted = SosAlertService.formatSosAlert(received);
      expect(formatted.title, contains('TATBİKAT / TEST SOS'));
      expect(formatted.body, startsWith('[TEST] '));
      expect(SosAlertService.testChannelId, 'ulak_test_channel');

      sender.dispose();
      receiver.dispose();
    });

    testWidgets(
      'HomeScreen displays Rescue Siren, Silence Sirens (30s), and Test/Drill Mode controls',
      (WidgetTester tester) async {
        final medium = MockRadioMedium();
        final tx = MockMeshTransport(nodeId: 'ui-node', medium: medium);
        medium.registerNode(tx, position: const MockNodePosition(0, 0));

        final audio = _FakeSirenAudioBackend();
        final siren = RescueSirenService(audioBackend: audio);
        final controller = MeshController(
          transports: <MeshTransport>[tx],
          store: InMemoryLocalPacketStore(),
          rescueSirenService: siren,
          enableForwardJitter: false,
        );
        await controller.initialize(startGatewayPolling: false);
        addTearDown(() {
          controller.dispose();
          siren.dispose();
        });

        await tester.pumpWidget(CnwMobileApp(controller: controller));
        await tester.pumpAndSettle();

        // Verify ULAK header without static battery chip.
        expect(find.text('ULAK'), findsOneWidget);
        expect(find.text('%82'), findsNothing);

        // Verify giant centered SOS (224x224) with compact circular Rescue Siren
        // (74x74) anchored at bottom-right of the SOS hero area, and Güvendeyim
        // immediately below the hero area.
        final sosRect = tester.getRect(find.byKey(const Key('sos_hold_button')));
        final sirenBtn = find.byKey(const Key('rescue_siren_button'));
        final sirenRect = tester.getRect(sirenBtn);
        final safeRect = tester.getRect(find.byKey(const Key('safe_button')));
        final silenceBtn = find.byKey(const Key('silence_sirens_button'));
        final silenceRect = tester.getRect(silenceBtn);
        final testSwitch = find.byKey(const Key('test_mode_switch'));
        final testSwitchRect = tester.getRect(testSwitch);

        expect(sosRect.width, closeTo(224.0, 1.0));
        expect(sosRect.height, closeTo(224.0, 1.0));
        expect(sirenRect.width, closeTo(74.0, 2.0));
        expect(sirenRect.height, closeTo(74.0, 2.0));
        expect(sirenRect.right, greaterThan(sosRect.center.dx));
        expect(sirenRect.bottom, greaterThanOrEqualTo(sosRect.center.dy));
        expect(safeRect.top, greaterThan(sosRect.bottom));
        expect(silenceRect.top, greaterThan(safeRect.bottom));
        expect(testSwitchRect.top, greaterThan(silenceRect.bottom));

        // Toggle compact circular Rescue Siren ON (pulsing) and OFF.
        await tester.tap(sirenBtn);
        await tester.pump(const Duration(milliseconds: 300));
        expect(controller.isSirenActive, isTrue);
        expect(find.text('AKTİF'), findsOneWidget);
        expect(find.byKey(const Key('siren_status_pill')), findsOneWidget);

        await tester.tap(sirenBtn);
        await tester.pumpAndSettle();
        expect(controller.isSirenActive, isFalse);

        // Tap Silence Sirens (30s) button.
        await tester.ensureVisible(silenceBtn);
        await tester.tap(silenceBtn);
        await tester.pumpAndSettle();
        expect(controller.statusMessage, contains('30 sn susturma'));

        // Toggle Test / Drill mode switch ON.
        await tester.ensureVisible(testSwitch);
        await tester.tap(testSwitch);
        await tester.pumpAndSettle();
        expect(controller.isTestMode, isTrue);
        expect(find.byKey(const Key('test_mode_banner')), findsOneWidget);
      },
    );
  });
}
