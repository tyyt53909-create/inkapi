import { maskApiKey } from '../db/crypto.js';
import type { ChannelRecord } from '../db/repositories.js';
import type {
  BalanceMeter,
  ChannelQuotaSnapshot,
  KeyBalanceEntry,
  QuotaSnapshotSource,
  UsageWindowMeter,
} from './runtime-state.js';
import { shouldAllowPrivateNetworkForChannel } from './ssrf.js';
import { buildUpstreamHeaders } from './upstream.js';
import { readResponseTextLimited, upstreamRequest } from './upstream-fetch.js';

export const NEW_API_QUOTA_PER_USD = 500_000;
const POOL_PROBE_CONCURRENCY = 4;

export type RelayProbeChannelSpec = Pick<
  ChannelRecord,
  | 'id'
  | 'providerPreset'
  | 'baseUrl'
  | 'apiKey'
  | 'authType'
  | 'authHeaderName'
  | 'extraHeaders'
> &
  Partial<
    Pick<
      ChannelRecord,
      | 'apiKeys'
      | 'sourceType'
      | 'protectionPolicy'
      | 'ownerMerchantId'
      | 'allowPrivateTarget'
    >
  >;

function round4(val: number): number {
  return Math.round(val * 10_000) / 10_000;
}

function parseFiniteNum(raw: unknown): number | null {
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

function normalizeEpochMs(raw: unknown): number | null {
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed || trimmed === '0') return null;
    const numeric = Number(trimmed);
    if (Number.isFinite(numeric) && numeric > 0) {
      return numeric < 1e12 ? Math.round(numeric * 1000) : Math.round(numeric);
    }
    const parsedDate = Date.parse(trimmed);
    return Number.isFinite(parsedDate) && parsedDate > 0 ? parsedDate : null;
  }
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    return raw < 1e12 ? Math.round(raw * 1000) : Math.round(raw);
  }
  return null;
}

