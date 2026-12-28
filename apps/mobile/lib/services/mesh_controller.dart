import 'dart:async';
import 'dart:io' show Platform;

import 'package:flutter/foundation.dart';
import 'package:geolocator/geolocator.dart';
import 'package:permission_handler/permission_handler.dart';
import 'package:uuid/uuid.dart';

import '../protocol/protocol.dart';
import '../transport/mesh_transport.dart';
import '../transport/nearby_mesh_transport.dart';
import 'gateway_sync_service.dart';
import 'local_packet_store.dart';
import 'rescue_siren_service.dart';
import 'sos_alert_service.dart';

/// Location snapshot used when constructing `SOS` or `SAFE` packets.
class LocationFix {
  const LocationFix({
    required this.lat,
    required this.lng,
    required this.accuracyM,
    required this.isCachedFallback,
  });

  final double lat;
  final double lng;
  final int accuracyM;
  final bool isCachedFallback;
}

/// Abstract location provider so tests can inject deterministic GPS coordinates
/// while production uses `geolocator` with last-known fallback.
typedef LocationFetcher = Future<LocationFix> Function();

/// High-level application controller wiring protocol, transports, SQLite store,
/// Gateway auto-sync, battery survival mode (<15%), and Turkish Disaster UI.
class MeshController extends ChangeNotifier {
  MeshController({
    required this.transports,
    required this.store,
    this.gatewayBaseUrl = 'http://localhost:4000',
    CryptoService? crypto,
    CnwKeyPair? initialIdentity,
    GatewaySyncService? gatewaySync,
    SosAlertService? sosAlertService,
    RescueSirenService? rescueSirenService,
    LocationFetcher? locationFetcher,
    this.enableForwardJitter = true,
    int initialBatteryPct = 82,
  })  : _crypto = crypto ?? CryptoService(),
        _identity = initialIdentity,
        _injectedGatewaySync = gatewaySync,
        _sosAlertService = sosAlertService,
        _rescueSirenService = rescueSirenService ??
            RescueSirenService(initialBatteryPct: initialBatteryPct),
        _ownsSirenService = rescueSirenService == null,
        _locationFetcher = locationFetcher,
        _batteryPct = initialBatteryPct.clamp(0, 100),
        _survivalMode = initialBatteryPct < kSurvivalBatteryThreshold {
    _rescueSirenService.addListener(_onSirenChanged);
  }

  static const int kSurvivalBatteryThreshold = 15;
  static const Uuid _uuid = Uuid();

  final List<MeshTransport> transports;
  final LocalPacketStore store;
  final String gatewayBaseUrl;
  final CryptoService _crypto;
  final GatewaySyncService? _injectedGatewaySync;
  final SosAlertService? _sosAlertService;
  final RescueSirenService _rescueSirenService;
  final bool _ownsSirenService;
  final LocationFetcher? _locationFetcher;
  final bool enableForwardJitter;

  CnwKeyPair? _identity;
  MeshRouter? _router;
  GatewaySyncService? _gatewaySync;

  bool _initialized = false;
  bool _isSending = false;
  int _batteryPct;
  bool _survivalMode;
  bool _manualSurvivalOverride = false;
  bool _hasInternet = false;
  bool _testMode = false;
  LocationFix _lastKnownLocation = const LocationFix(
    lat: 41.0082,
    lng: 28.9784,
    accuracyM: 25,
    isCachedFallback: true,
  );

  final Map<String, PeerDevice> _peersById = <String, PeerDevice>{};
  List<StoredPacketRecord> _recentPackets = <StoredPacketRecord>[];
  List<EmergencyContact> _contacts = <EmergencyContact>[];
  StoredPacketRecord? _lastLocalPacket;
  String? _statusMessage;
  String? _permissionError;

  final List<StreamSubscription<dynamic>> _subscriptions =
      <StreamSubscription<dynamic>>[];
  final List<Timer> _pendingForwardTimers = <Timer>[];

