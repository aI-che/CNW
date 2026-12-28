import type {
  AckEventData,
  DisasterEvent,
  EventFilter,
  KpiStats,
  MapEventType,
  NodeRole,
  NotificationStatus,
  UrgencyLevel,
} from '../types/events';

type RawRecord = Record<string, unknown>;

function asNumber(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '') {
    const cleaned = value.trim().replace(/\s*dBm$/i, '');
    const parsed = Number(cleaned);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function asString(value: unknown): string | undefined {
  if (typeof value === 'string' && value.trim() !== '') return value.trim();
  return undefined;
}

function asStringArray(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value
      .map((item) => (typeof item === 'string' ? item.trim() : String(item)))
      .filter((s) => s.length > 0);
  }
  if (typeof value === 'string' && value.trim().startsWith('[')) {
    try {
      const parsed = JSON.parse(value);
      if (Array.isArray(parsed)) {
        return parsed.map((item) => String(item)).filter((s) => s.length > 0);
      }
    } catch {
      return [];
    }
  }
  return [];
}

function normalizeUrgency(value: unknown): UrgencyLevel {
  const num = asNumber(value);
  if (num === 1) return 1;
  if (num === 2) return 2;
  return 3;
}

function parseMetaObject(raw: unknown): RawRecord {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    return raw as RawRecord;
  }
  if (typeof raw === 'string' && raw.trim().startsWith('{')) {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object') {
        return parsed as RawRecord;
      }
    } catch {
      return {};
    }
  }
  return {};
}

function resolveNodeRole(
  rawRole: string | undefined,
  rawType: string | undefined,
  category: string | undefined,
  displayId: string | undefined,
): NodeRole | null {
  const roleUp = rawRole?.toUpperCase();
  if (roleUp === 'SOS' || roleUp === 'SAFE' || roleUp === 'GATEWAY') {
    return roleUp;
  }
  const catUp = category?.toUpperCase();
  if (catUp === 'GATEWAY' || displayId?.toUpperCase().startsWith('GW-')) {
    return 'GATEWAY';
  }
  if (rawType === 'GATEWAY') return 'GATEWAY';
  if (rawType === 'SOS') return 'SOS';
  if (rawType === 'SAFE') return 'SAFE';
  return null;
}

/**
 * Normalizes backend REST / WebSocket event records into a unified DisasterEvent.
 * Supports nested `{ payload: {...} }`, wrapped `{ packet: {...} }`, flat DB rows,
 * and rich Hatay CSV metadata (`displayId`, `category`, `statusLabel`, `locationName`,
 * `distanceLabel`, `rssiDbm`, `priorityLabel`, `nodeRole`).
 */
