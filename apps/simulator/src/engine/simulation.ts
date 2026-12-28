import {
  createSignedPacket,
  DEFAULT_TTL,
  deriveShortNodeId,
  encodePacket,
  generateKeyPair,
  hashContact,
  keyPairFromPrivateKey,
  MeshPacket,
  MeshRouter,
  SafePayload,
  SosPayload,
  Urgency,
} from '@cnw/protocol';
import { SeededRandom } from './prng.js';
import { SCENARIOS } from './scenarios.js';
import {
  DEFAULT_BLE_RANGE_M,
  DEFAULT_WFD_RANGE_M,
  distanceMeters,
  GatewayDeliveryRecord,
  HopTrail,
  RadioTransport,
  RadioWave,
  ScenarioDefinition,
  ScenarioId,
  SimEventLog,
  SimMetrics,
  SimNode,
  SimNodeSpec,
  SimulationOptions,
  SURVIVAL_MODE_THRESHOLD_PCT,
  worldToGps,
} from './types.js';

interface PendingTransmission {
  id: number;
  senderNodeId: string;
  packet: MeshPacket;
  sendAtMs: number;
  forceWfd?: boolean;
  isAttack?: boolean;
  isDtnSync?: boolean;
  targetNodeId?: string;
}

const MAX_STEP_CHUNK_MS = 100;
const DTN_SYNC_INTERVAL_MS = 450;
const DTN_PEER_COOLDOWN_MS = 1200;
const ATTACK_INTERVAL_MS = 280;
const WAVE_DURATION_MS = 650;
const TRAIL_TTL_MS = 12_000;
const MAX_EVENT_LOGS = 80;
const MAX_TRAILS = 400;
const MAX_WAVES = 160;

function deterministicPrivateKeyHex(rng: SeededRandom): string {
  let hex = '';
  for (let i = 0; i < 32; i++) {
    hex += rng.int(0, 255).toString(16).padStart(2, '0');
  }
  return hex;
}

function flipLastHexChar(hex: string): string {
  const last = hex.charAt(hex.length - 1).toLowerCase();
  const replacement = last === '0' ? '1' : '0';
  return hex.slice(0, -1) + replacement;
}

/**
 * Headless, transport-faithful CNW disaster mesh simulator built directly on @cnw/protocol.
 * Zero DOM dependencies — runs identically inside Vitest and at 60fps in the browser Canvas UI.
 */
export class MeshSimulation {
  public scenario: ScenarioDefinition;
  public nodes: SimNode[] = [];
  public waves: RadioWave[] = [];
  public trails: HopTrail[] = [];
  public gatewayDeliveries: GatewayDeliveryRecord[] = [];
  public eventLogs: SimEventLog[] = [];

  private rng: SeededRandom;
  private startEpochMs: number;
  private simTimeMs = 0;
  private autoEmit: boolean;
  private autoEmitTriggered = false;
  private onGatewayDelivery?: SimulationOptions['onGatewayDelivery'];

  private nodeById = new Map<string, SimNode>();
  private nodeByPubKey = new Map<string, SimNode>();
  private pendingTx: PendingTransmission[] = [];
  private nextTxId = 1;
  private nextWaveId = 1;
  private nextTrailId = 1;
  private nextLogId = 1;
  private lastDtnScanMs = 0;

  // Metrics trackers
  private originatedLegitIds = new Set<string>();
  private originatedPacketOrigin = new Map<string, { nodeId: string; x: number; y: number }>();
  private deliveredLegitIds = new Set<string>();
  private deliveredByGateway = new Set<string>(); // `${gatewayId}:${packetId}`
  private deliveredHopsSum = 0;
  private maxDistanceM = 0;
  private totalTransmissions = 0;
  private blockedDuplicates = 0;
  private blockedDos = 0;
  private attackerPacketsSent = 0;
  private attackerPacketsDeliveredToGateway = 0;
  private dtnTransfers = 0;

  constructor(scenarioId: ScenarioId = 'quake-chain', options: SimulationOptions = {}) {
    this.scenario = SCENARIOS[scenarioId];
    this.rng = new SeededRandom(options.seed ?? this.scenario.defaultSeed);
    this.startEpochMs = options.startEpochMs ?? Date.now();
    this.autoEmit = options.autoEmit ?? true;
    this.onGatewayDelivery = options.onGatewayDelivery;
    this.loadScenario(scenarioId, options.seed, options.startEpochMs);
  }

