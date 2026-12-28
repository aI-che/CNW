import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import http from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { verifyPacketSignature, type MeshPacket } from '@cnw/protocol';
import { CSV_HEADERS, parseCsvRecords } from '../src/csv.js';
import { buildServer } from '../src/server.js';

const SAMPLE_CSV = [
  'id,tur,durum,konum,aciklama,mesafe,batarya_yuzde,hop_sayisi,sinyal_rssi,zaman_damgasi,oncelik',
  '#SOS-104,ENKAZ TESPİTİ,Kritik SOS,Cebrail Mah.,3 Kişi Ses Alındı,140m Batı,14,4,-94 dBm,18 dk önce,Acil',
  '#SAFE-312,TOPLANMA ALANI,Güvendeyim,Atatürk Parkı,120 Kişi Güvende,650m,88,1,-65 dBm,1 sa önce,Normal',
  'GW-01,GATEWAY,Aktif,Çetillik,Ana Uydu/4G Ağ Geçidi (LoRa 868MHz),0m,100,0,-48 dBm,Canlı,Sistem',
].join('\n');

describe('@cnw/backend Hatay CSV import/export & webhook', () => {
  // Build an isolated six-event fixture without relying on a local incident feed.
  const fixtures: string[] = [];
  const servers: FastifyInstance[] = [];
  const httpServers: http.Server[] = [];

  async function createTestServer(opts?: Parameters<typeof buildServer>[0]): Promise<FastifyInstance> {
    const dir = mkdtempSync(join(tmpdir(), 'cnw-csv-'));
    fixtures.push(dir);
    const hatayCsvPath = join(dir, 'demo.csv');
    const [header, sos, safe, gateway] = SAMPLE_CSV.split('\n') as [string, string, string, string];
    writeFileSync(hatayCsvPath, [
      header, sos, sos.replace('104', '089'), safe,
      sos.replace('104', '042'), safe.replace('312', '184'), gateway,
    ].join('\n'));
    const app = await buildServer({ hatayCsvPath, dbPath: ':memory:', logger: false, ...opts });
    servers.push(app);
    return app;
  }

  afterEach(async () => {
    for (const dir of fixtures.splice(0)) rmSync(dir, { recursive: true, force: true });
    while (servers.length > 0) {
      const srv = servers.pop();
      if (srv) await srv.close();
    }
    while (httpServers.length > 0) {
      const srv = httpServers.pop();
      if (srv) {
        await new Promise<void>((resolve) => srv.close(() => resolve()));
      }
    }
  });

  it('imports CSV via JSON { csv } and raw text/csv, preserving rich Hatay metadata & coords', async () => {
    const app = await createTestServer();

    // 1. JSON body `{ csv }`
    const jsonRes = await app.inject({
      method: 'POST',
      url: '/api/v1/import/csv',
      payload: { csv: SAMPLE_CSV },
    });

    expect(jsonRes.statusCode).toBe(201);
    const jsonBody = jsonRes.json();
    expect(jsonBody.imported).toBe(3);
    expect(jsonBody.events).toHaveLength(3);

    const sos = jsonBody.events.find((e: { displayId?: string }) => e.displayId === '#SOS-104');
    expect(sos).toBeDefined();
    expect(sos.type).toBe('SOS');
    expect(sos.nodeRole).toBe('SOS');
    expect(sos.category).toBe('ENKAZ TESPİTİ');
    expect(sos.statusLabel).toBe('Kritik SOS');
    expect(sos.locationName).toBe('Cebrail Mah.');
    expect(sos.distanceLabel).toBe('140m Batı');
    expect(sos.rssiDbm).toBe(-94);
    expect(sos.priorityLabel).toBe('Acil');
    expect(sos.batteryPct).toBe(14);
    expect(sos.hopCount).toBe(4);
    expect(sos.trace).toHaveLength(4);
    expect(sos.peopleCount).toBe(3);
    expect(sos.lat).toBeCloseTo(36.2048, 4);
    expect(sos.lng).toBeCloseTo(36.156, 4);
    expect(sos.gatewayId).toBe('GW-01');
    expect(verifyPacketSignature({ version: 1, ...sos } as MeshPacket)).toBe(true);

    const gw = jsonBody.events.find((e: { displayId?: string }) => e.displayId === 'GW-01');
    expect(gw).toBeDefined();
    expect(gw.nodeRole).toBe('GATEWAY');
    expect(gw.category).toBe('GATEWAY');
    expect(gw.statusLabel).toBe('Aktif');
    expect(gw.locationName).toBe('Çetillik');
    expect(gw.rssiDbm).toBe(-48);
    expect(gw.lat).toBeCloseTo(36.2065, 4);
    expect(gw.lng).toBeCloseTo(36.1645, 4);

    // 2. Raw text/csv body
    const rawRes = await app.inject({
      method: 'POST',
      url: '/api/v1/import/csv',
      headers: { 'content-type': 'text/csv; charset=utf-8' },
      payload: [
        CSV_HEADERS.join(','),
        '#SOS-200,TIBBİ & OKSİJEN,Tıbbi Acil,Bilinmeyen Mahalle,Oksijen Tüpü Lazım,900m,22,2,-89 dBm,5 dk önce,Yüksek',
      ].join('\n'),
    });

    expect(rawRes.statusCode).toBe(201);
    const rawBody = rawRes.json();
    expect(rawBody.imported).toBe(1);
    expect(rawBody.events[0].displayId).toBe('#SOS-200');
    // Fallback near Antakya (36.2021, 36.1604)
    expect(rawBody.events[0].lat).toBeGreaterThan(36.18);
    expect(rawBody.events[0].lat).toBeLessThan(36.23);
    expect(rawBody.events[0].lng).toBeGreaterThan(36.13);
    expect(rawBody.events[0].lng).toBeLessThan(36.19);
  });

  it('loads a synthetic six-event CSV via POST /api/v1/demo/load-hatay and broadcasts on /ws/events', async () => {
    const app = await createTestServer();
    const address = await app.listen({ port: 0, host: '127.0.0.1' });
    const wsUrl = address.replace(/^http/, 'ws') + '/ws/events';

    const wsReceived: Array<{ event: string; data: { displayId?: string } }> = [];
    const ws = new WebSocket(wsUrl);
    await new Promise<void>((resolve, reject) => {
      ws.addEventListener('open', () => resolve(), { once: true });
      ws.addEventListener('error', (err) => reject(err), { once: true });
    });
    ws.addEventListener('message', (ev) => {
      wsReceived.push(JSON.parse(String(ev.data)) as { event: string; data: { displayId?: string } });
    });

    const res = await fetch(`${address}/api/v1/demo/load-hatay`, { method: 'POST' });
    expect(res.status).toBe(201);
    const body = (await res.json()) as { imported: number; events: Array<{ displayId?: string; nodeRole?: string }> };
    expect(body.imported).toBe(6);

    const ids = body.events.map((e) => e.displayId);
    expect(ids).toEqual(['#SOS-104', '#SOS-089', '#SAFE-312', '#SOS-042', '#SAFE-184', 'GW-01']);

    // Wait for all 6 packet:new WS broadcasts
    const deadline = Date.now() + 3000;
    while (wsReceived.filter((m) => m.event === 'packet:new').length < 6 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 20));
    }
    ws.close();

    const newBroadcasts = wsReceived.filter((m) => m.event === 'packet:new');
    expect(newBroadcasts).toHaveLength(6);

    // Verify GET /api/v1/events?type=GATEWAY
    const gwEventsRes = await fetch(`${address}/api/v1/events?type=GATEWAY`);
    const gwEventsBody = (await gwEventsRes.json()) as { events: Array<{ displayId?: string }> };
    expect(gwEventsBody.events).toHaveLength(1);
    expect(gwEventsBody.events[0]!.displayId).toBe('GW-01');
  });

  it('exports stored events as 11-column Turkish CSV via GET /api/v1/export/csv', async () => {
    const app = await createTestServer();

    const loadRes = await app.inject({
      method: 'POST',
      url: '/api/v1/demo/load-hatay',
    });
    expect(loadRes.statusCode).toBe(201);

    const exportRes = await app.inject({
      method: 'GET',
      url: '/api/v1/export/csv',
    });

    expect(exportRes.statusCode).toBe(200);
    expect(exportRes.headers['content-type']).toContain('text/csv');
    expect(exportRes.headers['content-type']).toContain('charset=utf-8');

    const csvText = exportRes.body;
    const firstLine = csvText.split('\n')[0];
    expect(firstLine).toBe(CSV_HEADERS.join(','));

    const parsed = parseCsvRecords(csvText);
    expect(parsed).toHaveLength(6);

    const sosRow = parsed.find((r) => r.id === '#SOS-104');
    expect(sosRow).toBeDefined();
    expect(sosRow!.tur).toBe('ENKAZ TESPİTİ');
    expect(sosRow!.durum).toBe('Kritik SOS');
    expect(sosRow!.konum).toBe('Cebrail Mah.');
    expect(sosRow!.aciklama).toBe('3 Kişi Ses Alındı');
    expect(sosRow!.mesafe).toBe('140m Batı');
    expect(sosRow!.batarya_yuzde).toBe('14');
    expect(sosRow!.hop_sayisi).toBe('4');
    expect(sosRow!.sinyal_rssi).toBe('-94 dBm');
    expect(sosRow!.oncelik).toBe('Acil');
  });

  it('dispatches non-blocking webhook POST when CNW_WEBHOOK_URL is configured', async () => {
    const receivedWebhooks: Array<{ packetId: string; eventType: string; notifications: unknown[] }> = [];

    const webhookServer = http.createServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => {
        body += chunk;
      });
      req.on('end', () => {
        receivedWebhooks.push(JSON.parse(body));
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('{"ok":true}');
      });
    });
    httpServers.push(webhookServer);

    await new Promise<void>((resolve) => webhookServer.listen(0, '127.0.0.1', () => resolve()));
    const addr = webhookServer.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;

    const app = await createTestServer({
      webhookUrl: `http://127.0.0.1:${port}/hook`,
    });

    const emitRes = await app.inject({
      method: 'POST',
      url: '/api/v1/demo/emit',
      payload: { type: 'SOS', note: 'Webhook testi' },
    });
    expect(emitRes.statusCode).toBe(201);

    const deadline = Date.now() + 2000;
    while (receivedWebhooks.length === 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 20));
    }

    expect(receivedWebhooks).toHaveLength(1);
    expect(receivedWebhooks[0]!.eventType).toBe('SOS');
    expect(receivedWebhooks[0]!.notifications).toHaveLength(1);
  });
});
