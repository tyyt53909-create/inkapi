export type SubscriptionBanLevel =
  | 'none'
  | 'transient_limit'
  | 'risk_probation'
  | 'quarantined';

export interface BanClassification {
  level: SubscriptionBanLevel;
  code: string;
  reason: string;
  recommendedCooldownMs?: number;
}

const MAX_INSPECT_CHARS = 4096;
const RISK_PROBATION_COOLDOWN_MS = 60 * 60_000;
const DEFAULT_OUTAGE_WINDOW_MS = 5 * 60_000;
const OUTAGE_FALLBACK_COOLDOWN_MS = 15 * 60_000;
const DEFAULT_RISK_STRIKE_WINDOW_MS = 15 * 60_000;
const MAX_STORED_STRIKES_PER_CHANNEL = 32;
const MAX_TRACKED_GROUPS = 512;
const MAX_TRACKED_CHANNELS = 2048;

const EXPLICIT_BAN_RULES: ReadonlyArray<{
  code: string;
  reason: string;
  patterns: readonly string[];
}> = [
  {
    code: 'account_deactivated',
    reason: '订阅账号已停用 (account_deactivated)',
    patterns: ['account_deactivated', 'account deactivated'],
  },
  {
    code: 'account_suspended',
    reason: '订阅账号已被暂停或封禁 (account_suspended)',
    patterns: ['account_suspended', 'account has been suspended', 'account suspended'],
  },
  {
    code: 'organization_disabled',
    reason: '所属组织已被禁用 (organization_disabled)',
    patterns: ['organization_disabled', 'organization has been disabled', 'organization disabled'],
  },
  {
    code: 'user_banned',
    reason: '订阅账号已被封禁 (user_banned)',
    patterns: ['user_banned', 'account is banned', 'user is banned'],
  },
  {
    code: 'tos_violation',
    reason: '触发上游服务条款封禁 (terms_of_service)',
    patterns: [
      'violating our terms',
      'violation of our terms',
      'terms of service violation',
      'violated our terms',
    ],
  },
  {
    code: 'access_terminated',
    reason: '订阅访问权限已被终止 (access_terminated)',
    patterns: [
      'account has been disabled due to',
      'organization has been disabled due to',
      'access has been disabled due to',
      'disabled due to a violation',
      'access_terminated',
    ],
  },
];

const EXPLICIT_BAN_RULE_BY_CODE = new Map(EXPLICIT_BAN_RULES.map((r) => [r.code, r]));

const CLIENT_VALIDATION_ERROR_CODES = new Set([
  'invalid_request_error',
  'context_length_exceeded',
  'invalid_value',
  'invalid_parameter',
  'missing_required_parameter',
  'content_policy_violation',
  'moderation',
  'bad_request',
  'model_not_found',
]);

const INVALID_REQUEST_TYPE_RE = /"type"\s*:\s*"invalid_request_error"/i;

const AUTH_REVOKED_RULES: ReadonlyArray<{
  code: string;
  reason: string;
  patterns: readonly string[];
}> = [
  {
    code: 'oauth_token_expired',
    reason: 'OAuth 订阅令牌已过期 (HTTP 401)',
    patterns: ['oauth_token_expired'],
  },
  {
    code: 'token_revoked',
    reason: '上游订阅凭证已被吊销 (HTTP 401)',
    patterns: [
      'token_revoked',
      'key_revoked',
      'revoked key',
      'key has been revoked',
      'token has been revoked',
      'access_revoked',
      'access revoked',
      'credential revoked',
      'api key revoked',
    ],
  },
  {
    code: 'invalid_api_key',
    reason: '上游凭证无效或鉴权失败 (HTTP 401)',
    patterns: [
      'invalid_api_key',
      'authentication_error',
      'invalid x-api-key',
      'invalid bearer token',
      'api key not valid',
    ],
  },
];

const BILLING_EXPIRED_RULES: ReadonlyArray<{
  code: string;
  reason: string;
  patterns: readonly string[];
}> = [
  {
    code: 'subscription_expired',
    reason: '订阅套餐已到期或失效 (HTTP 402)',
    patterns: ['subscription_expired', 'subscription expired', 'plan expired', 'plan_expired'],
  },
  {
    code: 'billing_hard_limit',
    reason: '触发账单硬上限或欠费冻结 (HTTP 402)',
    patterns: ['billing_hard_limit', 'billing hard limit', 'delinquent'],
  },
  {
    code: 'insufficient_quota',
    reason: '订阅额度已耗尽 (HTTP 402)',
    patterns: ['insufficient_quota', 'insufficient quota'],
  },
  {
    code: 'payment_required',
    reason: '需要续费或支付以恢复访问 (HTTP 402)',
    patterns: ['payment_required', 'payment required'],
  },
];

