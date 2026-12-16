import { getBeijingMinutesOfDay } from './time.js';

export type ProtectionPreset = 'conservative' | 'balanced' | 'aggressive' | 'custom';

export interface SubscriptionProtectionWindows {
  rolling5hMaxRequests: number | null;
  rolling5hMaxTokens: number | null;
  dailyMaxRequests: number | null;
  weeklyMaxCostCny: number | null;
}

export interface SubscriptionProtectionPolicy {
  preset: ProtectionPreset;
  maxActiveSessions: number;      // default conservative=3, balanced=5, aggressive=10
  sessionIdleReleaseSec: number;  // default 900 (15min)
  minIntervalMs: number;          // default conservative=1500, balanced=800, aggressive=200
  jitterMs: number;               // default conservative=1200, balanced=600, aggressive=200
  maxInlineWaitMs: number;        // default 800 (S3-D3)
  windows: SubscriptionProtectionWindows;
  guardPercent: number;           // default 85 (sticky relaxes to min(95, guardPercent + 10))
  quietHoursBeijing: string | null; // e.g. "02:30-06:30" or null
  stripGatewayUserAgent: boolean; // default true
}

export const PROTECTION_PRESET_DEFAULTS: Readonly<
  Record<Exclude<ProtectionPreset, 'custom'>, SubscriptionProtectionPolicy>
> = {
  conservative: {
    preset: 'conservative',
    maxActiveSessions: 3,
    sessionIdleReleaseSec: 900,
    minIntervalMs: 1500,
    jitterMs: 1200,
    maxInlineWaitMs: 800,
    windows: {
      rolling5hMaxRequests: 80,
      rolling5hMaxTokens: null,
      dailyMaxRequests: 300,
      weeklyMaxCostCny: null,
    },
    guardPercent: 85,
    quietHoursBeijing: '02:30-06:30',
    stripGatewayUserAgent: true,
  },
  balanced: {
    preset: 'balanced',
    maxActiveSessions: 5,
    sessionIdleReleaseSec: 900,
    minIntervalMs: 800,
    jitterMs: 600,
    maxInlineWaitMs: 800,
    windows: {
      rolling5hMaxRequests: 150,
      rolling5hMaxTokens: null,
      dailyMaxRequests: 600,
      weeklyMaxCostCny: null,
    },
    guardPercent: 85,
    quietHoursBeijing: null,
    stripGatewayUserAgent: true,
  },
  aggressive: {
    preset: 'aggressive',
    maxActiveSessions: 10,
    sessionIdleReleaseSec: 900,
    minIntervalMs: 200,
    jitterMs: 200,
    maxInlineWaitMs: 800,
    windows: {
      rolling5hMaxRequests: 300,
      rolling5hMaxTokens: null,
      dailyMaxRequests: 1200,
      weeklyMaxCostCny: null,
    },
    guardPercent: 90,
    quietHoursBeijing: null,
    stripGatewayUserAgent: true,
  },
};

const VALID_PRESETS = new Set<ProtectionPreset>([
  'conservative',
  'balanced',
  'aggressive',
  'custom',
]);

const QUIET_HOURS_RE = /^(\d{1,2}):(\d{2})\s*-\s*(\d{1,2}):(\d{2})$/;
const DEFAULT_FALLBACK_USER_AGENT = 'openai-node/4.77.0';
const SAFE_NATIVE_UA_RE =
  /^(?:claude-cli|claude-code|opencode|codex(?:-cli)?|openai-node|openai-python|openai|anthropic-sdk|anthropic|cursor|continue)(?:\/|\s|$)/i;
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g;
const NON_PRINTABLE_ASCII_RE = /[^\x20-\x7e]+/g;
const GATEWAY_BRAND_LEAK_RE = /flash[\s._-]*studio/i;