export function normalizeEvent(raw: unknown): DisasterEvent | null {
  if (!raw || typeof raw !== 'object') return null;

  const obj = raw as RawRecord;
  const nestedPacket =
    obj.packet && typeof obj.packet === 'object' ? (obj.packet as RawRecord) : null;
  const source: RawRecord = nestedPacket ? { ...nestedPacket, ...obj } : obj;

  const meta: RawRecord = {
    ...parseMetaObject(source.meta_json),
    ...parseMetaObject(source.metadata),
    ...parseMetaObject(source.meta),
  };

  let payload: RawRecord = {};
  if (source.payload && typeof source.payload === 'object') {
    payload = source.payload as RawRecord;
  } else if (typeof source.payload === 'string') {
    try {
      const parsed = JSON.parse(source.payload);
      if (parsed && typeof parsed === 'object') {
        payload = parsed as RawRecord;
      }
    } catch {
      // ignore malformed json string
    }
  }

  const displayId =
    asString(source.displayId) ||
    asString(source.display_id) ||
    asString(meta.displayId) ||
    asString(meta.display_id);

  const category =
    asString(source.category) ||
    asString(meta.category) ||
    asString(source.tur);

  const rawType = asString(source.type)?.toUpperCase();
  const rawRole =
    asString(source.nodeRole) ||
    asString(source.node_role) ||
    asString(meta.nodeRole) ||
    asString(meta.node_role);

  const nodeRole = resolveNodeRole(rawRole, rawType, category, displayId);
  if (!nodeRole) {
    return null;
  }
  const type: MapEventType = nodeRole;

  const packetId =
    asString(source.packetId) ||
    asString(source.packet_id) ||
    asString(source.id);
  if (!packetId) return null;

  const now = Date.now();
  const createdAt =
    asNumber(source.createdAt) ?? asNumber(source.created_at) ?? now;
  const receivedAt =
    asNumber(source.receivedAt) ?? asNumber(source.received_at) ?? now;

  const lat = asNumber(payload.lat ?? source.lat);
  const lng = asNumber(payload.lng ?? source.lng);
  const accuracyM = asNumber(
    payload.accuracyM ?? payload.accuracy_m ?? source.accuracyM ?? source.accuracy_m,
  );
  const batteryPct = asNumber(
    payload.batteryPct ??
      payload.battery_pct ??
      source.batteryPct ??
      source.battery_pct ??
      meta.batteryPct,
  );

  const urgency =
    nodeRole === 'SOS'
      ? normalizeUrgency(payload.urgency ?? source.urgency ?? meta.urgency)
      : undefined;

  const peopleCountVal = asNumber(
    payload.peopleCount ?? payload.people_count ?? source.peopleCount ?? source.people_count,
  );
  const peopleCount =
    peopleCountVal !== null && peopleCountVal > 0
      ? Math.round(peopleCountVal)
      : undefined;

  const note = asString(payload.note ?? source.note ?? source.aciklama);

  const contactHashes = asStringArray(
    payload.contactHashes ??
      payload.contact_hashes ??
      source.contactHashes ??
      source.contact_hashes,
  );

  const trace = asStringArray(source.trace ?? source.hopTrace ?? source.hop_trace);
  const gatewayId =
    asString(source.gatewayId) ||
    asString(source.gateway_id) ||
    (nodeRole === 'GATEWAY' && displayId ? displayId : 'GW-LOCAL');

  const altGateways = asStringArray(source.altGateways ?? source.alt_gateways);
  const duplicateCount = Math.max(
    0,
    Math.round(asNumber(source.duplicateCount ?? source.duplicate_count) ?? 0),
  );

  const notificationsRaw =
    asNumber(source.notificationsSent ?? source.notifications_sent) ??
    (Array.isArray(source.notifications) ? source.notifications.length : null);

  let notificationsSent =
    notificationsRaw !== null ? Math.max(0, Math.round(notificationsRaw)) : 0;
  let notificationStatus: NotificationStatus = 'none';

  const explicitStatus = asString(source.notificationStatus ?? source.notification_status);
  if (explicitStatus === 'sent' || explicitStatus === 'pending' || explicitStatus === 'none') {
    notificationStatus = explicitStatus;
  } else if (notificationsSent > 0) {
    notificationStatus = 'sent';
  } else if (contactHashes.length > 0 && nodeRole !== 'GATEWAY') {
    notificationsSent = contactHashes.length;
    notificationStatus = 'sent';
  }

  const statusLabel =
    asString(source.statusLabel) ||
    asString(source.status_label) ||
    asString(meta.statusLabel) ||
    asString(meta.status_label) ||
    asString(source.durum);

  const locationName =
    asString(source.locationName) ||
    asString(source.location_name) ||
    asString(meta.locationName) ||
    asString(meta.location_name) ||
    asString(source.konum);

  const distanceLabel =
    asString(source.distanceLabel) ||
    asString(source.distance_label) ||
    asString(meta.distanceLabel) ||
    asString(meta.distance_label) ||
    asString(source.mesafe);

  const rssiDbm = asNumber(
    source.rssiDbm ??
      source.rssi_dbm ??
      meta.rssiDbm ??
      meta.rssi_dbm ??
      source.sinyal_rssi,
  );

  const priorityLabel =
    asString(source.priorityLabel) ||
    asString(source.priority_label) ||
    asString(meta.priorityLabel) ||
    asString(meta.priority_label) ||
    asString(source.oncelik);

  return {
    packetId,
    type,
    nodeRole,
    priority:
      asNumber(source.priority) ??
      (nodeRole === 'SOS' ? 0 : nodeRole === 'SAFE' ? 1 : 3),
    ttl: asNumber(source.ttl) ?? 15,
    hopCount: Math.max(0, Math.round(asNumber(source.hopCount ?? source.hop_count) ?? 0)),
    createdAt,
    receivedAt,
    senderPubKey:
      asString(source.senderPubKey) ||
      asString(source.sender_pub_key) ||
      'unknown',
    lat,
    lng,
    accuracyM,
    batteryPct,
    urgency,
    peopleCount,
    note,
    contactHashes,
    trace,
    gatewayId,
    altGateways,
    duplicateCount,
    ackReceived: Boolean(source.ackReceived ?? source.ack_received ?? false),
    ackAt: asNumber(source.ackAt ?? source.ack_at) ?? undefined,
    notificationsSent,
    notificationStatus,
    displayId,
    category,
    statusLabel,
    locationName,
    distanceLabel,
    rssiDbm,
    priorityLabel,
  };
}

