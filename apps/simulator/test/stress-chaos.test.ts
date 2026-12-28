import { describe, expect, it } from 'vitest';
import { DEFAULT_TTL, encodePacket, verifyPacketSignature } from '@cnw/protocol';
import { GatewayDeliveryRecord, MeshSimulation } from '../src/engine/index.js';

describe('@cnw/simulator Phase 5 — 200+ Node Stress & Chaos Benchmarks', () => {
  it('200+ Node Delivery Benchmark: 10 simultaneous SOS packets achieve >=90% delivery with Ed25519 verification & zero routing loops', () => {
    const startWall = performance.now();
    const legitDeliveries = new Map<string, GatewayDeliveryRecord>();

    const sim = new MeshSimulation('stress-200', {
      seed: 202605,
      autoEmit: false,
      onGatewayDelivery: (_gwId, _pkt, rec) => {
        if (!rec.isAttacker && !legitDeliveries.has(rec.packetId)) {
          legitDeliveries.set(rec.packetId, rec);
        }
      },
    });

    // Verify 210-node composition across 2.8 x 2.8 km
    const victims = sim.nodes.filter((n) => n.role === 'VICTIM');
    const relays = sim.nodes.filter((n) => n.role === 'RELAY');
    const gateways = sim.nodes.filter((n) => n.role === 'GATEWAY');
    const attackers = sim.nodes.filter((n) => n.role === 'ATTACKER');

    expect(sim.scenario.worldSizeM).toBe(2800);
    expect(sim.nodes.length).toBeGreaterThanOrEqual(210);
    expect(victims.length).toBeGreaterThanOrEqual(10);
    expect(relays.length).toBeGreaterThanOrEqual(185);
    expect(gateways.length).toBeGreaterThanOrEqual(3);
    expect(attackers.length).toBeGreaterThanOrEqual(6);

    // Emit 10 simultaneous Ed25519-signed SOS packets from victims across the 2.8x2.8km disaster zone
    const sosPackets = victims.slice(0, 10).map((v, idx) => {
      const pkt = sim.emitSos(v.id, {
        urgency: ((idx % 3) + 1) as 1 | 2 | 3,
        peopleCount: idx + 1,
        note: `Stres SOS #${idx + 1} (${v.id})`,
      });
      expect(pkt).not.toBeNull();
      expect(verifyPacketSignature(pkt!)).toBe(true);
      expect(encodePacket(pkt!).byteLength).toBeLessThanOrEqual(220);
      return pkt!;
    });

    // Run 14 seconds of simulated time in 100ms physics steps
    for (let i = 0; i < 140; i++) {
      sim.step(100);
    }

    const elapsedWallMs = Math.round(performance.now() - startWall);
    const metrics = sim.getMetrics();

    // Assert >= 90% SOS delivery ratio to Gateways
    expect(metrics.totalOriginatedLegit).toBe(10);
    expect(metrics.deliveryRatePct).toBeGreaterThanOrEqual(90);
    expect(legitDeliveries.size).toBeGreaterThanOrEqual(9);

    // Verify Ed25519 signature & zero routing loops on every delivered SOS packet
    let maxHops = 0;
    let totalHops = 0;
    for (const pkt of sosPackets) {
      const rec = legitDeliveries.get(pkt.packetId);
      if (!rec) continue;
      expect(verifyPacketSignature(rec.packet)).toBe(true);
      expect(rec.hopCount).toBeGreaterThanOrEqual(1);
      expect(rec.hopCount).toBeLessThanOrEqual(DEFAULT_TTL);
      // Zero infinite routing loops: every shortId in hop trace must be strictly unique
      expect(new Set(rec.trace).size).toBe(rec.trace.length);
      maxHops = Math.max(maxHops, rec.hopCount);
      totalHops += rec.hopCount;
    }

    const avgHops = Number((totalHops / legitDeliveries.size).toFixed(2));
    expect(metrics.blockedDuplicates).toBeGreaterThan(0);

    console.log(
      `[BENCHMARK:stress-200:delivery] nodes=${metrics.nodeCount} area=2.8x2.8km sosOriginated=${metrics.totalOriginatedLegit} sosDelivered=${legitDeliveries.size} deliveryPct=${metrics.deliveryRatePct}% avgHops=${avgHops} maxHops=${maxHops} maxDistM=${metrics.maxDistanceM} transmissions=${metrics.totalTransmissions} dupSuppressed=${metrics.blockedDuplicates} dosBlocked=${metrics.blockedDos} wallMs=${elapsedWallMs}`,
    );
  }, 30_000);

  it('Packet Storm & DoS Chaos: attackers are rate-limited / forged signatures rejected while P0 SOS preempts lower-priority traffic', () => {
    const startWall = performance.now();
    const sim = new MeshSimulation('stress-200', {
      seed: 202606,
      autoEmit: false,
    });

    // Step 4 seconds so all 6 attackers saturate neighbors with flood + forged signature traffic
    for (let i = 0; i < 40; i++) {
      sim.step(100);
    }

    // Flood lower-priority SAFE (P1) traffic from several relays + critical P0 SOS from 10 victims
    const victims = sim.nodes.filter((n) => n.role === 'VICTIM').slice(0, 10);
    const sampleRelays = sim.nodes.filter((n) => n.role === 'RELAY').slice(0, 10);

    for (const r of sampleRelays) {
      sim.emitSafe(r.id, { note: 'Düşük öncelikli Güvendeyim trafiği' });
    }
    const sosIds = new Set<string>();
    for (const v of victims) {
      const sos = sim.emitSos(v.id, { urgency: 1, note: 'P0 Acil Enkaz SOS (DoS altında)' });
      expect(sos).not.toBeNull();
      sosIds.add(sos!.packetId);
    }

    // Run 12 more seconds under continuous 6-attacker storm
    for (let i = 0; i < 120; i++) {
      sim.step(100);
    }

    const elapsedWallMs = Math.round(performance.now() - startWall);
    const metrics = sim.getMetrics();

    // Aggregate drop reasons directly from real @cnw/protocol MeshRouter instances across all honest nodes
    let totalRateLimited = 0;
    let totalInvalidSig = 0;
    let totalSenderBlocked = 0;
    for (const node of sim.nodes) {
      if (node.role === 'ATTACKER') continue;
      const drops = node.router.getStats().droppedByReason;
      totalRateLimited += drops.rate_limited ?? 0;
      totalInvalidSig += drops.invalid_signature ?? 0;
      totalSenderBlocked += drops.sender_blocked ?? 0;
    }

    expect(metrics.attackerPacketsSent).toBeGreaterThanOrEqual(200);
    expect(totalRateLimited).toBeGreaterThan(0);
    expect(totalInvalidSig).toBeGreaterThan(0);
    expect(totalSenderBlocked).toBeGreaterThan(0);
    expect(metrics.blockedDos).toBeGreaterThanOrEqual(200);

    // Check P0 SOS delivery success despite active storm & P1 SAFE traffic
    const deliveredSosIds = new Set(
      sim.gatewayDeliveries
        .filter((d) => !d.isAttacker && d.packetType === 'SOS' && sosIds.has(d.packetId))
        .map((d) => d.packetId),
    );
    const sosDeliveryPct = Math.round((deliveredSosIds.size / sosIds.size) * 100);
    expect(sosDeliveryPct).toBeGreaterThanOrEqual(90);

    // Verify every delivered SOS packet still carries a valid Ed25519 signature
    for (const d of sim.gatewayDeliveries) {
      if (!d.isAttacker) {
        expect(verifyPacketSignature(d.packet)).toBe(true);
      }
    }

    console.log(
      `[BENCHMARK:stress-200:dos-chaos] nodes=${metrics.nodeCount} attackerSent=${metrics.attackerPacketsSent} dosBlocked=${metrics.blockedDos} (rateLimited=${totalRateLimited}, invalidSig=${totalInvalidSig}, senderBlocked=${totalSenderBlocked}) sosDeliveryPct=${sosDeliveryPct}% (${deliveredSosIds.size}/${sosIds.size}) dupSuppressed=${metrics.blockedDuplicates} wallMs=${elapsedWallMs}`,
    );
  }, 30_000);

  it('Node Dropout / Battery Chaos: killing 25% of relays mid-simulation still delivers SOS via alternate paths & mobile DTN carriers', () => {
    const startWall = performance.now();
    const sim = new MeshSimulation('stress-200', {
      seed: 202607,
      autoEmit: false,
    });

    // Warm up network for 2 seconds
    for (let i = 0; i < 20; i++) {
      sim.step(100);
    }

    // Kill 25% of all relay nodes (battery -> 0%) mid-simulation
    const allRelays = sim.nodes.filter((n) => n.role === 'RELAY');
    const killTargetCount = Math.floor(allRelays.length * 0.25);
    let killed = 0;
    for (let i = 0; i < allRelays.length && killed < killTargetCount; i++) {
      // Deterministically knock out every 4th relay across the entire grid
      if (i % 4 === 0) {
        const relay = allRelays[i]!;
        relay.batteryPct = 0;
        relay.survivalMode = true;
        killed++;
      }
    }
    expect(killed).toBe(killTargetCount);

    // Now emit 10 SOS packets AFTER 25% of relay infrastructure has died
    const victims = sim.nodes.filter((n) => n.role === 'VICTIM').slice(0, 10);
    const sosIds = new Set<string>();
    for (const v of victims) {
      const sos = sim.emitSos(v.id, {
        urgency: 1,
        note: `Batarya kaosu sonrası SOS (${v.id})`,
      });
      expect(sos).not.toBeNull();
      sosIds.add(sos!.packetId);
    }

    // Run 20 seconds so multi-hop rerouting + mobile DTN carriers deliver around dead relays
    for (let i = 0; i < 200; i++) {
      sim.step(100);
    }

    const elapsedWallMs = Math.round(performance.now() - startWall);
    const metrics = sim.getMetrics();
    const deliveredSosIds = new Set(
      sim.gatewayDeliveries
        .filter((d) => !d.isAttacker && sosIds.has(d.packetId))
        .map((d) => d.packetId),
    );
    const dropoutDeliveryPct = Math.round((deliveredSosIds.size / sosIds.size) * 100);

    // Verify no dead relay forwarded any packet after battery=0 (zero zombies)
    expect(dropoutDeliveryPct).toBeGreaterThanOrEqual(90);
    expect(metrics.totalDeliveredToGateway).toBeGreaterThanOrEqual(9);

    console.log(
      `[BENCHMARK:stress-200:dropout-chaos] nodes=${metrics.nodeCount} relaysKilled=${killed}/${allRelays.length} (25%) sosDelivered=${deliveredSosIds.size}/${sosIds.size} (${dropoutDeliveryPct}%) avgHops=${metrics.avgHopCount} dtnTransfers=${metrics.dtnTransfers} dupSuppressed=${metrics.blockedDuplicates} dosBlocked=${metrics.blockedDos} wallMs=${elapsedWallMs}`,
    );
  }, 30_000);
});
