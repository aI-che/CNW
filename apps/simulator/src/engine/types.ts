import type { KeyPair, MeshPacket, MeshRouter, PacketType } from '@cnw/protocol';

export const WORLD_SIZE_M = 2500;
export const ORIGIN_LAT = 41.0082;
export const ORIGIN_LNG = 28.9784;

const METERS_PER_DEG_LAT = 111_320;
const METERS_PER_DEG_LNG = METERS_PER_DEG_LAT * Math.cos((ORIGIN_LAT * Math.PI) / 180);

export const DEFAULT_BLE_RANGE_M = 140;
export const DEFAULT_WFD_RANGE_M = 260;
export const SURVIVAL_MODE_THRESHOLD_PCT = 15;

export type NodeRole = 'VICTIM' | 'RELAY' | 'GATEWAY' | 'ATTACKER';
export type RadioTransport = 'BLE' | 'WFD';
export type ScenarioId =
  | 'quake-chain'
  | 'dtn-courier'
  | 'partition-heal'
  | 'dos-defense'
  | 'stress-200'
  | 'hatay-antakya';

export interface Vec2 {
  x: number;
  y: number;
}

export interface GpsCoord {
  lat: number;
  lng: number;
}

/**
 * Converts simulator world coordinates (0..worldSizeM, y increasing downward on canvas)
 * to WGS84 GPS coordinates centered on originLat/originLng (default: Istanbul/Marmara).
 */
export function worldToGps(
  x: number,
  y: number,
  worldSizeM = WORLD_SIZE_M,
  originLat = ORIGIN_LAT,
  originLng = ORIGIN_LNG,
): GpsCoord {
  const metersPerDegLng = METERS_PER_DEG_LAT * Math.cos((originLat * Math.PI) / 180);
  const dx = x - worldSizeM / 2;
  const dy = worldSizeM / 2 - y; // north is up (smaller y)
  return {
    lat: Number((originLat + dy / METERS_PER_DEG_LAT).toFixed(6)),
    lng: Number((originLng + dx / metersPerDegLng).toFixed(6)),
  };
}

/**
 * Converts WGS84 GPS coordinates back to simulator world meters.
 */
export function gpsToWorld(
  lat: number,
  lng: number,
  worldSizeM = WORLD_SIZE_M,
  originLat = ORIGIN_LAT,
  originLng = ORIGIN_LNG,
): Vec2 {
  const metersPerDegLng = METERS_PER_DEG_LAT * Math.cos((originLat * Math.PI) / 180);
  const dx = (lng - originLng) * metersPerDegLng;
  const dy = (lat - originLat) * METERS_PER_DEG_LAT;
  return {
    x: worldSizeM / 2 + dx,
    y: worldSizeM / 2 - dy,
  };
}

export function distanceMeters(ax: number, ay: number, bx: number, by: number): number {
  const dx = ax - bx;
  const dy = ay - by;
  return Math.hypot(dx, dy);
}

export interface SimNodeSpec {
  id: string;
  label: string;
  role: NodeRole;
  x: number;
  y: number;
  batteryPct?: number;
  bleRangeM?: number;
  wfdRangeM?: number;
  wfdEnabled?: boolean;
  waypoints?: Vec2[];
  speedMps?: number;
  loopWaypoints?: boolean;
  wanderRadiusM?: number;
  attackMode?: 'flood' | 'forged' | 'mixed';
}

export interface MapZone {
  id: string;
  label: string;
  kind: 'rubble' | 'dead-zone' | 'safe-zone' | 'water';
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface ScenarioDefinition {
  id: ScenarioId;
  name: string;
  shortName: string;
  regionLabel?: string;
  originLat?: number;
  originLng?: number;
  description: string;
  worldSizeM: number;
  defaultSeed: number;
  autoEmitSosAtMs: number;
  autoEmitNote: string;
  zones: MapZone[];
  buildNodes: (seed: number) => SimNodeSpec[];
}

export interface SimNode {
  id: string;
  shortId: string;
  label: string;
  role: NodeRole;
  x: number;
  y: number;
  homeX: number;
  homeY: number;
  vx: number;
  vy: number;
  waypoints?: Vec2[];
  waypointIndex: number;
  speedMps: number;
  loopWaypoints: boolean;
  wanderRadiusM: number;
  wanderTarget?: Vec2;
  attackMode: 'flood' | 'forged' | 'mixed';
  batteryPct: number;
  bleRangeM: number;
  wfdRangeM: number;
  wfdEnabled: boolean;
  wfdActiveUntilMs: number;
  survivalMode: boolean;
  keyPair: KeyPair;
  router: MeshRouter;
  packetsSent: number;
  packetsReceived: number;
  packetsForwarded: number;
  packetsDroppedDup: number;
  packetsDroppedDos: number;
  lastActivityMs: number;
  lastAttackMs: number;
  attackSeq: number;
  lastSyncByPeer: Map<string, number>;
  recentPacketIds: string[];
}

export interface RadioWave {
  id: number;
  fromNodeId: string;
  x: number;
  y: number;
  maxRadiusM: number;
  transport: RadioTransport;
  packetType: PacketType;
  isAttack: boolean;
  startedAtMs: number;
  durationMs: number;
}

export interface HopTrail {
  id: number;
  packetId: string;
  packetType: PacketType;
  fromNodeId: string;
  toNodeId: string;
  fromX: number;
  fromY: number;
  toX: number;
  toY: number;
  transport: RadioTransport;
  hopCount: number;
  createdAtMs: number;
  expiresAtMs: number;
  deliveredToGateway: boolean;
}

export interface GatewayDeliveryRecord {
  packetId: string;
  packetType: 'SOS' | 'SAFE';
  gatewayId: string;
  gatewayLabel: string;
  senderPubKey: string;
  originNodeId: string | null;
  hopCount: number;
  distanceM: number;
  latencyMs: number;
  wireBytes: number;
  trace: string[];
  deliveredAtMs: number;
  packet: MeshPacket;
  isAttacker: boolean;
}

export interface SimEventLog {
  id: number;
  simTimeMs: number;
  level: 'sos' | 'safe' | 'gateway' | 'dtn' | 'dos' | 'info';
  message: string;
}

export interface SimMetrics {
  simTimeMs: number;
  nodeCount: number;
  totalOriginatedLegit: number;
  totalDeliveredToGateway: number;
  deliveryRatePct: number;
  avgHopCount: number;
  maxDistanceM: number;
  totalTransmissions: number;
  blockedDuplicates: number;
  blockedDos: number;
  activeWfdLinks: number;
  survivalModeNodes: number;
  attackerPacketsSent: number;
  attackerPacketsDeliveredToGateway: number;
  dtnTransfers: number;
}

export interface SimulationOptions {
  seed?: number;
  startEpochMs?: number;
  autoEmit?: boolean;
  onGatewayDelivery?: (
    gatewayId: string,
    packet: MeshPacket,
    record: GatewayDeliveryRecord,
  ) => void;
}
