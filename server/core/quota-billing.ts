import {
  getActiveKeyMediaHoldMicroCny,
  getActiveWalletMediaHoldMicroCny,
} from '../db/media/media-holds-repo.js';
import {
  getMerchantPortalRepository,
  type MerchantPortalRepository,
} from '../db/merchant-portal-repo.js';
import {
  getWalletSpendable,
  getWalletSpendableMicro,
  type ApiKeyRecord,
  type ChannelRecord,
  type ChannelSourceType,
  type FlashRepository,
  type MemberRecord,
} from '../db/repositories.js';
import type { FlashDatabase, SystemSettings } from '../db/sqlite.js';
import { getApiKeyMonthlyCostCny } from './monthly-budget.js';
export * from './monthly-budget.js';
import { roundMicroCny } from './billing-chain.js';
import {
  inspectOrgCascadeSnapshot,
  type OrgCascadeResolveResult,
  type OrgCascadeSnapshot,
} from './orgs/budget-cascade.js';
import { resolveOrgScopedEligibleEntries } from './orgs/byok-routing.js';
import type { OrgByokStrategy } from './orgs/types.js';
import { getPresetById } from './presets.js';
import {
  evaluateChannelModelAccess,
  isChannelAllowedByPlanTier,
  pickHigherPriorityAccessDecision,
  resolveCallerPlanTierContext,
  type ChannelModelAccessDecision,
} from './router/tier-gate.js';
import {
  buildChannelAccessContext,
  collectExposedModelsFromEntries,
  isChannelRoutable,
  isKeyModelAllowed,
  isPassthroughChannel,
  resolveChainModelMatch,
  resolveEffectiveAllowedGroups,
  resolveEffectiveAllowedSourceTypes,
  resolveEligibleChannelEntries,
  wildcardMatch,
  type EffectiveGroupFilter,
  type EffectiveSourceTypeFilter,
  type ResaleResolverContext,
  type ResolvedChannelEntry,
  type VisibilityCaller,
} from './router.js';
import type { BalanceMeter, RuntimeState } from './runtime-state.js';

export const UNLIMITED_HARD_LIMIT_USD = 100_000_000;

export type BillingMode =
  | 'key_total'
  | 'member_total'
  | 'key_daily'
  | 'member_daily'
  | 'upstream_pool'
  | 'org_budget'
  | 'unlimited';

export interface DesensitizedUpstreamChannelQuota {
  id: string;
  name: string;
  providerLabel: string;
  channelGroup: string;
  tier: number;
  status: 'healthy' | 'cooldown' | 'quota_guarded';
  balance: BalanceMeter | null;
  rollingPercent: number | null;
  weeklyPercent: number | null;
  monthlyPercent: number | null;
  fetchedAt: number | null;
}

export interface UpstreamPoolQuotaSummary {
  totalUsd: number;
  usedUsd: number;
  remainingUsd: number;
  remainingCny: number;
  knownCount: number;
  finiteCount: number;
  unlimitedCount: number;
  totalChannels: number;
}

export interface EffectiveUsdSummary {
  hardLimitUsd: number;
  usedUsd: number;
  remainingUsd: number | null;
  unlimited: boolean;
  usdToCnyRate: number;
}

export interface KeyQuotaMemberSummary {
  id: string;
  name: string;
  enabled: boolean;
  dailyCostLimitCny: number | null;
  totalCostLimitCny: number | null;
  enforceDailyCostLimit: boolean;
  enforceTotalCostLimit: boolean;
  usedCostCny: number;
  earnedCny: number;
  spendableCny: number | null;
  usedTokens: number;
  usedRequests: number;
  todayTokens: number;
  todayRequests: number;
  todayCostCny: number;
  boundUserCount: number;
  isSharedWallet: boolean;
  allowedGroups: string[];
  allowedModels: string[];
}

export interface KeyQuotaOrgSummary {
  orgId: string;
  orgName: string | null;
  active: boolean;
  inactiveCode: string | null;
  inactiveMessage: string | null;
  byokStrategy: OrgByokStrategy | null;
  walletBalanceCny: number | null;
  minRemainingCny: number | null;
  effectiveRemainingCny: number | null;
  enforceWalletBalance: boolean;
}

export interface KeyQuotaReport {
  key: {
    id: string;
    name: string;
    keyPrefix: string;
    enabled: boolean;
    memberId: string | null;
    orgId?: string | null;
    orgProjectId?: string | null;
    priceMultiplier: number;
    expiresAt: number | null;
    exposeUpstreamQuota: boolean;
    createdAt: number;
    lastUsedAt: number | null;
  };
  member: KeyQuotaMemberSummary | null;
  org?: KeyQuotaOrgSummary | null;
  usage: {
    todayTokens: number;
    todayRequests: number;
    todayCostCny: number;
    totalTokens: number;
    totalRequests: number;
    totalCostCny: number;
  };
  limits: {
    dailyTokenLimit: number | null;
    enforceDailyTokenLimit: boolean;
    dailyCostLimitCny: number | null;
    enforceDailyCostLimit: boolean;
    totalCostLimitCny: number | null;
    enforceTotalCostLimit: boolean;
    remainingDailyCostCny: number | null;
    remainingTotalCostCny: number | null;
    memberDailyCostLimitCny: number | null;
    memberTotalCostLimitCny: number | null;
    memberRemainingDailyCostCny: number | null;
    memberRemainingTotalCostCny: number | null;
    expiresAt: number | null;
    allowedGroups: string[];
    effectiveGroups: string[];
    allowedSourceTypes: ChannelSourceType[];
    effectiveSourceTypes: ChannelSourceType[];
    exposedModels: string[];
  };
  billingMode: BillingMode;
  effectiveUsd: EffectiveUsdSummary;
  upstreamPool: {
    exposed: boolean;
    summary: UpstreamPoolQuotaSummary | null;
    channels: DesensitizedUpstreamChannelQuota[];
  };
  generatedAt: number;
}

