import { describe, expect, it } from 'vitest';
import {
  formatCoordinates,
  formatLatency,
  formatRelativeTime,
  getBatteryStatus,
  getNotificationStatusLabel,
  getPriorityPillClass,
  getSignalMeta,
  getUrgencyInfo,
  shortPubKey,
} from '../lib/format';

describe('format utilities', () => {
  it('shortens long Ed25519 public keys', () => {
    expect(shortPubKey('a1b2c3d4e5f60718293a4b5c6d7e8f90')).toBe('a1b2c3…8f90');
    expect(shortPubKey('shortkey')).toBe('shortkey');
    expect(shortPubKey('')).toBe('Bilinmiyor');
  });

  it('formats latency across ms, seconds, minutes, and hours', () => {
    const t0 = 1700000000000;
    expect(formatLatency(t0, t0 + 420)).toBe('420 ms');
    expect(formatLatency(t0, t0 + 2500)).toBe('2.5 sn');
    expect(formatLatency(t0, t0 + 125000)).toBe('2 dk 5 sn');
    expect(formatLatency(t0, t0 + 3660000)).toBe('1 sa 1 dk');
    expect(formatLatency(t0 + 5000, t0)).toBe('0 ms');
  });

  it('formats relative time in Turkish', () => {
    const now = 1700000100000;
    expect(formatRelativeTime(now - 2000, now)).toBe('az önce');
    expect(formatRelativeTime(now - 35000, now)).toBe('35 sn önce');
    expect(formatRelativeTime(now - 180000, now)).toBe('3 dk önce');
    expect(formatRelativeTime(now - 7200000, now)).toBe('2 sa önce');
  });

  it('formats coordinates with optional accuracy', () => {
    expect(formatCoordinates(36.2048, 36.156, 15.4)).toBe(
      '36.20480, 36.15600 (±15m)',
    );
    expect(formatCoordinates(36.2048, 36.156, null)).toBe('36.20480, 36.15600');
    expect(formatCoordinates(null, null)).toBe('Konum bilgisi yok');
  });

  it('returns correct urgency metadata for levels 1, 2, and 3', () => {
    expect(getUrgencyInfo(1).shortLabel).toBe('KRİTİK');
    expect(getUrgencyInfo(2).shortLabel).toBe('YARALI');
    expect(getUrgencyInfo(3).shortLabel).toBe('MAHSUR');
    expect(getUrgencyInfo(undefined).level).toBe(3);
  });

  it('flags critical battery survival mode strictly under 15%', () => {
    const crit = getBatteryStatus(14);
    expect(crit.isCritical).toBe(true);
    expect(crit.label).toContain('Hayatta Kalma Modu');

    const ok = getBatteryStatus(82);
    expect(ok.isCritical).toBe(false);
    expect(ok.isLow).toBe(false);
  });

  it('maps RSSI dBm values to 4-bar signal quality metadata', () => {
    expect(getSignalMeta(-48)).toMatchObject({ bars: 4, label: '-48 dBm' });
    expect(getSignalMeta(-72)).toMatchObject({ bars: 3, label: '-72 dBm' });
    expect(getSignalMeta(-88)).toMatchObject({ bars: 2, label: '-88 dBm' });
    expect(getSignalMeta(-94)).toMatchObject({ bars: 1, label: '-94 dBm' });
    expect(getSignalMeta(null)).toMatchObject({ bars: 0, label: '—' });
  });

  it('maps Turkish priority labels to pill classes', () => {
    expect(getPriorityPillClass('Acil')).toBe('prio-acil');
    expect(getPriorityPillClass('Yüksek')).toBe('prio-yuksek');
    expect(getPriorityPillClass('Sistem')).toBe('prio-sistem');
    expect(getPriorityPillClass('Normal')).toBe('prio-normal');
  });

  it('formats relative notification status labels', () => {
    expect(getNotificationStatusLabel('sent', 2, 2)).toBe('2 yakına bildirim iletildi');
    expect(getNotificationStatusLabel('pending', 0, 3)).toBe(
      '3 yakın için bildirim kuyrukta',
    );
    expect(getNotificationStatusLabel('none', 0, 0)).toBe('Kayıtlı yakın hash yok');
  });
});
