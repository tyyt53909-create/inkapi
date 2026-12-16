import { getOrgByokRepository } from '../../db/org-byok-repo.js';
import { getOrgRepository } from '../../db/org-repo.js';
import type { ChannelRecord } from '../../db/repositories/types.js';
import type { FlashDatabase } from '../../db/sqlite.js';
import { normalizeProtectionPolicy } from '../account-protector.js';
import { getPresetById } from '../presets.js';
import type { ResolvedChannelEntry, RoutePlan } from '../router.js';
import { validateUpstreamBaseUrl } from '../ssrf.js';
import {
  isOrgByokChannelId,
  type OrgByokChannelRecord,
  type OrgByokStrategy,
} from './types.js';

/**
 * Converts an Org-owned BYOK channel into a request-scoped synthetic `ChannelRecord`.
 * SECURITY INVARIANTS:
 * - `ownerMerchantId` is `'byok:<orgId>'` (never `'mch_platform'`), and `allowPrivateTarget`
 *   is hardcoded `false`, so `shouldAllowPrivateNetworkForChannel()` ALWAYS returns `false`.
 * - Never inserted into the global `channels` table or global channel cache.
 */
export function buildSyntheticByokChannel(
  byok: OrgByokChannelRecord,
): ChannelRecord {
  const preset = getPresetById(byok.providerPreset);
  const singleModel =
    byok.models.length === 1 && byok.models[0] !== '*' ? byok.models[0]! : '*';
  const defaultAuthType = preset?.defaultAuthType ?? 'bearer';

  return {
    id: byok.id,
    name: byok.name,
    providerPreset: byok.providerPreset,
    providerLabel: preset?.providerLabel || 'Org BYOK',
    baseUrl: byok.baseUrl,
    apiKey: byok.apiKey,
    apiKeys: [byok.apiKey],
    authType: defaultAuthType,
    authHeaderName: '',
    upstreamModel: singleModel,
    modelPatterns: byok.models.length > 0 ? [...byok.models] : ['*'],
    protocols: byok.protocols.length > 0 ? [...byok.protocols] : ['openai-chat'],
    endpointOverrides: preset?.defaultEndpointOverrides
      ? { ...preset.defaultEndpointOverrides }
      : {},
    extraHeaders: preset?.defaultExtraHeaders
      ? { ...preset.defaultExtraHeaders }
      : {},
    channelGroup: `org_byok:${byok.orgId}`,
    modelMap: {},
    quotaProbeType: 'none',
    lowBalanceGuardCny: null,
    tier: 1,
    weight: 100,
    maxConcurrency: 20,
    rpmLimit: null,
    quotaGuardPercent: null,
    healthProbePath: '',
    healthProbeExpectedStatus: '',
    enabled: byok.enabled,
    notes: '',
    ownerMerchantId: `byok:${byok.orgId}`,
    visibility: 'private',
    sourceType: 'official_payg',
    merchantMultiplier: 1.0,
    reputationScore: 100,
    verificationStatus: 'verified',
    lastProbedAt: null,
    engineType: 'cloud',
    maxContextTokens: null,
    concurrencyMode: 'manual',
    minConcurrency: 1,
    keepWarm: false,
    protectionPolicy: normalizeProtectionPolicy(null, 'conservative'),
    healthStatus: 'healthy',
    quarantineReason: '',
    quarantinedAt: null,
    allowResale: false,
    allowPrivateTarget: false,
    upstreamChannelId: null,
    riskAcknowledgedAt: null,
    removeParams: [],
    promptCacheInjectMode: 'off',
    createdAt: byok.createdAt,
    updatedAt: byok.updatedAt,
  };
}

export function buildOrgByokResolvedEntries(params: {
  db: FlashDatabase;
  masterSecret: string;
  orgId: string;
}): ResolvedChannelEntry[] {
  const byokRepo = getOrgByokRepository(params.db, params.masterSecret);
  const channels = byokRepo
    .listEnabledByokChannelsForRouting(params.orgId)
    .filter((byok) =>
      validateUpstreamBaseUrl(byok.baseUrl, { allowPrivateNetwork: false }).ok,
    );
  return channels.map((byok) => {
    const ch = buildSyntheticByokChannel(byok);
    return {
      entryChannel: ch,
      physicalChannel: ch,
      chainChannels: [ch],
      compoundMultiplier: 1.0,
      isResale: false,
      hopDepth: 0,
    };
  });
}

