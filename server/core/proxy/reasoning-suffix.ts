import type { SystemSettings } from '../../db/sqlite.js';
import type { ChannelProtocol } from '../presets.js';
import { wildcardMatch } from '../pricing.js';
import type { ResolvedChannelEntry } from '../router/visibility-resale.js';

export type ReasoningSuffixLevel =
  | 'none'
  | 'nothinking'
  | 'minimal'
  | 'low'
  | 'medium'
  | 'thinking'
  | 'high'
  | 'xhigh';

export type OpenAiReasoningEffort =
  | 'none'
  | 'minimal'
  | 'low'
  | 'medium'
  | 'high'
  | 'xhigh';

export interface ReasoningSuffixResolution {
  rawModel: string;
  baseModel: string;
  suffix: string | null;
  level: ReasoningSuffixLevel | null;
  stripped: boolean;
  preservedExplicit: boolean;
}

const SUFFIX_TABLE: ReadonlyArray<{
  suffix: string;
  level: ReasoningSuffixLevel;
}> = [
  { suffix: '-nothinking', level: 'nothinking' },
  { suffix: '-thinking', level: 'thinking' },
  { suffix: '-minimal', level: 'minimal' },
  { suffix: '-medium', level: 'medium' },
  { suffix: '-xhigh', level: 'xhigh' },
  { suffix: '-high', level: 'high' },
  { suffix: '-none', level: 'none' },
  { suffix: '-low', level: 'low' },
];

const SUFFIX_BUDGET_TOKENS: Readonly<Record<ReasoningSuffixLevel, number>> = {
  none: 0,
  nothinking: 0,
  minimal: 1024,
  low: 2048,
  medium: 8192,
  thinking: 10240,
  high: 16384,
  xhigh: 32768,
};

const SUFFIX_OPENAI_EFFORT: Readonly<
  Record<ReasoningSuffixLevel, OpenAiReasoningEffort>
> = {
  none: 'none',
  nothinking: 'none',
  minimal: 'minimal',
  low: 'low',
  medium: 'medium',
  thinking: 'medium',
  high: 'high',
  xhigh: 'xhigh',
};

const ANTHROPIC_MIN_OUTPUT_HEADROOM = 4096;
const MAX_OUTPUT_TOKEN_CAP = 1_000_000;
const NON_STREAM_AUTO_INJECT_THRESHOLD = 65_536;
export const OPENAI_REASONING_MODEL_RE =
  /(?:^|\/)(?:o[1-9](?:[-.]|$)|gpt-5(?:[-.]|$))/i;

export function getReasoningSuffixBudgetTokens(
  level: ReasoningSuffixLevel,
): number {
  return SUFFIX_BUDGET_TOKENS[level];
}

export function getOpenAiReasoningEffort(
  level: ReasoningSuffixLevel,
): OpenAiReasoningEffort {
  return SUFFIX_OPENAI_EFFORT[level];
}

export function parseReasoningSuffixRaw(requestedModel: string): {
  rawModel: string;
  baseModel: string;
  suffix: string | null;
  level: ReasoningSuffixLevel | null;
} {
  const rawModel = requestedModel.trim();
  if (!rawModel) {
    return { rawModel: '', baseModel: '', suffix: null, level: null };
  }
  const lower = rawModel.toLowerCase();
  for (const entry of SUFFIX_TABLE) {
    if (lower.endsWith(entry.suffix)) {
      const baseModel = rawModel.slice(0, rawModel.length - entry.suffix.length);
      if (
        baseModel.length >= 2 &&
        !baseModel.endsWith('-') &&
        !baseModel.endsWith('/') &&
        !baseModel.endsWith(':')
      ) {
        return {
          rawModel,
          baseModel,
          suffix: entry.suffix,
          level: entry.level,
        };
      }
    }
  }
  return { rawModel, baseModel: rawModel, suffix: null, level: null };
}

