import type { MerchantPortalRepository } from '../../db/merchant-portal-repo.js';
import type {
  ApiKeyRecord,
  ChannelRecord,
  ChannelSourceType,
  FlashRepository,
  MemberRecord,
} from '../../db/repositories.js';
import {
  resolveResaleChain,
  type ResaleChainAccessChecker,
  type ResaleChainMerchantInfo,
} from '../resale-chain.js';

const PLATFORM_MERCHANT_ID = 'mch_platform';

const VALID_CHANNEL_SOURCE_TYPES = new Set<ChannelSourceType>([
  'official_payg',
  'self_hosted',
  'subscription_relay',
]);

export function isChannelRoutable(
  channel: Pick<ChannelRecord, 'enabled' | 'healthStatus'>,
): boolean {
  return channel.enabled && channel.healthStatus !== 'quarantined';
}

export interface EffectiveGroupFilter {
  restricted: boolean;
  groups: string[];
}

export interface EffectiveSourceTypeFilter {
  restricted: boolean;
  sourceTypes: ChannelSourceType[];
}

export interface VisibilityCaller {
  ownerUserId: string | null | undefined;
  walletMemberId?: string | null | undefined;
  isPublicMarketEnabled?: boolean;
  getMerchantOwnerUserId:
    | ((merchantId: string) => string | null | undefined)
    | ReadonlyMap<string, string>;
  isMerchantActive?:
    | ((merchantId: string) => boolean)
    | ReadonlyMap<string, boolean>;
  isMerchantPublicDepositEligible?:
    | ((merchantId: string) => boolean)
    | ReadonlyMap<string, boolean>;
  hasTeamGrant?: (
    channelId: string,
    userId: string | null | undefined,
    walletMemberId: string | null | undefined,
  ) => boolean;
  hasInviteGrant?: (
    channelId: string,
    userId: string | null | undefined,
    walletMemberId: string | null | undefined,
  ) => boolean;
}

export interface ResaleResolverContext {
  enabled?: boolean;
  allChannelsById: ReadonlyMap<string, ChannelRecord>;
  accessChecker: ResaleChainAccessChecker;
  merchantLookup: (merchantId: string) => ResaleChainMerchantInfo | undefined;
}

export interface ResolvedChannelEntry {
  entryChannel: ChannelRecord;
  physicalChannel: ChannelRecord;
  chainChannels: ChannelRecord[];
  compoundMultiplier: number;
  isResale: boolean;
}

export interface MatchedResolvedChannelEntry extends ResolvedChannelEntry {
  resolvedUpstreamModel: string;
  explicitModelMatch: boolean;
}

function normalizeGroupList(groups?: string[] | null): string[] {
  if (!Array.isArray(groups) || groups.length === 0) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of groups) {
    const clean = typeof raw === 'string' ? raw.trim() : '';
    if (!clean) continue;
    const lower = clean.toLowerCase();
    if (seen.has(lower)) continue;
    seen.add(lower);
    out.push(clean);
  }
  return out;
}

export function resolveEffectiveAllowedGroups(
  apiKey?: Pick<ApiKeyRecord, 'allowedGroups'> | null,
  member?: Pick<MemberRecord, 'allowedGroups'> | null,
): EffectiveGroupFilter {
  const keyGroups = normalizeGroupList(apiKey?.allowedGroups);
  const memberGroups = normalizeGroupList(member?.allowedGroups);

  if (keyGroups.length === 0 && memberGroups.length === 0) {
    return { restricted: false, groups: [] };
  }
  if (keyGroups.length > 0 && memberGroups.length === 0) {
    return { restricted: true, groups: keyGroups };
  }
  if (keyGroups.length === 0 && memberGroups.length > 0) {
    return { restricted: true, groups: memberGroups };
  }

  const memberLower = new Set(memberGroups.map((g) => g.toLowerCase()));
  const intersection = keyGroups.filter((g) => memberLower.has(g.toLowerCase()));
  return { restricted: true, groups: intersection };
}

