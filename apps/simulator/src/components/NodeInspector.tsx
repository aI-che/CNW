import React from 'react';
import {
  AlertTriangle,
  Battery,
  CheckCircle2,
  Cpu,
  MapPin,
  Radio,
  ShieldAlert,
  Wifi,
} from 'lucide-react';
import { SimNode, worldToGps } from '../engine/index.js';

interface NodeInspectorProps {
  node: SimNode | null;
  simTimeMs: number;
  worldSizeM: number;
  originLat?: number;
  originLng?: number;
  onEmitSosFromNode: (nodeId: string) => void;
  onEmitSafeFromNode: (nodeId: string) => void;
}

const ROLE_META: Record<SimNode['role'], { label: string; cls: string }> = {
  VICTIM: { label: 'MAĞDUR', cls: 'badge-red' },
  RELAY: { label: 'RÖLE / DTN', cls: 'badge-blue' },
  GATEWAY: { label: 'GATEWAY', cls: 'badge-emerald' },
  ATTACKER: { label: 'SALDIRGAN', cls: 'badge-amber' },
};

export const NodeInspector: React.FC<NodeInspectorProps> = ({
  node,
  simTimeMs,
  worldSizeM,
  originLat,
  originLng,
  onEmitSosFromNode,
  onEmitSafeFromNode,
}) => {
  if (!node) {
    return (
      <div className="empty-state">
        <Cpu size={24} className="empty-icon" />
        <p>Harita üzerinde herhangi bir düğüme tıklayarak Ed25519 kimliğini, bataryasını, radyo menzilini ve MeshRouter kuyruğunu inceleyin.</p>
      </div>
    );
  }

  const gps = worldToGps(node.x, node.y, worldSizeM, originLat, originLng);
  const roleMeta = ROLE_META[node.role];
  const stats = node.router.getStats();
  const isWfdActive = node.wfdActiveUntilMs > simTimeMs;
  const batteryColor =
    node.batteryPct < 15 ? '#f59e0b' : node.batteryPct < 40 ? '#eab308' : '#10b981';

  return (
    <div className="inspector-card">
      <div className="inspector-header">
        <div>
          <div className="inspector-id-row">
            <span className="node-id-title">{node.id}</span>
            <span className={`badge ${roleMeta.cls}`}>{roleMeta.label}</span>
          </div>
          <div className="node-label-sub">{node.label}</div>
        </div>
      </div>

      <div className="inspector-grid">
        <div className="info-box">
          <span className="info-label">
            <MapPin size={12} /> Konum (GPS)
          </span>
          <span className="info-val mono">
            {gps.lat.toFixed(5)}, {gps.lng.toFixed(5)}
          </span>
          <span className="info-sub mono">
            ({Math.round(node.x)}m, {Math.round(node.y)}m)
            {node.speedMps > 0 ? ` • ${Math.round(node.speedMps)} m/s` : ''}
          </span>
        </div>

        <div className="info-box">
          <span className="info-label">
            <Battery size={12} /> Batarya & Mod
          </span>
          <div className="battery-row">
            <div className="battery-track">
              <div
                className="battery-fill"
                style={{ width: `${Math.round(node.batteryPct)}%`, background: batteryColor }}
              />
            </div>
            <span className="mono">{Math.round(node.batteryPct)}%</span>
          </div>
          <span className="info-sub">
            {node.survivalMode ? '⚠️ Hayatta Kalma Modu (<15%)' : 'Normal Çalışma'}
          </span>
        </div>
      </div>

      <div className="radio-chips">
        <span className="chip chip-ble">
          <Radio size={12} /> BLE {node.bleRangeM}m (Aktif)
        </span>
        <span className={`chip ${node.wfdEnabled && !node.survivalMode ? (isWfdActive ? 'chip-wfd-hot' : 'chip-wfd') : 'chip-off'}`}>
          <Wifi size={12} /> WFD {node.wfdRangeM}m{' '}
          {node.survivalMode
            ? '(Pil Koruma)'
            : !node.wfdEnabled
              ? '(Kapalı)'
              : isWfdActive
                ? '(Yayın Aktif)'
                : '(Hazır)'}
        </span>
      </div>

      <div className="crypto-strip mono">
        <div>
          <span className="muted">Trace ID:</span> {node.shortId}
        </div>
        <div>
          <span className="muted">Ed25519 PubKey:</span> {node.keyPair.publicKey.slice(0, 16)}…
        </div>
      </div>

      <div className="router-metrics">
        <div className="rm-cell">
          <span className="rm-num">{node.router.queue.size}</span>
          <span className="rm-lbl">DTN Kuyruk</span>
        </div>
        <div className="rm-cell">
          <span className="rm-num">{stats.accepted}</span>
          <span className="rm-lbl">Kabul</span>
        </div>
        <div className="rm-cell">
          <span className="rm-num">{stats.forwarded}</span>
          <span className="rm-lbl">Aktarılan</span>
        </div>
        <div className="rm-cell">
          <span className="rm-num">{node.packetsDroppedDup}</span>
          <span className="rm-lbl">Dedup</span>
        </div>
        <div className="rm-cell">
          <span className="rm-num text-amber">{node.packetsDroppedDos}</span>
          <span className="rm-lbl">DoS Ret</span>
        </div>
      </div>

      {node.role !== 'ATTACKER' && (
        <div className="inspector-actions">
          <button
            type="button"
            className="btn btn-sos btn-sm"
            onClick={() => onEmitSosFromNode(node.id)}
          >
            <AlertTriangle size={14} /> Bu Düğümden SOS
          </button>
          <button
            type="button"
            className="btn btn-safe btn-sm"
            onClick={() => onEmitSafeFromNode(node.id)}
          >
            <CheckCircle2 size={14} /> Güvendeyim
          </button>
        </div>
      )}

      {node.role === 'ATTACKER' && (
        <div className="attacker-note">
          <ShieldAlert size={14} /> Bu düğüm hız sınırını aşan flood ve sahte imzalı paketler göndererek mesh güvenliğini test eder.
        </div>
      )}
    </div>
  );
};