function patternExplicitlyCoversSuffix(
  pattern: string,
  fullModel: string,
  suffix: string,
): boolean {
  const cleanPattern = pattern.trim();
  if (!cleanPattern || cleanPattern === '*') return false;
  const lowerPattern = cleanPattern.toLowerCase();
  const lowerFull = fullModel.toLowerCase();
  if (lowerPattern === lowerFull) return true;
  if (
    lowerPattern.endsWith(suffix.toLowerCase()) &&
    wildcardMatch(cleanPattern, fullModel)
  ) {
    return true;
  }
  return false;
}

export function hasExplicitSuffixedModelRegistration(
  fullModel: string,
  suffix: string,
  opts?: {
    entries?: readonly ResolvedChannelEntry[];
    settings?: SystemSettings;
  },
): boolean {
  const cleanModel = fullModel.trim();
  if (!cleanModel || !suffix) return false;
  const lowerModel = cleanModel.toLowerCase();

  if (opts?.settings) {
    if (opts.settings.publicModelId.trim().toLowerCase() === lowerModel) {
      return true;
    }
    for (const alias of opts.settings.modelAliases ?? []) {
      if (patternExplicitlyCoversSuffix(alias, cleanModel, suffix)) {
        return true;
      }
    }
    for (const group of opts.settings.routingGroups ?? []) {
      if (!group.enabled) continue;
      if (group.name.trim().toLowerCase() === lowerModel) return true;
      if (
        group.models.some(
          (m) => m.trim().toLowerCase() === lowerModel,
        )
      ) {
        return true;
      }
    }
  }

  for (const entry of opts?.entries ?? []) {
    if (!entry.entryChannel.enabled || !entry.physicalChannel.enabled) {
      continue;
    }
    for (const hop of entry.chainChannels) {
      const up = hop.upstreamModel.trim();
      if (up && up !== '*' && up.toLowerCase() === lowerModel) {
        return true;
      }
      if (hop.modelPatterns) {
        for (const pattern of hop.modelPatterns) {
          if (patternExplicitlyCoversSuffix(pattern, cleanModel, suffix)) {
            return true;
          }
        }
      }
      if (hop.modelMap) {
        for (const key of Object.keys(hop.modelMap)) {
          if (key.trim().toLowerCase() === lowerModel) {
            return true;
          }
        }
      }
    }
  }

  return false;
}

export function resolveReasoningSuffix(
  requestedModel: string,
  opts?: {
    entries?: readonly ResolvedChannelEntry[];
    settings?: SystemSettings;
  },
): ReasoningSuffixResolution {
  const parsed = parseReasoningSuffixRaw(requestedModel);
  if (!parsed.suffix || !parsed.level) {
    return {
      rawModel: parsed.rawModel,
      baseModel: parsed.baseModel,
      suffix: null,
      level: null,
      stripped: false,
      preservedExplicit: false,
    };
  }

  if (
    hasExplicitSuffixedModelRegistration(parsed.rawModel, parsed.suffix, opts)
  ) {
    return {
      rawModel: parsed.rawModel,
      baseModel: parsed.rawModel,
      suffix: null,
      level: null,
      stripped: false,
      preservedExplicit: true,
    };
  }

  return {
    rawModel: parsed.rawModel,
    baseModel: parsed.baseModel,
    suffix: parsed.suffix,
    level: parsed.level,
    stripped: true,
    preservedExplicit: false,
  };
}

function isPlainObject(val: unknown): val is Record<string, unknown> {
  return Boolean(val && typeof val === 'object' && !Array.isArray(val));
}

function toPositiveCeilInt(val: unknown): number | null {
  if (typeof val !== 'number' || !Number.isFinite(val) || val <= 0) {
    return null;
  }
  return Math.min(Math.ceil(val), MAX_OUTPUT_TOKEN_CAP);
}

export function extractAdditiveThinkingBudgetTokens(
  body: Record<string, unknown>,
): number {
  const candidates: unknown[] = [];
  if (isPlainObject(body.thinking) && body.thinking.type !== 'disabled') {
    candidates.push(body.thinking.budget_tokens);
  }
  if (
    isPlainObject(body.extra_body) &&
    isPlainObject(body.extra_body.thinking) &&
    body.extra_body.thinking.type !== 'disabled'
  ) {
    candidates.push(body.extra_body.thinking.budget_tokens);
  }
  candidates.push(body.budget_tokens);
  let maxBudget = 0;
  for (const raw of candidates) {
    const parsed = toPositiveCeilInt(raw);
    if (parsed !== null && parsed > maxBudget) {
      maxBudget = parsed;
    }
  }
  return maxBudget;
}