  public get currentSimTimeMs(): number {
    return this.simTimeMs;
  }

  public get currentEpochMs(): number {
    return this.startEpochMs + Math.floor(this.simTimeMs);
  }

  public setOnGatewayDelivery(cb?: SimulationOptions['onGatewayDelivery']): void {
    this.onGatewayDelivery = cb;
  }

  public loadScenario(scenarioId: ScenarioId, seed?: number, startEpochMs?: number): void {
    this.scenario = SCENARIOS[scenarioId];
    const effectiveSeed = seed ?? this.scenario.defaultSeed;
    this.rng = new SeededRandom(effectiveSeed);
    this.startEpochMs = startEpochMs ?? Date.now();
    this.simTimeMs = 0;
    this.autoEmitTriggered = false;
    this.lastDtnScanMs = 0;

    this.nodes = [];
    this.waves = [];
    this.trails = [];
    this.gatewayDeliveries = [];
    this.eventLogs = [];
    this.nodeById.clear();
    this.nodeByPubKey.clear();
    this.pendingTx = [];

    this.originatedLegitIds.clear();
    this.originatedPacketOrigin.clear();
    this.deliveredLegitIds.clear();
    this.deliveredByGateway.clear();
    this.deliveredHopsSum = 0;
    this.maxDistanceM = 0;
    this.totalTransmissions = 0;
    this.blockedDuplicates = 0;
    this.blockedDos = 0;
    this.attackerPacketsSent = 0;
    this.attackerPacketsDeliveredToGateway = 0;
    this.dtnTransfers = 0;

    const specs = this.scenario.buildNodes(effectiveSeed);
    for (const spec of specs) {
      const node = this.createNodeFromSpec(spec);
      this.nodes.push(node);
      this.nodeById.set(node.id, node);
      this.nodeByPubKey.set(node.keyPair.publicKey, node);
    }

    this.pushLog(
      'info',
      `Senaryo yüklendi: ${this.scenario.name} (${this.nodes.length} düğüm, ${(this.scenario.worldSizeM / 1000).toFixed(1)}×${(this.scenario.worldSizeM / 1000).toFixed(1)} km)`,
    );
  }

  private createNodeFromSpec(spec: SimNodeSpec): SimNode {
    const privHex = deterministicPrivateKeyHex(this.rng);
    const keyPair = keyPairFromPrivateKey(privHex);
    const shortId = deriveShortNodeId(keyPair.publicKey);
    const batteryPct = spec.batteryPct ?? 85;
    const survivalMode = batteryPct < SURVIVAL_MODE_THRESHOLD_PCT;

    const router = new MeshRouter({
      nodeId: shortId,
      isGateway: spec.role === 'GATEWAY',
      minJitterMs: 80,
      maxJitterMs: 260,
      verifySignatures: true,
      random: () => this.rng.next(),
    });

    return {
      id: spec.id,
      shortId,
      label: spec.label,
      role: spec.role,
      x: spec.x,
      y: spec.y,
      homeX: spec.x,
      homeY: spec.y,
      vx: 0,
      vy: 0,
      waypoints: spec.waypoints ? spec.waypoints.map((w) => ({ ...w })) : undefined,
      waypointIndex: 0,
      speedMps: spec.speedMps ?? 0,
      loopWaypoints: spec.loopWaypoints ?? false,
      wanderRadiusM: spec.wanderRadiusM ?? 0,
      attackMode: spec.attackMode ?? 'mixed',
      batteryPct,
      bleRangeM: spec.bleRangeM ?? DEFAULT_BLE_RANGE_M,
      wfdRangeM: spec.wfdRangeM ?? DEFAULT_WFD_RANGE_M,
      wfdEnabled: spec.wfdEnabled ?? true,
      wfdActiveUntilMs: 0,
      survivalMode,
      keyPair,
      router,
      packetsSent: 0,
      packetsReceived: 0,
      packetsForwarded: 0,
      packetsDroppedDup: 0,
      packetsDroppedDos: 0,
      lastActivityMs: -1,
      lastAttackMs: 0,
      attackSeq: 0,
      lastSyncByPeer: new Map<string, number>(),
      recentPacketIds: [],
    };
  }

  public getNode(nodeId: string): SimNode | undefined {
    return this.nodeById.get(nodeId);
  }