  bool get isInitialized => _initialized;
  bool get isSending => _isSending;
  CnwKeyPair? get identity => _identity;
  MeshRouter? get router => _router;
  int get batteryPct => _batteryPct;
  bool get survivalMode => _survivalMode;
  bool get hasInternet => _hasInternet;
  bool get isTestMode => _testMode;
  RescueSirenService get rescueSirenService => _rescueSirenService;
  bool get isSirenActive => _rescueSirenService.isActive;
  bool get isSirenSounding => _rescueSirenService.isSounding;
  bool get isSirenSilenced => _rescueSirenService.isSilenced;
  SirenSlotSchedule get sirenSchedule => _rescueSirenService.currentSchedule;
  Set<String> get activeSirenPeerIds => _rescueSirenService.activePeerNodeIds;
  LocationFix get lastKnownLocation => _lastKnownLocation;
  List<PeerDevice> get peers => List<PeerDevice>.unmodifiable(_peersById.values);
  int get neighborCount => _peersById.length;
  int get relayedPacketCount => _router?.relayedCount ?? 0;
  int get pendingQueueCount => _router?.priorityQueue.length ?? 0;
  int get gatewayUploadedCount => _gatewaySync?.totalUploadedCount ?? 0;
  List<StoredPacketRecord> get recentPackets =>
      List<StoredPacketRecord>.unmodifiable(_recentPackets);
  List<EmergencyContact> get contacts =>
      List<EmergencyContact>.unmodifiable(_contacts);
  StoredPacketRecord? get lastLocalPacket => _lastLocalPacket;
  String? get statusMessage => _statusMessage;

  bool get isBleRunning => transports.any(
        (MeshTransport t) =>
            t.type == TransportType.ble &&
            (t.state == TransportState.running ||
                t.state == TransportState.survivalMode),
      );

  bool get isWifiDirectRunning => transports.any(
        (MeshTransport t) =>
            t.type == TransportType.wifiDirect &&
            (t.state == TransportState.running ||
                t.state == TransportState.survivalMode),
      );

  bool get isNearbyRunning => transports.any(
        (MeshTransport t) =>
            t.type == TransportType.nearby &&
            (t.state == TransportState.running ||
                t.state == TransportState.survivalMode),
      );

  bool get isUdpRunning => transports.any(
        (MeshTransport t) =>
            t.type == TransportType.udpBroadcast &&
            (t.state == TransportState.running ||
                t.state == TransportState.survivalMode),
      );

  String? get permissionError => _permissionError;

  /// Human-readable live transport status for the compact status bar at the
  /// top of `MeshStatusScreen`.
  String get nearbyRadioStatus {
    if (_permissionError != null && _permissionError!.isNotEmpty) {
      return 'Nearby Radyo: $_permissionError';
    }
    for (final t in transports) {
      if (t is NearbyMeshTransport) {
        return 'Nearby Radyo: ${t.statusDetail}';
      }
    }
    if (isUdpRunning) {
      return 'LAN UDP Radyo: Aktif (Port 41234)';
    }
    final anyRunning = transports.any(
      (MeshTransport t) =>
          t.state == TransportState.running ||
          t.state == TransportState.survivalMode,
    );
    return anyRunning ? 'Mesh Radyo: Aktif' : 'Mesh Radyo: Beklemede';
  }

