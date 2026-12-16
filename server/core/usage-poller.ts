import type { ChannelRecord, FlashRepository } from '../db/repositories.js';
import type { FlashDatabase } from '../db/sqlite.js';
import type { AlertNotifier } from './notifier.js';
import type { MagpiePluginManager } from './magpie-plugins/index.js';
import type { QuotaProbeType } from './presets.js';
import {
  isSingleKeyDepleted,
  probeMultiKeyQuotaPool,
  tryFetchNewApiTokenEndpoint,
  tryFetchSub2ApiUsageEndpoint,
  type RelayProbeChannelSpec,
} from './relay-quota-probes.js';
import type {
  BalanceMeter,
  ChannelQuotaSnapshot,
  QuotaSnapshotSource,
  RuntimeState,
  UsageWindowMeter,
} from './runtime-state.js';
import { shouldAllowPrivateNetworkForChannel } from './ssrf.js';
import {
  buildUpstreamHeaders,
  isOpenCodeGoUpstream,
} from './upstream.js';
import {
  detectDecimalPrecision,
  recordQuotaSnapshotObservations,
} from './quota-estimator/estimator.js';
import { readResponseTextLimited, upstreamRequest } from './upstream-fetch.js';

type ProbeChannelSpec = RelayProbeChannelSpec;

function getEffectiveChannelKeys(
  channel: Pick<ProbeChannelSpec, 'apiKey' | 'apiKeys'>,
): string[] {
  if (Array.isArray(channel.apiKeys) && channel.apiKeys.length > 0) {
    return channel.apiKeys.map((k) => k.trim()).filter(Boolean);
  }
  const single = channel.apiKey.trim();
  return single ? [single] : [];
}

export function resolveEffectiveQuotaProbeType(
  channel: Pick<ChannelRecord, 'providerPreset' | 'baseUrl'> & {
    quotaProbeType?: QuotaProbeType;
  },
  mode: 'auto_poll' | 'manual',
): QuotaSnapshotSource | null {
  const configured = channel.quotaProbeType ?? 'auto';
  if (configured === 'none') {
    return null;
  }
  if (configured !== 'auto') {
    return configured;
  }

  if (isOpenCodeGoUpstream(channel)) {
    return 'opencode-go';
  }

  if (channel.providerPreset === 'deepseek-official') {
    return 'deepseek-balance';
  }
  if (channel.baseUrl) {
    try {
      const host = new URL(channel.baseUrl).hostname.toLowerCase();
      if (host === 'api.deepseek.com') {
        return 'deepseek-balance';
      }
    } catch {
      // Ignore invalid URL strings
    }
  }

  if (channel.providerPreset === 'sub2api-relay') {
    return 'sub2api';
  }
  if (channel.providerPreset === 'new-api-relay') {
    return 'new-api';
  }
  if (
    channel.providerPreset === 'claude-sub-relay' ||
    channel.providerPreset === 'codex-sub-relay' ||
    channel.providerPreset === 'magpie-plugin' ||
    channel.providerPreset === 'magpie-local'
  ) {
    return 'sub2api';
  }
  if (channel.providerPreset === 'openai-relay') {
    return 'openai-billing';
  }

  return mode === 'manual' ? 'openai-billing' : null;
}

export function buildOpenCodeUsageUrl(
  channel: Pick<ChannelRecord, 'baseUrl'>,
): string {
  try {
    const parsed = new URL(channel.baseUrl);
    const normalizedPath = parsed.pathname.replace(/\/+$/, '');
    const zenMatch = /^(.*)\/zen\/go(?:\/v\d+)?$/i.exec(normalizedPath);
    if (zenMatch) {
      const prefix = zenMatch[1] || '';
      return `${parsed.origin}${prefix}/inference/go/v1/usage`;
    }
    return `${parsed.origin}/inference/go/v1/usage`;
  } catch {
    return 'https://opencode.ai/inference/go/v1/usage';
  }
}

export function buildDeepSeekBalanceUrl(
  channel: Pick<ChannelRecord, 'baseUrl'>,
): string {
  const trimmed = channel.baseUrl.trim().replace(/\/+$/, '');
  if (!trimmed) {
    return 'https://api.deepseek.com/user/balance';
  }
  try {
    const parsed = new URL(trimmed);
    const cleanPath = parsed.pathname
      .replace(/\/+$/, '')
      .replace(/\/v\d+$/i, '');
    return `${parsed.origin}${cleanPath}/user/balance`;
  } catch {
    return `${trimmed.replace(/\/v\d+$/i, '')}/user/balance`;
  }
}

