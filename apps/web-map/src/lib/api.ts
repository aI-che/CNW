import type {
  ConnectionStatus,
  DemoEmitInput,
  DisasterEvent,
  WsMessage,
} from '../types/events';
import { extractEventsResponse, normalizeEvent } from './eventStore';

export function getApiUrl(): string {
  const envUrl = import.meta.env.VITE_API_URL as string | undefined;
  return (envUrl && envUrl.trim() ? envUrl.trim() : 'http://localhost:4000').replace(
    /\/+$/,
    '',
  );
}

export function getWsUrl(): string {
  const envUrl = import.meta.env.VITE_WS_URL as string | undefined;
  if (envUrl && envUrl.trim()) {
    return envUrl.trim();
  }
  const api = getApiUrl();
  const wsBase = api.replace(/^http/, 'ws');
  return `${wsBase}/ws/events`;
}

export function getExportCsvUrl(): string {
  return `${getApiUrl()}/api/v1/export/csv`;
}

export async function fetchInitialEvents(signal?: AbortSignal): Promise<DisasterEvent[]> {
  const res = await fetch(`${getApiUrl()}/api/v1/events`, {
    method: 'GET',
    headers: { Accept: 'application/json' },
    signal,
  });

  if (!res.ok) {
    throw new Error(`Sunucu hatası (${res.status})`);
  }

  const data: unknown = await res.json();
  return extractEventsResponse(data);
}

export interface CsvImportResult {
  imported: number;
  events: DisasterEvent[];
}

export async function loadHatayDemo(): Promise<CsvImportResult> {
  const res = await fetch(`${getApiUrl()}/api/v1/demo/load-hatay`, {
    method: 'POST',
    headers: { Accept: 'application/json' },
  });

  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(text || `Hatay CSV yüklenemedi (${res.status})`);
  }

  const data: unknown = await res.json();
  const events = extractEventsResponse(data);
  const imported =
    data && typeof data === 'object' && 'imported' in data
      ? Number((data as { imported: unknown }).imported) || events.length
      : events.length;

  return { imported, events };
}

export async function importCsvText(csv: string): Promise<CsvImportResult> {
  const res = await fetch(`${getApiUrl()}/api/v1/import/csv`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ csv }),
  });

  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(text || `CSV içe aktarılamadı (${res.status})`);
  }

  const data: unknown = await res.json();
  const events = extractEventsResponse(data);
  const imported =
    data && typeof data === 'object' && 'imported' in data
      ? Number((data as { imported: unknown }).imported) || events.length
      : events.length;

  return { imported, events };
}

function randomHex(bytes: number): string {
  const arr = new Uint8Array(bytes);
  if (typeof crypto !== 'undefined' && crypto.getRandomValues) {
    crypto.getRandomValues(arr);
  } else {
    for (let i = 0; i < bytes; i += 1) {
      arr[i] = Math.floor(Math.random() * 256);
    }
  }
  return Array.from(arr, (b) => b.toString(16).padStart(2, '0')).join('');
}

function buildDemoTrace(hopCount: number): string[] {
  const count = Math.max(0, Math.min(10, hopCount));
  const nodes: string[] = [];
  for (let i = 1; i <= count; i += 1) {
    nodes.push(`RLY-${randomHex(2).toUpperCase()}`);
  }
  return nodes;
}

export interface SendDemoResult {
  event: DisasterEvent | null;
  via: 'demo' | 'gateway';
}

/**
 * Sends a demo SOS or SAFE packet to `POST /api/v1/demo/emit`, falling back to
 * `POST /api/v1/gateway/packets` if `/demo/emit` is unavailable.
 */
