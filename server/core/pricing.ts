import { isBeijingOffPeak } from './time.js';

const WILDCARD_REGEX_CACHE_MAX = 500;
const wildcardRegexCache = new Map<string, RegExp>();

/**
 * Case-insensitive `*` wildcard match (moved here from router.ts so pricing
 * stays a leaf: this breaks the settings-types → pricing → router → scoring
 * → cost-quality import cycle that corrupted DEFAULT_SYSTEM_SETTINGS under
 * certain import orders). router.ts re-exports it for compatibility.
 */
export function wildcardMatch(pattern: string, value: string): boolean {
  const p = pattern.trim().toLowerCase();
  const v = value.trim().toLowerCase();
  if (!p) return false;
  if (p === v) return true;
  if (!p.includes('*')) return false;
  if (p === '*') return true;

  let re = wildcardRegexCache.get(p);
  if (!re) {
    const escaped = p.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
    re = new RegExp(`^${escaped}$`, 'i');
    if (wildcardRegexCache.size >= WILDCARD_REGEX_CACHE_MAX) {
      const oldestKey = wildcardRegexCache.keys().next().value;
      if (oldestKey !== undefined) {
        wildcardRegexCache.delete(oldestKey);
      }
    }
    wildcardRegexCache.set(p, re);
  }
  return re.test(v);
}

export interface ModelPricingRule {
  pattern: string;
  label: string;
  inputPerM: number; // CNY per 1M uncached input tokens
  cacheReadPerM: number; // CNY per 1M cache-hit input tokens
  cacheWritePerM?: number; // CNY per 1M cache-creation input tokens (defaults to inputPerM)
  outputPerM: number; // CNY per 1M output tokens
  perRequestCny?: number; // Optional fixed CNY per request / per generated image unit
  offPeakDiscount: boolean; // Whether Beijing 00:30-08:30 50% off applies
}

export const OFF_PEAK_DISCOUNT_FACTOR = 0.5;
export const MAX_IMAGE_OUTPUT_TOKENS_PER_UNIT = 8_192;

export const DEFAULT_MODEL_PRICING: ModelPricingRule[] = [
  {
    pattern: '*flash*',
    label: 'DeepSeek Flash',
    inputPerM: 1.0,
    cacheReadPerM: 0.02,
    outputPerM: 4.0,
    offPeakDiscount: true,
  },
  {
    pattern: '*reasoner*',
    label: 'DeepSeek Reasoner / R1',
    inputPerM: 4.0,
    cacheReadPerM: 1.0,
    outputPerM: 16.0,
    offPeakDiscount: true,
  },
  {
    pattern: '*pro*',
    label: 'Pro / 高阶模型',
    inputPerM: 4.0,
    cacheReadPerM: 0.4,
    outputPerM: 16.0,
    offPeakDiscount: true,
  },
  {
    pattern: '*',
    label: '默认参考价',
    inputPerM: 1.0,
    cacheReadPerM: 0.02,
    outputPerM: 4.0,
    offPeakDiscount: true,
  },
];

export const FALLBACK_PRICING_RULE: ModelPricingRule =
  DEFAULT_MODEL_PRICING[DEFAULT_MODEL_PRICING.length - 1];