export interface OpenAiBillingSubscriptionResponse {
  object: 'billing_subscription';
  has_payment_method: boolean;
  canceled: boolean;
  canceled_at: null;
  delinquent: null;
  access_until: number;
  soft_limit: number;
  hard_limit: number;
  system_hard_limit: number;
  soft_limit_usd: number;
  hard_limit_usd: number;
  system_hard_limit_usd: number;
  unlimited_quota: boolean;
  flash_studio: {
    mode: BillingMode;
    currency: 'USD';
    usd_to_cny_rate: number;
  };
}

export interface OpenAiBillingUsageResponse {
  object: 'list';
  total_usage: number;
  daily_costs: Array<Record<string, unknown>>;
  flash_studio: {
    mode: BillingMode;
    used_usd: number;
    used_cny: number;
  };
}

function round4(val: number): number {
  return Math.round(val * 10_000) / 10_000;
}

function resolveUsdToCnyRate(settings: SystemSettings): number {
  const rate = settings.relayQuota?.usdToCnyRate;
  return typeof rate === 'number' && Number.isFinite(rate) && rate > 0
    ? rate
    : 7.2;
}

function isModelPermittedForKeyAndMember(
  apiKey: Pick<ApiKeyRecord, 'allowedModels'>,
  member: Pick<MemberRecord, 'allowedModels'> | null,
  modelId: string,
): boolean {
  if (!isKeyModelAllowed(apiKey, modelId)) {
    return false;
  }
  if (
    member &&
    member.allowedModels.length > 0 &&
    !isKeyModelAllowed({ allowedModels: member.allowedModels }, modelId)
  ) {
    return false;
  }
  return true;
}

function doesEntryMatchAllowedModels(
  entry: ResolvedChannelEntry,
  apiKey: Pick<ApiKeyRecord, 'allowedModels'>,
  member: Pick<MemberRecord, 'allowedModels'> | null,
  settings: SystemSettings,
  exposedModels: string[],
): boolean {
  const keyPatterns = apiKey.allowedModels ?? [];
  const memberPatterns = member?.allowedModels ?? [];
  if (keyPatterns.length === 0 && memberPatterns.length === 0) {
    return true;
  }

  const root = entry.physicalChannel;
  // Unrestricted passthrough chain can serve any requested model
  if (
    isPassthroughChannel(root) &&
    entry.chainChannels.every((c) => !c.modelPatterns || c.modelPatterns.length === 0)
  ) {
    return true;
  }

  // Any permitted exposed model that routes to this entry keeps it
  if (
    exposedModels.some(
      (modelId) =>
        resolveChainModelMatch(entry.chainChannels, modelId, settings).matched,
    )
  ) {
    return true;
  }

  // Explicit modelMap entries on any hop permitted by Key & Member
  for (const hop of entry.chainChannels) {
    if (
      hop.modelMap &&
      Object.keys(hop.modelMap).some(
        (sourceModel) =>
          isModelPermittedForKeyAndMember(apiKey, member, sourceModel) &&
          resolveChainModelMatch(entry.chainChannels, sourceModel, settings)
            .matched,
      )
    ) {
      return true;
    }
  }

  // Explicit upstreamModel (non-passthrough) permitted by Key & Member
  if (
    !isPassthroughChannel(root) &&
    root.upstreamModel.trim() &&
    isModelPermittedForKeyAndMember(apiKey, member, root.upstreamModel) &&
    resolveChainModelMatch(entry.chainChannels, root.upstreamModel, settings)
      .matched
  ) {
    return true;
  }

  // Explicit modelPatterns matching Key & Member whitelist (in either direction)
  const combinedAllowedPatterns = [...keyPatterns, ...memberPatterns];
  const entryPatterns =
    entry.chainChannels.find((hop) => hop.modelPatterns.length > 0)
      ?.modelPatterns ?? [];
  for (const chPattern of entryPatterns) {
    if (isModelPermittedForKeyAndMember(apiKey, member, chPattern)) {
      return true;
    }
    for (const allowed of combinedAllowedPatterns) {
      if (
        isModelPermittedForKeyAndMember(apiKey, member, allowed) &&
        wildcardMatch(chPattern, allowed)
      ) {
        return true;
      }
    }
  }

  // Concrete allowed models (e.g. claude-3-5-sonnet under mapClaudeModels) routing to this chain
  for (const allowed of combinedAllowedPatterns) {
    if (
      !allowed.includes('*') &&
      isModelPermittedForKeyAndMember(apiKey, member, allowed) &&
      resolveChainModelMatch(entry.chainChannels, allowed, settings).matched
    ) {
      return true;
    }
  }

  return false;
}

