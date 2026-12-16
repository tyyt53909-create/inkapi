import path from 'node:path';
import { EmailVerificationRepository } from '../db/email-verification-repo.js';
import { IdentityRepository } from '../db/identity-repo.js';
import type { ChannelRecord, FlashRepository } from '../db/repositories.js';
import { toPlainArray, type FlashDatabase } from '../db/sqlite.js';
import {
  replayDeadLetterRequestLogs,
  resolveDeadLetterPath,
} from './proxy/dead-letter-logs.js';
import {
  buildDailyReportSummary,
  syncMagpieSnapshotToDisk,
} from '../routes/stats.js';
import { pruneOldHourlyStats } from './hourly-stats.js';
import type { AlertNotifier } from './notifier.js';
import type { RuntimeState } from './runtime-state.js';
import { stripTrailingV1 } from './self-hosted-poller.js';
import {
  computeDailyCostSurge,
  formatDailyCostSurgeText,
} from '../routes/stats/trends-diagnostics.js';
import { runLedgerReconciliationCheck } from './payments/reconciliation-sentinel.js';
import { settleDueReferralRewards } from '../db/oauth-referral-repo.js';
import { expirePendingOrders } from './payments/service-helpers.js';
import { SettlementService } from './settlement-worker.js';
import { shouldAllowPrivateNetworkForChannel } from './ssrf.js';
import { getSubscriptionBucketTracker } from './subscriptions/bucket-tracker.js';
import { DAY_MS, getBeijingDateKey, getBeijingHHMM } from './time.js';
import {
  buildChannelCustomHealthProbeUrl,
  buildUpstreamHeaders,
  buildUpstreamUrl,
  matchesHealthProbeExpectedStatus,
} from './upstream.js';
import { upstreamRequest } from './upstream-fetch.js';

const MIN_PROBE_INTERVAL_MS = 120_000;
const PROBE_TIMEOUT_MS = 8_000;
const PROBE_CONCURRENCY = 4;
const DEFAULT_PROBE_TICK_MS = 60_000;
const DEFAULT_PRUNE_INTERVAL_MS = 6 * 60 * 60 * 1000;
const DEFAULT_SUBSCRIPTION_BUCKET_RETENTION_DAYS = 65;
const DEFAULT_SETTLEMENT_INTERVAL_MS = 15 * 60 * 1000;
const DEFAULT_RECONCILIATION_INTERVAL_MS = 60 * 60 * 1000;
const MIN_RECONCILIATION_INTERVAL_MINUTES = 5;
const MAX_RECONCILIATION_INTERVAL_MINUTES = 1440;
const DAILY_REPORT_RETRY_COOLDOWN_MS = 15 * 60 * 1000;
const DAILY_REPORT_MAX_DAILY_ATTEMPTS = 3;

export interface ProbeCheckResult {
  channelId: string;
  ok: boolean;
  recovered: boolean;
  latencyMs: number;
  statusCode: number;
  message: string;
}

export interface ActiveIdleProbeSummary {
  skipped: boolean;
  probedCount: number;
  healthyCount: number;
  failedCount: number;
  cooledChannelIds: string[];
  globalOutageDetected: boolean;
  results: ProbeCheckResult[];
}

/**
 * Low-frequency background maintenance:
 * 1. Lightweight zero-token `/models` recovery probe for enabled channels whose
 *    cooldown has expired after a previous failure (avoids burning subscription quota).
 * 2. Periodic request log pruning according to `settings.logRetentionDays`.
 */
export class BackgroundMaintenance {
  private probeTimer: ReturnType<typeof setInterval> | null = null;
  private pruneStartupTimer: ReturnType<typeof setTimeout> | null = null;
  private pruneTimer: ReturnType<typeof setInterval> | null = null;
  private settlementTimer: ReturnType<typeof setInterval> | null = null;
  private reconciliationTimer: ReturnType<typeof setTimeout> | null = null;
  private reconciliationActive = false;
  private readonly settlementService: SettlementService | null;
  private probing = false;
  private activeProbing = false;
  private lastActiveProbePassAt = 0;
  private readonly activeProbeConsecutiveFailures = new Map<string, number>();
  private pruning = false;
  private magpieSyncInFlight = false;
  private sendingDailyReport = false;
  private dailyReportRetry = { dateKey: '', attempts: 0, lastAttemptAt: 0 };
  private readonly budgetAlertSentDates = new Map<string, string>();
  private budgetAlertLastDateKey = '';

  constructor(
    private readonly db: FlashDatabase,
    private readonly repo: FlashRepository,
    private readonly runtime: RuntimeState,
    private readonly notifier?: AlertNotifier,
    private readonly dataDir?: string,
  ) {
    this.settlementService = db.singleMerchant
      ? null
      : new SettlementService(db, repo, undefined, runtime);
  }

