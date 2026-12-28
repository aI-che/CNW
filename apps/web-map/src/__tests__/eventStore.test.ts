import { describe, expect, it } from 'vitest';
import {
  applyAckEvent,
  applyDuplicateEvent,
  buildHopRouteCoords,
  computeKpiStats,
  extractEventsResponse,
  filterEvents,
  normalizeEvent,
  upsertEvent,
} from '../lib/eventStore';
import type { DisasterEvent } from '../types/events';

const sampleSosRaw = {
  packetId: '0195a001-0000-7000-8000-000000000001',
  type: 'SOS',
  priority: 0,
  ttl: 11,
  hopCount: 4,
  createdAt: 1700000000000,
  receivedAt: 1700000003500,
  senderPubKey: 'a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90',
  payload: {
    lat: 36.2048,
    lng: 36.156,
    accuracyM: 12,
    batteryPct: 14,
    urgency: 1,
    peopleCount: 3,
    note: '3 Kişi Ses Alındı',
    contactHashes: ['deadbeef01020304', 'cafebabe05060708'],
  },
  trace: ['RLY-01', 'RLY-02', 'RLY-03', 'RLY-04'],
  gatewayId: 'GW-01',
  displayId: '#SOS-104',
  category: 'ENKAZ TESPİTİ',
  statusLabel: 'Kritik SOS',
  locationName: 'Cebrail Mah.',
  distanceLabel: '140m Batı',
  rssiDbm: '-94 dBm',
  priorityLabel: 'Acil',
  nodeRole: 'SOS',
};

const sampleSafeFlat = {
  packet_id: '0195a001-0000-7000-8000-000000000002',
  type: 'SAFE',
  ttl: 13,
  hop_count: 1,
  created_at: 1700000010000,
  received_at: 1700000011200,
  sender_pub_key: '99887766554433221100aabbccddeeff99887766554433221100aabbccddeeff',
  lat: 36.2025,
  lng: 36.161,
  accuracy_m: 25,
  battery_pct: 88,
  note: '120 Kişi Güvende',
  contact_hashes: '["1122334455667788"]',
  trace: '["RLY-09"]',
  gateway_id: 'GW-01',
  meta_json: JSON.stringify({
    displayId: '#SAFE-312',
    category: 'TOPLANMA ALANI',
    statusLabel: 'Güvendeyim',
    locationName: 'Atatürk Parkı',
    distanceLabel: '650m',
    rssiDbm: -65,
    priorityLabel: 'Normal',
    nodeRole: 'SAFE',
  }),
};

const sampleGatewayRaw = {
  packetId: '0195a001-0000-7000-8000-000000000003',
  type: 'BEACON',
  nodeRole: 'GATEWAY',
  displayId: 'GW-01',
  category: 'GATEWAY',
  statusLabel: 'Aktif',
  locationName: 'Çetillik',
  distanceLabel: '0m',
  rssiDbm: -48,
  priorityLabel: 'Sistem',
  lat: 36.2065,
  lng: 36.1645,
  batteryPct: 100,
  hopCount: 0,
  note: 'Ana Uydu/4G Ağ Geçidi (LoRa 868MHz)',
  gatewayId: 'GW-01',
  createdAt: 1700000020000,
  receivedAt: 1700000020000,
};

