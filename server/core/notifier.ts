import {
  WEBHOOK_HISTORY_SETTING_KEY,
  type FlashDatabase,
  type WebhookSettings,
} from '../db/sqlite.js';
import { DEFAULT_UPSTREAM_USER_AGENT } from './upstream.js';
import { readResponseTextLimited, upstreamRequest } from './upstream-fetch.js';

export type AlertEventType =
  | 'all_unavailable'
  | 'fallback_tier'
  | 'channel_cooldown'
  | 'quota_guard'
  | 'budget_alert'
  | 'channel_error_rate'
  | 'channel_quarantined'
  | 'channel_risk_warning'
  | 'upstream_outage'
  | 'daily_report'
  | 'test';

export interface AlertPayload {
  event: AlertEventType;
  title: string;
  message: string;
  dedupeKey?: string;
  details?: Record<string, unknown>;
}

export interface WebhookDeliveryRecord {
  at: number;
  event: AlertEventType;
  title: string;
  ok: boolean;
  statusCode: number;
  latencyMs: number;
  error: string;
}

const ALERT_TIMEOUT_MS = 6_000;
const MAX_DELIVERY_HISTORY = 10;
const MAX_DEDUPE_KEYS = 500;

export function buildWebhookRequestBody(
  webhook: Pick<WebhookSettings, 'provider' | 'telegramChatId'>,
  alert: AlertPayload,
  timestampIso: string,
): Record<string, unknown> {
  const fullText = `[Flash Studio] ${alert.title}\n${alert.message}\n时间: ${timestampIso}`;

  switch (webhook.provider) {
    case 'feishu':
      return {
        msg_type: 'text',
        content: { text: fullText },
      };
    case 'dingtalk':
      return {
        msgtype: 'text',
        text: { content: fullText },
      };
    case 'telegram':
      return {
        chat_id: webhook.telegramChatId.trim(),
        text: fullText,
        disable_web_page_preview: true,
      };
    case 'discord':
      return {
        content: fullText,
      };
    default:
      return {
        service: 'flash-studio',
        event: alert.event,
        title: alert.title,
        message: alert.message,
        timestamp: timestampIso,
        details: alert.details ?? {},
      };
  }
}

export class AlertNotifier {
  private readonly lastSentByKey = new Map<string, number>();
  private deliveryHistory: WebhookDeliveryRecord[] = [];

  constructor(private readonly db: FlashDatabase) {
    this.deliveryHistory = this.loadPersistedHistory();
  }

  private loadPersistedHistory(): WebhookDeliveryRecord[] {
    try {
      const raw = this.db.getSettingRaw<unknown>(WEBHOOK_HISTORY_SETTING_KEY);
      if (!Array.isArray(raw)) return [];
      const cleaned: WebhookDeliveryRecord[] = [];
      for (const item of raw) {
        if (!item || typeof item !== 'object') continue;
        const r = item as Record<string, unknown>;
        if (typeof r.at !== 'number' || typeof r.event !== 'string') continue;
        cleaned.push({
          at: r.at,
          event: r.event as AlertEventType,
          title: typeof r.title === 'string' ? r.title : '',
          ok: Boolean(r.ok),
          statusCode: typeof r.statusCode === 'number' ? r.statusCode : 0,
          latencyMs: typeof r.latencyMs === 'number' ? r.latencyMs : 0,
          error: typeof r.error === 'string' ? r.error : '',
        });
        if (cleaned.length >= MAX_DELIVERY_HISTORY) break;
      }
      return cleaned;
    } catch {
      return [];
    }
  }

  public getLastDelivery(): WebhookDeliveryRecord | null {
    const latest = this.deliveryHistory[0];
    return latest ? { ...latest } : null;
  }

  public getDeliveryHistory(): WebhookDeliveryRecord[] {
    return this.deliveryHistory.map((item) => ({ ...item }));
  }

  private recordDelivery(
    alert: AlertPayload,
    result: { ok: boolean; statusCode: number; latencyMs: number; error: string },
  ): void {
    const entry: WebhookDeliveryRecord = {
      at: Date.now(),
      event: alert.event,
      title: alert.title,
      ok: result.ok,
      statusCode: result.statusCode,
      latencyMs: result.latencyMs,
      error: result.error,
    };
    this.deliveryHistory = [entry, ...this.deliveryHistory].slice(
      0,
      MAX_DELIVERY_HISTORY,
    );
    try {
      this.db.setSettingRaw(WEBHOOK_HISTORY_SETTING_KEY, this.deliveryHistory);
    } catch {
      // Non-fatal persistence error; keep in-memory history intact
    }
  }

  private isEventEnabled(
    webhook: WebhookSettings,
    event: AlertEventType,
  ): boolean {
    if (event === 'test' || event === 'daily_report') return true;
    switch (event) {
      case 'all_unavailable':
        return webhook.events.allUnavailable;
      case 'fallback_tier':
        return webhook.events.fallbackTier;
      case 'channel_cooldown':
        return webhook.events.channelCooldown;
      case 'quota_guard':
        return webhook.events.quotaGuard;
      case 'budget_alert':
        return webhook.events.budgetAlert;
      case 'channel_error_rate':
        return webhook.events.channelErrorRate;
      case 'channel_quarantined':
      case 'channel_risk_warning':
        return webhook.events.channelQuarantined !== false;
      case 'upstream_outage':
        return (
          webhook.events.allUnavailable ||
          webhook.events.channelQuarantined !== false
        );
    }
  }

