import type { Hono } from 'hono';
import { z } from 'zod';
import type { IdentityRepository } from '../db/identity-repo.js';
import { getWalletSpendable, type FlashRepository } from '../db/repositories.js';
import {
  toPlainArray,
  type FlashDatabase,
  type WebhookProvider,
} from '../db/sqlite.js';
import { roundMicroCny } from './billing-chain.js';
import { buildWebhookRequestBody } from './notifier.js';
import { validateUpstreamBaseUrlWithDns } from './ssrf.js';
import { DEFAULT_UPSTREAM_USER_AGENT } from './upstream.js';
import { readResponseTextLimited, upstreamRequest } from './upstream-fetch.js';

export const LOW_BALANCE_COOLDOWN_MS = 24 * 60 * 60 * 1000;
const USER_WEBHOOK_TIMEOUT_MS = 5_000;
const TEST_RATE_WINDOW_MS = 60_000;
const TEST_RATE_MAX_CALLS = 3;

export interface UserAlertSettings {
  lowBalanceEnabled: boolean;
  lowBalanceThresholdCredits: number;
  webhookEnabled: boolean;
  webhookProvider: WebhookProvider;
  webhookUrl: string;
  telegramChatId: string;
  lastLowBalanceNotifiedAt: number | null;
}

export interface PublicUserAlertSettingsView {
  lowBalanceEnabled: boolean;
  lowBalanceThresholdCredits: number;
  isCurrentlyLowBalance: boolean;
  currentSpendableCredits: number | null;
  webhookEnabled: boolean;
  webhookProvider: WebhookProvider;
  hasWebhookUrl: boolean;
  maskedWebhookUrl: string;
  telegramChatId: string;
  lastLowBalanceNotifiedAt: number | null;
}

export const DEFAULT_USER_ALERT_SETTINGS: UserAlertSettings = {
  lowBalanceEnabled: false,
  lowBalanceThresholdCredits: 100,
  webhookEnabled: false,
  webhookProvider: 'generic',
  webhookUrl: '',
  telegramChatId: '',
  lastLowBalanceNotifiedAt: null,
};

export function maskWebhookUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed);
    const pathClean = parsed.pathname.replace(/\/+$/, '');
    if (!pathClean || pathClean === '/') {
      return parsed.origin;
    }
    const tail = pathClean.slice(-4);
    return `${parsed.origin}/...${tail}`;
  } catch {
    return '********';
  }
}

export function sanitizeStoredUserAlertSettings(
  rawJson: unknown,
): UserAlertSettings {
  if (typeof rawJson !== 'string' || !rawJson.trim()) {
    return { ...DEFAULT_USER_ALERT_SETTINGS };
  }
  try {
    const parsed = JSON.parse(rawJson) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ...DEFAULT_USER_ALERT_SETTINGS };
    }
    const provider: WebhookProvider =
      parsed.webhookProvider === 'feishu' ||
      parsed.webhookProvider === 'dingtalk' ||
      parsed.webhookProvider === 'telegram' ||
      parsed.webhookProvider === 'discord' ||
      parsed.webhookProvider === 'generic'
        ? parsed.webhookProvider
        : 'generic';
    const rawThreshold = Number(parsed.lowBalanceThresholdCredits);
    const threshold =
      Number.isFinite(rawThreshold) && rawThreshold >= 0
        ? Math.min(100_000_000, Math.round(rawThreshold * 100) / 100)
        : DEFAULT_USER_ALERT_SETTINGS.lowBalanceThresholdCredits;
    const webhookUrl =
      typeof parsed.webhookUrl === 'string'
        ? parsed.webhookUrl.trim().slice(0, 512)
        : '';
    const lastNotified =
      typeof parsed.lastLowBalanceNotifiedAt === 'number' &&
      Number.isFinite(parsed.lastLowBalanceNotifiedAt) &&
      parsed.lastLowBalanceNotifiedAt > 0
        ? Math.round(parsed.lastLowBalanceNotifiedAt)
        : null;
    return {
      lowBalanceEnabled: Boolean(parsed.lowBalanceEnabled),
      lowBalanceThresholdCredits: threshold,
      webhookEnabled: Boolean(parsed.webhookEnabled) && Boolean(webhookUrl),
      webhookProvider: provider,
      webhookUrl,
      telegramChatId:
        typeof parsed.telegramChatId === 'string'
          ? parsed.telegramChatId.trim().slice(0, 120)
          : '',
      lastLowBalanceNotifiedAt: lastNotified,
    };
  } catch {
    return { ...DEFAULT_USER_ALERT_SETTINGS };
  }
}

