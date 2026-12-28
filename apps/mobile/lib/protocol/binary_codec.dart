import 'dart:convert';
import 'dart:typed_data';

import 'packet.dart';

/// Byte-for-byte compact binary wire codec compatible with `@cnw/protocol`
/// (`packages/protocol/src/binary.ts`) and `PROTOCOL.md` §4.
///
/// Frame layout (129 bytes fixed + N bytes payload + optional trailing trace):
/// ```
/// [0..1]        Magic         2B  "CM" (0x43, 0x4D)
/// [2]           Version       1B  0x01
/// [3]           Type          1B  0x01=SOS, 0x02=SAFE, 0x03=ACK, 0x04=BEACON
/// [4]           Priority      1B  0..3
/// [5]           TTL           1B  uint8
/// [6]           HopCount      1B  uint8
/// [7..22]       PacketID     16B  UUIDv7 raw bytes (dashes stripped)
/// [23..30]      CreatedAt     8B  uint64 big-endian (Unix ms)
/// [31..62]      SenderPubKey 32B  Ed25519 public key bytes
/// [63..64]      PayloadLen    2B  uint16 big-endian (N)
/// [65..65+N-1]  Payload       NB  type-specific compact payload
/// [65+N..128+N] Signature    64B  Ed25519 signature over immutable preimage
/// [129+N..]     Trace (opt)   1B count (1..32) + count*4B short relay IDs
/// ```
class BinaryCodec {
  const BinaryCodec._();

  static const int headerSize = 65;
  static const int signatureSize = 64;
  static const int fixedOverhead = headerSize + signatureSize; // 129 bytes
  static const int coordScale = 10000000; // 1e7
  static const int maxTraceEntries = 32;
  static const int maxContactHashes = 16;

  /// Encodes a complete [MeshPacket] into its compact binary wire representation.
  static Uint8List encode(MeshPacket packet) {
    final packetIdBytes = uuidToBytes(packet.packetId);
    final pubKeyBytes = hexToBytes(packet.senderPubKey, expectedLength: 32);
    final sigBytes = hexToBytes(packet.signature, expectedLength: 64);
    final payloadBytes = encodePayload(packet.type, packet.payload);

    final traceBytesList = <Uint8List>[];
    if (packet.trace.isNotEmpty) {
      final count = packet.trace.length > maxTraceEntries
          ? maxTraceEntries
          : packet.trace.length;
      for (var i = 0; i < count; i++) {
        traceBytesList.add(hexToBytes(packet.trace[i], expectedLength: 4));
      }
    }

    final traceSectionLen =
        traceBytesList.isEmpty ? 0 : (1 + traceBytesList.length * 4);
    final totalLength = fixedOverhead + payloadBytes.length + traceSectionLen;
    final buffer = Uint8List(totalLength);
    final view = ByteData.sublistView(buffer);

    var offset = 0;
    buffer[offset++] = kProtocolMagic[0];
    buffer[offset++] = kProtocolMagic[1];
    buffer[offset++] = packet.version & 0xFF;
    buffer[offset++] = packet.type.code & 0xFF;
    buffer[offset++] = packet.priority & 0xFF;
    buffer[offset++] = packet.ttl & 0xFF;
    buffer[offset++] = packet.hopCount & 0xFF;

    buffer.setRange(offset, offset + 16, packetIdBytes);
    offset += 16;

    _writeUint64Be(view, offset, packet.createdAt);
    offset += 8;

    buffer.setRange(offset, offset + 32, pubKeyBytes);
    offset += 32;

    view.setUint16(offset, payloadBytes.length, Endian.big);
    offset += 2;

    buffer.setRange(offset, offset + payloadBytes.length, payloadBytes);
    offset += payloadBytes.length;

    buffer.setRange(offset, offset + 64, sigBytes);
    offset += 64;

    if (traceBytesList.isNotEmpty) {
      buffer[offset++] = traceBytesList.length;
      for (final shortId in traceBytesList) {
        buffer.setRange(offset, offset + 4, shortId);
        offset += 4;
      }
    }

    return buffer;
  }

