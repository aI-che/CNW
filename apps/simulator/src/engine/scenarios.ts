import { SeededRandom } from './prng.js';
import {
  DEFAULT_BLE_RANGE_M,
  DEFAULT_WFD_RANGE_M,
  ScenarioDefinition,
  ScenarioId,
  SimNodeSpec,
  WORLD_SIZE_M,
} from './types.js';

function clampWorld(v: number, margin = 70, worldSizeM = WORLD_SIZE_M): number {
  return Math.max(margin, Math.min(worldSizeM - margin, v));
}

function buildQuakeChainNodes(seed: number): SimNodeSpec[] {
  const rng = new SeededRandom(seed);
  const nodes: SimNodeSpec[] = [];

  // Primary & secondary victims in southwest rubble zone (Fatih / Zeytinburnu)
  const v1 = { x: 220, y: 2240 };
  const gw1 = { x: 2260, y: 240 }; // ~2857m away (> 2.5 km!)
  const gw2 = { x: 2320, y: 860 }; // ~2515m away

  nodes.push(
    {
      id: 'V-01',
      label: 'Enkaz Altı #1 (Fatih)',
      role: 'VICTIM',
      x: v1.x,
      y: v1.y,
      batteryPct: 68,
      wfdEnabled: true,
    },
    {
      id: 'V-02',
      label: 'Enkaz Altı #2 (Aksaray)',
      role: 'VICTIM',
      x: 410,
      y: 2080,
      batteryPct: 44,
      wfdEnabled: true,
    },
    {
      id: 'V-03',
      label: 'Mahsur Vatandaş (Laleli)',
      role: 'VICTIM',
      x: 310,
      y: 1920,
      batteryPct: 31,
      wfdEnabled: false,
    },
    {
      id: 'GW-01',
      label: 'İnternetli Gateway (Beşiktaş)',
      role: 'GATEWAY',
      x: gw1.x,
      y: gw1.y,
      batteryPct: 100,
      wfdEnabled: true,
    },
    {
      id: 'GW-02',
      label: 'Mobil Baz Gateway (Karaköy)',
      role: 'GATEWAY',
      x: gw2.x,
      y: gw2.y,
      batteryPct: 98,
      wfdEnabled: true,
    },
  );

  // Main diagonal backbone from V-01 -> GW-01 (11 intermediate WFD-capable hops, ~238m spacing)
  const primarySteps = 12;
  for (let i = 1; i < primarySteps; i++) {
    const t = i / primarySteps;
    const jitterX = rng.range(-14, 14);
    const jitterY = rng.range(-14, 14);
    nodes.push({
      id: `R-B${String(i).padStart(2, '0')}`,
      label: `Ana Koridor Röle #${i}`,
      role: 'RELAY',
      x: clampWorld(v1.x + (gw1.x - v1.x) * t + jitterX),
      y: clampWorld(v1.y + (gw1.y - v1.y) * t + jitterY),
      batteryPct: rng.int(55, 95),
      bleRangeM: DEFAULT_BLE_RANGE_M,
      wfdRangeM: DEFAULT_WFD_RANGE_M,
      wfdEnabled: true,
    });
  }

  // Intermediate BLE bridge nodes along main diagonal for multi-path redundancy
  for (let i = 0; i < primarySteps; i++) {
    const t = (i + 0.5) / primarySteps;
    nodes.push({
      id: `R-M${String(i + 1).padStart(2, '0')}`,
      label: `Sokak BLE Röle #${i + 1}`,
      role: 'RELAY',
      x: clampWorld(v1.x + (gw1.x - v1.x) * t + rng.range(-35, 35)),
      y: clampWorld(v1.y + (gw1.y - v1.y) * t + rng.range(-35, 35)),
      batteryPct: rng.int(35, 88),
      bleRangeM: DEFAULT_BLE_RANGE_M,
      wfdRangeM: DEFAULT_WFD_RANGE_M,
      wfdEnabled: i % 2 === 0,
      wanderRadiusM: 18,
      speedMps: 2.2,
    });
  }

  // Secondary southern corridor from V-02 -> GW-02 (10 intermediate relays)
  const secSteps = 11;
  for (let i = 1; i < secSteps; i++) {
    const t = i / secSteps;
    const arcY = Math.sin(t * Math.PI) * 180;
    nodes.push({
      id: `R-S${String(i).padStart(2, '0')}`,
      label: `Güney Hat Röle #${i}`,
      role: 'RELAY',
      x: clampWorld(410 + (gw2.x - 410) * t + rng.range(-12, 12)),
      y: clampWorld(2080 + (gw2.y - 2080) * t + arcY + rng.range(-12, 12)),
      batteryPct: rng.int(48, 92),
      wfdEnabled: true,
    });
  }

  // Urban neighborhood relays (including 5 low-battery survival mode devices < 15%)
  const urbanCount = 34;
  for (let i = 1; i <= urbanCount; i++) {
    const u = rng.next();
    const spread = rng.range(-560, 560);
    const baseX = v1.x + (gw1.x - v1.x) * u;
    const baseY = v1.y + (gw1.y - v1.y) * u;
    const isLowBattery = i <= 5;
    const isMobile = i > 5 && i <= 15;
    nodes.push({
      id: `R-U${String(i).padStart(2, '0')}`,
      label: isLowBattery
        ? `Düşük Pil Röle #${i} (Hayatta Kalma)`
        : isMobile
          ? `Hareketli Vatandaş #${i}`
          : `Mahalle Cihazı #${i}`,
      role: 'RELAY',
      x: clampWorld(baseX + spread * 0.7),
      y: clampWorld(baseY - spread * 0.6),
      batteryPct: isLowBattery ? rng.int(9, 14) : rng.int(26, 94),
      wfdEnabled: !isLowBattery && rng.next() > 0.35,
      wanderRadiusM: isMobile ? 65 : 0,
      speedMps: isMobile ? rng.range(3, 6) : 0,
    });
  }

  return nodes; // 5 + 11 + 12 + 10 + 34 = 72 nodes
}

