import type { MeshPacket, SafePayload, SosPayload } from '@cnw/protocol';
import type { BackendDatabase } from './db.js';
import type { NotificationChannel, NotificationRecord } from './types.js';

export interface NotificationLogger {
  info(obj: Record<string, unknown>, msg?: string): void;
  warn?(obj: Record<string, unknown>, msg?: string): void;
}

export interface NotificationServiceOptions {
  webhookUrl?: string;
  telegramBotToken?: string;
  telegramChatId?: string;
  telegramApiBaseUrl?: string;
}

export interface TestNotificationResult {
  telegram: { configured: boolean; sent: boolean; status?: number; error?: string };
  webhook: { configured: boolean; sent: boolean; status?: number; error?: string };
}

const CHANNELS: readonly NotificationChannel[] = ['SMS', 'PUSH', 'WEBHOOK'];
const WEBHOOK_TIMEOUT_MS = 3000;
const DEFAULT_TELEGRAM_API_BASE = 'https://api.telegram.org';

function pickChannel(contactHash: string, index: number): NotificationChannel {
  const firstByte = Number.parseInt(contactHash.slice(0, 2), 16);
  const seed = Number.isFinite(firstByte) ? firstByte + index : index;
  return CHANNELS[seed % CHANNELS.length]!;
}

function escapeHtml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
}

function formatSimulatedMessage(packet: MeshPacket): string {
  const shortSender = packet.senderPubKey.slice(0, 8);
  if (packet.type === 'SOS') {
    const p = packet.payload as SosPayload;
    const coords = `${p.lat.toFixed(4)}, ${p.lng.toFixed(4)}`;
    const urgencyLabel =
      p.urgency === 1 ? 'KRITIK' : p.urgency === 2 ? 'YARALI' : 'MAHSUR';
    const notePart = p.note ? ` | Not: ${p.note}` : '';
    return `[CNW SOS - ${urgencyLabel}] Cihaz ${shortSender} acil yardim cagrisi gonderdi (${coords}, Pil %${p.batteryPct})${notePart}`;
  }

  const p = packet.payload as SafePayload;
  const coords =
    p.lat !== undefined && p.lng !== undefined
      ? ` (${p.lat.toFixed(4)}, ${p.lng.toFixed(4)})`
      : '';
  const notePart = p.note ? ` | Not: ${p.note}` : '';
  return `[CNW GUVENDEYIM] Cihaz ${shortSender} guvende oldugunu bildirdi${coords}, Pil %${p.batteryPct}${notePart}`;
}

export function formatTelegramMessage(packet: MeshPacket): string {
  const shortSender = escapeHtml(packet.senderPubKey.slice(0, 8));
  if (packet.type === 'SOS') {
    const p = packet.payload as SosPayload;
    const urgencyLabel =
      p.urgency === 1 ? 'KRİTİK (ENKAZ)' : p.urgency === 2 ? 'YARALI' : 'MAHSUR';
    const mapsUrl = `https://maps.google.com/?q=${p.lat.toFixed(5)},${p.lng.toFixed(5)}`;
    const lines = [
      `🚨 <b>CNW ACİL YARDIM (SOS — ${urgencyLabel})</b>`,
      `• <b>Cihaz:</b> <code>${shortSender}</code>`,
      `• <b>Konum:</b> <a href="${mapsUrl}">${p.lat.toFixed(5)}, ${p.lng.toFixed(5)}</a> (±${p.accuracyM}m)`,
      `• <b>Batarya:</b> %${p.batteryPct} | <b>Hop:</b> ${packet.hopCount}`,
    ];
    if (p.peopleCount !== undefined) {
      lines.push(`• <b>Kişi Sayısı:</b> ${p.peopleCount}`);
    }
    if (p.note) {
      lines.push(`• <b>Not:</b> ${escapeHtml(p.note)}`);
    }
    return lines.join('\n');
  }

  const p = packet.payload as SafePayload;
  const lines = [
    `✅ <b>CNW GÜVENDEYİM BİLDİRİMİ</b>`,
    `• <b>Cihaz:</b> <code>${shortSender}</code>`,
    `• <b>Batarya:</b> %${p.batteryPct} | <b>Hop:</b> ${packet.hopCount}`,
  ];
  if (p.lat !== undefined && p.lng !== undefined) {
    const mapsUrl = `https://maps.google.com/?q=${p.lat.toFixed(5)},${p.lng.toFixed(5)}`;
    lines.push(`• <b>Konum:</b> <a href="${mapsUrl}">${p.lat.toFixed(5)}, ${p.lng.toFixed(5)}</a>`);
  }
  if (p.note) {
    lines.push(`• <b>Not:</b> ${escapeHtml(p.note)}`);
  }
  return lines.join('\n');
}

