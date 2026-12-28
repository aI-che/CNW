/// CNW Mesh Protocol v1 logical packet & payload definitions.
///
/// Matches `PROTOCOL.md` and `packages/protocol/src/types.ts`.
library;

/// Protocol magic header bytes: ASCII "CM" (0x43, 0x4D).
const List<int> kProtocolMagic = <int>[0x43, 0x4D];

/// Current wire protocol version.
const int kProtocolVersion = 1;

/// Default initial TTL for newly generated packets.
const int kDefaultTtl = 15;

/// Maximum allowed TTL to defend against amplification/flooding (SECURITY.md).
const int kMaxTtl = 20;

/// Maximum UTF-8 byte length for short notes in SOS/SAFE payloads.
const int kMaxNoteBytes = 80;

/// Target maximum total binary packet size for single/minimal BLE framing.
const int kMaxPacketBytes = 220;

/// Packet types and wire type codes per PROTOCOL.md section 2.
enum PacketType {
  sos(0x01, 'SOS', 0),
  safe(0x02, 'SAFE', 1),
  ack(0x03, 'ACK', 2),
  beacon(0x04, 'BEACON', 3),
  control(0x05, 'CONTROL', 1);

  const PacketType(this.code, this.wireName, this.defaultPriority);

  /// 1-byte wire type code.
  final int code;

  /// Canonical JSON string name (`'SOS' | 'SAFE' | 'ACK' | 'BEACON'`).
  final String wireName;

  /// Default priority level (0 = highest, 3 = lowest).
  final int defaultPriority;

  static PacketType fromCode(int code) {
    for (final value in PacketType.values) {
      if (value.code == code) return value;
    }
    throw FormatException('Unknown CNW packet type code: 0x${code.toRadixString(16)}');
  }

  static PacketType fromWireName(String name) {
    for (final value in PacketType.values) {
      if (value.wireName == name) return value;
    }
    throw FormatException('Unknown CNW packet type name: $name');
  }
}

/// Urgency level for SOS packets per PROTOCOL.md section 3.1.
enum SosUrgency {
  critical(1, 'Kritik / Enkaz Altı'),
  injured(2, 'Yaralı'),
  trapped(3, 'Mahsur');

  const SosUrgency(this.code, this.labelTr);

  final int code;
  final String labelTr;

  static SosUrgency fromCode(int code) {
    for (final value in SosUrgency.values) {
      if (value.code == code) return value;
    }
    throw FormatException('Invalid SOS urgency code: $code');
  }
}

/// Base sealed class for typed mesh packet payloads.
sealed class MeshPayload {
  const MeshPayload();

  Map<String, dynamic> toJson();
}

/// Emergency SOS payload (P0 — highest priority).
class SosPayload extends MeshPayload {
  const SosPayload({
    required this.lat,
    required this.lng,
    required this.accuracyM,
    required this.batteryPct,
    required this.urgency,
    this.peopleCount,
    this.note,
    this.contactHashes = const <String>[],
    this.isTest = false,
  });

  /// WGS84 latitude (encoded as int32 * 1e7 on the wire).
  final double lat;

  /// WGS84 longitude (encoded as int32 * 1e7 on the wire).
  final double lng;

  /// Horizontal location accuracy in meters (uint16).
  final int accuracyM;

  /// Battery level 0..100 (uint8).
  final int batteryPct;

  /// 1: Critical/Trapped under rubble, 2: Injured, 3: Stranded.
  final int urgency;

  /// Optional count of people at location (uint8).
  final int? peopleCount;

  /// Optional short UTF-8 note (max 80 bytes).
  final String? note;

  /// Salted SHA-256 8-byte hex prefixes (16 hex chars each) of emergency contacts.
  final List<String> contactHashes;

  /// Whether this SOS was sent in Test / Drill mode (`Tatbikat Modu`).
  ///
  /// Receivers display a silent test notification instead of triggering a
  /// full-screen emergency alarm or acoustic siren.
  final bool isTest;

