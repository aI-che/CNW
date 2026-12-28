import 'dart:convert';

import 'package:flutter/material.dart';

import '../protocol/packet.dart';
import '../services/mesh_controller.dart';
import 'contacts_screen.dart';
import 'mesh_status_screen.dart';
import 'sos_button.dart';
import 'theme.dart';

/// Emergency SOS categories aligned with the CNW Hatay Disaster Command Feed.
enum SosCategory {
  rubble('ENKAZ TESPİTİ', '[ENKAZ]', Icons.foundation_rounded),
  medical('TIBBİ & OKSİJEN', '[TIBBI]', Icons.medical_services_rounded),
  babyFood('BEBEK & GIDA', '[BEBEK]', Icons.child_care_rounded);

  const SosCategory(this.labelTr, this.wireTag, this.icon);

  final String labelTr;
  final String wireTag;
  final IconData icon;
}

/// Formats an emergency category tag + optional free-text note strictly within
/// the CNW protocol's 80-byte UTF-8 note limit (`PROTOCOL.md` §3.1).
String formatSosCategoryNote(
  SosCategory category,
  String rawNote, {
  int maxUtf8Bytes = kMaxNoteBytes,
}) {
  final trimmed = rawNote.trim();
  final combined =
      trimmed.isEmpty ? category.wireTag : '${category.wireTag} $trimmed';
  final encoded = utf8.encode(combined);
  if (encoded.length <= maxUtf8Bytes) {
    return combined;
  }

  var end = maxUtf8Bytes;
  while (end > 0 && (encoded[end] & 0xC0) == 0x80) {
    end--;
  }
  return utf8.decode(encoded.sublist(0, end)).trimRight();
}

/// Main Disaster Communication Shell hosting Home (SOS/Güvendeyim),
/// Mesh Durumu, and Yakınlarım tabs.
class HomeScreen extends StatefulWidget {
  const HomeScreen({
    super.key,
    required this.controller,
  });

  final MeshController controller;

  @override
  State<HomeScreen> createState() => _HomeScreenState();
}

class _HomeScreenState extends State<HomeScreen> {
  int _selectedIndex = 0;
  SosCategory _selectedCategory = SosCategory.rubble;
  SosUrgency _selectedUrgency = SosUrgency.critical;
  int _peopleCount = 1;
  final TextEditingController _noteController = TextEditingController();

  @override
  void dispose() {
    _noteController.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    return AnimatedBuilder(
      animation: widget.controller,
      builder: (BuildContext context, _) {
        final ctrl = widget.controller;
        final pages = <Widget>[
          _buildEmergencyTab(context, ctrl),
          MeshStatusScreen(controller: ctrl),
          ContactsScreen(controller: ctrl),
        ];

        return Scaffold(
          appBar: AppBar(
            title: Row(
              children: <Widget>[
                Container(
                  width: 10,
                  height: 10,
                  decoration: BoxDecoration(
                    shape: BoxShape.circle,
                    color: ctrl.neighborCount > 0
                        ? CnwTheme.safeGreen
                        : CnwTheme.warningAmber,
                    boxShadow: <BoxShadow>[
                      BoxShadow(
                        color: (ctrl.neighborCount > 0
                                ? CnwTheme.safeGreen
                                : CnwTheme.warningAmber)
                            .withAlpha(140),
                        blurRadius: 8,
                      ),
                    ],
                  ),
                ),
                const SizedBox(width: 10),
                const Text(
                  'ULAK',
                  style: TextStyle(
                    fontWeight: FontWeight.w900,
                    fontSize: 20,
                    letterSpacing: 1.0,
                  ),
                ),
              ],
            ),
            actions: <Widget>[
              _StatusChip(
                icon: Icons.hub_outlined,
                label: '${ctrl.neighborCount} komşu',
                color: ctrl.neighborCount > 0
                    ? CnwTheme.infoBlue
                    : CnwTheme.textSecondary,
              ),
              const SizedBox(width: 12),
            ],
          ),
          body: Column(
            children: <Widget>[
              if (ctrl.survivalMode) _buildSurvivalBanner(ctrl),
              if (ctrl.isTestMode) _buildTestModeBanner(),
              Expanded(child: pages[_selectedIndex]),
            ],
          ),
          bottomNavigationBar: NavigationBar(
            selectedIndex: _selectedIndex,
            onDestinationSelected: (int index) {
              setState(() {
                _selectedIndex = index;
              });
            },
            destinations: <NavigationDestination>[
              const NavigationDestination(
                icon: Icon(Icons.emergency_outlined),
                selectedIcon: Icon(Icons.emergency, color: CnwTheme.sosRed),
                label: 'Acil',
              ),
              NavigationDestination(
                icon: Badge(
                  label: Text('${ctrl.relayedPacketCount}'),
                  isLabelVisible: ctrl.relayedPacketCount > 0,
                  child: const Icon(Icons.radar_outlined),
                ),
                selectedIcon: const Icon(Icons.radar, color: CnwTheme.infoBlue),
                label: 'Mesh Durumu',
              ),
              NavigationDestination(
                icon: Badge(
                  label: Text('${ctrl.contacts.length}'),
                  isLabelVisible: ctrl.contacts.isNotEmpty,
                  child: const Icon(Icons.people_outline),
                ),
                selectedIcon:
                    const Icon(Icons.people, color: CnwTheme.safeGreen),
                label: 'Yakınlarım',
              ),
            ],
          ),
        );
      },
    );
  }