  /**
   * Originates a real Ed25519-signed SOS packet from a victim (or specified node).
   */
  public emitSos(
    fromNodeId?: string,
    opts: { urgency?: Urgency; note?: string; peopleCount?: number } = {},
  ): MeshPacket<SosPayload> | null {
    const node = fromNodeId
      ? this.nodeById.get(fromNodeId)
      : this.nodes.find((n) => n.role === 'VICTIM' && n.batteryPct > 0);
    if (!node || node.batteryPct <= 0) return null;

    const gps = worldToGps(
      node.x,
      node.y,
      this.scenario.worldSizeM,
      this.scenario.originLat,
      this.scenario.originLng,
    );
    const payload: SosPayload = {
      lat: gps.lat,
      lng: gps.lng,
      accuracyM: 8,
      batteryPct: Math.round(node.batteryPct),
      urgency: opts.urgency ?? 1,
      peopleCount: opts.peopleCount ?? 2,
      note: opts.note ?? this.scenario.autoEmitNote,
      contactHashes: [hashContact('demo@example.org'), hashContact('contact@example.org')],
    };

    const packet = createSignedPacket<SosPayload>(
      {
        type: 'SOS',
        payload,
        ttl: DEFAULT_TTL,
        createdAt: this.currentEpochMs,
      },
      node.keyPair,
    );

    const decision = node.router.originate(packet, this.currentEpochMs);
    if (!decision.accepted) return null;

    this.originatedLegitIds.add(packet.packetId);
    this.originatedPacketOrigin.set(packet.packetId, {
      nodeId: node.id,
      x: node.x,
      y: node.y,
    });
    node.packetsSent += 1;
    node.lastActivityMs = this.simTimeMs;
    this.rememberNodePacket(node, packet.packetId);

    if (decision.shouldForward && decision.forwardedPacket) {
      this.scheduleTransmission({
        senderNodeId: node.id,
        packet: decision.forwardedPacket,
        sendAtMs: this.simTimeMs + 10,
        forceWfd: true,
      });
    }

    if (decision.shouldUploadToGateway && node.role === 'GATEWAY') {
      this.handleGatewayArrival(node, packet);
    }

    this.pushLog(
      'sos',
      `SOS yayınlandı: ${node.id} (${gps.lat.toFixed(4)}, ${gps.lng.toFixed(4)})`,
    );
    return packet;
  }

  /**
   * Originates a real Ed25519-signed SAFE ("Güvendeyim") packet from a victim/relay node.
   */
  public emitSafe(
    fromNodeId?: string,
    opts: { note?: string } = {},
  ): MeshPacket<SafePayload> | null {
    const node = fromNodeId
      ? this.nodeById.get(fromNodeId)
      : this.nodes.find((n) => n.role === 'VICTIM' && n.batteryPct > 0) ??
        this.nodes.find((n) => n.role === 'RELAY' && n.batteryPct > 0);
    if (!node || node.batteryPct <= 0) return null;

    const gps = worldToGps(
      node.x,
      node.y,
      this.scenario.worldSizeM,
      this.scenario.originLat,
      this.scenario.originLng,
    );
    const payload: SafePayload = {
      lat: gps.lat,
      lng: gps.lng,
      accuracyM: 12,
      batteryPct: Math.round(node.batteryPct),
      note: opts.note ?? 'Güvendeyim, toplanma alanındayım.',
      contactHashes: [hashContact('demo@example.org')],
    };

    const packet = createSignedPacket<SafePayload>(
      {
        type: 'SAFE',
        payload,
        ttl: DEFAULT_TTL,
        createdAt: this.currentEpochMs,
      },
      node.keyPair,
    );

    const decision = node.router.originate(packet, this.currentEpochMs);
    if (!decision.accepted) return null;

    this.originatedLegitIds.add(packet.packetId);
    this.originatedPacketOrigin.set(packet.packetId, {
      nodeId: node.id,
      x: node.x,
      y: node.y,
    });
    node.packetsSent += 1;
    node.lastActivityMs = this.simTimeMs;
    this.rememberNodePacket(node, packet.packetId);

    if (decision.shouldForward && decision.forwardedPacket) {
      this.scheduleTransmission({
        senderNodeId: node.id,
        packet: decision.forwardedPacket,
        sendAtMs: this.simTimeMs + 10,
      });
    }

    if (decision.shouldUploadToGateway && node.role === 'GATEWAY') {
      this.handleGatewayArrival(node, packet);
    }

    this.pushLog('safe', `Güvendeyim paketi yayınlandı: ${node.id}`);
    return packet;
  }