function normalizeOpenAiBillingRoot(baseUrl: string): string {
  const trimmed = baseUrl.trim().replace(/\/+$/, '');
  try {
    const parsed = new URL(trimmed);
    const cleanPath = parsed.pathname
      .replace(/\/+$/, '')
      .replace(/\/v1$/i, '');
    return `${parsed.origin}${cleanPath}`;
  } catch {
    return trimmed.replace(/\/v1$/i, '');
  }
}

function round4(val: number): number {
  return Math.round(val * 10_000) / 10_000;
}

export function parseStrictFiniteNumber(raw: unknown): number | null {
  if (typeof raw === 'number') {
    return Number.isFinite(raw) ? raw : null;
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function extractHttpError(status: number, text: string): string {
  let errMsg = `HTTP ${status}`;
  try {
    const parsed = JSON.parse(text) as {
      error?: { message?: string } | string;
      message?: string;
    };
    if (typeof parsed.error === 'string' && parsed.error.trim()) {
      errMsg = `HTTP ${status}: ${parsed.error.trim().slice(0, 160)}`;
    } else if (
      parsed.error &&
      typeof parsed.error === 'object' &&
      typeof parsed.error.message === 'string' &&
      parsed.error.message.trim()
    ) {
      errMsg = `HTTP ${status}: ${parsed.error.message.trim().slice(0, 160)}`;
    } else if (typeof parsed.message === 'string' && parsed.message.trim()) {
      errMsg = `HTTP ${status}: ${parsed.message.trim().slice(0, 160)}`;
    }
  } catch {
    if (text.trim()) {
      errMsg = `HTTP ${status}: ${text.trim().slice(0, 160)}`;
    }
  }
  return errMsg;
}

function buildProbeHeaders(
  channel: ProbeChannelSpec,
  key: string,
): Record<string, string> {
  const headers = buildUpstreamHeaders(
    {
      apiKey: key,
      authType: channel.authType || 'bearer',
      authHeaderName: channel.authHeaderName || '',
      extraHeaders: channel.extraHeaders ?? {},
      baseUrl: channel.baseUrl,
      providerPreset: channel.providerPreset,
      sourceType: channel.sourceType,
      protectionPolicy: channel.protectionPolicy,
    },
    'models',
  );
  headers.accept = 'application/json';
  return headers;
}

function parseMeter(raw: unknown): UsageWindowMeter | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  const percent = parseStrictFiniteNumber(obj.percent);
  if (percent === null) return null;
  const clampedRaw = Math.max(0, Math.min(100, percent));
  return {
    status: typeof obj.status === 'string' ? obj.status : 'ok',
    percent: Math.round(clampedRaw),
    resetsAt: typeof obj.resetsAt === 'string' ? obj.resetsAt : null,
    rawPercent: clampedRaw,
    precisionDecimals: detectDecimalPrecision(clampedRaw),
  };
}

export async function fetchOpenCodeGoUsage(
  channel: ProbeChannelSpec,
): Promise<ChannelQuotaSnapshot> {
  const fetchedAt = Date.now();
  const key = channel.apiKey.trim();
  if (!key) {
    return {
      source: 'opencode-go',
      rolling: null,
      weekly: null,
      monthly: null,
      balance: null,
      fetchedAt,
      error: '缺少 API Key',
    };
  }

  const url = buildOpenCodeUsageUrl(channel);
  const headers = buildProbeHeaders(channel, key);

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10_000);

  try {
    const resp = await upstreamRequest(url, {
      method: 'GET',
      headers,
      signal: controller.signal,
      allowPrivateNetwork: shouldAllowPrivateNetworkForChannel(
        undefined,
        channel,
      ),
      redirectMode: 'manual',
    });
    const text = await readResponseTextLimited(resp, 65_536);
    if (!resp.ok) {
      return {
        source: 'opencode-go',
        rolling: null,
        weekly: null,
        monthly: null,
        balance: null,
        fetchedAt,
        error: extractHttpError(resp.status, text),
      };
    }

    const json = JSON.parse(text) as { usage?: Record<string, unknown> };
    const usage = json?.usage;
    if (!usage || typeof usage !== 'object') {
      return {
        source: 'opencode-go',
        rolling: null,
        weekly: null,
        monthly: null,
        balance: null,
        fetchedAt,
        error: '返回格式不含 usage 字段',
      };
    }

    return {
      source: 'opencode-go',
      rolling: parseMeter(usage.rolling),
      weekly: parseMeter(usage.weekly),
      monthly: parseMeter(usage.monthly),
      balance: null,
      fetchedAt,
      error: '',
    };
  } catch (err) {
    return {
      source: 'opencode-go',
      rolling: null,
      weekly: null,
      monthly: null,
      balance: null,
      fetchedAt,
      error: err instanceof Error ? err.message : '拉取官方水位失败',
    };
  } finally {
    clearTimeout(timer);
  }
}