  /// Decodes a binary CNW frame back into a [MeshPacket].
  static MeshPacket decode(Uint8List bytes) {
    if (bytes.length < fixedOverhead) {
      throw FormatException(
        'Packet too short: ${bytes.length} bytes (minimum $fixedOverhead)',
      );
    }

    if (bytes[0] != kProtocolMagic[0] || bytes[1] != kProtocolMagic[1]) {
      throw const FormatException('Invalid CNW magic bytes (expected "CM")');
    }

    final version = bytes[2];
    if (version != kProtocolVersion) {
      throw FormatException('Unsupported CNW protocol version: $version');
    }

    final type = PacketType.fromCode(bytes[3]);
    final priority = bytes[4];
    final ttl = bytes[5];
    final hopCount = bytes[6];

    final view = ByteData.sublistView(bytes);
    final packetId = bytesToUuid(Uint8List.sublistView(bytes, 7, 23));
    final createdAt = _readUint64Be(view, 23);
    final senderPubKey = bytesToHex(Uint8List.sublistView(bytes, 31, 63));
    final payloadLen = view.getUint16(63, Endian.big);

    final coreEnd = fixedOverhead + payloadLen;
    if (bytes.length < coreEnd) {
      throw FormatException(
        'Truncated CNW packet: got ${bytes.length}, need at least $coreEnd',
      );
    }

    final payloadSlice = Uint8List.sublistView(bytes, 65, 65 + payloadLen);
    final payload = decodePayload(type, payloadSlice);

    final sigSlice = Uint8List.sublistView(bytes, 65 + payloadLen, coreEnd);
    final signature = bytesToHex(sigSlice);

    final trace = <String>[];
    if (bytes.length > coreEnd) {
      final traceCount = bytes[coreEnd];
      if (traceCount == 0 || traceCount > maxTraceEntries) {
        throw FormatException('Invalid trace count: $traceCount');
      }
      final expectedEnd = coreEnd + 1 + traceCount * 4;
      if (bytes.length != expectedEnd) {
        throw FormatException(
          'Trace length mismatch: got ${bytes.length}, expected $expectedEnd',
        );
      }
      var offset = coreEnd + 1;
      for (var i = 0; i < traceCount; i++) {
        trace.add(bytesToHex(Uint8List.sublistView(bytes, offset, offset + 4)));
        offset += 4;
      }
    }

    return MeshPacket(
      version: version,
      packetId: packetId,
      type: type,
      priority: priority,
      ttl: ttl,
      hopCount: hopCount,
      createdAt: createdAt,
      senderPubKey: senderPubKey,
      payload: payload,
      signature: signature,
      trace: trace,
    );
  }

  /// Builds the canonical immutable Ed25519 signing preimage (`61 + N` bytes):
  /// `version(1B) || type(1B) || priority(1B) || packetId(16B) || createdAt(8B uint64 BE) || senderPubKey(32B) || payloadLen(2B uint16 BE) || payload(N B)`.
  ///
  /// Excludes mutable routing fields (`ttl`, `hopCount`, `trace`).
  static Uint8List encodeSigningPayload(MeshPacket packet) {
    final packetIdBytes = uuidToBytes(packet.packetId);
    final pubKeyBytes = hexToBytes(packet.senderPubKey, expectedLength: 32);
    final payloadBytes = encodePayload(packet.type, packet.payload);

    final out = Uint8List(61 + payloadBytes.length);
    final view = ByteData.sublistView(out);
    var offset = 0;

    out[offset++] = packet.version & 0xFF;
    out[offset++] = packet.type.code & 0xFF;
    out[offset++] = packet.priority & 0xFF;

    out.setRange(offset, offset + 16, packetIdBytes);
    offset += 16;

    _writeUint64Be(view, offset, packet.createdAt);
    offset += 8;

    out.setRange(offset, offset + 32, pubKeyBytes);
    offset += 32;

    view.setUint16(offset, payloadBytes.length, Endian.big);
    offset += 2;

    out.setRange(offset, offset + payloadBytes.length, payloadBytes);
    return out;
  }