/**
 * Applies the Org's `byok_strategy` to compose eligible entries strictly scoped to `orgId`.
 * - `byok_only`: ONLY this Org's BYOK entries (never falls back to platform channels).
 * - `byok_first`: Org BYOK entries + platform entries (ordered BYOK first in routing-phase).
 * - `platform_fallback`: Platform entries + Org BYOK entries (ordered platform first, BYOK fallback).
 */
export function resolveOrgScopedEligibleEntries(params: {
  db: FlashDatabase;
  masterSecret: string;
  orgId: string;
  byokStrategy?: OrgByokStrategy;
  platformEntries: ResolvedChannelEntry[];
}): {
  strategy: OrgByokStrategy;
  byokEntries: ResolvedChannelEntry[];
  mergedEntries: ResolvedChannelEntry[];
} {
  const strategy =
    params.byokStrategy ??
    getOrgRepository(params.db).getOrgById(params.orgId)?.byokStrategy ??
    'platform_fallback';
  const byokEntries = buildOrgByokResolvedEntries({
    db: params.db,
    masterSecret: params.masterSecret,
    orgId: params.orgId,
  });

  if (strategy === 'byok_only') {
    return {
      strategy,
      byokEntries,
      mergedEntries: byokEntries,
    };
  }
  if (strategy === 'byok_first') {
    return {
      strategy,
      byokEntries,
      mergedEntries: [...byokEntries, ...params.platformEntries],
    };
  }
  return {
    strategy,
    byokEntries,
    mergedEntries: [...params.platformEntries, ...byokEntries],
  };
}

/**
 * Builds the ordered RoutePlan according to the Org's BYOK strategy:
 * - `byok_only`: only BYOK candidates (fails cleanly if none match).
 * - `byok_first`: BYOK candidates first, seamlessly failing over to platform candidates.
 * - `platform_fallback`: platform candidates first, falling back to Org BYOK if platform fails.
 */
export function buildOrgStrategyRoutePlan(params: {
  orgId: string;
  strategy: OrgByokStrategy;
  activeEntries: ResolvedChannelEntry[];
  buildPlanForEntries: (subset: ResolvedChannelEntry[]) => RoutePlan;
  mergeRoutePlans: (subPlans: RoutePlan[]) => RoutePlan;
}): RoutePlan {
  const byokEntries: ResolvedChannelEntry[] = [];
  const platformEntries: ResolvedChannelEntry[] = [];
  const expectedMerchant = `byok:${params.orgId}`;

  for (const entry of params.activeEntries) {
    if (isOrgByokChannelId(entry.entryChannel.id)) {
      // Defense-in-depth cross-tenant isolation check
      if (entry.entryChannel.ownerMerchantId === expectedMerchant) {
        byokEntries.push(entry);
      }
    } else {
      platformEntries.push(entry);
    }
  }

  if (params.strategy === 'byok_only') {
    return params.buildPlanForEntries(byokEntries);
  }

  if (params.strategy === 'byok_first') {
    const plans: RoutePlan[] = [];
    if (byokEntries.length > 0) {
      plans.push(params.buildPlanForEntries(byokEntries));
    }
    if (platformEntries.length > 0) {
      plans.push(params.buildPlanForEntries(platformEntries));
    }
    if (plans.length === 0) return params.buildPlanForEntries([]);
    return plans.length === 1 ? plans[0]! : params.mergeRoutePlans(plans);
  }

  // `platform_fallback`: platform pool first, Org BYOK as private fallback
  const plans: RoutePlan[] = [];
  if (platformEntries.length > 0) {
    plans.push(params.buildPlanForEntries(platformEntries));
  }
  if (byokEntries.length > 0) {
    plans.push(params.buildPlanForEntries(byokEntries));
  }
  if (plans.length === 0) return params.buildPlanForEntries([]);
  return plans.length === 1 ? plans[0]! : params.mergeRoutePlans(plans);
}
