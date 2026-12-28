import { describe, expect, it } from 'vitest';
import { encodePacket, verifyPacketSignature } from '@cnw/protocol';
import {
  GatewayDeliveryRecord,
  gpsToWorld,
  MeshSimulation,
  ORIGIN_LAT,
  ORIGIN_LNG,
  WORLD_SIZE_M,
  worldToGps,
} from '../src/engine/index.js';

describe('@cnw/simulator Headless Mesh Simulation Engine', () => {
  it('maps 2.5 km world coordinates to Istanbul/Marmara GPS and back accurately', () => {
    const center = worldToGps(WORLD_SIZE_M / 2, WORLD_SIZE_M / 2);
    expect(center.lat).toBeCloseTo(ORIGIN_LAT, 5);
    expect(center.lng).toBeCloseTo(ORIGIN_LNG, 5);

    const point = { x: 220, y: 2240 };
    const gps = worldToGps(point.x, point.y);
    const roundTrip = gpsToWorld(gps.lat, gps.lng);
    expect(roundTrip.x).toBeCloseTo(point.x, 0);
    expect(roundTrip.y).toBeCloseTo(point.y, 0);
  });

  it('quake-chain: real Ed25519-signed SOS travels >= 4 hops over 2+ km across 65+ nodes and reaches Gateway', () => {
    const deliveries: GatewayDeliveryRecord[] = [];
    const sim = new MeshSimulation('quake-chain', {
      seed: 202601,
      autoEmit: false,
      onGatewayDelivery: (_gwId, _pkt, rec) => {
        deliveries.push(rec);
      },
    });

    expect(sim.nodes.length).toBeGreaterThanOrEqual(65);

    const sos = sim.emitSos('V-01', {
      urgency: 1,
      peopleCount: 3,
      note: 'Enkaz testi — 2.85 km multi-hop',
    });
    expect(sos).not.toBeNull();
    expect(verifyPacketSignature(sos!)).toBe(true);
    expect(encodePacket(sos!).byteLength).toBeLessThanOrEqual(220);

    // Advance 12 seconds of virtual time in 100ms increments
    for (let i = 0; i < 120; i++) {
      sim.step(100);
    }

    const metrics = sim.getMetrics();
    expect(metrics.totalDeliveredToGateway).toBeGreaterThanOrEqual(1);
    expect(metrics.deliveryRatePct).toBe(100);
    expect(deliveries.length).toBeGreaterThanOrEqual(1);

    const gwDelivery = deliveries.find((d) => d.packetId === sos!.packetId);
    expect(gwDelivery).toBeDefined();
    expect(gwDelivery!.hopCount).toBeGreaterThanOrEqual(4);
    expect(gwDelivery!.distanceM).toBeGreaterThanOrEqual(2000);
    expect(verifyPacketSignature(gwDelivery!.packet)).toBe(true);
    expect(gwDelivery!.trace.length).toBeGreaterThanOrEqual(4);
    // Deduplication should suppress redundant re-transmissions across the dense mesh
    expect(metrics.blockedDuplicates).toBeGreaterThan(0);
    // Survival mode nodes (<15% battery) exist in the urban topology
    expect(metrics.survivalModeNodes).toBeGreaterThan(0);
  });

  it('dtn-courier: isolated victim SOS is carried across dead zone via Store-Carry-Forward to Gateway', () => {
    const deliveredPackets: GatewayDeliveryRecord[] = [];
    const sim = new MeshSimulation('dtn-courier', {
      seed: 202602,
      autoEmit: false,
      onGatewayDelivery: (_gwId, _pkt, rec) => {
        deliveredPackets.push(rec);
      },
    });

    const sos = sim.emitSos('V-01', { note: 'İzole ada DTN testi' });
    expect(sos).not.toBeNull();

    // First 3 seconds: island is radio-isolated, Gateway must NOT have received SOS yet
    for (let i = 0; i < 30; i++) {
      sim.step(100);
    }
    expect(sim.getMetrics().totalDeliveredToGateway).toBe(0);

    // Advance 40 more seconds so the moving AFAD DTN courier drives across the 1.4 km dead zone
    for (let i = 0; i < 400; i++) {
      sim.step(100);
    }

    const metrics = sim.getMetrics();
    expect(metrics.dtnTransfers).toBeGreaterThan(0);
    expect(metrics.totalDeliveredToGateway).toBeGreaterThanOrEqual(1);
    expect(metrics.deliveryRatePct).toBe(100);

    const rec = deliveredPackets.find((d) => d.packetId === sos!.packetId);
    expect(rec).toBeDefined();
    expect(rec!.distanceM).toBeGreaterThanOrEqual(1800);
    expect(verifyPacketSignature(rec!.packet)).toBe(true);
  });

  it('partition-heal: queued SOS crosses into Gateway once mobile bridge relays heal the partition', () => {
    const sim = new MeshSimulation('partition-heal', {
      seed: 202603,
      autoEmit: false,
    });

    const sos = sim.emitSos('V-01', { note: 'Bölünme sonrası geçiş testi' });
    expect(sos).not.toBeNull();

    // At t=3s, clusters are still partitioned (760m gap)
    for (let i = 0; i < 30; i++) {
      sim.step(100);
    }
    expect(sim.getMetrics().totalDeliveredToGateway).toBe(0);

    // Advance 25s so mobile bridge relays move into the 760m gap and sync queues
    for (let i = 0; i < 250; i++) {
      sim.step(100);
    }

    const metrics = sim.getMetrics();
    expect(metrics.totalDeliveredToGateway).toBe(1);
    expect(metrics.deliveryRatePct).toBe(100);
  });

  it('dos-defense: attacker floods & forged signatures are rate-limited/blocked while legitimate SOS succeeds', () => {
    const legitDeliveries: GatewayDeliveryRecord[] = [];
    const sim = new MeshSimulation('dos-defense', {
      seed: 202604,
      autoEmit: false,
      onGatewayDelivery: (_gwId, _pkt, rec) => {
        legitDeliveries.push(rec);
      },
    });

    // Let attackers blast flood & forged packets first for 3 seconds
    for (let i = 0; i < 30; i++) {
      sim.step(100);
    }

    // Now legitimate Victim emits a real Ed25519-signed SOS under active DoS attack
    const legitSos = sim.emitSos('V-01', {
      urgency: 1,
      note: 'DoS altında gerçek SOS',
    });
    expect(legitSos).not.toBeNull();

    // Continue running for 12 more seconds under continuous attack
    for (let i = 0; i < 120; i++) {
      sim.step(100);
    }

    const metrics = sim.getMetrics();
    expect(metrics.attackerPacketsSent).toBeGreaterThanOrEqual(40);
    // Honest routers must drop attacker spam via RateLimiter + signature checks
    expect(metrics.blockedDos).toBeGreaterThanOrEqual(20);
    // Forged/rate-limited attacker flood must be heavily throttled at Gateway (at most rate limit of 3 from flooder)
    expect(metrics.attackerPacketsDeliveredToGateway).toBeLessThanOrEqual(3);
    // Legitimate Ed25519-signed SOS must still reach Gateway cleanly
    expect(metrics.totalDeliveredToGateway).toBe(1);
    expect(metrics.deliveryRatePct).toBe(100);

    const rec = legitDeliveries.find((d) => d.packetId === legitSos!.packetId);
    expect(rec).toBeDefined();
    expect(rec!.hopCount).toBeGreaterThanOrEqual(4);
    expect(verifyPacketSignature(rec!.packet)).toBe(true);
  });

  it('emitSafe delivers Ed25519-signed SAFE packet with hashed emergency contacts to Gateway', () => {
    const sim = new MeshSimulation('quake-chain', {
      seed: 202601,
      autoEmit: false,
    });

    const safePkt = sim.emitSafe('V-01', { note: 'Güvendeyim, aileme haber verin.' });
    expect(safePkt).not.toBeNull();
    expect(safePkt!.type).toBe('SAFE');
    expect(verifyPacketSignature(safePkt!)).toBe(true);

    for (let i = 0; i < 150; i++) {
      sim.step(100);
    }

    expect(sim.getMetrics().totalDeliveredToGateway).toBe(1);
    expect(sim.getMetrics().deliveryRatePct).toBe(100);
  });

  it('hatay-antakya: Cebrail Mah. (#SOS-104, 14% survival mode) reaches GW-01 (Çetillik) with real Antakya GPS', () => {
    const deliveries: GatewayDeliveryRecord[] = [];
    const sim = new MeshSimulation('hatay-antakya', {
      seed: 202606,
      autoEmit: false,
      onGatewayDelivery: (_gwId, _pkt, rec) => {
        deliveries.push(rec);
      },
    });

    // Verify Hatay/Antakya named CSV nodes and 55+ relay count
    const cebrail = sim.getNode('#SOS-104');
    const akevler = sim.getNode('#SOS-089');
    const armutlu = sim.getNode('#SOS-042');
    const ataturkPark = sim.getNode('#SAFE-312');
    const cekmece = sim.getNode('#SAFE-184');
    const cetillikGw = sim.getNode('GW-01');
    const relays = sim.nodes.filter((n) => n.role === 'RELAY');

    expect(cebrail).toBeDefined();
    expect(cebrail!.batteryPct).toBe(14);
    expect(cebrail!.survivalMode).toBe(true);
    expect(akevler).toBeDefined();
    expect(armutlu).toBeDefined();
    expect(ataturkPark).toBeDefined();
    expect(cekmece).toBeDefined();
    expect(cetillikGw?.role).toBe('GATEWAY');
    expect(relays.length).toBeGreaterThanOrEqual(55);

    const sos = sim.emitSos('#SOS-104', {
      urgency: 1,
      peopleCount: 3,
      note: 'Cebrail Mah. — 3 Kişi Ses Alındı',
    });
    expect(sos).not.toBeNull();
    expect(verifyPacketSignature(sos!)).toBe(true);
    // Real Hatay / Antakya GPS coordinates around 36.2025, 36.1600
    expect(sos!.payload.lat).toBeGreaterThan(36.18);
    expect(sos!.payload.lat).toBeLessThan(36.23);
    expect(sos!.payload.lng).toBeGreaterThan(36.13);
    expect(sos!.payload.lng).toBeLessThan(36.19);

    for (let i = 0; i < 120; i++) {
      sim.step(100);
    }

    const gwDelivery = deliveries.find(
      (d) => d.packetId === sos!.packetId && d.gatewayId === 'GW-01',
    );
    expect(gwDelivery).toBeDefined();
    expect(gwDelivery!.hopCount).toBeGreaterThanOrEqual(3);
    expect(verifyPacketSignature(gwDelivery!.packet)).toBe(true);
    expect(sim.getMetrics().deliveryRatePct).toBe(100);
  });
});
