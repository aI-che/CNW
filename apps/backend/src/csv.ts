import {
  createSignedPacket,
  DEFAULT_PRIORITY_BY_TYPE,
  DEFAULT_TTL,
  deriveShortNodeId,
  generateKeyPair,
  hashContact,
  MAX_NOTE_BYTES,
  type BeaconPayload,
  type MeshPacket,
  type SafePayload,
  type SosPayload,
  type Urgency,
} from '@cnw/protocol';
import type { EventMeta, NodeRole, StoredEvent } from './types.js';

export const CSV_HEADERS = [
  'id',
  'tur',
  'durum',
  'konum',
  'aciklama',
  'mesafe',
  'batarya_yuzde',
  'hop_sayisi',
  'sinyal_rssi',
  'zaman_damgasi',
  'oncelik',
] as const;

interface HatayCoord {
  lat: number;
  lng: number;
}

const HATAY_LOCATIONS: ReadonlyArray<{ keys: string[]; coord: HatayCoord }> = [
  { keys: ['cebrail'], coord: { lat: 36.2048, lng: 36.1560 } },
  { keys: ['akevler'], coord: { lat: 36.2115, lng: 36.1505 } },
  { keys: ['ataturk parki', 'atatürk parkı', 'ataturk'], coord: { lat: 36.2025, lng: 36.1610 } },
  { keys: ['armutlu'], coord: { lat: 36.1885, lng: 36.1510 } },
  { keys: ['cekmece', 'çekmece'], coord: { lat: 36.1895, lng: 36.1380 } },
  { keys: ['cetillik', 'çetillik'], coord: { lat: 36.2065, lng: 36.1645 } },
];

const FALLBACK_ANTAKYA: HatayCoord = { lat: 36.2021, lng: 36.1604 };

function normalizeTurkish(input: string): string {
  return input
    .trim()
    .toLocaleLowerCase('tr-TR')
    .replace(/ğ/g, 'g')
    .replace(/ü/g, 'u')
    .replace(/ş/g, 's')
    .replace(/ı/g, 'i')
    .replace(/İ/g, 'i')
    .replace(/ö/g, 'o')
    .replace(/ç/g, 'c');
}

export function resolveHatayCoords(locationName: string, rowIndex: number): HatayCoord {
  const norm = normalizeTurkish(locationName);
  for (const entry of HATAY_LOCATIONS) {
    if (entry.keys.some((k) => norm.includes(normalizeTurkish(k)))) {
      return entry.coord;
    }
  }
  // Small deterministic jitter near Antakya center so unknown rows remain distinct on map
  const angle = (rowIndex * 137.5 * Math.PI) / 180;
  const radius = 0.002 + (rowIndex % 5) * 0.0008;
  return {
    lat: Number((FALLBACK_ANTAKYA.lat + Math.cos(angle) * radius).toFixed(5)),
    lng: Number((FALLBACK_ANTAKYA.lng + Math.sin(angle) * radius).toFixed(5)),
  };
}

/**
 * RFC-4180 compliant CSV parser supporting quoted fields, embedded commas, and CRLF/LF.
 */