/**
 * OpenAI Chat reasoning models reject deprecated `max_tokens` and require
 * `max_completion_tokens` whenever OpenAI reasoning model families
 * (`o1`/`o3`/`o4`/`gpt-5`), non-empty `reasoning_effort`, `reasoning`, or
 * active reasoning suffixes are used. Non-OpenAI additive `thinking`/`budget_tokens`
 * bodies without OpenAI reasoning signals remain on `max_tokens`.
 */
export function shouldUseMaxCompletionTokensForOpenAiChat(params: {
  body: Record<string, unknown>;
  effectiveModel: string;
  reasoningSuffix?: ReasoningSuffixResolution | null;
  thinkingBudget?: number | null;
}): boolean {
  if (
    params.reasoningSuffix?.stripped &&
    params.reasoningSuffix.level !== null &&
    params.reasoningSuffix.level !== 'none' &&
    params.reasoningSuffix.level !== 'nothinking'
  ) {
    return true;
  }
  const effort = params.body.reasoning_effort;
  if (
    (typeof effort === 'string' &&
      effort.trim().length > 0 &&
      effort.trim().toLowerCase() !== 'none') ||
    (effort !== undefined && effort !== null && typeof effort !== 'string') ||
    params.body.reasoning !== undefined
  ) {
    return true;
  }
  if (OPENAI_REASONING_MODEL_RE.test(params.effectiveModel)) {
    return true;
  }
  if (
    typeof params.thinkingBudget === 'number' &&
    Number.isFinite(params.thinkingBudget) &&
    params.thinkingBudget > 0 &&
    extractAdditiveThinkingBudgetTokens(params.body) === 0
  ) {
    return true;
  }
  return false;
}

export interface ApplyReasoningSuffixOptions {
  /** Optional hard total output token ceiling (from budget pre-flight) so suffix expansion never overruns budget. */
  maxOutputTokensCap?: number | null;
}

/**
 * Immutably translates a stripped reasoning suffix level into the target
 * upstream protocol's native thinking/reasoning parameters, migrates
 * `max_tokens` -> `max_completion_tokens` for OpenAI Chat reasoning requests,
 * and enforces `options.maxOutputTokensCap` across protocols.
 */