const updateUserAlertsSchema = z.object({
  lowBalanceEnabled: z.boolean().optional(),
  lowBalanceThresholdCredits: z
    .number()
    .min(0, '预警阈值不能小于 0')
    .max(100_000_000, '预警阈值过大')
    .optional(),
  webhookEnabled: z.boolean().optional(),
  webhookProvider: z
    .enum(['generic', 'feishu', 'dingtalk', 'telegram', 'discord'])
    .optional(),
  webhookUrl: z.string().max(512).optional(),
  clearWebhookUrl: z.boolean().optional(),
  telegramChatId: z.string().max(120).optional(),
});

export class UserAlertsService {
  private readonly testCallTimestampsByUser = new Map<string, number[]>();

  constructor(
    private readonly db: FlashDatabase,
    private readonly repo: FlashRepository,
    private readonly identity: IdentityRepository,
  ) {}

  public getUserAlertSettings(userId: string): UserAlertSettings {
    const row = this.db.raw
      .prepare('SELECT alert_settings_json FROM users WHERE id = ? LIMIT 1')
      .get(userId.trim()) as { alert_settings_json?: string } | undefined;
    return sanitizeStoredUserAlertSettings(row?.alert_settings_json);
  }

  public saveUserAlertSettings(
    userId: string,
    settings: UserAlertSettings,
  ): UserAlertSettings {
    const now = Date.now();
    this.db.raw
      .prepare(
        'UPDATE users SET alert_settings_json = ?, updated_at = ? WHERE id = ?',
      )
      .run(JSON.stringify(settings), now, userId.trim());
    return settings;
  }

  public computeUserSpendableCredits(walletMemberId: string | null): number | null {
    if (!walletMemberId) return null;
    const member = this.repo.getMemberById(walletMemberId);
    if (!member) return null;
    const spendableCny = getWalletSpendable(member);
    if (spendableCny === null) return null;
    const perCny = Math.max(0.01, this.db.getSystemSettings().credits.perCny || 100);
    return roundMicroCny(Math.max(0, spendableCny) * perCny);
  }

  public toPublicAlertView(
    userId: string,
    walletMemberId: string | null,
  ): PublicUserAlertSettingsView {
    const cfg = this.getUserAlertSettings(userId);
    const spendableCredits = this.computeUserSpendableCredits(walletMemberId);
    const isCurrentlyLowBalance = Boolean(
      cfg.lowBalanceEnabled &&
        spendableCredits !== null &&
        spendableCredits <= cfg.lowBalanceThresholdCredits,
    );
    return {
      lowBalanceEnabled: cfg.lowBalanceEnabled,
      lowBalanceThresholdCredits: cfg.lowBalanceThresholdCredits,
      isCurrentlyLowBalance,
      currentSpendableCredits: spendableCredits,
      webhookEnabled: cfg.webhookEnabled,
      webhookProvider: cfg.webhookProvider,
      hasWebhookUrl: Boolean(cfg.webhookUrl),
      maskedWebhookUrl: maskWebhookUrl(cfg.webhookUrl),
      telegramChatId: cfg.telegramChatId,
      lastLowBalanceNotifiedAt: cfg.lastLowBalanceNotifiedAt,
    };
  }

  public resetCooldownIfRecovered(
    userId: string,
    walletMemberId: string | null,
  ): void {
    const cfg = this.getUserAlertSettings(userId);
    if (cfg.lastLowBalanceNotifiedAt === null) return;
    const spendableCredits = this.computeUserSpendableCredits(walletMemberId);
    if (
      spendableCredits === null ||
      spendableCredits > cfg.lowBalanceThresholdCredits
    ) {
      this.saveUserAlertSettings(userId, {
        ...cfg,
        lastLowBalanceNotifiedAt: null,
      });
    }
  }

