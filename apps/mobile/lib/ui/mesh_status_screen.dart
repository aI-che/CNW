import 'package:flutter/material.dart';

import '../protocol/packet.dart';
import '../services/local_packet_store.dart';
import '../services/mesh_controller.dart';
import '../transport/mesh_transport.dart';
import 'theme.dart';

/// Formats a Unix millisecond timestamp into local `HH:mm:ss` (`SS:dd:sn`).
String formatPacketLocalTime(int timestampMs) {
  final dt = DateTime.fromMillisecondsSinceEpoch(timestampMs).toLocal();
  final hh = dt.hour.toString().padLeft(2, '0');
  final mm = dt.minute.toString().padLeft(2, '0');
  final ss = dt.second.toString().padLeft(2, '0');
  return '$hh:$mm:$ss';
}

/// 4-bar RSSI (`dBm`) signal strength indicator matching CNW Command Center HUD.
class RssiSignalBars extends StatelessWidget {
  const RssiSignalBars({
    super.key,
    required this.rssiDbm,
    this.showLabel = true,
  });

  /// Signal strength in dBm (e.g. -52 strong, -72 medium, -92 weak), or `null`
  /// when no neighbor radio signal is present.
  final int? rssiDbm;
  final bool showLabel;

  int get activeBarCount {
    final dbm = rssiDbm;
    if (dbm == null) return 0;
    if (dbm >= -60) return 4;
    if (dbm >= -75) return 3;
    if (dbm >= -88) return 2;
    return 1;
  }

  Color get signalColor {
    switch (activeBarCount) {
      case 4:
        return CnwTheme.safeGreen;
      case 3:
        return CnwTheme.infoBlue;
      case 2:
        return CnwTheme.warningAmber;
      case 1:
        return CnwTheme.sosRed;
      default:
        return CnwTheme.textSecondary;
    }
  }

  @override
  Widget build(BuildContext context) {
    final active = activeBarCount;
    final color = signalColor;
    const heights = <double>[6, 10, 14, 18];

    return Row(
      mainAxisSize: MainAxisSize.min,
      crossAxisAlignment: CrossAxisAlignment.end,
      children: <Widget>[
        Row(
          mainAxisSize: MainAxisSize.min,
          crossAxisAlignment: CrossAxisAlignment.end,
          children: List<Widget>.generate(4, (int index) {
            final isLit = index < active;
            return Container(
              width: 4,
              height: heights[index],
              margin: const EdgeInsets.only(right: 2.5),
              decoration: BoxDecoration(
                color: isLit ? color : CnwTheme.borderDark,
                borderRadius: BorderRadius.circular(2),
              ),
            );
          }),
        ),
        if (showLabel) ...<Widget>[
          const SizedBox(width: 6),
          Text(
            rssiDbm != null ? '$rssiDbm dBm' : '-- dBm',
            style: TextStyle(
              fontFamily: 'monospace',
              fontSize: 11,
              fontWeight: FontWeight.w700,
              color: rssiDbm != null ? color : CnwTheme.textSecondary,
            ),
          ),
        ],
      ],
    );
  }
}

/// Live Mesh Telemetry & Relay Status screen (`PRD.md` & `ROADMAP.md` Faz 4).
///
/// Displays neighbor count, 4-bar RSSI (`dBm`) signal quality, relayed packet
/// counter, Store-Carry-Forward queue, BLE/Wi-Fi Direct transport health,
/// Gateway sync status, and Battery Survival Mode (<15%) control.
class MeshStatusScreen extends StatelessWidget {
  const MeshStatusScreen({
    super.key,
    required this.controller,
  });

  final MeshController controller;

  int? _strongestPeerRssi(List<PeerDevice> peers) {
    if (peers.isEmpty) return null;
    var best = peers.first.rssi;
    for (final peer in peers) {
      if (peer.rssi > best) {
        best = peer.rssi;
      }
    }
    return best;
  }