export function resolveEligibleUpstreamChannels(opts: {
  apiKey: ApiKeyRecord;
  member: MemberRecord | null;
  channels: ChannelRecord[];
  settings: SystemSettings;
  ownerAllowedSourceTypes?: readonly ChannelSourceType[] | null;
  walletMemberId?: string | null;
  isPublicMarketEnabled?: boolean;
  getMerchantOwnerUserId?: (merchantId: string) => string | null | undefined;
  isMerchantActive?: (merchantId: string) => boolean;
  isMerchantPublicDepositEligible?: (merchantId: string) => boolean;
  hasTeamGrant?: VisibilityCaller['hasTeamGrant'];
  hasInviteGrant?: VisibilityCaller['hasInviteGrant'];
  resaleResolver?: ResaleResolverContext;
}): {
  effectiveGroups: EffectiveGroupFilter;
  effectiveSourceTypes: EffectiveSourceTypeFilter;
  exposedModels: string[];
  channels: ChannelRecord[];
} {
  const effectiveGroups = resolveEffectiveAllowedGroups(
    opts.apiKey,
    opts.member,
  );
  const effectiveSourceTypes = resolveEffectiveAllowedSourceTypes(
    opts.apiKey,
    opts.member,
    opts.ownerAllowedSourceTypes,
  );

  const resolved = resolveEligibleChannelEntries({
    allChannels: opts.channels,
    caller: {
      ownerUserId: opts.apiKey.ownerUserId,
      walletMemberId:
        opts.walletMemberId ?? opts.member?.id ?? opts.apiKey.memberId ?? null,
      isPublicMarketEnabled:
        opts.isPublicMarketEnabled ??
        opts.settings.featureFlags?.publicMarket,
      getMerchantOwnerUserId: opts.getMerchantOwnerUserId ?? (() => null),
      isMerchantActive: opts.isMerchantActive,
      isMerchantPublicDepositEligible: opts.isMerchantPublicDepositEligible,
      hasTeamGrant: opts.hasTeamGrant,
      hasInviteGrant: opts.hasInviteGrant,
    },
    resaleResolver: opts.resaleResolver,
    groupFilter: effectiveGroups,
    sourceFilter: effectiveSourceTypes,
  });

  const exposedModels =
    resolved.visibilityOrCascadeFilteredAll ||
    resolved.groupFilteredAll ||
    resolved.sourceFilteredAll
      ? []
      : collectExposedModelsFromEntries(
          opts.settings,
          resolved.eligibleEntries,
        ).filter((id) =>
          isModelPermittedForKeyAndMember(opts.apiKey, opts.member, id),
        );

  const eligibleEntries = resolved.eligibleEntries.filter((entry) =>
    doesEntryMatchAllowedModels(
      entry,
      opts.apiKey,
      opts.member,
      opts.settings,
      exposedModels,
    ),
  );

  // Deduplicate by physical root channel ID for upstream pool quota aggregation & polling
  const seenPhysical = new Set<string>();
  const eligiblePhysicalChannels: ChannelRecord[] = [];
  for (const entry of eligibleEntries) {
    if (seenPhysical.has(entry.physicalChannel.id)) continue;
    seenPhysical.add(entry.physicalChannel.id);
    eligiblePhysicalChannels.push(entry.physicalChannel);
  }

  return {
    effectiveGroups,
    effectiveSourceTypes,
    exposedModels,
    channels: eligiblePhysicalChannels,
  };
}

export interface OrgKeyEffectiveQuota {
  unlimited: boolean;
  effectiveRemainingCny: number | null;
  usedCny: number;
  totalLimitCny: number | null;
  orgMinRemainingCny: number | null;
}

/**
 * Computes effective quota for an Org-scoped API key strictly from
 * `OrgCascadeSnapshot.minRemainingMicro` intersected with the key's own caps.
 * NEVER reads or falls back to personal wallet balances.
 */
export function computeOrgKeyEffectiveQuota(params: {
  apiKey: ApiKeyRecord;
  snapshot: OrgCascadeSnapshot | null;
  db: FlashDatabase;
  keyTodayCostCny: number;
  now?: number;
}): OrgKeyEffectiveQuota {
  const { apiKey, snapshot, db, keyTodayCostCny } = params;
  const now = params.now ?? Date.now();
  const usedCny = roundMicroCny(Math.max(0, apiKey.usedCostCny));

  if (!snapshot) {
    return {
      unlimited: false,
      effectiveRemainingCny: 0,
      usedCny,
      totalLimitCny: usedCny,
      orgMinRemainingCny: 0,
    };
  }

  const bounds: number[] = [];
  const orgMinRemainingCny = Number.isFinite(snapshot.minRemainingMicro)
    ? Math.max(0, roundMicroCny(snapshot.minRemainingMicro / 1_000_000))
    : null;
  if (orgMinRemainingCny !== null) {
    bounds.push(orgMinRemainingCny);
  }
  if (apiKey.totalCostLimitCny !== null && apiKey.totalCostLimitCny >= 0) {
    bounds.push(
      Math.max(0, roundMicroCny(apiKey.totalCostLimitCny - apiKey.usedCostCny)),
    );
  }
  if (
    apiKey.dailyCostSoftLimitCny !== null &&
    apiKey.dailyCostSoftLimitCny >= 0
  ) {
    bounds.push(
      Math.max(0, roundMicroCny(apiKey.dailyCostSoftLimitCny - keyTodayCostCny)),
    );
  }
  if (
    apiKey.monthlyCostLimitCny !== null &&
    apiKey.monthlyCostLimitCny !== undefined &&
    apiKey.monthlyCostLimitCny >= 0
  ) {
    const keyMonthlyCost = getApiKeyMonthlyCostCny(db, apiKey.id, now);
    bounds.push(
      Math.max(0, roundMicroCny(apiKey.monthlyCostLimitCny - keyMonthlyCost)),
    );
  }

  if (bounds.length > 0) {
    const effectiveRemainingCny = roundMicroCny(Math.min(...bounds));
    return {
      unlimited: false,
      effectiveRemainingCny,
      usedCny,
      totalLimitCny: roundMicroCny(usedCny + effectiveRemainingCny),
      orgMinRemainingCny,
    };
  }

  return {
    unlimited: true,
    effectiveRemainingCny: null,
    usedCny,
    totalLimitCny: null,
    orgMinRemainingCny: null,
  };
}

export interface ResolveKeyScopedChannelsResult {
  isOrgKey: boolean;
  orgInspect: OrgCascadeResolveResult | null;
  orgByokStrategy: OrgByokStrategy | null;
  effectiveGroups: EffectiveGroupFilter;
  effectiveSourceTypes: EffectiveSourceTypeFilter;
  eligibleEntries: ResolvedChannelEntry[];
  exposedModels: string[];
  modelAccessMap?: Record<string, ChannelModelAccessDecision>;
  requiresPaidAuthModels?: string[];
  visibilityOrCascadeFilteredAll: boolean;
  groupFilteredAll: boolean;
  sourceFilteredAll: boolean;
}

