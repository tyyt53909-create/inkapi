import { toMicroCnyInt } from '../../db/repositories.js';
import type { SystemSettings } from '../../db/sqlite.js';
import type { ChannelProtocol } from '../presets.js';
import {
  OFF_PEAK_DISCOUNT_FACTOR,
  resolvePricingRule,
} from '../pricing.js';
import type { ResolvedChannelEntry } from '../router.js';
import type { RuntimeState } from '../runtime-state.js';
import { clearProxySettlementContext } from '../subscriptions/dual-track-billing.js';
import { clearOrgSettlementContext } from '../orgs/budget-cascade.js';
import { isBeijingOffPeak } from '../time.js';
import {
  STREAM_INITIAL_RESERVE_OUTPUT_TOKENS,
  estimateMinInputCostCny,
  resolveEstimatedOutputTokens,
  resolveExplicitMaxOutputTokens,
  resolveThinkingBudgetAccountingMode,
  resolveThinkingBudgetTokens,
  resolveVisibleMaxOutputTokens,
} from './budget-estimator.js';
import {
  shouldUseMaxCompletionTokensForOpenAiChat,
  type ReasoningSuffixResolution,
} from './reasoning-suffix.js';

export { shouldUseMaxCompletionTokensForOpenAiChat };

export const NON_STREAM_SAFE_LONG_OUTPUT_THRESHOLD = 65_536;
const ANTHROPIC_MIN_OUTPUT_HEADROOM = 4096;

/**
 * P0-1: Strict platform self-owned non-resale channel check.
 * Monthly plan subsidies may ONLY route to direct `mch_platform` channels
 * with zero third-party merchant hops anywhere in the chain.
 */
export function isPlatformSelfOwnedEntry(entry: ResolvedChannelEntry): boolean {
  return (
    !entry.isResale &&
    entry.entryChannel.ownerMerchantId === 'mch_platform' &&
    entry.physicalChannel.ownerMerchantId === 'mch_platform' &&
    entry.chainChannels.every((ch) => ch.ownerMerchantId === 'mch_platform')
  );
}

/**
 * P2-1: Returns `0.5` during Beijing 00:30-08:30 off-peak if the candidate model(s)
 * are eligible for off-peak discount, otherwise `1`.
 */
export function resolveWalletOffPeakDiscountFactor(params: {
  now: number;
  requestModel: string;
  candidateModels?: readonly string[];
  modelPricing: SystemSettings['modelPricing'];
}): number {
  if (!isBeijingOffPeak(params.now)) return 1;
  const candidates =
    params.candidateModels && params.candidateModels.length > 0
      ? params.candidateModels
      : [params.requestModel];
  // Conservative: only apply off-peak wallet discount in pre-flight when all candidate
  // models in the pool qualify for off-peak discount.
  const allEligible = candidates.every(
    (m) => resolvePricingRule(m, m, params.modelPricing).offPeakDiscount,
  );
  return allEligible ? OFF_PEAK_DISCOUNT_FACTOR : 1;
}

export interface PrepareOutputBudgetInput {
  body: Record<string, unknown>;
  clientProtocol: ChannelProtocol;
  isStream: boolean;
  isNonStreamSingleShot: boolean;
  hasAnyCostHardLimit: boolean;
  minRemainingHardBudgetMicro: number;
  ignoreOffPeakDiscount: boolean;
  startTime: number;
  fallbackInputTokens: number;
  requestUnits: number;
  effectiveModelForCheck: string;
  reserveCandidateModels: readonly string[];
  settings: SystemSettings;
  priceMultiplier: number;
  maxCompoundMult: number;
  reasoningSuffix: ReasoningSuffixResolution;
}

export interface PrepareOutputBudgetResult {
  effectiveBody: Record<string, unknown>;
  initialReservedOutputTokens: number;
  pendingOutputTokensOverride: number | undefined;
  nonStreamMaxOutputCap: number | null;
}

/**
 * P0-4: Computes protocol-aware output capping and initial worst-case output token
 * reservation AFTER reasoning suffix resolution:
 * - Additive protocols (Gemini / OpenAI): visible cap = `max(1, affordable - thinkingBudget)`
 * - Inclusive protocol (Anthropic): guarantees `thinking.budget_tokens < effectiveMaxTokens <= affordable`
 * - Non-streaming initial reservation uses true effective output cap (never capped at 2048)
 * - OpenAI Chat reasoning models inject `max_completion_tokens` instead of `max_tokens`
 */