const WAF_HTML_MARKERS = ['<!doctype html', '<html'] as const;
const WAF_CHALLENGE_MARKERS = [
  'just a moment',
  'cf-chl',
  'cloudflare',
  'attention required',
  'captcha',
  'challenge-platform',
] as const;

const RISK_PROBATION_PATTERNS = [
  'unusual_activity',
  'unusual activity',
  'verification_required',
  'verification required',
  'suspicious_activity',
  'suspicious activity',
  'automated_requests',
  'automated requests',
] as const;

const TRANSIENT_5XX_CODES = new Set([500, 502, 503, 504, 529]);

function getHeaderCaseInsensitive(
  headers: Headers | Record<string, string | undefined> | undefined,
  name: string,
): string {
  if (!headers) return '';
  if (typeof Headers !== 'undefined' && headers instanceof Headers) {
    return headers.get(name)?.trim() ?? '';
  }
  const target = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === target && typeof value === 'string') {
      return value.trim();
    }
  }
  return '';
}

function matchesAny(haystack: string, needles: readonly string[]): boolean {
  for (const needle of needles) {
    if (haystack.includes(needle)) {
      return true;
    }
  }
  return false;
}

interface ParsedErrorEnvelope {
  parsedJson: boolean;
  type: string;
  code: string;
  param: string;
  message: string;
}

function parseErrorEnvelope(rawSlice: string): ParsedErrorEnvelope {
  const trimmed = rawSlice.trimStart();
  if (!trimmed.startsWith('{')) {
    return { parsedJson: false, type: '', code: '', param: '', message: '' };
  }
  try {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { parsedJson: false, type: '', code: '', param: '', message: '' };
    }
    const errObj =
      parsed.error && typeof parsed.error === 'object' && !Array.isArray(parsed.error)
        ? (parsed.error as Record<string, unknown>)
        : parsed;
    return {
      parsedJson: true,
      type: typeof errObj.type === 'string' ? errObj.type.trim().toLowerCase() : '',
      code: typeof errObj.code === 'string' ? errObj.code.trim().toLowerCase() : '',
      param: typeof errObj.param === 'string' ? errObj.param.trim().toLowerCase() : '',
      message: typeof errObj.message === 'string' ? errObj.message.toLowerCase() : '',
    };
  } catch {
    return { parsedJson: false, type: '', code: '', param: '', message: '' };
  }
}

/**
 * Classifies an upstream error response from a `subscription_relay` channel
 * into L3 (`quarantined`), L2 (`risk_probation`), L1 (`transient_limit`), or `none`.
 *
 * Only inspects the first 4096 characters of `bodyText` to guarantee bounded CPU
 * on large HTML or JSON error payloads.
 */