  /// Encodes a typed [MeshPayload] into compact wire bytes.
  static Uint8List encodePayload(PacketType type, MeshPayload payload) {
    return switch (type) {
      PacketType.sos => _encodeSos(payload as SosPayload),
      PacketType.safe => _encodeSafe(payload as SafePayload),
      PacketType.ack => _encodeAck(payload as AckPayload),
      PacketType.beacon => _encodeBeacon(payload as BeaconPayload),
      PacketType.control => _encodeControl(payload as ControlPayload),
    };
  }

  /// Decodes compact payload bytes according to [type].
  static MeshPayload decodePayload(PacketType type, Uint8List bytes) {
    return switch (type) {
      PacketType.sos => _decodeSos(bytes),
      PacketType.safe => _decodeSafe(bytes),
      PacketType.ack => _decodeAck(bytes),
      PacketType.beacon => _decodeBeacon(bytes),
      PacketType.control => _decodeControl(bytes),
    };
  }

  // SOS (0x01):
  // flags(1B) [0x01=peopleCount, 0x02=note, 0x04=contactHashes]
  // | lat(4B int32 BE) | lng(4B int32 BE) | accuracyM(2B uint16 BE)
  // | batteryPct(1B) | urgency(1B: 1..3)
  // | [if 0x01] peopleCount(1B)
  // | [if 0x02] noteLen(1B) + noteUTF8
  // | [if 0x04] contactCount(1B) + contactCount*8B
  static Uint8List _encodeSos(SosPayload p) {
    final hasPeople = p.peopleCount != null;
    final noteBytes = _encodeTruncatedUtf8(p.note, kMaxNoteBytes);
    final hasNote = noteBytes.isNotEmpty;
    final clampedContacts = p.contactHashes.length > maxContactHashes
        ? p.contactHashes.sublist(0, maxContactHashes)
        : p.contactHashes;
    final hashBytesList = clampedContacts
        .map((String h) => hexToBytes(h, expectedLength: 8))
        .toList();
    final hasContacts = hashBytesList.isNotEmpty;

    var flags = 0;
    if (hasPeople) flags |= 0x01;
    if (hasNote) flags |= 0x02;
    if (hasContacts) flags |= 0x04;
    if (p.isTest) flags |= 0x08;

    final totalLen = 1 +
        4 +
        4 +
        2 +
        1 +
        1 +
        (hasPeople ? 1 : 0) +
        (hasNote ? 1 + noteBytes.length : 0) +
        (hasContacts ? 1 + hashBytesList.length * 8 : 0);

    final out = Uint8List(totalLen);
    final view = ByteData.sublistView(out);
    var offset = 0;

    out[offset++] = flags;
    view.setInt32(offset, (p.lat * coordScale).round(), Endian.big);
    offset += 4;
    view.setInt32(offset, (p.lng * coordScale).round(), Endian.big);
    offset += 4;
    view.setUint16(offset, p.accuracyM.clamp(0, 65535), Endian.big);
    offset += 2;
    out[offset++] = p.batteryPct.clamp(0, 100);
    out[offset++] = p.urgency.clamp(1, 3);

    if (hasPeople) {
      out[offset++] = p.peopleCount!.clamp(0, 255);
    }
    if (hasNote) {
      out[offset++] = noteBytes.length;
      out.setRange(offset, offset + noteBytes.length, noteBytes);
      offset += noteBytes.length;
    }
    if (hasContacts) {
      out[offset++] = hashBytesList.length;
      for (final hash in hashBytesList) {
        out.setRange(offset, offset + 8, hash);
        offset += 8;
      }
    }
    return out;
  }