  Widget _buildSurvivalBanner(MeshController ctrl) {
    return Container(
      key: const Key('survival_mode_banner'),
      width: double.infinity,
      color: CnwTheme.warningAmber.withAlpha(42),
      padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 8),
      child: Row(
        children: <Widget>[
          const Icon(
            Icons.battery_saver_rounded,
            color: CnwTheme.warningAmber,
            size: 18,
          ),
          const SizedBox(width: 8),
          Expanded(
            child: Text(
              'Hayatta Kalma Modu Aktif (%${ctrl.batteryPct}) — Düşük güç BLE tarama açık',
              style: const TextStyle(
                color: CnwTheme.warningAmber,
                fontSize: 12,
                fontWeight: FontWeight.w700,
              ),
            ),
          ),
        ],
      ),
    );
  }

  Widget _buildTestModeBanner() {
    return Container(
      key: const Key('test_mode_banner'),
      width: double.infinity,
      color: CnwTheme.infoBlue.withAlpha(42),
      padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 8),
      child: const Row(
        children: <Widget>[
          Icon(
            Icons.science_rounded,
            color: CnwTheme.infoBlue,
            size: 18,
          ),
          SizedBox(width: 8),
          Expanded(
            child: Text(
              'TATBİKAT / TEST MODU AKTİF — Gönderilen SOS paketleri sessiz test bildirimi üretir',
              style: TextStyle(
                color: CnwTheme.infoBlue,
                fontSize: 12,
                fontWeight: FontWeight.w700,
              ),
            ),
          ),
        ],
      ),
    );
  }

  Widget _buildEmergencyTab(BuildContext context, MeshController ctrl) {
    final lastLocal = ctrl.lastLocalPacket;
    return SingleChildScrollView(
      padding: const EdgeInsets.fromLTRB(16, 12, 16, 24),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: <Widget>[
          if (lastLocal != null) _buildDeliveryStatusCard(ctrl),
          const SizedBox(height: 6),
          // Hero area: Original giant centered SOS button + compact circular Rescue Siren at bottom-right.
          SizedBox(
            width: double.infinity,
            height: 232,
            child: Stack(
              children: <Widget>[
                Align(
                  alignment: Alignment.center,
                  child: SosButton(
                    isSending: ctrl.isSending,
                    onSosTriggered: () async {
                      final formattedNote = formatSosCategoryNote(
                        _selectedCategory,
                        _noteController.text,
                      );
                      await ctrl.sendSos(
                        urgency: _selectedUrgency.code,
                        peopleCount: _peopleCount,
                        note: formattedNote,
                      );
                    },
                  ),
                ),
                Align(
                  alignment: Alignment.bottomRight,
                  child: _CompactRescueSirenButton(
                    isActive: ctrl.isSirenActive,
                    isSilenced: ctrl.isSirenSilenced,
                    onTap: () async {
                      await ctrl.toggleRescueSiren();
                    },
                  ),
                ),
              ],
            ),
          ),
          if (ctrl.isSirenActive) ...<Widget>[
            const SizedBox(height: 10),
            _buildActiveSirenStatusPill(ctrl),
          ],
          const SizedBox(height: 16),
          // Immediate upper-half "Güvendeyim" button (no scrolling required).
          SizedBox(
            height: 58,
            child: FilledButton.icon(
              key: const Key('safe_button'),
              style: FilledButton.styleFrom(
                backgroundColor: CnwTheme.safeGreen,
                foregroundColor: Colors.black,
                shape: RoundedRectangleBorder(
                  borderRadius: BorderRadius.circular(16),
                ),
              ),
              onPressed: ctrl.isSending
                  ? null
                  : () async {
                      await ctrl.sendSafe(note: _noteController.text);
                    },
              icon: const Icon(Icons.verified_user_rounded, size: 26),
              label: const Text(
                'GÜVENDEYİM BİLDİR',
                style: TextStyle(
                  fontSize: 16,
                  fontWeight: FontWeight.w900,
                  letterSpacing: 0.6,
                ),
              ),
            ),
          ),
          const SizedBox(height: 12),
          // Secondary controls right below "Güvendeyim": Silence Sirens (30s) & Test / Drill Mode.
          _buildSilenceSirensButton(ctrl),
          const SizedBox(height: 10),
          _buildTestModeCard(ctrl),
          const SizedBox(height: 14),
          _buildCategorySelector(),
          const SizedBox(height: 12),
          _buildUrgencySelector(),
          const SizedBox(height: 12),
          _buildQuickDetailsRow(),
          const SizedBox(height: 14),
          _buildMiniTelemetryStrip(ctrl),
        ],
      ),
    );
  }

  Widget _buildActiveSirenStatusPill(MeshController ctrl) {
    final silenced = ctrl.isSirenSilenced;
    final schedule = ctrl.sirenSchedule;
    final modeText = schedule.isLowBatteryMode
        ? '3 sn ses / 45 sn sessizlik (Düşük Pil)'
        : '5 sn ses / 15 sn sessizlik';
    final slotText = schedule.totalSlots > 1
        ? ' • Slot ${schedule.slotIndex + 1}/${schedule.totalSlots}'
        : '';

    return Container(
      key: const Key('siren_status_pill'),
      padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 6),
      decoration: CnwTheme.glassDecoration(
        backgroundColor:
            (silenced ? CnwTheme.infoBlue : CnwTheme.warningAmber)
                .withAlpha(32),
        borderColor:
            (silenced ? CnwTheme.infoBlue : CnwTheme.warningAmber)
                .withAlpha(140),
        borderRadius: 12,
      ),
      child: Text(
        silenced
            ? 'Kurtarma ekibi dinleme penceresi: 30 sn sessiz mod'
            : 'Aktif Düdük • $modeText$slotText',
        textAlign: TextAlign.center,
        style: TextStyle(
          color: silenced ? CnwTheme.infoBlue : CnwTheme.warningAmber,
          fontSize: 11,
          fontWeight: FontWeight.w800,
        ),
      ),
    );
  }

  Widget _buildSilenceSirensButton(MeshController ctrl) {
    return OutlinedButton.icon(
      key: const Key('silence_sirens_button'),
      style: OutlinedButton.styleFrom(
        foregroundColor: CnwTheme.textPrimary,
        backgroundColor: CnwTheme.surfaceDark.withAlpha(180),
        side: const BorderSide(color: CnwTheme.borderDark),
        shape: RoundedRectangleBorder(
          borderRadius: BorderRadius.circular(14),
        ),
        padding: const EdgeInsets.symmetric(vertical: 13, horizontal: 14),
      ),
      onPressed: () async {
        await ctrl.broadcastSilenceSirens(durationSec: 30);
      },
      icon: const Icon(
        Icons.hearing_rounded,
        size: 20,
        color: CnwTheme.warningAmber,
      ),
      label: const Text(
        'Çevredeki Sirenleri Sustur (30 sn)',
        style: TextStyle(
          fontSize: 13,
          fontWeight: FontWeight.w800,
        ),
      ),
    );
  }

  Widget _buildTestModeCard(MeshController ctrl) {
    return CnwGlassCard(
      padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 6),
      child: Material(
        type: MaterialType.transparency,
        child: SwitchListTile(
          key: const Key('test_mode_switch'),
          contentPadding: EdgeInsets.zero,
          activeThumbColor: CnwTheme.infoBlue,
          secondary: Icon(
            Icons.science_outlined,
            color: ctrl.isTestMode ? CnwTheme.infoBlue : CnwTheme.textSecondary,
          ),
          title: const Text(
            'Test / Tatbikat Modu',
            style: TextStyle(
              fontSize: 13,
              fontWeight: FontWeight.w800,
            ),
          ),
          subtitle: const Text(
            'SOS paketlerini isTest: true olarak işaretler; alıcılarda yalnızca sessiz test bildirimi gösterir.',
            style: TextStyle(
              color: CnwTheme.textSecondary,
              fontSize: 11,
            ),
          ),
          value: ctrl.isTestMode,
          onChanged: ctrl.setTestMode,
        ),
      ),
    );
  }

  Widget _buildCategorySelector() {
    return CnwGlassCard(
      padding: const EdgeInsets.all(12),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          const Text(
            'Acil Yardım Kategorisi',
            style: TextStyle(
              color: CnwTheme.textSecondary,
              fontSize: 12,
              fontWeight: FontWeight.w700,
            ),
          ),
          const SizedBox(height: 8),
          Wrap(
            spacing: 8,
            runSpacing: 8,
            children: SosCategory.values.map((SosCategory cat) {
              final selected = _selectedCategory == cat;
              return ChoiceChip(
                key: Key('sos_category_${cat.name}'),
                selected: selected,
                showCheckmark: false,
                selectedColor: CnwTheme.sosRed.withAlpha(64),
                backgroundColor: CnwTheme.bgDark,
                side: BorderSide(
                  color: selected ? CnwTheme.sosRed : CnwTheme.borderDark,
                ),
                avatar: Icon(
                  cat.icon,
                  size: 16,
                  color: selected ? CnwTheme.sosRed : CnwTheme.textSecondary,
                ),
                label: Text(
                  cat.labelTr,
                  style: TextStyle(
                    fontSize: 11,
                    fontWeight: FontWeight.w800,
                    color: selected ? Colors.white : CnwTheme.textSecondary,
                  ),
                ),
                onSelected: (_) {
                  setState(() {
                    _selectedCategory = cat;
                  });
                },
              );
            }).toList(),
          ),
        ],
      ),
    );
  }

  Widget _buildDeliveryStatusCard(MeshController ctrl) {
    final rec = ctrl.lastLocalPacket!;
    final isAcked = rec.isAcknowledged;
    final isSos = rec.packet.type == PacketType.sos;

    final accentColor = isAcked
        ? CnwTheme.safeGreen
        : (isSos ? CnwTheme.sosRed : CnwTheme.infoBlue);

    return Container(
      key: const Key('delivery_status_banner'),
      margin: const EdgeInsets.only(bottom: 10),
      padding: const EdgeInsets.all(12),
      decoration: CnwTheme.glassDecoration(
        backgroundColor: accentColor.withAlpha(34),
        borderColor: accentColor.withAlpha(140),
        borderRadius: 14,
        glow: true,
      ),
      child: Row(
        children: <Widget>[
          Icon(
            isAcked ? Icons.check_circle_rounded : Icons.wifi_tethering_rounded,
            color: accentColor,
            size: 24,
          ),
          const SizedBox(width: 10),
          Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: <Widget>[
                Text(
                  isAcked
                      ? 'Yardım çağrın merkeze ulaştı (ACK)'
                      : (isSos
                          ? 'SOS Mesh Ağına Verildi'
                          : 'Güvendeyim Mesh Ağına Verildi'),
                  style: TextStyle(
                    color: accentColor,
                    fontWeight: FontWeight.w800,
                    fontSize: 13,
                  ),
                ),
                const SizedBox(height: 2),
                Text(
                  ctrl.statusMessage ??
                      'Paket ID: ${rec.packet.packetId.substring(0, 8)} • TTL: ${rec.packet.ttl}',
                  style: const TextStyle(
                    color: CnwTheme.textPrimary,
                    fontSize: 12,
                  ),
                ),
              ],
            ),
          ),
        ],
      ),
    );
  }

  Widget _buildUrgencySelector() {
    return CnwGlassCard(
      padding: const EdgeInsets.all(12),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          const Text(
            'Aciliyet Durumu',
            style: TextStyle(
              color: CnwTheme.textSecondary,
              fontSize: 12,
              fontWeight: FontWeight.w700,
            ),
          ),
          const SizedBox(height: 8),
          Row(
            children: SosUrgency.values.map((SosUrgency level) {
              final selected = _selectedUrgency == level;
              return Expanded(
                child: Padding(
                  padding: const EdgeInsets.symmetric(horizontal: 3),
                  child: ChoiceChip(
                    selected: selected,
                    showCheckmark: false,
                    selectedColor: CnwTheme.sosRed.withAlpha(64),
                    backgroundColor: CnwTheme.bgDark,
                    side: BorderSide(
                      color: selected ? CnwTheme.sosRed : CnwTheme.borderDark,
                    ),
                    label: SizedBox(
                      width: double.infinity,
                      child: Text(
                        level.labelTr,
                        textAlign: TextAlign.center,
                        overflow: TextOverflow.ellipsis,
                        style: TextStyle(
                          fontSize: 11,
                          fontWeight: FontWeight.w700,
                          color:
                              selected ? Colors.white : CnwTheme.textSecondary,
                        ),
                      ),
                    ),
                    onSelected: (_) {
                      setState(() {
                        _selectedUrgency = level;
                      });
                    },
                  ),
                ),
              );
            }).toList(),
          ),
        ],
      ),
    );
  }

  Widget _buildQuickDetailsRow() {
    return CnwGlassCard(
      padding: const EdgeInsets.all(12),
      child: Column(
        children: <Widget>[
          Row(
            children: <Widget>[
              const Icon(
                Icons.groups_outlined,
                color: CnwTheme.textSecondary,
                size: 20,
              ),
              const SizedBox(width: 8),
              const Text(
                'Kişi Sayısı:',
                style: TextStyle(fontWeight: FontWeight.w700, fontSize: 13),
              ),
              const Spacer(),
              IconButton(
                onPressed: _peopleCount > 1
                    ? () => setState(() => _peopleCount--)
                    : null,
                icon: const Icon(Icons.remove_circle_outline),
              ),
              Text(
                '$_peopleCount',
                style: const TextStyle(
                  fontSize: 16,
                  fontWeight: FontWeight.w900,
                ),
              ),
              IconButton(
                onPressed: _peopleCount < 20
                    ? () => setState(() => _peopleCount++)
                    : null,
                icon: const Icon(Icons.add_circle_outline),
              ),
            ],
          ),
          const SizedBox(height: 6),
          TextField(
            key: const Key('sos_note_field'),
            controller: _noteController,
            maxLength: 60,
            style: const TextStyle(fontSize: 13),
            decoration: InputDecoration(
              isDense: true,
              counterText: '',
              hintText: 'Kısa not (örn. 2. kat, oksijen ihtiyacı)',
              hintStyle: const TextStyle(color: CnwTheme.textSecondary),
              filled: true,
              fillColor: CnwTheme.bgDark,
              border: OutlineInputBorder(
                borderRadius: BorderRadius.circular(10),
                borderSide: const BorderSide(color: CnwTheme.borderDark),
              ),
            ),
          ),
        ],
      ),
    );
  }

  Widget _buildMiniTelemetryStrip(MeshController ctrl) {
    return Row(
      children: <Widget>[
        Expanded(
          child: _MetricTile(
            label: 'Komşu',
            value: '${ctrl.neighborCount}',
            color: CnwTheme.safeGreen,
          ),
        ),
        const SizedBox(width: 8),
        Expanded(
          child: _MetricTile(
            label: 'Taşınan',
            value: '${ctrl.relayedPacketCount}',
            color: CnwTheme.infoBlue,
          ),
        ),
        const SizedBox(width: 8),
        Expanded(
          child: _MetricTile(
            label: 'Kuyruk',
            value: '${ctrl.pendingQueueCount}',
            color: CnwTheme.warningAmber,
          ),
        ),
      ],
    );
  }
}