export async function fetchDeepSeekBalance(
  channel: ProbeChannelSpec,
): Promise<ChannelQuotaSnapshot> {
  const fetchedAt = Date.now();
  const key = channel.apiKey.trim();
  if (!key) {
    return {
      source: 'deepseek-balance',
      rolling: null,
      weekly: null,
      monthly: null,
      balance: null,
      fetchedAt,
      error: '缺少 API Key',
    };
  }

  const url = buildDeepSeekBalanceUrl(channel);
  const headers = buildProbeHeaders(channel, key);

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10_000);

  try {
    const resp = await upstreamRequest(url, {
      method: 'GET',
      headers,
      signal: controller.signal,
      allowPrivateNetwork: shouldAllowPrivateNetworkForChannel(
        undefined,
        channel,
      ),
      redirectMode: 'manual',
    });
    const text = await readResponseTextLimited(resp, 65_536);
    if (!resp.ok) {
      return {
        source: 'deepseek-balance',
        rolling: null,
        weekly: null,
        monthly: null,
        balance: null,
        fetchedAt,
        error: extractHttpError(resp.status, text),
      };
    }

    const json = JSON.parse(text) as {
      is_available?: boolean;
      balance_infos?: Array<{
        currency?: string;
        total_balance?: string | number;
      }>;
    };

    const infos = Array.isArray(json?.balance_infos) ? json.balance_infos : [];
    const validInfos = infos
      .map((item) => {
        const currencyRaw =
          typeof item?.currency === 'string'
            ? item.currency.trim().toUpperCase()
            : '';
        const val = parseStrictFiniteNumber(item?.total_balance);
        if (val === null) return null;
        return { currencyRaw, val };
      })
      .filter((x): x is { currencyRaw: string; val: number } => x !== null);

    const chosen =
      validInfos.find((x) => x.currencyRaw === 'CNY') ??
      validInfos.find((x) => x.currencyRaw === 'USD') ??
      validInfos[0];

    if (!chosen) {
      return {
        source: 'deepseek-balance',
        rolling: null,
        weekly: null,
        monthly: null,
        balance: null,
        fetchedAt,
        error: '返回格式不含有效 balance_infos 余额',
      };
    }

    const currency: BalanceMeter['currency'] =
      chosen.currencyRaw === 'USD' ? 'USD' : 'CNY';
    return {
      source: 'deepseek-balance',
      rolling: null,
      weekly: null,
      monthly: null,
      balance: {
        currency,
        total: null,
        used: null,
        remaining: round4(chosen.val),
        unlimited: false,
      },
      fetchedAt,
      error: '',
    };
  } catch (err) {
    return {
      source: 'deepseek-balance',
      rolling: null,
      weekly: null,
      monthly: null,
      balance: null,
      fetchedAt,
      error: err instanceof Error ? err.message : '拉取 DeepSeek 余额失败',
    };
  } finally {
    clearTimeout(timer);
  }
}

async function fetchJsonWithFallback(
  primaryUrl: string,
  fallbackUrl: string,
  headers: Record<string, string>,
  signal: AbortSignal,
  allowPrivateNetwork: boolean,
): Promise<
  { ok: true; data: Record<string, unknown> } | { ok: false; error: string }
