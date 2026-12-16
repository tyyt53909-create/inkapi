import crypto from 'node:crypto';
import {
  normalizeProtectionPolicy,
  type SubscriptionProtectionPolicy,
} from '../../core/account-protector.js';
import { roundMicroCny } from '../../core/billing-chain.js';
import { parseAndValidateIpAllowlist } from '../../core/key-pool-and-ip.js';
import { sanitizeStoredModelAliases } from '../../core/model-aliases.js';
import {
  getPresetById,
  type AuthType,
  type ChannelProtocol,
  type EndpointOverrides,
  type ProviderPresetId,
  type QuotaProbeType,
} from '../../core/presets.js';
import { computeSampleCost, isFixedCostSource } from '../../core/pricing.js';
import { isProtectedRemoveParamPath } from '../../core/proxy/param-sanitizer.js';
import {
  validateHealthProbeExpectedStatus,
  validateHealthProbePath,
} from '../../core/upstream.js';
import { decryptSecret } from '../crypto.js';
import { PLATFORM_MERCHANT_ID, type FlashDatabase } from '../sqlite.js';
import {
  InvalidChannelFieldError,
  VALID_CHANNEL_HEALTH_STATUSES,
  VALID_CHANNEL_SOURCE_TYPES,
  VALID_CHANNEL_VISIBILITIES,
  VALID_CONCURRENCY_MODES,
  VALID_PROMPT_CACHE_INJECT_MODES,
  VALID_SELF_HOSTED_ENGINE_TYPES,
  type AdjustUsageInput,
  type ApiKeyRecord,
  type ApiKeyRow,
  type ChannelHealthStatus,
  type ChannelRecord,
  type ChannelRow,
  type ChannelSourceType,
  type ChannelVisibility,
  type ConcurrencyMode,
  type MemberRecord,
  type MemberRow,
  type PartialSubscriptionProtectionPolicy,
  type PromptCacheInjectMode,
  type QuotaAdjustmentAction,
  type QuotaAdjustmentRecord,
  type QuotaAdjustmentRow,
  type QuotaAdjustmentTargetType,
  type SelfHostedEngineType,
} from './types.js';

/**
 * Delegates subscription protection policy normalization to the single source of truth
 * in `server/core/account-protector.ts`.
 */
export function normalizeSubscriptionProtectionPolicy(
  raw?: PartialSubscriptionProtectionPolicy | Record<string, unknown> | null,
): SubscriptionProtectionPolicy {
  return normalizeProtectionPolicy(raw, 'conservative');
}

export function cloneProtectionPolicy(
  policy: SubscriptionProtectionPolicy,
): SubscriptionProtectionPolicy {
  return {
    ...policy,
    windows: { ...policy.windows },
  };
}

export function toMicroCnyInt(val: number): number {
  if (!Number.isFinite(val)) return 0;
  const micro = Math.round(val * 1_000_000);
  return Object.is(micro, -0) ? 0 : micro;
}

/**
 * Single source of truth for wallet spendable balance in integer micro-CNY:
 *   total_cost_limit_cny + earned_cny - used_cost_cny - locked_cny - withdrawal_locked_cny - pending_cost_cny
 * Returns `null` when the wallet has no total cost limit (unlimited).
 */
export function getWalletSpendableMicro(
  member: Pick<MemberRecord, 'totalCostLimitCny' | 'earnedCny' | 'usedCostCny'> & {
    lockedCny?: number;
    withdrawalLockedCny?: number;
  },
  pendingCostCny = 0,
): number | null {
  if (
    member.totalCostLimitCny === null ||
    member.totalCostLimitCny === undefined ||
    !Number.isFinite(member.totalCostLimitCny) ||
    member.totalCostLimitCny < 0
  ) {
    return null;
  }
  const earned = Number.isFinite(member.earnedCny) ? member.earnedCny : 0;
  const used = Number.isFinite(member.usedCostCny) ? member.usedCostCny : 0;
  const locked =
    typeof member.lockedCny === 'number' && Number.isFinite(member.lockedCny)
      ? member.lockedCny
      : 0;
  const withdrawalLocked =
    typeof member.withdrawalLockedCny === 'number' &&
    Number.isFinite(member.withdrawalLockedCny)
      ? member.withdrawalLockedCny
      : 0;
  const pending =
    typeof pendingCostCny === 'number' &&
    Number.isFinite(pendingCostCny) &&
    pendingCostCny > 0
      ? pendingCostCny
      : 0;
  return (
    toMicroCnyInt(member.totalCostLimitCny) +
    toMicroCnyInt(earned) -
    toMicroCnyInt(used) -
    toMicroCnyInt(locked) -
    toMicroCnyInt(withdrawalLocked) -
    toMicroCnyInt(pending)
  );
}

export interface WalletThreeBucketsMicro {
  /** Total spendable balance (null if unlimited wallet). */
  totalSpendableMicro: number | null;
  /** Bucket 1: Non-withdrawable promo/bonus/referral credits remaining. */
  promoRemainingMicro: number;
  /** Bucket 2+3: Real paid-backed spendable balance (eligible to generate withdrawable merchant earnings). */
  paidSpendableMicro: number | null;
  /** Bucket 3: Settled real-paid merchant earnings eligible for cash withdrawal. */
  withdrawableEarnedMicro: number;
  /** Bucket 3 locked: Amount currently frozen in pending/processing withdrawal requests. */
  withdrawalLockedMicro: number;
}

