import 'dart:async';

import 'package:flutter/foundation.dart';
import 'package:flutter/services.dart';

/// Platform audio driver for [RescueSirenService].
///
/// Production uses [MethodChannelSirenAudioBackend] backed by Android's
/// `AudioManager.STREAM_ALARM` and `AudioTrack`; tests inject a deterministic
/// recording mock.
abstract class SirenAudioBackend {
  /// Saves current alarm stream volume and raises `STREAM_ALARM` to maximum.
  Future<void> saveAndMaximizeVolume();

  /// Plays a high-frequency (3200 Hz) Morse SOS tone burst for [durationMs].
  Future<void> playSosBurst({
    required int durationMs,
    required int frequencyHz,
  });

  /// Immediately stops any currently playing tone without restoring volume.
  Future<void> stopTone();

  /// Stops any playing tone and restores the saved `STREAM_ALARM` volume.
  Future<void> restoreVolume();
}

/// Default native Android `MethodChannel` audio driver (`com.cnw.mesh/rescue_siren`).
class MethodChannelSirenAudioBackend implements SirenAudioBackend {
  MethodChannelSirenAudioBackend({
    MethodChannel? channel,
  }) : _channel = channel ?? const MethodChannel(channelName);

  static const String channelName = 'com.cnw.mesh/rescue_siren';
  final MethodChannel _channel;

  @override
  Future<void> saveAndMaximizeVolume() async {
    try {
      await _channel.invokeMethod<bool>('saveAndMaximizeVolume');
    } on MissingPluginException {
      // Headless / non-Android environment.
    }
  }

  @override
  Future<void> playSosBurst({
    required int durationMs,
    required int frequencyHz,
  }) async {
    try {
      await _channel.invokeMethod<bool>(
        'playSosBurst',
        <String, dynamic>{
          'durationMs': durationMs,
          'frequencyHz': frequencyHz,
        },
      );
    } on MissingPluginException {
      // Headless / non-Android environment.
    }
  }

  @override
  Future<void> stopTone() async {
    try {
      await _channel.invokeMethod<bool>('stopTone');
    } on MissingPluginException {
      // Headless / non-Android environment.
    }
  }

  @override
  Future<void> restoreVolume() async {
    try {
      await _channel.invokeMethod<bool>('restoreVolume');
    } on MissingPluginException {
      // Headless / non-Android environment.
    }
  }
}

/// Calculated TDMA time-slot schedule for coordinated acoustic rescue sirens.
class SirenSlotSchedule {
  const SirenSlotSchedule({
    required this.slotIndex,
    required this.totalSlots,
    required this.initialDelay,
    required this.soundDuration,
    required this.silenceDuration,
    required this.cycleDuration,
    required this.isLowBatteryMode,
  });

  /// 0-based slot index based on alphabetical `nodeId` ordering.
  final int slotIndex;

  /// Total number of active ULAK sirens in the local neighborhood (including self).
  final int totalSlots;

  /// Delay from cycle start before this device begins its tone burst.
  final Duration initialDelay;

  /// Duration of this device's 3200 Hz SOS tone burst.
  final Duration soundDuration;

  /// Full silence duration after all active slots finish, before the next cycle.
  final Duration silenceDuration;

  /// Complete round duration before this device repeats.
  final Duration cycleDuration;

  /// Whether battery < 15% survival duty cycle (3s sound / 45s silence) is active.
  final bool isLowBatteryMode;
}

/// Enkaz altı akustik kurtarma düdüğü servisi (3200 Hz SOS ritmi).
///
/// - Ses çıkışını Android `AudioManager.STREAM_ALARM` kanalına yönlendirir,
///   başlatıldığında mevcut ses seviyesini kaydedip maksimuma çıkarır ve
///   durdurulduğunda eski seviyesini geri yükler.
/// - Normal modda 5 sn ses / 15 sn sessizlik; pil <%15 iken 3 sn ses / 45 sn
///   sessizlik döngüsü uygular.
/// - Yakındaki diğer aktif sirenli ULAK cihazlarıyla `nodeId` alfabetik
///   sıralamasına göre zaman dilimi (slot) hesaplayarak çakışmayı önler.
/// - Mesh üzerinden `SILENCE_SIRENS` komutu alındığında 30 sn duraklatır.
class RescueSirenService extends ChangeNotifier {
  RescueSirenService({
    SirenAudioBackend? audioBackend,
    DateTime Function()? clock,
    int initialBatteryPct = 82,
    String localNodeId = '00000000',
  })  : _audio = audioBackend ?? MethodChannelSirenAudioBackend(),
        _clock = clock ?? DateTime.now,
        _batteryPct = initialBatteryPct.clamp(0, 100),
        _localNodeId = localNodeId;

