import 'dart:io' show Platform;

import 'package:flutter/foundation.dart';
import 'package:flutter/services.dart';
import 'package:flutter_local_notifications/flutter_local_notifications.dart';

import '../protocol/packet.dart';

/// Formatted title and body for an offline close-range SOS emergency alert.
class SosAlertContent {
  const SosAlertContent({
    required this.id,
    required this.title,
    required this.body,
    required this.payload,
  });

  final int id;
  final String title;
  final String body;
  final String payload;
}

/// Offline close-range SOS alarm service powered by `flutter_local_notifications`.
///
/// Registers a high-priority Android notification channel (`ulak_sos_channel`)
/// with sound, vibration, and full-screen intent support so nearby devices
/// receiving a BLE / Wi-Fi Direct SOS packet alert the user immediately even
/// without an internet connection.
class SosAlertService {
  SosAlertService({
    FlutterLocalNotificationsPlugin? plugin,
  }) : _plugin = plugin ?? FlutterLocalNotificationsPlugin();

  static const String channelId = 'ulak_sos_channel';
  static const String channelName = 'ULAK Acil SOS Alarmı';
  static const String channelDescription =
      'Çevrimdışı BLE ve Wi-Fi Direct üzerinden alınan acil SOS çağrıları için yüksek öncelikli sesli ve titreşimli alarm kanalı.';

  static const String testChannelId = 'ulak_test_channel';
  static const String testChannelName = 'ULAK Tatbikat / Test Bildirimleri';
  static const String testChannelDescription =
      'Test / Tatbikat Modunda gönderilen SOS paketleri için sessiz bildirim kanalı.';

  static final Int64List sosVibrationPattern =
      Int64List.fromList(<int>[0, 500, 200, 500, 200, 800]);

  final FlutterLocalNotificationsPlugin _plugin;
  bool _initialized = false;

  bool get isInitialized => _initialized;

  /// Initializes the local notification plugin, registers `ulak_sos_channel`,
  /// and requests runtime notification permission on app startup.
  Future<void> initialize() async {
    if (_initialized) return;
    if (kIsWeb || (!Platform.isAndroid && !Platform.isIOS && !Platform.isMacOS)) {
      // Skip mobile notification channel/permission setup on Linux desktop.
      _initialized = true;
      return;
    }

    const androidInit = AndroidInitializationSettings('@mipmap/ic_launcher');
    const darwinInit = DarwinInitializationSettings(
      requestAlertPermission: true,
      requestBadgePermission: true,
      requestSoundPermission: true,
    );
    const settings = InitializationSettings(
      android: androidInit,
      iOS: darwinInit,
      macOS: darwinInit,
    );

    try {
      await _plugin
          .initialize(settings: settings)
          .timeout(const Duration(seconds: 2));

      if (Platform.isAndroid) {
        final androidPlugin =
            _plugin.resolvePlatformSpecificImplementation<
                AndroidFlutterLocalNotificationsPlugin>();
        if (androidPlugin != null) {
          final channel = AndroidNotificationChannel(
            channelId,
            channelName,
            description: channelDescription,
            importance: Importance.max,
            playSound: true,
            enableVibration: true,
            vibrationPattern: sosVibrationPattern,
            audioAttributesUsage: AudioAttributesUsage.alarm,
          );
          await androidPlugin
              .createNotificationChannel(channel)
              .timeout(const Duration(seconds: 2));

          const testChannel = AndroidNotificationChannel(
            testChannelId,
            testChannelName,
            description: testChannelDescription,
            importance: Importance.defaultImportance,
            playSound: false,
            enableVibration: false,
          );
          await androidPlugin
              .createNotificationChannel(testChannel)
              .timeout(const Duration(seconds: 2));

          await androidPlugin
              .requestNotificationsPermission()
              .timeout(const Duration(seconds: 2));
        }
      }

      if (Platform.isIOS) {
        final iosPlugin = _plugin.resolvePlatformSpecificImplementation<
            IOSFlutterLocalNotificationsPlugin>();
        await iosPlugin
            ?.requestPermissions(
              alert: true,
              badge: true,
              sound: true,
            )
            .timeout(const Duration(seconds: 2));
      }

      _initialized = true;
    } on MissingPluginException {
      // Gracefully skip platform channel calls in headless unit/widget tests.
    } catch (err) {
      debugPrint('SosAlertService.initialize skipped: $err');
    }
  }