function buildDtnCourierNodes(seed: number): SimNodeSpec[] {
  const rng = new SeededRandom(seed);
  const nodes: SimNodeSpec[] = [];

  // Isolated West Victim Island (centered around x=380, y=1800)
  nodes.push(
    {
      id: 'V-01',
      label: 'İzole Enkaz #1 (Avcılar)',
      role: 'VICTIM',
      x: 340,
      y: 1840,
      batteryPct: 54,
      wfdEnabled: true,
    },
    {
      id: 'V-02',
      label: 'İzole Enkaz #2 (Avcılar)',
      role: 'VICTIM',
      x: 420,
      y: 1920,
      batteryPct: 38,
      wfdEnabled: false,
    },
  );

  const westRelays = [
    { x: 430, y: 1760 },
    { x: 310, y: 1720 },
    { x: 490, y: 1830 },
    { x: 260, y: 1880 },
    { x: 510, y: 1710 },
  ];
  westRelays.forEach((pos, idx) => {
    nodes.push({
      id: `R-W${idx + 1}`,
      label: `Batı Ada Röle #${idx + 1}`,
      role: 'RELAY',
      x: pos.x,
      y: pos.y,
      batteryPct: rng.int(40, 85),
      wfdEnabled: idx % 2 === 0,
    });
  });

  // Distant East Gateway Cluster (centered around x=2080, y=680; >1.4km dead zone gap!)
  nodes.push({
    id: 'GW-01',
    label: 'AFAD Koordinasyon Gateway',
    role: 'GATEWAY',
    x: 2180,
    y: 590,
    batteryPct: 100,
    wfdEnabled: true,
  });

  const eastRelays = [
    { x: 2040, y: 690 },
    { x: 1920, y: 780 },
    { x: 2120, y: 770 },
    { x: 2240, y: 710 },
    { x: 1990, y: 580 },
    { x: 1880, y: 670 },
    { x: 2090, y: 490 },
  ];
  eastRelays.forEach((pos, idx) => {
    nodes.push({
      id: `R-E${idx + 1}`,
      label: `Doğu Bölge Röle #${idx + 1}`,
      role: 'RELAY',
      x: pos.x,
      y: pos.y,
      batteryPct: rng.int(55, 95),
      wfdEnabled: true,
    });
  });

  // Mobile DTN Rescue Vehicle Courier carrying packets across the 1.6 km dead zone
  nodes.push({
    id: 'R-KURYE-1',
    label: 'AFAD DTN Kurtarma Aracı',
    role: 'RELAY',
    x: 560,
    y: 1680,
    batteryPct: 96,
    wfdEnabled: true,
    speedMps: 65,
    loopWaypoints: true,
    waypoints: [
      { x: 420, y: 1790 }, // Pick up SOS from victim island
      { x: 900, y: 1460 },
      { x: 1440, y: 1080 },
      { x: 1960, y: 740 }, // Deliver to Gateway cluster
      { x: 2120, y: 640 },
      { x: 1440, y: 1080 },
      { x: 420, y: 1790 },
    ],
  });

  // Secondary Rescue Drone / Courier patrolling opposite phase
  nodes.push({
    id: 'R-KURYE-2',
    label: 'Kurtarma İHA (DTN Kurye)',
    role: 'RELAY',
    x: 1850,
    y: 820,
    batteryPct: 88,
    wfdEnabled: true,
    speedMps: 75,
    loopWaypoints: true,
    waypoints: [
      { x: 1200, y: 1240 },
      { x: 460, y: 1760 },
      { x: 1200, y: 1240 },
      { x: 2040, y: 690 },
    ],
  });

  return nodes;
}