  /// Initializes identity, SQLite store, router, transports, and Gateway sync.
  Future<void> initialize({bool startGatewayPolling = true}) async {
    if (_initialized) return;

    await store.initialize();
    await store.purgeExpiredRelayedPackets();
    try {
      await _sosAlertService
          ?.initialize()
          .timeout(const Duration(seconds: 2));
    } catch (err) {
      debugPrint('SosAlertService.initialize ignored: $err');
    }

    _identity ??= await _crypto.generateKeyPair();
    _rescueSirenService.setLocalNodeId(_identity!.shortId);
    _rescueSirenService.updateBatteryLevel(_batteryPct);
    _router = MeshRouter(
      localShortId: _identity!.shortId,
      crypto: _crypto,
      minJitterMs: enableForwardJitter ? 100 : 0,
      maxJitterMs: enableForwardJitter ? 600 : 0,
    );

    _gatewaySync = _injectedGatewaySync ??
        GatewaySyncService(
          store: store,
          gatewayId: 'mob-${_identity!.shortId}',
          baseUrl: gatewayBaseUrl,
          onAckReceived: _broadcastGatewayAck,
        );

    _subscriptions.add(
      _gatewaySync!.internetStream.listen((bool online) {
        _hasInternet = online;
        notifyListeners();
      }),
    );

    // Reload persisted Store-Carry-Forward packets into the router priority queue.
    final stored = await store.getAllPackets(limit: 200);
    _recentPackets = stored;
    for (final rec in stored) {
      _router!.dedupCache.add(rec.packet.packetId);
      _router!.priorityQueue.enqueue(rec.packet);
      if (rec.isLocalOrigin && _lastLocalPacket == null) {
        _lastLocalPacket = rec;
      }
    }

    _contacts = await store.getContacts();

    await _requestAndroidMeshPermissions();

    for (final transport in transports) {
      _subscriptions.add(
        transport.incomingFrames.listen((IncomingFrame frame) {
          unawaited(_handleIncomingFrame(frame));
        }),
      );
      _subscriptions.add(
        transport.peersStream.listen((List<PeerDevice> peerList) {
          _onPeersUpdated(transport.type, peerList);
        }),
      );
      if (transport is NearbyMeshTransport) {
        _subscriptions.add(
          transport.statusStream.listen((_) {
            notifyListeners();
          }),
        );
      }
      try {
        await transport.start().timeout(const Duration(seconds: 3));
        if (_survivalMode) {
          await transport
              .setSurvivalMode(true)
              .timeout(const Duration(seconds: 2));
        }
      } catch (err) {
        debugPrint(
          'Transport ${transport.type.name} startup skipped/timed out: $err',
        );
      }
    }

    if (startGatewayPolling) {
      _gatewaySync!.startAutoSync();
    }

    _initialized = true;
    notifyListeners();
  }

  /// Re-requests Android runtime permissions (if needed) and restarts any
  /// stopped transports so users can recover immediately from the status UI.
  Future<void> retryRadioSetup() async {
    await _requestAndroidMeshPermissions();
    for (final transport in transports) {
      if (transport.state != TransportState.running &&
          transport.state != TransportState.survivalMode) {
        try {
          await transport.start().timeout(const Duration(seconds: 3));
        } catch (err) {
          debugPrint('Transport ${transport.type.name} retry failed: $err');
        }
      }
    }
    notifyListeners();
  }

  Future<void> _requestAndroidMeshPermissions() async {
    if (kIsWeb || !Platform.isAndroid) return;
    try {
      final statuses = await <Permission>[
        Permission.bluetoothScan,
        Permission.bluetoothAdvertise,
        Permission.bluetoothConnect,
        Permission.nearbyWifiDevices,
        Permission.locationWhenInUse,
      ].request().timeout(const Duration(seconds: 15));

      final denied = <String>[];
      statuses.forEach((Permission perm, PermissionStatus status) {
        if (!status.isGranted && !status.isLimited) {
          denied.add(perm.toString().split('.').last);
        }
      });

      _permissionError =
          denied.isEmpty ? null : 'İzin eksik (${denied.join(', ')})';
    } catch (err) {
      debugPrint('Android runtime permission request skipped: $err');
    }
  }

  /// Updates device battery level and automatically activates Hayatta Kalma
  /// Modu (Battery Survival Mode) when battery drops below 15% (`PRD.md` NFR).
  Future<void> updateBatteryLevel(int pct) async {
    _batteryPct = pct.clamp(0, 100);
    _rescueSirenService.updateBatteryLevel(_batteryPct);
    final shouldSurvive =
        _batteryPct < kSurvivalBatteryThreshold || _manualSurvivalOverride;
    if (shouldSurvive != _survivalMode) {
      _survivalMode = shouldSurvive;
      for (final t in transports) {
        await t.setSurvivalMode(_survivalMode);
      }
    }
    notifyListeners();
  }