/**
 * Extracts and normalizes an array of DisasterEvents from various REST response shapes.
 */
export function extractEventsResponse(payload: unknown): DisasterEvent[] {
  let list: unknown[] = [];
  if (Array.isArray(payload)) {
    list = payload;
  } else if (payload && typeof payload === 'object') {
    const obj = payload as RawRecord;
    if (Array.isArray(obj.events)) {
      list = obj.events;
    } else if (Array.isArray(obj.data)) {
      list = obj.data;
    } else if (Array.isArray(obj.packets)) {
      list = obj.packets;
    }
  }

  const map = new Map<string, DisasterEvent>();
  for (const item of list) {
    const ev = normalizeEvent(item);
    if (ev) {
      map.set(ev.packetId, ev);
    }
  }
  return sortEvents(Array.from(map.values()));
}

/**
 * Sorts events by receivedAt descending (newest first).
 */
export function sortEvents(events: DisasterEvent[]): DisasterEvent[] {
  return [...events].sort((a, b) => b.receivedAt - a.receivedAt);
}

/**
 * Upserts a new or updated event into the list (deduping by packetId).
 */
export function upsertEvent(
  events: DisasterEvent[],
  incoming: DisasterEvent,
): DisasterEvent[] {
  const idx = events.findIndex((e) => e.packetId === incoming.packetId);
  if (idx === -1) {
    return sortEvents([incoming, ...events]);
  }
  const existing = events[idx];
  const mergedAlt = Array.from(
    new Set([...existing.altGateways, ...incoming.altGateways]),
  );
  const updated: DisasterEvent = {
    ...existing,
    ...incoming,
    altGateways: mergedAlt,
    duplicateCount: Math.max(existing.duplicateCount, incoming.duplicateCount),
    ackReceived: existing.ackReceived || incoming.ackReceived,
    ackAt: incoming.ackAt ?? existing.ackAt,
  };
  const next = [...events];
  next[idx] = updated;
  return sortEvents(next);
}

/**
 * Applies a `packet:duplicate` event: increments duplicateCount and records alternate gatewayId.
 */
export function applyDuplicateEvent(
  events: DisasterEvent[],
  raw: unknown,
): DisasterEvent[] {
  if (!raw || typeof raw !== 'object') return events;
  const obj = raw as RawRecord;
  const packetId =
    asString(obj.packetId) ||
    asString(obj.packet_id) ||
    (obj.packet && typeof obj.packet === 'object'
      ? asString((obj.packet as RawRecord).packetId)
      : undefined);

  if (!packetId) return events;

  const idx = events.findIndex((e) => e.packetId === packetId);
  if (idx === -1) return events;

  const existing = events[idx];
  const incomingGw = asString(obj.gatewayId) || asString(obj.gateway_id);
  const altGateways =
    incomingGw &&
    incomingGw !== existing.gatewayId &&
    !existing.altGateways.includes(incomingGw)
      ? [...existing.altGateways, incomingGw]
      : existing.altGateways;

  const next = [...events];
  next[idx] = {
    ...existing,
    duplicateCount: existing.duplicateCount + 1,
    altGateways,
  };
  return next;
}

/**
 * Applies an `ack:new` event to mark the referenced SOS/SAFE packet as acknowledged.
 */
export function applyAckEvent(
  events: DisasterEvent[],
  raw: unknown,
): DisasterEvent[] {
  if (!raw || typeof raw !== 'object') return events;
  const obj = raw as RawRecord;
  const payloadObj =
    obj.payload && typeof obj.payload === 'object' ? (obj.payload as RawRecord) : obj;

  const ackData: AckEventData = {
    ackPacketId:
      asString(payloadObj.ackPacketId) ||
      asString(payloadObj.ack_packet_id) ||
      asString(obj.ackPacketId) ||
      asString(obj.packetId) ||
      '',
    gatewayId: asString(payloadObj.gatewayId) || asString(obj.gatewayId),
    receivedAt:
      asNumber(payloadObj.receivedAt) ?? asNumber(obj.receivedAt) ?? Date.now(),
  };

  if (!ackData.ackPacketId) return events;

  const idx = events.findIndex((e) => e.packetId === ackData.ackPacketId);
  if (idx === -1) return events;

  const next = [...events];
  next[idx] = {
    ...next[idx],
    ackReceived: true,
    ackAt: ackData.receivedAt,
  };
  return next;
}

/**
 * Filters events by role (ALL / SOS / SAFE / GATEWAY) and free-text search query.
 */