export function getWalletThreeBucketsMicro(
  member: Pick<MemberRecord, 'totalCostLimitCny' | 'earnedCny' | 'usedCostCny'> & {
    lockedCny?: number;
    promoCreditCny?: number;
    promoUsedCny?: number;
    withdrawableEarnedCny?: number;
    withdrawalLockedCny?: number;
  },
  pendingCostCny = 0,
): WalletThreeBucketsMicro {
  const totalSpendableMicro = getWalletSpendableMicro(member, pendingCostCny);
  const rawPromoRem = Math.max(
    0,
    toMicroCnyInt(Number(member.promoCreditCny ?? 0)) -
      toMicroCnyInt(Number(member.promoUsedCny ?? 0)),
  );
  const withdrawableEarnedMicro = Math.max(
    0,
    toMicroCnyInt(Number(member.withdrawableEarnedCny ?? 0)),
  );
  const withdrawalLockedMicro = Math.max(
    0,
    toMicroCnyInt(Number(member.withdrawalLockedCny ?? 0)),
  );
  if (totalSpendableMicro === null) {
    return {
      totalSpendableMicro: null,
      promoRemainingMicro: rawPromoRem,
      paidSpendableMicro: null,
      withdrawableEarnedMicro,
      withdrawalLockedMicro,
    };
  }
  const positiveSpendable = Math.max(0, totalSpendableMicro);
  const promoRemainingMicro = Math.min(rawPromoRem, positiveSpendable);
  const paidSpendableMicro = Math.max(0, positiveSpendable - promoRemainingMicro);
  return {
    totalSpendableMicro,
    promoRemainingMicro,
    paidSpendableMicro,
    withdrawableEarnedMicro: Math.min(withdrawableEarnedMicro, positiveSpendable),
    withdrawalLockedMicro,
  };
}

/**
 * Computes spendable wallet balance in CNY:
 *   total_cost_limit_cny + earned_cny - used_cost_cny - locked_cny - withdrawal_locked_cny (- pendingCostCny)
 * Returns `null` when the wallet has no total cost limit (unlimited).
 */
export function getWalletSpendable(
  member: Pick<MemberRecord, 'totalCostLimitCny' | 'earnedCny' | 'usedCostCny'> & {
    lockedCny?: number;
    withdrawalLockedCny?: number;
  },
  pendingCostCny = 0,
): number | null {
  const micro = getWalletSpendableMicro(member, pendingCostCny);
  if (micro === null) return null;
  return micro === 0 ? 0 : micro / 1_000_000;
}

const VALID_QUOTA_PROBE_TYPES = new Set<QuotaProbeType>([
  'auto',
  'new-api',
  'sub2api',
  'openai-billing',
  'deepseek-balance',
  'opencode-go',
  'none',
]);

export function normalizeQuotaProbeType(val?: string | null): QuotaProbeType {
  if (val && VALID_QUOTA_PROBE_TYPES.has(val as QuotaProbeType)) {
    return val as QuotaProbeType;
  }
  return 'auto';
}

export function normalizeChannelGroup(val?: string | null): string {
  const trimmed = (val ?? '').trim();
  return trimmed || 'default';
}

export function cleanStringList(items?: string[]): string[] {
  return Array.from(
    new Set((items ?? []).map((item) => item.trim()).filter(Boolean)),
  );
}

const SAFE_REMOVE_PARAM_PATH_RE = /^[A-Za-z0-9_$-]+(?:\.[A-Za-z0-9_$-]+)*$/;
const FORBIDDEN_REMOVE_PARAM_SEGMENTS = new Set([
  '__proto__',
  'prototype',
  'constructor',
]);

export function cleanRemoveParams(items?: readonly string[] | null): string[] {
  if (!Array.isArray(items) || items.length === 0) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of items) {
    if (typeof raw !== 'string') continue;
    const trimmed = raw.trim();
    if (
      !trimmed ||
      trimmed.length > 120 ||
      !SAFE_REMOVE_PARAM_PATH_RE.test(trimmed)
    ) {
      continue;
    }
    const segs = trimmed.split('.');
    if (segs.some((s) => FORBIDDEN_REMOVE_PARAM_SEGMENTS.has(s))) {
      continue;
    }
    if (isProtectedRemoveParamPath(trimmed)) {
      continue;
    }
    if (!seen.has(trimmed)) {
      seen.add(trimmed);
      out.push(trimmed);
      if (out.length >= 60) break;
    }
  }
  return out;
}

export function validatePromptCacheInjectMode(
  val: string | undefined | null,
  fallback: PromptCacheInjectMode = 'off',
): PromptCacheInjectMode {
  if (val === undefined || val === null) return fallback;
  if (!VALID_PROMPT_CACHE_INJECT_MODES.has(val as PromptCacheInjectMode)) {
    throw new InvalidChannelFieldError(
      `Invalid channel promptCacheInjectMode: ${String(val)}`,
    );
  }
  return val as PromptCacheInjectMode;
}