  /// Allows user to manually toggle Hayatta Kalma Modu.
  Future<void> setManualSurvivalMode(bool enabled) async {
    _manualSurvivalOverride = enabled;
    final effective = enabled || _batteryPct < kSurvivalBatteryThreshold;
    if (effective != _survivalMode) {
      _survivalMode = effective;
      for (final t in transports) {
        await t.setSurvivalMode(_survivalMode);
      }
    }
    notifyListeners();
  }

  /// Toggles Test / Drill mode (`Tatbikat Modu`).
  ///
  /// When enabled, outgoing SOS packets carry `isTest: true` so receiving
  /// devices show a silent test notification instead of a full-screen alarm.
  void setTestMode(bool enabled) {
    if (_testMode == enabled) return;
    _testMode = enabled;
    notifyListeners();
  }

  /// Toggles the acoustic rescue whistle (`RescueSirenService`) and announces
  /// siren state to nearby ULAK peers for alphabetical TDMA slot coordination.
  Future<void> toggleRescueSiren() async {
    if (_rescueSirenService.isActive) {
      await stopRescueSiren();
    } else {
      await startRescueSiren();
    }
  }

  /// Starts the acoustic rescue whistle and broadcasts an active-siren beacon.
  Future<void> startRescueSiren() async {
    _ensureInitialized();
    await _rescueSirenService.start();
    await _broadcastSirenBeacon(sirenActive: true);
    _statusMessage =
        'Kurtarma düdüğü aktif (3200 Hz) — slot ${sirenSchedule.slotIndex + 1}/${sirenSchedule.totalSlots}';
    notifyListeners();
  }

  /// Stops the acoustic rescue whistle and broadcasts an inactive-siren beacon.
  Future<void> stopRescueSiren() async {
    await _rescueSirenService.stop();
    if (_initialized) {
      await _broadcastSirenBeacon(sirenActive: false);
    }
    _statusMessage = 'Kurtarma düdüğü durduruldu';
    notifyListeners();
  }

  /// Broadcasts a `SILENCE_SIRENS` control packet over BLE / Wi-Fi Direct so
  /// nearby ULAK devices pause their active acoustic sirens for [durationSec]
  /// seconds (default 30s) while rescue teams listen.
  Future<MeshPacket> broadcastSilenceSirens({int durationSec = 30}) async {
    _ensureInitialized();
    final packet = await _router!.createSignedPacket(
      identity: _identity!,
      type: PacketType.control,
      payload: ControlPayload(
        command: ControlPayload.cmdSilenceSirens,
        durationSec: durationSec,
      ),
      ttl: 3,
    );
    await store.savePacket(packet, isLocalOrigin: true);
    await _broadcastPacket(packet);
    await _refreshLocalRecords();
    _statusMessage =
        'Çevredeki ULAK sirenlerine $durationSec sn susturma komutu gönderildi';
    notifyListeners();
    return packet;
  }

  Future<void> _broadcastSirenBeacon({required bool sirenActive}) async {
    if (_router == null || _identity == null) return;
    final beacon = await _router!.createSignedPacket(
      identity: _identity!,
      type: PacketType.beacon,
      payload: BeaconPayload(
        batteryPct: _batteryPct,
        supportsBle: true,
        supportsWifiDirect: true,
        hasInternet: _hasInternet,
        sirenActive: sirenActive,
      ),
      ttl: 1,
    );
    await _broadcastPacket(beacon);
  }

  void _onSirenChanged() {
    notifyListeners();
  }