function normalizeSourceTypes(
  types?: readonly ChannelSourceType[] | readonly string[] | null,
): ChannelSourceType[] {
  if (!Array.isArray(types) || types.length === 0) return [];
  const seen = new Set<ChannelSourceType>();
  const out: ChannelSourceType[] = [];
  for (const raw of types) {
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

export function resolveEffectiveAllowedSourceTypes(
  apiKey?: Partial<Pick<ApiKeyRecord, 'allowedSourceTypes'>> | null,
  member?: Partial<Pick<MemberRecord, 'allowedSourceTypes'>> | null,
  ownerAllowedSourceTypes?: readonly ChannelSourceType[] | null,
): EffectiveSourceTypeFilter {
  const layers = [
    normalizeSourceTypes(apiKey?.allowedSourceTypes),
    normalizeSourceTypes(member?.allowedSourceTypes),
    normalizeSourceTypes(ownerAllowedSourceTypes),
  ].filter((layer) => layer.length > 0);

  if (layers.length === 0) {
    return { restricted: false, sourceTypes: [] };
  }

  let intersection = layers[0]!;
  for (let i = 1; i < layers.length; i += 1) {
    const allowedSet = new Set(layers[i]);
    intersection = intersection.filter((st) => allowedSet.has(st));
  }
  return { restricted: true, sourceTypes: intersection };
}

export function filterChannelsBySourceTypes(
  channels: ChannelRecord[],
  sourceFilter: EffectiveSourceTypeFilter,
): ChannelRecord[] {
  if (!sourceFilter.restricted) {
    return channels;
  }
  if (sourceFilter.sourceTypes.length === 0) {
    return [];
  }
  const allowed = new Set(sourceFilter.sourceTypes);
  return channels.filter((ch) => allowed.has(ch.sourceType));
}

export function filterChannelsByVisibility(
  channels: ChannelRecord[],
  caller: VisibilityCaller,
): ChannelRecord[] {
  const callerOwnerId = caller.ownerUserId?.trim() || null;
  const callerWalletId = caller.walletMemberId?.trim() || null;
  const source = caller.getMerchantOwnerUserId;
  const lookup =
    typeof source === 'function'
      ? source
      : (merchantId: string) => source.get(merchantId) ?? null;
  const activeSource = caller.isMerchantActive;
  const checkActive = !activeSource
    ? null
    : typeof activeSource === 'function'
      ? activeSource
      : (merchantId: string) => activeSource.get(merchantId) !== false;
  const depositSource = caller.isMerchantPublicDepositEligible;
  const checkDeposit = !depositSource
    ? null
    : typeof depositSource === 'function'
      ? depositSource
      : (merchantId: string) => depositSource.get(merchantId) !== false;

  return channels.filter((ch) => {
    if (checkActive && !checkActive(ch.ownerMerchantId)) {
      return false;
    }
    if (ch.visibility === 'public') {
      if (
        caller.isPublicMarketEnabled === false &&
        ch.ownerMerchantId !== PLATFORM_MERCHANT_ID
      ) {
        if (callerOwnerId) {
          const merchantOwnerId = lookup(ch.ownerMerchantId)?.trim() || null;
          if (merchantOwnerId !== null && merchantOwnerId === callerOwnerId) {
            return true;
          }
        }
        return false;
      }
      if (checkDeposit && !checkDeposit(ch.ownerMerchantId)) {
        return false;
      }
      return true;
    }

    if (callerOwnerId) {
      const merchantOwnerId = lookup(ch.ownerMerchantId)?.trim() || null;
      if (merchantOwnerId !== null && merchantOwnerId === callerOwnerId) {
        return true;
      }
    }

    if (ch.visibility === 'private') {
      return false;
    }

    if (!callerOwnerId && !callerWalletId) {
      return false;
    }

    if (ch.visibility === 'team') {
      return Boolean(
        caller.hasTeamGrant?.(ch.id, callerOwnerId, callerWalletId) ||
          caller.hasInviteGrant?.(ch.id, callerOwnerId, callerWalletId),
      );
    }

    if (ch.visibility === 'invite') {
      return Boolean(
        caller.hasInviteGrant?.(ch.id, callerOwnerId, callerWalletId),
      );
    }

    return false;
  });
}

export function buildChannelAccessContext(opts: {
  repo: FlashRepository;
  portalRepo: MerchantPortalRepository;
  allChannels: readonly ChannelRecord[];
  ownerUserId: string | null | undefined;
  walletMemberId?: string | null | undefined;
}): {
  caller: VisibilityCaller;
  resaleResolver: ResaleResolverContext;
} {
  const { repo, portalRepo, allChannels, ownerUserId } = opts;
  const resolvedWalletId =
    opts.walletMemberId !== undefined && opts.walletMemberId !== null
      ? opts.walletMemberId
      : repo.getUserWalletMemberId(ownerUserId);

  const allChannelsById = new Map<string, ChannelRecord>(
    allChannels.map((ch) => [ch.id, ch]),
  );

  const flags = portalRepo.getFeatureFlags();

  const caller: VisibilityCaller = {
    ownerUserId,
    walletMemberId: resolvedWalletId,
    isPublicMarketEnabled: flags.publicMarket,
    getMerchantOwnerUserId: (merchantId) =>
      repo.getMerchantOwnerUserId(merchantId),
    isMerchantActive: (merchantId) => repo.isMerchantActive(merchantId),
    isMerchantPublicDepositEligible: (merchantId) =>
      repo.isMerchantPublicDepositEligible(merchantId),
    hasTeamGrant: (channelId, userId, walletId) =>
      portalRepo.hasChannelTeamAccess(channelId, userId, walletId),
    hasInviteGrant: (channelId, userId, walletId) =>
      portalRepo.hasChannelInviteAccess(channelId, userId, walletId),
  };

  const resaleResolver: ResaleResolverContext = {
    enabled: flags.multiHopResale,
    allChannelsById,
    accessChecker: (parent, userId, walletId) =>
      portalRepo.hasChannelVisibilityAccessForResale(parent, userId, walletId),
    merchantLookup: portalRepo.buildMerchantLookupFn(repo),
  };

  return { caller, resaleResolver };
}

type ResolvedEligibleEntriesResult = ReturnType<
  typeof resolveEligibleChannelEntries
>;

const eligibleEntriesCacheByChannels = new WeakMap<
  readonly ChannelRecord[],
  Map<string, ResolvedEligibleEntriesResult>
>();
const MAX_ELIGIBLE_CACHE_KEYS_PER_SNAPSHOT = 256;

export function resolveEligibleChannelEntriesForCallerCached(opts: {
  repo: FlashRepository;
  portalRepo: MerchantPortalRepository;
  allChannels: ChannelRecord[];
  ownerUserId: string | null | undefined;
  walletMemberId?: string | null | undefined;
  groupFilter?: EffectiveGroupFilter;
  sourceFilter?: EffectiveSourceTypeFilter;
}): ResolvedEligibleEntriesResult {
  const db = opts.repo.getDatabase();
  const resolvedWalletId =
    opts.walletMemberId !== undefined && opts.walletMemberId !== null
      ? opts.walletMemberId
      : opts.repo.getUserWalletMemberId(opts.ownerUserId);
  const g = opts.groupFilter;
  const s = opts.sourceFilter;
  const gKey = g?.restricted ? `R:${[...g.groups].sort().join(',')}` : '*';
  const sKey = s?.restricted ? `R:${[...s.sourceTypes].sort().join(',')}` : '*';
  const cacheKey = `${db.getSettingsVersion()}:${db.getMerchantCacheVersion()}:${db.getChannelAccessCacheVersion()}:${opts.ownerUserId ?? ''}:${resolvedWalletId ?? ''}:${gKey}:${sKey}`;

  let byKey = eligibleEntriesCacheByChannels.get(opts.allChannels);
  if (byKey) {
    const hit = byKey.get(cacheKey);
    if (hit) return hit;
  } else {
    byKey = new Map();
    eligibleEntriesCacheByChannels.set(opts.allChannels, byKey);
  }

  const { caller, resaleResolver } = buildChannelAccessContext({
    repo: opts.repo,
    portalRepo: opts.portalRepo,
    allChannels: opts.allChannels,
    ownerUserId: opts.ownerUserId,
    walletMemberId: resolvedWalletId,
  });
  const computed = resolveEligibleChannelEntries({
    allChannels: opts.allChannels,
    caller,
    resaleResolver,
    groupFilter: opts.groupFilter,
    sourceFilter: opts.sourceFilter,
  });

  if (byKey.size >= MAX_ELIGIBLE_CACHE_KEYS_PER_SNAPSHOT) {
    const oldest = byKey.keys().next().value;
    if (oldest !== undefined) byKey.delete(oldest);
  }
  byKey.set(cacheKey, computed);
  return computed;
}

export function resolveEligibleChannelEntries(opts: {
  allChannels: ChannelRecord[];
  caller: VisibilityCaller;
  resaleResolver?: ResaleResolverContext;
  groupFilter?: EffectiveGroupFilter;
  sourceFilter?: EffectiveSourceTypeFilter;
}): {
  visibleChannels: ChannelRecord[];
  visibleEntries: ResolvedChannelEntry[];
  groupEntries: ResolvedChannelEntry[];
  eligibleEntries: ResolvedChannelEntry[];
  hasAnyRoutableChannel: boolean;
  visibilityOrCascadeFilteredAll: boolean;
  groupFilteredAll: boolean;
  sourceFilteredAll: boolean;
} {
  const hasAnyRoutableChannel = opts.allChannels.some(isChannelRoutable);
  const visibleChannels = filterChannelsByVisibility(
    opts.allChannels,
    opts.caller,
  );
  const allChannelsById =
    opts.resaleResolver?.allChannelsById ??
    new Map<string, ChannelRecord>(opts.allChannels.map((c) => [c.id, c]));

  const visibleEntries: ResolvedChannelEntry[] = [];
  for (const ch of visibleChannels) {
    if (!isChannelRoutable(ch)) continue;
    if (!ch.upstreamChannelId) {
      visibleEntries.push({
        entryChannel: ch,
        physicalChannel: ch,
        chainChannels: [ch],
        compoundMultiplier: ch.merchantMultiplier,
        isResale: false,
      });
      continue;
    }

    if (!opts.resaleResolver || opts.resaleResolver.enabled === false) {
      continue;
    }

    const chainRes = resolveResaleChain(
      ch,
      allChannelsById,
      opts.resaleResolver.accessChecker,
      opts.resaleResolver.merchantLookup,
      {
        skipEntryActiveCheck: true,
        skipEntryEnabledCheck: true,
      },
    );
    if (!chainRes.ok) {
      continue;
    }

    visibleEntries.push({
      entryChannel: ch,
      physicalChannel: chainRes.root,
      chainChannels: chainRes.chain,
      compoundMultiplier: chainRes.compoundMultiplier,
      isResale: chainRes.chain.length > 1,
    });
  }

  const groupFilter = opts.groupFilter ?? { restricted: false, groups: [] };
  const groupEntries = !groupFilter.restricted
    ? visibleEntries
    : groupFilter.groups.length === 0
      ? []
      : (() => {
          const allowedLower = new Set(
            groupFilter.groups.map((g) => g.trim().toLowerCase()),
          );
          return visibleEntries.filter((e) =>
            allowedLower.has(
              (e.entryChannel.channelGroup || 'default').trim().toLowerCase(),
            ),
          );
        })();

  const sourceFilter = opts.sourceFilter ?? {
    restricted: false,
    sourceTypes: [],
  };
  const eligibleEntries = !sourceFilter.restricted
    ? groupEntries
    : sourceFilter.sourceTypes.length === 0
      ? []
      : (() => {
          const allowed = new Set(sourceFilter.sourceTypes);
          return groupEntries.filter((e) =>
            allowed.has(e.physicalChannel.sourceType),
          );
        })();

  return {
    visibleChannels,
    visibleEntries,
    groupEntries,
    eligibleEntries,
    hasAnyRoutableChannel,
    visibilityOrCascadeFilteredAll:
      hasAnyRoutableChannel && visibleEntries.length === 0,
    groupFilteredAll:
      groupFilter.restricted &&
      visibleEntries.length > 0 &&
      groupEntries.length === 0,
    sourceFilteredAll:
      sourceFilter.restricted &&
      groupEntries.length > 0 &&
      eligibleEntries.length === 0,
  };
}

export function filterChannelsByGroups(
  channels: ChannelRecord[],
  groupFilter: EffectiveGroupFilter,
): ChannelRecord[] {
  if (!groupFilter.restricted) {
    return channels;
  }
  if (groupFilter.groups.length === 0) {
    return [];
  }
  const allowedLower = new Set(
    groupFilter.groups.map((g) => g.trim().toLowerCase()),
  );
  return channels.filter((ch) =>
    allowedLower.has((ch.channelGroup || 'default').trim().toLowerCase()),
  );
}