  static SosPayload _decodeSos(Uint8List bytes) {
    if (bytes.length < 13) {
      throw FormatException('Truncated SOS payload (${bytes.length} bytes)');
    }
    final view = ByteData.sublistView(bytes);
    var offset = 0;

    final flags = bytes[offset++];
    final lat = view.getInt32(offset, Endian.big) / coordScale;
    offset += 4;
    final lng = view.getInt32(offset, Endian.big) / coordScale;
    offset += 4;
    final accuracyM = view.getUint16(offset, Endian.big);
    offset += 2;
    final batteryPct = bytes[offset++];
    final urgency = bytes[offset++];

    int? peopleCount;
    if ((flags & 0x01) != 0) {
      if (offset >= bytes.length) {
        throw const FormatException('Truncated SOS peopleCount');
      }
      peopleCount = bytes[offset++];
    }

    String? note;
    if ((flags & 0x02) != 0) {
      if (offset >= bytes.length) {
        throw const FormatException('Truncated SOS noteLen');
      }
      final noteLen = bytes[offset++];
      if (offset + noteLen > bytes.length) {
        throw const FormatException('Truncated SOS note bytes');
      }
      note = utf8.decode(Uint8List.sublistView(bytes, offset, offset + noteLen));
      offset += noteLen;
    }

    final hashes = <String>[];
    if ((flags & 0x04) != 0) {
      if (offset >= bytes.length) {
        throw const FormatException('Truncated SOS contactCount');
      }
      final contactCount = bytes[offset++];
      if (offset + contactCount * 8 > bytes.length) {
        throw const FormatException('Truncated SOS contact hashes');
      }
      for (var i = 0; i < contactCount; i++) {
        hashes.add(bytesToHex(Uint8List.sublistView(bytes, offset, offset + 8)));
        offset += 8;
      }
    }

    if (offset != bytes.length) {
      throw FormatException(
        'Trailing bytes in SOS payload: consumed $offset of ${bytes.length}',
      );
    }

    return SosPayload(
      lat: lat,
      lng: lng,
      accuracyM: accuracyM,
      batteryPct: batteryPct,
      urgency: urgency,
      peopleCount: peopleCount,
      note: note,
      contactHashes: hashes,
      isTest: (flags & 0x08) != 0,
    );
  }

  // SAFE (0x02):
  // flags(1B) [0x01=lat+lng, 0x02=accuracyM, 0x04=note]
  // | batteryPct(1B)
  // | [if 0x01] lat(4B) + lng(4B)
  // | [if 0x02] accuracyM(2B)
  // | [if 0x04] noteLen(1B) + noteUTF8
  // | contactCount(1B) + contactCount*8B (always present)
  static Uint8List _encodeSafe(SafePayload p) {
    final hasLoc = p.lat != null && p.lng != null;
    final hasAcc = p.accuracyM != null;
    final noteBytes = _encodeTruncatedUtf8(p.note, kMaxNoteBytes);
    final hasNote = noteBytes.isNotEmpty;
    final clampedContacts = p.contactHashes.length > maxContactHashes
        ? p.contactHashes.sublist(0, maxContactHashes)
        : p.contactHashes;
    final hashBytesList = clampedContacts
        .map((String h) => hexToBytes(h, expectedLength: 8))
        .toList();

    var flags = 0;
    if (hasLoc) flags |= 0x01;
    if (hasAcc) flags |= 0x02;
    if (hasNote) flags |= 0x04;

    final totalLen = 1 +
        1 +
        (hasLoc ? 8 : 0) +
        (hasAcc ? 2 : 0) +
        (hasNote ? 1 + noteBytes.length : 0) +
        1 +
        hashBytesList.length * 8;

    final out = Uint8List(totalLen);
    final view = ByteData.sublistView(out);
    var offset = 0;

    out[offset++] = flags;
    out[offset++] = p.batteryPct.clamp(0, 100);
    if (hasLoc) {
      view.setInt32(offset, (p.lat! * coordScale).round(), Endian.big);
      offset += 4;
      view.setInt32(offset, (p.lng! * coordScale).round(), Endian.big);
      offset += 4;
    }
    if (hasAcc) {
      view.setUint16(offset, p.accuracyM!.clamp(0, 65535), Endian.big);
      offset += 2;
    }
    if (hasNote) {
      out[offset++] = noteBytes.length;
      out.setRange(offset, offset + noteBytes.length, noteBytes);
      offset += noteBytes.length;
    }
    out[offset++] = hashBytesList.length;
    for (final hash in hashBytesList) {
      out.setRange(offset, offset + 8, hash);
      offset += 8;
    }
    return out;
  }