function buildPartitionHealNodes(seed: number): SimNodeSpec[] {
  const rng = new SeededRandom(seed);
  const nodes: SimNodeSpec[] = [];

  // West Cluster (x: 280..880, y: 800..1760)
  nodes.push(
    {
      id: 'V-01',
      label: 'Batı Küme Enkaz #1',
      role: 'VICTIM',
      x: 340,
      y: 1480,
      batteryPct: 60,
      wfdEnabled: true,
    },
    {
      id: 'V-02',
      label: 'Batı Küme Enkaz #2',
      role: 'VICTIM',
      x: 440,
      y: 1020,
      batteryPct: 48,
      wfdEnabled: true,
    },
  );

  // West cluster deterministic grid + scatter ensuring full internal connectivity up to x=880
  const westAnchors = [
    { x: 520, y: 1420 },
    { x: 700, y: 1340 },
    { x: 870, y: 1260 },
    { x: 610, y: 1120 },
    { x: 780, y: 1160 },
    { x: 460, y: 1260 },
    { x: 560, y: 1580 },
    { x: 740, y: 1510 },
    { x: 840, y: 1420 },
    { x: 380, y: 1640 },
    { x: 680, y: 980 },
    { x: 840, y: 1040 },
  ];
  westAnchors.forEach((p, idx) => {
    nodes.push({
      id: `R-W${String(idx + 1).padStart(2, '0')}`,
      label: `Batı Küme Röle #${idx + 1}`,
      role: 'RELAY',
      x: p.x + rng.range(-12, 12),
      y: p.y + rng.range(-12, 12),
      batteryPct: rng.int(40, 92),
      wfdEnabled: true,
    });
  });

  // East Cluster (x: 1640..2220, y: 800..1700) — gap from 880 to 1640 is 760m (partitioned!)
  nodes.push({
    id: 'GW-01',
    label: 'Doğu Küme Gateway',
    role: 'GATEWAY',
    x: 2180,
    y: 1240,
    batteryPct: 100,
    wfdEnabled: true,
  });

  const eastAnchors = [
    { x: 1650, y: 1250 },
    { x: 1830, y: 1245 },
    { x: 2010, y: 1240 },
    { x: 1740, y: 1080 },
    { x: 1920, y: 1070 },
    { x: 2080, y: 1090 },
    { x: 1730, y: 1420 },
    { x: 1910, y: 1410 },
    { x: 2070, y: 1390 },
    { x: 1840, y: 940 },
    { x: 1860, y: 1560 },
    { x: 2160, y: 1460 },
  ];
  eastAnchors.forEach((p, idx) => {
    nodes.push({
      id: `R-E${String(idx + 1).padStart(2, '0')}`,
      label: `Doğu Küme Röle #${idx + 1}`,
      role: 'RELAY',
      x: p.x + rng.range(-12, 12),
      y: p.y + rng.range(-12, 12),
      batteryPct: rng.int(45, 95),
      wfdEnabled: true,
    });
  });

  // 3 Mobile Search-and-Rescue Bridge Relays deploying into the 760m partition gap
  nodes.push(
    {
      id: 'R-KOPRU-1',
      label: 'Mobil Köprü Ekibi #1',
      role: 'RELAY',
      x: 1070,
      y: 420,
      batteryPct: 92,
      wfdEnabled: true,
      speedMps: 65,
      loopWaypoints: false,
      waypoints: [{ x: 1070, y: 1255 }],
    },
    {
      id: 'R-KOPRU-2',
      label: 'Mobil Köprü Ekibi #2',
      role: 'RELAY',
      x: 1260,
      y: 2080,
      batteryPct: 90,
      wfdEnabled: true,
      speedMps: 65,
      loopWaypoints: false,
      waypoints: [{ x: 1260, y: 1255 }],
    },
    {
      id: 'R-KOPRU-3',
      label: 'Mobil Köprü Ekibi #3',
      role: 'RELAY',
      x: 1455,
      y: 440,
      batteryPct: 94,
      wfdEnabled: true,
      speedMps: 65,
      loopWaypoints: false,
      waypoints: [{ x: 1455, y: 1255 }],
    },
  );

  return nodes;
}

function buildDosDefenseNodes(seed: number): SimNodeSpec[] {
  const rng = new SeededRandom(seed);
  const nodes: SimNodeSpec[] = [];

  const v1 = { x: 300, y: 2040 };
  const gw1 = { x: 2180, y: 460 }; // ~2455m

  nodes.push(
    {
      id: 'V-01',
      label: 'Gerçek Mağdur (Ed25519 İmzalı)',
      role: 'VICTIM',
      x: v1.x,
      y: v1.y,
      batteryPct: 74,
      wfdEnabled: true,
    },
    {
      id: 'GW-01',
      label: 'Korumalı Gateway (Doğrulamalı)',
      role: 'GATEWAY',
      x: gw1.x,
      y: gw1.y,
      batteryPct: 100,
      wfdEnabled: true,
    },
    {
      id: 'ATK-01',
      label: 'DoS Saldırganı #1 (Rate-Limit Flood)',
      role: 'ATTACKER',
      x: 820,
      y: 1620,
      batteryPct: 100,
      wfdEnabled: true,
      attackMode: 'flood',
    },
    {
      id: 'ATK-02',
      label: 'DoS Saldırganı #2 (Sahte İmza)',
      role: 'ATTACKER',
      x: 1480,
      y: 1040,
      batteryPct: 100,
      wfdEnabled: true,
      attackMode: 'forged',
    },
  );

  // Connected backbone of 10 hops (~223m spacing)
  const steps = 11;
  for (let i = 1; i < steps; i++) {
    const t = i / steps;
    nodes.push({
      id: `R-D${String(i).padStart(2, '0')}`,
      label: `Savunma Rölesi #${i}`,
      role: 'RELAY',
      x: clampWorld(v1.x + (gw1.x - v1.x) * t + rng.range(-12, 12)),
      y: clampWorld(v1.y + (gw1.y - v1.y) * t + rng.range(-12, 12)),
      batteryPct: rng.int(58, 94),
      wfdEnabled: true,
    });
  }

  // Parallel flanking relays so routing stays resilient around attacker hotspots
  for (let i = 1; i < steps; i++) {
    const t = i / steps;
    const baseX = v1.x + (gw1.x - v1.x) * t;
    const baseY = v1.y + (gw1.y - v1.y) * t;
    nodes.push(
      {
        id: `R-N${String(i).padStart(2, '0')}`,
        label: `Kuzey Yedek Röle #${i}`,
        role: 'RELAY',
        x: clampWorld(baseX - 135 + rng.range(-18, 18)),
        y: clampWorld(baseY - 125 + rng.range(-18, 18)),
        batteryPct: rng.int(45, 90),
        wfdEnabled: true,
      },
      {
        id: `R-G${String(i).padStart(2, '0')}`,
        label: `Güney Yedek Röle #${i}`,
        role: 'RELAY',
        x: clampWorld(baseX + 135 + rng.range(-18, 18)),
        y: clampWorld(baseY + 125 + rng.range(-18, 18)),
        batteryPct: rng.int(45, 90),
        wfdEnabled: i % 2 === 0,
      },
    );
  }

  return nodes; // 4 + 10 + 20 = 34 nodes
}