export function prepareBodyAndOutputReservation(
  input: PrepareOutputBudgetInput,
): PrepareOutputBudgetResult {
  const {
    body,
    clientProtocol,
    isStream,
    isNonStreamSingleShot,
    hasAnyCostHardLimit,
    minRemainingHardBudgetMicro,
    ignoreOffPeakDiscount,
    startTime,
    fallbackInputTokens,
    requestUnits,
    effectiveModelForCheck,
    reserveCandidateModels,
    settings,
    priceMultiplier,
    maxCompoundMult,
    reasoningSuffix,
  } = input;

  let effectiveBody: Record<string, unknown> = body;
  const suffixOpts = { suffixLevel: reasoningSuffix.level };
  const visibleMaxOut = resolveVisibleMaxOutputTokens(body);
  const explicitMaxOut = resolveExplicitMaxOutputTokens(
    body,
    clientProtocol,
    suffixOpts,
  );
  const thinkingBudget = resolveThinkingBudgetTokens(body, suffixOpts);
  const thinkingMode = resolveThinkingBudgetAccountingMode(
    body,
    clientProtocol,
  );

  let affordableOutTokens: number | null = null;
  if (
    !isNonStreamSingleShot &&
    hasAnyCostHardLimit &&
    Number.isFinite(minRemainingHardBudgetMicro) &&
    (!Number.isFinite(priceMultiplier) || priceMultiplier > 0)
  ) {
    const worstInputCostCny = estimateMinInputCostCny({
      now: startTime,
      inputTokens: fallbackInputTokens,
      requestUnits,
      requestModel: effectiveModelForCheck,
      candidateModels: reserveCandidateModels,
      modelPricing: settings.modelPricing,
      priceMultiplier,
      merchantMultiplier: maxCompoundMult,
      ignoreOffPeakDiscount,
    });
    const perMillionOutCny = estimateMinInputCostCny({
      now: startTime,
      inputTokens: 0,
      outputTokens: 1_000_000,
      requestUnits: 0,
      requestModel: effectiveModelForCheck,
      candidateModels: reserveCandidateModels,
      modelPricing: settings.modelPricing,
      priceMultiplier,
      merchantMultiplier: maxCompoundMult,
      ignoreOffPeakDiscount,
    });
    const perMillionOutMicro = Math.round(perMillionOutCny * 1_000_000);
    if (perMillionOutMicro > 0) {
      const availForOutMicro =
        minRemainingHardBudgetMicro - toMicroCnyInt(worstInputCostCny);
      affordableOutTokens =
        availForOutMicro > 0
          ? Math.floor((availForOutMicro * 1_000_000) / perMillionOutMicro)
          : 0;
    }
  }

  // Normalize explicit max output fields (inclusive Anthropic thinking requires max_tokens > budget_tokens)
  if (visibleMaxOut !== null) {
    let fieldNormalizedMax = visibleMaxOut;
    if (thinkingMode === 'inclusive' && thinkingBudget !== null) {
      if (visibleMaxOut <= thinkingBudget) {
        if (affordableOutTokens !== null) {
          fieldNormalizedMax =
            affordableOutTokens > thinkingBudget
              ? Math.min(
                  thinkingBudget + ANTHROPIC_MIN_OUTPUT_HEADROOM,
                  affordableOutTokens,
                )
              : thinkingBudget + 1;
        } else {
          fieldNormalizedMax = thinkingBudget + ANTHROPIC_MIN_OUTPUT_HEADROOM;
        }
      }
    }
    const normalized: Record<string, unknown> = { ...body };
    const useOpenAiChatMaxCompletion =
      clientProtocol === 'openai-chat' &&
      shouldUseMaxCompletionTokensForOpenAiChat({
        body,
        effectiveModel: effectiveModelForCheck,
        reasoningSuffix,
        thinkingBudget,
      });
    if (useOpenAiChatMaxCompletion) {
      const existingCompletion =
        typeof body.max_completion_tokens === 'number' &&
        Number.isFinite(body.max_completion_tokens) &&
        body.max_completion_tokens > 0
          ? Math.ceil(body.max_completion_tokens)
          : null;
      const existingMax =
        typeof body.max_tokens === 'number' &&
        Number.isFinite(body.max_tokens) &&
        body.max_tokens > 0
          ? Math.ceil(body.max_tokens)
          : null;
      if (existingCompletion !== null || existingMax !== null) {
        normalized.max_completion_tokens =
          existingCompletion !== null && existingMax !== null
            ? Math.min(existingCompletion, fieldNormalizedMax)
            : fieldNormalizedMax;
      }
      if ('max_tokens' in normalized) {
        delete normalized.max_tokens;
      }
    } else {
      if (typeof body.max_tokens === 'number') {
        normalized.max_tokens = fieldNormalizedMax;
      }
      if (typeof body.max_completion_tokens === 'number') {
        normalized.max_completion_tokens = fieldNormalizedMax;
      }
    }
    if (typeof body.max_output_tokens === 'number') {
      normalized.max_output_tokens = fieldNormalizedMax;
    }
    if (
      body.generationConfig &&
      typeof body.generationConfig === 'object' &&
      !Array.isArray(body.generationConfig) &&
      typeof (body.generationConfig as Record<string, unknown>)
        .maxOutputTokens === 'number'
    ) {
      normalized.generationConfig = {
        ...(body.generationConfig as Record<string, unknown>),
        maxOutputTokens: fieldNormalizedMax,
      };
    }
    effectiveBody = normalized;
  }

  let initialReservedOutputTokens =
    explicitMaxOut ??
    (thinkingBudget !== null ? Math.max(512, thinkingBudget) : 512);
  let pendingOutputTokensOverride: number | undefined = undefined;
  const nonStreamMaxOutputCap: number | null =
    !isStream && affordableOutTokens !== null ? affordableOutTokens : null;

  if (
    !isNonStreamSingleShot &&
    hasAnyCostHardLimit &&
    Number.isFinite(minRemainingHardBudgetMicro) &&
    (!Number.isFinite(priceMultiplier) || priceMultiplier > 0)
  ) {
    if (isStream) {
      if (explicitMaxOut !== null) {
        const effectiveExplicit =
          resolveExplicitMaxOutputTokens(
            effectiveBody,
            clientProtocol,
            suffixOpts,
          ) ?? explicitMaxOut;
        const initialCap =
          thinkingBudget !== null
            ? Math.max(
                STREAM_INITIAL_RESERVE_OUTPUT_TOKENS,
                Math.min(4096, thinkingBudget),
              )
            : STREAM_INITIAL_RESERVE_OUTPUT_TOKENS;
        initialReservedOutputTokens = Math.min(effectiveExplicit, initialCap);
        pendingOutputTokensOverride = initialReservedOutputTokens;
      } else if (affordableOutTokens !== null) {
        const minRequiredTokens =
          thinkingBudget !== null ? thinkingBudget + 1 : 1;
        if (affordableOutTokens >= minRequiredTokens) {
          initialReservedOutputTokens = Math.min(
            STREAM_INITIAL_RESERVE_OUTPUT_TOKENS,
            affordableOutTokens,
          );
          pendingOutputTokensOverride = initialReservedOutputTokens;
        }
      }
    } else if (explicitMaxOut !== null) {
      // Non-streaming with explicit max_tokens: reserve the full true effective cap
      const effectiveExplicit =
        resolveExplicitMaxOutputTokens(
          effectiveBody,
          clientProtocol,
          suffixOpts,
        ) ?? explicitMaxOut;
      initialReservedOutputTokens = effectiveExplicit;
      pendingOutputTokensOverride = undefined;
    } else if (affordableOutTokens !== null) {
      // Non-streaming WITHOUT explicit max_tokens under a hard cost limit:
      const minRequiredTokens =
        thinkingBudget !== null ? thinkingBudget + 1 : 1;
      if (affordableOutTokens >= minRequiredTokens) {
        if (affordableOutTokens < NON_STREAM_SAFE_LONG_OUTPUT_THRESHOLD) {
          const capToInject =
            thinkingMode === 'additive' && thinkingBudget !== null
              ? Math.max(1, affordableOutTokens - thinkingBudget)
              : affordableOutTokens;

          if (clientProtocol === 'openai-responses') {
            effectiveBody = {
              ...effectiveBody,
              max_output_tokens: capToInject,
            };
          } else if (clientProtocol === 'gemini') {
            const existingGenCfg =
              effectiveBody.generationConfig &&
              typeof effectiveBody.generationConfig === 'object' &&
              !Array.isArray(effectiveBody.generationConfig)
                ? (effectiveBody.generationConfig as Record<string, unknown>)
                : {};
            effectiveBody = {
              ...effectiveBody,
              generationConfig: {
                ...existingGenCfg,
                maxOutputTokens: capToInject,
              },
            };
          } else if (
            clientProtocol === 'openai-chat' &&
            shouldUseMaxCompletionTokensForOpenAiChat({
              body: effectiveBody,
              effectiveModel: effectiveModelForCheck,
              reasoningSuffix,
              thinkingBudget,
            })
          ) {
            effectiveBody = {
              ...effectiveBody,
              max_completion_tokens: capToInject,
            };
          } else {
            effectiveBody = {
              ...effectiveBody,
              max_tokens: capToInject,
            };
          }
          // Reserve the FULL effective output cap (thinking + visible === affordableOutTokens), never capped at 2048!
          initialReservedOutputTokens = affordableOutTokens;
          pendingOutputTokensOverride = affordableOutTokens;
        } else {
          // Large wallet (>= 65,536 affordable output tokens): no cap injected,
          // reserve realistic worst-case window up to NON_STREAM_SAFE_LONG_OUTPUT_THRESHOLD
          const estDefault = resolveEstimatedOutputTokens(
            effectiveBody,
            clientProtocol,
            suffixOpts,
          );
          const nonStreamReserve = Math.min(
            affordableOutTokens,
            Math.max(NON_STREAM_SAFE_LONG_OUTPUT_THRESHOLD, estDefault),
          );
          initialReservedOutputTokens = nonStreamReserve;
          pendingOutputTokensOverride = nonStreamReserve;
        }
      } else {
        // affordableOutTokens <= thinkingBudget (cannot even cover thinking + 1 visible token):
        // force worst-case reserve >= minRequiredTokens so pre-flight rejects cleanly with 429!
        const estDefault = resolveEstimatedOutputTokens(
          effectiveBody,
          clientProtocol,
          suffixOpts,
        );
        const minNeededReserve = Math.max(estDefault, minRequiredTokens);
        initialReservedOutputTokens = minNeededReserve;
        pendingOutputTokensOverride = minNeededReserve;
      }
    }
  }

  return {
    effectiveBody,
    initialReservedOutputTokens,
    pendingOutputTokensOverride,
    nonStreamMaxOutputCap,
  };
}