  static SafePayload _decodeSafe(Uint8List bytes) {
    if (bytes.length < 3) {
      throw FormatException('Truncated SAFE payload (${bytes.length} bytes)');
    }
    final view = ByteData.sublistView(bytes);
    var offset = 0;

    final flags = bytes[offset++];
    final batteryPct = bytes[offset++];

    double? lat;
    double? lng;
    if ((flags & 0x01) != 0) {
      if (offset + 8 > bytes.length) {
        throw const FormatException('Truncated SAFE coordinates');
      }
      lat = view.getInt32(offset, Endian.big) / coordScale;
      offset += 4;
      lng = view.getInt32(offset, Endian.big) / coordScale;
      offset += 4;
    }

    int? accuracyM;
    if ((flags & 0x02) != 0) {
      if (offset + 2 > bytes.length) {
        throw const FormatException('Truncated SAFE accuracyM');
      }
      accuracyM = view.getUint16(offset, Endian.big);
      offset += 2;
    }

    String? note;
    if ((flags & 0x04) != 0) {
      if (offset >= bytes.length) {
        throw const FormatException('Truncated SAFE noteLen');
      }
      final noteLen = bytes[offset++];
      if (offset + noteLen > bytes.length) {
        throw const FormatException('Truncated SAFE note bytes');
      }
      note = utf8.decode(Uint8List.sublistView(bytes, offset, offset + noteLen));
      offset += noteLen;
    }

    if (offset >= bytes.length) {
      throw const FormatException('Truncated SAFE contactCount');
    }
    final contactCount = bytes[offset++];
    if (offset + contactCount * 8 != bytes.length) {
      throw const FormatException('Malformed SAFE contact hashes length');
    }

    final hashes = <String>[];
    for (var i = 0; i < contactCount; i++) {
      hashes.add(bytesToHex(Uint8List.sublistView(bytes, offset, offset + 8)));
      offset += 8;
    }

    return SafePayload(
      lat: lat,
      lng: lng,
      accuracyM: accuracyM,
      batteryPct: batteryPct,
      note: note,
      contactHashes: hashes,
    );
  }

  // ACK (0x03):
  // ackPacketId(16B UUID) | receivedAt(8B uint64 BE) | gatewayIdLen(1B, 1..64) | gatewayIdUTF8
  static Uint8List _encodeAck(AckPayload p) {
    final ackIdBytes = uuidToBytes(p.ackPacketId);
    final gwBytes = _encodeTruncatedUtf8(p.gatewayId, 64);
    if (gwBytes.isEmpty) {
      throw const FormatException('ACK gatewayId cannot be empty');
    }

    final out = Uint8List(16 + 8 + 1 + gwBytes.length);
    final view = ByteData.sublistView(out);
    var offset = 0;

    out.setRange(offset, offset + 16, ackIdBytes);
    offset += 16;

    _writeUint64Be(view, offset, p.receivedAt);
    offset += 8;

    out[offset++] = gwBytes.length;
    out.setRange(offset, offset + gwBytes.length, gwBytes);
    return out;
  }