describe('eventStore', () => {
  it('normalizes nested SOS packet records with rich Hatay CSV metadata', () => {
    const ev = normalizeEvent(sampleSosRaw);
    expect(ev).not.toBeNull();
    expect(ev!.packetId).toBe(sampleSosRaw.packetId);
    expect(ev!.type).toBe('SOS');
    expect(ev!.nodeRole).toBe('SOS');
    expect(ev!.displayId).toBe('#SOS-104');
    expect(ev!.category).toBe('ENKAZ TESPİTİ');
    expect(ev!.statusLabel).toBe('Kritik SOS');
    expect(ev!.locationName).toBe('Cebrail Mah.');
    expect(ev!.distanceLabel).toBe('140m Batı');
    expect(ev!.rssiDbm).toBe(-94);
    expect(ev!.priorityLabel).toBe('Acil');
    expect(ev!.urgency).toBe(1);
    expect(ev!.peopleCount).toBe(3);
    expect(ev!.batteryPct).toBe(14);
    expect(ev!.hopCount).toBe(4);
    expect(ev!.gatewayId).toBe('GW-01');
  });

  it('normalizes flat snake_case SAFE DB rows with meta_json', () => {
    const ev = normalizeEvent(sampleSafeFlat);
    expect(ev).not.toBeNull();
    expect(ev!.nodeRole).toBe('SAFE');
    expect(ev!.displayId).toBe('#SAFE-312');
    expect(ev!.category).toBe('TOPLANMA ALANI');
    expect(ev!.locationName).toBe('Atatürk Parkı');
    expect(ev!.rssiDbm).toBe(-65);
    expect(ev!.priorityLabel).toBe('Normal');
  });

  it('normalizes GATEWAY node records even when packet type is BEACON', () => {
    const ev = normalizeEvent(sampleGatewayRaw);
    expect(ev).not.toBeNull();
    expect(ev!.nodeRole).toBe('GATEWAY');
    expect(ev!.type).toBe('GATEWAY');
    expect(ev!.displayId).toBe('GW-01');
    expect(ev!.locationName).toBe('Çetillik');
    expect(ev!.rssiDbm).toBe(-48);
  });

  it('ignores plain BEACON and ACK packets without GATEWAY role', () => {
    expect(normalizeEvent({ packetId: 'b1', type: 'BEACON' })).toBeNull();
    expect(normalizeEvent({ packetId: 'a1', type: 'ACK' })).toBeNull();
    expect(normalizeEvent(null)).toBeNull();
  });

  it('extracts and sorts events from wrapped REST responses', () => {
    const events = extractEventsResponse({
      events: [sampleSosRaw, sampleSafeFlat, sampleGatewayRaw],
    });
    expect(events).toHaveLength(3);
    expect(events[0].displayId).toBe('GW-01');
    expect(events[1].displayId).toBe('#SAFE-312');
    expect(events[2].displayId).toBe('#SOS-104');
  });

  it('upserts without duplicating existing packetId', () => {
    const initial = extractEventsResponse([sampleSosRaw]);
    const updatedRaw = { ...sampleSosRaw, hopCount: 3 };
    const next = upsertEvent(initial, normalizeEvent(updatedRaw)!);
    expect(next).toHaveLength(1);
    expect(next[0].hopCount).toBe(3);
  });

  it('applies packet:duplicate by incrementing duplicateCount and tracking alt gateways', () => {
    const initial = extractEventsResponse([sampleSosRaw]);
    const afterDup1 = applyDuplicateEvent(initial, {
      packetId: sampleSosRaw.packetId,
      gatewayId: 'GW-02',
    });
    expect(afterDup1[0].duplicateCount).toBe(1);
    expect(afterDup1[0].altGateways).toEqual(['GW-02']);

    const afterDup2 = applyDuplicateEvent(afterDup1, {
      packetId: sampleSosRaw.packetId,
      gatewayId: 'GW-02',
    });
    expect(afterDup2[0].duplicateCount).toBe(2);
    expect(afterDup2[0].altGateways).toEqual(['GW-02']);
  });

  it('applies ack:new and marks packet as acknowledged', () => {
    const initial = extractEventsResponse([sampleSosRaw]);
    expect(initial[0].ackReceived).toBe(false);

    const afterAck = applyAckEvent(initial, {
      ackPacketId: sampleSosRaw.packetId,
      gatewayId: 'GW-01',
      receivedAt: 1700000005000,
    });
    expect(afterAck[0].ackReceived).toBe(true);
    expect(afterAck[0].ackAt).toBe(1700000005000);
  });

  it('filters by role (ALL/SOS/SAFE/GATEWAY) and rich metadata search', () => {
    const events: DisasterEvent[] = extractEventsResponse([
      sampleSosRaw,
      sampleSafeFlat,
      sampleGatewayRaw,
    ]);

    expect(filterEvents(events, 'ALL', '')).toHaveLength(3);
    expect(filterEvents(events, 'SOS', '')).toHaveLength(1);
    expect(filterEvents(events, 'SAFE', '')).toHaveLength(1);
    expect(filterEvents(events, 'GATEWAY', '')).toHaveLength(1);

    expect(filterEvents(events, 'ALL', 'cebrail')).toHaveLength(1);
    expect(filterEvents(events, 'ALL', 'ENKAZ')).toHaveLength(1);
    expect(filterEvents(events, 'ALL', '#SAFE-312')).toHaveLength(1);
    expect(filterEvents(events, 'ALL', 'Çetillik')).toHaveLength(1);
    expect(filterEvents(events, 'SOS', 'Atatürk')).toHaveLength(0);
  });

  it('computes KPI stats accurately with Gateway nodes and SOS/SAFE avgHop', () => {
    const events = extractEventsResponse([
      sampleSosRaw,
      sampleSafeFlat,
      sampleGatewayRaw,
    ]);
    const stats = computeKpiStats(events);

    expect(stats.activeSos).toBe(1);
    expect(stats.safeCount).toBe(1);
    expect(stats.gatewayCount).toBe(1);
    expect(stats.totalEvents).toBe(3);
    // avgHop averages SOS (4) and SAFE (1) = 2.5 (excludes GW 0-hop node)
    expect(stats.avgHop).toBe(2.5);
    expect(stats.activeGateways).toBe(1);
  });

  it('builds deterministic hop-route polyline coordinates from SOS to Gateway', () => {
    const events = extractEventsResponse([sampleSosRaw, sampleGatewayRaw]);
    const sos = events.find((e) => e.nodeRole === 'SOS')!;
    const gateways = events.filter((e) => e.nodeRole === 'GATEWAY');

    const route = buildHopRouteCoords(sos, gateways);
    expect(route).not.toBeNull();
    // 4 hops => 5 coordinate points (start + 3 intermediate + gateway)
    expect(route).toHaveLength(5);
    expect(route![0]).toEqual([36.2048, 36.156]);
    expect(route![4]).toEqual([36.2065, 36.1645]);
    expect(buildHopRouteCoords(gateways[0], gateways)).toBeNull();
  });
});