  /// Builds the localized notification title & body containing sender ID,
  /// GPS coordinates, battery percentage, and emergency note.
  static SosAlertContent formatSosAlert(MeshPacket packet) {
    final payload = packet.payload;
    if (payload is! SosPayload) {
      throw ArgumentError.value(
        packet.type,
        'packet.type',
        'SosAlertService only formats SOS packets',
      );
    }

    final senderId = packet.senderPubKey.length >= 8
        ? packet.senderPubKey.substring(0, 8).toUpperCase()
        : packet.senderPubKey.toUpperCase();
    final coords =
        '${payload.lat.toStringAsFixed(5)}, ${payload.lng.toStringAsFixed(5)}';
    final note = (payload.note != null && payload.note!.trim().isNotEmpty)
        ? payload.note!.trim()
        : 'Belirtilmedi';

    final title = payload.isTest
        ? 'TATBİKAT / TEST SOS • ${payload.urgencyEnum.labelTr}'
        : 'ACİL SOS ALARMI • ${payload.urgencyEnum.labelTr}';
    final prefix = payload.isTest ? '[TEST] ' : '';
    final body =
        '${prefix}Gönderen: $senderId | Konum: $coords | Pil: %${payload.batteryPct} | Not: $note';

    final notificationId = packet.packetId.hashCode & 0x7fffffff;
    return SosAlertContent(
      id: notificationId,
      title: title,
      body: body,
      payload: packet.packetId,
    );
  }

  /// Immediately displays a local notification for a newly received external
  /// SOS packet.
  ///
  /// - Real SOS (`isTest == false`): high-priority alarm (`ulak_sos_channel`)
  ///   with sound, vibration, and full-screen intent.
  /// - Drill / Test SOS (`isTest == true`): silent test notification
  ///   (`ulak_test_channel`) with no alarm sound, no vibration, and no
  ///   full-screen intent.
  Future<void> showSosAlert(MeshPacket packet) async {
    if (packet.type != PacketType.sos || packet.payload is! SosPayload) {
      return;
    }
    if (!_initialized) {
      await initialize();
    }

    final payload = packet.payload as SosPayload;
    final content = formatSosAlert(packet);

    final AndroidNotificationDetails androidDetails;
    final DarwinNotificationDetails darwinDetails;

    if (payload.isTest) {
      androidDetails = AndroidNotificationDetails(
        testChannelId,
        testChannelName,
        channelDescription: testChannelDescription,
        importance: Importance.defaultImportance,
        priority: Priority.defaultPriority,
        playSound: false,
        enableVibration: false,
        fullScreenIntent: false,
        visibility: NotificationVisibility.public,
        styleInformation: BigTextStyleInformation(content.body),
      );
      darwinDetails = const DarwinNotificationDetails(
        presentAlert: true,
        presentBadge: false,
        presentSound: false,
      );
    } else {
      androidDetails = AndroidNotificationDetails(
        channelId,
        channelName,
        channelDescription: channelDescription,
        importance: Importance.max,
        priority: Priority.high,
        playSound: true,
        enableVibration: true,
        vibrationPattern: sosVibrationPattern,
        fullScreenIntent: true,
        category: AndroidNotificationCategory.alarm,
        visibility: NotificationVisibility.public,
        audioAttributesUsage: AudioAttributesUsage.alarm,
        styleInformation: BigTextStyleInformation(content.body),
      );
      darwinDetails = const DarwinNotificationDetails(
        presentAlert: true,
        presentBadge: true,
        presentSound: true,
        interruptionLevel: InterruptionLevel.critical,
      );
    }

    final details = NotificationDetails(
      android: androidDetails,
      iOS: darwinDetails,
      macOS: darwinDetails,
    );

    if (kIsWeb || (!Platform.isAndroid && !Platform.isIOS && !Platform.isMacOS)) {
      debugPrint('ULAK SOS Alert (desktop): ${content.title} — ${content.body}');
      return;
    }

    try {
      await _plugin
          .show(
            id: content.id,
            title: content.title,
            body: content.body,
            notificationDetails: details,
            payload: content.payload,
          )
          .timeout(const Duration(seconds: 2));
    } on MissingPluginException {
      // Gracefully skip platform channel calls in headless unit/widget tests.
    } catch (err) {
      debugPrint('SosAlertService.showSosAlert failed: $err');
    }
  }
}