export class RelativeNotificationService {
  private readonly options: NotificationServiceOptions;

  constructor(
    private readonly db: BackendDatabase,
    private readonly logger?: NotificationLogger,
    webhookUrlOrOpts?: string | NotificationServiceOptions,
  ) {
    if (typeof webhookUrlOrOpts === 'string') {
      this.options = { webhookUrl: webhookUrlOrOpts };
    } else {
      this.options = webhookUrlOrOpts ?? {};
    }
  }

  private resolveWebhookUrl(): string | undefined {
    const candidate = this.options.webhookUrl ?? process.env.CNW_WEBHOOK_URL;
    if (typeof candidate === 'string' && candidate.trim().length > 0) {
      return candidate.trim();
    }
    return undefined;
  }

  private resolveTelegramConfig(): { botToken: string; chatId: string; baseUrl: string } | undefined {
    const botToken = (this.options.telegramBotToken ?? process.env.CNW_TELEGRAM_BOT_TOKEN ?? '').trim();
    const chatId = (this.options.telegramChatId ?? process.env.CNW_TELEGRAM_CHAT_ID ?? '').trim();
    if (!botToken || !chatId) {
      return undefined;
    }
    const baseUrl = (
      this.options.telegramApiBaseUrl ??
      process.env.CNW_TELEGRAM_API_BASE_URL ??
      DEFAULT_TELEGRAM_API_BASE
    )
      .trim()
      .replace(/\/+$/, '');
    return { botToken, chatId, baseUrl };
  }

