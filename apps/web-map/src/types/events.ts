export type PacketType = 'SOS' | 'SAFE' | 'ACK' | 'BEACON' | 'GATEWAY';

export type MapEventType = 'SOS' | 'SAFE' | 'GATEWAY';

export type NodeRole = 'SOS' | 'SAFE' | 'GATEWAY';

export type UrgencyLevel = 1 | 2 | 3;

export type EventFilter = 'ALL' | 'SOS' | 'SAFE' | 'GATEWAY';

export type ConnectionStatus = 'connected' | 'reconnecting' | 'disconnected';

export type NotificationStatus = 'sent' | 'pending' | 'none';

export interface DisasterEvent {
  packetId: string;
  type: MapEventType;
  nodeRole: NodeRole;
  priority: number;
  ttl: number;
  hopCount: number;
  createdAt: number;
  receivedAt: number;
  senderPubKey: string;
  lat: number | null;
  lng: number | null;
  accuracyM: number | null;
  batteryPct: number | null;
  urgency?: UrgencyLevel;
  peopleCount?: number;
  note?: string;
  contactHashes: string[];
  trace: string[];
  gatewayId: string;
  altGateways: string[];
  duplicateCount: number;
  ackReceived: boolean;
  ackAt?: number;
  notificationsSent: number;
  notificationStatus: NotificationStatus;
  // Optional rich tactical / Hatay CSV metadata
  displayId?: string;
  category?: string;
  statusLabel?: string;
  locationName?: string;
  distanceLabel?: string;
  rssiDbm?: number | null;
  priorityLabel?: string;
}

export interface AckEventData {
  ackPacketId: string;
  gatewayId?: string;
  receivedAt?: number;
}

export interface WsMessage {
  event: 'packet:new' | 'packet:duplicate' | 'ack:new' | string;
  data: unknown;
}

export interface KpiStats {
  activeSos: number;
  safeCount: number;
  gatewayCount: number;
  avgHop: number;
  activeGateways: number;
  totalEvents: number;
}

export interface DemoEmitInput {
  type: 'SOS' | 'SAFE';
  lat: number;
  lng: number;
  accuracyM: number;
  batteryPct: number;
  urgency: UrgencyLevel;
  peopleCount?: number;
  note: string;
  hopCount: number;
  gatewayId: string;
  contactCount: number;
}