export function normalizePromptCacheInjectModeRow(
  val?: string | null,
): PromptCacheInjectMode {
  if (val && VALID_PROMPT_CACHE_INJECT_MODES.has(val as PromptCacheInjectMode)) {
    return val as PromptCacheInjectMode;
  }
  return 'off';
}

export function cleanSourceTypeList(
  items?: readonly string[] | null,
): ChannelSourceType[] {
  if (!Array.isArray(items) || items.length === 0) return [];
  const seen = new Set<ChannelSourceType>();
  const out: ChannelSourceType[] = [];
  for (const raw of items) {
    const clean = typeof raw === 'string' ? raw.trim() : '';
    if (
      VALID_CHANNEL_SOURCE_TYPES.has(clean as ChannelSourceType) &&
      !seen.has(clean as ChannelSourceType)
    ) {
      seen.add(clean as ChannelSourceType);
      out.push(clean as ChannelSourceType);
    }
  }
  return out.length === VALID_CHANNEL_SOURCE_TYPES.size ? [] : out;
}

export const VALID_KEY_SCOPES: readonly ChannelProtocol[] = [
  'openai-chat',
  'openai-responses',
  'anthropic',
  'gemini',
  'openai-embeddings',
  'openai-rerank',
  'openai-images',
  'openai-audio-speech',
  'openai-audio-transcriptions',
];

const VALID_KEY_SCOPE_SET: ReadonlySet<string> = new Set(VALID_KEY_SCOPES);

/**
 * Clean sub-key protocol scopes. Empty array means unlimited (same
 * convention as allowed_source_types_json).
 */
export function cleanKeyScopeList(items?: readonly string[] | null): string[] {
  if (!Array.isArray(items) || items.length === 0) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of items) {
    const clean = typeof raw === 'string' ? raw.trim() : '';
    if (VALID_KEY_SCOPE_SET.has(clean) && !seen.has(clean)) {
      seen.add(clean);
      out.push(clean);
    }
  }
  return out.length === VALID_KEY_SCOPES.length ? [] : out;
}

export function isProtocolAllowedByKeyScopes(
  scopes: readonly string[] | undefined | null,
  protocol: ChannelProtocol,
): boolean {
  if (!Array.isArray(scopes) || scopes.length === 0) return true;
  return scopes.includes(protocol);
}

export function cleanModelMap(
  raw?: Record<string, string>,
): Record<string, string> {
  if (!raw || typeof raw !== 'object') return {};
  const cleaned: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw)) {
    const key = k.trim();
    const val = typeof v === 'string' ? v.trim() : '';
    if (key && val) {
      cleaned[key] = val;
    }
  }
  return cleaned;
}

export function normalizePriceMultiplier(val?: number | null): number {
  if (typeof val === 'number' && Number.isFinite(val) && val > 0) {
    return Math.max(0.01, Math.min(100, Math.round(val * 10_000) / 10_000));
  }
  return 1.0;
}

export function validateChannelOwnerMerchantId(val?: string): string {
  if (val === undefined) return PLATFORM_MERCHANT_ID;
  const trimmed = typeof val === 'string' ? val.trim() : '';
  if (!trimmed) {
    throw new InvalidChannelFieldError(
      'Invalid channel ownerMerchantId: must be a non-empty string',
    );
  }
  return trimmed;
}

export function validateChannelVisibility(val?: string): ChannelVisibility {
  if (val === undefined) return 'public';
  if (!VALID_CHANNEL_VISIBILITIES.has(val as ChannelVisibility)) {
    throw new InvalidChannelFieldError(
      `Invalid channel visibility: ${String(val)}`,
    );
  }
  return val as ChannelVisibility;
}

export function validateChannelSourceType(
  val: string | undefined,
  defaultSourceType: ChannelSourceType = 'official_payg',
): ChannelSourceType {
  if (val === undefined) {
    return defaultSourceType;
  }
  if (!VALID_CHANNEL_SOURCE_TYPES.has(val as ChannelSourceType)) {
    throw new InvalidChannelFieldError(
      `Invalid channel sourceType: ${String(val)}`,
    );
  }
  return val as ChannelSourceType;
}

export function validateChannelMerchantMultiplier(val?: number): number {
  if (val === undefined) return 1.0;
  if (
    typeof val !== 'number' ||
    !Number.isFinite(val) ||
    val < 0.01 ||
    val > 100
  ) {
    throw new InvalidChannelFieldError(
      'Invalid channel merchantMultiplier: must be a finite number between 0.01 and 100',
    );
  }
  return Math.round(val * 10_000) / 10_000;
}

export function normalizeChannelVisibilityRow(
  val?: string | null,
): ChannelVisibility {
  if (val && VALID_CHANNEL_VISIBILITIES.has(val as ChannelVisibility)) {
    return val as ChannelVisibility;
  }
  return 'public';
}

export function normalizeChannelSourceTypeRow(
  val: string | null | undefined,
  providerPreset?: string | null,
): ChannelSourceType {
  if (val && VALID_CHANNEL_SOURCE_TYPES.has(val as ChannelSourceType)) {
    return val as ChannelSourceType;
  }
  if (providerPreset) {
    const preset = getPresetById(providerPreset as ProviderPresetId);
    if (preset?.defaultSourceType) {
      return preset.defaultSourceType;
    }
  }
  return 'official_payg';
}