  SosUrgency get urgencyEnum => SosUrgency.fromCode(urgency);

  @override
  Map<String, dynamic> toJson() {
    return <String, dynamic>{
      'lat': lat,
      'lng': lng,
      'accuracyM': accuracyM,
      'batteryPct': batteryPct,
      'urgency': urgency,
      if (peopleCount != null) 'peopleCount': peopleCount,
      if (note != null && note!.isNotEmpty) 'note': note,
      if (contactHashes.isNotEmpty) 'contactHashes': contactHashes,
      if (isTest) 'isTest': true,
    };
  }

  factory SosPayload.fromJson(Map<String, dynamic> json) {
    return SosPayload(
      lat: (json['lat'] as num).toDouble(),
      lng: (json['lng'] as num).toDouble(),
      accuracyM: (json['accuracyM'] as num).toInt(),
      batteryPct: (json['batteryPct'] as num).toInt(),
      urgency: (json['urgency'] as num).toInt(),
      peopleCount: (json['peopleCount'] as num?)?.toInt(),
      note: json['note'] as String?,
      contactHashes: (json['contactHashes'] as List<dynamic>?)
              ?.map((dynamic e) => e.toString())
              .toList() ??
          const <String>[],
      isTest: json['isTest'] as bool? ?? false,
    );
  }
}

/// "Güvendeyim" (I am safe) payload (P1 — high priority).
class SafePayload extends MeshPayload {
  const SafePayload({
    this.lat,
    this.lng,
    this.accuracyM,
    required this.batteryPct,
    this.note,
    required this.contactHashes,
  });

  final double? lat;
  final double? lng;
  final int? accuracyM;
  final int batteryPct;
  final String? note;
  final List<String> contactHashes;

  bool get hasLocation => lat != null && lng != null;

  @override
  Map<String, dynamic> toJson() {
    return <String, dynamic>{
      if (lat != null) 'lat': lat,
      if (lng != null) 'lng': lng,
      if (accuracyM != null) 'accuracyM': accuracyM,
      'batteryPct': batteryPct,
      if (note != null && note!.isNotEmpty) 'note': note,
      'contactHashes': contactHashes,
    };
  }

  factory SafePayload.fromJson(Map<String, dynamic> json) {
    return SafePayload(
      lat: (json['lat'] as num?)?.toDouble(),
      lng: (json['lng'] as num?)?.toDouble(),
      accuracyM: (json['accuracyM'] as num?)?.toInt(),
      batteryPct: (json['batteryPct'] as num).toInt(),
      note: json['note'] as String?,
      contactHashes: (json['contactHashes'] as List<dynamic>?)
              ?.map((dynamic e) => e.toString())
              .toList() ??
          const <String>[],
    );
  }
}

/// Gateway delivery acknowledgment payload (P2 — medium priority).
class AckPayload extends MeshPayload {
  const AckPayload({
    required this.ackPacketId,
    required this.gatewayId,
    required this.receivedAt,
  });

  /// Original SOS/SAFE packetId confirmed by backend.
  final String ackPacketId;

  /// Short identifier of the gateway that uploaded the packet.
  final String gatewayId;

  /// Server acceptance timestamp in Unix milliseconds.
  final int receivedAt;

  @override
  Map<String, dynamic> toJson() {
    return <String, dynamic>{
      'ackPacketId': ackPacketId,
      'gatewayId': gatewayId,
      'receivedAt': receivedAt,
    };
  }

  factory AckPayload.fromJson(Map<String, dynamic> json) {
    return AckPayload(
      ackPacketId: json['ackPacketId'] as String,
      gatewayId: json['gatewayId'] as String,
      receivedAt: (json['receivedAt'] as num).toInt(),
    );
  }
}

