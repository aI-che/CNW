import 'dart:convert';

import 'package:sqflite/sqflite.dart';

import '../protocol/packet.dart';

/// Emergency contact saved locally by the user.
///
/// Only [contactHash] (8-byte salted SHA-256 prefix) is ever transmitted over
/// the mesh network (`SECURITY.md` §2). Raw phone numbers stay strictly local.
class EmergencyContact {
  const EmergencyContact({
    required this.id,
    required this.name,
    required this.phoneNumber,
    required this.contactHash,
    required this.createdAtMs,
  });

  final String id;
  final String name;
  final String phoneNumber;
  final String contactHash;
  final int createdAtMs;

  /// Masks phone number for safe display (e.g. `+90 532 *** ** 89`).
  String get maskedPhone {
    final cleaned = phoneNumber.replaceAll(RegExp(r'\s+'), '');
    if (cleaned.length <= 4) return '****';
    final prefix = cleaned.substring(0, cleaned.length > 6 ? 4 : 2);
    final suffix = cleaned.substring(cleaned.length - 2);
    return '$prefix •••• $suffix';
  }

  Map<String, dynamic> toRow() {
    return <String, dynamic>{
      'id': id,
      'name': name,
      'phone_number': phoneNumber,
      'contact_hash': contactHash,
      'created_at_ms': createdAtMs,
    };
  }

  factory EmergencyContact.fromRow(Map<String, dynamic> row) {
    return EmergencyContact(
      id: row['id'] as String,
      name: row['name'] as String,
      phoneNumber: row['phone_number'] as String,
      contactHash: row['contact_hash'] as String,
      createdAtMs: (row['created_at_ms'] as num).toInt(),
    );
  }
}

/// Stored packet record with Store-Carry-Forward & Gateway sync metadata.
class StoredPacketRecord {
  const StoredPacketRecord({
    required this.packet,
    required this.isLocalOrigin,
    required this.receivedAtMs,
    this.uploadedAtMs,
    this.ackReceivedAtMs,
    this.ackGatewayId,
  });

  final MeshPacket packet;
  final bool isLocalOrigin;
  final int receivedAtMs;
  final int? uploadedAtMs;
  final int? ackReceivedAtMs;
  final String? ackGatewayId;

  bool get isUploaded => uploadedAtMs != null;
  bool get isAcknowledged => ackReceivedAtMs != null;

  StoredPacketRecord copyWith({
    MeshPacket? packet,
    int? uploadedAtMs,
    int? ackReceivedAtMs,
    String? ackGatewayId,
  }) {
    return StoredPacketRecord(
      packet: packet ?? this.packet,
      isLocalOrigin: isLocalOrigin,
      receivedAtMs: receivedAtMs,
      uploadedAtMs: uploadedAtMs ?? this.uploadedAtMs,
      ackReceivedAtMs: ackReceivedAtMs ?? this.ackReceivedAtMs,
      ackGatewayId: ackGatewayId ?? this.ackGatewayId,
    );
  }
}

/// Abstract persistence layer for Store-Carry-Forward packets and contacts.
abstract class LocalPacketStore {
  Future<void> initialize();

  /// Persists [packet] if it does not already exist in the local store.
  ///
  /// Returns `true` if the packet is newly inserted (`isNewPacket`), or
  /// `false` if it was already processed and stored previously.
  Future<bool> savePacket(
    MeshPacket packet, {
    required bool isLocalOrigin,
    int? receivedAtMs,
  });

  Future<List<StoredPacketRecord>> getPendingGatewayUploads({int limit = 50});

  Future<List<StoredPacketRecord>> getAllPackets({int limit = 200});

  Future<StoredPacketRecord?> getPacketById(String packetId);

  Future<void> markUploaded(List<String> packetIds, {int? uploadedAtMs});

  Future<void> markAcknowledged(
    String packetId, {
    required String gatewayId,
    required int receivedAtMs,
  });

  /// Deletes third-party relayed packets older than 48 hours (`SECURITY.md` §3.2).
  Future<int> purgeExpiredRelayedPackets({
    int? nowMs,
    int maxAgeMs = 48 * 60 * 60 * 1000,
  });

  Future<List<EmergencyContact>> getContacts();

  Future<void> saveContact(EmergencyContact contact);

  Future<void> deleteContact(String contactId);

  Future<void> close();
}

/// Persistent SQLite implementation backed by `sqflite`.
///
/// Guarantees queued Store-Carry-Forward packets survive device restarts
/// (`PRD.md` NFR: Dayanıklılık).
class SqliteLocalPacketStore implements LocalPacketStore {
  SqliteLocalPacketStore({
    this.dbFileName = 'cnw_mesh.db',
  });

  final String dbFileName;
  Database? _db;