export function normalizeChannelMerchantMultiplierRow(
  val?: number | null,
): number {
  if (
    typeof val === 'number' &&
    Number.isFinite(val) &&
    val >= 0.01 &&
    val <= 100
  ) {
    return Math.round(val * 10_000) / 10_000;
  }
  return 1.0;
}

export function validateChannelEngineType(
  val: string | undefined,
  fallback: SelfHostedEngineType = 'auto',
): SelfHostedEngineType {
  if (val === undefined) return fallback;
  if (!VALID_SELF_HOSTED_ENGINE_TYPES.has(val as SelfHostedEngineType)) {
    throw new InvalidChannelFieldError(
      `Invalid channel engineType: ${String(val)}`,
    );
  }
  return val as SelfHostedEngineType;
}

export function normalizeChannelEngineTypeRow(
  val?: string | null,
): SelfHostedEngineType {
  if (val && VALID_SELF_HOSTED_ENGINE_TYPES.has(val as SelfHostedEngineType)) {
    return val as SelfHostedEngineType;
  }
  return 'auto';
}

export function validateMaxContextTokens(
  val: number | null | undefined,
): number | null {
  if (val === undefined || val === null) return null;
  if (
    typeof val !== 'number' ||
    !Number.isInteger(val) ||
    val < 512 ||
    val > 10_000_000
  ) {
    throw new InvalidChannelFieldError(
      'Invalid channel maxContextTokens: must be an integer between 512 and 10000000',
    );
  }
  return val;
}

export function normalizeMaxContextTokensRow(
  val?: number | null,
): number | null {
  if (
    typeof val === 'number' &&
    Number.isInteger(val) &&
    val >= 512 &&
    val <= 10_000_000
  ) {
    return val;
  }
  return null;
}

export function validateConcurrencyMode(
  val: string | undefined,
  fallback: ConcurrencyMode = 'manual',
): ConcurrencyMode {
  if (val === undefined) return fallback;
  if (!VALID_CONCURRENCY_MODES.has(val as ConcurrencyMode)) {
    throw new InvalidChannelFieldError(
      `Invalid channel concurrencyMode: ${String(val)}`,
    );
  }
  return val as ConcurrencyMode;
}

export function normalizeConcurrencyModeRow(
  val?: string | null,
): ConcurrencyMode {
  if (val && VALID_CONCURRENCY_MODES.has(val as ConcurrencyMode)) {
    return val as ConcurrencyMode;
  }
  return 'manual';
}

export function validateMinConcurrency(
  val: number | undefined,
  maxConcurrency: number,
  fallback: number,
): number {
  const safeMax = Math.max(1, Math.min(500, Math.round(maxConcurrency)));
  if (val === undefined) {
    return Math.max(1, Math.min(safeMax, Math.round(fallback)));
  }
  if (
    typeof val !== 'number' ||
    !Number.isInteger(val) ||
    val < 1 ||
    val > 500
  ) {
    throw new InvalidChannelFieldError(
      'Invalid channel minConcurrency: must be an integer between 1 and 500',
    );
  }
  if (val > safeMax) {
    throw new InvalidChannelFieldError(
      `Invalid channel minConcurrency (${val}): cannot exceed maxConcurrency (${safeMax})`,
    );
  }
  return val;
}

export function normalizeMinConcurrencyRow(
  val: number | null | undefined,
  maxConcurrency: number,
): number {
  const safeMax = Math.max(1, Math.min(500, Math.round(maxConcurrency)));
  if (typeof val === 'number' && Number.isFinite(val) && val >= 1) {
    return Math.max(1, Math.min(safeMax, Math.round(val)));
  }
  return 1;
}

export function normalizeChannelHealthStatusRow(
  val?: string | null,
): ChannelHealthStatus {
  if (val && VALID_CHANNEL_HEALTH_STATUSES.has(val as ChannelHealthStatus)) {
    return val as ChannelHealthStatus;
  }
  return 'healthy';
}

export function normalizeZero(val: number): number {
  return Object.is(val, -0) ? 0 : val;
}

export function normalizeAdjustmentNote(note?: string): string {
  if (typeof note !== 'string') return '';
  return note.trim().slice(0, 200);
}