  /// Creates, signs, stores, and broadcasts a high-priority `SOS` packet (P0).
  Future<MeshPacket> sendSos({
    int urgency = 1,
    int? peopleCount,
    String? note,
    bool? isTest,
  }) async {
    _ensureInitialized();
    final effectiveIsTest = isTest ?? _testMode;
    _isSending = true;
    _statusMessage = effectiveIsTest
        ? 'Tatbikat SOS test paketi yayınlanıyor...'
        : 'Acil SOS paketi imzalanıyor ve yayınlanıyor...';
    notifyListeners();

    try {
      final fix = await _resolveLocation();
      final contactHashes =
          _contacts.map((EmergencyContact c) => c.contactHash).toList();

      final payload = SosPayload(
        lat: fix.lat,
        lng: fix.lng,
        accuracyM: fix.accuracyM,
        batteryPct: _batteryPct,
        urgency: urgency.clamp(1, 3),
        peopleCount: peopleCount,
        note: note?.trim().isEmpty == true ? null : note?.trim(),
        contactHashes: contactHashes,
        isTest: effectiveIsTest,
      );

      final packet = await _router!.createSignedPacket(
        identity: _identity!,
        type: PacketType.sos,
        payload: payload,
      );

      await store.savePacket(packet, isLocalOrigin: true);
      final sentPeers = await _broadcastPacket(packet);

      await _refreshLocalRecords(localPacketId: packet.packetId);
      _statusMessage = sentPeers > 0
          ? 'SOS $sentPeers komşu cihaza iletildi — mesh üzerinden taşınıyor'
          : 'SOS yerel kuyruğa kaydedildi — ilk komşu bulunduğunda aktarılacak';

      unawaited(_gatewaySync?.syncIfOnline());
      return packet;
    } finally {
      _isSending = false;
      notifyListeners();
    }
  }

  /// Creates, signs, stores, and broadcasts a `SAFE` ("Güvendeyim") packet (P1).
  Future<MeshPacket> sendSafe({String? note}) async {
    _ensureInitialized();
    _isSending = true;
    _statusMessage = 'Güvendeyim bildirimi hazırlanıyor...';
    notifyListeners();

    try {
      final fix = await _resolveLocation();
      final contactHashes =
          _contacts.map((EmergencyContact c) => c.contactHash).toList();

      final payload = SafePayload(
        lat: fix.lat,
        lng: fix.lng,
        accuracyM: fix.accuracyM,
        batteryPct: _batteryPct,
        note: note?.trim().isEmpty == true ? null : note?.trim(),
        contactHashes: contactHashes,
      );

      final packet = await _router!.createSignedPacket(
        identity: _identity!,
        type: PacketType.safe,
        payload: payload,
      );

      await store.savePacket(packet, isLocalOrigin: true);
      final sentPeers = await _broadcastPacket(packet);

      await _refreshLocalRecords(localPacketId: packet.packetId);
      _statusMessage = sentPeers > 0
          ? 'Güvendeyim bildirimi $sentPeers komşuya aktarıldı'
          : 'Güvendeyim kuyruğa alındı — komşu algılandığında iletilecek';

      unawaited(_gatewaySync?.syncIfOnline());
      return packet;
    } finally {
      _isSending = false;
      notifyListeners();
    }
  }

  /// Adds an emergency contact locally, computing its 8-byte salted SHA-256 hash.
  Future<EmergencyContact> addContact({
    required String name,
    required String phoneNumber,
  }) async {
    _ensureInitialized();
    final hash = await _crypto.hashContact(phoneNumber);
    final contact = EmergencyContact(
      id: _uuid.v7(),
      name: name.trim(),
      phoneNumber: phoneNumber.trim(),
      contactHash: hash,
      createdAtMs: DateTime.now().millisecondsSinceEpoch,
    );
    await store.saveContact(contact);
    _contacts = await store.getContacts();
    notifyListeners();
    return contact;
  }

  /// Removes a saved emergency contact.
  Future<void> removeContact(String contactId) async {
    _ensureInitialized();
    await store.deleteContact(contactId);
    _contacts = await store.getContacts();
    notifyListeners();
  }

  /// Triggers a manual Gateway sync attempt.
  Future<GatewaySyncResult?> triggerGatewaySync() async {
    _ensureInitialized();
    final result = await _gatewaySync?.syncIfOnline();
    await _refreshLocalRecords();
    notifyListeners();
    return result;
  }