  @override
  Future<void> initialize() async {
    if (_db != null) return;
    final dbDir = await getDatabasesPath();
    final path = '$dbDir/$dbFileName';
    _db = await openDatabase(
      path,
      version: 1,
      onCreate: (Database db, int version) async {
        await db.execute('''
          CREATE TABLE packets (
            packet_id TEXT PRIMARY KEY,
            type TEXT NOT NULL,
            priority INTEGER NOT NULL,
            ttl INTEGER NOT NULL,
            hop_count INTEGER NOT NULL,
            created_at_ms INTEGER NOT NULL,
            received_at_ms INTEGER NOT NULL,
            is_local_origin INTEGER NOT NULL DEFAULT 0,
            uploaded_at_ms INTEGER,
            ack_received_at_ms INTEGER,
            ack_gateway_id TEXT,
            packet_json TEXT NOT NULL
          )
        ''');
        await db.execute(
          'CREATE INDEX idx_packets_upload ON packets (uploaded_at_ms, priority, created_at_ms)',
        );
        await db.execute('''
          CREATE TABLE contacts (
            id TEXT PRIMARY KEY,
            name TEXT NOT NULL,
            phone_number TEXT NOT NULL,
            contact_hash TEXT NOT NULL,
            created_at_ms INTEGER NOT NULL
          )
        ''');
      },
    );
  }

  Database get _database {
    final db = _db;
    if (db == null) {
      throw StateError('SqliteLocalPacketStore.initialize() must be called first');
    }
    return db;
  }

  @override
  Future<bool> savePacket(
    MeshPacket packet, {
    required bool isLocalOrigin,
    int? receivedAtMs,
  }) async {
    final now = receivedAtMs ?? DateTime.now().millisecondsSinceEpoch;
    final rowId = await _database.insert(
      'packets',
      <String, dynamic>{
        'packet_id': packet.packetId,
        'type': packet.type.wireName,
        'priority': packet.priority,
        'ttl': packet.ttl,
        'hop_count': packet.hopCount,
        'created_at_ms': packet.createdAt,
        'received_at_ms': now,
        'is_local_origin': isLocalOrigin ? 1 : 0,
        'packet_json': jsonEncode(packet.toJson()),
      },
      conflictAlgorithm: ConflictAlgorithm.ignore,
    );
    return rowId > 0;
  }

  @override
  Future<List<StoredPacketRecord>> getPendingGatewayUploads({
    int limit = 50,
  }) async {
    final rows = await _database.query(
      'packets',
      where: "uploaded_at_ms IS NULL AND type IN ('SOS', 'SAFE', 'ACK')",
      orderBy: 'priority ASC, hop_count ASC, created_at_ms DESC',
      limit: limit,
    );
    return rows.map(_rowToRecord).toList();
  }

  @override
  Future<List<StoredPacketRecord>> getAllPackets({int limit = 200}) async {
    final rows = await _database.query(
      'packets',
      orderBy: 'priority ASC, received_at_ms DESC',
      limit: limit,
    );
    return rows.map(_rowToRecord).toList();
  }

  @override
  Future<StoredPacketRecord?> getPacketById(String packetId) async {
    final rows = await _database.query(
      'packets',
      where: 'packet_id = ?',
      whereArgs: <Object>[packetId],
      limit: 1,
    );
    if (rows.isEmpty) return null;
    return _rowToRecord(rows.first);
  }

  @override
  Future<void> markUploaded(
    List<String> packetIds, {
    int? uploadedAtMs,
  }) async {
    if (packetIds.isEmpty) return;
    final now = uploadedAtMs ?? DateTime.now().millisecondsSinceEpoch;
    final batch = _database.batch();
    for (final id in packetIds) {
      batch.update(
        'packets',
        <String, dynamic>{'uploaded_at_ms': now},
        where: 'packet_id = ?',
        whereArgs: <Object>[id],
      );
    }
    await batch.commit(noResult: true);
  }

  @override
  Future<void> markAcknowledged(
    String packetId, {
    required String gatewayId,
    required int receivedAtMs,
  }) async {
    await _database.update(
      'packets',
      <String, dynamic>{
        'ack_received_at_ms': receivedAtMs,
        'ack_gateway_id': gatewayId,
      },
      where: 'packet_id = ?',
      whereArgs: <Object>[packetId],
    );
  }

  @override
  Future<int> purgeExpiredRelayedPackets({
    int? nowMs,
    int maxAgeMs = 48 * 60 * 60 * 1000,
  }) async {
    final cutoff = (nowMs ?? DateTime.now().millisecondsSinceEpoch) - maxAgeMs;
    return _database.delete(
      'packets',
      where: 'is_local_origin = 0 AND received_at_ms < ?',
      whereArgs: <Object>[cutoff],
    );
  }

  @override
  Future<List<EmergencyContact>> getContacts() async {
    final rows = await _database.query(
      'contacts',
      orderBy: 'created_at_ms ASC',
    );
    return rows.map(EmergencyContact.fromRow).toList();
  }

  @override
  Future<void> saveContact(EmergencyContact contact) async {
    await _database.insert(
      'contacts',
      contact.toRow(),
      conflictAlgorithm: ConflictAlgorithm.replace,
    );
  }

  @override
  Future<void> deleteContact(String contactId) async {
    await _database.delete(
      'contacts',
      where: 'id = ?',
      whereArgs: <Object>[contactId],
    );
  }