  /**
   * Advances simulation time by dtMs using small physics substeps so fast speeds (e.g. 5x)
   * never tunnel moving DTN couriers past radio range.
   */
  public step(dtMs: number): void {
    if (dtMs <= 0) return;
    let remaining = dtMs;
    while (remaining > 0) {
      const chunk = Math.min(remaining, MAX_STEP_CHUNK_MS);
      this.stepSingle(chunk);
      remaining -= chunk;
    }
  }

  private stepSingle(dtMs: number): void {
    this.simTimeMs += dtMs;
    const dtSec = dtMs / 1000;

    // 1. Auto-emit initial scenario SOS once timer is reached
    if (this.autoEmit && !this.autoEmitTriggered && this.simTimeMs >= this.scenario.autoEmitSosAtMs) {
      this.autoEmitTriggered = true;
      this.emitSos();
    }

    // 2. Move mobile nodes & apply passive battery drain
    for (const node of this.nodes) {
      this.updateNodeMovement(node, dtSec);
      this.updatePassiveBattery(node, dtSec);
    }

    // 3. Attacker nodes emit DoS flood / forged packets
    for (const node of this.nodes) {
      if (node.role === 'ATTACKER' && node.batteryPct > 0) {
        if (this.simTimeMs - node.lastAttackMs >= ATTACK_INTERVAL_MS) {
          node.lastAttackMs = this.simTimeMs;
          this.emitAttackPacket(node);
        }
      }
    }

    // 4. Execute scheduled radio transmissions whose jitter timer has elapsed
    this.flushDueTransmissions();

    // 5. Store-Carry-Forward (DTN) periodic neighbor sync for queued packets
    if (this.simTimeMs - this.lastDtnScanMs >= DTN_SYNC_INTERVAL_MS) {
      this.lastDtnScanMs = this.simTimeMs;
      this.runDtnNeighborSync();
    }

    // 6. Prune expired visual waves & trails
    this.pruneVisuals();
  }

  private updateNodeMovement(node: SimNode, dtSec: number): void {
    if (node.batteryPct <= 0 || node.speedMps <= 0) {
      node.vx = 0;
      node.vy = 0;
      return;
    }

    if (node.waypoints && node.waypoints.length > 0) {
      const target = node.waypoints[node.waypointIndex];
      if (!target) {
        node.vx = 0;
        node.vy = 0;
        return;
      }
      const dx = target.x - node.x;
      const dy = target.y - node.y;
      const dist = Math.hypot(dx, dy);
      const stepDist = node.speedMps * dtSec;

      if (dist <= stepDist || dist < 1) {
        node.x = target.x;
        node.y = target.y;
        if (node.waypointIndex < node.waypoints.length - 1) {
          node.waypointIndex += 1;
        } else if (node.loopWaypoints) {
          node.waypointIndex = 0;
        } else {
          node.vx = 0;
          node.vy = 0;
          return;
        }
      } else {
        node.vx = (dx / dist) * node.speedMps;
        node.vy = (dy / dist) * node.speedMps;
        node.x += node.vx * dtSec;
        node.y += node.vy * dtSec;
      }
      return;
    }

    if (node.wanderRadiusM > 0) {
      if (!node.wanderTarget) {
        const angle = this.rng.range(0, Math.PI * 2);
        const r = this.rng.range(8, node.wanderRadiusM);
        const maxCoord = this.scenario.worldSizeM - 60;
        node.wanderTarget = {
          x: Math.max(60, Math.min(maxCoord, node.homeX + Math.cos(angle) * r)),
          y: Math.max(60, Math.min(maxCoord, node.homeY + Math.sin(angle) * r)),
        };
      }
      const dx = node.wanderTarget.x - node.x;
      const dy = node.wanderTarget.y - node.y;
      const dist = Math.hypot(dx, dy);
      if (dist < 4) {
        node.wanderTarget = undefined;
        node.vx = 0;
        node.vy = 0;
      } else {
        node.vx = (dx / dist) * node.speedMps;
        node.vy = (dy / dist) * node.speedMps;
        node.x += node.vx * dtSec;
        node.y += node.vy * dtSec;
      }
    }
  }