  private async postWebhook(
    webhook: WebhookSettings,
    alert: AlertPayload,
  ): Promise<{ ok: boolean; statusCode: number; latencyMs: number; error: string }> {
    const url = webhook.url.trim();
    if (!url || !/^https?:\/\//i.test(url)) {
      const res = {
        ok: false,
        statusCode: 0,
        latencyMs: 0,
        error: 'Webhook URL 无效（需以 http:// 或 https:// 开头）',
      };
      this.recordDelivery(alert, res);
      return res;
    }
    if (webhook.provider === 'telegram' && !webhook.telegramChatId.trim()) {
      const res = {
        ok: false,
        statusCode: 0,
        latencyMs: 0,
        error: 'Telegram 模式需填写 Chat ID',
      };
      this.recordDelivery(alert, res);
      return res;
    }

    const start = Date.now();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), ALERT_TIMEOUT_MS);

    try {
      const body = buildWebhookRequestBody(
        webhook,
        alert,
        new Date().toISOString(),
      );
      const resp = await upstreamRequest(url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json; charset=utf-8',
          'user-agent': DEFAULT_UPSTREAM_USER_AGENT,
        },
        body: JSON.stringify(body),
        signal: controller.signal,
        allowPrivateNetwork: false,
        redirectMode: 'manual',
      });
      const latencyMs = Date.now() - start;
      const text = await readResponseTextLimited(resp, 16_384).catch(() => '');
      if (!resp.ok) {
        const res = {
          ok: false,
          statusCode: resp.status,
          latencyMs,
          error: `HTTP ${resp.status}${text ? `: ${text.slice(0, 160)}` : ''}`,
        };
        this.recordDelivery(alert, res);
        return res;
      }
      const res = { ok: true, statusCode: resp.status, latencyMs, error: '' };
      this.recordDelivery(alert, res);
      return res;
    } catch (err) {
      const res = {
        ok: false,
        statusCode: 0,
        latencyMs: Date.now() - start,
        error: err instanceof Error ? err.message : '发送 Webhook 失败',
      };
      this.recordDelivery(alert, res);
      return res;
    } finally {
      clearTimeout(timer);
    }
  }

  public notify(alert: AlertPayload, now = Date.now()): boolean {
    const settings = this.db.getSystemSettings();
    const webhook = settings.webhook;
    if (!webhook.enabled || !webhook.url.trim()) {
      return false;
    }
    if (!this.isEventEnabled(webhook, alert.event)) {
      return false;
    }

    const key = alert.dedupeKey || alert.event;
    const minIntervalMs = Math.max(10, webhook.minIntervalSec || 600) * 1000;
    const prev = this.lastSentByKey.get(key) ?? 0;
    if (now - prev < minIntervalMs) {
      return false;
    }
    this.lastSentByKey.delete(key);
    this.lastSentByKey.set(key, now);

    // Trim stale keys occasionally and enforce strict FIFO hard cap to prevent unbounded growth
    if (this.lastSentByKey.size > 200) {
      for (const [k, ts] of this.lastSentByKey.entries()) {
        if (now - ts > minIntervalMs * 2) {
          this.lastSentByKey.delete(k);
        }
      }
    }
    while (this.lastSentByKey.size > MAX_DEDUPE_KEYS) {
      const oldestKey = this.lastSentByKey.keys().next().value;
      if (oldestKey === undefined) break;
      this.lastSentByKey.delete(oldestKey);
    }

    // Best-effort fire-and-forget dispatch so proxy latency is never impacted
    void this.postWebhook(webhook, alert).catch(() => {});
    return true;
  }

  public async sendDailyReport(
    title: string,
    message: string,
    details?: Record<string, unknown>,
  ): Promise<{ ok: boolean; statusCode: number; latencyMs: number; error: string }> {
    const webhook = this.db.getSystemSettings().webhook;
    if (!webhook.url.trim()) {
      const res = {
        ok: false,
        statusCode: 0,
        latencyMs: 0,
        error: '请先在 Webhook 告警中配置有效的 Webhook URL',
      };
      this.recordDelivery({ event: 'daily_report', title, message, details }, res);
      return res;
    }
    return this.postWebhook(webhook, {
      event: 'daily_report',
      title,
      message,
      details,
    });
  }

  public async sendTest(
    override?: Partial<WebhookSettings>,
  ): Promise<{ ok: boolean; statusCode: number; latencyMs: number; error: string }> {
    const current = this.db.getSystemSettings().webhook;
    const merged: WebhookSettings = {
      ...current,
      ...override,
      url:
        override?.url && override.url.trim() ? override.url.trim() : current.url,
      events: {
        ...current.events,
        ...(override?.events ?? {}),
      },
    };
    return this.postWebhook(merged, {
      event: 'test',
      title: '测试告警通知',
      message: '这是一条来自 Flash Studio 网关的 Webhook 连通性测试消息。',
      details: { test: true },
    });
  }
}