  Future<void> _handleIncomingFrame(IncomingFrame frame) async {
    final router = _router;
    if (router == null) return;

    final decision = await router.handleIncomingBytes(frame.bytes);
    if (!decision.accepted || decision.packet == null) {
      return;
    }

    final packet = decision.packet!;
    final isNewPacket = await store.savePacket(packet, isLocalOrigin: false);

    // Offline close-range SOS alarm: trigger immediate local notification for
    // newly received external SOS packets even when the device has no internet.
    // Test / Drill packets (`isTest: true`) show a silent test notification.
    final isOwnPacket =
        _identity != null && packet.senderPubKey == _identity!.publicKeyHex;
    if (isNewPacket &&
        !isOwnPacket &&
        packet.type == PacketType.sos &&
        packet.payload is SosPayload) {
      unawaited(_sosAlertService?.showSosAlert(packet));
    }

    // Nearby siren slot coordination via BEACON `sirenActive` flag.
    if (!isOwnPacket &&
        packet.type == PacketType.beacon &&
        packet.payload is BeaconPayload) {
      final beacon = packet.payload as BeaconPayload;
      final peerShortId = packet.senderPubKey.length >= 8
          ? packet.senderPubKey.substring(0, 8)
          : packet.senderPubKey;
      if (beacon.sirenActive) {
        _rescueSirenService.registerActiveSirenPeer(peerShortId);
      } else {
        _rescueSirenService.unregisterActiveSirenPeer(peerShortId);
      }
    }

    // Remote silence command (`SILENCE_SIRENS`) from rescue teams.
    if (!isOwnPacket &&
        packet.type == PacketType.control &&
        packet.payload is ControlPayload) {
      final ctrl = packet.payload as ControlPayload;
      if (ctrl.command == ControlPayload.cmdSilenceSirens) {
        final pauseDuration = Duration(
          seconds: ctrl.durationSec > 0 ? ctrl.durationSec : 30,
        );
        unawaited(_rescueSirenService.pauseForSilence(duration: pauseDuration));
        _statusMessage =
            'Kurtarma ekibi komutu: Sirenler ${pauseDuration.inSeconds} sn susturuldu';
      }
    }

    // If this is an ACK for one of our packets, mark it acknowledged immediately.
    if (packet.type == PacketType.ack && packet.payload is AckPayload) {
      final ack = packet.payload as AckPayload;
      await store.markAcknowledged(
        ack.ackPacketId,
        gatewayId: ack.gatewayId,
        receivedAtMs: ack.receivedAt,
      );
      if (_lastLocalPacket?.packet.packetId == ack.ackPacketId) {
        _statusMessage = 'Yardım çağrın merkeze ulaştı (${ack.gatewayId})';
      }
    }

    await _refreshLocalRecords();

    // Relay forwarding with randomized jitter to avoid broadcast storms.
    if (decision.shouldForward && decision.forwardedPacket != null) {
      final toForward = decision.forwardedPacket!;
      if (decision.forwardJitterMs <= 0) {
        await _broadcastPacket(toForward);
      } else {
        final timer = Timer(
          Duration(milliseconds: decision.forwardJitterMs),
          () {
            unawaited(_broadcastPacket(toForward));
          },
        );
        _pendingForwardTimers.add(timer);
      }
    }

    if (decision.shouldUploadToGateway && _hasInternet) {
      unawaited(_gatewaySync?.syncPendingPackets());
    }

    notifyListeners();
  }

  void _onPeersUpdated(TransportType type, List<PeerDevice> updated) {
    final previousIds = _peersById.keys.toSet();

    // Remove previous peers of this transport and replace with fresh snapshot.
    _peersById.removeWhere((_, PeerDevice p) => p.transport == type);
    for (final peer in updated) {
      _peersById[peer.id] = peer;
    }

    // Store-Carry-Forward: flush queued packets to newly discovered peers.
    final newlyDiscovered = updated
        .where((PeerDevice p) => !previousIds.contains(p.id))
        .toList();
    if (newlyDiscovered.isNotEmpty && _router != null) {
      unawaited(_flushQueueToPeers(newlyDiscovered));
    }

    notifyListeners();
  }

