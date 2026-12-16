import type { ChannelRecord } from '../../db/repositories.js';
import type { SystemSettings } from '../../db/sqlite.js';
import {
  evaluateSubscriptionWindowGuard,
  isWithinBeijingQuietHours,
} from '../account-protector.js';
import { selectBoundedLoadHrw, type HrwNode } from '../consistent-hash.js';
import type { ChannelProtocol } from '../presets.js';
import {
  resolveCostQualityWeights,
  scoreCostQualityBatch,
  type CostQualityChannelStat,
} from './cost-quality.js';
import { computeReputationRouteFactor } from '../reputation.js';
import type { RuntimeState } from '../runtime-state.js';
import { isOllamaModelLoaded } from '../self-hosted-poller.js';
import {
  filterResolvedEntriesForModel,
  resolveChannelUpstreamModel,
} from '../router.js';
import {
  isChannelRoutable,
  type MatchedResolvedChannelEntry,
  type ResolvedChannelEntry,
} from './visibility-resale.js';

export interface RouteCandidate {
  /** Physical serving channel (C_root). Same as entryChannel when direct. */
  channel: ChannelRecord;
  /** Entry channel selected for the caller (C_entry). */
  entryChannel: ChannelRecord;
  /** Physical serving channel (C_root). Explicit alias of channel. */
  physicalChannel: ChannelRecord;
  /** Full billing chain from entry to physical root: [C_entry, ..., C_root]. */
  chainChannels: ChannelRecord[];
  /** Compound multiplier across all hops: prod(ch.merchantMultiplier). */
  compoundMultiplier: number;
  /** True when chainChannels.length > 1 (resale wrapper). */
  isResale: boolean;
  /** Resolved upstream model name sent to physicalChannel (C_root). */
  resolvedUpstreamModel?: string;
  upstreamProtocol: ChannelProtocol;
  translated: boolean;
  stickyHit: boolean;
  allowElasticSlot?: boolean;
  pacingWaitMs?: number;
  preserveExistingSticky?: boolean;
  isColdOllama?: boolean;
}

export interface RoutePlan {
  candidates: RouteCandidate[];
  allCooling: boolean;
  allQuotaGuarded: boolean;
  allRpmLimited: boolean;
  allConcurrencyLimited: boolean;
  allContextExceeded: boolean;
  allPacingLimited: boolean;
  mixedUnavailable: boolean;
  coolingCount: number;
  quotaGuardedCount: number;
  rpmLimitedCount: number;
  concurrencyLimitedCount: number;
  reputationExcludedCount: number;
  contextExceededCount: number;
  pacingLimitedCount: number;
  compatibleChannelCount: number;
  modelMatchedChannelCount: number;
  quotaGuardReason: string;
  earliestCooldownRemainingSec: number;
  earliestPacingWaitSec: number;
  totalEnabledChannels: number;
}

export function selectUpstreamProtocol(
  channel: ChannelRecord,
  clientProtocol: ChannelProtocol,
): { upstreamProtocol: ChannelProtocol; translated: boolean } | null {
  if (channel.protocols.includes(clientProtocol)) {
    return { upstreamProtocol: clientProtocol, translated: false };
  }

  if (
    clientProtocol === 'openai-embeddings' ||
    clientProtocol === 'openai-rerank' ||
    clientProtocol === 'openai-images' ||
    clientProtocol === 'openai-audio-speech' ||
    clientProtocol === 'openai-audio-transcriptions'
  ) {
    return null;
  }

  if (clientProtocol === 'gemini') {
    if (channel.protocols.includes('openai-chat')) {
      return { upstreamProtocol: 'openai-chat', translated: true };
    }
    if (channel.protocols.includes('anthropic')) {
      return { upstreamProtocol: 'anthropic', translated: true };
    }
    return null;
  }

  if (clientProtocol === 'anthropic') {
    if (channel.protocols.includes('openai-chat')) {
      return { upstreamProtocol: 'openai-chat', translated: true };
    }
    if (channel.protocols.includes('gemini')) {
      return { upstreamProtocol: 'gemini', translated: true };
    }
    return null;
  }

  if (clientProtocol === 'openai-chat') {
    if (channel.protocols.includes('anthropic')) {
      return { upstreamProtocol: 'anthropic', translated: true };
    }
    if (channel.protocols.includes('gemini')) {
      return { upstreamProtocol: 'gemini', translated: true };
    }
    return null;
  }

  if (clientProtocol === 'openai-responses') {
    if (channel.protocols.includes('openai-chat')) {
      return { upstreamProtocol: 'openai-chat', translated: true };
    }
    if (channel.protocols.includes('anthropic')) {
      return { upstreamProtocol: 'anthropic', translated: true };
    }
    if (channel.protocols.includes('gemini')) {
      return { upstreamProtocol: 'gemini', translated: true };
    }
    return null;
  }

  return null;
}

