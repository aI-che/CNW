import 'dart:convert';

import 'package:cnw_mobile/main.dart';
import 'package:cnw_mobile/protocol/packet.dart';
import 'package:cnw_mobile/services/local_packet_store.dart';
import 'package:cnw_mobile/services/mesh_controller.dart';
import 'package:cnw_mobile/transport/mesh_transport.dart';
import 'package:cnw_mobile/transport/mock_mesh_transport.dart';
import 'package:cnw_mobile/ui/home_screen.dart';
import 'package:cnw_mobile/ui/mesh_status_screen.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';

void main() {
  Future<MeshController> createTestController({
    int initialBatteryPct = 80,
  }) async {
    final medium = MockRadioMedium();
    final tx = MockMeshTransport(nodeId: 'ui-device', medium: medium);
    final neighbor = MockMeshTransport(nodeId: 'peer-1', medium: medium);
    medium.registerNode(tx, position: const MockNodePosition(0, 0));
    medium.registerNode(neighbor, position: const MockNodePosition(30, 0));
    await neighbor.start();

    final controller = MeshController(
      transports: <MeshTransport>[tx],
      store: InMemoryLocalPacketStore(),
      enableForwardJitter: false,
      initialBatteryPct: initialBatteryPct,
      locationFetcher: () async => const LocationFix(
        lat: 41.0082,
        lng: 28.9784,
        accuracyM: 12,
        isCachedFallback: false,
      ),
    );
    await controller.initialize(startGatewayPolling: false);
    return controller;
  }

  group('CNW Turkish Disaster UI Smoke Tests', () {
    testWidgets(
      'Renders SOS & Güvendeyim screen, rejects accidental tap, formats selected category on 2s hold',
      (WidgetTester tester) async {
        final controller = await createTestController();
        addTearDown(controller.dispose);

        await tester.pumpWidget(CnwMobileApp(controller: controller));
        await tester.pumpAndSettle();

        expect(find.text('ULAK'), findsOneWidget);
        expect(find.text('%80'), findsNothing);
        expect(find.text('ACİL YARDIM'), findsOneWidget);
        expect(find.text('GÜVENDEYİM BİLDİR'), findsOneWidget);
        expect(find.text('1 komşu'), findsOneWidget);

        // Verify all 3 Turkish SOS emergency category chips render.
        expect(find.text('ENKAZ TESPİTİ'), findsOneWidget);
        expect(find.text('TIBBİ & OKSİJEN'), findsOneWidget);
        expect(find.text('BEBEK & GIDA'), findsOneWidget);

        // Select TIBBİ & OKSİJEN category and enter a concise note.
        await tester.ensureVisible(find.byKey(const Key('sos_category_medical')));
        await tester.tap(find.byKey(const Key('sos_category_medical')));
        await tester.pumpAndSettle();
        await tester.ensureVisible(find.byKey(const Key('sos_note_field')));
        await tester.enterText(
          find.byKey(const Key('sos_note_field')),
          'Oksijen tüpü bitmek üzere',
        );
        await tester.pump();

        // Scroll back to SOS button and verify accidental quick tap (<2s) does NOT send SOS.
        await tester.ensureVisible(find.byKey(const Key('sos_hold_button')));
        await tester.pumpAndSettle();
        await tester.tap(find.byKey(const Key('sos_hold_button')));
        await tester.pump(const Duration(milliseconds: 300));
        expect(controller.lastLocalPacket, isNull);

        // Continuous 2-second hold MUST trigger SOS with formatted category note.
        final center =
            tester.getCenter(find.byKey(const Key('sos_hold_button')));
        final gesture = await tester.startGesture(center);
        await tester.pump();
        await tester.pump(const Duration(milliseconds: 2100));
        await gesture.up();
        await tester.pumpAndSettle();

        expect(controller.lastLocalPacket, isNotNull);
        expect(controller.lastLocalPacket!.packet.type, PacketType.sos);
        final sosPayload = controller.lastLocalPacket!.packet.payload as SosPayload;
        expect(sosPayload.note, startsWith('[TIBBI] '));
        expect(utf8.encode(sosPayload.note!).length, lessThanOrEqualTo(kMaxNoteBytes));
        expect(find.byKey(const Key('delivery_status_banner')), findsOneWidget);
        expect(find.text('SOS Mesh Ağına Verildi'), findsOneWidget);
      },
    );

    test('formatSosCategoryNote enforces <= 80 UTF-8 bytes with multi-byte Turkish chars',
        () {
      const longTurkishNote =
          'Şişli çıkışında üçüncü katta yaşlı ve bebekler için acil oksijen, battaniye, su ve ilaç desteği gerekiyor!';
      final formatted = formatSosCategoryNote(
        SosCategory.babyFood,
        longTurkishNote,
      );
      expect(formatted, startsWith('[BEBEK] '));
      expect(utf8.encode(formatted).length, lessThanOrEqualTo(kMaxNoteBytes));
    });

    testWidgets('Güvendeyim button sends SAFE packet and shows banner',
        (WidgetTester tester) async {
      final controller = await createTestController();
      addTearDown(controller.dispose);

      await tester.pumpWidget(CnwMobileApp(controller: controller));
      await tester.pumpAndSettle();

      await tester.ensureVisible(find.byKey(const Key('safe_button')));
      await tester.tap(find.byKey(const Key('safe_button')));
      await tester.pumpAndSettle();

      expect(controller.lastLocalPacket, isNotNull);
      expect(controller.lastLocalPacket!.packet.type, PacketType.safe);
      expect(find.text('Güvendeyim Mesh Ağına Verildi'), findsOneWidget);
    });

    testWidgets(
      'Battery < 15% activates Hayatta Kalma Modu and Mesh Durumu displays counters & 4-bar RSSI dBm indicator',
      (WidgetTester tester) async {
        final controller = await createTestController(initialBatteryPct: 40);
        addTearDown(controller.dispose);

        await tester.pumpWidget(CnwMobileApp(controller: controller));
        await tester.pumpAndSettle();

        expect(find.byKey(const Key('survival_mode_banner')), findsNothing);

        // Drop battery below 15%.
        await controller.updateBatteryLevel(12);
        await tester.pumpAndSettle();

        expect(controller.survivalMode, isTrue);
        expect(find.byKey(const Key('survival_mode_banner')), findsOneWidget);

        // Switch to Mesh Durumu tab.
        await tester.tap(find.text('Mesh Durumu'));
        await tester.pumpAndSettle();

        expect(find.byKey(const Key('nearby_radio_status_banner')), findsOneWidget);
        expect(find.byKey(const Key('mesh_neighbor_count')), findsOneWidget);
        expect(find.byKey(const Key('mesh_relayed_count')), findsOneWidget);
        expect(find.byKey(const Key('rssi_signal_bars')), findsOneWidget);
        expect(find.textContaining('dBm'), findsWidgets);
        expect(find.text('Hayatta Kalma Modu (Düşük Pil)'), findsOneWidget);
      },
    );

    testWidgets('Yakınlarım screen adds emergency contact and displays SHA-256 hash',
        (WidgetTester tester) async {
      final controller = await createTestController();
      addTearDown(controller.dispose);

      await tester.pumpWidget(CnwMobileApp(controller: controller));
      await tester.pumpAndSettle();

      await tester.tap(find.text('Yakınlarım'));
      await tester.pumpAndSettle();

      await tester.enterText(
        find.byKey(const Key('contact_name_input')),
        'Ayşe Yılmaz',
      );
      await tester.enterText(
        find.byKey(const Key('contact_phone_input')),
        '+90 532 111 22 33',
      );
      await tester.tap(find.byKey(const Key('add_contact_button')));
      await tester.pumpAndSettle();

      expect(controller.contacts.length, 1);
      expect(find.text('Ayşe Yılmaz'), findsOneWidget);
      expect(
        find.text('SHA-256: ${controller.contacts.first.contactHash}'),
        findsOneWidget,
      );
    });

    testWidgets(
      'Mesh Durumu packet cards distinguish SOS, GÜVENDEYİM, SILENCE_SIRENS, TEST badge, HH:mm:ss time, and newest-first order',
      (WidgetTester tester) async {
        final controller = await createTestController();
        addTearDown(controller.dispose);

        late MeshPacket testSos;
        late MeshPacket safePkt;
        late MeshPacket silencePkt;

        await tester.runAsync(() async {
          // 1. Oldest: SOS (isTest: true)
          testSos = await controller.sendSos(
            urgency: 1,
            note: 'Tatbikat',
            isTest: true,
          );
          await Future<void>.delayed(const Duration(milliseconds: 20));

          // 2. Middle: Güvendeyim (SAFE)
          safePkt = await controller.sendSafe(note: 'Parktayim');
          await Future<void>.delayed(const Duration(milliseconds: 20));

          // 3. Newest: SILENCE_SIRENS control packet
          silencePkt = await controller.broadcastSilenceSirens(durationSec: 30);
        });

        await tester.pumpWidget(CnwMobileApp(controller: controller));
        await tester.pumpAndSettle();

        await tester.tap(find.text('Mesh Durumu'));
        await tester.pumpAndSettle();

        // Scroll to the "Yerel Kuyruk & Taşınan Paketler" section.
        final silenceTile = find.byKey(Key('packet_tile_${silencePkt.packetId}'));
        await tester.scrollUntilVisible(silenceTile, 250);
        await tester.pumpAndSettle();

        final safeTile = find.byKey(Key('packet_tile_${safePkt.packetId}'));
        final sosTile = find.byKey(Key('packet_tile_${testSos.packetId}'));
        await tester.scrollUntilVisible(sosTile, 250);
        await tester.pumpAndSettle();

        expect(find.text('SOS • ACİL YARDIM'), findsOneWidget);
        expect(find.text('GÜVENDEYİM'), findsOneWidget);
        expect(find.text('SİREN SUSTUR (30 sn)'), findsOneWidget);
        expect(
          find.byKey(Key('packet_test_badge_${testSos.packetId}')),
          findsOneWidget,
        );
        expect(find.text('TEST'), findsOneWidget);

        // Verify HH:mm:ss local timestamp is displayed on cards.
        expect(
          find.text(formatPacketLocalTime(silencePkt.createdAt)),
          findsWidgets,
        );

        // Verify newest-first ordering: SILENCE_SIRENS (newest) above SAFE above SOS (oldest).
        final silenceTop = tester.getTopLeft(silenceTile).dy;
        final safeTop = tester.getTopLeft(safeTile).dy;
        final sosTop = tester.getTopLeft(sosTile).dy;
        expect(silenceTop, lessThan(safeTop));
        expect(safeTop, lessThan(sosTop));
      },
    );
  });
}