export interface ApplyOutputCapInput {
  body: Record<string, unknown>;
  clientProtocol: ChannelProtocol;
  capToInject: number;
  effectiveModelForCheck: string;
  reasoningSuffix: ReasoningSuffixResolution;
  thinkingBudget: number | null;
}

export function applyOutputCapToBody(
  input: ApplyOutputCapInput,
): Record<string, unknown> {
  const {
    body,
    clientProtocol,
    capToInject,
    effectiveModelForCheck,
    reasoningSuffix,
    thinkingBudget,
  } = input;
  const safeCap = Math.max(1, Math.floor(capToInject));
  const next: Record<string, unknown> = { ...body };
  if (clientProtocol === 'openai-responses') {
    const cur =
      typeof body.max_output_tokens === 'number' &&
      Number.isFinite(body.max_output_tokens) &&
      body.max_output_tokens > 0
        ? Math.ceil(body.max_output_tokens)
        : null;
    next.max_output_tokens = cur !== null ? Math.min(cur, safeCap) : safeCap;
  } else if (clientProtocol === 'gemini') {
    const existingGenCfg =
      body.generationConfig &&
      typeof body.generationConfig === 'object' &&
      !Array.isArray(body.generationConfig)
        ? (body.generationConfig as Record<string, unknown>)
        : {};
    const cur =
      typeof existingGenCfg.maxOutputTokens === 'number' &&
      Number.isFinite(existingGenCfg.maxOutputTokens) &&
      existingGenCfg.maxOutputTokens > 0
        ? Math.ceil(existingGenCfg.maxOutputTokens)
        : null;
    next.generationConfig = {
      ...existingGenCfg,
      maxOutputTokens: cur !== null ? Math.min(cur, safeCap) : safeCap,
    };
  } else if (
    clientProtocol === 'openai-chat' &&
    shouldUseMaxCompletionTokensForOpenAiChat({
      body,
      effectiveModel: effectiveModelForCheck,
      reasoningSuffix,
      thinkingBudget,
    })
  ) {
    const curComp =
      typeof body.max_completion_tokens === 'number' &&
      Number.isFinite(body.max_completion_tokens) &&
      body.max_completion_tokens > 0
        ? Math.ceil(body.max_completion_tokens)
        : null;
    const curMax =
      typeof body.max_tokens === 'number' &&
      Number.isFinite(body.max_tokens) &&
      body.max_tokens > 0
        ? Math.ceil(body.max_tokens)
        : null;
    const existingMin =
      curComp !== null && curMax !== null
        ? Math.min(curComp, curMax)
        : (curComp ?? curMax);
    next.max_completion_tokens =
      existingMin !== null ? Math.min(existingMin, safeCap) : safeCap;
    if ('max_tokens' in next) {
      delete next.max_tokens;
    }
  } else {
    const curMax =
      typeof body.max_tokens === 'number' &&
      Number.isFinite(body.max_tokens) &&
      body.max_tokens > 0
        ? Math.ceil(body.max_tokens)
        : null;
    const curComp =
      typeof body.max_completion_tokens === 'number' &&
      Number.isFinite(body.max_completion_tokens) &&
      body.max_completion_tokens > 0
        ? Math.ceil(body.max_completion_tokens)
        : null;
    if (curComp !== null && curMax === null) {
      next.max_completion_tokens = Math.min(curComp, safeCap);
    } else {
      const existingMin =
        curComp !== null && curMax !== null
          ? Math.min(curComp, curMax)
          : curMax;
      next.max_tokens =
        existingMin !== null ? Math.min(existingMin, safeCap) : safeCap;
      if (curComp !== null) {
        next.max_completion_tokens = Math.min(curComp, safeCap);
      }
    }
  }
  return next;
}