  private updatePassiveBattery(node: SimNode, dtSec: number): void {
    if (node.role === 'GATEWAY' || node.role === 'ATTACKER' || node.batteryPct <= 0) {
      return;
    }
    // Gentle idle BLE advertising drain (~0.002%/s in normal mode, half in survival mode)
    const drain = (node.survivalMode ? 0.001 : 0.002) * dtSec;
    node.batteryPct = Math.max(0, node.batteryPct - drain);
    node.survivalMode = node.batteryPct < SURVIVAL_MODE_THRESHOLD_PCT;
  }

  private emitAttackPacket(attacker: SimNode): void {
    attacker.attackSeq += 1;
    const gps = worldToGps(
      attacker.x,
      attacker.y,
      this.scenario.worldSizeM,
      this.scenario.originLat,
      this.scenario.originLng,
    );
    const useForged =
      attacker.attackMode === 'forged' ||
      (attacker.attackMode === 'mixed' && attacker.attackSeq % 3 === 0);

    // Note: flood attacker reuses its own keypair so honest MeshRouter RateLimiter catches >3 SOS/min;
    // forged attacker corrupts its Ed25519 signature so honest routers trigger invalid_signature + 5m cooldown.
    const signingKey =
      useForged && attacker.attackSeq % 5 === 0 ? generateKeyPair() : attacker.keyPair;
    let packet: MeshPacket = createSignedPacket<SosPayload>(
      {
        type: 'SOS',
        payload: {
          lat: gps.lat,
          lng: gps.lng,
          accuracyM: 50,
          batteryPct: 99,
          urgency: 1,
          note: `SPAM-FLOOD-#${attacker.attackSeq}`,
        },
        ttl: DEFAULT_TTL,
        createdAt: this.currentEpochMs,
      },
      signingKey,
    );

    if (useForged) {
      packet = {
        ...packet,
        signature: flipLastHexChar(packet.signature),
      };
    }

    this.attackerPacketsSent += 1;
    attacker.packetsSent += 1;
    attacker.lastActivityMs = this.simTimeMs;

    this.scheduleTransmission({
      senderNodeId: attacker.id,
      packet,
      sendAtMs: this.simTimeMs,
      forceWfd: true,
      isAttack: true,
    });
  }

  private scheduleTransmission(tx: Omit<PendingTransmission, 'id'>): void {
    this.pendingTx.push({ ...tx, id: this.nextTxId++ });
  }

  private selectTransport(sender: SimNode, tx: PendingTransmission): RadioTransport {
    if (!sender.wfdEnabled || sender.survivalMode) {
      return 'BLE';
    }
    if (
      tx.forceWfd ||
      tx.isDtnSync ||
      tx.packet.type === 'SOS' ||
      sender.router.queue.size >= 3
    ) {
      return 'WFD';
    }
    return 'BLE';
  }

  private flushDueTransmissions(): void {
    if (this.pendingTx.length === 0) return;

    const due: PendingTransmission[] = [];
    const later: PendingTransmission[] = [];
    for (const tx of this.pendingTx) {
      if (tx.sendAtMs <= this.simTimeMs) {
        due.push(tx);
      } else {
        later.push(tx);
      }
    }
    this.pendingTx = later;

    // Transmit higher priority (lower priority integer: SOS=0) first
    due.sort((a, b) => a.packet.priority - b.packet.priority || a.sendAtMs - b.sendAtMs);

    for (const tx of due) {
      this.executeTransmission(tx);
    }
  }

