import type { ChannelSourceType } from '../db/repositories.js';
import {
  DEFAULT_VERIFICATION_SETTINGS,
  type VerificationSettings,
} from '../db/sqlite.js';
import type { NormalizedUsage } from '../protocols/translator.js';

export type UsageAuditStatus =
  | 'verified_ok'
  | 'platform_fallback'
  | 'clamped_drift'
  | 'inflation_flagged';

export const VALID_USAGE_AUDIT_STATUSES = new Set<UsageAuditStatus>([
  'verified_ok',
  'platform_fallback',
  'clamped_drift',
  'inflation_flagged',
]);

export interface UsageAuditInput {
  upstreamUsage: NormalizedUsage;
  platformInputTokens: number;
  platformOutputTokens: number;
  upstreamModel?: string;
  sourceType?: ChannelSourceType | null;
  channelReputationScore?: number | null;
  maxCompletionTokens?: number | null;
  upstreamReasoningTokens?: number;
  hasVisibleReasoning?: boolean;
  settings?: Partial<VerificationSettings>;
}

export interface UsageAuditResult {
  settledUsage: NormalizedUsage;
  platformInputTokens: number;
  platformOutputTokens: number;
  status: UsageAuditStatus;
  overReportRatio: number;
  overReportDeltaTokens: number;
  clampedTokensSaved: number;
}

const SMALL_TOKEN_TOLERANCE = 24;
const HIDDEN_REASONING_MODEL_RE = /(?:^|\/)(?:o1|o3|o4|gpt-5)(?:[-.]|$)/i;

export function isHiddenReasoningModel(model?: string | null): boolean {
  if (!model) return false;
  return HIDDEN_REASONING_MODEL_RE.test(model.trim());
}

/**
 * Dual-track token reconciliation implementing S4-D1:
 * - Missing/zero upstream usage -> settle by platform measured tokens (`platform_fallback`).
 * - Upstream lower than or equal to platform (e.g. cache hit / compact vocab) -> trust upstream (`verified_ok`).
 * - Upstream higher within +12% (or <= 24 token diff) -> trust upstream capped at 1.10x platform (`verified_ok`).
 * - Upstream higher by > 12% and <= 30% (or > 30% with delta <= 100) -> clamp to platform (`clamped_drift`).
 * - Upstream higher by > 30% AND delta > 100 tokens -> clamp to platform and flag fraud (`inflation_flagged`).
 */