const STRESS_WORLD_SIZE_M = 2800;

function buildStress200Nodes(seed: number): SimNodeSpec[] {
  const rng = new SeededRandom(seed);
  const nodes: SimNodeSpec[] = [];

  // 3 Perimeter Gateways (NE, SE, NW corners of the 2.8 x 2.8 km disaster zone)
  nodes.push(
    {
      id: 'GW-01',
      label: 'Kuzeydoğu Ana Gateway (Beşiktaş)',
      role: 'GATEWAY',
      x: 2660,
      y: 200,
      batteryPct: 100,
      wfdEnabled: true,
    },
    {
      id: 'GW-02',
      label: 'Güneydoğu Sahil Gateway (Kadıköy)',
      role: 'GATEWAY',
      x: 2660,
      y: 2600,
      batteryPct: 100,
      wfdEnabled: true,
    },
    {
      id: 'GW-03',
      label: 'Kuzeybatı Mobil Baz Gateway (Eyüp)',
      role: 'GATEWAY',
      x: 200,
      y: 200,
      batteryPct: 98,
      wfdEnabled: true,
    },
  );

  // 12 Victims distributed across the interior & southwestern disaster zones
  const victimCoords: Array<{ x: number; y: number; district: string }> = [
    { x: 260, y: 2540, district: 'Fatih Enkaz #1' },
    { x: 460, y: 2320, district: 'Aksaray Enkaz #2' },
    { x: 340, y: 1960, district: 'Zeytinburnu #3' },
    { x: 640, y: 2480, district: 'Samatya #4' },
    { x: 880, y: 2140, district: 'Yenikapı #5' },
    { x: 540, y: 1540, district: 'Bayrampaşa #6' },
    { x: 1120, y: 1860, district: 'Eminönü #7' },
    { x: 1380, y: 2360, district: 'Kumkapı #8' },
    { x: 960, y: 1320, district: 'Balat #9' },
    { x: 1460, y: 1440, district: 'Karaköy #10' },
    { x: 1820, y: 1940, district: 'Salacak #11' },
    { x: 1240, y: 920, district: 'Kasımpaşa #12' },
  ];
  victimCoords.forEach((v, idx) => {
    nodes.push({
      id: `V-${String(idx + 1).padStart(2, '0')}`,
      label: `Mağdur ${v.district}`,
      role: 'VICTIM',
      x: v.x,
      y: v.y,
      batteryPct: rng.int(34, 82),
      wfdEnabled: true,
    });
  });

  // 6 DoS Attackers (flood, forged signature, and mixed) positioned across active corridors
  const attackerSpecs: Array<{ x: number; y: number; mode: 'flood' | 'forged' | 'mixed' }> = [
    { x: 740, y: 2240, mode: 'flood' },
    { x: 1220, y: 1980, mode: 'forged' },
    { x: 980, y: 1580, mode: 'mixed' },
    { x: 1680, y: 1420, mode: 'flood' },
    { x: 2040, y: 960, mode: 'forged' },
    { x: 1920, y: 2180, mode: 'mixed' },
  ];
  attackerSpecs.forEach((atk, idx) => {
    nodes.push({
      id: `ATK-${String(idx + 1).padStart(2, '0')}`,
      label: `DoS Saldırganı #${idx + 1} (${atk.mode})`,
      role: 'ATTACKER',
      x: atk.x,
      y: atk.y,
      batteryPct: 100,
      wfdEnabled: true,
      attackMode: atk.mode,
    });
  });

  // 169 Fixed/Slightly-Jittered Urban Relays (13x13 grid across [150..2650], ~208m spacing)
  const gridDim = 13;
  const minCoord = 150;
  const span = STRESS_WORLD_SIZE_M - minCoord * 2;
  let relayCounter = 1;
  for (let row = 0; row < gridDim; row++) {
    for (let col = 0; col < gridDim; col++) {
      const baseX = minCoord + (col / (gridDim - 1)) * span;
      const baseY = minCoord + (row / (gridDim - 1)) * span;
      const isLowBattery = relayCounter % 17 === 0; // ~10 survival mode nodes (<15%)
      const isPedestrian = !isLowBattery && relayCounter % 5 === 0;
      nodes.push({
        id: `R-G${String(relayCounter).padStart(3, '0')}`,
        label: isLowBattery
          ? `Pil Koruma Rölesi #${relayCounter}`
          : isPedestrian
            ? `Hareketli Vatandaş #${relayCounter}`
            : `Şehir Rölesi #${relayCounter}`,
        role: 'RELAY',
        x: clampWorld(baseX + rng.range(-18, 18), 60, STRESS_WORLD_SIZE_M),
        y: clampWorld(baseY + rng.range(-18, 18), 60, STRESS_WORLD_SIZE_M),
        batteryPct: isLowBattery ? rng.int(10, 14) : rng.int(35, 96),
        bleRangeM: DEFAULT_BLE_RANGE_M,
        wfdRangeM: DEFAULT_WFD_RANGE_M,
        wfdEnabled: !isLowBattery,
        wanderRadiusM: isPedestrian ? 45 : 0,
        speedMps: isPedestrian ? rng.range(3, 6) : 0,
      });
      relayCounter++;
    }
  }

  // 20 Mobile DTN Rescue Vehicles & Patrol Carriers crossing all quadrants (Store-Carry-Forward)
  for (let i = 1; i <= 20; i++) {
    const startX = clampWorld(rng.range(240, STRESS_WORLD_SIZE_M - 240), 100, STRESS_WORLD_SIZE_M);
    const startY = clampWorld(rng.range(240, STRESS_WORLD_SIZE_M - 240), 100, STRESS_WORLD_SIZE_M);
    const midX = clampWorld(rng.range(350, STRESS_WORLD_SIZE_M - 350), 120, STRESS_WORLD_SIZE_M);
    const midY = clampWorld(rng.range(350, STRESS_WORLD_SIZE_M - 350), 120, STRESS_WORLD_SIZE_M);
    const targetGw =
      i % 3 === 0 ? { x: 2560, y: 260 } : i % 3 === 1 ? { x: 2560, y: 2520 } : { x: 280, y: 280 };

    nodes.push({
      id: `R-DTN${String(i).padStart(2, '0')}`,
      label: `Mobil DTN Ekibi #${i}`,
      role: 'RELAY',
      x: startX,
      y: startY,
      batteryPct: rng.int(75, 98),
      bleRangeM: DEFAULT_BLE_RANGE_M,
      wfdRangeM: DEFAULT_WFD_RANGE_M,
      wfdEnabled: true,
      speedMps: rng.range(38, 62),
      loopWaypoints: true,
      waypoints: [
        { x: midX, y: midY },
        targetGw,
        { x: startX, y: startY },
      ],
    });
  }

  // Total: 3 Gateways + 12 Victims + 6 Attackers + 169 Grid Relays + 20 Mobile DTN Relays = 210 nodes
  return nodes;
}