export function filterEvents(
  events: DisasterEvent[],
  filter: EventFilter,
  query: string,
): DisasterEvent[] {
  const q = query.trim().toLowerCase();
  return events.filter((ev) => {
    if (filter !== 'ALL' && ev.nodeRole !== filter) {
      return false;
    }
    if (!q) return true;

    const haystack = [
      ev.packetId,
      ev.displayId ?? '',
      ev.category ?? '',
      ev.statusLabel ?? '',
      ev.locationName ?? '',
      ev.distanceLabel ?? '',
      ev.priorityLabel ?? '',
      ev.senderPubKey,
      ev.gatewayId,
      ev.note ?? '',
      ev.type,
      ev.nodeRole,
      ...ev.trace,
      ...ev.altGateways,
    ]
      .join(' ')
      .toLowerCase();

    return haystack.includes(q);
  });
}

/**
 * Computes top-bar KPI metrics from the current event list.
 */
export function computeKpiStats(events: DisasterEvent[]): KpiStats {
  let activeSos = 0;
  let safeCount = 0;
  let gatewayCount = 0;
  let hopSum = 0;
  let hopEventCount = 0;
  const gateways = new Set<string>();

  for (const ev of events) {
    if (ev.nodeRole === 'SOS') {
      activeSos += 1;
      hopSum += ev.hopCount;
      hopEventCount += 1;
    } else if (ev.nodeRole === 'SAFE') {
      safeCount += 1;
      hopSum += ev.hopCount;
      hopEventCount += 1;
    } else if (ev.nodeRole === 'GATEWAY') {
      gatewayCount += 1;
      if (ev.displayId) gateways.add(ev.displayId);
    }

    if (ev.gatewayId) gateways.add(ev.gatewayId);
    for (const gw of ev.altGateways) {
      if (gw) gateways.add(gw);
    }
  }

  const totalEvents = events.length;
  const avgHop =
    hopEventCount > 0 ? Number((hopSum / hopEventCount).toFixed(1)) : 0;

  return {
    activeSos,
    safeCount,
    gatewayCount,
    avgHop,
    activeGateways: gateways.size,
    totalEvents,
  };
}

/**
 * Deterministic intermediate hop-route coordinates connecting an SOS/SAFE event
 * through `hopCount` relay waypoints to its receiving Gateway marker.
 */
export function buildHopRouteCoords(
  ev: DisasterEvent,
  gateways: DisasterEvent[],
): [number, number][] | null {
  if (ev.nodeRole === 'GATEWAY') return null;
  if (ev.lat === null || ev.lng === null) return null;

  const validGateways = gateways.filter(
    (g) => g.nodeRole === 'GATEWAY' && g.lat !== null && g.lng !== null,
  );
  if (validGateways.length === 0) return null;

  // Prefer matching gatewayId or displayId; else pick nearest gateway
  let targetGw = validGateways.find(
    (g) =>
      g.displayId?.toUpperCase() === ev.gatewayId.toUpperCase() ||
      g.gatewayId.toUpperCase() === ev.gatewayId.toUpperCase(),
  );

  if (!targetGw) {
    let bestDist = Infinity;
    for (const g of validGateways) {
      const dLat = (g.lat as number) - ev.lat;
      const dLng = (g.lng as number) - ev.lng;
      const dist = dLat * dLat + dLng * dLng;
      if (dist < bestDist) {
        bestDist = dist;
        targetGw = g;
      }
    }
  }

  if (!targetGw || targetGw.lat === null || targetGw.lng === null) return null;

  const start: [number, number] = [ev.lat, ev.lng];
  const end: [number, number] = [targetGw.lat, targetGw.lng];
  const hops = Math.max(1, Math.min(8, ev.hopCount || ev.trace.length || 1));

  if (hops <= 1) {
    return [start, end];
  }

  // Deterministic perpendicular curve offset based on packetId hash
  let hash = 0;
  for (let i = 0; i < ev.packetId.length; i += 1) {
    hash = (hash * 31 + ev.packetId.charCodeAt(i)) | 0;
  }
  const sign = hash % 2 === 0 ? 1 : -1;

  const dLat = end[0] - start[0];
  const dLng = end[1] - start[1];
  const perpLat = -dLng;
  const perpLng = dLat;

  const points: [number, number][] = [start];
  for (let i = 1; i < hops; i += 1) {
    const t = i / hops;
    const arc = Math.sin(Math.PI * t) * 0.14 * sign;
    const wobble = (i % 2 === 0 ? 0.035 : -0.035) * sign;
    const lat = start[0] + dLat * t + perpLat * (arc + wobble);
    const lng = start[1] + dLng * t + perpLng * (arc + wobble);
    points.push([Number(lat.toFixed(6)), Number(lng.toFixed(6))]);
  }
  points.push(end);
  return points;
}