/**
 * Unified model-catalog & channel resolution shared across `/v1/models`,
 * `/v1beta/models`, `/api/models/public`, `/v1/quota`, and `key-test`.
 * When `apiKey.orgId` is non-empty, enforces `inspectOrgCascadeSnapshot` and
 * composes entries strictly through `resolveOrgScopedEligibleEntries`.
 */
export function resolveKeyScopedChannelEntries(opts: {
  db: FlashDatabase;
  repo: FlashRepository;
  runtime: RuntimeState;
  apiKey: ApiKeyRecord;
  member: MemberRecord | null;
  settings: SystemSettings;
  merchantPortal?: MerchantPortalRepository;
  masterSecret?: string;
  allChannels?: ChannelRecord[];
  explicitPaidAuth?: boolean;
  now?: number;
}): ResolveKeyScopedChannelsResult {
  const { db, repo, runtime, apiKey, settings } = opts;
  const now = opts.now ?? Date.now();
  const orgId = apiKey.orgId?.trim() || '';
  const isOrgKey = orgId.length > 0;
  const effectiveMember = isOrgKey ? null : opts.member;

  const effectiveGroups = resolveEffectiveAllowedGroups(apiKey, effectiveMember);
  const ownerAllowedSourceTypes = isOrgKey
    ? []
    : repo.getUserAllowedSourceTypes(apiKey.ownerUserId);
  const effectiveSourceTypes = resolveEffectiveAllowedSourceTypes(
    apiKey,
    effectiveMember,
    ownerAllowedSourceTypes,
  );

  if (isOrgKey) {
    const orgInspect = inspectOrgCascadeSnapshot({
      db,
      runtime,
      apiKeyRecord: apiKey,
      now,
    });
    if (!orgInspect.ok) {
      return {
        isOrgKey: true,
        orgInspect,
        orgByokStrategy: null,
        effectiveGroups,
        effectiveSourceTypes,
        eligibleEntries: [],
        exposedModels: [],
        visibilityOrCascadeFilteredAll: true,
        groupFilteredAll: false,
        sourceFilteredAll: false,
      };
    }

    const byokStrategy = orgInspect.snapshot.byokStrategy;
    let platformEntries: ResolvedChannelEntry[] = [];
    let platformGroupFilteredAll = false;
    let platformSourceFilteredAll = false;
    let platformVisibilityFilteredAll = false;

    if (byokStrategy !== 'byok_only') {
      const allChannels = opts.allChannels ?? repo.listChannels();
      const portalRepo = getMerchantPortalRepository(db, opts.merchantPortal);
      const { caller, resaleResolver } = buildChannelAccessContext({
        repo,
        portalRepo,
        allChannels,
        ownerUserId: apiKey.ownerUserId,
        walletMemberId: repo.getUserWalletMemberId(apiKey.ownerUserId),
      });
      const resolvedPlatform = resolveEligibleChannelEntries({
        allChannels,
        caller,
        resaleResolver,
        groupFilter: effectiveGroups,
        sourceFilter: effectiveSourceTypes,
      });
      platformEntries = resolvedPlatform.eligibleEntries;
      platformGroupFilteredAll = resolvedPlatform.groupFilteredAll;
      platformSourceFilteredAll = resolvedPlatform.sourceFilteredAll;
      platformVisibilityFilteredAll =
        resolvedPlatform.visibilityOrCascadeFilteredAll;
    }

    const scoped = resolveOrgScopedEligibleEntries({
      db,
      masterSecret: opts.masterSecret ?? '',
      orgId: orgInspect.snapshot.orgId,
      byokStrategy,
      platformEntries,
    });
    const eligibleEntries = scoped.mergedEntries;
    const exposedModels =
      eligibleEntries.length === 0
        ? []
        : collectExposedModelsFromEntries(settings, eligibleEntries).filter(
            (id) => isKeyModelAllowed(apiKey, id),
          );

    const hasEntries = eligibleEntries.length > 0;
    return {
      isOrgKey: true,
      orgInspect,
      orgByokStrategy: scoped.strategy,
      effectiveGroups,
      effectiveSourceTypes,
      eligibleEntries,
      exposedModels,
      visibilityOrCascadeFilteredAll:
        !hasEntries && byokStrategy !== 'byok_only' && platformVisibilityFilteredAll,
      groupFilteredAll:
        !hasEntries && byokStrategy !== 'byok_only' && platformGroupFilteredAll,
      sourceFilteredAll:
        !hasEntries && byokStrategy !== 'byok_only' && platformSourceFilteredAll,
    };
  }

  const allChannels = opts.allChannels ?? repo.listChannels();
  const portalRepo = getMerchantPortalRepository(db, opts.merchantPortal);
  const { caller, resaleResolver } = buildChannelAccessContext({
    repo,
    portalRepo,
    allChannels,
    ownerUserId: apiKey.ownerUserId,
    walletMemberId:
      effectiveMember?.id ??
      apiKey.memberId ??
      repo.getUserWalletMemberId(apiKey.ownerUserId),
  });
  const resolved = resolveEligibleChannelEntries({
    allChannels,
    caller,
    resaleResolver,
    groupFilter: effectiveGroups,
    sourceFilter: effectiveSourceTypes,
  });

  // Hard plan tier & scoped promo entitlement gate (per channel AND per model):
  // prevents lower-tier subscribers or model-specific trial holders from discovering
  // unrelated models in the same high-tier group via `/v1/models` or `/v1/quota`.
  const callerWalletId =
    effectiveMember?.id ??
    apiKey.memberId ??
    repo.getUserWalletMemberId(apiKey.ownerUserId);
  const tierCtx = resolveCallerPlanTierContext({
    db,
    ownerUserId: apiKey.ownerUserId,
    walletMemberId: callerWalletId,
    walletSpendableMicro: effectiveMember
      ? getWalletSpendableMicro(effectiveMember)
      : null,
    explicitPaidAuth: opts.explicitPaidAuth,
    now,
  });
  const tierFilteredEntries = resolved.eligibleEntries.filter((entry) =>
    isChannelAllowedByPlanTier(entry.entryChannel, tierCtx),
  );

  const modelAccessMap: Record<string, ChannelModelAccessDecision> = {};
  const requiresPaidAuthModels: string[] = [];
  let exposedModels: string[] = [];

  if (
    !resolved.visibilityOrCascadeFilteredAll &&
    !resolved.groupFilteredAll &&
    !resolved.sourceFilteredAll
  ) {
    const candidateModels = collectExposedModelsFromEntries(
      settings,
      resolved.eligibleEntries,
    ).filter((id) =>
      isModelPermittedForKeyAndMember(apiKey, effectiveMember, id),
    );
    const unlockedModels: string[] = [];
    const routingGroupByLower = new Map(
      (settings.routingGroups ?? [])
        .filter((g) => g.enabled)
        .map((g) => [g.name.trim().toLowerCase(), g]),
    );
    for (const modelId of candidateModels) {
      let bestDecision: ChannelModelAccessDecision | undefined;
      const matchedGroup = routingGroupByLower.get(modelId.trim().toLowerCase());
      const modelsToCheck = matchedGroup
        ? Array.from(
            new Set([
              ...matchedGroup.models,
              ...(matchedGroup.shortModel ? [matchedGroup.shortModel] : []),
            ]),
          )
        : [modelId];
      for (const targetModel of modelsToCheck) {
        for (const entry of resolved.eligibleEntries) {
          if (
            !resolveChainModelMatch(entry.chainChannels, targetModel, settings)
              .matched
          ) {
            continue;
          }
          const decision = evaluateChannelModelAccess(
            entry.entryChannel,
            targetModel,
            tierCtx,
          );
          bestDecision = pickHigherPriorityAccessDecision(bestDecision, decision);
        }
      }
      if (bestDecision) {
        modelAccessMap[modelId] = bestDecision;
        if (bestDecision.allowed) {
          unlockedModels.push(modelId);
        } else if (bestDecision.accessMode === 'requires_paid_auth') {
          requiresPaidAuthModels.push(modelId);
        }
      }
    }
    exposedModels = unlockedModels;
  }

  return {
    isOrgKey: false,
    orgInspect: null,
    orgByokStrategy: null,
    effectiveGroups,
    effectiveSourceTypes,
    eligibleEntries: tierFilteredEntries,
    exposedModels,
    modelAccessMap,
    requiresPaidAuthModels,
    visibilityOrCascadeFilteredAll:
      resolved.visibilityOrCascadeFilteredAll ||
      (resolved.eligibleEntries.length > 0 && tierFilteredEntries.length === 0),
    groupFilteredAll: resolved.groupFilteredAll,
    sourceFilteredAll: resolved.sourceFilteredAll,
  };
}