const HATAY_ORIGIN_LAT = 36.2025;
const HATAY_ORIGIN_LNG = 36.16;

function buildHatayAntakyaNodes(seed: number): SimNodeSpec[] {
  const rng = new SeededRandom(seed);
  const nodes: SimNodeSpec[] = [];

  // Key Hatay/Antakya CSV-aligned nodes across 2.5 x 2.5 km anchored at (36.2025, 36.1600)
  const cebrailSos = { x: 840, y: 1060 };
  const akevlerSos = { x: 420, y: 320 };
  const armutluSos = { x: 520, y: 2240 };
  const ataturkSafe = { x: 1420, y: 1280 };
  const cekmeceSafe = { x: 280, y: 2120 };
  const cetillikGw = { x: 1980, y: 580 };

  nodes.push(
    {
      id: '#SOS-104',
      label: 'Cebrail Mah. — Enkaz (3 Kişi Ses Alındı)',
      role: 'VICTIM',
      x: cebrailSos.x,
      y: cebrailSos.y,
      batteryPct: 14, // Survival mode (<15%) — relies on BLE 140m first hop!
      wfdEnabled: true,
    },
    {
      id: '#SOS-089',
      label: 'Akevler Mh. — Tıbbi Acil (Diyabet & Oksijen)',
      role: 'VICTIM',
      x: akevlerSos.x,
      y: akevlerSos.y,
      batteryPct: 32,
      wfdEnabled: true,
    },
    {
      id: '#SOS-042',
      label: 'Armutlu — Bebek & Gıda İhtiyacı',
      role: 'VICTIM',
      x: armutluSos.x,
      y: armutluSos.y,
      batteryPct: 58,
      wfdEnabled: true,
    },
    {
      id: '#SAFE-312',
      label: 'Atatürk Parkı — Toplanma Alanı (120 Kişi Güvende)',
      role: 'RELAY',
      x: ataturkSafe.x,
      y: ataturkSafe.y,
      batteryPct: 88,
      wfdEnabled: true,
    },
    {
      id: '#SAFE-184',
      label: 'Çekmece — Toplanma Alanı (340 Kişi Güvende)',
      role: 'RELAY',
      x: cekmeceSafe.x,
      y: cekmeceSafe.y,
      batteryPct: 92,
      wfdEnabled: true,
    },
    {
      id: 'GW-01',
      label: 'Çetillik — Ana Uydu/4G Ağ Geçidi (LoRa 868MHz)',
      role: 'GATEWAY',
      x: cetillikGw.x,
      y: cetillikGw.y,
      batteryPct: 100,
      wfdEnabled: true,
    },
  );

  // Dense BLE first-hop ring around #SOS-104 (Cebrail Mah., 14% survival mode = BLE 140m)
  const cebrailBleNeighbors = [
    { x: 940, y: 1010, lbl: 'Cebrail Sokak Rölesi #1' },
    { x: 910, y: 1140, lbl: 'Cebrail Sokak Rölesi #2' },
    { x: 750, y: 1005, lbl: 'Cebrail Batı Rölesi #3' },
  ];
  cebrailBleNeighbors.forEach((p, idx) => {
    nodes.push({
      id: `R-CEB${idx + 1}`,
      label: p.lbl,
      role: 'RELAY',
      x: p.x,
      y: p.y,
      batteryPct: rng.int(58, 92),
      bleRangeM: DEFAULT_BLE_RANGE_M,
      wfdRangeM: DEFAULT_WFD_RANGE_M,
      wfdEnabled: true,
    });
  });

  // Corridor 1: Cebrail Mah. -> Atatürk Parkı -> Çetillik GW-01 (8 hops / multi-path)
  const cebToGwSteps = 7;
  for (let i = 1; i < cebToGwSteps; i++) {
    const t = i / cebToGwSteps;
    nodes.push({
      id: `R-HAT${String(i).padStart(2, '0')}`,
      label: `Cebrail–Çetillik Röle #${i}`,
      role: 'RELAY',
      x: clampWorld(940 + (cetillikGw.x - 940) * t + rng.range(-15, 15)),
      y: clampWorld(1010 + (cetillikGw.y - 1010) * t + rng.range(-15, 15)),
      batteryPct: rng.int(45, 94),
      wfdEnabled: true,
    });
  }

  // Corridor 2: Akevler Mh. (#SOS-089) -> Çetillik GW-01 (7 relays)
  const akevSteps = 8;
  for (let i = 1; i < akevSteps; i++) {
    const t = i / akevSteps;
    nodes.push({
      id: `R-AKV${String(i).padStart(2, '0')}`,
      label: `Akevler Kuzey Röle #${i}`,
      role: 'RELAY',
      x: clampWorld(akevlerSos.x + (cetillikGw.x - akevlerSos.x) * t + rng.range(-16, 16)),
      y: clampWorld(akevlerSos.y + (cetillikGw.y - akevlerSos.y) * t + rng.range(-16, 16)),
      batteryPct: rng.int(38, 90),
      wfdEnabled: true,
    });
  }

  // Corridor 3: Çekmece (#SAFE-184) & Armutlu (#SOS-042) -> Atatürk Parkı -> Çetillik GW-01 (11 relays)
  const armToPark = 6;
  for (let i = 1; i <= armToPark; i++) {
    const t = i / (armToPark + 1);
    nodes.push({
      id: `R-ARM${String(i).padStart(2, '0')}`,
      label: `Armutlu–Park Röle #${i}`,
      role: 'RELAY',
      x: clampWorld(armutluSos.x + (ataturkSafe.x - armutluSos.x) * t + rng.range(-15, 15)),
      y: clampWorld(armutluSos.y + (ataturkSafe.y - armutluSos.y) * t + rng.range(-15, 15)),
      batteryPct: rng.int(42, 88),
      wfdEnabled: true,
    });
  }
  const parkToGw = 5;
  for (let i = 1; i <= parkToGw; i++) {
    const t = i / (parkToGw + 1);
    nodes.push({
      id: `R-PRK${String(i).padStart(2, '0')}`,
      label: `Atatürk Parkı–Çetillik #${i}`,
      role: 'RELAY',
      x: clampWorld(ataturkSafe.x + (cetillikGw.x - ataturkSafe.x) * t + rng.range(-14, 14)),
      y: clampWorld(ataturkSafe.y + (cetillikGw.y - ataturkSafe.y) * t + rng.range(-14, 14)),
      batteryPct: rng.int(55, 95),
      wfdEnabled: true,
    });
  }

  // Antakya Neighborhood Urban Relays (27 fixed/pedestrian relays, including 5 low-battery devices)
  for (let i = 1; i <= 27; i++) {
    const isLowBattery = i <= 5;
    const isMobile = i > 5 && i <= 14;
    nodes.push({
      id: `R-ANT${String(i).padStart(2, '0')}`,
      label: isLowBattery
        ? `Antakya Düşük Pil #${i}`
        : isMobile
          ? `Gönüllü Yaya Röle #${i}`
          : `Antakya Mahalle Rölesi #${i}`,
      role: 'RELAY',
      x: clampWorld(rng.range(220, 2240)),
      y: clampWorld(rng.range(240, 2280)),
      batteryPct: isLowBattery ? rng.int(9, 14) : rng.int(25, 93),
      wfdEnabled: !isLowBattery && rng.next() > 0.3,
      wanderRadiusM: isMobile ? 55 : 0,
      speedMps: isMobile ? rng.range(3, 6) : 0,
    });
  }

  // 4 Mobile AFAD / UMKE DTN Rescue Vehicles patrolling between Antakya neighborhoods & GW-01
  nodes.push(
    {
      id: 'R-AFAD1',
      label: 'AFAD Mobil DTN Aracı (Cebrail–Çetillik)',
      role: 'RELAY',
      x: 960,
      y: 980,
      batteryPct: 95,
      wfdEnabled: true,
      speedMps: 42,
      loopWaypoints: true,
      waypoints: [
        { x: 860, y: 1050 },
        { x: 1420, y: 1260 },
        { x: 1940, y: 620 },
        { x: 1420, y: 1260 },
      ],
    },
    {
      id: 'R-UMKE1',
      label: 'UMKE Ambulans DTN (Akevler–Çetillik)',
      role: 'RELAY',
      x: 560,
      y: 420,
      batteryPct: 91,
      wfdEnabled: true,
      speedMps: 45,
      loopWaypoints: true,
      waypoints: [
        { x: 440, y: 340 },
        { x: 1200, y: 480 },
        { x: 1940, y: 600 },
        { x: 1200, y: 480 },
      ],
    },
    {
      id: 'R-AFAD2',
      label: 'AFAD Lojistik DTN (Armutlu–Çekmece)',
      role: 'RELAY',
      x: 420,
      y: 2180,
      batteryPct: 89,
      wfdEnabled: true,
      speedMps: 48,
      loopWaypoints: true,
      waypoints: [
        { x: 300, y: 2120 },
        { x: 520, y: 2220 },
        { x: 1400, y: 1300 },
        { x: 1950, y: 610 },
      ],
    },
    {
      id: 'R-IHA1',
      label: 'Keşif İHA Rölesi (Asi Koridoru)',
      role: 'RELAY',
      x: 1320,
      y: 1120,
      batteryPct: 84,
      wfdEnabled: true,
      speedMps: 60,
      loopWaypoints: true,
      waypoints: [
        { x: 850, y: 1060 },
        { x: 1960, y: 590 },
        { x: 540, y: 2200 },
        { x: 1420, y: 1280 },
      ],
    },
  );

  // Total: 6 CSV-named nodes + 3 + 6 + 7 + 6 + 5 + 27 + 4 = 64 nodes (58+ relays!)
  return nodes;
}

