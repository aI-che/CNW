import type {
  AckPayload,
  MeshPacket,
  PacketPayload,
  PacketType,
  Priority,
  Urgency,
} from '@cnw/protocol';

export type NotificationChannel = 'SMS' | 'PUSH' | 'WEBHOOK';
export type NotificationDeliveryStatus = 'sent' | 'failed';
export type EventNotificationStatus = 'sent' | 'pending' | 'none';
export type NodeRole = 'SOS' | 'SAFE' | 'GATEWAY';

export interface EventMeta {
  displayId?: string;
  category?: string;
  statusLabel?: string;
  locationName?: string;
  distanceLabel?: string;
  rssiDbm?: number;
  priorityLabel?: string;
  nodeRole?: NodeRole;
  noteOverride?: string;
}

export interface StoredEvent {
  packetId: string;
  type: PacketType;
  priority: Priority;
  ttl: number;
  hopCount: number;
  createdAt: number;
  receivedAt: number;
  senderPubKey: string;
  signature: string;
  gatewayId: string;
  lat: number | null;
  lng: number | null;
  accuracyM: number | null;
  batteryPct: number | null;
  urgency?: Urgency;
  peopleCount?: number;
  note?: string;
  contactHashes: string[];
  trace: string[];
  payload: PacketPayload;
  altGateways: string[];
  duplicateCount: number;
  ackReceived: boolean;
  ackAt?: number;
  notificationsSent: number;
  notificationStatus: EventNotificationStatus;
  displayId?: string;
  category?: string;
  statusLabel?: string;
  locationName?: string;
  distanceLabel?: string;
  rssiDbm?: number;
  priorityLabel?: string;
  nodeRole?: NodeRole;
}

export interface SightingRecord {
  id: number;
  packetId: string;
  gatewayId: string;
  hopCount: number;
  ttl: number;
  trace: string[];
  isDuplicate: boolean;
  receivedAt: number;
}

export interface NotificationRecord {
  id: number;
  packetId: string;
  eventType: 'SOS' | 'SAFE';
  contactHash: string;
  channel: NotificationChannel;
  status: NotificationDeliveryStatus;
  message: string;
  createdAt: number;
}

export interface EventStats {
  totalEvents: number;
  activeSos: number;
  safeCount: number;
  avgHop: number;
  activeGateways: number;
  totalSightings: number;
  duplicateSightings: number;
  totalNotifications: number;
}

export interface GatewayUploadBody {
  gatewayId: string;
  packets: Array<MeshPacket | string>;
}

export interface RejectedPacket {
  index: number;
  packetId?: string;
  reason: string;
  detail?: string;
}

export interface GatewayUploadResponse {
  gatewayId: string;
  accepted: string[];
  duplicates: string[];
  rejected: RejectedPacket[];
  acks: Array<MeshPacket<AckPayload>>;
}

export interface DemoEmitBody {
  type?: 'SOS' | 'SAFE';
  lat?: number;
  lng?: number;
  accuracyM?: number;
  urgency?: Urgency;
  batteryPct?: number;
  peopleCount?: number;
  note?: string;
  hopCount?: number;
  gatewayId?: string;
  contactHashes?: string[];
  trace?: string[];
}

export type WsEventName = 'packet:new' | 'packet:duplicate' | 'ack:new';

export interface WsBroadcastEnvelope<T = unknown> {
  event: WsEventName;
  data: T;
  timestamp: number;
}