> {
  let resp = await upstreamRequest(primaryUrl, {
    method: 'GET',
    headers,
    signal,
    allowPrivateNetwork,
    redirectMode: 'manual',
  });
  if (resp.status === 404 || resp.status === 405) {
    await resp.body?.cancel().catch(() => {});
    resp = await upstreamRequest(fallbackUrl, {
      method: 'GET',
      headers,
      signal,
      allowPrivateNetwork,
      redirectMode: 'manual',
    });
  }
  const text = await readResponseTextLimited(resp, 65_536);
  if (!resp.ok) {
    return { ok: false, error: extractHttpError(resp.status, text) };
  }
  try {
    const parsed = JSON.parse(text) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ok: false, error: '上游返回非 JSON 对象' };
    }
    return { ok: true, data: parsed as Record<string, unknown> };
  } catch {
    return { ok: false, error: '上游返回无法解析的 JSON' };
  }
}

export async function fetchOpenAiBillingUsage(
  channel: ProbeChannelSpec,
): Promise<ChannelQuotaSnapshot> {
  const fetchedAt = Date.now();
  const key = channel.apiKey.trim();
  if (!key) {
    return {
      source: 'openai-billing',
      rolling: null,
      weekly: null,
      monthly: null,
      balance: null,
      fetchedAt,
      error: '缺少 API Key',
    };
  }

  const root = normalizeOpenAiBillingRoot(channel.baseUrl);
  const headers = buildProbeHeaders(channel, key);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10_000);

  const allowPrivateNetwork = shouldAllowPrivateNetworkForChannel(
    undefined,
    channel,
  );

  try {
    const subRes = await fetchJsonWithFallback(
      `${root}/v1/dashboard/billing/subscription`,
      `${root}/dashboard/billing/subscription`,
      headers,
      controller.signal,
      allowPrivateNetwork,
    );
    if (!subRes.ok) {
      return {
        source: 'openai-billing',
        rolling: null,
        weekly: null,
        monthly: null,
        balance: null,
        fetchedAt,
        error: subRes.error,
      };
    }

    const sub = subRes.data;
    const hardLimitUsd =
      parseStrictFiniteNumber(sub.hard_limit_usd) ??
      parseStrictFiniteNumber(sub.system_hard_limit_usd);
    const unlimited =
      sub.unlimited_quota === true ||
      (hardLimitUsd !== null && hardLimitUsd >= 100_000_000);

    if (!unlimited && hardLimitUsd === null) {
      return {
        source: 'openai-billing',
        rolling: null,
        weekly: null,
        monthly: null,
        balance: null,
        fetchedAt,
        error: '订阅响应不含有效的 hard_limit_usd 字段',
      };
    }

    const startDate = new Date(fetchedAt - 90 * 86_400_000)
      .toISOString()
      .slice(0, 10);
    const endDate = new Date(fetchedAt + 86_400_000).toISOString().slice(0, 10);
    const qs = `start_date=${startDate}&end_date=${endDate}`;

    const usageRes = await fetchJsonWithFallback(
      `${root}/v1/dashboard/billing/usage?${qs}`,
      `${root}/dashboard/billing/usage?${qs}`,
      headers,
      controller.signal,
      allowPrivateNetwork,
    );

    let usedUsd: number | null = null;
    if (usageRes.ok) {
      const totalUsageCents = parseStrictFiniteNumber(usageRes.data.total_usage);
      if (totalUsageCents !== null) {
        usedUsd = round4(totalUsageCents / 100);
      } else if (!unlimited) {
        return {
          source: 'openai-billing',
          rolling: null,
          weekly: null,
          monthly: null,
          balance: null,
          fetchedAt,
          error: '用量响应不含有效的 total_usage 字段',
        };
      }
    } else if (!unlimited) {
      return {
        source: 'openai-billing',
        rolling: null,
        weekly: null,
        monthly: null,
        balance: null,
        fetchedAt,
        error: usageRes.error,
      };
    }

    const total = unlimited ? null : round4(hardLimitUsd!);
    const remaining = unlimited
      ? null
      : Math.max(0, round4(hardLimitUsd! - (usedUsd ?? 0)));

    return {
      source: 'openai-billing',
      rolling: null,
      weekly: null,
      monthly: null,
      balance: {
        currency: 'USD',
        total,
        used: usedUsd,
        remaining,
        unlimited,
      },
      fetchedAt,
      error: '',
    };
  } catch (err) {
    return {
      source: 'openai-billing',
      rolling: null,
      weekly: null,
      monthly: null,
      balance: null,
      fetchedAt,
      error: err instanceof Error ? err.message : '拉取上游余额失败',
    };
  } finally {
    clearTimeout(timer);
  }
}