  @override
  Widget build(BuildContext context) {
    return AnimatedBuilder(
      animation: controller,
      builder: (BuildContext context, _) {
        final ctrl = controller;
        final bestRssi = _strongestPeerRssi(ctrl.peers);
        return ListView(
          padding: const EdgeInsets.all(16),
          children: <Widget>[
            _buildRadioStatusRow(ctrl),
            const SizedBox(height: 10),
            _buildSummaryGrid(ctrl, bestRssi),
            const SizedBox(height: 14),
            _buildSurvivalCard(ctrl),
            const SizedBox(height: 14),
            _buildTransportCard(ctrl),
            const SizedBox(height: 14),
            _buildGatewayCard(ctrl),
            if (ctrl.peers.isNotEmpty) ...<Widget>[
              const SizedBox(height: 14),
              _buildPeersSection(ctrl.peers),
            ],
            const SizedBox(height: 14),
            _buildRecentPacketsSection(ctrl),
          ],
        );
      },
    );
  }

  Widget _buildRadioStatusRow(MeshController ctrl) {
    final statusText = ctrl.nearbyRadioStatus
        .replaceAll('Reklam + Tarama', 'Yayın + Tarama')
        .replaceAll('(Reklam)', '(Yayın)');
    final hasError = ctrl.permissionError != null ||
        statusText.contains('Hata') ||
        statusText.contains('İzin');
    final isActive =
        !hasError && (ctrl.isNearbyRunning || ctrl.isUdpRunning || ctrl.isBleRunning);

    final Color accent = hasError
        ? CnwTheme.sosRed
        : (isActive ? CnwTheme.safeGreen : CnwTheme.warningAmber);
    final IconData icon = hasError
        ? Icons.error_outline_rounded
        : (isActive ? Icons.sensors_rounded : Icons.sensors_off_rounded);

    return CnwGlassCard(
      key: const Key('nearby_radio_status_banner'),
      padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 8),
      borderColor: accent.withAlpha(140),
      child: Row(
        children: <Widget>[
          Icon(icon, color: accent, size: 18),
          const SizedBox(width: 8),
          Expanded(
            child: Text(
              statusText,
              style: TextStyle(
                color: accent,
                fontSize: 12,
                fontWeight: FontWeight.w800,
              ),
            ),
          ),
          if (!isActive)
            TextButton(
              key: const Key('retry_radio_button'),
              style: TextButton.styleFrom(
                padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 4),
                minimumSize: Size.zero,
                tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                foregroundColor: accent,
              ),
              onPressed: () {
                ctrl.retryRadioSetup();
              },
              child: const Text(
                'Yenile',
                style: TextStyle(fontSize: 11, fontWeight: FontWeight.w900),
              ),
            ),
        ],
      ),
    );
  }

  Widget _buildSummaryGrid(MeshController ctrl, int? bestRssi) {
    return Row(
      children: <Widget>[
        Expanded(
          child: CnwGlassCard(
            key: const Key('mesh_neighbor_count'),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: <Widget>[
                Row(
                  children: <Widget>[
                    const Icon(
                      Icons.hub_rounded,
                      color: CnwTheme.safeGreen,
                      size: 22,
                    ),
                    const Spacer(),
                    RssiSignalBars(
                      key: const Key('rssi_signal_bars'),
                      rssiDbm: bestRssi,
                    ),
                  ],
                ),
                const SizedBox(height: 8),
                Text(
                  '${ctrl.neighborCount}',
                  style: const TextStyle(
                    color: CnwTheme.safeGreen,
                    fontSize: 28,
                    fontWeight: FontWeight.w900,
                  ),
                ),
                const Text(
                  'Komşu Düğüm',
                  style: TextStyle(
                    color: CnwTheme.textSecondary,
                    fontSize: 12,
                    fontWeight: FontWeight.w600,
                  ),
                ),
              ],
            ),
          ),
        ),
        const SizedBox(width: 10),
        Expanded(
          child: _StatCard(
            key: const Key('mesh_relayed_count'),
            icon: Icons.repeat_rounded,
            title: 'Aktarılan Paket',
            value: '${ctrl.relayedPacketCount}',
            accent: CnwTheme.infoBlue,
          ),
        ),
      ],
    );
  }

  Widget _buildSurvivalCard(MeshController ctrl) {
    final autoTriggered =
        ctrl.batteryPct < MeshController.kSurvivalBatteryThreshold;

    return CnwGlassCard(
      padding: EdgeInsets.zero,
      borderColor: ctrl.survivalMode ? CnwTheme.warningAmber : null,
      child: Material(
        type: MaterialType.transparency,
        child: SwitchListTile(
          key: const Key('survival_mode_switch'),
          value: ctrl.survivalMode,
          activeTrackColor: CnwTheme.warningAmber.withAlpha(180),
          title: const Text(
            'Hayatta Kalma Modu (Düşük Pil)',
            style: TextStyle(fontWeight: FontWeight.w800, fontSize: 14),
          ),
          subtitle: Text(
            autoTriggered
                ? 'Pil %${ctrl.batteryPct} (<%15) — otomatik etkinleştirildi'
                : 'BLE duty-cycle taramayı yavaşlatır, Wi-Fi Direct yalnızca toplu aktarımda açılır',
            style: const TextStyle(color: CnwTheme.textSecondary, fontSize: 12),
          ),
          onChanged: autoTriggered
              ? null
              : (bool enabled) {
                  ctrl.setManualSurvivalMode(enabled);
                },
        ),
      ),
    );
  }

  Widget _buildTransportCard(MeshController ctrl) {
    final idShort = ctrl.identity?.shortId ?? '--------';
    return CnwGlassCard(
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Row(
            children: <Widget>[
              const Text(
                'Hibrit Taşıma Katmanı',
                style: TextStyle(fontWeight: FontWeight.w800, fontSize: 14),
              ),
              const Spacer(),
              Text(
                'ID: $idShort',
                style: const TextStyle(
                  fontFamily: 'monospace',
                  fontSize: 12,
                  color: CnwTheme.infoBlue,
                ),
              ),
            ],
          ),
          const SizedBox(height: 10),
          _TransportRow(
            icon: Icons.bluetooth_searching_rounded,
            name: 'BLE Mesh (Katman 1)',
            detail: ctrl.survivalMode
                ? 'Hayatta Kalma Tarama (35sn aralık)'
                : 'Sürekli Düşük Güç Tarama + GATT',
            active: ctrl.isBleRunning || ctrl.transports.isNotEmpty,
          ),
          const Divider(color: CnwTheme.borderDark, height: 18),
          _TransportRow(
            icon: Icons.wifi_tethering_rounded,
            name: 'Wi-Fi Direct / Multipeer (Katman 2)',
            detail: 'Yüksek Hızlı Store-Carry-Forward Toplu Senkronizasyon',
            active: ctrl.isWifiDirectRunning,
          ),
        ],
      ),
    );
  }

  Widget _buildGatewayCard(MeshController ctrl) {
    return CnwGlassCard(
      borderColor: ctrl.hasInternet ? CnwTheme.infoBlue : null,
      child: Row(
        children: <Widget>[
          Icon(
            ctrl.hasInternet
                ? Icons.cloud_done_rounded
                : Icons.cloud_off_rounded,
            color: ctrl.hasInternet
                ? CnwTheme.infoBlue
                : CnwTheme.textSecondary,
            size: 28,
          ),
          const SizedBox(width: 12),
          Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: <Widget>[
                Text(
                  ctrl.hasInternet
                      ? 'Gateway Modu Aktif'
                      : 'Çevrimdışı (Store-Carry-Forward)',
                  style: const TextStyle(
                    fontWeight: FontWeight.w800,
                    fontSize: 14,
                  ),
                ),
                const SizedBox(height: 2),
                Text(
                  'Kuyruk: ${ctrl.pendingQueueCount} • Sunucuya Yüklenen: ${ctrl.gatewayUploadedCount}',
                  style: const TextStyle(
                    color: CnwTheme.textSecondary,
                    fontSize: 12,
                  ),
                ),
              ],
            ),
          ),
          OutlinedButton(
            onPressed: () {
              ctrl.triggerGatewaySync();
            },
            child: const Text('Eşitle'),
          ),
        ],
      ),
    );
  }

  Widget _buildPeersSection(List<PeerDevice> peers) {
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: <Widget>[
        const Text(
          'Yakındaki Mesh Düğümleri (RSSI)',
          style: TextStyle(
            color: CnwTheme.textSecondary,
            fontSize: 12,
            fontWeight: FontWeight.w700,
          ),
        ),
        const SizedBox(height: 8),
        ...peers.map((PeerDevice peer) {
          return CnwGlassCard(
            margin: const EdgeInsets.only(bottom: 8),
            padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 10),
            child: Row(
              children: <Widget>[
                Icon(
                  peer.hasInternet
                      ? Icons.cell_tower_rounded
                      : Icons.bluetooth_connected_rounded,
                  color: peer.hasInternet
                      ? CnwTheme.infoBlue
                      : CnwTheme.safeGreen,
                  size: 20,
                ),
                const SizedBox(width: 10),
                Expanded(
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: <Widget>[
                      Text(
                        peer.name,
                        style: const TextStyle(
                          fontWeight: FontWeight.w700,
                          fontSize: 13,
                        ),
                      ),
                      Text(
                        peer.hasInternet
                            ? 'Gateway Köprüsü • ${peer.transport.name.toUpperCase()}'
                            : 'Aktarıcı Düğüm • ${peer.transport.name.toUpperCase()}',
                        style: const TextStyle(
                          color: CnwTheme.textSecondary,
                          fontSize: 11,
                        ),
                      ),
                    ],
                  ),
                ),
                RssiSignalBars(rssiDbm: peer.rssi),
              ],
            ),
          );
        }),
      ],
    );
  }

  Widget _buildRecentPacketsSection(MeshController ctrl) {
    final sortedPackets = List<StoredPacketRecord>.from(ctrl.recentPackets)
      ..sort((StoredPacketRecord a, StoredPacketRecord b) {
        final byCreated = b.packet.createdAt.compareTo(a.packet.createdAt);
        if (byCreated != 0) return byCreated;
        return b.receivedAtMs.compareTo(a.receivedAtMs);
      });

    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: <Widget>[
        const Text(
          'Yerel Kuyruk & Taşınan Paketler',
          style: TextStyle(
            color: CnwTheme.textSecondary,
            fontSize: 12,
            fontWeight: FontWeight.w700,
          ),
        ),
        const SizedBox(height: 8),
        if (sortedPackets.isEmpty)
          const CnwGlassCard(
            child: Text(
              'Henüz yerel kuyrukta paket yok. Çevredeki SOS/Güvendeyim paketleri otomatik olarak burada görünecektir.',
              style: TextStyle(color: CnwTheme.textSecondary, fontSize: 13),
            ),
          )
        else
          ...sortedPackets.take(15).map(_buildPacketTile),
      ],
    );
  }

  Widget _buildPacketTile(StoredPacketRecord rec) {
    final p = rec.packet;
    final payload = p.payload;
    final isTest = payload is SosPayload && payload.isTest;
    final isSilenceControl = p.type == PacketType.control &&
        payload is ControlPayload &&
        payload.command == ControlPayload.cmdSilenceSirens;

    final Color badgeColor;
    final String badgeText;
    final String titleText;

    switch (p.type) {
      case PacketType.sos:
        badgeColor = CnwTheme.sosRed;
        badgeText = 'SOS';
        titleText = 'SOS • ACİL YARDIM';
      case PacketType.safe:
        badgeColor = CnwTheme.safeGreen;
        badgeText = 'İYİ';
        titleText = 'GÜVENDEYİM';
      case PacketType.control:
        badgeColor = CnwTheme.warningAmber;
        badgeText = isSilenceControl ? 'SUS' : 'KNT';
        titleText = isSilenceControl
            ? 'SİREN SUSTUR (${(payload as ControlPayload).durationSec} sn)'
            : (payload is ControlPayload ? payload.command : 'KONTROL');
      case PacketType.ack:
        badgeColor = CnwTheme.infoBlue;
        badgeText = 'ACK';
        titleText = 'MERKEZ ONAYI (ACK)';
      case PacketType.beacon:
        badgeColor = CnwTheme.textSecondary;
        badgeText = 'BCN';
        titleText = 'KOMŞU SİNYALİ';
    }

    final timeLabel = formatPacketLocalTime(p.createdAt);
    final statusLabel = rec.isAcknowledged
        ? 'ACK Alındı'
        : (rec.isUploaded ? 'Gateway Yüklendi' : 'Kuyrukta');

    return CnwGlassCard(
      key: Key('packet_tile_${p.packetId}'),
      margin: const EdgeInsets.only(bottom: 8),
      padding: EdgeInsets.zero,
      borderColor: badgeColor.withAlpha(110),
      child: Material(
        type: MaterialType.transparency,
        child: ListTile(
          dense: true,
          leading: CircleAvatar(
            backgroundColor: badgeColor.withAlpha(46),
            child: Text(
              badgeText,
              style: TextStyle(
                color: badgeColor,
                fontSize: 10,
                fontWeight: FontWeight.w900,
              ),
            ),
          ),
          title: Row(
            children: <Widget>[
              Flexible(
                child: Text(
                  titleText,
                  overflow: TextOverflow.ellipsis,
                  style: TextStyle(
                    color: badgeColor,
                    fontWeight: FontWeight.w800,
                    fontSize: 13,
                  ),
                ),
              ),
              if (isTest) ...<Widget>[
                const SizedBox(width: 6),
                Container(
                  key: Key('packet_test_badge_${p.packetId}'),
                  padding:
                      const EdgeInsets.symmetric(horizontal: 6, vertical: 2),
                  decoration: BoxDecoration(
                    color: CnwTheme.infoBlue.withAlpha(48),
                    borderRadius: BorderRadius.circular(6),
                    border: Border.all(
                      color: CnwTheme.infoBlue.withAlpha(160),
                    ),
                  ),
                  child: const Text(
                    'TEST',
                    style: TextStyle(
                      color: CnwTheme.infoBlue,
                      fontSize: 9,
                      fontWeight: FontWeight.w900,
                      letterSpacing: 0.5,
                    ),
                  ),
                ),
              ],
            ],
          ),
          subtitle: Text(
            'Hop: ${p.hopCount} • TTL: ${p.ttl} • ID: ${p.packetId.substring(0, 8)} • $statusLabel',
            style: const TextStyle(color: CnwTheme.textSecondary, fontSize: 11),
          ),
          trailing: Row(
            mainAxisSize: MainAxisSize.min,
            children: <Widget>[
              Text(
                timeLabel,
                style: const TextStyle(
                  fontFamily: 'monospace',
                  fontSize: 11,
                  fontWeight: FontWeight.w700,
                  color: CnwTheme.textSecondary,
                ),
              ),
              const SizedBox(width: 6),
              Icon(
                rec.isAcknowledged
                    ? Icons.verified_rounded
                    : (rec.isUploaded
                        ? Icons.cloud_done_outlined
                        : Icons.schedule_rounded),
                color: rec.isAcknowledged
                    ? CnwTheme.safeGreen
                    : CnwTheme.textSecondary,
                size: 18,
              ),
            ],
          ),
        ),
      ),
    );
  }
}