class _CompactRescueSirenButton extends StatefulWidget {
  const _CompactRescueSirenButton({
    required this.isActive,
    required this.isSilenced,
    required this.onTap,
  });

  final bool isActive;
  final bool isSilenced;
  final Future<void> Function() onTap;

  @override
  State<_CompactRescueSirenButton> createState() =>
      _CompactRescueSirenButtonState();
}

class _CompactRescueSirenButtonState extends State<_CompactRescueSirenButton>
    with SingleTickerProviderStateMixin {
  late final AnimationController _pulseController;

  bool get _shouldPulse => widget.isActive && !widget.isSilenced;

  @override
  void initState() {
    super.initState();
    _pulseController = AnimationController(
      vsync: this,
      duration: const Duration(milliseconds: 650),
    );
    if (_shouldPulse) {
      _pulseController.repeat(reverse: true);
    }
  }

  @override
  void didUpdateWidget(covariant _CompactRescueSirenButton oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (_shouldPulse && !_pulseController.isAnimating) {
      _pulseController.repeat(reverse: true);
    } else if (!_shouldPulse && _pulseController.isAnimating) {
      _pulseController.stop();
      _pulseController.reset();
    }
  }

  @override
  void dispose() {
    _pulseController.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    return Semantics(
      button: true,
      label: widget.isActive
          ? 'Kurtarma Düdüğü Aktif — Durdurmak için dokunun'
          : 'Kurtarma Düdüğü 3200 Hz — Başlatmak için dokunun',
      child: GestureDetector(
        key: const Key('rescue_siren_button'),
        behavior: HitTestBehavior.opaque,
        onTap: widget.onTap,
        child: AnimatedBuilder(
          animation: _pulseController,
          builder: (BuildContext context, _) {
            final pulse = _shouldPulse ? _pulseController.value : 0.0;

            final Color glowColor;
            final Color ringColor;
            final List<Color> gradientColors;
            final Color fgColor;
            final IconData icon;
            final String label;
            final String sublabel;

            if (widget.isActive && widget.isSilenced) {
              glowColor = CnwTheme.infoBlue;
              ringColor = CnwTheme.infoBlue;
              gradientColors = const <Color>[
                Color(0xFF38BDF8),
                CnwTheme.infoBlue,
                Color(0xFF1D4ED8),
              ];
              fgColor = Colors.white;
              icon = Icons.hearing_rounded;
              label = 'SUSTU';
              sublabel = '30 sn';
            } else if (widget.isActive) {
              glowColor = Color.lerp(
                const Color(0xFFFACC15),
                const Color(0xFFEA580C),
                pulse,
              )!;
              ringColor = Color.lerp(
                Colors.white,
                const Color(0xFFFDE047),
                pulse,
              )!;
              gradientColors = <Color>[
                Color.lerp(
                  const Color(0xFFFEF08A),
                  const Color(0xFFFBBF24),
                  pulse,
                )!,
                CnwTheme.warningAmber,
                const Color(0xFFEA580C),
              ];
              fgColor = Colors.black;
              icon = Icons.volume_off_rounded;
              label = 'DÜDÜK';
              sublabel = 'AKTİF';
            } else {
              glowColor = CnwTheme.warningAmber;
              ringColor = CnwTheme.warningAmber.withAlpha(180);
              gradientColors = const <Color>[
                Color(0xFF1E293B),
                Color(0xFF0F172A),
              ];
              fgColor = CnwTheme.warningAmber;
              icon = Icons.campaign_rounded;
              label = 'Düdük';
              sublabel = '3200Hz';
            }

            return Container(
              width: 74,
              height: 74,
              decoration: BoxDecoration(
                shape: BoxShape.circle,
                gradient: RadialGradient(colors: gradientColors),
                border: Border.all(
                  color: ringColor,
                  width: widget.isActive ? 2.5 + (pulse * 1.5) : 2.0,
                ),
                boxShadow: <BoxShadow>[
                  BoxShadow(
                    color: glowColor.withAlpha(
                      widget.isActive ? (140 + (pulse * 95).round()) : 55,
                    ),
                    blurRadius: widget.isActive ? 14 + (pulse * 14) : 10,
                    spreadRadius: widget.isActive ? 2 + (pulse * 4) : 0,
                  ),
                ],
              ),
              child: Column(
                mainAxisAlignment: MainAxisAlignment.center,
                children: <Widget>[
                  Icon(icon, size: 24, color: fgColor),
                  const SizedBox(height: 1),
                  Text(
                    label,
                    style: TextStyle(
                      color: fgColor,
                      fontSize: 10,
                      fontWeight: FontWeight.w900,
                      height: 1.05,
                    ),
                  ),
                  Text(
                    sublabel,
                    style: TextStyle(
                      color: fgColor.withAlpha(220),
                      fontSize: 8.5,
                      fontWeight: FontWeight.w700,
                      height: 1.05,
                    ),
                  ),
                ],
              ),
            );
          },
        ),
      ),
    );
  }
}