  private executeTransmission(tx: PendingTransmission): void {
    const sender = this.nodeById.get(tx.senderNodeId);
    if (!sender || sender.batteryPct <= 0) return;

    const transport = this.selectTransport(sender, tx);
    const rangeM = transport === 'WFD' ? sender.wfdRangeM : sender.bleRangeM;

    if (transport === 'WFD') {
      sender.wfdActiveUntilMs = Math.max(sender.wfdActiveUntilMs, this.simTimeMs + 1400);
    }

    if (sender.role !== 'GATEWAY' && sender.role !== 'ATTACKER') {
      const txDrain = transport === 'WFD' ? 0.12 : 0.03;
      sender.batteryPct = Math.max(0, sender.batteryPct - txDrain);
      sender.survivalMode = sender.batteryPct < SURVIVAL_MODE_THRESHOLD_PCT;
    }

    sender.lastActivityMs = this.simTimeMs;
    this.totalTransmissions += 1;

    this.waves.push({
      id: this.nextWaveId++,
      fromNodeId: sender.id,
      x: sender.x,
      y: sender.y,
      maxRadiusM: rangeM,
      transport,
      packetType: tx.packet.type,
      isAttack: Boolean(tx.isAttack),
      startedAtMs: this.simTimeMs,
      durationMs: WAVE_DURATION_MS,
    });

    const recipients = tx.targetNodeId
      ? [this.nodeById.get(tx.targetNodeId)].filter((n): n is SimNode => Boolean(n))
      : this.nodes;

    for (const neighbor of recipients) {
      if (neighbor.id === sender.id || neighbor.batteryPct <= 0 || neighbor.role === 'ATTACKER') {
        continue;
      }
      const dist = distanceMeters(sender.x, sender.y, neighbor.x, neighbor.y);
      if (dist > rangeM) continue;

      this.deliverToNeighbor(sender, neighbor, tx.packet, transport, Boolean(tx.isAttack), Boolean(tx.isDtnSync));
    }
  }

  private deliverToNeighbor(
    sender: SimNode,
    neighbor: SimNode,
    packet: MeshPacket,
    transport: RadioTransport,
    isAttack: boolean,
    isDtnSync: boolean,
  ): void {
    const decision = neighbor.router.processIncoming(packet, this.currentEpochMs);

    if (!decision.accepted) {
      if (decision.reason === 'duplicate') {
        this.blockedDuplicates += 1;
        neighbor.packetsDroppedDup += 1;
      } else if (
        decision.reason === 'rate_limited' ||
        decision.reason === 'sender_blocked' ||
        decision.reason === 'invalid_signature'
      ) {
        this.blockedDos += 1;
        neighbor.packetsDroppedDos += 1;
        if (this.blockedDos === 1 || this.blockedDos % 25 === 0) {
          this.pushLog(
            'dos',
            `DoS engellendi (${neighbor.id}): ${decision.reason} — toplam ${this.blockedDos} zararlı paket reddedildi`,
          );
        }
      }
      return;
    }

    neighbor.packetsReceived += 1;
    neighbor.lastActivityMs = this.simTimeMs;
    this.rememberNodePacket(neighbor, packet.packetId);

    if (isDtnSync) {
      this.dtnTransfers += 1;
    }

    const reachedGw = Boolean(decision.shouldUploadToGateway && neighbor.role === 'GATEWAY');

    this.trails.push({
      id: this.nextTrailId++,
      packetId: packet.packetId,
      packetType: packet.type,
      fromNodeId: sender.id,
      toNodeId: neighbor.id,
      fromX: sender.x,
      fromY: sender.y,
      toX: neighbor.x,
      toY: neighbor.y,
      transport,
      hopCount: packet.hopCount + 1,
      createdAtMs: this.simTimeMs,
      expiresAtMs: this.simTimeMs + (packet.type === 'SOS' ? TRAIL_TTL_MS * 1.5 : TRAIL_TTL_MS),
      deliveredToGateway: reachedGw,
    });

    if (reachedGw) {
      this.handleGatewayArrival(neighbor, packet, isAttack);
    }

    if (decision.shouldForward && decision.forwardedPacket) {
      // Survival mode adds extra backoff to save radio duty-cycle, while still forwarding P0 SOS
      const extraBackoff = neighbor.survivalMode ? 180 : 0;
      const jitter = (decision.forwardJitterMs ?? 120) + extraBackoff;
      neighbor.packetsForwarded += 1;
      neighbor.router.queue.markForwarded(packet.packetId);

      this.scheduleTransmission({
        senderNodeId: neighbor.id,
        packet: decision.forwardedPacket,
        sendAtMs: this.simTimeMs + jitter,
        forceWfd: packet.type === 'SOS' || isDtnSync,
        isAttack,
      });
    }
  }

