import {
  MICRO_CNY_PER_CNY_INT,
  cnyMicroToCreditsMicroWithTail,
  creditsPerCnyToMicro,
  creditsToCreditsMicro,
  type CreditRoundingMode,
} from '../credits/units.js';
import {
  computeShadowChannelCost,
  extractUpstreamCostFromResponse,
} from '../cost-billing/adapter.js';
import { loadChannelCostConfigFromDb } from '../cost-billing/recorder.js';
import { computeSampleCost, wildcardMatch } from '../pricing.js';
import type { RouteCandidate } from '../router.js';
import {
  evaluateChannelModelAccess,
  type PlanTierAccessContext,
} from '../router/tier-gate.js';
import type { ChannelRecord } from '../../db/repositories.js';
import type { FlashDatabase, SystemSettings } from '../../db/sqlite.js';

export type FailoverPricePolicyMode =
  | 'lower_only'
  | 'capped_pct'
  | 'stable_within_budget'
  | 'locked_channel';

export interface FailoverPricePolicyInput {
  mode?: FailoverPricePolicyMode;
  maxIncreasePct?: number | null;
  maxCredits?: number | null;
}

export interface EffectiveFailoverPolicy {
  mode: FailoverPricePolicyMode;
  lockedChannel: boolean;
  maxIncreasePct: number | null;
  explicitMaxCreditsMicro: number | null;
  sources: string[];
}

export interface CandidatePriceQuote {
  channelId: string;
  sellable: boolean;
  reason: string;
  billingSource: string;
  priceVersion: number;
  saleMultiplier: number;
  saleCreditsPerCny: number;
  creditsMicro: number;
  microCny: number;
}

export interface FailoverEvaluationResult {
  allowed: boolean;
  reason: string;
  errorCode:
    | null
    | 'channel_unpriced'
    | 'failover_channel_locked'
    | 'failover_price_exceeded'
    | 'failover_budget_exceeded'
    | 'failover_unauthorized_model_swap'
    | 'failover_entitlement_denied';
  quote: CandidatePriceQuote;
}

const VALID_POLICY_MODES = new Set<FailoverPricePolicyMode>([
  'lower_only',
  'capped_pct',
  'stable_within_budget',
  'locked_channel',
]);

export function parseFailoverPolicyJson(
  raw: string | null | undefined,
): FailoverPricePolicyInput | null {
  if (!raw || typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return null;
    }
    const mode =
      typeof parsed.mode === 'string' &&
      VALID_POLICY_MODES.has(parsed.mode as FailoverPricePolicyMode)
        ? (parsed.mode as FailoverPricePolicyMode)
        : undefined;
    const maxIncreasePct =
      typeof parsed.maxIncreasePct === 'number' &&
      Number.isFinite(parsed.maxIncreasePct) &&
      parsed.maxIncreasePct >= 0
        ? parsed.maxIncreasePct
        : null;
    const maxCredits =
      typeof parsed.maxCredits === 'number' &&
      Number.isFinite(parsed.maxCredits) &&
      parsed.maxCredits >= 0
        ? parsed.maxCredits
        : null;
    if (!mode && maxIncreasePct === null && maxCredits === null) return null;
    return { mode, maxIncreasePct, maxCredits };
  } catch {
    return null;
  }
}

export function loadFailoverPoliciesFromDb(params: {
  db: FlashDatabase;
  memberId?: string | null;
  apiKeyId?: string | null;
}): {
  sitePolicy: FailoverPricePolicyInput | null;
  memberPolicy: FailoverPricePolicyInput | null;
  keyPolicy: FailoverPricePolicyInput | null;
} {
  let sitePolicy: FailoverPricePolicyInput | null = null;
  let memberPolicy: FailoverPricePolicyInput | null = null;
  let keyPolicy: FailoverPricePolicyInput | null = null;

  try {
    const row = params.db.raw
      .prepare(
        "SELECT value_json FROM settings WHERE key = 'failoverPricePolicy' LIMIT 1",
      )
      .get() as { value_json?: string } | undefined;
    sitePolicy = parseFailoverPolicyJson(row?.value_json);
  } catch {
    sitePolicy = null;
  }

  if (params.memberId) {
    try {
      const row = params.db.raw
        .prepare(
          'SELECT failover_price_policy_json FROM members WHERE id = ? LIMIT 1',
        )
        .get(params.memberId) as { failover_price_policy_json?: string } | undefined;
      memberPolicy = parseFailoverPolicyJson(row?.failover_price_policy_json);
    } catch {
      memberPolicy = null;
    }
  }

  if (params.apiKeyId) {
    try {
      const row = params.db.raw
        .prepare(
          'SELECT failover_price_policy_json FROM api_keys WHERE id = ? LIMIT 1',
        )
        .get(params.apiKeyId) as { failover_price_policy_json?: string } | undefined;
      keyPolicy = parseFailoverPolicyJson(row?.failover_price_policy_json);
    } catch {
      keyPolicy = null;
    }
  }

  return { sitePolicy, memberPolicy, keyPolicy };
}