export const MAINSTREAM_RELAY_PRICING_PRESETS: ModelPricingRule[] = [
  {
    pattern: '*claude*opus*',
    label: 'Claude Opus',
    inputPerM: 108,
    cacheReadPerM: 10.8,
    cacheWritePerM: 135,
    outputPerM: 540,
    offPeakDiscount: false,
  },
  {
    pattern: '*claude*sonnet*',
    label: 'Claude Sonnet',
    inputPerM: 21.6,
    cacheReadPerM: 2.16,
    cacheWritePerM: 27,
    outputPerM: 108,
    offPeakDiscount: false,
  },
  {
    pattern: '*claude*haiku*',
    label: 'Claude Haiku',
    inputPerM: 5.8,
    cacheReadPerM: 0.58,
    cacheWritePerM: 7.25,
    outputPerM: 29,
    offPeakDiscount: false,
  },
  {
    pattern: '*gpt-5*',
    label: 'GPT-5 系列',
    inputPerM: 9.0,
    cacheReadPerM: 0.9,
    outputPerM: 72,
    offPeakDiscount: false,
  },
  {
    pattern: '*gpt-4o-mini*',
    label: 'GPT-4o Mini',
    inputPerM: 1.1,
    cacheReadPerM: 0.55,
    outputPerM: 4.4,
    offPeakDiscount: false,
  },
  {
    pattern: '*gpt-4o*',
    label: 'GPT-4o',
    inputPerM: 18,
    cacheReadPerM: 9,
    outputPerM: 72,
    offPeakDiscount: false,
  },
  {
    pattern: '*gpt-4.1*',
    label: 'GPT-4.1',
    inputPerM: 14.4,
    cacheReadPerM: 3.6,
    outputPerM: 57.6,
    offPeakDiscount: false,
  },
  {
    pattern: '*o1-pro*',
    label: 'OpenAI o1 Pro 推理',
    inputPerM: 1080,
    cacheReadPerM: 540,
    outputPerM: 4320,
    offPeakDiscount: false,
  },
  {
    pattern: '*o1-mini*',
    label: 'OpenAI o1 Mini 推理',
    inputPerM: 7.92,
    cacheReadPerM: 3.96,
    outputPerM: 31.68,
    offPeakDiscount: false,
  },
  {
    pattern: '*o1*',
    label: 'OpenAI o1 推理',
    inputPerM: 108,
    cacheReadPerM: 54,
    outputPerM: 432,
    offPeakDiscount: false,
  },
  {
    pattern: '*o3*',
    label: 'OpenAI o3 推理',
    inputPerM: 14.4,
    cacheReadPerM: 3.6,
    outputPerM: 57.6,
    offPeakDiscount: false,
  },
  {
    pattern: '*o4*',
    label: 'OpenAI o4 推理',
    inputPerM: 14.4,
    cacheReadPerM: 3.6,
    outputPerM: 57.6,
    offPeakDiscount: false,
  },
  {
    pattern: '*gemini*2.5*pro*',
    label: 'Gemini 2.5 Pro',
    inputPerM: 9.0,
    cacheReadPerM: 2.25,
    outputPerM: 72,
    offPeakDiscount: false,
  },
  {
    pattern: '*gemini*2.5*flash*',
    label: 'Gemini 2.5 Flash',
    inputPerM: 1.1,
    cacheReadPerM: 0.28,
    outputPerM: 4.4,
    offPeakDiscount: false,
  },
  {
    pattern: '*text-embedding-3-large*',
    label: 'OpenAI Embedding 3 Large',
    inputPerM: 0.94,
    cacheReadPerM: 0.94,
    outputPerM: 0,
    offPeakDiscount: false,
  },
  {
    pattern: '*text-embedding-3-small*',
    label: 'OpenAI Embedding 3 Small',
    inputPerM: 0.15,
    cacheReadPerM: 0.15,
    outputPerM: 0,
    offPeakDiscount: false,
  },
  {
    pattern: '*bge-m3*',
    label: 'BGE-M3 向量嵌入',
    inputPerM: 0.1,
    cacheReadPerM: 0.1,
    outputPerM: 0,
    offPeakDiscount: false,
  },
  {
    pattern: '*embedding*',
    label: '通用向量嵌入 (Embedding)',
    inputPerM: 0.2,
    cacheReadPerM: 0.2,
    outputPerM: 0,
    offPeakDiscount: false,
  },
  {
    pattern: '*rerank*',
    label: '通用检索重排 (Rerank)',
    inputPerM: 0.5,
    cacheReadPerM: 0.5,
    outputPerM: 0,
    offPeakDiscount: false,
  },
  {
    pattern: '*gpt-image*',
    label: 'OpenAI GPT Image 文生图',
    inputPerM: 0,
    cacheReadPerM: 0,
    outputPerM: 0,
    perRequestCny: 0.28,
    offPeakDiscount: false,
  },
  {
    pattern: '*dall-e-3*',
    label: 'DALL·E 3 文生图',
    inputPerM: 0,
    cacheReadPerM: 0,
    outputPerM: 0,
    perRequestCny: 0.28,
    offPeakDiscount: false,
  },
  {
    pattern: '*flux*',
    label: 'FLUX 文生图',
    inputPerM: 0,
    cacheReadPerM: 0,
    outputPerM: 0,
    perRequestCny: 0.05,
    offPeakDiscount: false,
  },
  {
    pattern: '*tts-1-hd*',
    label: 'OpenAI TTS-1 HD 语音合成',
    inputPerM: 216,
    cacheReadPerM: 216,
    outputPerM: 0,
    offPeakDiscount: false,
  },
  {
    pattern: '*tts*',
    label: '通用 TTS 语音合成',
    inputPerM: 108,
    cacheReadPerM: 108,
    outputPerM: 0,
    offPeakDiscount: false,
  },
  {
    pattern: '*whisper*',
    label: 'Whisper 语音转写',
    inputPerM: 30,
    cacheReadPerM: 30,
    outputPerM: 0,
    perRequestCny: 0.04,
    offPeakDiscount: false,
  },
  {
    pattern: '*transcribe*',
    label: 'GPT-4o 语音转写',
    inputPerM: 18,
    cacheReadPerM: 18,
    outputPerM: 72,
    offPeakDiscount: false,
  },
];