  static const int kFrequencyHz = 3200;
  static const int kLowBatteryThreshold = 15;
  static const Duration kNormalSoundDuration = Duration(seconds: 5);
  static const Duration kNormalSilenceDuration = Duration(seconds: 15);
  static const Duration kLowBatterySoundDuration = Duration(seconds: 3);
  static const Duration kLowBatterySilenceDuration = Duration(seconds: 45);
  static const Duration kDefaultSilencePauseDuration = Duration(seconds: 30);

  final SirenAudioBackend _audio;
  final DateTime Function() _clock;

  String _localNodeId;
  int _batteryPct;
  bool _isActive = false;
  bool _isSounding = false;
  bool _isSilenced = false;
  DateTime? _silencedUntil;

  final Set<String> _activePeerNodeIds = <String>{};

  Timer? _phaseTimer;
  Timer? _silenceResumeTimer;

  String get localNodeId => _localNodeId;
  int get batteryPct => _batteryPct;
  bool get isActive => _isActive;
  bool get isSounding => _isSounding;
  bool get isSilenced => _isSilenced;
  bool get isLowBatteryMode => _batteryPct < kLowBatteryThreshold;
  DateTime? get silencedUntil => _silencedUntil;
  Set<String> get activePeerNodeIds =>
      Set<String>.unmodifiable(_activePeerNodeIds);

  /// Current duty cycle & multi-device slot schedule for this device.
  SirenSlotSchedule get currentSchedule => calculateSlotSchedule(
        localNodeId: _localNodeId,
        activePeerNodeIds: _activePeerNodeIds,
        batteryPct: _batteryPct,
      );

  /// Deterministically computes the alphabetical `nodeId` TDMA slot schedule.
  ///
  /// When multiple ULAK devices have active sirens nearby, devices sound
  /// sequentially (slot 0, slot 1, ..., slot N-1) followed by the shared
  /// silence listening window so rescue teams can hear clearly without
  /// acoustic masking.
  static SirenSlotSchedule calculateSlotSchedule({
    required String localNodeId,
    required Iterable<String> activePeerNodeIds,
    required int batteryPct,
  }) {
    final lowBattery = batteryPct < kLowBatteryThreshold;
    final soundDuration =
        lowBattery ? kLowBatterySoundDuration : kNormalSoundDuration;
    final baseSilence =
        lowBattery ? kLowBatterySilenceDuration : kNormalSilenceDuration;

    final participants = <String>{localNodeId, ...activePeerNodeIds}.toList()
      ..sort();
    final slotIndex = participants.indexOf(localNodeId);
    final totalSlots = participants.length;

    final initialDelay = Duration(
      milliseconds: slotIndex * soundDuration.inMilliseconds,
    );
    // Total cycle = all devices' non-overlapping sound slots + shared silence window.
    final cycleDuration = Duration(
      milliseconds:
          (totalSlots * soundDuration.inMilliseconds) +
          baseSilence.inMilliseconds,
    );
    // Silence wait between end of this device's burst and start of its next burst.
    final silenceDuration = cycleDuration - soundDuration;

    return SirenSlotSchedule(
      slotIndex: slotIndex,
      totalSlots: totalSlots,
      initialDelay: initialDelay,
      soundDuration: soundDuration,
      silenceDuration: silenceDuration,
      cycleDuration: cycleDuration,
      isLowBatteryMode: lowBattery,
    );
  }

  /// Sets this device's local `nodeId` (short Ed25519 ID) used for slot sorting.
  void setLocalNodeId(String nodeId) {
    if (_localNodeId == nodeId) return;
    _localNodeId = nodeId;
    _activePeerNodeIds.remove(nodeId);
    if (_isActive && !_isSilenced) {
      _rescheduleActiveCycle();
    }
    notifyListeners();
  }

  /// Updates battery level and switches between 5s/15s and 3s/45s duty cycles.
  void updateBatteryLevel(int pct) {
    final clamped = pct.clamp(0, 100);
    final wasLow = isLowBatteryMode;
    _batteryPct = clamped;
    if (_isActive && !_isSilenced && wasLow != isLowBatteryMode) {
      _rescheduleActiveCycle();
    }
    notifyListeners();
  }