  static AckPayload _decodeAck(Uint8List bytes) {
    if (bytes.length < 26) {
      throw FormatException('Truncated ACK payload (${bytes.length} bytes)');
    }
    final view = ByteData.sublistView(bytes);
    var offset = 0;

    final ackPacketId = bytesToUuid(Uint8List.sublistView(bytes, offset, 16));
    offset += 16;
    final receivedAt = _readUint64Be(view, offset);
    offset += 8;
    final gwLen = bytes[offset++];
    if (gwLen == 0 || gwLen > 64 || offset + gwLen != bytes.length) {
      throw const FormatException('Malformed ACK gatewayId length');
    }
    final gatewayId =
        utf8.decode(Uint8List.sublistView(bytes, offset, offset + gwLen));

    return AckPayload(
      ackPacketId: ackPacketId,
      gatewayId: gatewayId,
      receivedAt: receivedAt,
    );
  }

  // BEACON (0x04):
  // flags(1B) [0x01=summaryHash, 0x02=lat+lng]
  // | batteryPct(1B)
  // | transportMask(1B: 0x01=BLE, 0x02=WFD, 0x04=GW)
  // | [if 0x01] summaryHash(8B)
  // | [if 0x02] lat(4B) + lng(4B)
  static Uint8List _encodeBeacon(BeaconPayload p) {
    final hasSummary = p.summaryHash != null && p.summaryHash!.isNotEmpty;
    final hasLoc = p.lat != null && p.lng != null;
    final summaryBytes = hasSummary
        ? hexToBytes(p.summaryHash!, expectedLength: 8)
        : null;

    var flags = 0;
    if (hasSummary) flags |= 0x01;
    if (hasLoc) flags |= 0x02;
    if (p.sirenActive) flags |= 0x04;

    final totalLen = 3 + (hasSummary ? 8 : 0) + (hasLoc ? 8 : 0);
    final out = Uint8List(totalLen);
    final view = ByteData.sublistView(out);
    var offset = 0;

    out[offset++] = flags;
    out[offset++] = p.batteryPct.clamp(0, 100);
    out[offset++] = p.transportMask;

    if (summaryBytes != null) {
      out.setRange(offset, offset + 8, summaryBytes);
      offset += 8;
    }
    if (hasLoc) {
      view.setInt32(offset, (p.lat! * coordScale).round(), Endian.big);
      offset += 4;
      view.setInt32(offset, (p.lng! * coordScale).round(), Endian.big);
      offset += 4;
    }
    return out;
  }

  static BeaconPayload _decodeBeacon(Uint8List bytes) {
    if (bytes.length < 3) {
      throw FormatException('Truncated BEACON payload (${bytes.length} bytes)');
    }
    final view = ByteData.sublistView(bytes);
    var offset = 0;

    final flags = bytes[offset++];
    final batteryPct = bytes[offset++];
    final transportMask = bytes[offset++];

    String? summaryHash;
    if ((flags & 0x01) != 0) {
      if (offset + 8 > bytes.length) {
        throw const FormatException('Truncated BEACON summaryHash');
      }
      summaryHash =
          bytesToHex(Uint8List.sublistView(bytes, offset, offset + 8));
      offset += 8;
    }

    double? lat;
    double? lng;
    if ((flags & 0x02) != 0) {
      if (offset + 8 > bytes.length) {
        throw const FormatException('Truncated BEACON coordinates');
      }
      lat = view.getInt32(offset, Endian.big) / coordScale;
      offset += 4;
      lng = view.getInt32(offset, Endian.big) / coordScale;
      offset += 4;
    }

    if (offset != bytes.length) {
      throw FormatException(
        'Trailing bytes in BEACON payload: consumed $offset of ${bytes.length}',
      );
    }

    return BeaconPayload(
      batteryPct: batteryPct,
      supportsBle: (transportMask & 0x01) != 0,
      supportsWifiDirect: (transportMask & 0x02) != 0,
      hasInternet: (transportMask & 0x04) != 0,
      summaryHash: summaryHash,
      lat: lat,
      lng: lng,
      sirenActive: (flags & 0x04) != 0,
    );
  }