export function setSiteFailoverPricePolicy(
  db: FlashDatabase,
  policy: FailoverPricePolicyInput | null,
): void {
  if (!policy) {
    db.raw
      .prepare("DELETE FROM settings WHERE key = 'failoverPricePolicy'")
      .run();
    return;
  }
  db.raw
    .prepare(
      `INSERT OR REPLACE INTO settings (key, value_json, updated_at)
       VALUES ('failoverPricePolicy', ?, ?)`,
    )
    .run(JSON.stringify(policy), Date.now());
}

export function setMemberFailoverPricePolicy(
  db: FlashDatabase,
  memberId: string,
  policy: FailoverPricePolicyInput | null,
): void {
  db.raw
    .prepare(
      'UPDATE members SET failover_price_policy_json = ?, updated_at = ? WHERE id = ?',
    )
    .run(policy ? JSON.stringify(policy) : '', Date.now(), memberId);
}

export function setApiKeyFailoverPricePolicy(
  db: FlashDatabase,
  apiKeyId: string,
  policy: FailoverPricePolicyInput | null,
): void {
  db.raw
    .prepare(
      'UPDATE api_keys SET failover_price_policy_json = ? WHERE id = ?',
    )
    .run(policy ? JSON.stringify(policy) : '', apiKeyId);
}

function readHeaderCI(
  headers: Headers | Record<string, string | undefined> | undefined,
  name: string,
): string | null {
  if (!headers) return null;
  if (typeof (headers as Headers).get === 'function') {
    return (headers as Headers).get(name);
  }
  const rec = headers as Record<string, string | undefined>;
  for (const [k, v] of Object.entries(rec)) {
    if (k.toLowerCase() === name.toLowerCase()) return v ?? null;
  }
  return null;
}

export function extractRequestFailoverPolicy(
  headers: Headers | Record<string, string | undefined> | undefined,
): FailoverPricePolicyInput | null {
  if (!headers) return null;
  const rawMode = readHeaderCI(headers, 'x-flash-failover-policy')?.trim().toLowerCase();
  const mode =
    rawMode && VALID_POLICY_MODES.has(rawMode as FailoverPricePolicyMode)
      ? (rawMode as FailoverPricePolicyMode)
      : undefined;
  const rawPct = readHeaderCI(headers, 'x-flash-max-price-increase-pct')?.trim();
  const parsedPct =
    rawPct !== undefined && rawPct !== null && rawPct !== ''
      ? Number(rawPct)
      : NaN;
  const maxIncreasePct =
    Number.isFinite(parsedPct) && parsedPct >= 0 ? parsedPct : null;
  const rawMaxCredits = readHeaderCI(headers, 'x-flash-max-credits')?.trim();
  const parsedCredits =
    rawMaxCredits !== undefined && rawMaxCredits !== null && rawMaxCredits !== ''
      ? Number(rawMaxCredits)
      : NaN;
  const maxCredits =
    Number.isFinite(parsedCredits) && parsedCredits >= 0 ? parsedCredits : null;

  if (!mode && maxIncreasePct === null && maxCredits === null) return null;
  return {
    mode: mode ?? (maxIncreasePct !== null ? 'capped_pct' : undefined),
    maxIncreasePct,
    maxCredits,
  };
}