function normalizeRootUrl(baseUrl: string): string {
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
  channel: RelayProbeChannelSpec,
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

function resolveCurrency(raw: unknown): 'USD' | 'CNY' {
  if (typeof raw !== 'string') return 'USD';
  const upper = raw.trim().toUpperCase();
  if (upper === 'CNY' || upper === 'RMB' || upper === '¥' || upper === '￥') {
    return 'CNY';
  }
  return 'USD';
}

function makeWindowMeter(
  used: number | null,
  limit: number | null,
  resetsAt: string | null = null,
): UsageWindowMeter | null {
  if (limit === null || limit <= 0 || used === null || used < 0) {
    return null;
  }
  const rawPct = Math.max(0, Math.min(100, (used / limit) * 100));
  const pct = Math.round(rawPct);
  return {
    status: pct >= 100 ? 'limit_reached' : 'ok',
    percent: pct,
    resetsAt,
    rawPercent: Math.round(rawPct * 10_000) / 10_000,
    precisionDecimals: 2,
    rawUsedAmount: used,
    rawLimitAmount: limit,
    rawUnit: 'USD',
  };
}

function asObject(val: unknown): Record<string, unknown> | null {
  if (!val || typeof val !== 'object' || Array.isArray(val)) return null;
  return val as Record<string, unknown>;
}

/**
 * Probes New-API / One-API native `GET /api/usage/token` endpoint.
 * Returns `{ notSupported: true }` on HTTP 404/405 so callers can fall back to
 * OpenAI-compatible `/v1/dashboard/billing/subscription`.
 */
export async function tryFetchNewApiTokenEndpoint(
  channel: RelayProbeChannelSpec,
): Promise<
  | { kind: 'ok'; snapshot: ChannelQuotaSnapshot }
  | { kind: 'not_supported'; error: string }
  | { kind: 'error'; snapshot: ChannelQuotaSnapshot }
> {
  const fetchedAt = Date.now();
  const key = channel.apiKey.trim();
  if (!key) {
    return {
      kind: 'error',
      snapshot: {
        source: 'new-api',
        rolling: null,
        weekly: null,
        monthly: null,
        balance: null,
        fetchedAt,
        error: '缺少 API Key',
      },
    };
  }

  const root = normalizeRootUrl(channel.baseUrl);
  const url = `${root}/api/usage/token`;
  const headers = buildProbeHeaders(channel, key);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10_000);
  const allowPrivateNetwork = shouldAllowPrivateNetworkForChannel(
    undefined,
    channel,
  );

  try {
    const resp = await upstreamRequest(url, {
      method: 'GET',
      headers,
      signal: controller.signal,
      allowPrivateNetwork,
      redirectMode: 'manual',
    });
    const text = await readResponseTextLimited(resp, 65_536);
    if (resp.status === 404 || resp.status === 405) {
      return {
        kind: 'not_supported',
        error: extractHttpError(resp.status, text),
      };
    }
    if (!resp.ok) {
      return {
        kind: 'error',
        snapshot: {
          source: 'new-api',
          rolling: null,
          weekly: null,
          monthly: null,
          balance: null,
          fetchedAt,
          error: extractHttpError(resp.status, text),
        },
      };
    }

    let parsedRaw: unknown;
    try {
      parsedRaw = JSON.parse(text);
    } catch {
      return {
        kind: 'error',
        snapshot: {
          source: 'new-api',
          rolling: null,
          weekly: null,
          monthly: null,
          balance: null,
          fetchedAt,
          error: 'New-API 余额接口返回非 JSON 内容',
        },
      };
    }

    const rootObj = asObject(parsedRaw);
    if (!rootObj) {
      return {
        kind: 'error',
        snapshot: {
          source: 'new-api',
          rolling: null,
          weekly: null,
          monthly: null,
          balance: null,
          fetchedAt,
          error: 'New-API 余额接口返回格式无效',
        },
      };
    }

    if (rootObj.code === false || rootObj.success === false) {
      const msg =
        typeof rootObj.message === 'string' && rootObj.message.trim()
          ? rootObj.message.trim().slice(0, 160)
          : 'New-API 令牌余额查询失败';
      return {
        kind: 'error',
        snapshot: {
          source: 'new-api',
          rolling: null,
          weekly: null,
          monthly: null,
          balance: null,
          fetchedAt,
          error: msg,
        },
      };
    }

    const payload = asObject(rootObj.data) ?? rootObj;
    const unlimited = payload.unlimited_quota === true;
    const grantedPts = parseFiniteNum(payload.total_granted);
    const usedPts = parseFiniteNum(payload.total_used);
    const availPts = parseFiniteNum(payload.total_available);
    const expiresAt = normalizeEpochMs(
      payload.expires_at ?? payload.expired_time,
    );
    const planName =
      typeof payload.name === 'string' && payload.name.trim()
        ? payload.name.trim().slice(0, 64)
        : null;

    if (!unlimited && grantedPts === null && availPts === null) {
      return {
        kind: 'not_supported',
        error: '返回内容不含 New-API total_available/total_granted 字段',
      };
    }

    const totalUsd =
      unlimited
        ? null
        : grantedPts !== null
          ? round4(grantedPts / NEW_API_QUOTA_PER_USD)
          : availPts !== null && usedPts !== null
            ? round4((availPts + usedPts) / NEW_API_QUOTA_PER_USD)
            : null;
    const usedUsd =
      usedPts !== null ? round4(Math.max(0, usedPts) / NEW_API_QUOTA_PER_USD) : null;
    const remainingUsd = unlimited
      ? null
      : availPts !== null
        ? round4(Math.max(0, availPts) / NEW_API_QUOTA_PER_USD)
        : totalUsd !== null && usedUsd !== null
          ? round4(Math.max(0, totalUsd - usedUsd))
          : null;

    const balance: BalanceMeter = {
      currency: 'USD',
      total: totalUsd,
      used: usedUsd,
      remaining: remainingUsd,
      unlimited,
      ...(expiresAt ? { expiresAt } : {}),
      ...(planName ? { planName } : {}),
    };

    return {
      kind: 'ok',
      snapshot: {
        source: 'new-api',
        rolling: null,
        weekly: null,
        monthly: null,
        balance,
        fetchedAt,
        error: '',
      },
    };
  } catch (err) {
    return {
      kind: 'error',
      snapshot: {
        source: 'new-api',
        rolling: null,
        weekly: null,
        monthly: null,
        balance: null,
        fetchedAt,
        error: err instanceof Error ? err.message : '拉取 New-API 令牌余额失败',
      },
    };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Probes Sub2API `GET /v1/usage` (with `/usage` fallback on 404/405).
 * Supports both balance/quota payloads and subscription window payloads.
 */
export async function tryFetchSub2ApiUsageEndpoint(
  channel: RelayProbeChannelSpec,
): Promise<
  | { kind: 'ok'; snapshot: ChannelQuotaSnapshot }
  | { kind: 'not_supported'; error: string }
  | { kind: 'error'; snapshot: ChannelQuotaSnapshot }
> {
  const fetchedAt = Date.now();
  const key = channel.apiKey.trim();
  if (!key) {
    return {
      kind: 'error',
      snapshot: {
        source: 'sub2api',
        rolling: null,
        weekly: null,
        monthly: null,
        balance: null,
        fetchedAt,
        error: '缺少 API Key',
      },
    };
  }

  const root = normalizeRootUrl(channel.baseUrl);
  const headers = buildProbeHeaders(channel, key);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10_000);
  const allowPrivateNetwork = shouldAllowPrivateNetworkForChannel(
    undefined,
    channel,
  );

  try {
    let resp = await upstreamRequest(`${root}/v1/usage`, {
      method: 'GET',
      headers,
      signal: controller.signal,
      allowPrivateNetwork,
      redirectMode: 'manual',
    });
    if (resp.status === 404 || resp.status === 405) {
      await resp.body?.cancel().catch(() => {});
      resp = await upstreamRequest(`${root}/usage`, {
        method: 'GET',
        headers,
        signal: controller.signal,
        allowPrivateNetwork,
        redirectMode: 'manual',
      });
    }

    const text = await readResponseTextLimited(resp, 65_536);
    if (resp.status === 404 || resp.status === 405) {
      return {
        kind: 'not_supported',
        error: extractHttpError(resp.status, text),
      };
    }
    if (!resp.ok) {
      return {
        kind: 'error',
        snapshot: {
          source: 'sub2api',
          rolling: null,
          weekly: null,
          monthly: null,
          balance: null,
          fetchedAt,
          error: extractHttpError(resp.status, text),
        },
      };
    }

    let parsedRaw: unknown;
    try {
      parsedRaw = JSON.parse(text);
    } catch {
      return {
        kind: 'error',
        snapshot: {
          source: 'sub2api',
          rolling: null,
          weekly: null,
          monthly: null,
          balance: null,
          fetchedAt,
          error: 'Sub2API 额度接口返回非 JSON 内容',
        },
      };
    }

    const rootObj = asObject(parsedRaw);
    if (!rootObj) {
      return {
        kind: 'not_supported',
        error: 'Sub2API 额度接口返回非对象 JSON',
      };
    }

    const data = asObject(rootObj.data) ?? rootObj;
    const quotaObj = asObject(data.quota);
    const subObj = asObject(data.subscription);
    const walletObj = asObject(data.wallet);
    const rateLimits = asObject(data.rate_limits ?? data.rateLimits);

    const currency = resolveCurrency(
      data.unit ?? data.currency ?? quotaObj?.unit ?? quotaObj?.currency ?? walletObj?.currency,
    );
    const planNameRaw =
      data.planName ??
      data.plan_name ??
      subObj?.planName ??
      subObj?.plan_name ??
      subObj?.name;
    const planName =
      typeof planNameRaw === 'string' && planNameRaw.trim()
        ? planNameRaw.trim().slice(0, 64)
        : null;
    const expiresAt = normalizeEpochMs(
      data.expires_at ??
        data.expiresAt ??
        subObj?.expires_at ??
        subObj?.expiresAt,
    );

    const unlimited = Boolean(
      data.unlimited === true ||
        data.unlimited_quota === true ||
        quotaObj?.unlimited === true ||
        quotaObj?.unlimited_quota === true,
    );

    // Subscription window limits (daily -> rolling, weekly -> weekly, monthly -> monthly)
    const dailyLimit = parseFiniteNum(
      subObj?.daily_limit_usd ??
        subObj?.dailyLimitUsd ??
        data.daily_limit_usd ??
        data.dailyLimitUsd,
    );
    const dailyUsed = parseFiniteNum(
      subObj?.daily_usage_usd ??
        subObj?.dailyUsageUsd ??
        data.daily_usage_usd ??
        data.dailyUsageUsd,
    );
    const weeklyLimit = parseFiniteNum(
      subObj?.weekly_limit_usd ??
        subObj?.weeklyLimitUsd ??
        data.weekly_limit_usd ??
        data.weeklyLimitUsd,
    );
    const weeklyUsed = parseFiniteNum(
      subObj?.weekly_usage_usd ??
        subObj?.weeklyUsageUsd ??
        data.weekly_usage_usd ??
        data.weeklyUsageUsd,
    );
    const monthlyLimit = parseFiniteNum(
      subObj?.monthly_limit_usd ??
        subObj?.monthlyLimitUsd ??
        data.monthly_limit_usd ??
        data.monthlyLimitUsd,
    );
    const monthlyUsed = parseFiniteNum(
      subObj?.monthly_usage_usd ??
        subObj?.monthlyUsageUsd ??
        data.monthly_usage_usd ??
        data.monthlyUsageUsd,
    );

    const rollingWindow =
      makeWindowMeter(dailyUsed, dailyLimit) ??
      (() => {
        const r5h = asObject(rateLimits?.rolling_5h ?? rateLimits?.['5h']);
        const pct = parseFiniteNum(r5h?.percent);
        return pct !== null
          ? {
              status: pct >= 100 ? 'limit_reached' : 'ok',
              percent: Math.max(0, Math.min(100, Math.round(pct))),
              resetsAt: typeof r5h?.resetsAt === 'string' ? r5h.resetsAt : null,
            }
          : null;
      })();
    const weeklyWindow = makeWindowMeter(weeklyUsed, weeklyLimit);
    const monthlyWindow = makeWindowMeter(monthlyUsed, monthlyLimit);

    let remaining = parseFiniteNum(
      data.remaining ??
        data.remain_balance ??
        data.remaining_usd ??
        data.remainingUsd ??
        data.remaining_balance ??
        data.balance ??
        quotaObj?.remaining ??
        quotaObj?.remain ??
        walletObj?.balance ??
        walletObj?.remaining,
    );
    let total = parseFiniteNum(
      data.total ??
        data.total_quota ??
        data.total_usd ??
        data.limit ??
        data.hard_limit_usd ??
        quotaObj?.total ??
        quotaObj?.limit ??
        walletObj?.total,
    );
    let used = parseFiniteNum(
      data.used ??
        data.used_balance ??
        data.used_usd ??
        data.usedUsd ??
        data.total_used ??
        quotaObj?.used ??
        walletObj?.used,
    );

    // Derive balance from subscription windows if explicit balance fields are absent
    if (remaining === null && total === null && !unlimited) {
      if (monthlyLimit !== null && monthlyLimit > 0) {
        total = monthlyLimit;
        used = monthlyUsed ?? 0;
        remaining = Math.max(0, monthlyLimit - used);
      } else if (weeklyLimit !== null && weeklyLimit > 0) {
        total = weeklyLimit;
        used = weeklyUsed ?? 0;
        remaining = Math.max(0, weeklyLimit - used);
      } else if (dailyLimit !== null && dailyLimit > 0) {
        total = dailyLimit;
        used = dailyUsed ?? 0;
        remaining = Math.max(0, dailyLimit - used);
      }
    }

    if (!unlimited) {
      if (remaining === null && total !== null && used !== null) {
        remaining = Math.max(0, total - used);
      }
      if (total === null && remaining !== null && used !== null) {
        total = remaining + used;
      }
      if (used === null && total !== null && remaining !== null) {
        used = Math.max(0, total - remaining);
      }
    }

    const hasBalance =
      unlimited || remaining !== null || total !== null;
    const hasWindow = Boolean(rollingWindow || weeklyWindow || monthlyWindow);
    if (!hasBalance && !hasWindow) {
      return {
        kind: 'not_supported',
        error: 'Sub2API 返回结构不含已知余额或额度窗口字段',
      };
    }

    const balance: BalanceMeter | null = hasBalance
      ? {
          currency,
          total: unlimited || total === null ? null : round4(total),
          used: used === null ? null : round4(Math.max(0, used)),
          remaining:
            unlimited || remaining === null
              ? null
              : round4(Math.max(0, remaining)),
          unlimited,
          ...(expiresAt ? { expiresAt } : {}),
          ...(planName ? { planName } : {}),
        }
      : null;

    return {
      kind: 'ok',
      snapshot: {
        source: 'sub2api',
        rolling: rollingWindow,
        weekly: weeklyWindow,
        monthly: monthlyWindow,
        balance,
        fetchedAt,
        error: '',
      },
    };
  } catch (err) {
    return {
      kind: 'error',
      snapshot: {
        source: 'sub2api',
        rolling: null,
        weekly: null,
        monthly: null,
        balance: null,
        fetchedAt,
        error: err instanceof Error ? err.message : '拉取 Sub2API 额度失败',
      },
    };
  } finally {
    clearTimeout(timer);
  }
}

function mergeWindowMeters(
  meters: Array<UsageWindowMeter | null>,
): UsageWindowMeter | null {
  const valid = meters.filter((m): m is UsageWindowMeter => m !== null);
  if (valid.length === 0) return null;
  // For a multi-key pool, remaining headroom is governed by the least-utilized key
  let best = valid[0]!;
  for (let i = 1; i < valid.length; i += 1) {
    if (valid[i]!.percent < best.percent) {
      best = valid[i]!;
    }
  }
  return best;
}

export function isSingleKeyDepleted(
  snapshot: ChannelQuotaSnapshot,
  nowMs = Date.now(),
): boolean {
  if (snapshot.error) return false;
  const bal = snapshot.balance;
  if (!bal) return false;
  if (bal.expiresAt && bal.expiresAt > 0 && bal.expiresAt <= nowMs) {
    return true;
  }
  if (!bal.unlimited && bal.remaining !== null && bal.remaining <= 0) {
    return true;
  }
  return false;
}

/**
 * Probes every key in a multi-key pool with bounded concurrency, aggregates
 * channel-level remaining/total/used balance and window meters, and returns
 * masked per-key balance breakdown + depleted key indices.
 */
export async function probeMultiKeyQuotaPool(params: {
  channel: RelayProbeChannelSpec;
  keys: readonly string[];
  probeType: QuotaSnapshotSource;
  usdToCnyRate: number;
  probeSingleKey: (
    singleChannel: RelayProbeChannelSpec,
    probeType: QuotaSnapshotSource,
  ) => Promise<ChannelQuotaSnapshot>;
}): Promise<{
  snapshot: ChannelQuotaSnapshot;
  depletedKeyIndices: Set<number>;
}> {
  const fetchedAt = Date.now();
  const { channel, keys, probeType, usdToCnyRate, probeSingleKey } = params;
  const safeRate =
    Number.isFinite(usdToCnyRate) && usdToCnyRate > 0 ? usdToCnyRate : 7.2;

  const perKeySnapshots = new Array<ChannelQuotaSnapshot>(keys.length);
  let cursor = 0;

  const workerCount = Math.min(POOL_PROBE_CONCURRENCY, Math.max(1, keys.length));
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (cursor < keys.length) {
        const idx = cursor;
        cursor += 1;
        const singleKey = keys[idx] ?? '';
        const singleChannel: RelayProbeChannelSpec = {
          ...channel,
          apiKey: singleKey,
          apiKeys: undefined,
        };
        perKeySnapshots[idx] = await probeSingleKey(singleChannel, probeType);
      }
    }),
  );

  const keyBalances: KeyBalanceEntry[] = [];
  const depletedKeyIndices = new Set<number>();

  let successCount = 0;
  let firstError = '';
  let anyUnlimited = false;
  let allSucceededUnlimited = true;
  let anyCny = false;
  let anyUsd = false;

  for (let i = 0; i < keys.length; i += 1) {
    const snap = perKeySnapshots[i]!;
    const maskedKey = maskApiKey(keys[i] ?? '');
    const depleted = isSingleKeyDepleted(snap, fetchedAt);
    if (depleted) {
      depletedKeyIndices.add(i);
    }

    if (snap.error && !snap.balance) {
      if (!firstError) firstError = snap.error;
      keyBalances.push({
        keyIndex: i,
        maskedKey,
        currency: 'USD',
        total: null,
        used: null,
        remaining: null,
        unlimited: false,
        depleted: false,
        error: snap.error,
      });
      continue;
    }

    successCount += 1;
    const bal = snap.balance;
    if (bal) {
      if (bal.currency === 'CNY') anyCny = true;
      else anyUsd = true;
      if (bal.unlimited && !depleted) {
        anyUnlimited = true;
      } else {
        allSucceededUnlimited = false;
      }
      keyBalances.push({
        keyIndex: i,
        maskedKey,
        currency: bal.currency,
        total: bal.total,
        used: bal.used,
        remaining: bal.remaining,
        unlimited: bal.unlimited,
        ...(bal.expiresAt ? { expiresAt: bal.expiresAt } : {}),
        ...(bal.planName ? { planName: bal.planName } : {}),
        depleted,
        error: snap.error || '',
      });
    } else {
      allSucceededUnlimited = false;
      keyBalances.push({
        keyIndex: i,
        maskedKey,
        currency: 'USD',
        total: null,
        used: null,
        remaining: null,
        unlimited: false,
        depleted: false,
        error: snap.error || '',
      });
    }
  }

  const targetCurrency: 'USD' | 'CNY' =
    anyCny && !anyUsd ? 'CNY' : 'USD';
  const toTarget = (amount: number, from: 'USD' | 'CNY'): number => {
    if (from === targetCurrency) return amount;
    return targetCurrency === 'USD' ? amount / safeRate : amount * safeRate;
  };

  let sumRemaining = 0;
  let hasAnyRemaining = false;
  let sumTotal = 0;
  let hasAnyTotal = false;
  let sumUsed = 0;
  let hasAnyUsed = false;

  for (const entry of keyBalances) {
    if (entry.error && entry.remaining === null && !entry.unlimited) continue;
    // Skip expired keys from remaining headroom sum
    const isExpired = Boolean(entry.expiresAt && entry.expiresAt <= fetchedAt);
    if (!entry.unlimited) {
      if (entry.remaining !== null) {
        hasAnyRemaining = true;
        if (!isExpired) {
          sumRemaining += toTarget(Math.max(0, entry.remaining), entry.currency);
        }
      }
      if (entry.total !== null) {
        hasAnyTotal = true;
        sumTotal += toTarget(Math.max(0, entry.total), entry.currency);
      }
    }
    if (entry.used !== null) {
      hasAnyUsed = true;
      sumUsed += toTarget(Math.max(0, entry.used), entry.currency);
    }
  }

  const aggregatedBalance: BalanceMeter | null =
    successCount === 0
      ? null
      : anyUnlimited && allSucceededUnlimited
        ? {
            currency: targetCurrency,
            total: null,
            used: hasAnyUsed ? round4(sumUsed) : null,
            remaining: null,
            unlimited: true,
          }
        : anyUnlimited
          ? {
              currency: targetCurrency,
              total: hasAnyTotal ? round4(sumTotal) : null,
              used: hasAnyUsed ? round4(sumUsed) : null,
              remaining: hasAnyRemaining ? round4(sumRemaining) : null,
              unlimited: true,
            }
          : hasAnyRemaining || hasAnyTotal
            ? {
                currency: targetCurrency,
                total: hasAnyTotal ? round4(sumTotal) : null,
                used: hasAnyUsed ? round4(sumUsed) : null,
                remaining: hasAnyRemaining ? round4(sumRemaining) : null,
                unlimited: false,
              }
            : null;

  const rolling = mergeWindowMeters(perKeySnapshots.map((s) => s.rolling));
  const weekly = mergeWindowMeters(perKeySnapshots.map((s) => s.weekly));
  const monthly = mergeWindowMeters(perKeySnapshots.map((s) => s.monthly));

  return {
    snapshot: {
      source: probeType,
      rolling,
      weekly,
      monthly,
      balance: aggregatedBalance,
      keyBalances,
      fetchedAt,
      error: successCount === 0 ? firstError || '池内所有 Key 余额探测均失败' : '',
    },
    depletedKeyIndices,
  };
}