export interface TightenedNonStreamBudgetInput {
  body: Record<string, unknown>;
  clientProtocol: ChannelProtocol;
  minRemainingBudgetMicro: number;
  ignoreOffPeakDiscount: boolean;
  startTime: number;
  fallbackInputTokens: number;
  requestUnits: number;
  effectiveModelForCheck: string;
  reserveCandidateModels: readonly string[];
  settings: SystemSettings;
  priceMultiplier: number;
  maxCompoundMult: number;
  reasoningSuffix: ReasoningSuffixResolution;
}

export type TightenedNonStreamBudgetResult =
  | {
      ok: true;
      effectiveBody: Record<string, unknown>;
      nonStreamMaxOutputCap: number | null;
      affordableOutTokens: number | null;
      reserveCostMicro: number;
      minInputCostMicro: number;
    }
  | {
      ok: false;
      affordableOutTokens: number;
      minRequiredTokens: number;
      worstInputCostMicro: number;
    };

/**
 * Computes a strict non-streaming output cap and worst-case reserve against a real
 * (unwaived) remaining budget. Used for `byok_first` platform fallback admission and
 * failover tightening so small positive `org_wallet` balances can never be overdrawn.
 */
export function computeTightenedNonStreamPlatformBudget(
  input: TightenedNonStreamBudgetInput,
): TightenedNonStreamBudgetResult {
  const {
    body,
    clientProtocol,
    minRemainingBudgetMicro,
    ignoreOffPeakDiscount,
    startTime,
    fallbackInputTokens,
    requestUnits,
    effectiveModelForCheck,
    reserveCandidateModels,
    settings,
    priceMultiplier,
    maxCompoundMult,
    reasoningSuffix,
  } = input;

  if (Number.isFinite(priceMultiplier) && priceMultiplier <= 0) {
    return {
      ok: true,
      effectiveBody: body,
      nonStreamMaxOutputCap: null,
      affordableOutTokens: null,
      reserveCostMicro: 0,
      minInputCostMicro: 0,
    };
  }

  const suffixOpts = { suffixLevel: reasoningSuffix.level };
  const explicitMaxOut = resolveExplicitMaxOutputTokens(
    body,
    clientProtocol,
    suffixOpts,
  );
  const thinkingBudget = resolveThinkingBudgetTokens(body, suffixOpts);
  const thinkingMode = resolveThinkingBudgetAccountingMode(
    body,
    clientProtocol,
  );
  const minRequiredTokens = thinkingBudget !== null ? thinkingBudget + 1 : 1;

  const worstInputCostCny = estimateMinInputCostCny({
    now: startTime,
    inputTokens: fallbackInputTokens,
    requestUnits,
    requestModel: effectiveModelForCheck,
    candidateModels: reserveCandidateModels,
    modelPricing: settings.modelPricing,
    priceMultiplier,
    merchantMultiplier: maxCompoundMult,
    ignoreOffPeakDiscount,
  });
  const worstInputCostMicro = toMicroCnyInt(worstInputCostCny);

  if (!Number.isFinite(minRemainingBudgetMicro)) {
    const estOut =
      explicitMaxOut ??
      resolveEstimatedOutputTokens(body, clientProtocol, suffixOpts);
    const estCostCny = estimateMinInputCostCny({
      now: startTime,
      inputTokens: fallbackInputTokens,
      outputTokens: estOut,
      requestUnits,
      requestModel: effectiveModelForCheck,
      candidateModels: reserveCandidateModels,
      modelPricing: settings.modelPricing,
      priceMultiplier,
      merchantMultiplier: maxCompoundMult,
      ignoreOffPeakDiscount,
    });
    return {
      ok: true,
      effectiveBody: body,
      nonStreamMaxOutputCap: null,
      affordableOutTokens: null,
      reserveCostMicro: toMicroCnyInt(estCostCny),
      minInputCostMicro: worstInputCostMicro,
    };
  }

  const perMillionOutCny = estimateMinInputCostCny({
    now: startTime,
    inputTokens: 0,
    outputTokens: 1_000_000,
    requestUnits: 0,
    requestModel: effectiveModelForCheck,
    candidateModels: reserveCandidateModels,
    modelPricing: settings.modelPricing,
    priceMultiplier,
    merchantMultiplier: maxCompoundMult,
    ignoreOffPeakDiscount,
  });
  const perMillionOutMicro = Math.round(perMillionOutCny * 1_000_000);
  if (perMillionOutMicro <= 0) {
    if (minRemainingBudgetMicro <= 0 || minRemainingBudgetMicro < worstInputCostMicro) {
      return {
        ok: false,
        affordableOutTokens: 0,
        minRequiredTokens,
        worstInputCostMicro,
      };
    }
    return {
      ok: true,
      effectiveBody: body,
      nonStreamMaxOutputCap: null,
      affordableOutTokens: null,
      reserveCostMicro: worstInputCostMicro,
      minInputCostMicro: worstInputCostMicro,
    };
  }

  const availForOutMicro = minRemainingBudgetMicro - worstInputCostMicro;
  const affordableOutTokens =
    availForOutMicro > 0
      ? Math.floor((availForOutMicro * 1_000_000) / perMillionOutMicro)
      : 0;

  if (affordableOutTokens < minRequiredTokens) {
    return {
      ok: false,
      affordableOutTokens,
      minRequiredTokens,
      worstInputCostMicro,
    };
  }

  let effectiveBody = body;
  let effectiveOutTokens: number;
  const needsTighten =
    explicitMaxOut === null
      ? affordableOutTokens < NON_STREAM_SAFE_LONG_OUTPUT_THRESHOLD
      : explicitMaxOut > affordableOutTokens;

  if (needsTighten) {
    const capToInject =
      thinkingMode === 'additive' && thinkingBudget !== null
        ? Math.max(1, affordableOutTokens - thinkingBudget)
        : affordableOutTokens;
    effectiveBody = applyOutputCapToBody({
      body,
      clientProtocol,
      capToInject,
      effectiveModelForCheck,
      reasoningSuffix,
      thinkingBudget,
    });
    effectiveOutTokens = affordableOutTokens;
  } else if (explicitMaxOut !== null) {
    effectiveOutTokens = explicitMaxOut;
  } else {
    const estDefault = resolveEstimatedOutputTokens(
      body,
      clientProtocol,
      suffixOpts,
    );
    effectiveOutTokens = Math.min(
      affordableOutTokens,
      Math.max(NON_STREAM_SAFE_LONG_OUTPUT_THRESHOLD, estDefault),
    );
  }

  const reserveCostCny = estimateMinInputCostCny({
    now: startTime,
    inputTokens: fallbackInputTokens,
    outputTokens: effectiveOutTokens,
    requestUnits,
    requestModel: effectiveModelForCheck,
    candidateModels: reserveCandidateModels,
    modelPricing: settings.modelPricing,
    priceMultiplier,
    merchantMultiplier: maxCompoundMult,
    ignoreOffPeakDiscount,
  });

  return {
    ok: true,
    effectiveBody,
    nonStreamMaxOutputCap: affordableOutTokens,
    affordableOutTokens,
    reserveCostMicro: toMicroCnyInt(reserveCostCny),
    minInputCostMicro: worstInputCostMicro,
  };
}