class _StatCard extends StatelessWidget {
  const _StatCard({
    super.key,
    required this.icon,
    required this.title,
    required this.value,
    required this.accent,
  });

  final IconData icon;
  final String title;
  final String value;
  final Color accent;

  @override
  Widget build(BuildContext context) {
    return CnwGlassCard(
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Icon(icon, color: accent, size: 22),
          const SizedBox(height: 8),
          Text(
            value,
            style: TextStyle(
              color: accent,
              fontSize: 28,
              fontWeight: FontWeight.w900,
            ),
          ),
          Text(
            title,
            style: const TextStyle(
              color: CnwTheme.textSecondary,
              fontSize: 12,
              fontWeight: FontWeight.w600,
            ),
          ),
        ],
      ),
    );
  }
}

class _TransportRow extends StatelessWidget {
  const _TransportRow({
    required this.icon,
    required this.name,
    required this.detail,
    required this.active,
  });

  final IconData icon;
  final String name;
  final String detail;
  final bool active;

  @override
  Widget build(BuildContext context) {
    return Row(
      children: <Widget>[
        Icon(
          icon,
          color: active ? CnwTheme.infoBlue : CnwTheme.textSecondary,
          size: 22,
        ),
        const SizedBox(width: 10),
        Expanded(
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: <Widget>[
              Text(
                name,
                style: const TextStyle(
                  fontWeight: FontWeight.w700,
                  fontSize: 13,
                ),
              ),
              Text(
                detail,
                style: const TextStyle(
                  color: CnwTheme.textSecondary,
                  fontSize: 11,
                ),
              ),
            ],
          ),
        ),
        Container(
          padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 3),
          decoration: BoxDecoration(
            color: (active ? CnwTheme.infoBlue : CnwTheme.textSecondary)
                .withAlpha(42),
            borderRadius: BorderRadius.circular(12),
          ),
          child: Text(
            active ? 'AKTİF' : 'BEKLEMEDE',
            style: TextStyle(
              color: active ? CnwTheme.infoBlue : CnwTheme.textSecondary,
              fontSize: 10,
              fontWeight: FontWeight.w800,
            ),
          ),
        ),
      ],
    );
  }
}