  public resetWalletUsersCooldownIfRecovered(walletMemberId: string): void {
    const trimmedWallet = walletMemberId.trim();
    if (!trimmedWallet) return;
    const spendableCredits = this.computeUserSpendableCredits(trimmedWallet);
    this.db.withSavepoint('sp_reset_wallet_alert_cooldown', () => {
      const userRows = toPlainArray(
        this.db.raw
          .prepare('SELECT id FROM users WHERE wallet_member_id = ?')
          .all(trimmedWallet) as Array<{ id: string }>,
      );
      for (const u of userRows) {
        const cfg = this.getUserAlertSettings(u.id);
        if (cfg.lastLowBalanceNotifiedAt === null) continue;
        if (
          spendableCredits === null ||
          spendableCredits > cfg.lowBalanceThresholdCredits
        ) {
          this.saveUserAlertSettings(u.id, {
            ...cfg,
            lastLowBalanceNotifiedAt: null,
          });
        }
      }
    });
  }

  public async deliverBuyerWebhook(
    cfg: Pick<UserAlertSettings, 'webhookProvider' | 'webhookUrl' | 'telegramChatId'>,
    title: string,
    message: string,
    details: Record<string, unknown>,
  ): Promise<{ ok: boolean; statusCode: number; error: string }> {
    const trimmedUrl = cfg.webhookUrl.trim();
    if (!trimmedUrl) {
      return { ok: false, statusCode: 0, error: '未配置个人 Webhook URL' };
    }
    const urlCheck = await validateUpstreamBaseUrlWithDns(trimmedUrl, {
      allowPrivateNetwork: false,
      allowQuery: true,
    });
    if (!urlCheck.ok) {
      return {
        ok: false,
        statusCode: 0,
        error: `Webhook URL 被安全策略拦截：${urlCheck.message}`,
      };
    }

    const body = buildWebhookRequestBody(
      {
        provider: cfg.webhookProvider,
        telegramChatId: cfg.telegramChatId,
      },
      {
        event: 'budget_alert',
        title,
        message,
        details,
      },
      new Date().toISOString(),
    );

    const controller = new AbortController();
    const timer = setTimeout(
      () => controller.abort('Buyer webhook request timed out'),
      USER_WEBHOOK_TIMEOUT_MS,
    );
    try {
      const resp = await upstreamRequest(trimmedUrl, {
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
      await readResponseTextLimited(resp, 8_192).catch(() => '');
      if (resp.status >= 200 && resp.status < 300) {
        return { ok: true, statusCode: resp.status, error: '' };
      }
      return {
        ok: false,
        statusCode: resp.status,
        error: `远端返回 HTTP ${resp.status}`,
      };
    } catch (err) {
      return {
        ok: false,
        statusCode: 0,
        error: err instanceof Error ? err.message : '网络请求失败',
      };
    } finally {
      clearTimeout(timer);
    }
  }

  public async checkWalletUsersLowBalance(
    walletMemberId: string,
    now = Date.now(),
  ): Promise<void> {
    const trimmedWallet = walletMemberId.trim();
    if (!trimmedWallet) return;
    const member = this.repo.getMemberById(trimmedWallet);
    if (!member) return;
    const spendableCny = getWalletSpendable(member);
    if (spendableCny === null) return;

    const sysSettings = this.db.getSystemSettings();
    const perCny = Math.max(0.01, sysSettings.credits.perCny || 100);
    const unitName = sysSettings.credits.unitName || '积分';
    const spendableCredits = roundMicroCny(Math.max(0, spendableCny) * perCny);

    const pendingDeliveries: Array<{
      cfg: UserAlertSettings;
      username: string;
    }> = [];

    this.db.withSavepoint('sp_wallet_low_balance_check', () => {
      const userRows = toPlainArray(
        this.db.raw
          .prepare(
            `SELECT id, username
             FROM users
             WHERE wallet_member_id = ? AND status = 'active'`,
          )
          .all(trimmedWallet) as Array<{
          id: string;
          username: string;
        }>,
      );

      for (const u of userRows) {
        const cfg = this.getUserAlertSettings(u.id);
        if (spendableCredits > cfg.lowBalanceThresholdCredits) {
          if (cfg.lastLowBalanceNotifiedAt !== null) {
            this.saveUserAlertSettings(u.id, {
              ...cfg,
              lastLowBalanceNotifiedAt: null,
            });
          }
          continue;
        }

        if (!cfg.lowBalanceEnabled) continue;
        if (
          cfg.lastLowBalanceNotifiedAt !== null &&
          now - cfg.lastLowBalanceNotifiedAt < LOW_BALANCE_COOLDOWN_MS
        ) {
          continue;
        }

        this.saveUserAlertSettings(u.id, {
          ...cfg,
          lastLowBalanceNotifiedAt: now,
        });

        if (cfg.webhookEnabled && cfg.webhookUrl.trim()) {
          pendingDeliveries.push({ cfg, username: u.username });
        }
      }
    });

    for (const item of pendingDeliveries) {
      await this.deliverBuyerWebhook(
        item.cfg,
        `可用${unitName}低于预警线`,
        `账号 @${item.username} 当前可用余额为 ${spendableCredits} ${unitName}（低于设定的 ${item.cfg.lowBalanceThresholdCredits} ${unitName}），请及时补充以免影响工具调用。`,
        {
          username: item.username,
          spendableCredits,
          thresholdCredits: item.cfg.lowBalanceThresholdCredits,
          unitName,
        },
      ).catch(() => {});
    }
  }

  public checkTestRateLimit(userId: string, now = Date.now()): {
    allowed: boolean;
    retryAfterSec: number;
  } {
    const existing = (this.testCallTimestampsByUser.get(userId) ?? []).filter(
      (ts) => now - ts < TEST_RATE_WINDOW_MS,
    );
    if (existing.length >= TEST_RATE_MAX_CALLS) {
      const retryAfterMs = Math.max(
        1_000,
        TEST_RATE_WINDOW_MS - (now - existing[0]!),
      );
      this.testCallTimestampsByUser.set(userId, existing);
      return {
        allowed: false,
        retryAfterSec: Math.ceil(retryAfterMs / 1000),
      };
    }
    existing.push(now);
    if (this.testCallTimestampsByUser.size > 2_000) {
      const oldestKey = this.testCallTimestampsByUser.keys().next().value;
      if (oldestKey) this.testCallTimestampsByUser.delete(oldestKey);
    }
    this.testCallTimestampsByUser.set(userId, existing);
    return { allowed: true, retryAfterSec: 0 };
  }

  public registerRoutes(router: Hono): void {
    router.get('/alerts', (c) => {
      const sessionUser = c.get('user')!;
      const freshUser = this.identity.getUserById(sessionUser.id);
      const walletId =
        freshUser?.walletMemberId ?? sessionUser.walletMemberId ?? null;
      return c.json({
        alerts: this.toPublicAlertView(sessionUser.id, walletId),
      });
    });

    router.patch('/alerts', async (c) => {
      const sessionUser = c.get('user')!;
      const body = await c.req.json().catch(() => null);
      const parsed = updateUserAlertsSchema.safeParse(body);
      if (!parsed.success) {
        return c.json(
          {
            error: 'invalid_request',
            message: parsed.error.issues[0]?.message ?? '参数无效',
          },
          400,
        );
      }

      let validatedIncomingUrl: string | undefined;
      if (
        !parsed.data.clearWebhookUrl &&
        parsed.data.webhookUrl !== undefined &&
        parsed.data.webhookUrl.trim().length > 0
      ) {
        const candidateUrl = parsed.data.webhookUrl.trim();
        let parsedUrl: URL;
        try {
          parsedUrl = new URL(candidateUrl);
        } catch {
          return c.json(
            {
              error: 'invalid_request',
              message: '个人 Webhook URL 格式无效（需以 http:// 或 https:// 开头）',
            },
            400,
          );
        }
        if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
          return c.json(
            {
              error: 'invalid_request',
              message: '个人 Webhook URL 仅支持 http:// 或 https:// 协议',
            },
            400,
          );
        }
        const urlCheck = await validateUpstreamBaseUrlWithDns(candidateUrl, {
          allowPrivateNetwork: false,
          allowQuery: true,
        });
        if (!urlCheck.ok) {
          return c.json(
            {
              error: 'invalid_request',
              message: `个人 Webhook URL 不符合安全要求：${urlCheck.message}`,
            },
            400,
          );
        }
        validatedIncomingUrl = candidateUrl;
      }

      const patchOutcome = this.db.withSavepoint(
        'sp_patch_user_alerts',
        ():
          | { ok: true; updated: UserAlertSettings }
          | { ok: false; message: string } => {
          const current = this.getUserAlertSettings(sessionUser.id);
          const nextUrl = parsed.data.clearWebhookUrl
            ? ''
            : (validatedIncomingUrl ?? current.webhookUrl);
          const nextProvider =
            parsed.data.webhookProvider ?? current.webhookProvider;
          const nextTelegramChatId =
            parsed.data.telegramChatId !== undefined
              ? parsed.data.telegramChatId.trim()
              : current.telegramChatId;
          const nextWebhookEnabled = parsed.data.clearWebhookUrl
            ? false
            : (parsed.data.webhookEnabled ?? current.webhookEnabled);

          if (nextWebhookEnabled && !nextUrl) {
            return {
              ok: false,
              message: '开启个人 Webhook 通知时，请填写有效的 Webhook URL',
            };
          }
          if (
            nextWebhookEnabled &&
            nextProvider === 'telegram' &&
            !nextTelegramChatId
          ) {
            return {
              ok: false,
              message: '使用 Telegram 通知时需填写 Chat ID',
            };
          }

          const nextThreshold =
            parsed.data.lowBalanceThresholdCredits !== undefined
              ? Math.round(parsed.data.lowBalanceThresholdCredits * 100) / 100
              : current.lowBalanceThresholdCredits;
          const thresholdRaised =
            nextThreshold > current.lowBalanceThresholdCredits;

          const updated = this.saveUserAlertSettings(sessionUser.id, {
            lowBalanceEnabled:
              parsed.data.lowBalanceEnabled ?? current.lowBalanceEnabled,
            lowBalanceThresholdCredits: nextThreshold,
            webhookEnabled: nextWebhookEnabled,
            webhookProvider: nextProvider,
            webhookUrl: nextUrl,
            telegramChatId: nextTelegramChatId,
            lastLowBalanceNotifiedAt: thresholdRaised
              ? null
              : current.lastLowBalanceNotifiedAt,
          });
          if (!thresholdRaised) {
            const freshUserInner = this.identity.getUserById(sessionUser.id);
            const walletIdInner =
              freshUserInner?.walletMemberId ??
              sessionUser.walletMemberId ??
              null;
            this.resetCooldownIfRecovered(sessionUser.id, walletIdInner);
          }
          return { ok: true, updated };
        },
      );

      if (!patchOutcome.ok) {
        return c.json(
          {
            error: 'invalid_request',
            message: patchOutcome.message,
          },
          400,
        );
      }

      const freshUser = this.identity.getUserById(sessionUser.id);
      const walletId =
        freshUser?.walletMemberId ?? sessionUser.walletMemberId ?? null;
      return c.json({
        alerts: this.toPublicAlertView(
          sessionUser.id,
          walletId,
        ),
        savedLowBalanceEnabled: patchOutcome.updated.lowBalanceEnabled,
      });
    });

    router.post('/alerts/test', async (c) => {
      const sessionUser = c.get('user')!;
      const limit = this.checkTestRateLimit(sessionUser.id);
      if (!limit.allowed) {
        c.header('retry-after', String(limit.retryAfterSec));
        return c.json(
          {
            ok: false,
            error: 'too_many_requests',
            message: `测试发送过于频繁，请 ${limit.retryAfterSec} 秒后再试`,
          },
          429,
        );
      }

      const cfg = this.getUserAlertSettings(sessionUser.id);
      if (!cfg.webhookUrl.trim()) {
        return c.json(
          {
            ok: false,
            error: 'invalid_request',
            message: '请先保存有效的个人 Webhook URL 后再发送测试通知',
          },
          400,
        );
      }

      const sysCredits = this.db.getSystemSettings().credits;
      const freshUser = this.identity.getUserById(sessionUser.id);
      const spendableCredits = this.computeUserSpendableCredits(
        freshUser?.walletMemberId ?? sessionUser.walletMemberId ?? null,
      );
      const result = await this.deliverBuyerWebhook(
        cfg,
        '个人低余额提醒测试通知',
        `账号 @${sessionUser.username} 的个人低余额提醒通道连通正常（当前可用余额：${spendableCredits === null ? '不限额' : `${spendableCredits} ${sysCredits.unitName}`}，预警线：${cfg.lowBalanceThresholdCredits} ${sysCredits.unitName}）。`,
        {
          test: true,
          username: sessionUser.username,
          spendableCredits,
          thresholdCredits: cfg.lowBalanceThresholdCredits,
        },
      );
      return c.json(result, result.ok ? 200 : 400);
    });
  }
}