export const DEFAULT_SAFE_MODEL_PRICING: ModelPricingRule[] = [
  ...MAINSTREAM_RELAY_PRICING_PRESETS,
  ...DEFAULT_MODEL_PRICING,
];

export type ChannelSourceTypeLike =
  | 'official_payg'
  | 'subscription_relay'
  | 'self_hosted'
  | string
  | null
  | undefined;

export function isFixedCostSource(
  channelOrSource:
    | { sourceType?: ChannelSourceTypeLike; tier?: number | null }
    | ChannelSourceTypeLike,
): boolean {
  if (typeof channelOrSource === 'string') {
    const trimmed = channelOrSource.trim();
    return trimmed === 'subscription_relay' || trimmed === 'self_hosted';
  }
  if (!channelOrSource || typeof channelOrSource !== 'object') {
    return false;
  }
  const st = channelOrSource.sourceType;
  if (typeof st === 'string' && st.trim().length > 0) {
    const trimmed = st.trim();
    return trimmed === 'subscription_relay' || trimmed === 'self_hosted';
  }
  return channelOrSource.tier === 1;
}

export interface SavingsLogSample {
  createdAt: number;
  inputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens?: number;
  outputTokens: number;
  requestUnits?: number;
  tier: number | null;
  sourceType?: ChannelSourceTypeLike;
  requestModel?: string | null;
  upstreamModel?: string | null;
  /** When true, bypasses Beijing off-peak 0.5x discount (e.g. monthly plan peak valuation). */
  ignoreOffPeakDiscount?: boolean;
}

export interface ModelCostBreakdown {
  model: string;
  pricingLabel: string;
  requests: number;
  inputTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  cacheHitRate: number;
  baselineCostCny: number;
  estimatedPaygCostCny: number;
  totalSavedCny: number;
}

export interface SavingsBreakdown {
  baselineCostCny: number;
  cacheSavedCny: number;
  offPeakSavedCny: number;
  monthlySavedCny: number;
  estimatedPaygCostCny: number;
  totalSavedCny: number;
  offPeakRequests: number;
  totalRequests: number;
  offPeakRequestRatio: number;
  byModel: ModelCostBreakdown[];
}

export interface SampleCostResult {
  rule: ModelPricingRule;
  baselineCostCny: number;
  cacheSavedCny: number;
  offPeakSavedCny: number;
  monthlySavedCny: number;
  estimatedPaygCostCny: number;
  totalSavedCny: number;
  offPeak: boolean;
}

export function roundCny(val: number): number {
  return Math.round(val * 10_000) / 10_000;
}