export async function sendDemoPacket(input: DemoEmitInput): Promise<SendDemoResult> {
  const api = getApiUrl();
  const now = Date.now();
  const contactHashes = Array.from({ length: Math.max(0, input.contactCount) }, () =>
    randomHex(8),
  );
  const trace = buildDemoTrace(input.hopCount);

  const demoBody = {
    type: input.type,
    lat: input.lat,
    lng: input.lng,
    accuracyM: input.accuracyM,
    batteryPct: input.batteryPct,
    urgency: input.type === 'SOS' ? input.urgency : undefined,
    peopleCount: input.type === 'SOS' ? input.peopleCount : undefined,
    note: input.note.trim() || undefined,
    hopCount: input.hopCount,
    gatewayId: input.gatewayId.trim() || 'GW-01',
    contactHashes,
    trace,
  };

  const demoRes = await fetch(`${api}/api/v1/demo/emit`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify(demoBody),
  });

  if (demoRes.ok) {
    const json: unknown = await demoRes.json().catch(() => null);
    const normalized =
      normalizeEvent(json) ??
      (json && typeof json === 'object' && 'event' in json
        ? normalizeEvent((json as { event: unknown }).event)
        : null) ??
      (json && typeof json === 'object' && 'data' in json
        ? normalizeEvent((json as { data: unknown }).data)
        : null);
    return { event: normalized, via: 'demo' };
  }

  if (demoRes.status !== 404 && demoRes.status !== 405) {
    const text = await demoRes.text().catch(() => '');
    throw new Error(text || `Demo gönderimi başarısız (${demoRes.status})`);
  }

  // Fallback to POST /api/v1/gateway/packets
  const packetId = `${randomHex(4)}-${randomHex(2)}-7${randomHex(1).slice(0, 3)}-${randomHex(2)}-${randomHex(6)}`;
  const packet = {
    version: 1,
    packetId,
    type: input.type,
    priority: input.type === 'SOS' ? 0 : 1,
    ttl: Math.max(1, 15 - input.hopCount),
    hopCount: input.hopCount,
    createdAt: now - input.hopCount * 950,
    senderPubKey: randomHex(32),
    payload:
      input.type === 'SOS'
        ? {
            lat: input.lat,
            lng: input.lng,
            accuracyM: input.accuracyM,
            batteryPct: input.batteryPct,
            urgency: input.urgency,
            peopleCount: input.peopleCount,
            note: input.note.trim() || undefined,
            contactHashes,
          }
        : {
            lat: input.lat,
            lng: input.lng,
            accuracyM: input.accuracyM,
            batteryPct: input.batteryPct,
            note: input.note.trim() || undefined,
            contactHashes,
          },
    signature: randomHex(64),
    trace,
  };

  const gwRes = await fetch(`${api}/api/v1/gateway/packets`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({
      gatewayId: input.gatewayId.trim() || 'GW-01',
      packets: [packet],
    }),
  });

  if (!gwRes.ok) {
    const text = await gwRes.text().catch(() => '');
    throw new Error(text || `Gateway gönderimi başarısız (${gwRes.status})`);
  }

  return {
    event: normalizeEvent({
      ...packet,
      gatewayId: input.gatewayId.trim() || 'GW-01',
      receivedAt: Date.now(),
    }),
    via: 'gateway',
  };
}

export interface WsClientCallbacks {
  onStatusChange: (status: ConnectionStatus) => void;
  onMessage: (message: WsMessage) => void;
}

export function createWsClient(callbacks: WsClientCallbacks): { close: () => void } {
  let ws: WebSocket | null = null;
  let closed = false;
  let reconnectTimer: number | null = null;
  let attempt = 0;

  const connect = () => {
    if (closed) return;
    callbacks.onStatusChange('reconnecting');

    try {
      ws = new WebSocket(getWsUrl());
    } catch {
      scheduleReconnect();
      return;
    }

    ws.onopen = () => {
      attempt = 0;
      callbacks.onStatusChange('connected');
    };

    ws.onmessage = (ev) => {
      try {
        const parsed = JSON.parse(String(ev.data)) as WsMessage;
        if (parsed && typeof parsed.event === 'string') {
          callbacks.onMessage(parsed);
        }
      } catch {
        // ignore non-JSON frames
      }
    };

    ws.onerror = () => {
      // onclose will handle reconnect
    };

    ws.onclose = () => {
      if (closed) {
        callbacks.onStatusChange('disconnected');
        return;
      }
      callbacks.onStatusChange('reconnecting');
      scheduleReconnect();
    };
  };

  const scheduleReconnect = () => {
    if (closed) return;
    attempt += 1;
    const delayMs = Math.min(10000, 1000 * Math.pow(1.6, Math.min(attempt, 6)));
    reconnectTimer = window.setTimeout(connect, delayMs);
  };

  connect();

  return {
    close: () => {
      closed = true;
      if (reconnectTimer !== null) {
        window.clearTimeout(reconnectTimer);
      }
      if (ws) {
        ws.onopen = null;
        ws.onmessage = null;
        ws.onerror = null;
        ws.onclose = null;
        ws.close();
      }
    },
  };
}