export function extractPaidFallbackPreference(
  headers: Headers | Record<string, string | undefined> | undefined,
): boolean | null {
  if (!headers) return null;
  const raw = (
    readHeaderCI(headers, 'x-flash-allow-paid-fallback') ??
    readHeaderCI(headers, 'x-flash-paid-fallback') ??
    ''
  )
    .trim()
    .toLowerCase();
  if (!raw) return null;
  if (raw === '0' || raw === 'false' || raw === 'no' || raw === 'deny') {
    return false;
  }
  if (raw === '1' || raw === 'true' || raw === 'yes' || raw === 'allow') {
    return true;
  }
  return null;
}

export function resolveStrictestFailoverPolicy(params: {
  sitePolicy?: FailoverPricePolicyInput | null;
  memberPolicy?: FailoverPricePolicyInput | null;
  keyPolicy?: FailoverPricePolicyInput | null;
  requestPolicy?: FailoverPricePolicyInput | null;
}): EffectiveFailoverPolicy {
  const layers: Array<[string, FailoverPricePolicyInput | null | undefined]> = [
    ['site', params.sitePolicy],
    ['member', params.memberPolicy],
    ['api_key', params.keyPolicy],
    ['request', params.requestPolicy],
  ];

  let lockedChannel = false;
  let maxIncreasePct: number | null = null;
  let explicitMaxCreditsMicro: number | null = null;
  const sources: string[] = [];

  for (const [label, layer] of layers) {
    if (!layer) continue;
    sources.push(label);
    if (layer.mode === 'locked_channel') {
      lockedChannel = true;
    } else if (layer.mode === 'lower_only') {
      maxIncreasePct =
        maxIncreasePct === null ? 0 : Math.min(maxIncreasePct, 0);
    } else if (
      typeof layer.maxIncreasePct === 'number' &&
      Number.isFinite(layer.maxIncreasePct) &&
      layer.maxIncreasePct >= 0
    ) {
      maxIncreasePct =
        maxIncreasePct === null
          ? layer.maxIncreasePct
          : Math.min(maxIncreasePct, layer.maxIncreasePct);
    }
    if (
      typeof layer.maxCredits === 'number' &&
      Number.isFinite(layer.maxCredits) &&
      layer.maxCredits >= 0
    ) {
      const capMicro = creditsToCreditsMicro(layer.maxCredits);
      explicitMaxCreditsMicro =
        explicitMaxCreditsMicro === null
          ? capMicro
          : Math.min(explicitMaxCreditsMicro, capMicro);
    }
  }

  const mode: FailoverPricePolicyMode = lockedChannel
    ? 'locked_channel'
    : maxIncreasePct === 0
      ? 'lower_only'
      : maxIncreasePct !== null
        ? 'capped_pct'
        : 'stable_within_budget';

  return {
    mode,
    lockedChannel,
    maxIncreasePct,
    explicitMaxCreditsMicro,
    sources,
  };
}