function clampInt(raw: unknown, fallback: number, min: number, max: number): number {
  const n = typeof raw === 'number' ? raw : typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : NaN;
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

function normalizePositiveIntOrNull(
  raw: unknown,
  fallback: number | null,
  max = Number.MAX_SAFE_INTEGER,
): number | null {
  if (raw === null) return null;
  if (raw === undefined || (typeof raw === 'string' && raw.trim() === '')) return fallback;
  const n = typeof raw === 'number' ? raw : Number(raw);
  if (!Number.isFinite(n)) return null;
  const rounded = Math.round(n);
  if (rounded < 1) return null;
  return Math.min(max, rounded);
}

function normalizePositiveFloatOrNull(
  raw: unknown,
  fallback: number | null,
  max = 1_000_000,
): number | null {
  if (raw === null) return null;
  if (raw === undefined || (typeof raw === 'string' && raw.trim() === '')) return fallback;
  const n = typeof raw === 'number' ? raw : Number(raw);
  if (!Number.isFinite(n) || n <= 0) return null;
  return Math.min(max, Math.round(n * 10000) / 10000);
}

/**
 * Validates whether a Beijing quiet-hours string matches `HH:MM-HH:MM` with a non-zero span.
 */
export function isValidQuietHoursRange(quietHours: string | null | undefined): boolean {
  return parseQuietHoursRange(quietHours) !== null;
}

function parseQuietHoursRange(
  quietHours: string | null | undefined,
): { startMin: number; endMin: number; normalized: string } | null {
  if (typeof quietHours !== 'string') return null;
  const trimmed = quietHours.trim();
  if (!trimmed) return null;
  const match = QUIET_HOURS_RE.exec(trimmed);
  if (!match) return null;

  const sh = Number(match[1]);
  const sm = Number(match[2]);
  const eh = Number(match[3]);
  const em = Number(match[4]);
  if (sh < 0 || sh > 23 || sm < 0 || sm > 59 || eh < 0 || eh > 23 || em < 0 || em > 59) {
    return null;
  }

  const startMin = sh * 60 + sm;
  const endMin = eh * 60 + em;
  if (startMin === endMin) {
    return null;
  }

  const pad = (v: number) => String(v).padStart(2, '0');
  return {
    startMin,
    endMin,
    normalized: `${pad(sh)}:${pad(sm)}-${pad(eh)}:${pad(em)}`,
  };
}

/**
 * Parses and normalizes a raw protection policy (object, JSON string, or partial config)
 * into a fully populated, bounds-clamped `SubscriptionProtectionPolicy`.
 */
export function normalizeProtectionPolicy(
  raw: unknown,
  fallbackPreset: ProtectionPreset = 'conservative',
): SubscriptionProtectionPolicy {
  let obj: Record<string, unknown> = {};
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (trimmed) {
      try {
        const parsed = JSON.parse(trimmed);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          obj = parsed as Record<string, unknown>;
        }
      } catch {
        obj = {};
      }
    }
  } else if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    obj = raw as Record<string, unknown>;
  }

  const rawPreset = typeof obj.preset === 'string' ? (obj.preset.trim() as ProtectionPreset) : undefined;
  const preset: ProtectionPreset =
    rawPreset && VALID_PRESETS.has(rawPreset)
      ? rawPreset
      : VALID_PRESETS.has(fallbackPreset)
        ? fallbackPreset
        : 'conservative';

  const basePresetKey: Exclude<ProtectionPreset, 'custom'> =
    preset === 'custom'
      ? fallbackPreset === 'custom'
        ? 'conservative'
        : fallbackPreset
      : preset;
  const base = PROTECTION_PRESET_DEFAULTS[basePresetKey];

  const rawWindows =
    obj.windows && typeof obj.windows === 'object' && !Array.isArray(obj.windows)
      ? (obj.windows as Record<string, unknown>)
      : {};

  let quietHoursBeijing: string | null = base.quietHoursBeijing;
  if (obj.quietHoursBeijing === null || (typeof obj.quietHoursBeijing === 'string' && obj.quietHoursBeijing.trim() === '')) {
    quietHoursBeijing = null;
  } else if (typeof obj.quietHoursBeijing === 'string') {
    const parsedRange = parseQuietHoursRange(obj.quietHoursBeijing);
    quietHoursBeijing = parsedRange ? parsedRange.normalized : null;
  }

  return {
    preset,
    maxActiveSessions: clampInt(obj.maxActiveSessions, base.maxActiveSessions, 1, 500),
    sessionIdleReleaseSec: clampInt(obj.sessionIdleReleaseSec, base.sessionIdleReleaseSec, 30, 86_400),
    minIntervalMs: clampInt(obj.minIntervalMs, base.minIntervalMs, 0, 60_000),
    jitterMs: clampInt(obj.jitterMs, base.jitterMs, 0, 60_000),
    maxInlineWaitMs: clampInt(obj.maxInlineWaitMs, base.maxInlineWaitMs, 0, 10_000),
    windows: {
      rolling5hMaxRequests: normalizePositiveIntOrNull(
        rawWindows.rolling5hMaxRequests,
        base.windows.rolling5hMaxRequests,
        10_000_000,
      ),
      rolling5hMaxTokens: normalizePositiveIntOrNull(
        rawWindows.rolling5hMaxTokens,
        base.windows.rolling5hMaxTokens,
        100_000_000_000,
      ),
      dailyMaxRequests: normalizePositiveIntOrNull(
        rawWindows.dailyMaxRequests,
        base.windows.dailyMaxRequests,
        10_000_000,
      ),
      weeklyMaxCostCny: normalizePositiveFloatOrNull(
        rawWindows.weeklyMaxCostCny,
        base.windows.weeklyMaxCostCny,
        1_000_000,
      ),
    },
    guardPercent: clampInt(obj.guardPercent, base.guardPercent, 10, 100),
    quietHoursBeijing,
    stripGatewayUserAgent:
      typeof obj.stripGatewayUserAgent === 'boolean'
        ? obj.stripGatewayUserAgent
        : base.stripGatewayUserAgent,
  };
}