  public async probeChannelRecovery(
    channel: ChannelRecord,
    now = Date.now(),
  ): Promise<ProbeCheckResult> {
    const modelsUrl = buildUpstreamUrl(channel, 'models');
    const headers = buildUpstreamHeaders(channel, 'models');
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS);
    const start = Date.now();

    const isSelfHosted = channel.sourceType === 'self_hosted';
    const resolvedEngine =
      this.runtime.getSelfHostedTelemetry(channel.id)?.engineType ??
      channel.engineType;
    const root = stripTrailingV1(channel.baseUrl);
    const customProbePath = channel.healthProbePath?.trim() ?? '';
    const customExpectedSpec = channel.healthProbeExpectedStatus?.trim() ?? '';
    const probeTargets: Array<{ url: string; strict2xx: boolean }> =
      customProbePath
        ? [
            {
              url: buildChannelCustomHealthProbeUrl(
                channel.baseUrl,
                customProbePath,
              ),
              strict2xx: true,
            },
          ]
        : isSelfHosted && root
          ? resolvedEngine === 'ollama'
            ? [
                { url: `${root}/api/version`, strict2xx: true },
                { url: modelsUrl, strict2xx: true },
              ]
            : [
                { url: `${root}/health`, strict2xx: true },
                { url: modelsUrl, strict2xx: true },
              ]
          : [{ url: modelsUrl, strict2xx: false }];

    const allowPrivateNetwork = shouldAllowPrivateNetworkForChannel(
      this.repo,
      channel,
    );