  private async postJson(
    url: string,
    payload: unknown,
  ): Promise<{ ok: boolean; status?: number; error?: string }> {
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(WEBHOOK_TIMEOUT_MS),
      });
      return { ok: res.ok, status: res.status };
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  private dispatchWebhookAsync(
    url: string,
    packet: MeshPacket,
    records: NotificationRecord[],
  ): void {
    const payload = {
      source: 'cnw-backend',
      packetId: packet.packetId,
      eventType: packet.type,
      senderPubKey: packet.senderPubKey,
      createdAt: packet.createdAt,
      notifications: records.map((r) => ({
        id: r.id,
        contactHash: r.contactHash,
        channel: r.channel,
        message: r.message,
        createdAt: r.createdAt,
      })),
    };

    void this.postJson(url, payload).then((result) => {
      if (!result.ok) {
        this.logger?.warn?.(
          { webhookUrl: url, status: result.status, error: result.error, packetId: packet.packetId },
          'Relative notification webhook dispatch failed (non-blocking)',
        );
      }
    });
  }

  private dispatchTelegramAsync(
    tg: { botToken: string; chatId: string; baseUrl: string },
    packet: MeshPacket,
  ): void {
    const url = `${tg.baseUrl}/bot${tg.botToken}/sendMessage`;
    const payload = {
      chat_id: tg.chatId,
      text: formatTelegramMessage(packet),
      parse_mode: 'HTML',
      disable_web_page_preview: true,
    };

    void this.postJson(url, payload).then((result) => {
      if (!result.ok) {
        this.logger?.warn?.(
          { status: result.status, error: result.error, packetId: packet.packetId },
          'Telegram notification dispatch failed (non-blocking)',
        );
      }
    });
  }

  /**
   * Sends a synchronous connectivity test to configured Telegram Bot and/or Webhook targets.
   */
  public async sendTestNotification(customMessage?: string): Promise<TestNotificationResult> {
    const text =
      customMessage?.trim() ||
      '✅ <b>CNW Afet Mesh</b> — Canlı bildirim hattı testi başarılı.';
    const tg = this.resolveTelegramConfig();
    const webhookUrl = this.resolveWebhookUrl();

    const telegramResult: TestNotificationResult['telegram'] = {
      configured: Boolean(tg),
      sent: false,
    };
    const webhookResult: TestNotificationResult['webhook'] = {
      configured: Boolean(webhookUrl),
      sent: false,
    };

    if (tg) {
      const res = await this.postJson(`${tg.baseUrl}/bot${tg.botToken}/sendMessage`, {
        chat_id: tg.chatId,
        text,
        parse_mode: 'HTML',
        disable_web_page_preview: true,
      });
      telegramResult.sent = res.ok;
      telegramResult.status = res.status;
      telegramResult.error = res.error;
    }

    if (webhookUrl) {
      const res = await this.postJson(webhookUrl, {
        source: 'cnw-backend',
        eventType: 'TEST',
        message: text,
        timestamp: Date.now(),
      });
      webhookResult.sent = res.ok;
      webhookResult.status = res.status;
      webhookResult.error = res.error;
    }

    return { telegram: telegramResult, webhook: webhookResult };
  }

  /**
   * Triggers simulated SMS/Push/Webhook notifications (plus optional live Telegram Bot
   * and/or JSON Webhook POST) for each unique contactHash on first-arrival SOS/SAFE packets.
   * Never called on duplicates.
   */
  public notifyForFirstArrival(
    packet: MeshPacket,
    nowMs = Date.now(),
  ): NotificationRecord[] {
    if (packet.type !== 'SOS' && packet.type !== 'SAFE') {
      return [];
    }

    const rawHashes =
      packet.type === 'SOS'
        ? (packet.payload as SosPayload).contactHashes ?? []
        : (packet.payload as SafePayload).contactHashes ?? [];

    const uniqueHashes = Array.from(
      new Set(rawHashes.map((h) => h.trim().toLowerCase()).filter((h) => h.length > 0)),
    );

    const tg = this.resolveTelegramConfig();
    const webhookUrl = this.resolveWebhookUrl();

    // Even if contactHashes is empty, still alert Telegram ops group for SOS/SAFE if configured.
    if (tg) {
      this.dispatchTelegramAsync(tg, packet);
    }

    if (uniqueHashes.length === 0) {
      this.db.updateNotificationSummary(packet.packetId, tg ? 1 : 0, tg ? 'sent' : 'none');
      return [];
    }

    const message = formatSimulatedMessage(packet);
    const records: NotificationRecord[] = [];

    for (let i = 0; i < uniqueHashes.length; i++) {
      const contactHash = uniqueHashes[i]!;
      const channel: NotificationChannel =
        webhookUrl || tg ? 'WEBHOOK' : pickChannel(contactHash, i);
      const record = this.db.insertNotification({
        packetId: packet.packetId,
        eventType: packet.type,
        contactHash,
        channel,
        status: 'sent',
        message,
        createdAt: nowMs,
      });
      records.push(record);
      this.logger?.info(
        {
          notificationId: record.id,
          packetId: packet.packetId,
          eventType: packet.type,
          contactHash,
          channel,
          webhookConfigured: Boolean(webhookUrl),
          telegramConfigured: Boolean(tg),
        },
        webhookUrl || tg
          ? 'Relative notification queued for live webhook/telegram'
          : 'Simulated relative notification dispatched',
      );
    }

    if (webhookUrl && records.length > 0) {
      this.dispatchWebhookAsync(webhookUrl, packet, records);
    }

    this.db.updateNotificationSummary(packet.packetId, records.length, 'sent');
    return records;
  }
}