/// Neighbor discovery beacon payload (P3 — low priority).
class BeaconPayload extends MeshPayload {
  const BeaconPayload({
    required this.batteryPct,
    this.supportsBle = true,
    this.supportsWifiDirect = false,
    this.hasInternet = false,
    this.summaryHash,
    this.lat,
    this.lng,
    this.sirenActive = false,
  });

  final int batteryPct;
  final bool supportsBle;
  final bool supportsWifiDirect;
  final bool hasInternet;

  /// Optional 8-byte (16 lowercase hex char) summary vector hash.
  final String? summaryHash;

  final double? lat;
  final double? lng;

  /// True when the sender's acoustic rescue siren is currently active, used by
  /// nearby ULAK devices for TDMA alphabetical slot coordination.
  final bool sirenActive;

  bool get hasLocation => lat != null && lng != null;

  int get transportMask {
    var mask = 0;
    if (supportsBle) mask |= 0x01;
    if (supportsWifiDirect) mask |= 0x02;
    if (hasInternet) mask |= 0x04;
    return mask;
  }

  List<String> get transports => <String>[
        if (supportsBle) 'BLE',
        if (supportsWifiDirect) 'WFD',
        if (hasInternet) 'GW',
      ];

  @override
  Map<String, dynamic> toJson() {
    return <String, dynamic>{
      'batteryPct': batteryPct,
      'transports': transports,
      if (summaryHash != null && summaryHash!.isNotEmpty)
        'summaryHash': summaryHash,
      if (lat != null) 'lat': lat,
      if (lng != null) 'lng': lng,
      if (sirenActive) 'sirenActive': true,
    };
  }

  factory BeaconPayload.fromJson(Map<String, dynamic> json) {
    final mask = (json['transportMask'] as num?)?.toInt();
    final transportList = (json['transports'] as List<dynamic>?)
        ?.map((dynamic e) => e.toString().toUpperCase())
        .toSet();
    return BeaconPayload(
      batteryPct: (json['batteryPct'] as num?)?.toInt() ?? 100,
      supportsBle: transportList != null
          ? transportList.contains('BLE')
          : (mask != null
              ? (mask & 0x01) != 0
              : (json['supportsBle'] as bool? ?? true)),
      supportsWifiDirect: transportList != null
          ? transportList.contains('WFD')
          : (mask != null
              ? (mask & 0x02) != 0
              : (json['supportsWifiDirect'] as bool? ?? false)),
      hasInternet: transportList != null
          ? transportList.contains('GW')
          : (mask != null
              ? (mask & 0x04) != 0
              : (json['hasInternet'] as bool? ?? false)),
      summaryHash: json['summaryHash'] as String?,
      lat: (json['lat'] as num?)?.toDouble(),
      lng: (json['lng'] as num?)?.toDouble(),
      sirenActive: json['sirenActive'] as bool? ?? false,
    );
  }
}

/// Mesh control command payload (e.g., `SILENCE_SIRENS` from rescue teams).
class ControlPayload extends MeshPayload {
  const ControlPayload({
    required this.command,
    this.durationSec = 30,
  });

  static const String cmdSilenceSirens = 'SILENCE_SIRENS';

  /// Control command identifier (e.g. `SILENCE_SIRENS`).
  final String command;

  /// Command duration in seconds (default 30s for siren silence window).
  final int durationSec;

  @override
  Map<String, dynamic> toJson() {
    return <String, dynamic>{
      'command': command,
      'durationSec': durationSec,
    };
  }

  factory ControlPayload.fromJson(Map<String, dynamic> json) {
    return ControlPayload(
      command: json['command'] as String,
      durationSec: (json['durationSec'] as num?)?.toInt() ?? 30,
    );
  }
}

/// Top-level CNW mesh packet envelope.
class MeshPacket {
  const MeshPacket({
    this.version = kProtocolVersion,
    required this.packetId,
    required this.type,
    required this.priority,
    required this.ttl,
    required this.hopCount,
    required this.createdAt,
    required this.senderPubKey,
    required this.payload,
    required this.signature,
    this.trace = const <String>[],
  });