export function quoteCandidateChannelForRequest(params: {
  db: FlashDatabase;
  channel: Pick<
    ChannelRecord,
    'id' | 'tier' | 'sourceType' | 'merchantMultiplier'
  >;
  compoundMultiplier: number;
  apiKeyMultiplier: number;
  requestModel: string;
  upstreamModel: string;
  inputTokens: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  outputTokens: number;
  requestUnits?: number;
  settings: SystemSettings;
  ignoreOffPeakDiscount?: boolean;
  responseHeaders?: Headers | Record<string, string | undefined> | null;
  responseBody?: Record<string, unknown> | null;
  now?: number;
}): CandidatePriceQuote {
  const now = params.now ?? Date.now();
  const saleCreditsPerCny = params.settings.credits.saleCreditsPerCny;
  const roundingMode: CreditRoundingMode = params.settings.credits.roundingMode;
  const saleRateMicro = creditsPerCnyToMicro(saleCreditsPerCny);
  const { config, status } = loadChannelCostConfigFromDb(
    params.db,
    params.channel.id,
  );

  if (status === 'unpriced') {
    return {
      channelId: params.channel.id,
      sellable: false,
      reason: '该渠道尚无可靠计费来源（unpriced），禁止自动卖出',
      billingSource: 'unpriced',
      priceVersion: config.priceVersion,
      saleMultiplier: config.saleMultiplier,
      saleCreditsPerCny,
      creditsMicro: 0,
      microCny: 0,
    };
  }

  const hasExplicitChannelCostConfig =
    status === 'priced' &&
    (config.independentPricing ||
      config.syncedPriceTable.length > 0 ||
      config.manualBasePrices.length > 0 ||
      Boolean(params.responseHeaders || params.responseBody));

  if (hasExplicitChannelCostConfig) {
    const signal = extractUpstreamCostFromResponse({
      responseHeaders: params.responseHeaders,
      responseBody: params.responseBody,
      defaultUnit: config.purchaseUnitName,
    });
    const shadow = computeShadowChannelCost({
      config,
      sourceType: params.channel.sourceType,
      requestModel: params.requestModel,
      upstreamModel: params.upstreamModel,
      inputTokens: params.inputTokens,
      cacheReadTokens: params.cacheReadTokens ?? 0,
      cacheWriteTokens: params.cacheWriteTokens ?? 0,
      outputTokens: params.outputTokens,
      signal,
      saleCreditsPerCny,
      roundingMode,
    });
    if (
      shadow.canAutoSell &&
      shadow.shadowSaleCreditsMicro !== null &&
      (shadow.costState === 'confirmed' || shadow.costState === 'confirmed_zero')
    ) {
      const keyMult =
        Number.isFinite(params.apiKeyMultiplier) && params.apiKeyMultiplier >= 0
          ? params.apiKeyMultiplier
          : 1;
      const creditsMicro = Math.max(
        0,
        Math.round(shadow.shadowSaleCreditsMicro * keyMult),
      );
      const microCny = Math.max(
        0,
        Math.round(
          (creditsMicro * MICRO_CNY_PER_CNY_INT) / Math.max(1, saleRateMicro),
        ),
      );
      return {
        channelId: params.channel.id,
        sellable: true,
        reason: '',
        billingSource: shadow.billingSource,
        priceVersion: config.priceVersion,
        saleMultiplier: shadow.saleMultiplier,
        saleCreditsPerCny,
        creditsMicro,
        microCny,
      };
    }
  }

  const sample = computeSampleCost(
    {
      createdAt: now,
      inputTokens: Math.max(0, Math.round(params.inputTokens)),
      cacheReadTokens: Math.max(0, Math.round(params.cacheReadTokens ?? 0)),
      cacheWriteTokens: Math.max(0, Math.round(params.cacheWriteTokens ?? 0)),
      outputTokens: Math.max(0, Math.round(params.outputTokens)),
      requestUnits: params.requestUnits ?? 1,
      tier: params.channel.tier,
      sourceType: params.channel.sourceType,
      requestModel: params.requestModel,
      upstreamModel: params.upstreamModel,
    },
    params.settings.modelPricing,
  );
  const rawBaseCny =
    sample.estimatedPaygCostCny +
    sample.monthlySavedCny +
    (params.ignoreOffPeakDiscount ? sample.offPeakSavedCny : 0);
  const compound =
    Number.isFinite(params.compoundMultiplier) && params.compoundMultiplier > 0
      ? params.compoundMultiplier
      : 1;
  const keyMult =
    Number.isFinite(params.apiKeyMultiplier) && params.apiKeyMultiplier >= 0
      ? params.apiKeyMultiplier
      : 1;
  const microCny = Math.max(
    0,
    Math.round(rawBaseCny * compound * keyMult * 1_000_000),
  );
  const conv = cnyMicroToCreditsMicroWithTail(
    microCny,
    saleRateMicro,
    roundingMode,
  );

  return {
    channelId: params.channel.id,
    sellable: true,
    reason: '',
    billingSource: 'model_pricing',
    priceVersion: config.priceVersion,
    saleMultiplier: compound,
    saleCreditsPerCny,
    creditsMicro: conv.creditsMicro,
    microCny,
  };
}

