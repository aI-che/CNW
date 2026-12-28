import 'dart:convert';
import 'dart:io';
import 'dart:typed_data';

import 'package:cnw_mobile/protocol/protocol.dart';
import 'package:flutter_test/flutter_test.dart';

void main() {
  group('BinaryCodec & Wire Compatibility', () {
    late CryptoService crypto;
    late CnwKeyPair alice;

    setUp(() async {
      crypto = CryptoService();
      final seed = Uint8List.fromList(List<int>.generate(32, (int i) => i + 1));
      alice = await crypto.keyPairFromSeed(seed);
    });

    test('SOS packet encodes/decodes round-trip within <= 220 bytes', () async {
      final contactHash = await crypto.hashContact('+90 532 111 22 33');
      final unsigned = MeshPacket(
        packetId: '01950f30-1a2b-7c3d-8e4f-5a6b7c8d9e0f',
        type: PacketType.sos,
        priority: 0,
        ttl: 15,
        hopCount: 0,
        createdAt: 1735689600000,
        senderPubKey: alice.publicKeyHex,
        payload: SosPayload(
          lat: 41.0082123,
          lng: 28.9784567,
          accuracyM: 12,
          batteryPct: 24,
          urgency: 1,
          peopleCount: 3,
          note: 'Enkaz alti 2. kat',
          contactHashes: <String>[contactHash],
        ),
        signature: '0' * 128,
      );

      final signed = await crypto.signPacket(unsigned, alice.keyPair);
      final wire = BinaryCodec.encode(signed);

      expect(wire.length, lessThanOrEqualTo(kMaxPacketBytes));
      expect(wire[0], 0x43); // 'C'
      expect(wire[1], 0x4D); // 'M'
      expect(wire[2], 1); // version
      expect(wire[3], 0x01); // SOS
      expect(wire[4], 0); // priority P0
      expect(wire[5], 15); // ttl
      expect(wire[6], 0); // hopCount

      final decoded = BinaryCodec.decode(wire);
      expect(decoded.packetId, signed.packetId);
      expect(decoded.type, PacketType.sos);
      expect(decoded.priority, 0);
      expect(decoded.ttl, 15);
      expect(decoded.hopCount, 0);
      expect(decoded.createdAt, 1735689600000);
      expect(decoded.senderPubKey, alice.publicKeyHex);
      expect(decoded.signature, signed.signature);
      expect(decoded.trace, isEmpty);

      final payload = decoded.payload as SosPayload;
      expect(payload.lat, closeTo(41.0082123, 1e-7));
      expect(payload.lng, closeTo(28.9784567, 1e-7));
      expect(payload.accuracyM, 12);
      expect(payload.batteryPct, 24);
      expect(payload.urgency, 1);
      expect(payload.peopleCount, 3);
      expect(payload.note, 'Enkaz alti 2. kat');
      expect(payload.contactHashes, <String>[contactHash]);
      expect(await crypto.verifyPacket(decoded), isTrue);
    });

    test('SAFE, ACK, and BEACON payloads round-trip cleanly with optional trace',
        () async {
      final hash1 = await crypto.hashContact('+905331234567');
      final hash2 = await crypto.hashContact('aile@example.com');

      final safeSigned = await crypto.signPacket(
        MeshPacket(
          packetId: '01950f30-1a2b-7c3d-8e4f-5a6b7c8d9e10',
          type: PacketType.safe,
          priority: 1,
          ttl: 12,
          hopCount: 3,
          createdAt: 1735689610000,
          senderPubKey: alice.publicKeyHex,
          payload: SafePayload(
            lat: 40.9876543,
            lng: 29.0234567,
            accuracyM: 20,
            batteryPct: 76,
            note: 'Parktayim guvendeyim',
            contactHashes: <String>[hash1, hash2],
          ),
          signature: '0' * 128,
          trace: <String>['a1b2c3d4', '11223344'],
        ),
        alice.keyPair,
      );

      final safeWire = BinaryCodec.encode(safeSigned);
      expect(safeWire.length, lessThanOrEqualTo(kMaxPacketBytes));
      final safeDecoded = BinaryCodec.decode(safeWire);
      expect(safeDecoded.trace, <String>['a1b2c3d4', '11223344']);
      expect((safeDecoded.payload as SafePayload).contactHashes,
          <String>[hash1, hash2]);
      expect(await crypto.verifyPacket(safeDecoded), isTrue);

      final ackSigned = await crypto.signPacket(
        MeshPacket(
          packetId: '01950f30-1a2b-7c3d-8e4f-5a6b7c8d9e11',
          type: PacketType.ack,
          priority: 2,
          ttl: 15,
          hopCount: 0,
          createdAt: 1735689620000,
          senderPubKey: alice.publicKeyHex,
          payload: const AckPayload(
            ackPacketId: '01950f30-1a2b-7c3d-8e4f-5a6b7c8d9e0f',
            gatewayId: 'gw-ist-01',
            receivedAt: 1735689619500,
          ),
          signature: '0' * 128,
        ),
        alice.keyPair,
      );

      final ackDecoded = BinaryCodec.decode(BinaryCodec.encode(ackSigned));
      final ackPayload = ackDecoded.payload as AckPayload;
      expect(ackPayload.ackPacketId, '01950f30-1a2b-7c3d-8e4f-5a6b7c8d9e0f');
      expect(ackPayload.gatewayId, 'gw-ist-01');
      expect(ackPayload.receivedAt, 1735689619500);
      expect(await crypto.verifyPacket(ackDecoded), isTrue);

      final beaconSigned = await crypto.signPacket(
        MeshPacket(
          packetId: '01950f30-1a2b-7c3d-8e4f-5a6b7c8d9e12',
          type: PacketType.beacon,
          priority: 3,
          ttl: 1,
          hopCount: 0,
          createdAt: 1735689630000,
          senderPubKey: alice.publicKeyHex,
          payload: const BeaconPayload(
            batteryPct: 60,
            supportsBle: true,
            supportsWifiDirect: true,
            hasInternet: true,
            summaryHash: '0123456789abcdef',
            lat: 41.01,
            lng: 28.97,
          ),
          signature: '0' * 128,
        ),
        alice.keyPair,
      );

      final beaconDecoded =
          BinaryCodec.decode(BinaryCodec.encode(beaconSigned));
      final beaconPayload = beaconDecoded.payload as BeaconPayload;
      expect(beaconPayload.batteryPct, 60);
      expect(beaconPayload.supportsBle, isTrue);
      expect(beaconPayload.supportsWifiDirect, isTrue);
      expect(beaconPayload.hasInternet, isTrue);
      expect(beaconPayload.summaryHash, '0123456789abcdef');
      expect(beaconPayload.lat, closeTo(41.01, 1e-7));
      expect(beaconPayload.lng, closeTo(28.97, 1e-7));
      expect(await crypto.verifyPacket(beaconDecoded), isTrue);
    });

    test('Ed25519 signature survives mutable ttl/hopCount/trace changes but rejects tampering',
        () async {
      final signed = await crypto.signPacket(
        MeshPacket(
          packetId: '01950f30-1a2b-7c3d-8e4f-5a6b7c8d9e20',
          type: PacketType.sos,
          priority: 0,
          ttl: 15,
          hopCount: 0,
          createdAt: 1735689600000,
          senderPubKey: alice.publicKeyHex,
          payload: const SosPayload(
            lat: 41.0082,
            lng: 28.9784,
            accuracyM: 10,
            batteryPct: 50,
            urgency: 1,
          ),
          signature: '0' * 128,
        ),
        alice.keyPair,
      );

      // Mutable fields updated during forwarding keep signature valid.
      final forwarded = signed.copyForForward(relayShortId: 'deadbeef');
      expect(forwarded.ttl, 14);
      expect(forwarded.hopCount, 1);
      expect(forwarded.trace, <String>['deadbeef']);
      expect(await crypto.verifyPacket(forwarded), isTrue);

      // Tampering with payload invalidates signature.
      final tampered = MeshPacket(
        packetId: signed.packetId,
        type: signed.type,
        priority: signed.priority,
        ttl: signed.ttl,
        hopCount: signed.hopCount,
        createdAt: signed.createdAt,
        senderPubKey: signed.senderPubKey,
        payload: const SosPayload(
          lat: 39.9207, // Altered coordinate!
          lng: 32.8541,
          accuracyM: 10,
          batteryPct: 50,
          urgency: 1,
        ),
        signature: signed.signature,
      );
      expect(await crypto.verifyPacket(tampered), isFalse);
    });

    test('Contact SHA-256 hashing normalizes phone and email identically',
        () async {
      final h1 = await crypto.hashContact('+90 532 123-45-67');
      final h2 = await crypto.hashContact('+905321234567');
      expect(h1, h2);
      expect(h1.length, 16); // 8 bytes = 16 hex chars

      final e1 = await crypto.hashContact('  User@Example.COM ');
      final e2 = await crypto.hashContact('user@example.com');
      expect(e1, e2);
      expect(e1.length, 16);
    });

    test('Cross-language golden vectors (packages/protocol/test-vectors/golden-packets.json)',
        () async {
      final file =
          File('../../packages/protocol/test-vectors/golden-packets.json');
      if (!file.existsSync()) {
        // Standalone mobile checkout without monorepo protocol vectors.
        return;
      }

      final doc = jsonDecode(file.readAsStringSync()) as Map<String, dynamic>;
      final salt = doc['contactSalt'] as String? ?? kDefaultContactSalt;

      // Verify deterministic keypair derivation from seeds.
      final keyPairs = doc['keyPairs'] as Map<String, dynamic>? ??
          const <String, dynamic>{};
      for (final entry in keyPairs.entries) {
        final kp = entry.value as Map<String, dynamic>;
        final seed = BinaryCodec.hexToBytes(
          kp['privateKeyHex'] as String,
          expectedLength: 32,
        );
        final derived = await crypto.keyPairFromSeed(seed);
        expect(
          derived.publicKeyHex,
          kp['publicKeyHex'],
          reason: 'Derived pubkey mismatch for ${entry.key}',
        );
      }

      // Verify contact hash vectors.
      final contactHashes =
          doc['contactHashes'] as List<dynamic>? ?? const <dynamic>[];
      for (final entry in contactHashes) {
        if (entry is Map<String, dynamic>) {
          final input = entry['input'] as String;
          final expected = entry['hashHex'] as String;
          final actual = await crypto.hashContact(input, salt: salt);
          expect(actual, expected, reason: 'Contact hash mismatch for $input');
        }
      }

      // Verify all binary packet golden vectors (JSON -> wire AND wire -> decode -> verify).
      final packets = doc['packets'] as List<dynamic>? ?? const <dynamic>[];
      expect(packets, isNotEmpty);
      for (final raw in packets) {
        final v = raw as Map<String, dynamic>;
        final name = v['name'] as String? ?? 'unnamed';
        final wireHex = v['wireHex'] as String;
        final wireBytes = BinaryCodec.hexToBytes(wireHex);

        if (v['wireByteLength'] != null) {
          expect(wireBytes.length, v['wireByteLength'], reason: name);
        }

        // 1. Decode wire -> verify Ed25519 signature & preimage -> re-encode wire.
        final decoded = BinaryCodec.decode(wireBytes);
        expect(
          await crypto.verifyPacket(decoded),
          isTrue,
          reason: 'Golden vector signature failed for $name',
        );

        if (v['signingPreimageHex'] != null) {
          final preimageHex =
              BinaryCodec.bytesToHex(BinaryCodec.encodeSigningPayload(decoded));
          expect(
            preimageHex,
            v['signingPreimageHex'],
            reason: 'Signing preimage mismatch for $name',
          );
        }

        final reencodedHex = BinaryCodec.bytesToHex(BinaryCodec.encode(decoded));
        expect(
          reencodedHex,
          wireHex,
          reason: 'Re-encoded wire bytes mismatch for $name',
        );

        // 2. Parse JSON representation -> encode to identical wire bytes.
        final fromJson =
            MeshPacket.fromJson(v['packet'] as Map<String, dynamic>);
        expect(
          BinaryCodec.bytesToHex(BinaryCodec.encode(fromJson)),
          wireHex,
          reason: 'JSON-to-wire mismatch for $name',
        );
      }
    });
  });

  group('DedupCache, PriorityQueue, BleFragmenter & MeshRouter', () {
    test('DedupCache enforces LRU eviction and TTL expiration', () {
      var clock = 1000;
      final cache = DedupCache(
        maxEntries: 2,
        ttlMs: 500,
        nowMs: () => clock,
      );

      expect(cache.add('p1'), isTrue);
      expect(cache.add('p1'), isFalse); // duplicate
      expect(cache.add('p2'), isTrue);
      // Touch p1 so p2 becomes least-recently-used.
      expect(cache.has('p1'), isTrue);
      expect(cache.add('p3'), isTrue);

      expect(cache.has('p2'), isFalse); // evicted
      expect(cache.has('p1'), isTrue);
      expect(cache.has('p3'), isTrue);

      clock += 600; // exceed TTL
      expect(cache.has('p1'), isFalse);
      expect(cache.has('p3'), isFalse);
    });

    test('MeshPriorityQueue orders P0 SOS first and protects SOS on eviction',
        () {
      final queue = MeshPriorityQueue(maxSize: 2);

      MeshPacket makePkt(String id, PacketType type, int createdAt) {
        final MeshPayload payload = switch (type) {
          PacketType.sos => const SosPayload(
              lat: 41.0,
              lng: 29.0,
              accuracyM: 10,
              batteryPct: 50,
              urgency: 1,
            ),
          PacketType.safe => const SafePayload(
              batteryPct: 80,
              contactHashes: <String>[],
            ),
          PacketType.ack => const AckPayload(
              ackPacketId: '01950f30-1a2b-7c3d-8e4f-5a6b7c8d9e0f',
              gatewayId: 'gw-1',
              receivedAt: 1000,
            ),
          PacketType.beacon => const BeaconPayload(batteryPct: 90),
          PacketType.control => const ControlPayload(
              command: ControlPayload.cmdSilenceSirens,
              durationSec: 30,
            ),
        };
        return MeshPacket(
          packetId: id,
          type: type,
          priority: type.defaultPriority,
          ttl: 15,
          hopCount: 0,
          createdAt: createdAt,
          senderPubKey: 'a' * 64,
          payload: payload,
          signature: 'b' * 128,
        );
      }

      queue.enqueue(makePkt('ack-1', PacketType.ack, 100));
      queue.enqueue(makePkt('safe-1', PacketType.safe, 200));
      // Queue full (2): inserting SOS must evict ACK (lowest priority).
      expect(queue.enqueue(makePkt('sos-1', PacketType.sos, 300)), isTrue);
      expect(queue.contains('ack-1'), isFalse);
      expect(queue.contains('sos-1'), isTrue);
      expect(queue.contains('safe-1'), isTrue);

      // Fill second slot with another SOS; SAFE gets evicted.
      expect(queue.enqueue(makePkt('sos-2', PacketType.sos, 400)), isTrue);
      expect(queue.contains('safe-1'), isFalse);

      // Now full of SOS: attempting to insert SAFE must be rejected.
      expect(queue.enqueue(makePkt('safe-2', PacketType.safe, 500)), isFalse);
      expect(queue.dequeue()!.packetId, 'sos-2');
      expect(queue.dequeue()!.packetId, 'sos-1');
    });

    test('BleFragmenter fragments for BLE 4.2 MTU=20 and reassembles out of order',
        () {
      final fragmenter = BleFragmenter();
      final payload = Uint8List.fromList(List<int>.generate(195, (int i) => i));

      final frags = fragmenter.fragment(
        payload,
        maxChunkBytes: BleFragmenter.defaultBle42Payload,
      );
      expect(frags.length, 12); // ceil(195 / 17) = 12
      for (final f in frags) {
        expect(f.length, lessThanOrEqualTo(20));
      }

      // Feed fragments in reverse order.
      Uint8List? result;
      for (final f in frags.reversed) {
        result = fragmenter.receiveFragment('peer-ble-1', f);
      }
      expect(result, isNotNull);
      expect(result, equals(payload));
    });

    test('MeshRouter enforces TTL, timestamp window, rate limit, and signature',
        () async {
      const clock = 1735689600000;
      final crypto = CryptoService();
      final sender = await crypto.generateKeyPair();
      final router = MeshRouter(
        localShortId: 'beefcafe',
        crypto: crypto,
        nowMs: () => clock,
      );

      Future<MeshPacket> makeSos(
        String id, {
        int ttl = 15,
        int? createdAt,
      }) async {
        final p = MeshPacket(
          packetId: id,
          type: PacketType.sos,
          priority: 0,
          ttl: ttl,
          hopCount: 0,
          createdAt: createdAt ?? clock,
          senderPubKey: sender.publicKeyHex,
          payload: const SosPayload(
            lat: 41.0082,
            lng: 28.9784,
            accuracyM: 15,
            batteryPct: 40,
            urgency: 1,
          ),
          signature: '0' * 128,
        );
        return crypto.signPacket(p, sender.keyPair);
      }

      // Valid packet is accepted and scheduled for forwarding with jitter.
      final p1 = await makeSos('01950f30-1a2b-7c3d-8e4f-000000000001');
      final d1 = await router.handleIncomingBytes(BinaryCodec.encode(p1));
      expect(d1.accepted, isTrue);
      expect(d1.shouldForward, isTrue);
      expect(d1.forwardedPacket!.ttl, 14);
      expect(d1.forwardedPacket!.hopCount, 1);
      expect(d1.forwardedPacket!.trace, contains('beefcafe'));
      expect(d1.forwardJitterMs, inInclusiveRange(100, 600));

      // Duplicate is silently dropped.
      final dDup = await router.handleIncomingPacket(p1);
      expect(dDup.accepted, isFalse);
      expect(dDup.dropReason, PacketDropReason.duplicate);

      // TTL == 1 is stored locally, NOT forwarded.
      final pTtl1 =
          await makeSos('01950f30-1a2b-7c3d-8e4f-000000000002', ttl: 1);
      final dTtl1 = await router.handleIncomingPacket(pTtl1);
      expect(dTtl1.accepted, isTrue);
      expect(dTtl1.shouldForward, isFalse);

      // Expired packet (>48h old) is dropped.
      final pOld = await makeSos(
        '01950f30-1a2b-7c3d-8e4f-000000000003',
        createdAt: clock - (49 * 60 * 60 * 1000),
      );
      final dOld = await router.handleIncomingPacket(pOld);
      expect(dOld.accepted, isFalse);
      expect(dOld.dropReason, PacketDropReason.expiredOrFutureTimestamp);

      // TTL > 20 is rejected.
      final pBadTtl =
          await makeSos('01950f30-1a2b-7c3d-8e4f-000000000004', ttl: 25);
      final dBadTtl = await router.handleIncomingPacket(pBadTtl);
      expect(dBadTtl.accepted, isFalse);
      expect(dBadTtl.dropReason, PacketDropReason.invalidTtl);

      // 3rd valid packet within 1 minute succeeds, 4th is rate-limited.
      final p3 = await makeSos('01950f30-1a2b-7c3d-8e4f-000000000005');
      expect((await router.handleIncomingPacket(p3)).accepted, isTrue);

      final p4 = await makeSos('01950f30-1a2b-7c3d-8e4f-000000000006');
      final d4 = await router.handleIncomingPacket(p4);
      expect(d4.accepted, isFalse);
      expect(d4.dropReason, PacketDropReason.rateLimited);
    });
  });
}