  @override
  Future<void> close() async {
    await _db?.close();
    _db = null;
  }

  StoredPacketRecord _rowToRecord(Map<String, dynamic> row) {
    final packetMap =
        jsonDecode(row['packet_json'] as String) as Map<String, dynamic>;
    return StoredPacketRecord(
      packet: MeshPacket.fromJson(packetMap),
      isLocalOrigin: (row['is_local_origin'] as num).toInt() == 1,
      receivedAtMs: (row['received_at_ms'] as num).toInt(),
      uploadedAtMs: (row['uploaded_at_ms'] as num?)?.toInt(),
      ackReceivedAtMs: (row['ack_received_at_ms'] as num?)?.toInt(),
      ackGatewayId: row['ack_gateway_id'] as String?,
    );
  }
}

/// In-memory [LocalPacketStore] for unit tests, widget tests, and fallback use.
class InMemoryLocalPacketStore implements LocalPacketStore {
  final Map<String, StoredPacketRecord> _packets =
      <String, StoredPacketRecord>{};
  final Map<String, EmergencyContact> _contacts = <String, EmergencyContact>{};

  @override
  Future<void> initialize() async {}

  @override
  Future<bool> savePacket(
    MeshPacket packet, {
    required bool isLocalOrigin,
    int? receivedAtMs,
  }) async {
    if (_packets.containsKey(packet.packetId)) return false;
    _packets[packet.packetId] = StoredPacketRecord(
      packet: packet,
      isLocalOrigin: isLocalOrigin,
      receivedAtMs: receivedAtMs ?? DateTime.now().millisecondsSinceEpoch,
    );
    return true;
  }

  @override
  Future<List<StoredPacketRecord>> getPendingGatewayUploads({
    int limit = 50,
  }) async {
    final list = _packets.values
        .where(
          (StoredPacketRecord r) =>
              !r.isUploaded &&
              r.packet.type != PacketType.beacon &&
              r.packet.type != PacketType.control,
        )
        .toList()
      ..sort((StoredPacketRecord a, StoredPacketRecord b) {
        final prio = a.packet.priority.compareTo(b.packet.priority);
        if (prio != 0) return prio;
        final hops = a.packet.hopCount.compareTo(b.packet.hopCount);
        if (hops != 0) return hops;
        return b.packet.createdAt.compareTo(a.packet.createdAt);
      });
    return list.length > limit ? list.sublist(0, limit) : list;
  }

  @override
  Future<List<StoredPacketRecord>> getAllPackets({int limit = 200}) async {
    final list = _packets.values.toList()
      ..sort((StoredPacketRecord a, StoredPacketRecord b) {
        final prio = a.packet.priority.compareTo(b.packet.priority);
        if (prio != 0) return prio;
        return b.receivedAtMs.compareTo(a.receivedAtMs);
      });
    return list.length > limit ? list.sublist(0, limit) : list;
  }

  @override
  Future<StoredPacketRecord?> getPacketById(String packetId) async {
    return _packets[packetId];
  }

  @override
  Future<void> markUploaded(
    List<String> packetIds, {
    int? uploadedAtMs,
  }) async {
    final now = uploadedAtMs ?? DateTime.now().millisecondsSinceEpoch;
    for (final id in packetIds) {
      final existing = _packets[id];
      if (existing != null) {
        _packets[id] = existing.copyWith(uploadedAtMs: now);
      }
    }
  }

  @override
  Future<void> markAcknowledged(
    String packetId, {
    required String gatewayId,
    required int receivedAtMs,
  }) async {
    final existing = _packets[packetId];
    if (existing != null) {
      _packets[packetId] = existing.copyWith(
        ackReceivedAtMs: receivedAtMs,
        ackGatewayId: gatewayId,
      );
    }
  }

  @override
  Future<int> purgeExpiredRelayedPackets({
    int? nowMs,
    int maxAgeMs = 48 * 60 * 60 * 1000,
  }) async {
    final cutoff = (nowMs ?? DateTime.now().millisecondsSinceEpoch) - maxAgeMs;
    final toRemove = _packets.entries
        .where(
          (MapEntry<String, StoredPacketRecord> e) =>
              !e.value.isLocalOrigin && e.value.receivedAtMs < cutoff,
        )
        .map((MapEntry<String, StoredPacketRecord> e) => e.key)
        .toList();
    for (final key in toRemove) {
      _packets.remove(key);
    }
    return toRemove.length;
  }

  @override
  Future<List<EmergencyContact>> getContacts() async {
    final list = _contacts.values.toList()
      ..sort(
        (EmergencyContact a, EmergencyContact b) =>
            a.createdAtMs.compareTo(b.createdAtMs),
      );
    return list;
  }

  @override
  Future<void> saveContact(EmergencyContact contact) async {
    _contacts[contact.id] = contact;
  }

  @override
  Future<void> deleteContact(String contactId) async {
    _contacts.remove(contactId);
  }

  @override
  Future<void> close() async {}
}