  private handleGatewayArrival(
    gateway: SimNode,
    packet: MeshPacket,
    isAttack = false,
  ): void {
    if (packet.type !== 'SOS' && packet.type !== 'SAFE') return;

    const gwKey = `${gateway.id}:${packet.packetId}`;
    if (this.deliveredByGateway.has(gwKey)) return;
    this.deliveredByGateway.add(gwKey);

    gateway.router.queue.markUploaded([packet.packetId], this.currentEpochMs);

    const originNode = this.nodeByPubKey.get(packet.senderPubKey);
    const originMeta = this.originatedPacketOrigin.get(packet.packetId);
    const originX = originMeta?.x ?? originNode?.x ?? gateway.x;
    const originY = originMeta?.y ?? originNode?.y ?? gateway.y;
    const distM = Math.round(distanceMeters(originX, originY, gateway.x, gateway.y));

    const senderIsAttacker = isAttack || originNode?.role === 'ATTACKER';
    if (senderIsAttacker) {
      this.attackerPacketsDeliveredToGateway += 1;
    }

    const hops = Math.max(1, packet.hopCount + 1);
    const latencyMs = Math.max(0, this.currentEpochMs - packet.createdAt);

    let wireBytes = 0;
    try {
      wireBytes = encodePacket(packet).byteLength;
    } catch {
      wireBytes = 0;
    }

    const record: GatewayDeliveryRecord = {
      packetId: packet.packetId,
      packetType: packet.type,
      gatewayId: gateway.id,
      gatewayLabel: gateway.label,
      senderPubKey: packet.senderPubKey,
      originNodeId: originMeta?.nodeId ?? originNode?.id ?? null,
      hopCount: hops,
      distanceM: distM,
      latencyMs,
      wireBytes,
      trace: [...(packet.trace ?? []), gateway.shortId],
      deliveredAtMs: this.simTimeMs,
      packet,
      isAttacker: senderIsAttacker,
    };

    this.gatewayDeliveries.unshift(record);
    if (this.gatewayDeliveries.length > 100) {
      this.gatewayDeliveries.length = 100;
    }

    if (!senderIsAttacker && !this.deliveredLegitIds.has(packet.packetId)) {
      this.deliveredLegitIds.add(packet.packetId);
      this.deliveredHopsSum += hops;
      if (distM > this.maxDistanceM) {
        this.maxDistanceM = distM;
      }

      this.pushLog(
        'gateway',
        `${packet.type} → ${gateway.id} teslim edildi (${hops} hop, ${(distM / 1000).toFixed(2)} km, ${wireBytes}B)`,
      );

      // Gateway broadcasts signed ACK back into local neighborhood
      const ackPacket = createSignedPacket(
        {
          type: 'ACK',
          payload: {
            ackPacketId: packet.packetId,
            gatewayId: gateway.id,
            receivedAt: this.currentEpochMs,
          },
          ttl: 6,
          createdAt: this.currentEpochMs,
        },
        gateway.keyPair,
      );
      const ackDec = gateway.router.originate(ackPacket, this.currentEpochMs);
      if (ackDec.accepted && ackDec.shouldForward && ackDec.forwardedPacket) {
        this.scheduleTransmission({
          senderNodeId: gateway.id,
          packet: ackDec.forwardedPacket,
          sendAtMs: this.simTimeMs + 90,
        });
      }
    }

    if (!senderIsAttacker && this.onGatewayDelivery) {
      this.onGatewayDelivery(gateway.id, packet, record);
    }
  }