export function aggregateUpstreamPoolQuota(opts: {
  channels: ChannelRecord[];
  runtime: RuntimeState;
  usdToCnyRate: number;
  now?: number;
  redactChannelNames?: boolean;
}): {
  summary: UpstreamPoolQuotaSummary;
  channels: DesensitizedUpstreamChannelQuota[];
} {
  const now = opts.now ?? Date.now();
  const rate =
    Number.isFinite(opts.usdToCnyRate) && opts.usdToCnyRate > 0
      ? opts.usdToCnyRate
      : 7.2;

  let rawUsedUsd = 0;
  let rawRemainingUsd = 0;
  let knownCount = 0;
  let finiteCount = 0;
  let unlimitedCount = 0;

  const desensitized: DesensitizedUpstreamChannelQuota[] = [];

  for (const ch of opts.channels) {
    if (!isChannelRoutable(ch)) continue;

    const quota = opts.runtime.getChannelQuota(ch.id);
    const inCooldown = opts.runtime.isInCooldown(ch.id, now);
    const guardEval = opts.runtime.evaluateQuotaGuard(
      ch.id,
      ch.quotaGuardPercent,
      now,
      ch.lowBalanceGuardCny,
      rate,
    );

    const status: DesensitizedUpstreamChannelQuota['status'] = inCooldown
      ? 'cooldown'
      : guardEval.guarded
        ? 'quota_guarded'
        : 'healthy';

    const balance: BalanceMeter | null = quota?.balance
      ? {
          currency: quota.balance.currency,
          total: quota.balance.total,
          used: quota.balance.used,
          remaining: quota.balance.remaining,
          unlimited: quota.balance.unlimited,
        }
      : null;

    if (balance) {
      if (balance.unlimited) {
        unlimitedCount += 1;
        knownCount += 1;
      } else if (
        balance.remaining !== null &&
        Number.isFinite(balance.remaining)
      ) {
        const chRemainingUsd = Math.max(
          0,
          balance.currency === 'USD'
            ? balance.remaining
            : balance.remaining / rate,
        );
        const chUsedUsd =
          balance.used !== null && Number.isFinite(balance.used)
            ? Math.max(
                0,
                balance.currency === 'USD'
                  ? balance.used
                  : balance.used / rate,
              )
            : 0;
        rawUsedUsd += chUsedUsd;
        rawRemainingUsd += chRemainingUsd;
        finiteCount += 1;
        knownCount += 1;
      }
    }

    const providerLabel =
      ch.providerLabel.trim() ||
      getPresetById(ch.providerPreset)?.providerLabel ||
      ch.providerPreset;

    // Strictly desensitized projection: never expose apiKey, apiKeyMasked, baseUrl, extraHeaders, or raw error
    desensitized.push({
      id: ch.id,
      name: opts.redactChannelNames
        ? `节点 #${desensitized.length + 1}`
        : ch.name,
      providerLabel,
      channelGroup: ch.channelGroup || 'default',
      tier: ch.tier,
      status,
      balance,
      rollingPercent: quota?.rolling ? quota.rolling.percent : null,
      weeklyPercent: quota?.weekly ? quota.weekly.percent : null,
      monthlyPercent: quota?.monthly ? quota.monthly.percent : null,
      fetchedAt: quota?.fetchedAt ?? null,
    });
  }

  const usedUsd = round4(rawUsedUsd);
  const remainingUsd = round4(rawRemainingUsd);
  // Compute totalUsd = usedUsd + remainingUsd to strictly guarantee hard_limit_usd - used_usd === remainingUsd
  const totalUsd = round4(usedUsd + remainingUsd);
  const remainingCny = round4(remainingUsd * rate);

  return {
    summary: {
      totalUsd,
      usedUsd,
      remainingUsd,
      remainingCny,
      knownCount,
      finiteCount,
      unlimitedCount,
      totalChannels: desensitized.length,
    },
    channels: desensitized,
  };
}