export function sanitizePricingRules(
  raw: unknown,
  fallback: ModelPricingRule[] = DEFAULT_MODEL_PRICING,
): ModelPricingRule[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    return fallback.map((r) => ({ ...r }));
  }
  const cleaned: ModelPricingRule[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    const pattern = typeof obj.pattern === 'string' ? obj.pattern.trim() : '';
    if (!pattern) continue;
    const inputPerM = Number(obj.inputPerM);
    const cacheReadPerM = Number(obj.cacheReadPerM);
    const outputPerM = Number(obj.outputPerM);
    if (
      !Number.isFinite(inputPerM) ||
      inputPerM < 0 ||
      !Number.isFinite(cacheReadPerM) ||
      cacheReadPerM < 0 ||
      !Number.isFinite(outputPerM) ||
      outputPerM < 0
    ) {
      continue;
    }
    const label =
      typeof obj.label === 'string' && obj.label.trim()
        ? obj.label.trim().slice(0, 60)
        : pattern;
    const rule: ModelPricingRule = {
      pattern: pattern.slice(0, 120),
      label,
      inputPerM: Math.round(inputPerM * 10_000) / 10_000,
      cacheReadPerM: Math.round(cacheReadPerM * 10_000) / 10_000,
      outputPerM: Math.round(outputPerM * 10_000) / 10_000,
      offPeakDiscount: obj.offPeakDiscount !== false,
    };
    if (
      obj.cacheWritePerM !== undefined &&
      obj.cacheWritePerM !== null &&
      obj.cacheWritePerM !== ''
    ) {
      const cacheWritePerM = Number(obj.cacheWritePerM);
      if (
        Number.isFinite(cacheWritePerM) &&
        cacheWritePerM >= 0 &&
        cacheWritePerM <= 10_000
      ) {
        rule.cacheWritePerM = Math.round(cacheWritePerM * 10_000) / 10_000;
      }
    }
    if (
      obj.perRequestCny !== undefined &&
      obj.perRequestCny !== null &&
      obj.perRequestCny !== ''
    ) {
      const perRequestCny = Number(obj.perRequestCny);
      if (
        Number.isFinite(perRequestCny) &&
        perRequestCny > 0 &&
        perRequestCny <= 1_000
      ) {
        rule.perRequestCny = Math.round(perRequestCny * 10_000) / 10_000;
      }
    }
    cleaned.push(rule);
  }
  return cleaned.length > 0 ? cleaned : fallback.map((r) => ({ ...r }));
}

const PRICING_REASONING_SUFFIXES = [
  '-nothinking',
  '-thinking',
  '-minimal',
  '-medium',
  '-xhigh',
  '-high',
  '-none',
  '-low',
];

function stripReasoningSuffixForPricing(model: string | null | undefined): string | null {
  const trimmed = model?.trim();
  if (!trimmed) return null;
  const lower = trimmed.toLowerCase();
  for (const suffix of PRICING_REASONING_SUFFIXES) {
    if (lower.endsWith(suffix)) {
      const base = trimmed.slice(0, trimmed.length - suffix.length);
      if (
        base.length >= 2 &&
        !base.endsWith('-') &&
        !base.endsWith('/') &&
        !base.endsWith(':')
      ) {
        return base;
      }
    }
  }
  return null;
}

function stripProviderModelPrefix(model: string): string | null {
  const trimmed = model.trim();
  const slashIdx = trimmed.indexOf('/');
  if (slashIdx <= 0 || slashIdx >= trimmed.length - 1) return null;
  const prefix = trimmed.slice(0, slashIdx).toLowerCase();
  // Never treat virtual routing group names like `auto/flash` as a provider prefix
  if (prefix === 'auto') return null;
  const rest = trimmed.slice(slashIdx + 1).trim();
  return rest.length > 0 ? rest : null;
}