import { safeInsertRequestLog, type ProxyDeps } from './headers.js';

export function createKeySlotReleaser(
  runtime: ProxyDeps['runtime'],
  apiKeyId: string,
  initiallyHeld: boolean,
  planConcurrencyKey = '',
  planInitiallyHeld = false,
): () => void {
  let held = initiallyHeld;
  let planHeld = planInitiallyHeld;
  return () => {
    if (held) {
      held = false;
      runtime.releaseKey(apiKeyId);
    }
    if (planHeld && planConcurrencyKey) {
      planHeld = false;
      runtime.releaseKey(planConcurrencyKey);
    }
  };
}

export function logEarlyProxyRejection(
  deps: ProxyDeps,
  apiKeyId: string,
  clientProtocol: ChannelProtocol,
  startTime: number,
  statusCode: number,
  errorSummary: string,
): void {
  safeInsertRequestLog(
    deps.repo,
    {
      apiKeyId,
      channelId: null,
      clientProtocol,
      upstreamProtocol: '',
      translated: false,
      requestModel: '',
      upstreamModel: '',
      stream: false,
      statusCode,
      outcome: 'error',
      attempts: 0,
      stickyHit: false,
      ttftMs: null,
      durationMs: Date.now() - startTime,
      inputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 0,
      errorSummary,
      attemptTrace: [],
    },
    { dataDir: deps.config.dataDir },
  );
}