export const SCENARIOS: Readonly<Record<ScenarioId, ScenarioDefinition>> = {
  'quake-chain': {
    id: 'quake-chain',
    name: 'Enkazdan 2.5 km Zincir',
    shortName: '2.5 km Zincir',
    description:
      '72 düğümlü şehir mesh topolojisinde enkaz altından gönderilen Ed25519 imzalı SOS paketi BLE + Wi-Fi Direct üzerinden çoklu atlamayla 2.85 km uzaklıktaki Gateway düğümüne ulaşır.',
    worldSizeM: WORLD_SIZE_M,
    defaultSeed: 202601,
    autoEmitSosAtMs: 700,
    autoEmitNote: 'Enkaz altındayım, 2 kişi mahsur, acil yardım!',
    zones: [
      {
        id: 'rubble-1',
        label: 'Enkaz Bölgesi (Fatih)',
        kind: 'rubble',
        x: 110,
        y: 1800,
        width: 440,
        height: 560,
      },
      {
        id: 'safe-1',
        label: 'İnternet Erişim Bölgesi',
        kind: 'safe-zone',
        x: 2080,
        y: 100,
        width: 340,
        height: 920,
      },
    ],
    buildNodes: buildQuakeChainNodes,
  },
  'dtn-courier': {
    id: 'dtn-courier',
    name: 'Hareketli DTN Kurye',
    shortName: 'DTN Kurye',
    description:
      'İzole enkaz adası ile 2 km uzaktaki Gateway arasında radyo bağlantısı yoktur. Hareketli AFAD DTN kuryesi Store-Carry-Forward ile SOS paketini ölü bölgeden taşıyıp teslim eder.',
    worldSizeM: WORLD_SIZE_M,
    defaultSeed: 202602,
    autoEmitSosAtMs: 500,
    autoEmitNote: 'İzole bölgedeyiz, şebeke yok, kurtarma ekibi gerekli.',
    zones: [
      {
        id: 'rubble-island',
        label: 'İzole Enkaz Adası',
        kind: 'rubble',
        x: 180,
        y: 1620,
        width: 410,
        height: 390,
      },
      {
        id: 'dead-zone',
        label: '1.4 km Ölü Radyo Bölgesi',
        kind: 'dead-zone',
        x: 680,
        y: 920,
        width: 1120,
        height: 700,
      },
      {
        id: 'gw-zone',
        label: 'AFAD Gateway Bölgesi',
        kind: 'safe-zone',
        x: 1820,
        y: 430,
        width: 490,
        height: 460,
      },
    ],
    buildNodes: buildDtnCourierNodes,
  },
  'partition-heal': {
    id: 'partition-heal',
    name: 'Ağ Bölünmesi & İyileşme',
    shortName: 'Ağ Bölünmesi',
    description:
      'İki ayrık küme başlangıçta birbirine ulaşamaz. 3 mobil köprü rölesi boşluğa yerleştiğinde bölünme iyileşir ve kuyrukta bekleyen SOS paketleri hızla Gateway düğümüne akar.',
    worldSizeM: WORLD_SIZE_M,
    defaultSeed: 202603,
    autoEmitSosAtMs: 600,
    autoEmitNote: 'Köprü yıkıldı, batı mahallesinde mahsur kaldık.',
    zones: [
      {
        id: 'river-gap',
        label: 'Yıkılan Köprü / Ayrık Bölge (760m)',
        kind: 'water',
        x: 940,
        y: 180,
        width: 640,
        height: 2140,
      },
      {
        id: 'west-rubble',
        label: 'Batı Afet Kümesi',
        kind: 'rubble',
        x: 240,
        y: 880,
        width: 680,
        height: 860,
      },
      {
        id: 'east-safe',
        label: 'Doğu Gateway Kümesi',
        kind: 'safe-zone',
        x: 1600,
        y: 860,
        width: 680,
        height: 820,
      },
    ],
    buildNodes: buildPartitionHealNodes,
  },
  'dos-defense': {
    id: 'dos-defense',
    name: 'DoS Saldırısı Dayanıklılığı',
    shortName: 'DoS Dayanıklılığı',
    description:
      'İki saldırgan düğüm hız sınırı aşan flood ve sahte imzalı paket yağmuru başlatır. @cnw/protocol RateLimiter + Ed25519 doğrulaması saldırıyı keserken gerçek SOS Gateway düğümüne ulaşır.',
    worldSizeM: WORLD_SIZE_M,
    defaultSeed: 202604,
    autoEmitSosAtMs: 1200,
    autoEmitNote: 'Saldırı altında gerçek acil çağrı — enkaz konumu doğrulandı.',
    zones: [
      {
        id: 'dos-rubble',
        label: 'Mağdur Bölgesi',
        kind: 'rubble',
        x: 180,
        y: 1840,
        width: 320,
        height: 360,
      },
      {
        id: 'dos-gw',
        label: 'Doğrulamalı Gateway',
        kind: 'safe-zone',
        x: 2000,
        y: 300,
        width: 360,
        height: 360,
      },
    ],
    buildNodes: buildDosDefenseNodes,
  },
  'stress-200': {
    id: 'stress-200',
    name: '200+ Düğüm Deprem Stres & Kaos',
    shortName: '200+ Stres & Kaos',
    description:
      '2.8 × 2.8 km alanda 210 düğüm (12 mağdur, 189 sabit/mobil röle, 3 çevre Gateway, 6 DoS saldırganı). Eşzamanlı SOS yayılımı, saldırı savunması ve düğüm kaybı dayanıklılığı.',
    worldSizeM: STRESS_WORLD_SIZE_M,
    defaultSeed: 202605,
    autoEmitSosAtMs: 800,
    autoEmitNote: 'Büyük Marmara depremi — çoklu enkaz ihbarı, acil yardım!',
    zones: [
      {
        id: 'stress-epicenter',
        label: 'Ağır Hasar Bölgesi (Güneybatı)',
        kind: 'rubble',
        x: 140,
        y: 1740,
        width: 1120,
        height: 920,
      },
      {
        id: 'stress-gw-ne',
        label: 'KD Gateway Koridoru',
        kind: 'safe-zone',
        x: 2440,
        y: 80,
        width: 300,
        height: 360,
      },
      {
        id: 'stress-gw-se',
        label: 'GD Gateway Koridoru',
        kind: 'safe-zone',
        x: 2440,
        y: 2360,
        width: 300,
        height: 360,
      },
      {
        id: 'stress-gw-nw',
        label: 'KB Gateway Koridoru',
        kind: 'safe-zone',
        x: 80,
        y: 80,
        width: 300,
        height: 360,
      },
    ],
    buildNodes: buildStress200Nodes,
  },
  'hatay-antakya': {
    id: 'hatay-antakya',
    name: 'Hatay / Antakya — Cebrail → Çetillik GW-01',
    shortName: 'Hatay / Antakya',
    regionLabel: 'Hatay / Antakya',
    originLat: HATAY_ORIGIN_LAT,
    originLng: HATAY_ORIGIN_LNG,
    description:
      'Hatay/Antakya (36.2025°N, 36.1600°E) afet senaryosu: Cebrail Mah. (#SOS-104, %14 pil), Akevler (#SOS-089), Armutlu (#SOS-042) ile Atatürk Parkı ve Çekmece toplanma alanlarından 58+ sabit/mobil röle üzerinden Çetillik GW-01 ağına canlı aktarım.',
    worldSizeM: WORLD_SIZE_M,
    defaultSeed: 202606,
    autoEmitSosAtMs: 650,
    autoEmitNote: 'Cebrail Mah. — 3 Kişi Ses Alındı (#SOS-104, %14 pil)',
    zones: [
      {
        id: 'hatay-cebrail',
        label: 'Cebrail Mah. (Enkaz #SOS-104)',
        kind: 'rubble',
        x: 680,
        y: 890,
        width: 360,
        height: 330,
      },
      {
        id: 'hatay-akevler',
        label: 'Akevler Mh. (Tıbbi #SOS-089)',
        kind: 'rubble',
        x: 240,
        y: 170,
        width: 370,
        height: 310,
      },
      {
        id: 'hatay-armutlu',
        label: 'Armutlu & Çekmece (#SOS-042 / #SAFE-184)',
        kind: 'rubble',
        x: 160,
        y: 1960,
        width: 560,
        height: 410,
      },
      {
        id: 'hatay-park',
        label: 'Atatürk Parkı (#SAFE-312)',
        kind: 'safe-zone',
        x: 1250,
        y: 1120,
        width: 350,
        height: 310,
      },
      {
        id: 'hatay-cetillik',
        label: 'Çetillik Uydu/4G Gateway (GW-01)',
        kind: 'safe-zone',
        x: 1780,
        y: 380,
        width: 440,
        height: 410,
      },
    ],
    buildNodes: buildHatayAntakyaNodes,
  },
};

export const SCENARIO_LIST: readonly ScenarioDefinition[] = [
  SCENARIOS['hatay-antakya'],
  SCENARIOS['quake-chain'],
  SCENARIOS['dtn-courier'],
  SCENARIOS['partition-heal'],
  SCENARIOS['dos-defense'],
  SCENARIOS['stress-200'],
];