export async function fetchNewApiTokenUsage(
  channel: ProbeChannelSpec,
): Promise<ChannelQuotaSnapshot> {
  const nativeRes = await tryFetchNewApiTokenEndpoint(channel);
  if (nativeRes.kind === 'ok' || nativeRes.kind === 'error') {
    return nativeRes.snapshot;
  }
  // Fallback to standard OpenAI-compatible billing endpoints (One-API / older relays)
  const billingSnap = await fetchOpenAiBillingUsage(channel);
  if (!billingSnap.error && billingSnap.balance) {
    return {
      ...billingSnap,
      source: 'new-api',
    };
  }
  return {
    ...billingSnap,
    source: 'new-api',
    error: billingSnap.error || nativeRes.error,
  };
}

export async function fetchSub2ApiUsage(
  channel: ProbeChannelSpec,
): Promise<ChannelQuotaSnapshot> {
  const nativeRes = await tryFetchSub2ApiUsageEndpoint(channel);
  if (nativeRes.kind === 'ok' || nativeRes.kind === 'error') {
    return nativeRes.snapshot;
  }
  // Fallback 1: OpenAI-compatible billing endpoints
  const billingSnap = await fetchOpenAiBillingUsage(channel);
  if (!billingSnap.error && billingSnap.balance) {
    return {
      ...billingSnap,
      source: 'sub2api',
    };
  }
  // Fallback 2: New-API native token usage endpoint
  const newApiRes = await tryFetchNewApiTokenEndpoint(channel);
  if (newApiRes.kind === 'ok') {
    return {
      ...newApiRes.snapshot,
      source: 'sub2api',
    };
  }
  return {
    ...billingSnap,
    source: 'sub2api',
    error: billingSnap.error || nativeRes.error,
  };
}

async function probeSingleKeyBySource(
  channel: ProbeChannelSpec,
  probeType: QuotaSnapshotSource,
): Promise<ChannelQuotaSnapshot> {
  if (probeType === 'opencode-go') {
    return fetchOpenCodeGoUsage(channel);
  }
  if (probeType === 'deepseek-balance') {
    return fetchDeepSeekBalance(channel);
  }
  if (probeType === 'new-api') {
    return fetchNewApiTokenUsage(channel);
  }
  if (probeType === 'sub2api') {
    return fetchSub2ApiUsage(channel);
  }
  return fetchOpenAiBillingUsage(channel);
}

export async function probeChannelQuotaOnce(
  channel: ProbeChannelSpec,
  probeType: QuotaSnapshotSource,
  usdToCnyRate = 7.2,
): Promise<{
  snapshot: ChannelQuotaSnapshot;
  depletedKeyIndices: Set<number>;
}> {
  const keys = getEffectiveChannelKeys(channel);
  if (keys.length <= 1) {
    const singleChannel: ProbeChannelSpec = {
      ...channel,
      apiKey: keys[0] ?? channel.apiKey,
      apiKeys: undefined,
    };
    const snapshot = await probeSingleKeyBySource(singleChannel, probeType);
    const depletedKeyIndices = new Set<number>();
    if (isSingleKeyDepleted(snapshot, snapshot.fetchedAt)) {
      depletedKeyIndices.add(0);
    }
    return { snapshot, depletedKeyIndices };
  }

  return probeMultiKeyQuotaPool({
    channel,
    keys,
    probeType,
    usdToCnyRate,
    probeSingleKey: probeSingleKeyBySource,
  });
}

export class UsagePoller {
  private timer: ReturnType<typeof setInterval> | null = null;
  private startupTimer: ReturnType<typeof setTimeout> | null = null;
  private started = false;
  private readonly lastTriggerAt = new Map<string, number>();
  private readonly inFlightByChannel = new Map<
    string,
    Promise<ChannelQuotaSnapshot | null>
  >();
  private magpiePlugins?: MagpiePluginManager;