  final int version;

  /// 16-byte UUIDv7 formatted as standard lowercase hyphenated UUID string.
  final String packetId;

  final PacketType type;

  /// 0 (SOS) .. 3 (BEACON).
  final int priority;

  /// Remaining hops; starts at 15, decremented by 1 per relay hop.
  final int ttl;

  /// Hops traversed so far; starts at 0, incremented by 1 per relay hop.
  final int hopCount;

  /// Creation timestamp in Unix milliseconds.
  final int createdAt;

  /// 32-byte Ed25519 public key encoded as 64-char lowercase hex string.
  final String senderPubKey;

  final MeshPayload payload;

  /// 64-byte Ed25519 signature encoded as 128-char lowercase hex string.
  final String signature;

  /// Optional list of short 4-byte hex relay node IDs (mutable, unsigned).
  final List<String> trace;

  /// Returns a copy with updated mutable routing fields (`ttl`, `hopCount`, `trace`).
  MeshPacket copyForForward({
    required String relayShortId,
    int maxTraceEntries = 16,
  }) {
    final nextTrace = <String>[...trace, relayShortId];
    final trimmedTrace = nextTrace.length > maxTraceEntries
        ? nextTrace.sublist(nextTrace.length - maxTraceEntries)
        : nextTrace;

    return MeshPacket(
      version: version,
      packetId: packetId,
      type: type,
      priority: priority,
      ttl: ttl - 1,
      hopCount: hopCount + 1,
      createdAt: createdAt,
      senderPubKey: senderPubKey,
      payload: payload,
      signature: signature,
      trace: trimmedTrace,
    );
  }

  /// Returns a copy with a new signature.
  MeshPacket copyWith({
    int? ttl,
    int? hopCount,
    String? signature,
    List<String>? trace,
  }) {
    return MeshPacket(
      version: version,
      packetId: packetId,
      type: type,
      priority: priority,
      ttl: ttl ?? this.ttl,
      hopCount: hopCount ?? this.hopCount,
      createdAt: createdAt,
      senderPubKey: senderPubKey,
      payload: payload,
      signature: signature ?? this.signature,
      trace: trace ?? this.trace,
    );
  }

  Map<String, dynamic> toJson() {
    return <String, dynamic>{
      'version': version,
      'packetId': packetId,
      'type': type.wireName,
      'priority': priority,
      'ttl': ttl,
      'hopCount': hopCount,
      'createdAt': createdAt,
      'senderPubKey': senderPubKey,
      'payload': payload.toJson(),
      'signature': signature,
      if (trace.isNotEmpty) 'trace': trace,
    };
  }

  factory MeshPacket.fromJson(Map<String, dynamic> json) {
    final type = PacketType.fromWireName(json['type'] as String);
    final rawPayload = json['payload'] as Map<String, dynamic>;
    final MeshPayload payload = switch (type) {
      PacketType.sos => SosPayload.fromJson(rawPayload),
      PacketType.safe => SafePayload.fromJson(rawPayload),
      PacketType.ack => AckPayload.fromJson(rawPayload),
      PacketType.beacon => BeaconPayload.fromJson(rawPayload),
      PacketType.control => ControlPayload.fromJson(rawPayload),
    };

    return MeshPacket(
      version: (json['version'] as num?)?.toInt() ?? kProtocolVersion,
      packetId: json['packetId'] as String,
      type: type,
      priority: (json['priority'] as num?)?.toInt() ?? type.defaultPriority,
      ttl: (json['ttl'] as num).toInt(),
      hopCount: (json['hopCount'] as num).toInt(),
      createdAt: (json['createdAt'] as num).toInt(),
      senderPubKey: json['senderPubKey'] as String,
      payload: payload,
      signature: json['signature'] as String,
      trace: (json['trace'] as List<dynamic>?)
              ?.map((dynamic e) => e.toString())
              .toList() ??
          const <String>[],
    );
  }
}