class _StatusChip extends StatelessWidget {
  const _StatusChip({
    required this.icon,
    required this.label,
    required this.color,
  });

  final IconData icon;
  final String label;
  final Color color;

  @override
  Widget build(BuildContext context) {
    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 4),
      decoration: CnwTheme.glassDecoration(
        borderRadius: 20,
      ),
      child: Row(
        mainAxisSize: MainAxisSize.min,
        children: <Widget>[
          Icon(icon, size: 14, color: color),
          const SizedBox(width: 4),
          Text(
            label,
            style: TextStyle(
              color: color,
              fontSize: 12,
              fontWeight: FontWeight.w700,
            ),
          ),
        ],
      ),
    );
  }
}

class _MetricTile extends StatelessWidget {
  const _MetricTile({
    required this.label,
    required this.value,
    required this.color,
  });

  final String label;
  final String value;
  final Color color;

  @override
  Widget build(BuildContext context) {
    return CnwGlassCard(
      padding: const EdgeInsets.symmetric(vertical: 10, horizontal: 8),
      child: Column(
        children: <Widget>[
          Text(
            value,
            style: TextStyle(
              color: color,
              fontSize: 18,
              fontWeight: FontWeight.w900,
            ),
          ),
          const SizedBox(height: 2),
          Text(
            label,
            style: const TextStyle(
              color: CnwTheme.textSecondary,
              fontSize: 11,
              fontWeight: FontWeight.w600,
            ),
          ),
        ],
      ),
    );
  }
}