  constructor(
    private readonly repo: FlashRepository,
    private readonly runtime: RuntimeState,
    private readonly notifier?: AlertNotifier,
    private readonly db?: FlashDatabase,
    magpiePlugins?: MagpiePluginManager,
  ) {
    this.magpiePlugins = magpiePlugins;
  }

  public setMagpiePlugins(magpiePlugins: MagpiePluginManager): void {
    this.magpiePlugins = magpiePlugins;
  }

  private isMagpieManagedChannel(channel: ChannelRecord): boolean {
    if (
      channel.providerPreset === 'magpie-plugin' ||
      channel.providerPreset === 'magpie-local'
    ) {
      return true;
    }
    return Boolean(this.magpiePlugins?.repo.getAccountByChannelId(channel.id));
  }

  private getUsdToCnyRate(): number {
    return this.db?.getSystemSettings().relayQuota?.usdToCnyRate ?? 7.2;
  }

  private async executeRefreshChannel(
    channel: ChannelRecord,
    probeType: QuotaSnapshotSource,
  ): Promise<ChannelQuotaSnapshot> {
    let snapshot: ChannelQuotaSnapshot;
    let depletedKeyIndices = new Set<number>();

    if (this.magpiePlugins && this.isMagpieManagedChannel(channel)) {
      const allowPrivateNetwork = shouldAllowPrivateNetworkForChannel(
        this.repo,
        channel,
      );
      const magpieSnap = await this.magpiePlugins
        .probeQuotaForChannel(channel.id, channel.baseUrl, {
          allowPrivateNetwork,
        })
        .catch(() => null);
      if (magpieSnap) {
        snapshot = magpieSnap;
      } else {
        snapshot = {
          source: probeType,
          fetchedAt: Date.now(),
          rolling: null,
          weekly: null,
          monthly: null,
          balance: null,
          error: '未获取到 Magpie 订阅配额（该插件可能未提供配额接口）',
        };
      }
    } else {
      const res = await probeChannelQuotaOnce(
        channel,
        probeType,
        this.getUsdToCnyRate(),
      );
      snapshot = res.snapshot;
      depletedKeyIndices = res.depletedKeyIndices;
    }

    const prev = this.runtime.getChannelQuota(channel.id);

    // Preserve last valid quota meters or balance on transient refresh errors
    // so proactive quota / low-balance guards do not drop protection during hiccups.
    const hasPrevData = Boolean(
      prev && (prev.rolling || prev.weekly || prev.monthly || prev.balance),
    );
    const merged: ChannelQuotaSnapshot =
      snapshot.error && prev && hasPrevData
        ? {
            source: prev.source,
            rolling: prev.rolling,
            weekly: prev.weekly,
            monthly: prev.monthly,
            balance: prev.balance,
            ...(prev.keyBalances ? { keyBalances: prev.keyBalances } : {}),
            fetchedAt: prev.fetchedAt,
            error: snapshot.error,
          }
        : snapshot;

    this.runtime.setChannelQuota(channel.id, merged);
    if (this.db) {
      try {
        recordQuotaSnapshotObservations({
          db: this.db,
          channel,
          snapshot,
          sampleOrigin: 'natural',
        });
      } catch {
        // Non-blocking raw observation persistence
      }
    }
    if (!snapshot.error || (snapshot.keyBalances && snapshot.keyBalances.length > 0)) {
      this.runtime.keyPool.setDepletedKeys(channel.id, depletedKeyIndices);
    }

    const guardEval = this.runtime.evaluateQuotaGuard(
      channel.id,
      channel.quotaGuardPercent,
      Date.now(),
      channel.lowBalanceGuardCny,
      this.getUsdToCnyRate(),
    );
    if (guardEval.guarded) {
      const isBalance = guardEval.triggerWindow === 'balance';
      this.notifier?.notify({
        event: 'quota_guard',
        title: isBalance
          ? `渠道触发低余额避让（${channel.name}）`
          : `渠道触发水位保护（${channel.name}）`,
        message: `${guardEval.reason}，流量已自动避峰切换至其他健康渠道`,
        dedupeKey: `quota_guard:${channel.id}:${guardEval.triggerWindow ?? 'any'}`,
        details: {
          channelId: channel.id,
          channelName: channel.name,
          triggerWindow: guardEval.triggerWindow,
          reason: guardEval.reason,
          resetsAt: guardEval.resetsAt,
        },
      });
    }

    return merged;
  }