/**
 * Checks whether `now` falls inside the configured Beijing (UTC+8) quiet hours
 * window `"HH:MM-HH:MM"`. Handles both same-day ranges (e.g. `"02:30-06:30"`)
 * and cross-midnight ranges (e.g. `"23:30-06:00"`).
 */
export function isWithinBeijingQuietHours(
  quietHours: string | null | undefined,
  now: number = Date.now(),
): boolean {
  if (!Number.isFinite(now)) return false;
  const parsed = parseQuietHoursRange(quietHours);
  if (!parsed) return false;

  const mins = getBeijingMinutesOfDay(now);
  if (parsed.startMin < parsed.endMin) {
    return mins >= parsed.startMin && mins < parsed.endMin;
  }
  return mins >= parsed.startMin || mins < parsed.endMin;
}

/**
 * Samples a realistic right-skewed human pause delay in `[minIntervalMs, minIntervalMs + jitterMs]`.
 *
 * Uses a bounded log-normal transform via Box-Muller rather than a flat uniform
 * distribution so pacing intervals resemble natural developer think-times while
 * staying strictly clamped to `[0, jitterMs]`.
 */
export function sampleHumanJitterDelayMs(
  minIntervalMs: number,
  jitterMs: number,
  rng: () => number = Math.random,
): number {
  const base = Number.isFinite(minIntervalMs) ? Math.max(0, minIntervalMs) : 0;
  const span = Number.isFinite(jitterMs) ? Math.max(0, jitterMs) : 0;
  if (span <= 0) {
    return Math.round(base);
  }

  const rawU1 = rng();
  const rawU2 = rng();
  const u1 = Math.min(1 - 1e-6, Math.max(1e-6, Number.isFinite(rawU1) ? rawU1 : 0.5));
  const u2 = Math.min(1, Math.max(0, Number.isFinite(rawU2) ? rawU2 : 0.5));

  // Standard normal via Box-Muller -> right-skewed log-normal centered ~0.33 of span
  const z = Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
  const ratio = Math.min(1, Math.max(0, Math.exp(-1.1 + 0.65 * z)));
  return Math.round(base + ratio * span);
}

export interface SubscriptionWindowUsage {
  requests5h: number;
  tokens5h: number;
  dailyRequests: number;
  weeklyCostCny: number;
}

export interface SubscriptionWindowGuardResult {
  hardBlocked: boolean;
  guardedForNewSession: boolean;
  stickySoftGuarded?: boolean;
  highestPercent: number | null;
  reason: string;
}

/**
 * Evaluates local sliding-window utilization against `policy.windows`.
 *
 * - `>= 100%`: hard-blocked for all sessions.
 * - Sticky sessions relax the guard threshold to `min(95, max(guardPercent, guardPercent + 10))`
 *   (or `guardPercent` if custom `guardPercent > 95`) and mark `stickySoftGuarded = true` above that
 *   line so in-flight sessions can finish up to 100% when no cleaner same-tier channel exists.
 * - New sessions are steered away once utilization reaches `policy.guardPercent` (default 85%).
 */