export function buildKeyQuotaReport(opts: {
  apiKey: ApiKeyRecord;
  member: MemberRecord | null;
  repo: FlashRepository;
  runtime: RuntimeState;
  settings: SystemSettings;
  merchantPortal?: MerchantPortalRepository;
  masterSecret?: string;
  now?: number;
}): KeyQuotaReport {
  const now = opts.now ?? Date.now();
  const rate = resolveUsdToCnyRate(opts.settings);
  const { apiKey } = opts;
  const db = opts.repo.getDatabase();
  const orgId = apiKey.orgId?.trim() || '';
  const isOrgKey = orgId.length > 0;
  // Strictly isolate Org-scoped keys from personal wallets
  const member = isOrgKey ? null : opts.member;

  const keyWithUsage = opts.repo.getApiKeyWithUsageById(apiKey.id, now);
  const keyTodayTokens = keyWithUsage?.todayTokens ?? 0;
  const keyTodayRequests = keyWithUsage?.todayRequests ?? 0;
  const keyTodayCostCny = keyWithUsage?.todayEstimatedCostCny ?? 0;
  const keyTotalTokens = keyWithUsage?.totalTokens ?? apiKey.usedTokens;
  const keyTotalRequests = keyWithUsage?.totalRequests ?? apiKey.usedRequests;
  const keyTotalCostCnyRaw = apiKey.usedCostCny;
  const keyTotalCostCny = round4(keyTotalCostCnyRaw);

  const memberToday = member
    ? opts.repo.getMemberTodayEstimatedCost(member.id, now)
    : null;
  const memberTodayCostCny = memberToday?.estimatedCostCny ?? 0;
  const memberTotalCostCnyRaw = member ? member.usedCostCny : 0;
  const memberTotalCostCny = round4(memberTotalCostCnyRaw);

  const allChannels = opts.repo.listChannels();
  const scopedChannels = resolveKeyScopedChannelEntries({
    db,
    repo: opts.repo,
    runtime: opts.runtime,
    apiKey,
    member,
    settings: opts.settings,
    merchantPortal: opts.merchantPortal,
    masterSecret: opts.masterSecret,
    allChannels,
    now,
  });

  const activeWalletHoldMicro = member
    ? getActiveWalletMediaHoldMicroCny(db, member.id)
    : 0;
  const activeKeyHoldMicro = getActiveKeyMediaHoldMicroCny(db, apiKey.id);
  const memberSpendableCny = member
    ? getWalletSpendable(member, activeWalletHoldMicro / 1_000_000)
    : null;

  const isOperatorKey = opts.repo.isUserOperator(apiKey.ownerUserId);
  // Defense-in-depth: Org-scoped keys NEVER expose internal platform upstream pools
  const canExposeUpstreamPool =
    !isOrgKey && apiKey.exposeUpstreamQuota && isOperatorKey;
  let upstreamPool: KeyQuotaReport['upstreamPool'];
  if (canExposeUpstreamPool) {
    const seenPhysical = new Set<string>();
    const eligiblePhysicalChannels: ChannelRecord[] = [];
    for (const entry of scopedChannels.eligibleEntries) {
      if (
        !doesEntryMatchAllowedModels(
          entry,
          apiKey,
          member,
          opts.settings,
          scopedChannels.exposedModels,
        )
      ) {
        continue;
      }
      if (seenPhysical.has(entry.physicalChannel.id)) continue;
      seenPhysical.add(entry.physicalChannel.id);
      eligiblePhysicalChannels.push(entry.physicalChannel);
    }
    const agg = aggregateUpstreamPoolQuota({
      channels: eligiblePhysicalChannels,
      runtime: opts.runtime,
      usdToCnyRate: rate,
      now,
      redactChannelNames: !isOperatorKey,
    });
    upstreamPool = {
      exposed: true,
      summary: agg.summary,
      channels: agg.channels,
    };
  } else {
    upstreamPool = {
      exposed: false,
      summary: null,
      channels: [],
    };
  }

  let billingMode: BillingMode;
  let effectiveUsd: EffectiveUsdSummary;
  let orgSummary: KeyQuotaOrgSummary | null = null;

  if (isOrgKey) {
    const orgInspect = scopedChannels.orgInspect;
    const usedUsd = round4(Math.max(0, keyTotalCostCnyRaw) / rate);
    if (!orgInspect || !orgInspect.ok) {
      billingMode = 'org_budget';
      effectiveUsd = {
        hardLimitUsd: usedUsd,
        usedUsd,
        remainingUsd: 0,
        unlimited: false,
        usdToCnyRate: rate,
      };
      orgSummary = {
        orgId,
        orgName: null,
        active: false,
        inactiveCode: orgInspect?.errorCode ?? 'org_suspended',
        inactiveMessage: orgInspect?.message ?? '所属团队空间不可用',
        byokStrategy: null,
        walletBalanceCny: null,
        minRemainingCny: 0,
        effectiveRemainingCny: 0,
        enforceWalletBalance: true,
      };
    } else {
      const snap = orgInspect.snapshot;
      const orgQuota = computeOrgKeyEffectiveQuota({
        apiKey,
        snapshot: snap,
        db,
        keyTodayCostCny,
        now,
      });
      if (orgQuota.unlimited || orgQuota.effectiveRemainingCny === null) {
        billingMode = 'unlimited';
        effectiveUsd = {
          hardLimitUsd: UNLIMITED_HARD_LIMIT_USD,
          usedUsd,
          remainingUsd: null,
          unlimited: true,
          usdToCnyRate: rate,
        };
      } else {
        billingMode = 'org_budget';
        const remainingUsd = round4(
          Math.max(0, orgQuota.effectiveRemainingCny) / rate,
        );
        effectiveUsd = {
          hardLimitUsd: round4(usedUsd + remainingUsd),
          usedUsd,
          remainingUsd,
          unlimited: false,
          usdToCnyRate: rate,
        };
      }
      orgSummary = {
        orgId: snap.orgId,
        orgName: snap.orgName,
        active: true,
        inactiveCode: null,
        inactiveMessage: null,
        byokStrategy: snap.byokStrategy,
        walletBalanceCny: roundMicroCny(snap.orgWalletBalanceMicroCny / 1_000_000),
        minRemainingCny: orgQuota.orgMinRemainingCny,
        effectiveRemainingCny: orgQuota.effectiveRemainingCny,
        enforceWalletBalance: snap.enforceWalletBalance,
      };
    }
  } else if (apiKey.totalCostLimitCny !== null && apiKey.totalCostLimitCny >= 0) {
    billingMode = 'key_total';
    const hardLimitUsd = round4(apiKey.totalCostLimitCny / rate);
    const usedUsd = round4(Math.max(0, keyTotalCostCnyRaw) / rate);
    const remainingUsd = round4(
      Math.max(0, (apiKey.totalCostLimitCny - keyTotalCostCnyRaw - activeKeyHoldMicro / 1_000_000) / rate),
    );
    effectiveUsd = {
      hardLimitUsd,
      usedUsd,
      remainingUsd,
      unlimited: false,
      usdToCnyRate: rate,
    };
  } else if (
    member !== null &&
    memberSpendableCny !== null &&
    member.totalCostLimitCny !== null
  ) {
    billingMode = 'member_total';
    const effectiveBudgetCny = Math.max(
      0,
      member.totalCostLimitCny + member.earnedCny - member.lockedCny,
    );
    const hardLimitUsd = round4(effectiveBudgetCny / rate);
    const usedUsd = round4(Math.max(0, memberTotalCostCnyRaw) / rate);
    const remainingUsd = round4(Math.max(0, memberSpendableCny) / rate);
    effectiveUsd = {
      hardLimitUsd,
      usedUsd,
      remainingUsd,
      unlimited: false,
      usdToCnyRate: rate,
    };
  } else if (
    apiKey.dailyCostSoftLimitCny !== null &&
    apiKey.dailyCostSoftLimitCny > 0
  ) {
    billingMode = 'key_daily';
    const hardLimitUsd = round4(apiKey.dailyCostSoftLimitCny / rate);
    const usedUsd = round4(Math.max(0, keyTodayCostCny) / rate);
    const remainingUsd = round4(Math.max(0, hardLimitUsd - usedUsd));
    effectiveUsd = {
      hardLimitUsd,
      usedUsd,
      remainingUsd,
      unlimited: false,
      usdToCnyRate: rate,
    };
  } else if (
    member !== null &&
    member.dailyCostLimitCny !== null &&
    member.dailyCostLimitCny > 0
  ) {
    billingMode = 'member_daily';
    const hardLimitUsd = round4(member.dailyCostLimitCny / rate);
    const usedUsd = round4(Math.max(0, memberTodayCostCny) / rate);
    const remainingUsd = round4(Math.max(0, hardLimitUsd - usedUsd));
    effectiveUsd = {
      hardLimitUsd,
      usedUsd,
      remainingUsd,
      unlimited: false,
      usdToCnyRate: rate,
    };
  } else if (
    canExposeUpstreamPool &&
    upstreamPool.summary !== null &&
    upstreamPool.summary.knownCount > 0
  ) {
    billingMode = 'upstream_pool';
    if (upstreamPool.summary.finiteCount > 0) {
      effectiveUsd = {
        hardLimitUsd: upstreamPool.summary.totalUsd,
        usedUsd: upstreamPool.summary.usedUsd,
        remainingUsd: upstreamPool.summary.remainingUsd,
        unlimited: false,
        usdToCnyRate: rate,
      };
    } else {
      effectiveUsd = {
        hardLimitUsd: UNLIMITED_HARD_LIMIT_USD,
        usedUsd: round4(Math.max(0, keyTotalCostCnyRaw) / rate),
        remainingUsd: null,
        unlimited: true,
        usdToCnyRate: rate,
      };
    }
  } else {
    billingMode = 'unlimited';
    effectiveUsd = {
      hardLimitUsd: UNLIMITED_HARD_LIMIT_USD,
      usedUsd: round4(Math.max(0, keyTotalCostCnyRaw) / rate),
      remainingUsd: null,
      unlimited: true,
      usdToCnyRate: rate,
    };
  }

  const remainingDailyCostCny =
    apiKey.dailyCostSoftLimitCny !== null && apiKey.dailyCostSoftLimitCny > 0
      ? round4(Math.max(0, apiKey.dailyCostSoftLimitCny - keyTodayCostCny))
      : null;
  const remainingTotalCostCny =
    apiKey.totalCostLimitCny !== null && apiKey.totalCostLimitCny >= 0
      ? round4(Math.max(0, apiKey.totalCostLimitCny - keyTotalCostCnyRaw))
      : null;
  const memberRemainingDailyCostCny =
    member !== null &&
    member.dailyCostLimitCny !== null &&
    member.dailyCostLimitCny > 0
      ? round4(Math.max(0, member.dailyCostLimitCny - memberTodayCostCny))
      : null;
  const memberRemainingTotalCostCny =
    memberSpendableCny !== null ? round4(Math.max(0, memberSpendableCny)) : null;

  return {
    key: {
      id: apiKey.id,
      name: apiKey.name,
      keyPrefix: apiKey.keyPrefix,
      enabled: apiKey.enabled,
      memberId: isOrgKey ? null : apiKey.memberId,
      orgId: apiKey.orgId ?? null,
      orgProjectId: apiKey.orgProjectId ?? null,
      priceMultiplier: apiKey.priceMultiplier,
      expiresAt: apiKey.expiresAt,
      exposeUpstreamQuota: isOrgKey ? false : apiKey.exposeUpstreamQuota,
      createdAt: apiKey.createdAt,
      lastUsedAt: apiKey.lastUsedAt,
    },
    member: member
      ? (() => {
          const boundRow = db.raw
            .prepare(
              'SELECT COUNT(*) AS cnt FROM users WHERE wallet_member_id = ?',
            )
            .get(member.id) as { cnt?: number } | undefined;
          const boundUserCount = Number(boundRow?.cnt ?? 0);
          return {
            id: member.id,
            name: member.name,
            enabled: member.enabled,
            dailyCostLimitCny: member.dailyCostLimitCny,
            totalCostLimitCny: member.totalCostLimitCny,
            enforceDailyCostLimit: member.enforceDailyCostLimit,
            enforceTotalCostLimit: member.enforceTotalCostLimit,
            usedCostCny: memberTotalCostCny,
            earnedCny: roundMicroCny(member.earnedCny),
            spendableCny: memberSpendableCny,
            usedTokens: member.usedTokens,
            usedRequests: member.usedRequests,
            todayTokens: memberToday?.tokens ?? 0,
            todayRequests: memberToday?.requests ?? 0,
            todayCostCny: memberTodayCostCny,
            boundUserCount,
            isSharedWallet: boundUserCount > 1,
            allowedGroups: [...member.allowedGroups],
            allowedModels: [...member.allowedModels],
          };
        })()
      : null,
    org: orgSummary,
    usage: {
      todayTokens: keyTodayTokens,
      todayRequests: keyTodayRequests,
      todayCostCny: keyTodayCostCny,
      totalTokens: keyTotalTokens,
      totalRequests: keyTotalRequests,
      totalCostCny: keyTotalCostCny,
    },
    limits: {
      dailyTokenLimit: apiKey.dailyTokenSoftLimit,
      enforceDailyTokenLimit: apiKey.enforceDailyTokenLimit,
      dailyCostLimitCny: apiKey.dailyCostSoftLimitCny,
      enforceDailyCostLimit: apiKey.enforceDailyCostLimit,
      totalCostLimitCny: apiKey.totalCostLimitCny,
      enforceTotalCostLimit: apiKey.enforceTotalCostLimit,
      remainingDailyCostCny,
      remainingTotalCostCny,
      memberDailyCostLimitCny: member?.dailyCostLimitCny ?? null,
      memberTotalCostLimitCny: member?.totalCostLimitCny ?? null,
      memberRemainingDailyCostCny,
      memberRemainingTotalCostCny,
      expiresAt: apiKey.expiresAt,
      allowedGroups: [...apiKey.allowedGroups],
      effectiveGroups: [...scopedChannels.effectiveGroups.groups],
      allowedSourceTypes: [...apiKey.allowedSourceTypes],
      effectiveSourceTypes: [...scopedChannels.effectiveSourceTypes.sourceTypes],
      exposedModels: scopedChannels.exposedModels,
    },
    billingMode,
    effectiveUsd,
    upstreamPool,
    generatedAt: now,
  };
}

