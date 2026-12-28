import 'dart:async';
import 'dart:io' show Platform;

import 'package:flutter/foundation.dart';
import 'package:flutter/material.dart';

import 'services/local_packet_store.dart';
import 'services/mesh_controller.dart';
import 'services/sos_alert_service.dart';
import 'transport/ble_mesh_transport.dart';
import 'transport/mesh_transport.dart';
import 'transport/nearby_mesh_transport.dart';
import 'transport/udp_broadcast_transport.dart';
import 'transport/wifi_direct_transport.dart';
import 'ui/home_screen.dart';
import 'ui/theme.dart';

void main() {
  WidgetsFlutterBinding.ensureInitialized();
  runApp(const CnwMobileApp());
}

/// Root Flutter widget for the CNW Disaster Mesh Network mobile app.
class CnwMobileApp extends StatefulWidget {
  const CnwMobileApp({
    super.key,
    this.controller,
  });

  /// Optional pre-configured [MeshController] (used in widget tests).
  final MeshController? controller;

  @override
  State<CnwMobileApp> createState() => _CnwMobileAppState();
}

class _CnwMobileAppState extends State<CnwMobileApp> {
  late final MeshController _controller;
  late final bool _ownsController;
  bool _ready = false;

  @override
  void initState() {
    super.initState();
    if (widget.controller != null) {
      _controller = widget.controller!;
      _ownsController = false;
      _ready = _controller.isInitialized;
      if (!_ready) {
        unawaited(_boot());
      }
    } else {
      final isAndroid = !kIsWeb && Platform.isAndroid;
      final isLinux = !kIsWeb && Platform.isLinux;

      final transports = isLinux
          ? <MeshTransport>[
              UdpBroadcastTransport(displayName: 'ULAK-Linux'),
            ]
          : <MeshTransport>[
              if (isAndroid) NearbyMeshTransport(),
              BleMeshTransport(),
              if (isAndroid) WifiDirectTransport(),
              UdpBroadcastTransport(
                displayName: isAndroid ? 'ULAK-Android' : 'ULAK-Node',
              ),
            ];

      final LocalPacketStore store = isLinux
          ? InMemoryLocalPacketStore()
          : SqliteLocalPacketStore();

      _controller = MeshController(
        transports: transports,
        store: store,
        sosAlertService: SosAlertService(),
      );
      _ownsController = true;
      unawaited(_boot());
    }
  }

  Future<void> _boot() async {
    try {
      await _controller.initialize().timeout(const Duration(seconds: 5));
    } catch (err) {
      debugPrint('ULAK startup warning (continuing to HomeScreen): $err');
    } finally {
      if (mounted) {
        setState(() {
          _ready = true;
        });
      }
    }
  }

  @override
  void dispose() {
    if (_ownsController) {
      _controller.dispose();
    }
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    return MaterialApp(
      title: 'CNW Afet Mesh',
      debugShowCheckedModeBanner: false,
      theme: CnwTheme.darkTheme(),
      home: _ready
          ? HomeScreen(controller: _controller)
          : const Scaffold(
              body: Center(
                child: Column(
                  mainAxisSize: MainAxisSize.min,
                  children: <Widget>[
                    CircularProgressIndicator(color: CnwTheme.sosRed),
                    SizedBox(height: 16),
                    Text(
                      'CNW Mesh Motoru Başlatılıyor...',
                      style: TextStyle(fontWeight: FontWeight.w700),
                    ),
                  ],
                ),
              ),
            ),
    );
  }
}
