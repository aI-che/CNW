import 'dart:convert';
import 'dart:typed_data';

import 'package:cryptography/cryptography.dart';

import 'binary_codec.dart';
import 'packet.dart';

/// Default application salt used for privacy-preserving contact SHA-256 hashing.
/// Matches `@cnw/protocol` (`packages/protocol/src/crypto.ts`).
const String kDefaultContactSalt = 'cnw-v1-contact-salt';

/// Device Ed25519 identity bundle.
class CnwKeyPair {
  const CnwKeyPair({
    required this.keyPair,
    required this.publicKeyBytes,
    required this.publicKeyHex,
  });

  final SimpleKeyPair keyPair;
  final Uint8List publicKeyBytes;
  final String publicKeyHex;

  /// Short 4-byte (8 hex char) relay trace identifier derived from public key.
  String get shortId => publicKeyHex.substring(0, 8);
}

/// Cryptographic primitives for CNW Mesh Protocol (`SECURITY.md` §2).
///
/// Uses `package:cryptography` for audited Ed25519 signing/verification and
/// SHA-256 contact hashing.
class CryptoService {
  CryptoService({
    Ed25519? ed25519,
    Sha256? sha256,
  })  : _ed25519 = ed25519 ?? Ed25519(),
        _sha256 = sha256 ?? Sha256();

  final Ed25519 _ed25519;
  final Sha256 _sha256;

  /// Generates a fresh Ed25519 device identity keypair.
  Future<CnwKeyPair> generateKeyPair() async {
    final pair = await _ed25519.newKeyPair();
    final pub = await pair.extractPublicKey();
    final pubBytes = Uint8List.fromList(pub.bytes);
    return CnwKeyPair(
      keyPair: pair,
      publicKeyBytes: pubBytes,
      publicKeyHex: BinaryCodec.bytesToHex(pubBytes),
    );
  }

  /// Derives a deterministic Ed25519 keypair from a 32-byte seed (for testing
  /// and cross-language golden-vector verification).
  Future<CnwKeyPair> keyPairFromSeed(Uint8List seed32) async {
    if (seed32.length != 32) {
      throw ArgumentError.value(
        seed32.length,
        'seed32.length',
        'Ed25519 seed must be exactly 32 bytes',
      );
    }
    final pair = await _ed25519.newKeyPairFromSeed(seed32);
    final pub = await pair.extractPublicKey();
    final pubBytes = Uint8List.fromList(pub.bytes);
    return CnwKeyPair(
      keyPair: pair,
      publicKeyBytes: pubBytes,
      publicKeyHex: BinaryCodec.bytesToHex(pubBytes),
    );
  }

  /// Signs the immutable header + payload of [packet] with [keyPair] and
  /// returns a signed copy of [MeshPacket].
  Future<MeshPacket> signPacket(
    MeshPacket packet,
    SimpleKeyPair keyPair,
  ) async {
    final message = BinaryCodec.encodeSigningPayload(packet);
    final signature = await _ed25519.sign(message, keyPair: keyPair);
    final sigHex = BinaryCodec.bytesToHex(signature.bytes);
    return packet.copyWith(signature: sigHex);
  }

  /// Verifies the Ed25519 signature of [packet] against its `senderPubKey`.
  ///
  /// Returns `false` cleanly if the signature or public key is malformed or invalid.
  Future<bool> verifyPacket(MeshPacket packet) async {
    try {
      final pubBytes =
          BinaryCodec.hexToBytes(packet.senderPubKey, expectedLength: 32);
      final sigBytes =
          BinaryCodec.hexToBytes(packet.signature, expectedLength: 64);
      final message = BinaryCodec.encodeSigningPayload(packet);

      final publicKey = SimplePublicKey(
        pubBytes,
        type: KeyPairType.ed25519,
      );
      final signature = Signature(sigBytes, publicKey: publicKey);
      return await _ed25519.verify(message, signature: signature);
    } catch (_) {
      return false;
    }
  }

  /// Normalizes a phone number or email address and hashes it with [salt],
  /// returning the 8-byte (16 lowercase hex char) prefix (`SECURITY.md` §2).
  ///
  /// Ensures raw contact phone numbers never travel across the mesh.
  Future<String> hashContact(
    String rawContact, {
    String salt = kDefaultContactSalt,
  }) async {
    final normalized = normalizeContact(rawContact);
    final digest = await _sha256.hash(utf8.encode('$normalized$salt'));
    return BinaryCodec.bytesToHex(digest.bytes.sublist(0, 8));
  }

  /// Computes a short 8-byte summary vector hash over a sorted list of packet IDs.
  Future<String> computeSummaryHash(Iterable<String> packetIds) async {
    final sorted = packetIds.toList()..sort();
    final digest = await _sha256.hash(utf8.encode(sorted.join(',')));
    return BinaryCodec.bytesToHex(digest.bytes.sublist(0, 8));
  }

  /// Normalizes Turkish/international phone numbers or emails before hashing.
  static String normalizeContact(String raw) {
    final trimmed = raw.trim().toLowerCase();
    if (trimmed.contains('@')) {
      return trimmed;
    }
    // Strip spaces, dashes, parentheses; preserve leading '+'.
    final hasPlus = trimmed.startsWith('+');
    final digits = trimmed.replaceAll(RegExp(r'[^0-9]'), '');
    return hasPlus ? '+$digits' : digits;
  }
}