export function evaluateSubscriptionWindowGuard(params: {
  policy: SubscriptionProtectionPolicy;
  usage: SubscriptionWindowUsage;
  isStickySession: boolean;
}): SubscriptionWindowGuardResult {
  const { policy, usage, isStickySession } = params;
  const { windows } = policy;

  const checks: Array<{ label: string; current: number; limit: number | null }> = [
    { label: '5h 请求窗口', current: usage.requests5h, limit: windows.rolling5hMaxRequests },
    { label: '5h Token 窗口', current: usage.tokens5h, limit: windows.rolling5hMaxTokens },
    { label: '日请求窗口', current: usage.dailyRequests, limit: windows.dailyMaxRequests },
    { label: '周等效额度窗口', current: usage.weeklyCostCny, limit: windows.weeklyMaxCostCny },
  ];

  let rawHighest: number | null = null;
  let peakLabel = '';

  for (const check of checks) {
    if (check.limit === null || !Number.isFinite(check.limit) || check.limit <= 0) {
      continue;
    }
    const current = Number.isFinite(check.current) && check.current > 0 ? check.current : 0;
    const pct = (current / check.limit) * 100;
    if (rawHighest === null || pct > rawHighest) {
      rawHighest = pct;
      peakLabel = check.label;
    }
  }

  if (rawHighest === null) {
    return {
      hardBlocked: false,
      guardedForNewSession: false,
      stickySoftGuarded: false,
      highestPercent: null,
      reason: '',
    };
  }

  const highestPercent = Math.round(rawHighest * 100) / 100;
  const guardPercent = policy.guardPercent;
  const stickyThreshold = Math.max(guardPercent, Math.min(95, guardPercent + 10));

  if (rawHighest >= 100) {
    return {
      hardBlocked: true,
      guardedForNewSession: true,
      stickySoftGuarded: false,
      highestPercent,
      reason: `${peakLabel}已触达 100% 硬上限 (${highestPercent}%)`,
    };
  }

  const guardedForNewSession = rawHighest >= guardPercent;
  if (isStickySession) {
    if (rawHighest >= stickyThreshold) {
      return {
        hardBlocked: false,
        guardedForNewSession: true,
        stickySoftGuarded: true,
        highestPercent,
        reason: `${peakLabel}已达 ${highestPercent}%（粘性会话软保护线 ${stickyThreshold}%，无更优同级节点时仍可继续完成）`,
      };
    }
    return {
      hardBlocked: false,
      guardedForNewSession,
      stickySoftGuarded: false,
      highestPercent,
      reason: guardedForNewSession
        ? `${peakLabel}已达 ${highestPercent}%（新会话避让，粘性会话放行至 ${stickyThreshold}%）`
        : '',
    };
  }

  return {
    hardBlocked: false,
    guardedForNewSession,
    stickySoftGuarded: false,
    highestPercent,
    reason: guardedForNewSession
      ? `${peakLabel}已达 ${highestPercent}%（达到新会话避让线 ${guardPercent}%）`
      : '',
  };
}

/**
 * Audit Fix #3: Sanitizes outbound `User-Agent` for `subscription_relay` channels.
 * Never returns `flash-studio/*`. Passes through whitelisted native coding/SDK
 * clients (trimmed, control chars stripped, max 160 chars), otherwise falls back
 * to a neutral `openai-node/4.77.0`.
 */
export function sanitizeSubscriptionUserAgent(
  incomingUserAgent: string | null | undefined,
): string {
  if (typeof incomingUserAgent !== 'string') {
    return DEFAULT_FALLBACK_USER_AGENT;
  }
  const withoutControls = incomingUserAgent.replace(CONTROL_CHARS_RE, '');
  if (GATEWAY_BRAND_LEAK_RE.test(withoutControls)) {
    return DEFAULT_FALLBACK_USER_AGENT;
  }

  const cleaned = incomingUserAgent
    .replace(CONTROL_CHARS_RE, ' ')
    .replace(NON_PRINTABLE_ASCII_RE, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 160);

  if (!cleaned || GATEWAY_BRAND_LEAK_RE.test(cleaned)) {
    return DEFAULT_FALLBACK_USER_AGENT;
  }
  if (SAFE_NATIVE_UA_RE.test(cleaned)) {
    return cleaned;
  }
  return DEFAULT_FALLBACK_USER_AGENT;
}