export interface DualTrackReservationController {
  attachWalletReservation: (newReservationId: string) => void;
  attachPlanReservation: (newPlanReservationId: string) => void;
  attachScopedPromoReservation: (newScopedPromoReservationId: string) => void;
  release: () => void;
}

/**
 * P0-2 + v0.19 M4: Tracks wallet `reservationId`, monthly-plan `planReservationId`,
 * and scoped-promo `scopedPromoReservationId`, including dynamic mid-stream leases,
 * and guarantees idempotent atomic release of all of them on every exit path.
 */
export function createPendingReservationController(
  runtime: RuntimeState,
  initialReservationId: string,
  initialPlanReservationId: string,
  requestId: string,
  initialScopedPromoReservationId = '',
): DualTrackReservationController {
  let walletId = initialReservationId;
  let planId = initialPlanReservationId;
  let scopedPromoId = initialScopedPromoReservationId;
  let released = false;

  return {
    attachWalletReservation(newReservationId: string) {
      if (!newReservationId) return;
      if (released) {
        runtime.releasePendingCost(newReservationId);
        return;
      }
      if (walletId && walletId !== newReservationId) {
        runtime.releasePendingCost(walletId);
      }
      walletId = newReservationId;
    },
    attachPlanReservation(newPlanReservationId: string) {
      if (!newPlanReservationId) return;
      if (released) {
        runtime.releasePlanPendingMicro(newPlanReservationId);
        return;
      }
      if (planId && planId !== newPlanReservationId) {
        runtime.releasePlanPendingMicro(planId);
      }
      planId = newPlanReservationId;
    },
    attachScopedPromoReservation(newScopedPromoReservationId: string) {
      if (!newScopedPromoReservationId) return;
      if (released) {
        runtime.releaseScopedPromoMicro(newScopedPromoReservationId);
        return;
      }
      if (scopedPromoId && scopedPromoId !== newScopedPromoReservationId) {
        runtime.releaseScopedPromoMicro(scopedPromoId);
      }
      scopedPromoId = newScopedPromoReservationId;
    },
    release() {
      released = true;
      if (walletId) {
        const toRelease = walletId;
        walletId = '';
        runtime.releasePendingCost(toRelease);
      }
      if (planId) {
        const toReleasePlan = planId;
        planId = '';
        runtime.releasePlanPendingMicro(toReleasePlan);
      }
      if (scopedPromoId) {
        const toReleasePromo = scopedPromoId;
        scopedPromoId = '';
        runtime.releaseScopedPromoMicro(toReleasePromo);
      }
      clearProxySettlementContext(requestId);
      clearOrgSettlementContext(requestId);
    },
  };
}