export function safeParseJson<T>(raw: string, fallback: T): T {
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export function cloneChannel(ch: ChannelRecord): ChannelRecord {
  return {
    ...ch,
    apiKeys: ch.apiKeys ? [...ch.apiKeys] : ch.apiKey ? [ch.apiKey] : [],
    retiringApiKeys: ch.retiringApiKeys ? [...ch.retiringApiKeys] : [],
    modelPatterns: [...ch.modelPatterns],
    protocols: [...ch.protocols],
    endpointOverrides: { ...ch.endpointOverrides },
    extraHeaders: { ...ch.extraHeaders },
    modelMap: { ...ch.modelMap },
    protectionPolicy: cloneProtectionPolicy(ch.protectionPolicy),
    removeParams: cleanRemoveParams(ch.removeParams),
    promptCacheInjectMode: normalizePromptCacheInjectModeRow(
      ch.promptCacheInjectMode,
    ),
  };
}

export function cloneMember(m: MemberRecord): MemberRecord {
  return {
    ...m,
    allowedGroups: [...m.allowedGroups],
    allowedModels: [...m.allowedModels],
    allowedSourceTypes: [...m.allowedSourceTypes],
  };
}

export function mapChannelRow(
  row: ChannelRow,
  masterSecret: string,
): ChannelRecord {
  let apiKey = '';
  if (row.api_key_enc) {
    try {
      apiKey = decryptSecret(row.api_key_enc, masterSecret);
    } catch (err) {
      console.warn(
        `[Flash Studio] Failed to decrypt API key for channel "${row.name}" (${row.id}): ${err instanceof Error ? err.message : 'unknown error'}`,
      );
      apiKey = '';
    }
  }

  const rawEncList = safeParseJson<unknown[]>(
    row.api_keys_enc_json || '[]',
    [],
  );
  const apiKeys: string[] = [];
  if (Array.isArray(rawEncList) && rawEncList.length > 0) {
    const seen = new Set<string>();
    for (const encItem of rawEncList) {
      if (typeof encItem !== 'string' || !encItem.trim()) continue;
      try {
        const plain = decryptSecret(encItem, masterSecret).trim();
        if (plain && !seen.has(plain)) {
          seen.add(plain);
          apiKeys.push(plain);
        }
      } catch {
        // Skip unreadable pooled key entry without crashing startup
      }
    }
  }
  if (apiKeys.length === 0 && apiKey) {
    apiKeys.push(apiKey);
  }
  if (apiKeys.length > 0 && !apiKey) {
    apiKey = apiKeys[0]!;
  }

  const rawRetiringEncList = safeParseJson<unknown[]>(
    row.retiring_api_keys_enc_json || '[]',
    [],
  );
  const retiringApiKeys: string[] = [];
  if (Array.isArray(rawRetiringEncList) && rawRetiringEncList.length > 0) {
    const activeSet = new Set(apiKeys);
    const seenRetiring = new Set<string>();
    for (const encItem of rawRetiringEncList) {
      if (typeof encItem !== 'string' || !encItem.trim()) continue;
      try {
        const plain = decryptSecret(encItem, masterSecret).trim();
        if (plain && !activeSet.has(plain) && !seenRetiring.has(plain)) {
          seenRetiring.add(plain);
          retiringApiKeys.push(plain);
        }
      } catch {
        // Skip unreadable retiring key entry without crashing startup
      }
    }
  }

  return {
    id: row.id,
    name: row.name,
    providerPreset: (row.provider_preset || 'custom') as ProviderPresetId,
    providerLabel: row.provider_label || '',
    baseUrl: row.base_url,
    apiKey,
    apiKeys,
    retiringApiKeys,
    authType: (row.auth_type || 'bearer') as AuthType,
    authHeaderName: row.auth_header_name || '',
    upstreamModel: row.upstream_model,
    modelPatterns: safeParseJson<string[]>(row.model_patterns_json || '[]', []),
    protocols: safeParseJson<ChannelProtocol[]>(row.protocols_json, [
      'openai-chat',
    ]),
    endpointOverrides: safeParseJson<EndpointOverrides>(
      row.endpoint_overrides_json,
      {},
    ),
    extraHeaders: safeParseJson<Record<string, string>>(
      row.extra_headers_json,
      {},
    ),
    channelGroup: normalizeChannelGroup(row.channel_group),
    modelMap: cleanModelMap(
      safeParseJson<Record<string, string>>(row.model_map_json || '{}', {}),
    ),
    quotaProbeType: normalizeQuotaProbeType(row.quota_probe_type),
    lowBalanceGuardCny:
      row.low_balance_guard_cny !== null &&
      row.low_balance_guard_cny !== undefined
        ? Number(row.low_balance_guard_cny)
        : null,
    tier: row.tier,
    weight: row.weight,
    maxConcurrency: row.max_concurrency,
    rpmLimit:
      row.rpm_limit !== null && row.rpm_limit !== undefined
        ? Number(row.rpm_limit)
        : null,
    quotaGuardPercent:
      row.quota_guard_percent !== null && row.quota_guard_percent !== undefined
        ? Number(row.quota_guard_percent)
        : null,
    healthProbePath: (() => {
      const check = validateHealthProbePath(row.health_probe_path);
      return check.ok ? check.value : '';
    })(),
    healthProbeExpectedStatus: (() => {
      const check = validateHealthProbeExpectedStatus(
        row.health_probe_expected_status,
      );
      return check.ok ? check.value : '';
    })(),
    enabled: row.enabled === 1,
    notes: row.notes || '',
    ownerMerchantId:
      typeof row.owner_merchant_id === 'string' &&
      row.owner_merchant_id.trim().length > 0
        ? row.owner_merchant_id.trim()
        : PLATFORM_MERCHANT_ID,
    visibility: normalizeChannelVisibilityRow(row.visibility),
    sourceType: normalizeChannelSourceTypeRow(
      row.source_type,
      row.provider_preset,
    ),
    merchantMultiplier: normalizeChannelMerchantMultiplierRow(
      row.merchant_multiplier,
    ),
    reputationScore:
      typeof row.reputation_score === 'number' &&
      Number.isFinite(row.reputation_score)
        ? Math.max(0, Math.min(100, Number(row.reputation_score)))
        : 80,
    verificationStatus:
      row.verification_status === 'verified' ||
      row.verification_status === 'suspect' ||
      row.verification_status === 'failed'
        ? row.verification_status
        : 'unverified',
    lastProbedAt:
      row.last_probed_at !== null && row.last_probed_at !== undefined
        ? Number(row.last_probed_at)
        : null,
    engineType: normalizeChannelEngineTypeRow(row.engine_type),
    maxContextTokens: normalizeMaxContextTokensRow(row.max_context_tokens),
    concurrencyMode: normalizeConcurrencyModeRow(row.concurrency_mode),
    minConcurrency: normalizeMinConcurrencyRow(
      row.min_concurrency,
      row.max_concurrency,
    ),
    maxActiveUsers:
      row.max_active_users !== null &&
      row.max_active_users !== undefined &&
      Number(row.max_active_users) > 0
        ? Math.floor(Number(row.max_active_users))
        : null,
    activeUserIdleSec: Math.max(
      30,
      Math.floor(Number(row.active_user_idle_sec ?? 600)),
    ),
    allowedPlanCodes: cleanStringList(
      safeParseJson<string[]>(row.allowed_plan_codes_json || '[]', []),
    ),
    allowPaygAccess: Number(row.allow_payg_access ?? 1) === 1,
    speedTier: row.speed_tier === 'ultra_fast' ? 'ultra_fast' : 'standard',
    keepWarm: row.keep_warm === 1,
    protectionPolicy: normalizeSubscriptionProtectionPolicy(
      safeParseJson<Record<string, unknown>>(
        row.protection_policy_json || '{}',
        {},
      ),
    ),
    healthStatus: normalizeChannelHealthStatusRow(row.health_status),
    quarantineReason:
      typeof row.quarantine_reason === 'string' ? row.quarantine_reason : '',
    quarantinedAt:
      row.quarantined_at !== null && row.quarantined_at !== undefined
        ? Number(row.quarantined_at)
        : null,
    allowResale:
      row.allow_resale === null || row.allow_resale === undefined
        ? true
        : Number(row.allow_resale) !== 0,
    allowPrivateTarget:
      row.allow_private_target !== null &&
      row.allow_private_target !== undefined &&
      Number(row.allow_private_target) !== 0,
    upstreamChannelId:
      typeof row.upstream_channel_id === 'string' &&
      row.upstream_channel_id.trim().length > 0
        ? row.upstream_channel_id.trim()
        : null,
    riskAcknowledgedAt:
      row.risk_acknowledged_at !== null && row.risk_acknowledged_at !== undefined
        ? Number(row.risk_acknowledged_at)
        : null,
    removeParams: cleanRemoveParams(
      safeParseJson<string[]>(row.remove_params_json || '[]', []),
    ),
    promptCacheInjectMode: normalizePromptCacheInjectModeRow(
      row.prompt_cache_inject_mode,
    ),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function mapMemberRow(row: MemberRow): MemberRecord {
  return {
    id: row.id,
    name: row.name,
    enabled: row.enabled === 1,
    dailyCostLimitCny:
      row.daily_cost_limit_cny !== null &&
      row.daily_cost_limit_cny !== undefined
        ? Number(row.daily_cost_limit_cny)
        : null,
    totalCostLimitCny:
      row.total_cost_limit_cny !== null &&
      row.total_cost_limit_cny !== undefined
        ? Number(row.total_cost_limit_cny)
        : null,
    monthlyCostLimitCny:
      row.monthly_cost_limit_cny !== null &&
      row.monthly_cost_limit_cny !== undefined
        ? Number(row.monthly_cost_limit_cny)
        : null,
    enforceDailyCostLimit: Number(row.enforce_daily_cost_limit ?? 0) === 1,
    enforceTotalCostLimit: Number(row.enforce_total_cost_limit ?? 1) === 1,
    enforceMonthlyCostLimit:
      Number(row.enforce_monthly_cost_limit ?? 0) === 1,
    rpmLimit:
      row.rpm_limit !== null && row.rpm_limit !== undefined
        ? Number(row.rpm_limit)
        : null,
    tpmLimit:
      row.tpm_limit !== null && row.tpm_limit !== undefined
        ? Number(row.tpm_limit)
        : null,
    usedCostCny: Number(row.used_cost_cny ?? 0),
    usedTokens: Number(row.used_tokens ?? 0),
    usedRequests: Number(row.used_requests ?? 0),
    earnedCny: Number(row.earned_cny ?? 0),
    lockedCny: Number(row.locked_cny ?? 0),
    promoCreditCny: Number(row.promo_credit_cny ?? 0),
    promoUsedCny: Number(row.promo_used_cny ?? 0),
    withdrawableEarnedCny: Number(row.withdrawable_earned_cny ?? 0),
    withdrawalLockedCny: Number(row.withdrawal_locked_cny ?? 0),
    allowedGroups: cleanStringList(
      safeParseJson<string[]>(row.allowed_groups_json || '[]', []),
    ),
    allowedModels: cleanStringList(
      safeParseJson<string[]>(row.allowed_models_json || '[]', []),
    ),
    allowedSourceTypes: cleanSourceTypeList(
      safeParseJson<string[]>(row.allowed_source_types_json || '[]', []),
    ),
    notes: row.notes || '',
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

export function mapApiKeyRow(
  row: ApiKeyRow,
  mergeLastUsedAt: (id: string, dbLastUsedAt: number | null) => number | null,
): ApiKeyRecord {
  return {
    id: row.id,
    name: row.name,
    keyHash: row.key_hash,
    keyPrefix: row.key_prefix,
    enabled: row.enabled === 1,
    memberId: row.member_id ? String(row.member_id) : null,
    ownerUserId: row.owner_user_id ? String(row.owner_user_id) : null,
    orgId: row.org_id ? String(row.org_id) : null,
    orgProjectId: row.org_project_id ? String(row.org_project_id) : null,
    dailyTokenSoftLimit:
      row.daily_token_soft_limit !== null &&
      row.daily_token_soft_limit !== undefined
        ? Number(row.daily_token_soft_limit)
        : null,
    dailyCostSoftLimitCny:
      row.daily_cost_soft_limit_cny !== null &&
      row.daily_cost_soft_limit_cny !== undefined
        ? Number(row.daily_cost_soft_limit_cny)
        : null,
    totalCostLimitCny:
      row.total_cost_limit_cny !== null &&
      row.total_cost_limit_cny !== undefined
        ? Number(row.total_cost_limit_cny)
        : null,
    monthlyCostLimitCny:
      row.monthly_cost_limit_cny !== null &&
      row.monthly_cost_limit_cny !== undefined
        ? Number(row.monthly_cost_limit_cny)
        : null,
    enforceDailyTokenLimit: Number(row.enforce_daily_token_limit ?? 0) === 1,
    enforceDailyCostLimit: Number(row.enforce_daily_cost_limit ?? 0) === 1,
    enforceTotalCostLimit: Number(row.enforce_total_cost_limit ?? 0) === 1,
    enforceMonthlyCostLimit:
      Number(row.enforce_monthly_cost_limit ?? 0) === 1,
    scopes: cleanKeyScopeList(
      safeParseJson<string[]>(row.scopes_json || '[]', []),
    ),
    usedCostCny: Number(row.used_cost_cny ?? 0),
    usedTokens: Number(row.used_tokens ?? 0),
    usedRequests: Number(row.used_requests ?? 0),
    priceMultiplier: normalizePriceMultiplier(row.price_multiplier),
    expiresAt:
      row.expires_at !== null && row.expires_at !== undefined
        ? Number(row.expires_at)
        : null,
    maxConcurrency:
      row.max_concurrency !== null && row.max_concurrency !== undefined
        ? Number(row.max_concurrency)
        : null,
    rpmLimit:
      row.rpm_limit !== null && row.rpm_limit !== undefined
        ? Number(row.rpm_limit)
        : null,
    tpmLimit:
      row.tpm_limit !== null && row.tpm_limit !== undefined
        ? Number(row.tpm_limit)
        : null,
    allowedModels: cleanStringList(
      safeParseJson<string[]>(row.allowed_models_json || '[]', []),
    ),
    allowedGroups: cleanStringList(
      safeParseJson<string[]>(row.allowed_groups_json || '[]', []),
    ),
    allowedSourceTypes: cleanSourceTypeList(
      safeParseJson<string[]>(row.allowed_source_types_json || '[]', []),
    ),
    allowedIps: (() => {
      try {
        return parseAndValidateIpAllowlist(
          safeParseJson<string[]>(row.allowed_ips_json || '[]', []),
        );
      } catch {
        return [];
      }
    })(),
    modelAliases: sanitizeStoredModelAliases(row.model_aliases_json || '{}'),
    exposeUpstreamQuota:
      row.expose_upstream_quota === undefined ||
      row.expose_upstream_quota === null
        ? true
        : Number(row.expose_upstream_quota) === 1,
    lastUsedAt: mergeLastUsedAt(
      row.id,
      row.last_used_at !== null ? Number(row.last_used_at) : null,
    ),
    createdAt: Number(row.created_at),
  };
}

export function buildQuotaAdjustmentRecord(params: {
  now: number;
  targetType: QuotaAdjustmentTargetType;
  targetId: string;
  targetName: string;
  input: AdjustUsageInput;
  beforeTotalLimitCny: number | null;
  afterTotalLimitCny: number | null;
  beforeUsedCostCny: number;
  afterUsedCostCny: number;
}): QuotaAdjustmentRecord | null {
  const {
    now,
    targetType,
    targetId,
    targetName,
    input,
    beforeTotalLimitCny,
    afterTotalLimitCny,
    beforeUsedCostCny,
    afterUsedCostCny,
  } = params;

  const resetUsed = input.resetUsed === true;
  const totalLimitChanged = afterTotalLimitCny !== beforeTotalLimitCny;
  const usedCostChanged = afterUsedCostCny !== beforeUsedCostCny;
  if (!resetUsed && !totalLimitChanged && !usedCostChanged) {
    return null;
  }

  const deltaTotalLimitCny = totalLimitChanged
    ? normalizeZero(
        roundMicroCny((afterTotalLimitCny ?? 0) - (beforeTotalLimitCny ?? 0)),
      )
    : null;
  const deltaUsedCostCny =
    usedCostChanged || resetUsed
      ? normalizeZero(roundMicroCny(afterUsedCostCny - beforeUsedCostCny))
      : null;

  const action: QuotaAdjustmentAction = resetUsed
    ? 'reset_used'
    : deltaUsedCostCny === null
      ? 'limit_change'
      : 'adjust';

  return {
    id: `adj_${crypto.randomBytes(6).toString('hex')}`,
    createdAt: now,
    targetType,
    targetId,
    targetName,
    action,
    deltaTotalLimitCny,
    deltaUsedCostCny,
    beforeTotalLimitCny,
    afterTotalLimitCny,
    beforeUsedCostCny,
    afterUsedCostCny,
    actorUserId: input.actorUserId ? input.actorUserId.trim() || null : null,
    note: normalizeAdjustmentNote(input.note),
  };
}

export function insertQuotaAdjustmentRow(
  db: FlashDatabase,
  rec: QuotaAdjustmentRecord,
): void {
  db.raw
    .prepare(
      `INSERT INTO quota_adjustments (
        id,
        created_at,
        target_type,
        target_id,
        target_name,
        action,
        delta_total_limit_cny,
        delta_used_cost_cny,
        before_total_limit_cny,
        after_total_limit_cny,
        before_used_cost_cny,
        after_used_cost_cny,
        actor_user_id,
        note
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      rec.id,
      rec.createdAt,
      rec.targetType,
      rec.targetId,
      rec.targetName,
      rec.action,
      rec.deltaTotalLimitCny,
      rec.deltaUsedCostCny,
      rec.beforeTotalLimitCny,
      rec.afterTotalLimitCny,
      rec.beforeUsedCostCny,
      rec.afterUsedCostCny,
      rec.actorUserId,
      rec.note,
    );
}

export function mapQuotaAdjustmentRow(
  row: QuotaAdjustmentRow,
): QuotaAdjustmentRecord {
  return {
    id: String(row.id),
    createdAt: Number(row.created_at),
    targetType: row.target_type === 'member' ? 'member' : 'api_key',
    targetId: String(row.target_id),
    targetName: String(row.target_name),
    action:
      row.action === 'reset_used' || row.action === 'limit_change'
        ? row.action
        : 'adjust',
    deltaTotalLimitCny:
      row.delta_total_limit_cny !== null &&
      row.delta_total_limit_cny !== undefined
        ? Number(row.delta_total_limit_cny)
        : null,
    deltaUsedCostCny:
      row.delta_used_cost_cny !== null && row.delta_used_cost_cny !== undefined
        ? Number(row.delta_used_cost_cny)
        : null,
    beforeTotalLimitCny:
      row.before_total_limit_cny !== null &&
      row.before_total_limit_cny !== undefined
        ? Number(row.before_total_limit_cny)
        : null,
    afterTotalLimitCny:
      row.after_total_limit_cny !== null &&
      row.after_total_limit_cny !== undefined
        ? Number(row.after_total_limit_cny)
        : null,
    beforeUsedCostCny: Number(row.before_used_cost_cny ?? 0),
    afterUsedCostCny: Number(row.after_used_cost_cny ?? 0),
    actorUserId: row.actor_user_id ? String(row.actor_user_id) : null,
    note: String(row.note ?? ''),
  };
}

export function resolveLoggedRowCost(
  r: {
    created_at: number;
    input_tokens: number;
    cache_read_tokens: number;
    cache_write_tokens?: number;
    output_tokens: number;
    request_model: string;
    upstream_model: string;
    cost_cny?: number;
    price_multiplier?: number;
    channel_tier: number | null;
    channel_source_type?: string | null;
  },
  rules: ReturnType<FlashDatabase['getSystemSettings']>['modelPricing'],
): { estimatedCostCny: number; paygCostCny: number } {
  const storedCost = Number(r.cost_cny ?? 0);
  const tier =
    r.channel_tier !== null && r.channel_tier !== undefined
      ? Number(r.channel_tier)
      : null;
  const fixedCost = isFixedCostSource({
    sourceType: r.channel_source_type,
    tier,
  });
  if (Number.isFinite(storedCost) && storedCost > 0) {
    return {
      estimatedCostCny: storedCost,
      paygCostCny: fixedCost ? 0 : storedCost,
    };
  }

  const inputTokens = Number(r.input_tokens || 0);
  const outputTokens = Number(r.output_tokens || 0);
  if (inputTokens <= 0 && outputTokens <= 0) {
    return { estimatedCostCny: 0, paygCostCny: 0 };
  }

  const mult = normalizePriceMultiplier(r.price_multiplier);
  const cost = computeSampleCost(
    {
      createdAt: Number(r.created_at),
      inputTokens,
      cacheReadTokens: Number(r.cache_read_tokens || 0),
      cacheWriteTokens: Number(r.cache_write_tokens || 0),
      outputTokens,
      tier,
      sourceType: r.channel_source_type,
      requestModel: r.request_model,
      upstreamModel: r.upstream_model,
    },
    rules,
  );
  return {
    estimatedCostCny: (cost.estimatedPaygCostCny + cost.monthlySavedCny) * mult,
    paygCostCny: cost.estimatedPaygCostCny * mult,
  };
}