export function buildRoutePlan(opts: {
  channels: ChannelRecord[];
  resolvedEntries?: ResolvedChannelEntry[];
  clientProtocol: ChannelProtocol;
  runtime: RuntimeState;
  fingerprint: string;
  prefixGroupKey?: string;
  estimatedPromptTokens?: number;
  requestModel?: string;
  settings?: SystemSettings;
  now?: number;
  usdToCnyRate?: number;
  /**
   * v0.18 M4 性价比打分输入：physicalChannel.id → 渠道统计。
   * 缺省/为空时回退旧 score 排序；settings.adaptiveRouting
   * .costQualityEnabled=false 时同样回退（与旧排序逐位一致）。
   */
  costQualityStats?: Map<string, CostQualityChannelStat>;
}): RoutePlan {
  const now = opts.now ?? Date.now();
  const usdToCnyRate =
    opts.usdToCnyRate ?? opts.settings?.relayQuota?.usdToCnyRate ?? 7.2;

  const baseEntries: ResolvedChannelEntry[] = opts.resolvedEntries
    ? opts.resolvedEntries.filter(
        (e) =>
          isChannelRoutable(e.entryChannel) &&
          isChannelRoutable(e.physicalChannel),
      )
    : opts.channels.filter(isChannelRoutable).map((ch) => ({
        entryChannel: ch,
        physicalChannel: ch,
        chainChannels: [ch],
        compoundMultiplier: ch.merchantMultiplier,
        isResale: false,
      }));

  const modelMatched = filterResolvedEntriesForModel(
    baseEntries,
    opts.requestModel,
    opts.settings,
  );

  const stickyChannelId = opts.fingerprint
    ? opts.runtime.getStickyChannel(opts.fingerprint, now)
    : undefined;

  interface CompatibleItem extends MatchedResolvedChannelEntry {
    channel: ChannelRecord; // physicalChannel (C_root)
    upstreamProtocol: ChannelProtocol;
    translated: boolean;
  }

  const isBetterForSameRoot = (
    cand: CompatibleItem,
    existing: CompatibleItem,
  ): boolean => {
    if (stickyChannelId) {
      const candExactSticky = cand.entryChannel.id === stickyChannelId;
      const existExactSticky = existing.entryChannel.id === stickyChannelId;
      if (candExactSticky !== existExactSticky) {
        return candExactSticky;
      }
    }
    if (cand.compoundMultiplier !== existing.compoundMultiplier) {
      return cand.compoundMultiplier < existing.compoundMultiplier;
    }
    if (cand.entryChannel.tier !== existing.entryChannel.tier) {
      return cand.entryChannel.tier < existing.entryChannel.tier;
    }
    if (cand.chainChannels.length !== existing.chainChannels.length) {
      return cand.chainChannels.length < existing.chainChannels.length;
    }
    return cand.entryChannel.createdAt < existing.entryChannel.createdAt;
  };

  const compatibleByRootId = new Map<string, CompatibleItem>();
  for (const matched of modelMatched) {
    const selected = selectUpstreamProtocol(
      matched.physicalChannel,
      opts.clientProtocol,
    );
    if (!selected) continue;
    const item: CompatibleItem = {
      ...matched,
      channel: matched.physicalChannel,
      upstreamProtocol: selected.upstreamProtocol,
      translated: selected.translated,
    };
    const rootId = matched.physicalChannel.id;
    const existing = compatibleByRootId.get(rootId);
    if (!existing || isBetterForSameRoot(item, existing)) {
      compatibleByRootId.set(rootId, item);
    }
  }
  const compatible = Array.from(compatibleByRootId.values());

  interface HealthyItem extends CompatibleItem {
    score: number;
    allowElasticSlot: boolean;
    pacingWaitMs: number;
    pacingDeferred: boolean;
    inQuietHours: boolean;
    stickySoftGuarded: boolean;
    isColdOllama: boolean;
  }

  const healthy: HealthyItem[] = [];
  let coolingCount = 0;
  let quotaGuardedCount = 0;
  let rpmLimitedCount = 0;
  let concurrencyLimitedCount = 0;
  let reputationExcludedCount = 0;
  let contextExceededCount = 0;
  let pacingLimitedCount = 0;
  let firstQuotaGuardReason = '';
  let earliestCooldownRemainingSec = Number.POSITIVE_INFINITY;
  let earliestPacingWaitSec = Number.POSITIVE_INFINITY;
  let stickyOverflowedHealthy = false;

  for (const item of compatible) {
    const ch = item.physicalChannel;
    const isStickyTarget =
      Boolean(stickyChannelId) &&
      (stickyChannelId === ch.id || stickyChannelId === item.entryChannel.id);

    if (
      ch.maxContextTokens &&
      ch.maxContextTokens > 0 &&
      opts.estimatedPromptTokens &&
      opts.estimatedPromptTokens > Math.floor(ch.maxContextTokens * 0.95)
    ) {
      contextExceededCount += 1;
      continue;
    }

    if (opts.runtime.isInCooldown(ch.id, now)) {
      coolingCount += 1;
      const snap = opts.runtime.getChannelSnapshot(
        ch.id,
        now,
        ch.quotaGuardPercent,
        opts.settings?.adaptiveRouting,
        ch.lowBalanceGuardCny,
        usdToCnyRate,
      );
      if (snap.cooldownRemainingSec < earliestCooldownRemainingSec) {
        earliestCooldownRemainingSec = snap.cooldownRemainingSec;
      }
      continue;
    }

    const quotaEval = opts.runtime.evaluateQuotaGuard(
      ch.id,
      ch.quotaGuardPercent,
      now,
      ch.lowBalanceGuardCny,
      usdToCnyRate,
    );
    if (quotaEval.guarded) {
      quotaGuardedCount += 1;
      if (!firstQuotaGuardReason) {
        firstQuotaGuardReason = `${ch.name}: ${quotaEval.reason}`;
      }
      continue;
    }

    if (opts.runtime.isChannelRpmSaturated(ch.id, ch.rpmLimit, now)) {
      rpmLimitedCount += 1;
      if (isStickyTarget) {
        stickyOverflowedHealthy = true;
      }
      continue;
    }

    const repScore =
      typeof ch.reputationScore === 'number' &&
      Number.isFinite(ch.reputationScore)
        ? ch.reputationScore
        : 80;
    const rawRepFactor = computeReputationRouteFactor(repScore);
    if (
      rawRepFactor <= 0 &&
      (item.entryChannel.visibility === 'public' || ch.visibility === 'public')
    ) {
      reputationExcludedCount += 1;
      continue;
    }
    const reputationFactor = rawRepFactor > 0 ? rawRepFactor : 0.25;

    const active = opts.runtime.getActiveCount(ch.id);
    const effectiveMax = opts.runtime.getEffectiveMaxConcurrency(ch, now);
    const latency = opts.runtime.getChannelRecentLatency(
      ch.id,
      opts.settings?.adaptiveRouting,
      now,
    );

    if (ch.sourceType === 'self_hosted') {
      const telemetry = opts.runtime.getSelfHostedTelemetry(ch.id);
      const loadSaturated = telemetry?.loadSaturated ?? false;
      const kvRatio = telemetry?.kvCacheUsageRatio ?? null;
      const loadFactor = telemetry?.loadFactor ?? 1.0;
      const resolvedTargetModel =
        item.resolvedUpstreamModel ||
        resolveChannelUpstreamModel(ch, opts.requestModel ?? '');
      const isColdOllama =
        (telemetry?.engineType === 'ollama' || ch.engineType === 'ollama') &&
        isOllamaModelLoaded(telemetry, ch.upstreamModel, resolvedTargetModel) ===
          false;

      if (loadSaturated) {
        concurrencyLimitedCount += 1;
        if (isStickyTarget) {
          stickyOverflowedHealthy = true;
        }
        continue;
      }

      let allowElasticSlot = false;
      if (effectiveMax > 0 && active >= effectiveMax) {
        if (
          isStickyTarget &&
          active === effectiveMax &&
          !opts.runtime.isElasticSlotInUse(ch.id) &&
          (kvRatio === null || kvRatio < 0.9)
        ) {
          allowElasticSlot = true;
        } else {
          concurrencyLimitedCount += 1;
          if (isStickyTarget) {
            stickyOverflowedHealthy = true;
          }
          continue;
        }
      }

      const maxC = Math.max(1, effectiveMax);
      const availableRatio = allowElasticSlot
        ? 0.05
        : Math.max(0.05, (maxC - active) / maxC);
      const coldFactor = isColdOllama ? 0.5 : 1.0;
      const score =
        ch.weight *
        availableRatio *
        latency.adaptiveFactor *
        loadFactor *
        coldFactor *
        reputationFactor;
      healthy.push({
        ...item,
        score,
        allowElasticSlot,
        pacingWaitMs: 0,
        pacingDeferred: false,
        inQuietHours: false,
        stickySoftGuarded: false,
        isColdOllama,
      });
      continue;
    }

    if (ch.sourceType === 'subscription_relay') {
      if (effectiveMax > 0 && active >= effectiveMax) {
        concurrencyLimitedCount += 1;
        if (isStickyTarget) {
          stickyOverflowedHealthy = true;
        }
        continue;
      }

      const policy = ch.protectionPolicy;
      const isExistingSession =
        Boolean(opts.fingerprint) &&
        (isStickyTarget ||
          opts.runtime.hasSubscriptionSession(ch.id, opts.fingerprint, now));

      const windowUsage = opts.runtime.getSubscriptionWindowUsage(ch.id, now);
      const winGuard = evaluateSubscriptionWindowGuard({
        policy,
        usage: windowUsage,
        isStickySession: isExistingSession,
      });
      if (
        winGuard.hardBlocked ||
        (!isExistingSession && winGuard.guardedForNewSession)
      ) {
        quotaGuardedCount += 1;
        if (!firstQuotaGuardReason && winGuard.reason) {
          firstQuotaGuardReason = `${ch.name}: ${winGuard.reason}`;
        }
        continue;
      }

      const activeSessions = opts.runtime.getSubscriptionActiveSessionCount(
        ch.id,
        now,
      );
      if (!isExistingSession && activeSessions >= policy.maxActiveSessions) {
        quotaGuardedCount += 1;
        if (!firstQuotaGuardReason) {
          firstQuotaGuardReason = `${ch.name}: 活跃会话已达上限 (${activeSessions}/${policy.maxActiveSessions})`;
        }
        continue;
      }

      const inQuietHours = isWithinBeijingQuietHours(
        policy.quietHoursBeijing,
        now,
      );

      const pacingWaitMs = opts.runtime.getPacingWaitMs(ch.id, now);
      const maxSoleCandidateWaitMs = Math.min(
        5_000,
        Math.max(2_500, policy.minIntervalMs + policy.jitterMs),
      );
      if (pacingWaitMs > maxSoleCandidateWaitMs) {
        pacingLimitedCount += 1;
        if (isStickyTarget) {
          stickyOverflowedHealthy = true;
        }
        const waitSec = Math.max(1, Math.ceil(pacingWaitMs / 1000));
        if (waitSec < earliestPacingWaitSec) {
          earliestPacingWaitSec = waitSec;
        }
        continue;
      }

      const stickyInlineAllowed =
        isStickyTarget && pacingWaitMs <= policy.maxInlineWaitMs;
      const pacingDeferred = pacingWaitMs > 0 && !stickyInlineAllowed;

      const maxC = Math.max(1, effectiveMax);
      const availableRatio = Math.max(0.05, (maxC - active) / maxC);
      const score =
        ch.weight * availableRatio * latency.adaptiveFactor * reputationFactor;
      healthy.push({
        ...item,
        score,
        allowElasticSlot: false,
        pacingWaitMs,
        pacingDeferred,
        inQuietHours,
        stickySoftGuarded: Boolean(winGuard.stickySoftGuarded),
        isColdOllama: false,
      });
      continue;
    }

    if (effectiveMax > 0 && active >= effectiveMax) {
      concurrencyLimitedCount += 1;
      if (isStickyTarget) {
        stickyOverflowedHealthy = true;
      }
      continue;
    }
    const maxC = Math.max(1, effectiveMax);
    const availableRatio = Math.max(0.05, (maxC - active) / maxC);
    const score =
      ch.weight * availableRatio * latency.adaptiveFactor * reputationFactor;
    healthy.push({
      ...item,
      score,
      allowElasticSlot: false,
      pacingWaitMs: 0,
      pacingDeferred: false,
      inQuietHours: false,
      stickySoftGuarded: false,
      isColdOllama: false,
    });
  }

  // v0.18 M4 性价比打分：同批归一化后逐通道打分。未启用、无 stats、
  // 或通道缺 stats 时 map 为空/缺项，比较器自动回退旧 score 排序。
  const costQualityWeights = resolveCostQualityWeights(opts.settings);
  const costQualityScores = new Map<string, number>();
  if (
    costQualityWeights.enabled &&
    opts.costQualityStats &&
    opts.costQualityStats.size > 0
  ) {
    const batch: Array<{ channelId: string; stat: CostQualityChannelStat }> =
      [];
    for (const item of healthy) {
      const stat = opts.costQualityStats.get(item.physicalChannel.id);
      if (stat) batch.push({ channelId: item.physicalChannel.id, stat });
    }
    if (batch.length > 0) {
      for (const [channelId, score] of scoreCostQualityBatch(
        batch,
        costQualityWeights,
      )) {
        costQualityScores.set(channelId, score);
      }
    }
  }

  healthy.sort((a, b) => {
    if (a.physicalChannel.tier !== b.physicalChannel.tier) {
      return a.physicalChannel.tier - b.physicalChannel.tier;
    }
    if (a.stickySoftGuarded !== b.stickySoftGuarded) {
      return a.stickySoftGuarded ? 1 : -1;
    }
    if (a.pacingDeferred !== b.pacingDeferred) {
      return a.pacingDeferred ? 1 : -1;
    }
    if (a.inQuietHours !== b.inQuietHours) {
      return a.inQuietHours ? 1 : -1;
    }
    if (a.translated !== b.translated) {
      return a.translated ? 1 : -1;
    }
    if (a.isColdOllama !== b.isColdOllama) {
      return a.isColdOllama ? 1 : -1;
    }
    const costQualityA = costQualityScores.get(a.physicalChannel.id);
    const costQualityB = costQualityScores.get(b.physicalChannel.id);
    if (costQualityA !== undefined && costQualityB !== undefined) {
      // Quantize to 0.02 buckets (strict weak ordering) so sub-0.01 TTFT jitter
      // on equivalent channels falls through to availableRatio load balancing
      // instead of causing single-channel thundering herd oscillation.
      const bucketA = Math.round(costQualityA * 50);
      const bucketB = Math.round(costQualityB * 50);
      if (bucketA !== bucketB) {
        return bucketB - bucketA;
      }
    }
    if (b.score !== a.score) {
      return b.score - a.score;
    }
    if (a.compoundMultiplier !== b.compoundMultiplier) {
      return a.compoundMultiplier - b.compoundMultiplier;
    }
    return a.physicalChannel.createdAt - b.physicalChannel.createdAt;
  });

  const bestAvailableTier =
    healthy.length > 0 ? healthy[0]!.physicalChannel.tier : null;
  const candidates: RouteCandidate[] = [];

  const toCandidate = (
    item: HealthyItem,
    stickyHit: boolean,
    preserveExistingSticky?: boolean,
  ): RouteCandidate => {
    const out: RouteCandidate = {
      channel: item.physicalChannel,
      entryChannel: item.entryChannel,
      physicalChannel: item.physicalChannel,
      chainChannels: item.chainChannels,
      compoundMultiplier: item.compoundMultiplier,
      isResale: item.isResale,
      resolvedUpstreamModel: item.resolvedUpstreamModel,
      upstreamProtocol: item.upstreamProtocol,
      translated: item.translated,
      stickyHit,
    };
    if (item.allowElasticSlot) out.allowElasticSlot = true;
    if (item.pacingWaitMs > 0) out.pacingWaitMs = item.pacingWaitMs;
    if (preserveExistingSticky) out.preserveExistingSticky = true;
    if (item.isColdOllama) out.isColdOllama = true;
    return out;
  };

  if (stickyChannelId && bestAvailableTier !== null) {
    const stickyIdx = healthy.findIndex(
      (item) =>
        item.physicalChannel.id === stickyChannelId ||
        item.entryChannel.id === stickyChannelId,
    );
    if (
      stickyIdx >= 0 &&
      healthy[stickyIdx]!.physicalChannel.tier <= bestAvailableTier
    ) {
      const stickyItem = healthy[stickyIdx]!;
      const hasCleanerSameTierAlternative = healthy.some((other, idx) => {
        if (
          idx === stickyIdx ||
          other.physicalChannel.tier !== stickyItem.physicalChannel.tier
        ) {
          return false;
        }
        if (stickyItem.pacingDeferred && !other.pacingDeferred) return true;
        if (stickyItem.inQuietHours && !other.inQuietHours) return true;
        if (stickyItem.stickySoftGuarded && !other.stickySoftGuarded) return true;
        return false;
      });
      if (hasCleanerSameTierAlternative) {
        stickyOverflowedHealthy = true;
      } else {
        healthy.splice(stickyIdx, 1);
        candidates.push(toCandidate(stickyItem, true));
      }
    }
  }

  if (
    candidates.length === 0 &&
    opts.prefixGroupKey &&
    bestAvailableTier !== null
  ) {
    const topSelfHosted = healthy.filter(
      (item) =>
        item.physicalChannel.tier === bestAvailableTier &&
        item.physicalChannel.sourceType === 'self_hosted' &&
        !item.translated &&
        !item.pacingDeferred &&
        !item.inQuietHours,
    );
    const warmSelfHosted = topSelfHosted.filter((item) => !item.isColdOllama);
    const hrwPool = warmSelfHosted.length > 0 ? warmSelfHosted : topSelfHosted;
    if (hrwPool.length > 0) {
      const hrwNodes: HrwNode[] = hrwPool.map((item) => {
        const telemetry = opts.runtime.getSelfHostedTelemetry(
          item.physicalChannel.id,
        );
        const active = opts.runtime.getActiveCount(item.physicalChannel.id);
        const waiting = telemetry?.waitingReqs ?? 0;
        const effMax = opts.runtime.getEffectiveMaxConcurrency(
          item.physicalChannel,
          now,
        );
        return {
          id: item.physicalChannel.id,
          weight: item.physicalChannel.weight,
          activeLoad: active + waiting,
          maxCapacity: effMax,
        };
      });
      const chosenId = selectBoundedLoadHrw(opts.prefixGroupKey, hrwNodes, 1.25);
      if (chosenId) {
        const chosenIdx = healthy.findIndex(
          (item) => item.physicalChannel.id === chosenId,
        );
        if (chosenIdx >= 0) {
          const [chosenItem] = healthy.splice(chosenIdx, 1);
          candidates.push(
            toCandidate(
              chosenItem!,
              false,
              stickyOverflowedHealthy ? true : undefined,
            ),
          );
        }
      }
    }
  }

  for (const item of healthy) {
    candidates.push(
      toCandidate(item, false, stickyOverflowedHealthy ? true : undefined),
    );
  }

  const noAvailable = compatible.length > 0 && candidates.length === 0;
  const unavailableReasons =
    (coolingCount > 0 ? 1 : 0) +
    (quotaGuardedCount > 0 ? 1 : 0) +
    (rpmLimitedCount > 0 ? 1 : 0) +
    (concurrencyLimitedCount > 0 ? 1 : 0) +
    (reputationExcludedCount > 0 ? 1 : 0) +
    (contextExceededCount > 0 ? 1 : 0) +
    (pacingLimitedCount > 0 ? 1 : 0);

  return {
    candidates,
    allCooling:
      noAvailable &&
      coolingCount > 0 &&
      quotaGuardedCount === 0 &&
      rpmLimitedCount === 0 &&
      concurrencyLimitedCount === 0 &&
      reputationExcludedCount === 0 &&
      contextExceededCount === 0 &&
      pacingLimitedCount === 0,
    allQuotaGuarded:
      noAvailable &&
      quotaGuardedCount > 0 &&
      coolingCount === 0 &&
      rpmLimitedCount === 0 &&
      concurrencyLimitedCount === 0 &&
      reputationExcludedCount === 0 &&
      contextExceededCount === 0 &&
      pacingLimitedCount === 0,
    allRpmLimited:
      noAvailable &&
      rpmLimitedCount > 0 &&
      coolingCount === 0 &&
      quotaGuardedCount === 0 &&
      concurrencyLimitedCount === 0 &&
      reputationExcludedCount === 0 &&
      contextExceededCount === 0 &&
      pacingLimitedCount === 0,
    allConcurrencyLimited:
      noAvailable &&
      concurrencyLimitedCount > 0 &&
      coolingCount === 0 &&
      quotaGuardedCount === 0 &&
      rpmLimitedCount === 0 &&
      reputationExcludedCount === 0 &&
      contextExceededCount === 0 &&
      pacingLimitedCount === 0,
    allContextExceeded:
      noAvailable &&
      contextExceededCount > 0 &&
      coolingCount === 0 &&
      quotaGuardedCount === 0 &&
      rpmLimitedCount === 0 &&
      concurrencyLimitedCount === 0 &&
      reputationExcludedCount === 0 &&
      pacingLimitedCount === 0,
    allPacingLimited:
      noAvailable &&
      pacingLimitedCount > 0 &&
      coolingCount === 0 &&
      quotaGuardedCount === 0 &&
      rpmLimitedCount === 0 &&
      concurrencyLimitedCount === 0 &&
      reputationExcludedCount === 0 &&
      contextExceededCount === 0,
    mixedUnavailable: noAvailable && unavailableReasons > 1,
    coolingCount,
    quotaGuardedCount,
    rpmLimitedCount,
    concurrencyLimitedCount,
    reputationExcludedCount,
    contextExceededCount,
    pacingLimitedCount,
    compatibleChannelCount: compatible.length,
    modelMatchedChannelCount: modelMatched.length,
    quotaGuardReason: firstQuotaGuardReason,
    earliestCooldownRemainingSec: Number.isFinite(earliestCooldownRemainingSec)
      ? earliestCooldownRemainingSec
      : 0,
    earliestPacingWaitSec: Number.isFinite(earliestPacingWaitSec)
      ? earliestPacingWaitSec
      : 0,
    totalEnabledChannels: baseEntries.length,
  };
}