export function applyReasoningSuffixToUpstreamBody(
  body: Record<string, unknown>,
  upstreamProtocol: ChannelProtocol,
  resolution: ReasoningSuffixResolution | null | undefined,
  options?: ApplyReasoningSuffixOptions,
): Record<string, unknown> {
  const hasActiveSuffix = Boolean(
    resolution && resolution.stripped && resolution.level,
  );
  const level = hasActiveSuffix ? resolution!.level! : null;
  const budgetTokens = level ? getReasoningSuffixBudgetTokens(level) : 0;
  const effort = level ? getOpenAiReasoningEffort(level) : null;
  const hardCap =
    typeof options?.maxOutputTokensCap === 'number' &&
    Number.isFinite(options.maxOutputTokensCap) &&
    options.maxOutputTokensCap > 0
      ? Math.min(Math.floor(options.maxOutputTokensCap), MAX_OUTPUT_TOKEN_CAP)
      : null;

  if (upstreamProtocol === 'openai-chat') {
    let out: Record<string, unknown> = body;
    const ensureCloned = (): Record<string, unknown> => {
      if (out === body) {
        out = { ...body };
      }
      return out;
    };

    if (hasActiveSuffix && effort !== null && out.reasoning_effort === undefined) {
      ensureCloned().reasoning_effort = effort;
    }

    const effectiveModel =
      typeof out.model === 'string' && out.model.trim()
        ? out.model.trim()
        : (resolution?.baseModel ?? '');
    const useMaxCompletion = shouldUseMaxCompletionTokensForOpenAiChat({
      body: out,
      effectiveModel,
      reasoningSuffix: resolution,
    });

    if (useMaxCompletion) {
      const existingMaxTokens = toPositiveCeilInt(out.max_tokens);
      const existingCompletion = toPositiveCeilInt(out.max_completion_tokens);
      if ('max_tokens' in out) {
        const target = ensureCloned();
        if (existingMaxTokens !== null) {
          target.max_completion_tokens =
            existingCompletion !== null
              ? Math.min(existingCompletion, existingMaxTokens)
              : existingMaxTokens;
        }
        delete target.max_tokens;
      }
      if (hardCap !== null) {
        const curCompletion = toPositiveCeilInt(out.max_completion_tokens);
        if (curCompletion !== null && curCompletion > hardCap) {
          ensureCloned().max_completion_tokens = hardCap;
        } else if (
          curCompletion === null &&
          hardCap < NON_STREAM_AUTO_INJECT_THRESHOLD
        ) {
          ensureCloned().max_completion_tokens = hardCap;
        }
      }
    } else if (hardCap !== null) {
      const additiveThinkingBudget = extractAdditiveThinkingBudgetTokens(out);
      const visibleHardCap =
        additiveThinkingBudget > 0
          ? Math.max(1, hardCap - additiveThinkingBudget)
          : hardCap;
      const curMaxTokens = toPositiveCeilInt(out.max_tokens);
      const curCompletion = toPositiveCeilInt(out.max_completion_tokens);
      if (curMaxTokens !== null && curMaxTokens > visibleHardCap) {
        ensureCloned().max_tokens = visibleHardCap;
      } else if (
        curMaxTokens === null &&
        curCompletion === null &&
        (additiveThinkingBudget > 0 || hardCap < NON_STREAM_AUTO_INJECT_THRESHOLD)
      ) {
        ensureCloned().max_tokens = visibleHardCap;
      }
      if (curCompletion !== null && curCompletion > hardCap) {
        ensureCloned().max_completion_tokens = hardCap;
      }
    }
    return out;
  }

  if (upstreamProtocol === 'openai-responses') {
    let out: Record<string, unknown> = body;
    const ensureCloned = (): Record<string, unknown> => {
      if (out === body) {
        out = { ...body };
      }
      return out;
    };

    if (hasActiveSuffix && effort !== null) {
      const existingReasoning = isPlainObject(out.reasoning)
        ? out.reasoning
        : {};
      ensureCloned().reasoning =
        existingReasoning.effort !== undefined
          ? { ...existingReasoning }
          : { ...existingReasoning, effort };
    }

    if ('max_tokens' in out) {
      const migrated = toPositiveCeilInt(out.max_tokens);
      const existingOut = toPositiveCeilInt(out.max_output_tokens);
      const target = ensureCloned();
      if (migrated !== null) {
        target.max_output_tokens =
          existingOut !== null ? Math.min(existingOut, migrated) : migrated;
      }
      delete target.max_tokens;
    }

    if (hardCap !== null) {
      const curMaxOut = toPositiveCeilInt(out.max_output_tokens);
      if (curMaxOut !== null && curMaxOut > hardCap) {
        ensureCloned().max_output_tokens = hardCap;
      } else if (
        curMaxOut === null &&
        hardCap < NON_STREAM_AUTO_INJECT_THRESHOLD
      ) {
        ensureCloned().max_output_tokens = hardCap;
      }
    }
    return out;
  }

  if (!hasActiveSuffix || !level) {
    return body;
  }

  if (upstreamProtocol === 'anthropic') {
    const out: Record<string, unknown> = { ...body };
    const hasExplicitThinking = isPlainObject(body.thinking);
    let activeBudget = 0;

    if (!hasExplicitThinking) {
      if (budgetTokens <= 0) {
        out.thinking = { type: 'disabled' };
      } else {
        out.thinking = { type: 'enabled', budget_tokens: budgetTokens };
        activeBudget = budgetTokens;
      }
    } else {
      const existing = body.thinking as Record<string, unknown>;
      out.thinking = { ...existing };
      if (
        existing.type === 'enabled' &&
        typeof existing.budget_tokens === 'number' &&
        Number.isFinite(existing.budget_tokens) &&
        existing.budget_tokens > 0
      ) {
        activeBudget = Math.ceil(existing.budget_tokens);
      }
    }

    if (activeBudget > 0) {
      const effectiveHardCap = hardCap ?? MAX_OUTPUT_TOKEN_CAP;
      const existingMax =
        typeof out.max_tokens === 'number' &&
        Number.isFinite(out.max_tokens) &&
        out.max_tokens > 0
          ? Math.ceil(out.max_tokens)
          : null;
      if (existingMax === null || existingMax <= activeBudget) {
        const desiredMax = Math.min(
          activeBudget + ANTHROPIC_MIN_OUTPUT_HEADROOM,
          MAX_OUTPUT_TOKEN_CAP,
          effectiveHardCap,
        );
        if (desiredMax > activeBudget) {
          out.max_tokens = desiredMax;
        } else if (effectiveHardCap > 1) {
          // Ensure Anthropic invariant: thinking.budget_tokens < max_tokens <= affordableOutTokens
          out.thinking = {
            ...(isPlainObject(out.thinking) ? out.thinking : {}),
            type: 'enabled',
            budget_tokens: effectiveHardCap - 1,
          };
          out.max_tokens = effectiveHardCap;
        } else {
          out.thinking = { type: 'disabled' };
          out.max_tokens = 1;
        }
      } else if (existingMax > effectiveHardCap) {
        out.max_tokens = effectiveHardCap;
        if (activeBudget >= effectiveHardCap) {
          if (effectiveHardCap > 1) {
            out.thinking = {
              ...(isPlainObject(out.thinking) ? out.thinking : {}),
              type: 'enabled',
              budget_tokens: effectiveHardCap - 1,
            };
          } else {
            out.thinking = { type: 'disabled' };
          }
        }
      }
    }
    return out;
  }

  if (upstreamProtocol === 'gemini') {
    const existingGen = isPlainObject(body.generationConfig)
      ? body.generationConfig
      : isPlainObject(body.generation_config)
        ? body.generation_config
        : {};
    const existingThinking = isPlainObject(existingGen.thinkingConfig)
      ? existingGen.thinkingConfig
      : isPlainObject(existingGen.thinking_config)
        ? existingGen.thinking_config
        : {};
    const hasExplicitBudget =
      typeof existingThinking.thinkingBudget === 'number' ||
      typeof existingThinking.thinking_budget === 'number';
    let effectiveThinkingBudget = hasExplicitBudget
      ? Number(
          existingThinking.thinkingBudget ?? existingThinking.thinking_budget,
        )
      : budgetTokens;
    const nextThinkingConfig: Record<string, unknown> = hasExplicitBudget
      ? { ...existingThinking }
      : { ...existingThinking, thinkingBudget: budgetTokens };
    const nextGen: Record<string, unknown> = {
      ...existingGen,
      thinkingConfig: nextThinkingConfig,
    };
    if (hardCap !== null && effectiveThinkingBudget > 0) {
      if (effectiveThinkingBudget >= hardCap) {
        effectiveThinkingBudget = Math.max(0, hardCap - 1);
        nextThinkingConfig.thinkingBudget = effectiveThinkingBudget;
      }
      const maxVisible = Math.max(1, hardCap - effectiveThinkingBudget);
      const currentOut =
        typeof nextGen.maxOutputTokens === 'number' &&
        Number.isFinite(nextGen.maxOutputTokens)
          ? Math.ceil(nextGen.maxOutputTokens)
          : null;
      if (currentOut !== null && currentOut > maxVisible) {
        nextGen.maxOutputTokens = maxVisible;
      }
    }
    const out: Record<string, unknown> = {
      ...body,
      generationConfig: nextGen,
    };
    if ('generation_config' in out) {
      delete out.generation_config;
    }
    return out;
  }

  return body;
}