export function evaluateFailoverCandidate(params: {
  candidateIndex: number;
  policy: EffectiveFailoverPolicy;
  firstPhysicalChannelId: string;
  firstQuoteCreditsMicro: number;
  candidate: RouteCandidate;
  candidateQuote: CandidatePriceQuote;
  authorizedMaxCreditsMicro: number | null;
  tierCtx: PlanTierAccessContext;
  requestedModel: string;
  isRoutingGroup: boolean;
}): FailoverEvaluationResult {
  const {
    candidateIndex,
    policy,
    firstPhysicalChannelId,
    firstQuoteCreditsMicro,
    candidate,
    candidateQuote,
    authorizedMaxCreditsMicro,
    tierCtx,
    requestedModel,
    isRoutingGroup,
  } = params;

  if (!candidateQuote.sellable) {
    return {
      allowed: false,
      reason: candidateQuote.reason || '渠道未定价，禁止自动卖出',
      errorCode: 'channel_unpriced',
      quote: candidateQuote,
    };
  }

  const access = evaluateChannelModelAccess(
    candidate.entryChannel,
    requestedModel,
    tierCtx,
  );
  if (!access.allowed) {
    return {
      allowed: false,
      reason: '候选渠道不满足当前请求模型/资源等级/定向券适用范围',
      errorCode: 'failover_entitlement_denied',
      quote: candidateQuote,
    };
  }

  if (!isRoutingGroup && candidate.resolvedUpstreamModel) {
    const reqLower = requestedModel.trim().toLowerCase();
    const resLower = candidate.resolvedUpstreamModel.trim().toLowerCase();
    if (reqLower && resLower && reqLower !== resLower) {
      const chainChannels =
        candidate.chainChannels && candidate.chainChannels.length > 0
          ? candidate.chainChannels
          : [candidate.entryChannel, candidate.physicalChannel];
      const mapped = chainChannels.some(
        (ch) =>
          Object.prototype.hasOwnProperty.call(
            ch.modelMap ?? {},
            requestedModel,
          ) ||
          Object.keys(ch.modelMap ?? {}).some(
            (k) => k.toLowerCase() === reqLower,
          ),
      );
      const explicitChannelModel = chainChannels.some(
        (ch) =>
          ch.upstreamModel &&
          ch.upstreamModel !== '*' &&
          ch.upstreamModel.trim().toLowerCase() === resLower &&
          (ch.modelPatterns.length === 0 ||
            ch.modelPatterns.some((p) => wildcardMatch(p, requestedModel))),
      );
      if (!mapped && !explicitChannelModel) {
        return {
          allowed: false,
          reason: `禁止未经授权将模型 ${requestedModel} 切换为 ${candidate.resolvedUpstreamModel}`,
          errorCode: 'failover_unauthorized_model_swap',
          quote: candidateQuote,
        };
      }
    }
  }

  const effectiveBudgetCap =
    policy.explicitMaxCreditsMicro !== null && authorizedMaxCreditsMicro !== null
      ? Math.min(policy.explicitMaxCreditsMicro, authorizedMaxCreditsMicro)
      : (policy.explicitMaxCreditsMicro ?? authorizedMaxCreditsMicro);
  if (
    effectiveBudgetCap !== null &&
    candidateQuote.creditsMicro > effectiveBudgetCap
  ) {
    return {
      allowed: false,
      reason: `候选渠道报价 (${(candidateQuote.creditsMicro / 10_000).toFixed(2)} 积分) 超出已授权预算上限 (${(effectiveBudgetCap / 10_000).toFixed(2)} 积分)`,
      errorCode: 'failover_budget_exceeded',
      quote: candidateQuote,
    };
  }

  if (candidateIndex > 0) {
    if (
      policy.lockedChannel &&
      candidate.physicalChannel.id !== firstPhysicalChannelId
    ) {
      return {
        allowed: false,
        reason: '当前策略为锁定渠道（locked_channel），禁止跨渠道切源',
        errorCode: 'failover_channel_locked',
        quote: candidateQuote,
      };
    }

    if (policy.maxIncreasePct !== null && firstQuoteCreditsMicro > 0) {
      const maxAllowedCreditsMicro = Math.floor(
        (firstQuoteCreditsMicro * (100 + policy.maxIncreasePct)) / 100,
      );
      if (candidateQuote.creditsMicro > maxAllowedCreditsMicro) {
        return {
          allowed: false,
          reason: `切源候选报价 (${(candidateQuote.creditsMicro / 10_000).toFixed(2)} 积分) 超过首报 (${(firstQuoteCreditsMicro / 10_000).toFixed(2)} 积分) 的 +${policy.maxIncreasePct}% 限幅上限`,
          errorCode: 'failover_price_exceeded',
          quote: candidateQuote,
        };
      }
    }
  }

  return {
    allowed: true,
    reason: '',
    errorCode: null,
    quote: candidateQuote,
  };
}