  /**
   * Store-Carry-Forward (DTN) sync: whenever two nodes come within radio range,
   * exchange queue summaries via PriorityQueue.getMissing() and transfer missing SOS/SAFE packets.
   */
  private runDtnNeighborSync(): void {
    const activeNodes = this.nodes.filter(
      (n) => n.batteryPct > 0 && n.role !== 'ATTACKER',
    );

    for (let i = 0; i < activeNodes.length; i++) {
      const a = activeNodes[i]!;
      if (a.router.queue.size === 0) continue;

      const maxRangeA = a.wfdEnabled && !a.survivalMode ? a.wfdRangeM : a.bleRangeM;

      for (let j = 0; j < activeNodes.length; j++) {
        if (i === j) continue;
        const b = activeNodes[j]!;

        if (Math.abs(a.x - b.x) > maxRangeA || Math.abs(a.y - b.y) > maxRangeA) continue;
        const dist = distanceMeters(a.x, a.y, b.x, b.y);
        if (dist > maxRangeA) continue;

        const lastSync = a.lastSyncByPeer.get(b.id) ?? -Infinity;
        if (this.simTimeMs - lastSync < DTN_PEER_COOLDOWN_MS) continue;

        // Compute missing high-priority packets using real @cnw/protocol PriorityQueue.getMissing()
        const missing = a.router.queue
          .getMissing(b.router.queue.getPacketIds(), 6)
          .filter(
            (pkt) =>
              (pkt.type === 'SOS' || pkt.type === 'SAFE') &&
              !b.router.dedup.has(pkt.packetId, this.currentEpochMs) &&
              (pkt.ttl > 1 || (pkt.ttl >= 1 && b.role === 'GATEWAY')),
          );

        if (missing.length === 0) continue;

        a.lastSyncByPeer.set(b.id, this.simTimeMs);
        let syncedAny = false;

        for (const pkt of missing) {
          const isOrigin = pkt.senderPubKey === a.keyPair.publicKey;
          const nextTrace = [...(pkt.trace ?? []), a.shortId].slice(-16);
          const forwarded: MeshPacket = isOrigin
            ? { ...pkt, trace: nextTrace }
            : {
                ...pkt,
                ttl: Math.max(1, pkt.ttl - 1),
                hopCount: pkt.hopCount + 1,
                trace: nextTrace,
              };

          this.scheduleTransmission({
            senderNodeId: a.id,
            targetNodeId: b.id,
            packet: forwarded,
            sendAtMs: this.simTimeMs + 30,
            forceWfd: true,
            isDtnSync: true,
          });
          syncedAny = true;
        }

        if (syncedAny && (a.speedMps > 5 || b.speedMps > 5)) {
          this.pushLog(
            'dtn',
            `DTN Store-Carry-Forward: ${a.id} → ${b.id} (${missing.length} paket senkronize edildi)`,
          );
        }
      }
    }
  }

  private rememberNodePacket(node: SimNode, packetId: string): void {
    if (!node.recentPacketIds.includes(packetId)) {
      node.recentPacketIds.unshift(packetId);
      if (node.recentPacketIds.length > 10) {
        node.recentPacketIds.length = 10;
      }
    }
  }

  private pushLog(level: SimEventLog['level'], message: string): void {
    this.eventLogs.unshift({
      id: this.nextLogId++,
      simTimeMs: this.simTimeMs,
      level,
      message,
    });
    if (this.eventLogs.length > MAX_EVENT_LOGS) {
      this.eventLogs.length = MAX_EVENT_LOGS;
    }
  }

  private pruneVisuals(): void {
    if (this.waves.length > 0) {
      this.waves = this.waves.filter((w) => this.simTimeMs - w.startedAtMs <= w.durationMs);
      if (this.waves.length > MAX_WAVES) {
        this.waves = this.waves.slice(-MAX_WAVES);
      }
    }
    if (this.trails.length > 0) {
      this.trails = this.trails.filter((t) => t.expiresAtMs > this.simTimeMs);
      if (this.trails.length > MAX_TRAILS) {
        this.trails = this.trails.slice(-MAX_TRAILS);
      }
    }
  }

  public getMetrics(): SimMetrics {
    const originated = this.originatedLegitIds.size;
    const delivered = this.deliveredLegitIds.size;
    const deliveryRatePct = originated > 0 ? Math.round((delivered / originated) * 100) : 0;
    const avgHopCount =
      delivered > 0 ? Number((this.deliveredHopsSum / delivered).toFixed(1)) : 0;

    let activeWfdLinks = 0;
    let survivalModeNodes = 0;
    for (const n of this.nodes) {
      if (n.wfdActiveUntilMs > this.simTimeMs) activeWfdLinks += 1;
      if (n.survivalMode) survivalModeNodes += 1;
    }

    return {
      simTimeMs: this.simTimeMs,
      nodeCount: this.nodes.length,
      totalOriginatedLegit: originated,
      totalDeliveredToGateway: delivered,
      deliveryRatePct,
      avgHopCount,
      maxDistanceM: this.maxDistanceM,
      totalTransmissions: this.totalTransmissions,
      blockedDuplicates: this.blockedDuplicates,
      blockedDos: this.blockedDos,
      activeWfdLinks,
      survivalModeNodes,
      attackerPacketsSent: this.attackerPacketsSent,
      attackerPacketsDeliveredToGateway: this.attackerPacketsDeliveredToGateway,
      dtnTransfers: this.dtnTransfers,
    };
  }
}