export function buildOpenAiSubscriptionResponse(
  report: KeyQuotaReport,
): OpenAiBillingSubscriptionResponse {
  const hardLimitUsd = report.effectiveUsd.hardLimitUsd;
  const accessUntil =
    report.limits.expiresAt !== null
      ? Math.max(0, Math.floor(report.limits.expiresAt / 1000))
      : 0;

  return {
    object: 'billing_subscription',
    has_payment_method: true,
    canceled: false,
    canceled_at: null,
    delinquent: null,
    access_until: accessUntil,
    soft_limit: hardLimitUsd,
    hard_limit: hardLimitUsd,
    system_hard_limit: hardLimitUsd,
    soft_limit_usd: hardLimitUsd,
    hard_limit_usd: hardLimitUsd,
    system_hard_limit_usd: hardLimitUsd,
    unlimited_quota: report.effectiveUsd.unlimited,
    flash_studio: {
      mode: report.billingMode,
      currency: 'USD',
      usd_to_cny_rate: report.effectiveUsd.usdToCnyRate,
    },
  };
}

export function buildOpenAiUsageResponse(
  report: KeyQuotaReport,
): OpenAiBillingUsageResponse {
  const usedUsd = report.effectiveUsd.usedUsd;
  return {
    object: 'list',
    total_usage: Math.round(usedUsd * 10_000) / 100,
    daily_costs: [],
    flash_studio: {
      mode: report.billingMode,
      used_usd: usedUsd,
      used_cny: round4(usedUsd * report.effectiveUsd.usdToCnyRate),
    },
  };
}