export function classifySubscriptionError(input: {
  statusCode: number;
  bodyText: string;
  headers?: Headers | Record<string, string | undefined>;
}): BanClassification {
  const { statusCode, headers } = input;
  const rawSlice = (input.bodyText ?? '').slice(0, MAX_INSPECT_CHARS);
  const lower = rawSlice.toLowerCase();
  const shouldParseEnvelope =
    statusCode === 400 ||
    statusCode === 401 ||
    statusCode === 402 ||
    statusCode === 403;
  const envelope = shouldParseEnvelope
    ? parseErrorEnvelope(rawSlice)
    : { parsedJson: false, code: '', type: '', message: '', param: '' };
  const structuredScanText = envelope.parsedJson
    ? [envelope.code, envelope.type, envelope.message].filter(Boolean).join(' ')
    : lower;

  // L3 explicit ban/deactivation matching (403, 401, or strictly-gated 400).
  // For 400, normal client validation errors (`invalid_request_error`, `param`,
  // `context_length_exceeded`, etc.) MUST NOT trigger L3 even if echoed user prompt
  // text happens to contain words like "banned" or "account is banned".
  if (statusCode === 403 || statusCode === 400 || statusCode === 401) {
    const structuredBanRule =
      EXPLICIT_BAN_RULE_BY_CODE.get(envelope.code) ??
      EXPLICIT_BAN_RULE_BY_CODE.get(envelope.type);
    if (structuredBanRule) {
      return {
        level: 'quarantined',
        code: structuredBanRule.code,
        reason: structuredBanRule.reason,
      };
    }

    const isClientValidation400 =
      statusCode === 400 &&
      (envelope.type === 'invalid_request_error' ||
        envelope.param !== '' ||
        CLIENT_VALIDATION_ERROR_CODES.has(envelope.code) ||
        (!envelope.parsedJson && INVALID_REQUEST_TYPE_RE.test(lower)));

    if (!isClientValidation400) {
      const scanText =
        statusCode === 400 && envelope.parsedJson
          ? envelope.message
          : structuredScanText;
      if (scanText) {
        for (const rule of EXPLICIT_BAN_RULES) {
          if (matchesAny(scanText, rule.patterns)) {
            return {
              level: 'quarantined',
              code: rule.code,
              reason: rule.reason,
            };
          }
        }
      }
    }
  }

  // L3: 401 auth/revocation errors
  if (statusCode === 401 && structuredScanText) {
    for (const rule of AUTH_REVOKED_RULES) {
      if (matchesAny(structuredScanText, rule.patterns)) {
        return {
          level: 'quarantined',
          code: rule.code,
          reason: rule.reason,
        };
      }
    }
  }

  // L3: 402 subscription expired / billing failure
  if (statusCode === 402 && structuredScanText) {
    for (const rule of BILLING_EXPIRED_RULES) {
      if (matchesAny(structuredScanText, rule.patterns)) {
        return {
          level: 'quarantined',
          code: rule.code,
          reason: rule.reason,
        };
      }
    }
  }

  // L2: 403 HTML/WAF challenge (Cloudflare, captcha, Turnstile)
  if (statusCode === 403) {
    const contentType = getHeaderCaseInsensitive(headers, 'content-type').toLowerCase();
    const cfMitigated = getHeaderCaseInsensitive(headers, 'cf-mitigated').toLowerCase();
    const isHtmlPayload =
      matchesAny(lower, WAF_HTML_MARKERS) || contentType.includes('text/html');
    const isChallenge =
      cfMitigated.includes('challenge') ||
      (isHtmlPayload && matchesAny(lower, WAF_CHALLENGE_MARKERS));
    if (isChallenge) {
      return {
        level: 'risk_probation',
        code: 'waf_challenge',
        reason: '触发上游 WAF / Cloudflare 人机校验 (HTTP 403)',
        recommendedCooldownMs: RISK_PROBATION_COOLDOWN_MS,
      };
    }
  }

  // L2: 403 / 429 unusual activity or verification prompt (checked before L1 429)
  if ((statusCode === 403 || statusCode === 429) && matchesAny(lower, RISK_PROBATION_PATTERNS)) {
    return {
      level: 'risk_probation',
      code: 'unusual_activity',
      reason: `上游触发异常活动或风控校验 (HTTP ${statusCode})`,
      recommendedCooldownMs: RISK_PROBATION_COOLDOWN_MS,
    };
  }

  // L1: Transient rate limits & 5xx/529 upstream overload
  if (statusCode === 429) {
    return {
      level: 'transient_limit',
      code: 'rate_limit',
      reason: '触发上游频率或窗口限流 (HTTP 429)',
    };
  }
  if (TRANSIENT_5XX_CODES.has(statusCode)) {
    return {
      level: 'transient_limit',
      code: statusCode === 529 ? 'upstream_overloaded' : 'upstream_5xx',
      reason: `上游服务瞬时过载或异常 (HTTP ${statusCode})`,
    };
  }

  return {
    level: 'none',
    code: 'none',
    reason: '',
  };
}

export interface QuarantineDecision {
  allowQuarantine: boolean;
  outageDetected: boolean;
  affectedCount: number;
  fallbackCooldownMs: number;
}

/**
 * Prevents mass false-quarantine when an upstream provider experiences a global
 * authentication outage: if `>= 3` AND `> 50%` of enabled channels in the same
 * provider/host group report L3 errors within a 5-minute rolling window, degrade
 * quarantine into a temporary 15-minute cooldown instead of permanently isolating
 * the entire pool.
 *
 * Also tracks per-channel L2 risk strikes over a 15-minute sliding window.
 */
export class OutageCorrelationTracker {
  private readonly outageWindowMs: number;
  private readonly riskStrikeWindowMs: number;
  private readonly groupHits = new Map<string, Map<string, number>>();
  private readonly riskStrikes = new Map<string, number[]>();
  private lastPrunedAt = 0;

  constructor(opts?: { outageWindowMs?: number; riskStrikeWindowMs?: number }) {
    this.outageWindowMs = opts?.outageWindowMs ?? DEFAULT_OUTAGE_WINDOW_MS;
    this.riskStrikeWindowMs = opts?.riskStrikeWindowMs ?? DEFAULT_RISK_STRIKE_WINDOW_MS;
  }