export function resolvePricingRule(
  requestModel: string | null | undefined,
  upstreamModel: string | null | undefined,
  rules: ModelPricingRule[] = DEFAULT_MODEL_PRICING,
): ModelPricingRule {
  // P0-1 & P0-4: Prioritize the actual routed `upstreamModel` (full name, stripped
  // provider/@channel prefix, and stripped reasoning suffix like `-high`/`-thinking`)
  // over `requestModel` so virtual routing groups (`auto/flash`), pinned `@channel/model`,
  // and suffixed models never under-bill via the catch-all `*` rule.
  const candidates: string[] = [];
  const pushUnique = (val: string | null | undefined) => {
    const trimmed = val?.trim();
    if (trimmed && !candidates.includes(trimmed)) {
      candidates.push(trimmed);
    }
  };
  const pushModelVariants = (raw: string) => {
    pushUnique(raw);
    const noPrefix = stripProviderModelPrefix(raw);
    pushUnique(noPrefix);
    pushUnique(stripReasoningSuffixForPricing(raw));
    if (noPrefix) {
      pushUnique(stripReasoningSuffixForPricing(noPrefix));
    }
  };
  const upstreamTrimmed = upstreamModel?.trim();
  const requestTrimmed = requestModel?.trim();
  if (upstreamTrimmed) {
    pushModelVariants(upstreamTrimmed);
  }
  if (requestTrimmed) {
    // Do not let a virtual routing group name (`auto/*`) masquerade as a model
    // rule if an actual upstream model was provided; only allow it as a last resort
    // when no upstream model exists.
    const isVirtualGroupName = requestTrimmed.toLowerCase().startsWith('auto/');
    if (!isVirtualGroupName || !upstreamTrimmed) {
      pushModelVariants(requestTrimmed);
    }
  }

  const effectiveRules = rules.length > 0 ? rules : DEFAULT_MODEL_PRICING;

  // First try non-catch-all rules against upstreamModel then requestModel
  for (const model of candidates) {
    for (const rule of effectiveRules) {
      if (rule.pattern.trim() === '*') continue;
      if (wildcardMatch(rule.pattern, model)) {
        return rule;
      }
    }
  }

  // Fallback to catch-all `*` rule if present
  const catchAll = effectiveRules.find((r) => r.pattern.trim() === '*');
  if (catchAll) return catchAll;
  return effectiveRules[0] ?? FALLBACK_PRICING_RULE;
}

export function computeSampleCost(
  row: SavingsLogSample,
  rules: ModelPricingRule[] = DEFAULT_MODEL_PRICING,
): SampleCostResult {
  const rule = resolvePricingRule(row.requestModel, row.upstreamModel, rules);
  const rawInput = Number(row.inputTokens);
  const input = Number.isFinite(rawInput) && rawInput > 0 ? rawInput : 0;
  const rawCacheRead = Number(row.cacheReadTokens);
  const cacheRead =
    Number.isFinite(rawCacheRead) && rawCacheRead > 0
      ? Math.min(rawCacheRead, input)
      : 0;
  const remainingInput = Math.max(0, input - cacheRead);
  const rawCacheWrite = Number(row.cacheWriteTokens);
  const cacheWrite =
    Number.isFinite(rawCacheWrite) && rawCacheWrite > 0
      ? Math.min(rawCacheWrite, remainingInput)
      : 0;
  const regularInput = Math.max(0, remainingInput - cacheWrite);
  const rawOutput = Number(row.outputTokens);
  const output = Number.isFinite(rawOutput) && rawOutput > 0 ? rawOutput : 0;
  const effectiveCacheWritePerM =
    rule.cacheWritePerM !== undefined &&
    Number.isFinite(rule.cacheWritePerM) &&
    rule.cacheWritePerM >= 0
      ? rule.cacheWritePerM
      : rule.inputPerM;

  const rawUnits = row.requestUnits;
  const units =
    rawUnits === undefined
      ? 1
      : Number.isFinite(rawUnits) && rawUnits >= 0
        ? rawUnits
        : 0;
  const perRequestBase =
    rule.perRequestCny !== undefined &&
    Number.isFinite(rule.perRequestCny) &&
    rule.perRequestCny > 0
      ? rule.perRequestCny * units
      : 0;

  const noCachePeak =
    ((regularInput + cacheRead) * rule.inputPerM +
      cacheWrite * effectiveCacheWritePerM +
      output * rule.outputPerM) /
      1_000_000 +
    perRequestBase;
  const withCachePeak =
    (regularInput * rule.inputPerM +
      cacheWrite * effectiveCacheWritePerM +
      cacheRead * rule.cacheReadPerM +
      output * rule.outputPerM) /
      1_000_000 +
    perRequestBase;

  const offPeak = isBeijingOffPeak(row.createdAt);
  const afterPeriod =
    !row.ignoreOffPeakDiscount && offPeak && rule.offPeakDiscount
      ? withCachePeak * OFF_PEAK_DISCOUNT_FACTOR
      : withCachePeak;

  const cacheSaved = Math.max(0, noCachePeak - withCachePeak);
  const offPeakSaved = Math.max(0, withCachePeak - afterPeriod);
  const fixedCost = isFixedCostSource(row);
  const monthlySaved = fixedCost ? afterPeriod : 0;
  const estimatedPayg = fixedCost ? 0 : afterPeriod;
  const totalSaved = Math.max(0, noCachePeak - estimatedPayg);

  return {
    rule,
    baselineCostCny: noCachePeak,
    cacheSavedCny: cacheSaved,
    offPeakSavedCny: offPeakSaved,
    monthlySavedCny: monthlySaved,
    estimatedPaygCostCny: estimatedPayg,
    totalSavedCny: totalSaved,
    offPeak,
  };
}