  /// Registers a nearby ULAK device with an active rescue siren for TDMA slotting.
  void registerActiveSirenPeer(String peerNodeId) {
    if (peerNodeId.isEmpty || peerNodeId == _localNodeId) return;
    if (_activePeerNodeIds.add(peerNodeId)) {
      if (_isActive && !_isSilenced) {
        _rescheduleActiveCycle();
      }
      notifyListeners();
    }
  }

  /// Unregisters a nearby ULAK device whose rescue siren is no longer active.
  void unregisterActiveSirenPeer(String peerNodeId) {
    if (_activePeerNodeIds.remove(peerNodeId)) {
      if (_isActive && !_isSilenced) {
        _rescheduleActiveCycle();
      }
      notifyListeners();
    }
  }

  /// Starts the rescue siren: maximizes `STREAM_ALARM` volume and begins the
  /// slotted SOS tone/silence cycle.
  Future<void> start() async {
    if (_isActive) return;
    _isActive = true;
    _isSilenced = false;
    _silencedUntil = null;
    await _audio.saveAndMaximizeVolume();
    _scheduleCycleFromStart();
    notifyListeners();
  }

  /// Stops the rescue siren immediately and restores the saved alarm volume.
  Future<void> stop() async {
    _phaseTimer?.cancel();
    _phaseTimer = null;
    _silenceResumeTimer?.cancel();
    _silenceResumeTimer = null;

    final wasActive = _isActive;
    _isActive = false;
    _isSounding = false;
    _isSilenced = false;
    _silencedUntil = null;

    if (wasActive) {
      await _audio.restoreVolume();
    } else {
      await _audio.stopTone();
    }
    notifyListeners();
  }

  /// Pauses an active siren for [duration] (default 30s) when a `SILENCE_SIRENS`
  /// control packet is received from rescue teams over BLE/Mesh.
  Future<void> pauseForSilence({
    Duration duration = kDefaultSilencePauseDuration,
  }) async {
    if (!_isActive) return;

    _phaseTimer?.cancel();
    _phaseTimer = null;
    _silenceResumeTimer?.cancel();

    _isSounding = false;
    _isSilenced = true;
    _silencedUntil = _clock().add(duration);
    await _audio.stopTone();

    _silenceResumeTimer = Timer(duration, () {
      if (!_isActive) return;
      _isSilenced = false;
      _silencedUntil = null;
      _scheduleCycleFromStart();
      notifyListeners();
    });

    notifyListeners();
  }

  void _rescheduleActiveCycle() {
    _phaseTimer?.cancel();
    _phaseTimer = null;
    if (_isSounding) {
      _isSounding = false;
      unawaited(_audio.stopTone());
    }
    _scheduleCycleFromStart();
  }

  void _scheduleCycleFromStart() {
    if (!_isActive || _isSilenced) return;
    _phaseTimer?.cancel();

    final schedule = currentSchedule;
    if (schedule.initialDelay == Duration.zero) {
      _startSoundBurst(schedule);
    } else {
      _isSounding = false;
      _phaseTimer = Timer(schedule.initialDelay, () {
        if (!_isActive || _isSilenced) return;
        _startSoundBurst(currentSchedule);
      });
    }
  }

  void _startSoundBurst(SirenSlotSchedule schedule) {
    if (!_isActive || _isSilenced) return;
    _isSounding = true;
    unawaited(
      _audio.playSosBurst(
        durationMs: schedule.soundDuration.inMilliseconds,
        frequencyHz: kFrequencyHz,
      ),
    );
    notifyListeners();

    _phaseTimer = Timer(schedule.soundDuration, () {
      if (!_isActive || _isSilenced) return;
      _isSounding = false;
      unawaited(_audio.stopTone());
      notifyListeners();

      final nextSilence = currentSchedule.silenceDuration;
      _phaseTimer = Timer(nextSilence, () {
        if (!_isActive || _isSilenced) return;
        _startSoundBurst(currentSchedule);
      });
    });
  }

  @override
  void dispose() {
    _phaseTimer?.cancel();
    _silenceResumeTimer?.cancel();
    if (_isActive) {
      unawaited(_audio.restoreVolume());
    }
    super.dispose();
  }
}
