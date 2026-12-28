import type { MeshPacket } from '@cnw/protocol';

export interface BridgeUploadResult {
  ok: boolean;
  accepted: number;
  duplicates: number;
  rejected: number;
  error?: string;
}

export function getApiBaseUrl(): string {
  const envUrl =
    typeof import.meta !== 'undefined' && import.meta.env?.VITE_API_URL
      ? String(import.meta.env.VITE_API_URL)
      : 'http://localhost:4000';
  return envUrl.replace(/\/+$/, '');
}

/**
 * Posts a verified MeshPacket received by a simulated GATEWAY node
 * to the live CNW Backend Gateway endpoint (`POST /api/v1/gateway/packets`).
 */
export async function postPacketToBackendGateway(
  gatewayId: string,
  packet: MeshPacket,
  baseUrl = getApiBaseUrl(),
): Promise<BridgeUploadResult> {
  const url = `${baseUrl}/api/v1/gateway/packets`;
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        gatewayId: `sim-${gatewayId}`,
        packets: [packet],
      }),
    });

    if (!res.ok) {
      const text = await res.text().catch(() => '');
      return {
        ok: false,
        accepted: 0,
        duplicates: 0,
        rejected: 0,
        error: `HTTP ${res.status}${text ? `: ${text.slice(0, 80)}` : ''}`,
      };
    }

    const data = (await res.json()) as {
      accepted?: number | unknown[];
      duplicates?: number | unknown[];
      rejected?: number | unknown[];
    };

    const countOf = (val: number | unknown[] | undefined): number =>
      Array.isArray(val) ? val.length : typeof val === 'number' ? val : 0;

    return {
      ok: true,
      accepted: countOf(data.accepted),
      duplicates: countOf(data.duplicates),
      rejected: countOf(data.rejected),
    };
  } catch (err) {
    return {
      ok: false,
      accepted: 0,
      duplicates: 0,
      rejected: 0,
      error: err instanceof Error ? err.message : 'Bağlantı hatası',
    };
  }
}