export function computeSavingsBreakdown(
  rows: SavingsLogSample[],
  rules: ModelPricingRule[] = DEFAULT_MODEL_PRICING,
): SavingsBreakdown {
  let baselineCostCny = 0;
  let cacheSavedCny = 0;
  let offPeakSavedCny = 0;
  let monthlySavedCny = 0;
  let estimatedPaygCostCny = 0;
  let offPeakRequests = 0;

  const modelAgg = new Map<
    string,
    {
      model: string;
      pricingLabel: string;
      requests: number;
      inputTokens: number;
      cacheReadTokens: number;
      outputTokens: number;
      baselineCostCny: number;
      estimatedPaygCostCny: number;
    }
  >();

  for (const row of rows) {
    const cost = computeSampleCost(row, rules);
    if (cost.offPeak) offPeakRequests += 1;

    baselineCostCny += cost.baselineCostCny;
    cacheSavedCny += cost.cacheSavedCny;
    offPeakSavedCny += cost.offPeakSavedCny;
    monthlySavedCny += cost.monthlySavedCny;
    estimatedPaygCostCny += cost.estimatedPaygCostCny;

    const modelKey =
      row.requestModel?.trim() || row.upstreamModel?.trim() || 'unknown';
    const existing = modelAgg.get(modelKey);
    const input = Math.max(0, Number(row.inputTokens || 0));
    const cacheRead = Math.min(input, Math.max(0, Number(row.cacheReadTokens || 0)));
    const output = Math.max(0, Number(row.outputTokens || 0));

    if (existing) {
      existing.requests += 1;
      existing.inputTokens += input;
      existing.cacheReadTokens += cacheRead;
      existing.outputTokens += output;
      existing.baselineCostCny += cost.baselineCostCny;
      existing.estimatedPaygCostCny += cost.estimatedPaygCostCny;
    } else {
      modelAgg.set(modelKey, {
        model: modelKey,
        pricingLabel: cost.rule.label,
        requests: 1,
        inputTokens: input,
        cacheReadTokens: cacheRead,
        outputTokens: output,
        baselineCostCny: cost.baselineCostCny,
        estimatedPaygCostCny: cost.estimatedPaygCostCny,
      });
    }
  }

  const totalSavedCny = Math.max(0, baselineCostCny - estimatedPaygCostCny);
  const totalRequests = rows.length;
  const byModel: ModelCostBreakdown[] = Array.from(modelAgg.values())
    .map((m) => ({
      model: m.model,
      pricingLabel: m.pricingLabel,
      requests: m.requests,
      inputTokens: m.inputTokens,
      cacheReadTokens: m.cacheReadTokens,
      outputTokens: m.outputTokens,
      cacheHitRate: m.inputTokens > 0 ? Math.min(1, m.cacheReadTokens / m.inputTokens) : 0,
      baselineCostCny: roundCny(m.baselineCostCny),
      estimatedPaygCostCny: roundCny(m.estimatedPaygCostCny),
      totalSavedCny: roundCny(Math.max(0, m.baselineCostCny - m.estimatedPaygCostCny)),
    }))
    .sort((a, b) => b.baselineCostCny - a.baselineCostCny || b.requests - a.requests);

  return {
    baselineCostCny: roundCny(baselineCostCny),
    cacheSavedCny: roundCny(cacheSavedCny),
    offPeakSavedCny: roundCny(offPeakSavedCny),
    monthlySavedCny: roundCny(monthlySavedCny),
    estimatedPaygCostCny: roundCny(estimatedPaygCostCny),
    totalSavedCny: roundCny(totalSavedCny),
    offPeakRequests,
    totalRequests,
    offPeakRequestRatio:
      totalRequests > 0 ? offPeakRequests / totalRequests : 0,
    byModel,
  };
}