export function auditAndReconcileUsage(input: UsageAuditInput): UsageAuditResult {
  const cfg: VerificationSettings = {
    ...DEFAULT_VERIFICATION_SETTINGS,
    ...(input.settings ?? {}),
  };

  const pIn = Math.max(0, Math.round(input.platformInputTokens || 0));
  const pOut = Math.max(0, Math.round(input.platformOutputTokens || 0));
  const uIn = Math.max(0, Math.round(input.upstreamUsage.inputTokens || 0));
  const uOut = Math.max(0, Math.round(input.upstreamUsage.outputTokens || 0));
  const uCacheRead = Math.max(
    0,
    Math.round(input.upstreamUsage.cacheReadTokens || 0),
  );
  const uCacheWrite = Math.max(
    0,
    Math.round(input.upstreamUsage.cacheWriteTokens || 0),
  );

  // Closed-source hidden reasoning token allowance (e.g. OpenAI o3/o4/gpt-5).
  // Skip when visible reasoning blocks were already counted into pOut (avoids double-counting).
  let effectivePlatformOut = pOut;
  const hiddenReasoning = Math.max(
    0,
    Math.round(
      input.upstreamReasoningTokens ?? input.upstreamUsage.reasoningTokens ?? 0,
    ),
  );
  if (
    hiddenReasoning > 0 &&
    !input.hasVisibleReasoning &&
    isHiddenReasoningModel(input.upstreamModel) &&
    (input.sourceType === 'official_payg' ||
      (typeof input.channelReputationScore === 'number' &&
        input.channelReputationScore >= 85))
  ) {
    const visibleBound = Math.max(512, pOut * 8);
    const maxBound =
      typeof input.maxCompletionTokens === 'number' &&
      Number.isFinite(input.maxCompletionTokens) &&
      input.maxCompletionTokens > 0
        ? Math.min(Math.max(0, input.maxCompletionTokens - pOut), visibleBound)
        : visibleBound;
    effectivePlatformOut = pOut + Math.min(hiddenReasoning, maxBound);
  }

  const pTotal = pIn + effectivePlatformOut;
  const uTotal = uIn + uOut;

  // Case 1: Upstream omitted usage completely (or omitted output while platform saw output)
  if (uTotal === 0) {
    if (pOut > 0) {
      return {
        settledUsage: {
          inputTokens: pIn,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          outputTokens: pOut,
        },
        platformInputTokens: pIn,
        platformOutputTokens: pOut,
        status: 'platform_fallback',
        overReportRatio: 0,
        overReportDeltaTokens: 0,
        clampedTokensSaved: 0,
      };
    }
    return {
      settledUsage: {
        inputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        outputTokens: 0,
      },
      platformInputTokens: pIn,
      platformOutputTokens: pOut,
      status: 'verified_ok',
      overReportRatio: 0,
      overReportDeltaTokens: 0,
      clampedTokensSaved: 0,
    };
  }

  if (uIn > 0 && uOut === 0 && pOut > 0) {
    const inCheck = cfg.tokenAuditEnabled
      ? reconcileSingleSide(uIn, pIn, cfg)
      : { settled: uIn, status: 'verified_ok' as UsageAuditStatus, ratio: 0, delta: 0 };
    return {
      settledUsage: {
        inputTokens: inCheck.settled,
        cacheReadTokens: Math.min(uCacheRead, inCheck.settled),
        cacheWriteTokens: Math.min(uCacheWrite, inCheck.settled),
        outputTokens: pOut,
      },
      platformInputTokens: pIn,
      platformOutputTokens: pOut,
      status: inCheck.status !== 'verified_ok' ? inCheck.status : 'platform_fallback',
      overReportRatio: Math.max(0, inCheck.ratio),
      overReportDeltaTokens: Math.max(0, inCheck.delta),
      clampedTokensSaved: Math.max(0, uIn - inCheck.settled),
    };
  }

  if (uIn === 0 && uOut > 0 && pIn > 0) {
    const outCheck = cfg.tokenAuditEnabled
      ? reconcileSingleSide(uOut, effectivePlatformOut, cfg)
      : { settled: uOut, status: 'verified_ok' as UsageAuditStatus, ratio: 0, delta: 0 };
    return {
      settledUsage: {
        inputTokens: pIn,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        outputTokens: outCheck.settled,
      },
      platformInputTokens: pIn,
      platformOutputTokens: pOut,
      status: outCheck.status !== 'verified_ok' ? outCheck.status : 'platform_fallback',
      overReportRatio: Math.max(0, outCheck.ratio),
      overReportDeltaTokens: Math.max(0, outCheck.delta),
      clampedTokensSaved: Math.max(0, uOut - outCheck.settled),
    };
  }

  if (!cfg.tokenAuditEnabled) {
    return {
      settledUsage: {
        inputTokens: uIn,
        cacheReadTokens: Math.min(uCacheRead, uIn),
        cacheWriteTokens: Math.min(uCacheWrite, uIn),
        outputTokens: uOut,
      },
      platformInputTokens: pIn,
      platformOutputTokens: pOut,
      status: 'verified_ok',
      overReportRatio: 0,
      overReportDeltaTokens: 0,
      clampedTokensSaved: 0,
    };
  }

  // If platform could not observe either side (e.g. non-standard binary or empty), trust upstream
  if (pTotal === 0) {
    return {
      settledUsage: {
        inputTokens: uIn,
        cacheReadTokens: Math.min(uCacheRead, uIn),
        cacheWriteTokens: Math.min(uCacheWrite, uIn),
        outputTokens: uOut,
      },
      platformInputTokens: pIn,
      platformOutputTokens: pOut,
      status: 'verified_ok',
      overReportRatio: 0,
      overReportDeltaTokens: 0,
      clampedTokensSaved: 0,
    };
  }

  // Independent per-side reconciliation (prevents low-input/high-output price arbitrage
  // AND empty-response output inflation when one side measures 0).
  const inSide = reconcileSingleSide(uIn, pIn, cfg);
  const outSide = reconcileSingleSide(uOut, effectivePlatformOut, cfg);

  const totalDelta = uTotal - pTotal;
  const totalRatio = totalDelta / Math.max(pTotal, 32);
  const driftThreshold = cfg.inflationDriftThresholdPct / 100;
  const fraudThreshold = cfg.inflationFraudThresholdPct / 100;

  // Also check combined total so split drift across both sides cannot slip past fraud threshold
  let totalStatus: UsageAuditStatus = 'verified_ok';
  if (totalDelta > SMALL_TOKEN_TOLERANCE && totalRatio > driftThreshold) {
    totalStatus =
      totalRatio > fraudThreshold &&
      totalDelta > cfg.inflationFraudMinDeltaTokens
        ? 'inflation_flagged'
        : 'clamped_drift';
  }

  const statusRank: Record<UsageAuditStatus, number> = {
    verified_ok: 0,
    platform_fallback: 1,
    clamped_drift: 2,
    inflation_flagged: 3,
  };
  let worstStatus: UsageAuditStatus = inSide.status;
  if (statusRank[outSide.status] > statusRank[worstStatus]) {
    worstStatus = outSide.status;
  }
  if (statusRank[totalStatus] > statusRank[worstStatus]) {
    worstStatus = totalStatus;
  }

  // When combined total crossed drift/fraud, clamp any inflated side down to platform measured
  const finalIn =
    totalStatus !== 'verified_ok' && uIn > pIn
      ? Math.min(inSide.settled, pIn)
      : inSide.settled;
  const finalOut =
    totalStatus !== 'verified_ok' && uOut > effectivePlatformOut
      ? Math.min(outSide.settled, effectivePlatformOut)
      : outSide.settled;

  const worstRatio = Math.max(totalRatio, inSide.ratio, outSide.ratio);
  const worstDelta = Math.max(totalDelta, inSide.delta, outSide.delta);
  const saved = Math.max(0, uIn + uOut - (finalIn + finalOut));

  return {
    settledUsage: {
      inputTokens: finalIn,
      cacheReadTokens: Math.min(uCacheRead, finalIn),
      cacheWriteTokens: Math.min(uCacheWrite, finalIn),
      outputTokens: finalOut,
    },
    platformInputTokens: pIn,
    platformOutputTokens: pOut,
    status: worstStatus,
    overReportRatio: worstStatus === 'verified_ok' ? totalRatio : worstRatio,
    overReportDeltaTokens:
      worstStatus === 'verified_ok' ? totalDelta : worstDelta,
    clampedTokensSaved: saved,
  };
}