  public async refreshChannel(
    channel: ChannelRecord,
    options?: { manual?: boolean },
  ): Promise<ChannelQuotaSnapshot | null> {
    const mode = options?.manual ? 'manual' : 'auto_poll';
    const probeType = resolveEffectiveQuotaProbeType(channel, mode);
    if (!probeType) {
      return null;
    }

    const existing = this.inFlightByChannel.get(channel.id);
    if (existing) {
      return existing;
    }

    this.lastTriggerAt.set(channel.id, Date.now());
    const task = this.executeRefreshChannel(channel, probeType).finally(() => {
      if (this.inFlightByChannel.get(channel.id) === task) {
        this.inFlightByChannel.delete(channel.id);
      }
    });
    this.inFlightByChannel.set(channel.id, task);
    return task;
  }

  public triggerAsyncRefresh(
    channel: ChannelRecord,
    minIntervalMs = 30_000,
  ): void {
    if (
      resolveEffectiveQuotaProbeType(channel, 'auto_poll') === null ||
      (getEffectiveChannelKeys(channel).length === 0 &&
        !this.isMagpieManagedChannel(channel))
    ) {
      return;
    }
    if (!this.started && minIntervalMs > 0) {
      return;
    }
    const now = Date.now();
    const prev = this.lastTriggerAt.get(channel.id) ?? 0;
    if (minIntervalMs > 0 && now - prev < minIntervalMs) return;
    this.lastTriggerAt.set(channel.id, now);
    void this.refreshChannel(channel).catch(() => {
      // Best-effort background refresh
    });
  }

  public forgetChannel(channelId: string): void {
    this.lastTriggerAt.delete(channelId);
    this.inFlightByChannel.delete(channelId);
  }

  public async refreshChannelsIfStale(
    channels: ChannelRecord[],
    minIntervalMs = 30_000,
  ): Promise<void> {
    const now = Date.now();
    const staleTargets: ChannelRecord[] = [];
    for (const ch of channels) {
      if (
        !ch.enabled ||
        ch.healthStatus === 'quarantined' ||
        (getEffectiveChannelKeys(ch).length === 0 &&
          !this.isMagpieManagedChannel(ch))
      )
        continue;
      if (resolveEffectiveQuotaProbeType(ch, 'auto_poll') === null) continue;

      const lastTriggered = this.lastTriggerAt.get(ch.id) ?? 0;
      const lastFetched = this.runtime.getChannelQuota(ch.id)?.fetchedAt ?? 0;
      const lastAt = Math.max(lastTriggered, lastFetched);
      if (minIntervalMs > 0 && lastAt > 0 && now - lastAt < minIntervalMs) {
        continue;
      }

      this.lastTriggerAt.set(ch.id, now);
      staleTargets.push(ch);
    }

    if (staleTargets.length === 0) return;
    await Promise.allSettled(staleTargets.map((ch) => this.refreshChannel(ch)));
  }

  public async refreshAllQuotaChannels(): Promise<void> {
    const channels = this.repo.listChannels();
    const now = Date.now();
    const targets = channels.filter(
      (ch) =>
        ch.enabled &&
        ch.healthStatus !== 'quarantined' &&
        (getEffectiveChannelKeys(ch).length > 0 ||
          this.isMagpieManagedChannel(ch)) &&
        resolveEffectiveQuotaProbeType(ch, 'auto_poll') !== null,
    );
    for (const ch of targets) {
      this.lastTriggerAt.set(ch.id, now);
    }
    await Promise.allSettled(targets.map((ch) => this.refreshChannel(ch)));
  }

  public async refreshAllOpenCodeChannels(): Promise<void> {
    return this.refreshAllQuotaChannels();
  }

  public start(intervalMs = 180_000): void {
    this.stop();
    this.started = true;
    this.startupTimer = setTimeout(() => {
      void this.refreshAllQuotaChannels();
    }, 1500);
    this.startupTimer.unref();

    this.timer = setInterval(() => {
      void this.refreshAllQuotaChannels();
    }, intervalMs);
    this.timer.unref();
  }

  public stop(): void {
    this.started = false;
    if (this.startupTimer) {
      clearTimeout(this.startupTimer);
      this.startupTimer = null;
    }
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }
}