  // CONTROL (0x05):
  // durationSec(2B uint16 BE) | commandLen(1B, 1..64) | commandUTF8
  static Uint8List _encodeControl(ControlPayload p) {
    final cmdBytes = _encodeTruncatedUtf8(p.command, 64);
    if (cmdBytes.isEmpty) {
      throw const FormatException('CONTROL command cannot be empty');
    }
    final out = Uint8List(2 + 1 + cmdBytes.length);
    final view = ByteData.sublistView(out);
    view.setUint16(0, p.durationSec.clamp(0, 65535), Endian.big);
    out[2] = cmdBytes.length;
    out.setRange(3, 3 + cmdBytes.length, cmdBytes);
    return out;
  }

  static ControlPayload _decodeControl(Uint8List bytes) {
    if (bytes.length < 4) {
      throw FormatException('Truncated CONTROL payload (${bytes.length} bytes)');
    }
    final view = ByteData.sublistView(bytes);
    final durationSec = view.getUint16(0, Endian.big);
    final cmdLen = bytes[2];
    if (cmdLen == 0 || cmdLen > 64 || 3 + cmdLen != bytes.length) {
      throw const FormatException('Malformed CONTROL command length');
    }
    final command =
        utf8.decode(Uint8List.sublistView(bytes, 3, 3 + cmdLen));
    return ControlPayload(
      command: command,
      durationSec: durationSec,
    );
  }

  /// Truncates UTF-8 string cleanly at valid code-point boundaries up to [maxBytes].
  static Uint8List _encodeTruncatedUtf8(String? value, int maxBytes) {
    if (value == null || value.isEmpty) return Uint8List(0);
    final full = utf8.encode(value);
    if (full.length <= maxBytes) return Uint8List.fromList(full);

    var end = maxBytes;
    while (end > 0 && (full[end] & 0xC0) == 0x80) {
      end--;
    }
    return Uint8List.fromList(full.sublist(0, end));
  }

  /// Converts a standard UUID string (`xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx`) to 16 bytes.
  static Uint8List uuidToBytes(String uuid) {
    final hex = uuid.replaceAll('-', '').toLowerCase();
    return hexToBytes(hex, expectedLength: 16);
  }

  /// Converts 16 raw bytes into standard lowercase hyphenated UUID string.
  static String bytesToUuid(Uint8List bytes) {
    if (bytes.length != 16) {
      throw FormatException('UUID must be 16 bytes, got ${bytes.length}');
    }
    final h = bytesToHex(bytes);
    return '${h.substring(0, 8)}-${h.substring(8, 12)}-'
        '${h.substring(12, 16)}-${h.substring(16, 20)}-${h.substring(20, 32)}';
  }

  /// Converts hex string into [Uint8List].
  static Uint8List hexToBytes(String hex, {int? expectedLength}) {
    final clean = hex.trim();
    if (clean.length.isOdd) {
      throw FormatException('Hex string must have even length: ${clean.length}');
    }
    final byteLen = clean.length ~/ 2;
    if (expectedLength != null && byteLen != expectedLength) {
      throw FormatException(
        'Expected $expectedLength bytes, got $byteLen',
      );
    }
    final out = Uint8List(byteLen);
    for (var i = 0; i < byteLen; i++) {
      out[i] = int.parse(clean.substring(i * 2, i * 2 + 2), radix: 16);
    }
    return out;
  }

  /// Converts raw bytes into a lowercase hex string.
  static String bytesToHex(List<int> bytes) {
    final sb = StringBuffer();
    for (final b in bytes) {
      sb.write(b.toRadixString(16).padLeft(2, '0'));
    }
    return sb.toString();
  }

  static void _writeUint64Be(ByteData view, int offset, int value) {
    final high = (value ~/ 0x100000000) & 0xFFFFFFFF;
    final low = value & 0xFFFFFFFF;
    view.setUint32(offset, high, Endian.big);
    view.setUint32(offset + 4, low, Endian.big);
  }

  static int _readUint64Be(ByteData view, int offset) {
    final high = view.getUint32(offset, Endian.big);
    final low = view.getUint32(offset + 4, Endian.big);
    return (high * 0x100000000) + low;
  }
}
