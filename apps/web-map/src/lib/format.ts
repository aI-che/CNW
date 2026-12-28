import type { NotificationStatus, UrgencyLevel } from '../types/events';

export function shortPubKey(pubKey: string): string {
  const clean = (pubKey || '').trim();
  if (!clean) return 'Bilinmiyor';
  if (clean.length <= 12) return clean;
  return `${clean.slice(0, 6)}…${clean.slice(-4)}`;
}

export function formatLatency(createdAt: number, receivedAt: number): string {
  if (!Number.isFinite(createdAt) || !Number.isFinite(receivedAt)) {
    return '—';
  }
  const diffMs = Math.max(0, receivedAt - createdAt);
  if (diffMs < 1000) {
    return `${Math.round(diffMs)} ms`;
  }
  const totalSeconds = diffMs / 1000;
  if (totalSeconds < 60) {
    return `${totalSeconds.toFixed(1)} sn`;
  }
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = Math.round(totalSeconds % 60);
  if (minutes < 60) {
    return seconds > 0 ? `${minutes} dk ${seconds} sn` : `${minutes} dk`;
  }
  const hours = Math.floor(minutes / 60);
  const remMin = minutes % 60;
  return remMin > 0 ? `${hours} sa ${remMin} dk` : `${hours} sa`;
}

export function formatTimestamp(ts: number): string {
  if (!Number.isFinite(ts) || ts <= 0) return '—';
  return new Date(ts).toLocaleTimeString('tr-TR', {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

export function formatDateTime(ts: number): string {
  if (!Number.isFinite(ts) || ts <= 0) return '—';
  return new Date(ts).toLocaleString('tr-TR', {
    day: '2-digit',
    month: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

export function formatRelativeTime(ts: number, now: number = Date.now()): string {
  if (!Number.isFinite(ts) || ts <= 0) return '—';
  const diffSec = Math.max(0, Math.floor((now - ts) / 1000));
  if (diffSec < 5) return 'az önce';
  if (diffSec < 60) return `${diffSec} sn önce`;
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return `${mins} dk önce`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours} sa önce`;
  const days = Math.floor(hours / 24);
  return `${days} gün önce`;
}

export function formatCoordinates(
  lat: number | null,
  lng: number | null,
  accuracyM?: number | null,
): string {
  if (lat === null || lng === null || !Number.isFinite(lat) || !Number.isFinite(lng)) {
    return 'Konum bilgisi yok';
  }
  const coord = `${lat.toFixed(5)}, ${lng.toFixed(5)}`;
  if (accuracyM !== undefined && accuracyM !== null && Number.isFinite(accuracyM)) {
    return `${coord} (±${Math.round(accuracyM)}m)`;
  }
  return coord;
}

export interface UrgencyMeta {
  level: UrgencyLevel;
  label: string;
  shortLabel: string;
  colorClass: string;
  badgeBg: string;
}

export function getUrgencyInfo(urgency?: number): UrgencyMeta {
  switch (urgency) {
    case 1:
      return {
        level: 1,
        label: 'Seviye 1 — Kritik / Enkaz',
        shortLabel: 'KRİTİK',
        colorClass: 'urgency-1',
        badgeBg: '#ef4444',
      };
    case 2:
      return {
        level: 2,
        label: 'Seviye 2 — Yaralı / Tıbbi',
        shortLabel: 'YARALI',
        colorClass: 'urgency-2',
        badgeBg: '#f97316',
      };
    default:
      return {
        level: 3,
        label: 'Seviye 3 — Mahsur / Yardım',
        shortLabel: 'MAHSUR',
        colorClass: 'urgency-3',
        badgeBg: '#eab308',
      };
  }
}

export interface BatteryMeta {
  pct: number;
  isCritical: boolean;
  isLow: boolean;
  label: string;
  color: string;
}

export function getBatteryStatus(batteryPct: number | null): BatteryMeta {
  if (batteryPct === null || !Number.isFinite(batteryPct)) {
    return {
      pct: 0,
      isCritical: false,
      isLow: false,
      label: 'Bilinmiyor',
      color: '#64748b',
    };
  }
  const pct = Math.max(0, Math.min(100, Math.round(batteryPct)));
  if (pct < 15) {
    return {
      pct,
      isCritical: true,
      isLow: true,
      label: `%${pct} (Hayatta Kalma Modu)`,
      color: '#ef4444',
    };
  }
  if (pct <= 35) {
    return {
      pct,
      isCritical: false,
      isLow: true,
      label: `%${pct} (Düşük)`,
      color: '#f59e0b',
    };
  }
  return {
    pct,
    isCritical: false,
    isLow: false,
    label: `%${pct}`,
    color: '#10b981',
  };
}

export interface SignalMeta {
  bars: 0 | 1 | 2 | 3 | 4;
  label: string;
  quality: string;
  color: string;
}

export function getSignalMeta(rssiDbm?: number | null): SignalMeta {
  if (rssiDbm === undefined || rssiDbm === null || !Number.isFinite(rssiDbm)) {
    return { bars: 0, label: '—', quality: 'Bilinmiyor', color: '#64748b' };
  }
  const rounded = Math.round(rssiDbm);
  if (rounded >= -65) {
    return { bars: 4, label: `${rounded} dBm`, quality: 'Mükemmel', color: '#22d3ee' };
  }
  if (rounded >= -78) {
    return { bars: 3, label: `${rounded} dBm`, quality: 'İyi', color: '#10b981' };
  }
  if (rounded >= -90) {
    return { bars: 2, label: `${rounded} dBm`, quality: 'Zayıf', color: '#f59e0b' };
  }
  return { bars: 1, label: `${rounded} dBm`, quality: 'Kritik Sinyal', color: '#ef4444' };
}

export function getPriorityPillClass(priorityLabel?: string): string {
  const norm = (priorityLabel || '').trim().toLowerCase();
  if (norm === 'acil' || norm === 'kritik') return 'prio-acil';
  if (norm === 'yüksek' || norm === 'yuksek') return 'prio-yuksek';
  if (norm === 'sistem' || norm === 'gateway') return 'prio-sistem';
  return 'prio-normal';
}

export function getNotificationStatusLabel(
  status: NotificationStatus,
  sentCount: number,
  contactCount: number,
): string {
  if (status === 'sent' && sentCount > 0) {
    return `${sentCount} yakına bildirim iletildi`;
  }
  if (status === 'sent') {
    return 'Yakın bildirimi tetiklendi';
  }
  if (status === 'pending' || contactCount > 0) {
    return `${contactCount} yakın için bildirim kuyrukta`;
  }
  return 'Kayıtlı yakın hash yok';
}
