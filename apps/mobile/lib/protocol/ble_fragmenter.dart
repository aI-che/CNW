import 'dart:typed_data';

/// BLE MTU fragmentation & reassembly per `PROTOCOL.md` §5.
///
/// Frame layout (3-byte header + chunk payload):
/// `[msgShortId (1B) | fragIndex (1B) | fragTotal (1B) | chunkData (N bytes)]`
///
/// - When BLE GATT MTU negotiation (`requestMtu(247)`) succeeds, `mtuPayload`
///   is >= 244 bytes and a <= 220B packet fits in a single fragment (`fragTotal = 1`).
/// - On legacy BLE 4.2 links (default MTU 23 -> 20-byte ATT payload), each
///   fragment carries up to `20 - 3 = 17` bytes of payload data.
class BleFragmenter {
  BleFragmenter({
    this.reassemblyTimeoutMs = 30000,
    int Function()? nowMs,
  }) : _nowMs = nowMs ?? (() => DateTime.now().millisecondsSinceEpoch);

  static const int headerSize = 3;
  static const int defaultBle42Payload = 20;
  static const int negotiatedMtuPayload = 244;

  final int reassemblyTimeoutMs;
  final int Function() _nowMs;

  int _nextMsgShortId = 0;
  final Map<String, _ReassemblyBuffer> _buffers = <String, _ReassemblyBuffer>{};

  /// Splits [payload] into MTU-sized BLE fragments with 3-byte headers.
  ///
  /// [maxChunkBytes] is the maximum ATT write payload size (i.e. `mtu - 3`),
  /// must be at least 4 bytes (`headerSize + 1`).
  List<Uint8List> fragment(
    Uint8List payload, {
    int maxChunkBytes = defaultBle42Payload,
    int? msgShortId,
  }) {
    if (maxChunkBytes <= headerSize) {
      throw ArgumentError.value(
        maxChunkBytes,
        'maxChunkBytes',
        'Must be greater than $headerSize',
      );
    }
    if (payload.isEmpty) {
      throw ArgumentError('Cannot fragment empty payload');
    }

    final dataPerFrag = maxChunkBytes - headerSize;
    final totalFrags = (payload.length + dataPerFrag - 1) ~/ dataPerFrag;
    if (totalFrags > 255) {
      throw RangeError(
        'Payload of ${payload.length} bytes requires $totalFrags fragments (max 255)',
      );
    }

    final shortId = (msgShortId ?? _allocateShortId()) & 0xFF;
    final fragments = <Uint8List>[];

    for (var i = 0; i < totalFrags; i++) {
      final start = i * dataPerFrag;
      final end = (start + dataPerFrag > payload.length)
          ? payload.length
          : start + dataPerFrag;
      final chunkLen = end - start;
      final frame = Uint8List(headerSize + chunkLen);
      frame[0] = shortId;
      frame[1] = i;
      frame[2] = totalFrags;
      frame.setRange(headerSize, headerSize + chunkLen, payload, start);
      fragments.add(frame);
    }

    return fragments;
  }

  /// Feeds an incoming BLE fragment from [peerId] into the reassembly engine.
  ///
  /// Returns the complete reassembled [Uint8List] once all fragments have
  /// arrived, or `null` if more fragments are still pending or the frame is invalid.
  Uint8List? receiveFragment(String peerId, Uint8List frame) {
    if (frame.length <= headerSize) {
      return null;
    }

    final now = _nowMs();
    pruneExpired(nowMs: now);

    final msgShortId = frame[0];
    final fragIndex = frame[1];
    final fragTotal = frame[2];

    if (fragTotal == 0 || fragIndex >= fragTotal) {
      return null;
    }

    final data = Uint8List.sublistView(frame, headerSize);

    // Fast path: single-fragment packet (negotiated MTU >= 247).
    if (fragTotal == 1) {
      return Uint8List.fromList(data);
    }

    final key = '$peerId:$msgShortId:$fragTotal';
    final buffer = _buffers.putIfAbsent(
      key,
      () => _ReassemblyBuffer(
        fragTotal: fragTotal,
        createdAtMs: now,
      ),
    );

    buffer.chunks[fragIndex] = Uint8List.fromList(data);
    buffer.lastUpdatedMs = now;

    if (!buffer.isComplete) {
      return null;
    }

    _buffers.remove(key);
    return buffer.assemble();
  }

  /// Drops incomplete reassembly buffers older than [reassemblyTimeoutMs].
  int pruneExpired({int? nowMs}) {
    final now = nowMs ?? _nowMs();
    final expired = <String>[];
    for (final entry in _buffers.entries) {
      if (now - entry.value.lastUpdatedMs > reassemblyTimeoutMs) {
        expired.add(entry.key);
      }
    }
    for (final key in expired) {
      _buffers.remove(key);
    }
    return expired.length;
  }

  int get pendingAssemblies => _buffers.length;

  void clear() => _buffers.clear();

  int _allocateShortId() {
    final id = _nextMsgShortId;
    _nextMsgShortId = (_nextMsgShortId + 1) & 0xFF;
    return id;
  }
}

class _ReassemblyBuffer {
  _ReassemblyBuffer({
    required this.fragTotal,
    required this.createdAtMs,
  }) : lastUpdatedMs = createdAtMs;

  final int fragTotal;
  final int createdAtMs;
  int lastUpdatedMs;
  final Map<int, Uint8List> chunks = <int, Uint8List>{};

  bool get isComplete => chunks.length == fragTotal;

  Uint8List assemble() {
    var totalLen = 0;
    for (var i = 0; i < fragTotal; i++) {
      totalLen += chunks[i]!.length;
    }
    final result = Uint8List(totalLen);
    var offset = 0;
    for (var i = 0; i < fragTotal; i++) {
      final chunk = chunks[i]!;
      result.setRange(offset, offset + chunk.length, chunk);
      offset += chunk.length;
    }
    return result;
  }
}
