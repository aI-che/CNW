import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { createSignedPacket, generateKeyPair, hashContact } from '@cnw/protocol';
import { afterEach, describe, expect, it } from 'vitest';
import { buildServer } from '../src/server.js';

interface CapturedTelegramCall {
  path: string;
  body: {
    chat_id: string;
    text: string;
    parse_mode: string;
    disable_web_page_preview: boolean;
  };
}

async function startMockTelegramServer(): Promise<{
  baseUrl: string;
  calls: CapturedTelegramCall[];
  close: () => Promise<void>;
}> {
  const calls: CapturedTelegramCall[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      calls.push({
        path: req.url ?? '',
        body: JSON.parse(raw),
      });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, result: { message_id: calls.length } }));
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;

  return {
    baseUrl: `http://127.0.0.1:${port}`,
    calls,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

describe('@cnw/backend Telegram Bot & Notification Test integration', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!;
      await fn();
    }
  });

  it('dispatches formatted Turkish SOS alert with Google Maps link to Telegram on first arrival and never duplicates', async () => {
    const mockTg = await startMockTelegramServer();
    cleanups.push(mockTg.close);

    const app = await buildServer({
      dbPath: ':memory:',
      telegramBotToken: 'TEST_TOKEN_123',
      telegramChatId: '-100999888777',
      telegramApiBaseUrl: mockTg.baseUrl,
    });
    cleanups.push(() => app.close());

    const sender = generateKeyPair();
    const sos = createSignedPacket(
      {
        type: 'SOS',
        hopCount: 4,
        payload: {
          lat: 36.2048,
          lng: 36.156,
          accuracyM: 8,
          batteryPct: 14,
          urgency: 1,
          peopleCount: 3,
          note: 'Cebrail Mah. 3 kisi ses alindi',
          contactHashes: [hashContact('+905321112233')],
        },
      },
      sender,
    );

    // First arrival -> triggers Telegram alert
    const res1 = await app.inject({
      method: 'POST',
      url: '/api/v1/gateway/packets',
      payload: { gatewayId: 'GW-01', packets: [sos] },
    });
    expect(res1.statusCode).toBe(200);

    // Duplicate arrival from second gateway -> MUST NOT re-send Telegram alert
    const res2 = await app.inject({
      method: 'POST',
      url: '/api/v1/gateway/packets',
      payload: { gatewayId: 'GW-02', packets: [sos] },
    });
    expect(res2.statusCode).toBe(200);

    await new Promise((r) => setTimeout(r, 80));

    expect(mockTg.calls).toHaveLength(1);
    const call = mockTg.calls[0]!;
    expect(call.path).toBe('/botTEST_TOKEN_123/sendMessage');
    expect(call.body.chat_id).toBe('-100999888777');
    expect(call.body.parse_mode).toBe('HTML');
    expect(call.body.text).toContain('CNW ACİL YARDIM (SOS');
    expect(call.body.text).toContain('https://maps.google.com/?q=36.20480,36.15600');
    expect(call.body.text).toContain('%14');
    expect(call.body.text).toContain('Cebrail Mah. 3 kisi ses alindi');
  });

  it('POST /api/v1/notifications/test verifies live Telegram delivery status', async () => {
    const mockTg = await startMockTelegramServer();
    cleanups.push(mockTg.close);

    const app = await buildServer({
      dbPath: ':memory:',
      telegramBotToken: 'TEST_TOKEN_456',
      telegramChatId: '424242',
      telegramApiBaseUrl: mockTg.baseUrl,
    });
    cleanups.push(() => app.close());

    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/notifications/test',
      payload: { message: 'CNW Telegram canlı hat testi' },
    });

    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.ok).toBe(true);
    expect(body.result.telegram.configured).toBe(true);
    expect(body.result.telegram.sent).toBe(true);
    expect(body.result.telegram.status).toBe(200);
    expect(body.result.webhook.configured).toBe(false);
    expect(mockTg.calls).toHaveLength(1);
    expect(mockTg.calls[0]!.body.text).toBe('CNW Telegram canlı hat testi');
  });
});