  Future<void> _flushQueueToPeers(List<PeerDevice> newPeers) async {
    final router = _router;
    if (router == null || router.priorityQueue.isEmpty) return;

    final packets = router.priorityQueue.toSortedList();
    for (final peer in newPeers) {
      final transport = transports.firstWhere(
        (MeshTransport t) => t.type == peer.transport,
        orElse: () => transports.first,
      );
      for (final packet in packets) {
        if (packet.ttl <= 0 || packet.type == PacketType.beacon) continue;
        final raw = BinaryCodec.encode(packet);
        await transport.sendToPeer(peer.id, raw);
      }
    }
  }

  Future<void> _broadcastGatewayAck(AckPayload ack) async {
    if (_router == null || _identity == null) return;
    final ackPacket = await _router!.createSignedPacket(
      identity: _identity!,
      type: PacketType.ack,
      payload: ack,
    );
    await store.savePacket(ackPacket, isLocalOrigin: true);
    await _broadcastPacket(ackPacket);
    await _refreshLocalRecords();
    notifyListeners();
  }

  Future<int> _broadcastPacket(MeshPacket packet) async {
    final raw = BinaryCodec.encode(packet);
    var totalSent = 0;
    for (final transport in transports) {
      totalSent += await transport.broadcast(raw);
    }
    return totalSent;
  }

  Future<LocationFix> _resolveLocation() async {
    if (_locationFetcher != null) {
      final fix = await _locationFetcher();
      _lastKnownLocation = fix;
      return fix;
    }

    if (kIsWeb || (!Platform.isAndroid && !Platform.isIOS)) {
      return _lastKnownLocation;
    }

    try {
      final serviceEnabled = await Geolocator.isLocationServiceEnabled()
          .timeout(const Duration(seconds: 2));
      if (serviceEnabled) {
        var permission = await Geolocator.checkPermission()
            .timeout(const Duration(seconds: 2));
        if (permission == LocationPermission.denied) {
          permission = await Geolocator.requestPermission()
              .timeout(const Duration(seconds: 3));
        }
        if (permission == LocationPermission.whileInUse ||
            permission == LocationPermission.always) {
          final pos = await Geolocator.getCurrentPosition(
            desiredAccuracy: LocationAccuracy.high,
            timeLimit: const Duration(seconds: 4),
          );
          _lastKnownLocation = LocationFix(
            lat: pos.latitude,
            lng: pos.longitude,
            accuracyM: pos.accuracy.round().clamp(1, 65535),
            isCachedFallback: false,
          );
          return _lastKnownLocation;
        }
      }
    } catch (_) {
      // Fallback to last cached GPS fix when indoors / under rubble.
    }

    return _lastKnownLocation;
  }

  Future<void> _refreshLocalRecords({String? localPacketId}) async {
    _recentPackets = await store.getAllPackets(limit: 200);
    if (localPacketId != null) {
      _lastLocalPacket = await store.getPacketById(localPacketId);
    } else if (_lastLocalPacket != null) {
      _lastLocalPacket =
          await store.getPacketById(_lastLocalPacket!.packet.packetId);
    }
  }

  void _ensureInitialized() {
    if (!_initialized || _router == null || _identity == null) {
      throw StateError('MeshController.initialize() must be called first');
    }
  }

  @override
  void dispose() {
    for (final timer in _pendingForwardTimers) {
      timer.cancel();
    }
    _pendingForwardTimers.clear();
    for (final sub in _subscriptions) {
      unawaited(sub.cancel());
    }
    _subscriptions.clear();
    _rescueSirenService.removeListener(_onSirenChanged);
    if (_ownsSirenService) {
      _rescueSirenService.dispose();
    }
    unawaited(_gatewaySync?.dispose());
    for (final t in transports) {
      unawaited(t.dispose());
    }
    unawaited(store.close());
    super.dispose();
  }
}