export function parseCsvRecords(csvText: string): Array<Record<string, string>> {
  const cleaned = csvText.replace(/^\uFEFF/, '');
  const rows: string[][] = [];
  let currentRow: string[] = [];
  let currentField = '';
  let inQuotes = false;

  for (let i = 0; i < cleaned.length; i++) {
    const ch = cleaned[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (cleaned[i + 1] === '"') {
          currentField += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        currentField += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      currentRow.push(currentField.trim());
      currentField = '';
    } else if (ch === '\r') {
      if (cleaned[i + 1] === '\n') i += 1;
      currentRow.push(currentField.trim());
      if (currentRow.some((cell) => cell.length > 0)) {
        rows.push(currentRow);
      }
      currentRow = [];
      currentField = '';
    } else if (ch === '\n') {
      currentRow.push(currentField.trim());
      if (currentRow.some((cell) => cell.length > 0)) {
        rows.push(currentRow);
      }
      currentRow = [];
      currentField = '';
    } else {
      currentField += ch;
    }
  }

  if (currentField.length > 0 || currentRow.length > 0) {
    currentRow.push(currentField.trim());
    if (currentRow.some((cell) => cell.length > 0)) {
      rows.push(currentRow);
    }
  }

  if (rows.length < 2) {
    return [];
  }

  const headers = rows[0]!.map((h) => normalizeTurkish(h));
  const records: Array<Record<string, string>> = [];

  for (let r = 1; r < rows.length; r++) {
    const cells = rows[r]!;
    const rec: Record<string, string> = {};
    for (let c = 0; c < headers.length; c++) {
      const key = headers[c];
      if (key) {
        rec[key] = cells[c] ?? '';
      }
    }
    records.push(rec);
  }

  return records;
}

function parseRelativeTimestamp(raw: string, nowMs: number): number {
  const trimmed = raw.trim();
  if (!trimmed) return nowMs;
  const norm = normalizeTurkish(trimmed);

  if (norm === 'canli' || norm === 'simdi' || norm === 'now') {
    return nowMs;
  }

  const minMatch = norm.match(/(\d+)\s*(dk|dakika|m)/);
  if (minMatch) {
    return Math.max(0, nowMs - Number.parseInt(minMatch[1]!, 10) * 60_000);
  }

  const hrMatch = norm.match(/(\d+)\s*(sa|saat|h)/);
  if (hrMatch) {
    return Math.max(0, nowMs - Number.parseInt(hrMatch[1]!, 10) * 3_600_000);
  }

  const secMatch = norm.match(/(\d+)\s*(sn|saniye|s)/);
  if (secMatch) {
    return Math.max(0, nowMs - Number.parseInt(secMatch[1]!, 10) * 1000);
  }

  const numeric = Number(trimmed);
  if (Number.isFinite(numeric) && numeric > 1_000_000_000_000) {
    return Math.round(numeric);
  }

  const parsedDate = Date.parse(trimmed);
  if (Number.isFinite(parsedDate)) {
    return parsedDate;
  }

  return nowMs;
}

function parseRssiDbm(raw: string): number | undefined {
  const match = raw.match(/-?\d+/);
  if (!match) return undefined;
  const val = Number.parseInt(match[0], 10);
  return Number.isFinite(val) ? val : undefined;
}

function parsePeopleCount(description: string): number | undefined {
  const match = description.match(/(\d+)\s*(ki[sş]i|person|people)/i);
  if (!match) return undefined;
  const val = Number.parseInt(match[1]!, 10);
  if (!Number.isFinite(val) || val < 1) return undefined;
  return Math.min(255, val);
}

function truncateUtf8(input: string, maxBytes: number): string {
  const encoder = new TextEncoder();
  if (encoder.encode(input).length <= maxBytes) return input;
  let out = '';
  for (const ch of input) {
    const next = out + ch;
    if (encoder.encode(next).length > maxBytes) break;
    out = next;
  }
  return out;
}

function detectNodeRole(rec: Record<string, string>): NodeRole {
  const id = (rec.id ?? '').toUpperCase();
  const tur = normalizeTurkish(rec.tur ?? '');
  const durum = normalizeTurkish(rec.durum ?? '');
  const oncelik = normalizeTurkish(rec.oncelik ?? '');

  if (tur.includes('gateway') || id.startsWith('GW') || oncelik === 'sistem') {
    return 'GATEWAY';
  }
  if (id.includes('SAFE') || durum.includes('guvende') || tur.includes('toplanma')) {
    return 'SAFE';
  }
  return 'SOS';
}

function detectUrgency(rec: Record<string, string>): Urgency {
  const oncelik = normalizeTurkish(rec.oncelik ?? '');
  const durum = normalizeTurkish(rec.durum ?? '');
  if (oncelik === 'acil' || durum.includes('kritik')) return 1;
  if (oncelik === 'yuksek' || durum.includes('tibbi') || durum.includes('yarali')) return 2;
  return 3;
}

export interface CsvImportedPacket {
  packet: MeshPacket;
  gatewayId: string;
  meta: EventMeta;
}

export function buildSignedPacketsFromCsv(
  csvText: string,
  nowMs = Date.now(),
): CsvImportedPacket[] {
  const records = parseCsvRecords(csvText);
  if (records.length === 0) return [];

  // Identify primary gateway ID if present in the CSV (defaults to GW-01)
  const gwRecord = records.find((r) => detectNodeRole(r) === 'GATEWAY');
  const primaryGatewayId = gwRecord?.id?.trim() || 'GW-01';

  const results: CsvImportedPacket[] = [];

  for (let i = 0; i < records.length; i++) {
    const rec = records[i]!;
    const displayId = rec.id?.trim() || `#CNW-${i + 1}`;
    const category = rec.tur?.trim() || undefined;
    const statusLabel = rec.durum?.trim() || undefined;
    const locationName = rec.konum?.trim() || 'Antakya';
    const description = rec.aciklama?.trim() || '';
    const distanceLabel = rec.mesafe?.trim() || undefined;
    const priorityLabel = rec.oncelik?.trim() || undefined;
    const rssiDbm = parseRssiDbm(rec.sinyal_rssi ?? '');

    const batteryRaw = Number.parseInt(rec.batarya_yuzde ?? '80', 10);
    const batteryPct = Number.isFinite(batteryRaw)
      ? Math.max(0, Math.min(100, batteryRaw))
      : 80;

    const hopRaw = Number.parseInt(rec.hop_sayisi ?? '0', 10);
    const hopCount = Number.isFinite(hopRaw) ? Math.max(0, Math.min(14, hopRaw)) : 0;
    const ttl = Math.max(1, DEFAULT_TTL - hopCount);
    const createdAt = parseRelativeTimestamp(rec.zaman_damgasi ?? '', nowMs);
    const coord = resolveHatayCoords(locationName, i);
    const nodeRole = detectNodeRole(rec);

    const senderKeyPair = generateKeyPair();
    const trace = Array.from({ length: hopCount }, () =>
      deriveShortNodeId(generateKeyPair().publicKey),
    );
    const truncatedNote = description ? truncateUtf8(description, MAX_NOTE_BYTES) : undefined;

    const meta: EventMeta = {
      displayId,
      category,
      statusLabel,
      locationName,
      distanceLabel,
      rssiDbm,
      priorityLabel,
      nodeRole,
      ...(description ? { noteOverride: description } : {}),
    };

    if (nodeRole === 'GATEWAY') {
      const payload: BeaconPayload = {
        batteryPct,
        transports: ['BLE', 'WFD', 'GW'],
        lat: coord.lat,
        lng: coord.lng,
      };
      const packet = createSignedPacket<BeaconPayload>(
        {
          type: 'BEACON',
          priority: DEFAULT_PRIORITY_BY_TYPE.BEACON,
          ttl,
          hopCount,
          createdAt,
          payload,
          trace,
        },
        senderKeyPair,
      );
      results.push({ packet, gatewayId: displayId, meta });
    } else if (nodeRole === 'SAFE') {
      const payload: SafePayload = {
        lat: coord.lat,
        lng: coord.lng,
        accuracyM: 15,
        batteryPct,
        ...(truncatedNote ? { note: truncatedNote } : {}),
        contactHashes: [hashContact(`hatay-${displayId.toLowerCase()}@cnw.local`)],
      };
      const packet = createSignedPacket<SafePayload>(
        {
          type: 'SAFE',
          priority: DEFAULT_PRIORITY_BY_TYPE.SAFE,
          ttl,
          hopCount,
          createdAt,
          payload,
          trace,
        },
        senderKeyPair,
      );
      results.push({ packet, gatewayId: primaryGatewayId, meta });
    } else {
      const peopleCount = parsePeopleCount(description);
      const payload: SosPayload = {
        lat: coord.lat,
        lng: coord.lng,
        accuracyM: 12,
        batteryPct,
        urgency: detectUrgency(rec),
        ...(peopleCount !== undefined ? { peopleCount } : {}),
        ...(truncatedNote ? { note: truncatedNote } : {}),
        contactHashes: [hashContact(`hatay-${displayId.toLowerCase()}@cnw.local`)],
      };
      const packet = createSignedPacket<SosPayload>(
        {
          type: 'SOS',
          priority: DEFAULT_PRIORITY_BY_TYPE.SOS,
          ttl,
          hopCount,
          createdAt,
          payload,
          trace,
        },
        senderKeyPair,
      );
      results.push({ packet, gatewayId: primaryGatewayId, meta });
    }
  }

  return results;
}

function escapeCsvCell(value: string): string {
  if (/[",\r\n]/.test(value)) {
    return `"${value.replace(/"/g, '""')}"`;
  }
  return value;
}

function formatRelativeTimeTr(createdAt: number, nowMs: number, isGateway: boolean): string {
  if (isGateway) return 'Canlı';
  const diffSec = Math.max(0, Math.floor((nowMs - createdAt) / 1000));
  if (diffSec < 60) return 'Canlı';
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin} dk önce`;
  const diffHr = Math.floor(diffMin / 60);
  return `${diffHr} sa önce`;
}

function defaultCategory(ev: StoredEvent): string {
  if (ev.category) return ev.category;
  if (ev.nodeRole === 'GATEWAY' || ev.type === 'BEACON') return 'GATEWAY';
  if (ev.type === 'SAFE') return 'TOPLANMA ALANI';
  if (ev.urgency === 1) return 'ENKAZ TESPİTİ';
  if (ev.urgency === 2) return 'TIBBİ & OKSİJEN';
  return 'ACİL YARDIM';
}

function defaultStatusLabel(ev: StoredEvent): string {
  if (ev.statusLabel) return ev.statusLabel;
  if (ev.nodeRole === 'GATEWAY' || ev.type === 'BEACON') return 'Aktif';
  if (ev.type === 'SAFE') return 'Güvendeyim';
  if (ev.urgency === 2) return 'Tıbbi Acil';
  return 'Kritik SOS';
}

function defaultPriorityLabel(ev: StoredEvent): string {
  if (ev.priorityLabel) return ev.priorityLabel;
  if (ev.nodeRole === 'GATEWAY' || ev.type === 'BEACON') return 'Sistem';
  if (ev.type === 'SAFE') return 'Normal';
  if (ev.urgency === 1) return 'Acil';
  return 'Yüksek';
}

export function exportEventsToCsv(events: StoredEvent[], nowMs = Date.now()): string {
  const lines: string[] = [CSV_HEADERS.join(',')];

  for (const ev of events) {
    const isGateway = ev.nodeRole === 'GATEWAY' || ev.type === 'BEACON';
    const id =
      ev.displayId ??
      (isGateway ? ev.gatewayId : `#${ev.type}-${ev.packetId.slice(0, 6).toUpperCase()}`);
    const tur = defaultCategory(ev);
    const durum = defaultStatusLabel(ev);
    const konum =
      ev.locationName ??
      (ev.lat !== null && ev.lng !== null
        ? `${ev.lat.toFixed(4)}, ${ev.lng.toFixed(4)}`
        : 'Bilinmiyor');
    const aciklama = ev.note ?? '';
    const mesafe = ev.distanceLabel ?? (isGateway ? '0m' : `${ev.hopCount * 250}m`);
    const batarya = ev.batteryPct !== null ? String(ev.batteryPct) : '';
    const hop = String(ev.hopCount);
    const rssi = ev.rssiDbm !== undefined ? `${ev.rssiDbm} dBm` : isGateway ? '-48 dBm' : '-85 dBm';
    const zaman = formatRelativeTimeTr(ev.createdAt, nowMs, isGateway);
    const oncelik = defaultPriorityLabel(ev);

    const row = [
      id,
      tur,
      durum,
      konum,
      aciklama,
      mesafe,
      batarya,
      hop,
      rssi,
      zaman,
      oncelik,
    ].map(escapeCsvCell);

    lines.push(row.join(','));
  }

  return `${lines.join('\n')}\n`;
}
