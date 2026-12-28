import {
  AlertTriangle,
  ArrowRight,
  Battery,
  Bell,
  CheckCircle2,
  Clock,
  Copy,
  GitBranch,
  KeyRound,
  MapPin,
  Radio,
  ShieldCheck,
  Signal,
  Users,
  X,
} from 'lucide-react';
import { useState } from 'react';
import {
  formatCoordinates,
  formatDateTime,
  formatLatency,
  getBatteryStatus,
  getNotificationStatusLabel,
  getPriorityPillClass,
  getSignalMeta,
  getUrgencyInfo,
  shortPubKey,
} from '../lib/format';
import type { DisasterEvent } from '../types/events';
import { SignalBars } from './SignalBars';

interface EventDetailDrawerProps {
  event: DisasterEvent | null;
  onClose: () => void;
}

export function EventDetailDrawer({ event, onClose }: EventDetailDrawerProps) {
  const [copiedField, setCopiedField] = useState<string | null>(null);

  if (!event) return null;

  const urgency = event.nodeRole === 'SOS' ? getUrgencyInfo(event.urgency) : null;
  const battery = getBatteryStatus(event.batteryPct);
  const signal = getSignalMeta(event.rssiDbm);
  const latency = formatLatency(event.createdAt, event.receivedAt);
  const notifLabel = getNotificationStatusLabel(
    event.notificationStatus,
    event.notificationsSent,
    event.contactHashes.length,
  );

  const handleCopy = (label: string, text: string) => {
    if (navigator.clipboard) {
      navigator.clipboard.writeText(text).catch(() => {});
    }
    setCopiedField(label);
    window.setTimeout(() => setCopiedField(null), 1500);
  };

  const drawerRoleClass =
    event.nodeRole === 'SOS'
      ? 'drawer-sos'
      : event.nodeRole === 'GATEWAY'
        ? 'drawer-gw'
        : 'drawer-safe';

  return (
    <section
      className={`detail-drawer ${drawerRoleClass}`}
      aria-label="Paket Detayları"
    >
      <div className="drawer-header">
        <div className="drawer-title-group">
          <div className="drawer-badge-row">
            {event.nodeRole === 'SOS' ? (
              <span className="type-badge badge-sos lg">
                <AlertTriangle size={14} />
                {event.displayId ? `${event.displayId} · SOS` : 'ACİL YARDIM (SOS)'}
              </span>
            ) : event.nodeRole === 'GATEWAY' ? (
              <span className="type-badge badge-gw lg">
                <Radio size={14} />
                {event.displayId || event.gatewayId} · GATEWAY
              </span>
            ) : (
              <span className="type-badge badge-safe lg">
                <ShieldCheck size={14} />
                {event.displayId ? `${event.displayId} · GÜVENDEYİM` : 'GÜVENDEYİM (SAFE)'}
              </span>
            )}

            {event.priorityLabel && (
              <span className={`priority-pill ${getPriorityPillClass(event.priorityLabel)}`}>
                {event.priorityLabel}
              </span>
            )}
          </div>

          <div className="drawer-sub-badges">
            {event.category && <span className="category-tag">{event.category}</span>}
            {urgency && (
              <span
                className="urgency-pill"
                style={{ backgroundColor: urgency.badgeBg }}
              >
                {urgency.label}
              </span>
            )}
          </div>
        </div>

        <button
          type="button"
          className="drawer-close"
          onClick={onClose}
          aria-label="Detay panelini kapat"
        >
          <X size={18} />
        </button>
      </div>

      <div className="drawer-body">
        {(event.locationName || event.distanceLabel) && (
          <div className="detail-location-banner">
            <MapPin size={15} className="text-cyan" />
            <div>
              <strong>{event.locationName || 'Saha Konumu'}</strong>
              {event.distanceLabel && (
                <span className="distance-muted"> · {event.distanceLabel}</span>
              )}
              {event.statusLabel && (
                <div className="sub-hint">Durum: {event.statusLabel}</div>
              )}
            </div>
          </div>
        )}

        {event.note && (
          <div className="detail-note-box">
            <span className="detail-section-label">
              {event.nodeRole === 'GATEWAY' ? 'Gateway Açıklaması' : 'Afetzede Notu'}
            </span>
            <p>{event.note}</p>
          </div>
        )}

        <div className="detail-grid">
          <div className="detail-cell">
            <span className="detail-label">
              <KeyRound size={13} /> Gönderici PubKey
            </span>
            <div className="detail-value-row">
              <code className="mono-value" title={event.senderPubKey}>
                {shortPubKey(event.senderPubKey)}
              </code>
              <button
                type="button"
                className="icon-copy-btn"
                onClick={() => handleCopy('pubkey', event.senderPubKey)}
                title="Tam PubKey Kopyala"
              >
                <Copy size={12} />
                {copiedField === 'pubkey' && <span className="copied-tip">Kopyalandı</span>}
              </button>
            </div>
          </div>

          <div className="detail-cell">
            <span className="detail-label">
              <MapPin size={13} /> Koordinat &amp; Doğruluk
            </span>
            <div className="detail-value-row">
              <span className="mono-value">
                {formatCoordinates(event.lat, event.lng, event.accuracyM)}
              </span>
            </div>
          </div>

          <div className={`detail-cell ${battery.isCritical ? 'cell-critical' : ''}`}>
            <span className="detail-label">
              <Battery size={13} /> Batarya Durumu
            </span>
            <div className="battery-row">
              <div className="battery-bar-track">
                <div
                  className="battery-bar-fill"
                  style={{
                    width: `${battery.pct}%`,
                    backgroundColor: battery.color,
                  }}
                />
              </div>
              <span
                className={battery.isCritical ? 'battery-critical-pulse' : ''}
                style={{ color: battery.color, fontWeight: 600 }}
              >
                {battery.label}
              </span>
            </div>
          </div>

          {event.rssiDbm !== undefined && event.rssiDbm !== null ? (
            <div className="detail-cell">
              <span className="detail-label">
                <Signal size={13} /> Radyo Sinyali (RSSI)
              </span>
              <div className="signal-detail-row">
                <SignalBars rssiDbm={event.rssiDbm} />
                <span className="sub-hint">{signal.quality}</span>
              </div>
            </div>
          ) : (
            event.nodeRole === 'SOS' && (
              <div className="detail-cell">
                <span className="detail-label">
                  <Users size={13} /> Kişi Sayısı
                </span>
                <span className="detail-value">
                  {event.peopleCount ? `${event.peopleCount} kişi` : 'Belirtilmedi'}
                </span>
              </div>
            )
          )}

          {event.nodeRole === 'SOS' &&
            event.rssiDbm !== undefined &&
            event.rssiDbm !== null &&
            event.peopleCount && (
              <div className="detail-cell">
                <span className="detail-label">
                  <Users size={13} /> Kişi Sayısı
                </span>
                <span className="detail-value">{event.peopleCount} kişi</span>
              </div>
            )}

          <div className="detail-cell">
            <span className="detail-label">
              <Radio size={13} /> Gateway Kimliği
            </span>
            <span className="mono-value">{event.gatewayId}</span>
            {event.altGateways.length > 0 && (
              <span className="sub-hint">
                +{event.altGateways.length} alternatif ({event.altGateways.join(', ')})
              </span>
            )}
          </div>

          <div className="detail-cell">
            <span className="detail-label">
              <GitBranch size={13} /> Mesh Aktarım
            </span>
            <span className="detail-value">
              {event.hopCount} hop (Kalan TTL: {event.ttl})
            </span>
            {event.duplicateCount > 0 && (
              <span className="sub-hint">
                {event.duplicateCount} tekrarlı kopya tekilleştirildi
              </span>
            )}
          </div>
        </div>

        {event.nodeRole !== 'GATEWAY' && (
          <div className="detail-block">
            <span className="detail-section-label">
              <GitBranch size={13} /> Hop İzleme Zinciri (Trace)
            </span>
            <div className="hop-trace-list">
              <span className="hop-badge hop-origin">
                {event.displayId || shortPubKey(event.senderPubKey)}
              </span>
              {event.trace.length > 0 ? (
                event.trace.map((nodeId, idx) => (
                  <span key={`${nodeId}-${idx}`} className="hop-step">
                    <ArrowRight size={12} className="hop-arrow" />
                    <span className="hop-badge hop-relay">{nodeId}</span>
                  </span>
                ))
              ) : (
                <span className="hop-step">
                  <ArrowRight size={12} className="hop-arrow" />
                  <span className="hop-badge hop-direct">
                    {event.hopCount === 0 ? 'Doğrudan' : `${event.hopCount} ara düğüm`}
                  </span>
                </span>
              )}
              <span className="hop-step">
                <ArrowRight size={12} className="hop-arrow" />
                <span className="hop-badge hop-gateway">{event.gatewayId}</span>
              </span>
            </div>
          </div>
        )}

        <div className="detail-block">
          <span className="detail-section-label">
            <Clock size={13} /> Zamanlama &amp; Gecikme
          </span>
          <div className="timing-grid">
            <div>
              <span className="timing-label">Oluşturulma</span>
              <span className="timing-val">{formatDateTime(event.createdAt)}</span>
            </div>
            <div>
              <span className="timing-label">Sunucu Kabul</span>
              <span className="timing-val">{formatDateTime(event.receivedAt)}</span>
            </div>
            <div>
              <span className="timing-label">Mesh Gecikmesi</span>
              <span className="timing-val highlight-latency">{latency}</span>
            </div>
          </div>
        </div>

        {event.nodeRole !== 'GATEWAY' && (
          <div className="detail-block status-footer-block">
            <div className="notif-row">
              <Bell
                size={14}
                className={event.notificationStatus === 'sent' ? 'text-emerald' : ''}
              />
              <span>
                <strong>Yakın Bildirimi:</strong> {notifLabel}
              </span>
            </div>

            <div className="notif-row">
              <CheckCircle2
                size={14}
                className={event.ackReceived ? 'text-emerald' : 'text-muted'}
              />
              <span>
                <strong>Gateway ACK:</strong>{' '}
                {event.ackReceived
                  ? `Onaylandı (${event.ackAt ? formatDateTime(event.ackAt) : 'iletildi'})`
                  : 'Bekleniyor / Mesh dönüşü'}
              </span>
            </div>
          </div>
        )}

        <div className="packet-id-footer">
          <span>Paket ID:</span>
          <code>{event.packetId}</code>
        </div>
      </div>
    </section>
  );
}