    try {
      let resp: Response | null = null;
      let usedStrict2xx = false;
      for (let i = 0; i < probeTargets.length; i += 1) {
        const target = probeTargets[i]!;
        const attemptResp = await upstreamRequest(target.url, {
          method: 'GET',
          headers,
          signal: controller.signal,
          allowPrivateNetwork,
          redirectMode: 'manual',
        });
        // Consume/cancel body to release socket promptly
        await attemptResp.body?.cancel().catch(() => {});
        resp = attemptResp;
        usedStrict2xx = target.strict2xx;
        if (
          i < probeTargets.length - 1 &&
          (attemptResp.status === 404 || attemptResp.status === 405) &&
          !(
            customExpectedSpec &&
            matchesHealthProbeExpectedStatus(
              attemptResp.status,
              customExpectedSpec,
              target.strict2xx,
            )
          )
        ) {
          continue;
        }
        break;
      }

      const latencyMs = Date.now() - start;
      const status = resp?.status ?? 0;

      // For llama.cpp, 503 explicitly signals model still loading -> not ready yet.
      // For cloud/custom relays on /models, 404/405 still confirms reachability + auth.
      const isLlamaLoading =
        !customExpectedSpec &&
        isSelfHosted &&
        resolvedEngine === 'llamacpp' &&
        status === 503;
      const isReachableAndHealthy =
        !isLlamaLoading &&
        matchesHealthProbeExpectedStatus(
          status,
          customExpectedSpec,
          usedStrict2xx,
        );

      if (isReachableAndHealthy) {
        this.runtime.markAutoRecovered(channel.id, latencyMs, now);
        return {
          channelId: channel.id,
          ok: true,
          recovered: true,
          latencyMs,
          statusCode: status,
          message: `后台探活已恢复 (${latencyMs}ms)`,
        };
      }

      const message = isLlamaLoading
        ? '模型仍在加载中 (HTTP 503)'
        : `探活失败 (HTTP ${status})`;
      this.runtime.setChannelProbeStatus(channel.id, {
        ok: false,
        latencyMs,
        message,
        now,
      });
      // Gently re-enter cooldown if upstream is clearly still rejecting or custom probe failed
      if (
        Boolean(customProbePath || customExpectedSpec) ||
        status === 401 ||
        status === 402 ||
        status === 403 ||
        status === 429 ||
        status >= 500
      ) {
        this.runtime.markFailure(channel.id, {
          statusCode: status,
          error: message,
          now,
        });
      }
      return {
        channelId: channel.id,
        ok: false,
        recovered: false,
        latencyMs,
        statusCode: status,
        message,
      };
    } catch (err) {
      const latencyMs = Date.now() - start;
      const message =
        err instanceof Error ? `探活异常: ${err.message}` : '探活网络异常';
      this.runtime.setChannelProbeStatus(channel.id, {
        ok: false,
        latencyMs,
        message,
        now,
      });
      this.runtime.markFailure(channel.id, {
        statusCode: 504,
        error: message,
        now,
      });
      return {
        channelId: channel.id,
        ok: false,
        recovered: false,
        latencyMs,
        statusCode: 0,
        message,
      };
    } finally {
      clearTimeout(timer);
    }
  }

  public async runRecoveryProbePass(
    now = Date.now(),
  ): Promise<ProbeCheckResult[]> {
    if (this.probing) return [];
    this.probing = true;
    try {
      const expiredIds = this.runtime.getExpiredFailedChannelIds(now);
      if (expiredIds.length === 0) return [];

      const queue: ChannelRecord[] = [];
      for (const channelId of expiredIds) {
        const channel = this.repo.getChannelById(channelId);
        if (!channel || !channel.enabled || channel.healthStatus === 'quarantined') {
          continue;
        }
        const prevProbe = this.runtime.getChannelProbeStatus(channelId);
        if (prevProbe && now - prevProbe.lastProbeAt < MIN_PROBE_INTERVAL_MS) {
          continue;
        }
        queue.push(channel);
      }

      if (queue.length === 0) return [];

      const results: ProbeCheckResult[] = new Array(queue.length);
      let nextIdx = 0;
      const workerCount = Math.min(PROBE_CONCURRENCY, queue.length);

      const workers = Array.from({ length: workerCount }, async () => {
        while (true) {
          const idx = nextIdx++;
          if (idx >= queue.length) break;
          results[idx] = await this.probeChannelRecovery(queue[idx]!, now);
        }
      });

      await Promise.all(workers);
      return results;
    } finally {
      this.probing = false;
    }
  }

  private async executeZeroTokenChannelProbe(
    channel: ChannelRecord,
  ): Promise<{
    ok: boolean;
    latencyMs: number;
    statusCode: number;
    message: string;
  }> {
    const modelsUrl = buildUpstreamUrl(channel, 'models');
    const headers = buildUpstreamHeaders(channel, 'models');
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS);
    const start = Date.now();

    const isSelfHosted = channel.sourceType === 'self_hosted';
    const resolvedEngine =
      this.runtime.getSelfHostedTelemetry(channel.id)?.engineType ??
      channel.engineType;
    const root = stripTrailingV1(channel.baseUrl);
    const customProbePath = channel.healthProbePath?.trim() ?? '';
    const customExpectedSpec = channel.healthProbeExpectedStatus?.trim() ?? '';
    const probeTargets: Array<{ url: string; strict2xx: boolean }> =
      customProbePath
        ? [
            {
              url: buildChannelCustomHealthProbeUrl(
                channel.baseUrl,
                customProbePath,
              ),
              strict2xx: true,
            },
          ]
        : isSelfHosted && root
          ? resolvedEngine === 'ollama'
            ? [
                { url: `${root}/api/version`, strict2xx: true },
                { url: modelsUrl, strict2xx: true },
              ]
            : [
                { url: `${root}/health`, strict2xx: true },
                { url: modelsUrl, strict2xx: true },
              ]
          : [{ url: modelsUrl, strict2xx: false }];

    const allowPrivateNetwork = shouldAllowPrivateNetworkForChannel(
      this.repo,
      channel,
    );

    try {
      let resp: Response | null = null;
      let usedStrict2xx = false;
      for (let i = 0; i < probeTargets.length; i += 1) {
        const target = probeTargets[i]!;
        const attemptResp = await upstreamRequest(target.url, {
          method: 'GET',
          headers,
          signal: controller.signal,
          allowPrivateNetwork,
          redirectMode: 'manual',
        });
        await attemptResp.body?.cancel().catch(() => {});
        resp = attemptResp;
        usedStrict2xx = target.strict2xx;
        if (
          i < probeTargets.length - 1 &&
          (attemptResp.status === 404 || attemptResp.status === 405) &&
          !(
            customExpectedSpec &&
            matchesHealthProbeExpectedStatus(
              attemptResp.status,
              customExpectedSpec,
              target.strict2xx,
            )
          )
        ) {
          continue;
        }
        break;
      }

      const latencyMs = Date.now() - start;
      const status = resp?.status ?? 0;
      const isLlamaLoading =
        !customExpectedSpec &&
        isSelfHosted &&
        resolvedEngine === 'llamacpp' &&
        status === 503;
      const ok =
        !isLlamaLoading &&
        matchesHealthProbeExpectedStatus(
          status,
          customExpectedSpec,
          usedStrict2xx,
        );
      return {
        ok,
        latencyMs,
        statusCode: status,
        message: ok
          ? `空闲主动巡检正常 (${latencyMs}ms)`
          : isLlamaLoading
            ? '模型仍在加载中 (HTTP 503)'
            : `空闲主动巡检失败 (HTTP ${status})`,
      };
    } catch (err) {
      const latencyMs = Date.now() - start;
      return {
        ok: false,
        latencyMs,
        statusCode: 0,
        message:
          err instanceof Error ? `主动巡检异常: ${err.message}` : '主动巡检网络异常',
      };
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Actively probes long-idle enabled non-quarantined physical channels using
   * zero-token health endpoints (`/models` or `healthProbePath`).
   * Preserves global outage protection: if a majority of probed channels fail
   * simultaneously in a batch of >= 2, assumes local egress/network flap and
   * avoids cooling down channels.
   */
  public async runActiveIdleProbePass(
    now = Date.now(),
    opts?: { force?: boolean },
  ): Promise<ActiveIdleProbeSummary> {
    const empty: ActiveIdleProbeSummary = {
      skipped: true,
      probedCount: 0,
      healthyCount: 0,
      failedCount: 0,
      cooledChannelIds: [],
      globalOutageDetected: false,
      results: [],
    };
    if (this.activeProbing) return empty;
    const cfg = this.db.getSystemSettings().activeHealthProbe;
    if (!cfg.enabled) return empty;

    const intervalMs = Math.max(30, cfg.intervalSec) * 1000;
    if (!opts?.force && this.lastActiveProbePassAt > 0 && now - this.lastActiveProbePassAt < intervalMs) {
      return empty;
    }

    const idleThresholdMs = Math.max(60, cfg.idleThresholdSec) * 1000;
    const maxPerTick = Math.max(1, Math.min(50, cfg.maxChannelsPerTick));
    const failuresRequired = Math.max(1, Math.min(10, cfg.consecutiveFailuresToCooldown));

    const physicalChannels = this.repo.listChannels().filter(
      (ch) =>
        !ch.upstreamChannelId &&
        ch.enabled &&
        ch.healthStatus !== 'quarantined' &&
        !this.runtime.isInCooldown(ch.id, now) &&
        this.runtime.getActiveCount(ch.id) === 0,
    );
    if (physicalChannels.length === 0) return empty;

    // Single bulk SQL query for recent traffic within idleThresholdMs
    const recentRows = toPlainArray(
      this.db.raw
        .prepare(
          `SELECT channel_id, MAX(created_at) AS last_at
           FROM request_logs
           WHERE created_at >= ? AND channel_id IS NOT NULL
           GROUP BY channel_id`,
        )
        .all(now - idleThresholdMs) as Array<{
        channel_id: string;
        last_at: number;
      }>,
    );
    const activeTrafficIds = new Set<string>(
      recentRows.map((r) => String(r.channel_id)),
    );

    const idleCandidates = physicalChannels
      .filter((ch) => {
        if (activeTrafficIds.has(ch.id)) return false;
        const prevProbe = this.runtime.getChannelProbeStatus(ch.id);
        if (prevProbe && now - prevProbe.lastProbeAt < intervalMs) {
          return false;
        }
        return true;
      })
      .sort((a, b) => {
        const aAt = this.runtime.getChannelProbeStatus(a.id)?.lastProbeAt ?? 0;
        const bAt = this.runtime.getChannelProbeStatus(b.id)?.lastProbeAt ?? 0;
        return aAt - bAt;
      })
      .slice(0, maxPerTick);

    if (idleCandidates.length === 0) return empty;

    this.activeProbing = true;
    this.lastActiveProbePassAt = now;
    try {
      const outcomes: Array<{
        channel: ChannelRecord;
        result: ProbeCheckResult;
      }> = new Array(idleCandidates.length);
      let nextIdx = 0;
      const workerCount = Math.min(PROBE_CONCURRENCY, idleCandidates.length);
      await Promise.all(
        Array.from({ length: workerCount }, async () => {
          while (true) {
            const idx = nextIdx++;
            if (idx >= idleCandidates.length) break;
            const channel = idleCandidates[idx]!;
            const probed = await this.executeZeroTokenChannelProbe(channel);
            outcomes[idx] = {
              channel,
              result: {
                channelId: channel.id,
                ok: probed.ok,
                recovered: false,
                latencyMs: probed.latencyMs,
                statusCode: probed.statusCode,
                message: probed.message,
              },
            };
          }
        }),
      );

      const failedCount = outcomes.filter((o) => !o.result.ok).length;
      const healthyCount = outcomes.length - failedCount;
      // Global upstream outage guard: if >= 2 channels probed and > 50% fail simultaneously,
      // assume local network/egress flap and avoid mistakenly cooling down channels.
      const globalOutageDetected =
        outcomes.length >= 2 && failedCount * 2 > outcomes.length;

      const cooledChannelIds: string[] = [];

      for (const { channel, result } of outcomes) {
        this.runtime.setChannelProbeStatus(channel.id, {
          ok: result.ok,
          latencyMs: result.latencyMs,
          message: globalOutageDetected && !result.ok
            ? `${result.message}（疑似全局网络波动，已跳过冷却）`
            : result.message,
          now,
        });

        if (result.ok) {
          this.activeProbeConsecutiveFailures.delete(channel.id);
          continue;
        }

        if (globalOutageDetected) {
          continue;
        }

        const nextStreak =
          (this.activeProbeConsecutiveFailures.get(channel.id) ?? 0) + 1;
        this.activeProbeConsecutiveFailures.set(channel.id, nextStreak);

        if (nextStreak >= failuresRequired) {
          this.activeProbeConsecutiveFailures.delete(channel.id);
          this.runtime.markFailure(channel.id, {
            statusCode: result.statusCode || 504,
            error: result.message,
            now,
          });
          cooledChannelIds.push(channel.id);
          this.notifier?.notify(
            {
              event: 'channel_cooldown',
              title: `空闲渠道主动巡检异常并冷却：${channel.name}`,
              message: `渠道「${channel.name}」在空闲主动健康巡检中连续失败 ${nextStreak} 次（${result.message}），已自动进入受控冷却避免首个真实请求踩坑。`,
              dedupeKey: `active_probe_cooldown:${channel.id}`,
              details: {
                channelId: channel.id,
                channelName: channel.name,
                statusCode: result.statusCode,
                latencyMs: result.latencyMs,
                consecutiveFailures: nextStreak,
              },
            },
            now,
          );
        }
      }

      return {
        skipped: false,
        probedCount: outcomes.length,
        healthyCount,
        failedCount,
        cooledChannelIds,
        globalOutageDetected,
        results: outcomes.map((o) => o.result),
      };
    } finally {
      this.activeProbing = false;
    }
  }

  public runSubscriptionBucketPrune(
    now = Date.now(),
    retentionDays = DEFAULT_SUBSCRIPTION_BUCKET_RETENTION_DAYS,
  ): number {
    const safeDays = Math.max(35, Math.floor(retentionDays));
    const tracker = getSubscriptionBucketTracker(this.db);
    return tracker.pruneOlderThan(now - safeDays * DAY_MS);
  }

  public async runLogRetentionPrune(): Promise<number> {
    if (this.pruning) return 0;
    this.pruning = true;
    try {
      const settings = this.db.getSystemSettings();
      const days = Math.max(1, settings.logRetentionDays || 14);
      const deleted = await this.repo.pruneLogsOlderThanBatched(days);
      pruneOldHourlyStats(this.db, 365);
      const prunedBuckets = this.runSubscriptionBucketPrune();
      if (deleted > 0) {
        console.log(
          `[Flash Studio] Auto-pruned ${deleted} request log(s) older than ${days} day(s).`,
        );
      }
      if (prunedBuckets > 0) {
        console.log(
          `[Flash Studio] Auto-pruned ${prunedBuckets} expired subscription usage bucket(s) older than ${DEFAULT_SUBSCRIPTION_BUCKET_RETENTION_DAYS} day(s).`,
        );
      }
      return deleted;
    } finally {
      this.pruning = false;
    }
  }

  public async runDailyReportCheck(now = Date.now()): Promise<boolean> {
    if (!this.notifier || this.sendingDailyReport) return false;
    const settings = this.db.getSystemSettings();
    const daily = settings.dailyReport;
    if (!daily.enabled || !settings.webhook.enabled || !settings.webhook.url.trim()) {
      return false;
    }

    const todayKey = getBeijingDateKey(now);
    if (daily.lastSentDate === todayKey) {
      return false;
    }
    const currentHHMM = getBeijingHHMM(now);
    if (currentHHMM < daily.timeHHMM) {
      return false;
    }

    // B1: Backoff guard so a down Webhook does not get spammed every minute all day
    if (this.dailyReportRetry.dateKey !== todayKey) {
      this.dailyReportRetry = { dateKey: todayKey, attempts: 0, lastAttemptAt: 0 };
    }
    if (this.dailyReportRetry.attempts >= DAILY_REPORT_MAX_DAILY_ATTEMPTS) {
      return false;
    }
    if (
      this.dailyReportRetry.lastAttemptAt > 0 &&
      now - this.dailyReportRetry.lastAttemptAt < DAILY_REPORT_RETRY_COOLDOWN_MS
    ) {
      return false;
    }

    this.dailyReportRetry.attempts += 1;
    this.dailyReportRetry.lastAttemptAt = now;

    this.sendingDailyReport = true;
    try {
      const summary = buildDailyReportSummary(
        this.db,
        this.repo,
        this.runtime,
        now,
      );
      const res = await this.notifier.sendDailyReport(
        summary.title,
        summary.message,
        {
          reportDate: summary.reportDate,
          metrics: summary.metrics,
        },
      );
      if (res.ok) {
        this.db.updateSystemSettings({
          dailyReport: {
            ...daily,
            lastSentDate: todayKey,
          },
        });
        console.log(
          `[Flash Studio] Daily health report sent for ${todayKey} (${res.latencyMs}ms).`,
        );
        return true;
      }
      return false;
    } finally {
      this.sendingDailyReport = false;
    }
  }

  /**
   * M2: Checks per-key daily cost budgets and per-channel sliding-window error rates,
   * dispatching deduplicated Webhook alerts when configured thresholds are breached.
   */
  public runThresholdAlertCheck(now = Date.now()): {
    budgetAlerts: number;
    channelErrorAlerts: number;
    dailyCostSurgeAlerts: number;
  } {
    let budgetAlerts = 0;
    let channelErrorAlerts = 0;
    let dailyCostSurgeAlerts = 0;
    if (!this.notifier) {
      return { budgetAlerts, channelErrorAlerts, dailyCostSurgeAlerts };
    }
    const settings = this.db.getSystemSettings();
    const webhook = settings.webhook;
    if (!webhook.enabled || !webhook.url.trim()) {
      return { budgetAlerts, channelErrorAlerts, dailyCostSurgeAlerts };
    }

    const thresholds = settings.alertThresholds;
    const todayKey = getBeijingDateKey(now);
    if (this.budgetAlertLastDateKey !== todayKey) {
      this.budgetAlertSentDates.clear();
      this.budgetAlertLastDateKey = todayKey;
    }

    // 1. Per-key daily estimated cost budget alert (soft warning, at most once per Beijing day per key)
    if (webhook.events.budgetAlert) {
      const keys = this.repo.listApiKeysWithUsage(now, {
        includeCache: false,
      });
      for (const key of keys) {
        if (!key.enabled) continue;
        const limitCny =
          key.dailyCostSoftLimitCny ?? thresholds.keyDailyCostCny;
        if (limitCny === null || limitCny <= 0) continue;
        if (key.todayEstimatedCostCny < limitCny) continue;

        if (this.budgetAlertSentDates.get(key.id) === todayKey) {
          continue;
        }
        const sent = this.notifier.notify(
          {
            event: 'budget_alert',
            title: `子 Key 日预算预警：${key.name}`,
            message: `子 Key「${key.name}」今日估算消费 ¥${key.todayEstimatedCostCny.toFixed(2)}（按量实付 ¥${key.todayPaygCostCny.toFixed(2)}），已达到预警上限 ¥${limitCny.toFixed(2)}（今日 ${key.todayRequests} 次请求）。`,
            dedupeKey: `budget:${key.id}:${todayKey}`,
            details: {
              apiKeyId: key.id,
              apiKeyName: key.name,
              todayEstimatedCostCny: key.todayEstimatedCostCny,
              todayPaygCostCny: key.todayPaygCostCny,
              limitCny,
              date: todayKey,
            },
          },
          now,
        );
        if (sent) {
          this.budgetAlertSentDates.set(key.id, todayKey);
          budgetAlerts += 1;
        }
      }
    }

    // 2. Per-channel sliding-window error rate alert
    if (webhook.events.channelErrorRate) {
      const windowMin = Math.max(5, thresholds.channelErrorWindowMin || 60);
      const minSamples = Math.max(1, thresholds.channelErrorMinSamples || 10);
      const rateLimitPct = Math.max(
        1,
        Math.min(100, thresholds.channelErrorRatePercent || 25),
      );
      const sinceMs = now - windowMin * 60_000;

      const rows = toPlainArray(
        this.db.raw
          .prepare(
            `SELECT
              channel_id,
              COUNT(*) AS total,
              COALESCE(SUM(CASE WHEN outcome IN ('error', 'stream_interrupted') THEN 1 ELSE 0 END), 0) AS errors
             FROM request_logs
             WHERE created_at >= ? AND channel_id IS NOT NULL
             GROUP BY channel_id`,
          )
          .all(sinceMs) as Array<{
          channel_id: string;
          total: number;
          errors: number;
        }>,
      );

      if (rows.length > 0) {
        const channelById = new Map(
          this.repo.listChannels().map((ch) => [ch.id, ch]),
        );
        for (const r of rows) {
          const ch = channelById.get(r.channel_id);
          if (!ch || !ch.enabled) continue;
          const total = Number(r.total || 0);
          const errors = Number(r.errors || 0);
          if (total < minSamples) continue;
          const errPct = (errors / total) * 100;
          if (errPct < rateLimitPct) continue;

          const sent = this.notifier.notify(
            {
              event: 'channel_error_rate',
              title: `渠道错误率偏高：${ch.name}`,
              message: `渠道「${ch.name}」(Tier ${ch.tier}) 近 ${windowMin} 分钟异常 ${errors}/${total} 次（错误率 ${errPct.toFixed(1)}% >= 阈值 ${rateLimitPct}%），建议检查上游状态或密钥配额。`,
              dedupeKey: `channel_error_rate:${ch.id}`,
              details: {
                channelId: ch.id,
                channelName: ch.name,
                tier: ch.tier,
                windowMin,
                total,
                errors,
                errorRatePercent: Math.round(errPct * 10) / 10,
                thresholdPercent: rateLimitPct,
              },
            },
            now,
          );
          if (sent) {
            channelErrorAlerts += 1;
          }
        }
      }
    }

    // 3. M5: daily cost surge vs yesterday (at most once per Beijing day)
    if (webhook.events.budgetAlert) {
      const surgeKey = `__daily_surge__:${todayKey}`;
      if (this.budgetAlertSentDates.get(surgeKey) !== todayKey) {
        let surge = null;
        try {
          surge = computeDailyCostSurge(this.db, now);
        } catch {
          surge = null;
        }
        if (surge && surge.breached) {
          const text = formatDailyCostSurgeText(surge);
          const sent = this.notifier.notify(
            {
              event: 'budget_alert',
              title: '全站费用日环比飙升',
              message: `${text}。今日按量实付预估 ¥${surge.todayCostCny.toFixed(2)}，昨日 ¥${surge.yesterdayCostCny.toFixed(2)}。`,
              dedupeKey: `daily_cost_surge:${todayKey}`,
              details: {
                todayDate: surge.todayDate,
                yesterdayDate: surge.yesterdayDate,
                todayCostCny: surge.todayCostCny,
                yesterdayCostCny: surge.yesterdayCostCny,
                surgePct: surge.surgePct,
                thresholdPct: surge.thresholdPct,
              },
            },
            now,
          );
          if (sent) {
            dailyCostSurgeAlerts += 1;
            this.budgetAlertSentDates.set(surgeKey, todayKey);
            // Platform-wide revenue/cost data is operator-only. Never fan it
            // out to buyer webhooks: that would leak cross-tenant metrics.
          }
        }
      }
    }

    return { budgetAlerts, channelErrorAlerts, dailyCostSurgeAlerts };
  }

  /**
   * M3: Periodically exports redacted Magpie snapshot to `<dataDir>/magpie-snapshot.json`
   * when `settings.magpieSync.enabled` is true.
   */
  public runMagpieSyncCheck(now = Date.now()): boolean {
    if (this.magpieSyncInFlight) return false;
    const settings = this.db.getSystemSettings();
    const syncCfg = settings.magpieSync;
    if (!syncCfg.enabled) return false;
    const intervalMs = Math.max(1, syncCfg.intervalMin || 15) * 60_000;
    if (syncCfg.lastSyncedAt && now - syncCfg.lastSyncedAt < intervalMs) {
      return false;
    }
    const targetDir = this.dataDir ?? path.resolve(process.cwd(), 'data');
    this.magpieSyncInFlight = true;
    void syncMagpieSnapshotToDisk(
      this.db,
      this.repo,
      this.runtime,
      targetDir,
      now,
    )
      .catch(() => {
        // Best-effort async Magpie snapshot export
      })
      .finally(() => {
        this.magpieSyncInFlight = false;
      });
    return true;
  }

  public runExpiredAuthCleanup(now = Date.now()): {
    prunedSessions: number;
    purgedEmailCodes: number;
  } {
    const identity = new IdentityRepository(this.db);
    const emailRepo = new EmailVerificationRepository(this.db);
    const prunedSessions = identity.pruneExpiredSessions(now, {
      includeRevoked: false,
    });
    const purgedEmailCodes = emailRepo.purgeExpired(now);
    return { prunedSessions, purgedEmailCodes };
  }

  public runDeadLetterReplay(): {
    replayed: number;
    skipped: number;
    failed: number;
  } {
    const dlPath = resolveDeadLetterPath(this.dataDir);
    return replayDeadLetterRequestLogs(this.repo, dlPath);
  }

  public runReferralSettlementPass(now = Date.now()): {
    settledCount: number;
    settledMicroCny: number;
    skippedCount: number;
  } {
    const res = settleDueReferralRewards(this.db, this.repo, { now });
    if (res.settledCount > 0) {
      this.db.flushGroupCommit({ rethrow: false });
    }
    return {
      settledCount: res.settledCount,
      settledMicroCny: res.settledMicroCny,
      skippedCount: res.skippedCount,
    };
  }

  public runLedgerReconciliationPass(now = Date.now()): {
    allOk: boolean;
    diffMicroCny: number;
    expiredOrders: number;
  } {
    let expiredOrders = 0;
    try {
      expiredOrders = expirePendingOrders(this.db, now);
    } catch {
      // Non-fatal pending order expiry cleanup
    }
    const res = runLedgerReconciliationCheck({
      db: this.db,
      notifier: this.notifier,
      trigger: 'scheduled',
      now,
    });
    return {
      allOk: res.allOk,
      diffMicroCny: res.run.diffMicroCny,
      expiredOrders,
    };
  }

  public getConfiguredReconciliationIntervalMs(): number {
    try {
      const rawMinutes =
        this.db.getSystemSettings().payments?.reconciliationIntervalMinutes;
      if (typeof rawMinutes === 'number' && Number.isFinite(rawMinutes)) {
        const clampedMinutes = Math.max(
          MIN_RECONCILIATION_INTERVAL_MINUTES,
          Math.min(MAX_RECONCILIATION_INTERVAL_MINUTES, Math.round(rawMinutes)),
        );
        return clampedMinutes * 60_000;
      }
    } catch {
      // Fallback to default interval if settings read fails
    }
    return DEFAULT_RECONCILIATION_INTERVAL_MS;
  }

  private scheduleNextReconciliation(overrideMs?: number): void {
    const delayMs =
      overrideMs !== undefined
        ? overrideMs
        : this.getConfiguredReconciliationIntervalMs();
    this.reconciliationTimer = setTimeout(() => {
      if (!this.reconciliationActive) return;
      try {
        this.runLedgerReconciliationPass();
      } catch {
        // Best-effort periodic double-entry ledger trial-balance sentinel
      }
      if (this.reconciliationActive) {
        this.scheduleNextReconciliation(overrideMs);
      }
    }, delayMs);
    this.reconciliationTimer.unref();
  }

  public start(opts?: {
    probeIntervalMs?: number;
    pruneIntervalMs?: number;
    settlementIntervalMs?: number;
    reconciliationIntervalMs?: number;
  }): void {
    this.stop();
    const probeMs = opts?.probeIntervalMs ?? DEFAULT_PROBE_TICK_MS;
    const pruneMs = opts?.pruneIntervalMs ?? DEFAULT_PRUNE_INTERVAL_MS;
    const settlementMs =
      opts?.settlementIntervalMs ?? DEFAULT_SETTLEMENT_INTERVAL_MS;

    this.probeTimer = setInterval(() => {
      void this.runRecoveryProbePass().catch(() => {
        // Best-effort low-frequency probe
      });
      void this.runActiveIdleProbePass().catch(() => {
        // Best-effort idle active health probe
      });
      void this.runDailyReportCheck().catch(() => {
        // Best-effort scheduled daily digest
      });
      try {
        this.runThresholdAlertCheck();
      } catch {
        // Best-effort threshold alerting
      }
      try {
        this.runMagpieSyncCheck();
      } catch {
        // Best-effort Magpie snapshot export
      }
    }, probeMs);
    this.probeTimer.unref();

    this.pruneStartupTimer = setTimeout(() => {
      void this.runLogRetentionPrune().catch(() => {
        // Ignore prune errors on startup
      });
    }, 10_000);
    this.pruneStartupTimer.unref();

    this.pruneTimer = setInterval(() => {
      void this.runLogRetentionPrune().catch(() => {
        // Ignore periodic prune errors
      });
    }, pruneMs);
    this.pruneTimer.unref();

    // Immediately settle any overdue T+7 holds, referral rewards, replay dead-letter logs, and prune expired auth rows on startup
    try {
      this.settlementService?.settleDueHolds();
    } catch {
      // Best-effort startup T+7 settlement release
    }
    try {
      this.runReferralSettlementPass();
    } catch {
      // Best-effort startup referral reward settlement release
    }
    try {
      this.runDeadLetterReplay();
    } catch {
      // Best-effort startup dead-letter log replay
    }
    try {
      this.runExpiredAuthCleanup();
    } catch {
      // Best-effort startup expired auth cleanup
    }

    this.settlementTimer = setInterval(() => {
      try {
        this.settlementService?.settleDueHolds();
      } catch {
        // Best-effort periodic T+7 settlement release
      }
      try {
        this.runReferralSettlementPass();
      } catch {
        // Best-effort periodic referral reward settlement release
      }
      try {
        this.runDeadLetterReplay();
      } catch {
        // Best-effort periodic dead-letter log replay
      }
      try {
        this.runExpiredAuthCleanup();
      } catch {
        // Best-effort periodic expired session & email verification cleanup
      }
    }, settlementMs);
    this.settlementTimer.unref();

    this.reconciliationActive = true;
    this.scheduleNextReconciliation(opts?.reconciliationIntervalMs);
  }

  public stop(): void {
    this.reconciliationActive = false;
    if (this.probeTimer) {
      clearInterval(this.probeTimer);
      this.probeTimer = null;
    }
    if (this.pruneStartupTimer) {
      clearTimeout(this.pruneStartupTimer);
      this.pruneStartupTimer = null;
    }
    if (this.pruneTimer) {
      clearInterval(this.pruneTimer);
      this.pruneTimer = null;
    }
    if (this.settlementTimer) {
      clearInterval(this.settlementTimer);
      this.settlementTimer = null;
    }
    if (this.reconciliationTimer) {
      clearTimeout(this.reconciliationTimer);
      this.reconciliationTimer = null;
    }
  }
}