  private maybePrune(now: number): void {
    const pruneIntervalMs = Math.max(10_000, Math.min(this.outageWindowMs, this.riskStrikeWindowMs));
    if (
      now - this.lastPrunedAt >= pruneIntervalMs ||
      now < this.lastPrunedAt ||
      this.groupHits.size > 64 ||
      this.riskStrikes.size > 256
    ) {
      this.prune(now);
    }
  }

  /**
   * Prunes expired entries across all tracked groups and channels and enforces
   * hard upper bounds so long-lived gateways stay strictly bounded in memory.
   */
  prune(now: number = Date.now()): void {
    this.lastPrunedAt = now;

    const outageCutoff = now - this.outageWindowMs;
    for (const [groupKey, hits] of this.groupHits.entries()) {
      for (const [cid, ts] of hits.entries()) {
        if (ts < outageCutoff) {
          hits.delete(cid);
        }
      }
      if (hits.size === 0) {
        this.groupHits.delete(groupKey);
      }
    }
    while (this.groupHits.size > MAX_TRACKED_GROUPS) {
      const oldestKey = this.groupHits.keys().next().value;
      if (oldestKey === undefined) break;
      this.groupHits.delete(oldestKey);
    }

    const riskCutoff = now - this.riskStrikeWindowMs;
    for (const [channelId, timestamps] of this.riskStrikes.entries()) {
      const active = timestamps.filter((ts) => ts >= riskCutoff);
      if (active.length === 0) {
        this.riskStrikes.delete(channelId);
      } else if (active.length !== timestamps.length) {
        this.riskStrikes.set(channelId, active);
      }
    }
    while (this.riskStrikes.size > MAX_TRACKED_CHANNELS) {
      const oldestChannel = this.riskStrikes.keys().next().value;
      if (oldestChannel === undefined) break;
      this.riskStrikes.delete(oldestChannel);
    }
  }

  getStats(): { trackedGroups: number; trackedRiskChannels: number } {
    return {
      trackedGroups: this.groupHits.size,
      trackedRiskChannels: this.riskStrikes.size,
    };
  }

  evaluateQuarantineDecision(params: {
    groupKey: string;
    channelId: string;
    totalEnabledInGroup: number;
    now?: number;
  }): QuarantineDecision {
    const now = params.now ?? Date.now();
    this.maybePrune(now);

    const groupKey = params.groupKey.trim() || 'default';
    let hits = this.groupHits.get(groupKey);
    if (!hits) {
      hits = new Map<string, number>();
      this.groupHits.set(groupKey, hits);
    }

    const cutoff = now - this.outageWindowMs;
    for (const [cid, ts] of hits.entries()) {
      if (ts < cutoff) {
        hits.delete(cid);
      }
    }

    hits.set(params.channelId, now);
    const affectedCount = hits.size;
    const total = Math.max(0, Math.floor(params.totalEnabledInGroup));

    if (total >= 3 && affectedCount >= 3 && affectedCount * 2 >= total) {
      return {
        allowQuarantine: false,
        outageDetected: true,
        affectedCount,
        fallbackCooldownMs: OUTAGE_FALLBACK_COOLDOWN_MS,
      };
    }

    return {
      allowQuarantine: true,
      outageDetected: false,
      affectedCount,
      fallbackCooldownMs: 0,
    };
  }

  /**
   * Records an L2 risk strike (e.g. Cloudflare 403 / unusual_activity) for a
   * channel and returns the number of strikes observed within the 15-minute window.
   */
  recordRiskStrike(channelId: string, now: number = Date.now()): number {
    this.maybePrune(now);

    const cutoff = now - this.riskStrikeWindowMs;
    const existing = this.riskStrikes.get(channelId) ?? [];
    const pruned = existing.filter((ts) => ts >= cutoff);
    pruned.push(now);
    if (pruned.length > MAX_STORED_STRIKES_PER_CHANNEL) {
      pruned.splice(0, pruned.length - MAX_STORED_STRIKES_PER_CHANNEL);
    }
    this.riskStrikes.set(channelId, pruned);
    return pruned.length;
  }

  /**
   * Clears tracked L3 outage hits and L2 risk strikes for a single channel
   * (e.g. after key rotation or manual unquarantine).
   */
  clearChannel(channelId: string): void {
    this.riskStrikes.delete(channelId);
    for (const [groupKey, hits] of this.groupHits.entries()) {
      hits.delete(channelId);
      if (hits.size === 0) {
        this.groupHits.delete(groupKey);
      }
    }
  }

  clear(): void {
    this.groupHits.clear();
    this.riskStrikes.clear();
    this.lastPrunedAt = 0;
  }
}