function reconcileSingleSide(
  uSide: number,
  pSide: number,
  cfg: VerificationSettings,
): {
  settled: number;
  status: UsageAuditStatus;
  ratio: number;
  delta: number;
} {
  const delta = uSide - pSide;
  const ratio = delta / Math.max(pSide, 32);
  if (delta <= 0) {
    return {
      settled: uSide,
      status: 'verified_ok',
      ratio,
      delta,
    };
  }

  const driftThreshold = cfg.inflationDriftThresholdPct / 100;
  const fraudThreshold = cfg.inflationFraudThresholdPct / 100;

  // Small absolute tolerance (<= 24 tokens) is always tolerated without penalty
  if (delta <= SMALL_TOKEN_TOLERANCE) {
    return {
      settled: uSide,
      status: 'verified_ok',
      ratio,
      delta,
    };
  }

  // Within +12% drift tolerance (only when platform actually observed > 0 on this side)
  if (pSide > 0 && ratio <= driftThreshold) {
    const capped = Math.min(uSide, Math.ceil(pSide * cfg.inflationCapMultiplier));
    return {
      settled: capped,
      status: 'verified_ok',
      ratio,
      delta,
    };
  }

  // Drift (> +12%) or fraud (> +30% and delta > 100), OR platform observed 0 while upstream inflated > 24
  const isFraud =
    ratio > fraudThreshold && delta > cfg.inflationFraudMinDeltaTokens;
  return {
    settled: pSide, // Never falls back to uSide when pSide === 0
    status: isFraud ? 'inflation_flagged' : 'clamped_drift',
    ratio,
    delta,
  };
}
