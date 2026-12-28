import type { WsBroadcastEnvelope, WsEventName } from './types.js';

export interface WsClientLike {
  readyState: number;
  send(data: string): void;
  close?(code?: number, reason?: string): void;
}

const WS_OPEN_STATE = 1;

export class WsBroadcastHub {
  private readonly clients = new Set<WsClientLike>();

  public addClient(client: WsClientLike): void {
    this.clients.add(client);
  }

  public removeClient(client: WsClientLike): void {
    this.clients.delete(client);
  }

  public get clientCount(): number {
    return this.clients.size;
  }

  public broadcast<T>(event: WsEventName, data: T): number {
    const envelope: WsBroadcastEnvelope<T> = {
      event,
      data,
      timestamp: Date.now(),
    };
    const serialized = JSON.stringify(envelope);
    let delivered = 0;

    for (const client of this.clients) {
      if (client.readyState !== WS_OPEN_STATE) {
        this.clients.delete(client);
        continue;
      }
      try {
        client.send(serialized);
        delivered += 1;
      } catch {
        this.clients.delete(client);
      }
    }

    return delivered;
  }

  public closeAll(): void {
    for (const client of this.clients) {
      try {
        client.close?.(1001, 'Server shutting down');
      } catch {
        // ignore close errors during shutdown
      }
    }
    this.clients.clear();
  }
}
