import type { ApiKeyRecord, ChannelRecord } from '../db/repositories.js';
import type { SystemSettings } from '../db/sqlite.js';
import {
  isChannelRoutable,
  type MatchedResolvedChannelEntry,
  type ResolvedChannelEntry,
} from './router/visibility-resale.js';

export {
  buildChannelAccessContext,
  filterChannelsByGroups,
  filterChannelsBySourceTypes,
  filterChannelsByVisibility,
  isChannelRoutable,
  resolveEffectiveAllowedGroups,
  resolveEffectiveAllowedSourceTypes,
  resolveEligibleChannelEntries,
  resolveEligibleChannelEntriesForCallerCached,
  type EffectiveGroupFilter,
  type EffectiveSourceTypeFilter,
  type MatchedResolvedChannelEntry,
  type ResaleResolverContext,
  type ResolvedChannelEntry,
  type VisibilityCaller,
} from './router/visibility-resale.js';

export {
  buildRoutePlan,
  selectUpstreamProtocol,
  type RouteCandidate,
  type RoutePlan,
} from './router/scoring.js';

// wildcardMatch lives in pricing.ts (leaf, time-only imports) to avoid a
// settings-types → pricing → router → scoring → cost-quality import cycle;
// re-exported here so existing `from router.js` imports keep working.
import { wildcardMatch } from './pricing.js';

export { wildcardMatch };

export function isDefaultPoolModel(
  requestedModel: string,
  settings: SystemSettings,
): boolean {
  const model = requestedModel.trim();
  if (!model) return false;

  if (model.toLowerCase() === settings.publicModelId.trim().toLowerCase()) {
    return true;
  }

  for (const alias of settings.modelAliases) {
    if (wildcardMatch(alias, model)) return true;
  }

  if (settings.mapClaudeModels && model.toLowerCase().startsWith('claude-')) {
    return true;
  }

  return false;
}

export function isPassthroughChannel(
  channel: Pick<ChannelRecord, 'upstreamModel'>,
): boolean {
  const model = channel.upstreamModel.trim();
  return !model || model === '*';
}

function lookupModelMap(
  modelMap: Record<string, string> | undefined,
  requestedModel: string,
): string | null {
  if (!modelMap) return null;
  const req = requestedModel.trim();
  if (!req) return null;

  if (Object.prototype.hasOwnProperty.call(modelMap, req)) {
    const exact = modelMap[req]?.trim();
    if (exact) return exact;
  }

  const lower = req.toLowerCase();
  for (const [k, v] of Object.entries(modelMap)) {
    if (k.trim().toLowerCase() === lower) {
      const target = typeof v === 'string' ? v.trim() : '';
      if (target) return target;
    }
  }
  return null;
}

export function resolveChannelUpstreamModel(
  channel: Pick<ChannelRecord, 'upstreamModel'> &
    Partial<Pick<ChannelRecord, 'modelMap'>>,
  requestedModel: string,
): string {
  const mapped = lookupModelMap(channel.modelMap, requestedModel);
  if (mapped) {
    return mapped;
  }
  if (isPassthroughChannel(channel)) {
    return requestedModel.trim();
  }
  return channel.upstreamModel.trim();
}

export function doesChannelExplicitlyMatchModel(
  channel: Pick<ChannelRecord, 'modelPatterns'> &
    Partial<Pick<ChannelRecord, 'modelMap'>>,
  requestedModel: string,
): boolean {
  if (
    channel.modelPatterns &&
    channel.modelPatterns.length > 0 &&
    channel.modelPatterns.some((pattern) =>
      wildcardMatch(pattern, requestedModel),
    )
  ) {
    return true;
  }
  return lookupModelMap(channel.modelMap, requestedModel) !== null;
}

export function resolveModelStickyScope(
  requestedModel: string,
  settings: SystemSettings,
  channels: ChannelRecord[],
): string {
  const model = requestedModel.trim();
  if (!model) return 'default';
  const enabled = channels.filter(isChannelRoutable);
  if (enabled.some((ch) => doesChannelExplicitlyMatchModel(ch, model))) {
    return model.toLowerCase();
  }
  if (isDefaultPoolModel(model, settings)) {
    return 'default';
  }
  return model.toLowerCase();
}

export function isKeyModelAllowed(
  apiKey: Pick<ApiKeyRecord, 'allowedModels'>,
  requestedModel: string,
): boolean {
  if (!apiKey.allowedModels || apiKey.allowedModels.length === 0) {
    return true;
  }
  return apiKey.allowedModels.some((pattern) =>
    wildcardMatch(pattern, requestedModel),
  );
}

export interface ChainModelMatchResult {
  matched: boolean;
  explicit: boolean;
  upstreamModel: string;
}

export function resolveChainModelMatch(
  chain: readonly ChannelRecord[],
  requestedModel: string,
  settings?: SystemSettings,
): ChainModelMatchResult {
  const model = requestedModel.trim();
  if (!model || chain.length === 0) {
    return { matched: false, explicit: false, upstreamModel: '' };
  }

  if (chain.length === 1) {
    const ch = chain[0]!;
    if (doesChannelExplicitlyMatchModel(ch, model)) {
      return {
        matched: true,
        explicit: true,
        upstreamModel: resolveChannelUpstreamModel(ch, model),
      };
    }
    if (settings && isDefaultPoolModel(model, settings)) {
      if (!ch.modelPatterns || ch.modelPatterns.length === 0) {
        return {
          matched: true,
          explicit: false,
          upstreamModel: resolveChannelUpstreamModel(ch, model),
        };
      }
      return { matched: false, explicit: false, upstreamModel: '' };
    }
    const lower = model.toLowerCase();
    if (
      ch.upstreamModel.trim().toLowerCase() === lower ||
      (isPassthroughChannel(ch) &&
        (!ch.modelPatterns || ch.modelPatterns.length === 0))
    ) {
      return {
        matched: true,
        explicit: false,
        upstreamModel: resolveChannelUpstreamModel(ch, model),
      };
    }
    return { matched: false, explicit: false, upstreamModel: '' };
  }

  let currentModel = model;
  let anyExplicit = false;
  const lastIdx = chain.length - 1;

  for (let i = 0; i <= lastIdx; i += 1) {
    const ch = chain[i]!;
    const explicitOnHop = doesChannelExplicitlyMatchModel(ch, currentModel);
    if (explicitOnHop) {
      anyExplicit = true;
    }

    if (i < lastIdx) {
      if (ch.modelPatterns && ch.modelPatterns.length > 0 && !explicitOnHop) {
        return { matched: false, explicit: false, upstreamModel: '' };
      }
      const mapped = lookupModelMap(ch.modelMap, currentModel);
      if (mapped) {
        currentModel = mapped;
      }
      continue;
    }

    if (explicitOnHop) {
      return {
        matched: true,
        explicit: true,
        upstreamModel: resolveChannelUpstreamModel(ch, currentModel),
      };
    }

    if (settings && isDefaultPoolModel(currentModel, settings)) {
      if (!ch.modelPatterns || ch.modelPatterns.length === 0) {
        return {
          matched: true,
          explicit: anyExplicit,
          upstreamModel: resolveChannelUpstreamModel(ch, currentModel),
        };
      }
      return { matched: false, explicit: false, upstreamModel: '' };
    }

    if (ch.modelPatterns && ch.modelPatterns.length > 0) {
      if (ch.upstreamModel.trim().toLowerCase() === currentModel.toLowerCase()) {
        return {
          matched: true,
          explicit: anyExplicit,
          upstreamModel: resolveChannelUpstreamModel(ch, currentModel),
        };
      }
      return { matched: false, explicit: false, upstreamModel: '' };
    }

    if (
      ch.upstreamModel.trim().toLowerCase() === currentModel.toLowerCase() ||
      isPassthroughChannel(ch)
    ) {
      return {
        matched: true,
        explicit: anyExplicit,
        upstreamModel: resolveChannelUpstreamModel(ch, currentModel),
      };
    }

    return { matched: false, explicit: false, upstreamModel: '' };
  }

  return { matched: false, explicit: false, upstreamModel: '' };
}

export function filterResolvedEntriesForModel(
  entries: readonly ResolvedChannelEntry[],
  requestedModel: string | undefined,
  settings: SystemSettings | undefined,
): MatchedResolvedChannelEntry[] {
  const routable = entries.filter(
    (e) =>
      isChannelRoutable(e.entryChannel) && isChannelRoutable(e.physicalChannel),
  );
  const model = requestedModel?.trim();
  if (!model) {
    return routable.map((e) => ({
      ...e,
      resolvedUpstreamModel: resolveChannelUpstreamModel(e.physicalChannel, ''),
      explicitModelMatch: false,
    }));
  }

  const matchedAll: MatchedResolvedChannelEntry[] = [];
  const explicitMatches: MatchedResolvedChannelEntry[] = [];

  for (const e of routable) {
    const res = resolveChainModelMatch(e.chainChannels, model, settings);
    if (!res.matched) continue;
    const item: MatchedResolvedChannelEntry = {
      ...e,
      resolvedUpstreamModel: res.upstreamModel,
      explicitModelMatch: res.explicit,
    };
    matchedAll.push(item);
    if (res.explicit) {
      explicitMatches.push(item);
    }
  }

  if (explicitMatches.length > 0) {
    return explicitMatches;
  }
  return matchedAll;
}

export function isModelAllowedForEntries(
  requestedModel: string,
  settings: SystemSettings,
  entries: readonly ResolvedChannelEntry[],
): boolean {
  const model = requestedModel.trim();
  if (!model) return false;

  const routable = entries.filter(
    (e) =>
      isChannelRoutable(e.entryChannel) && isChannelRoutable(e.physicalChannel),
  );
  if (
    routable.some(
      (e) => resolveChainModelMatch(e.chainChannels, model, settings).matched,
    )
  ) {
    return true;
  }

  if (isDefaultPoolModel(model, settings)) {
    return true;
  }

  return false;
}

export function resolveModelStickyScopeForEntries(
  requestedModel: string,
  settings: SystemSettings,
  entries: readonly ResolvedChannelEntry[],
): string {
  const model = requestedModel.trim();
  if (!model) return 'default';
  const routable = entries.filter(
    (e) =>
      isChannelRoutable(e.entryChannel) && isChannelRoutable(e.physicalChannel),
  );
  if (
    routable.some(
      (e) => resolveChainModelMatch(e.chainChannels, model, settings).explicit,
    )
  ) {
    return model.toLowerCase();
  }
  if (isDefaultPoolModel(model, settings)) {
    return 'default';
  }
  return model.toLowerCase();
}

export function collectExposedModelsFromEntries(
  settings: SystemSettings,
  entries: readonly ResolvedChannelEntry[],
): string[] {
  const ids = new Set<string>();
  const activeEntries = entries.filter(
    (e) =>
      isChannelRoutable(e.entryChannel) && isChannelRoutable(e.physicalChannel),
  );
  const participatesInDefaultPool = (e: ResolvedChannelEntry): boolean =>
    e.chainChannels.every(
      (ch) => !ch.modelPatterns || ch.modelPatterns.length === 0,
    );

  const includeDefaultPool =
    activeEntries.length === 0 ||
    activeEntries.some(participatesInDefaultPool);

  if (includeDefaultPool) {
    const primary = settings.publicModelId.trim();
    if (primary) ids.add(primary);

    for (const alias of settings.modelAliases) {
      const clean = alias.trim();
      if (clean && !clean.includes('*')) {
        ids.add(clean);
      }
    }
  }

  for (const e of activeEntries) {
    const entry = e.entryChannel;
    const root = e.physicalChannel;
    const candidateModels = new Set<string>();

    let narrowedAtEntry = false;
    for (const hop of e.chainChannels) {
      if (hop.modelPatterns && hop.modelPatterns.length > 0) {
        if (hop === entry) narrowedAtEntry = true;
        for (const pattern of hop.modelPatterns) {
          const clean = pattern.trim();
          if (clean && !clean.includes('*')) {
            candidateModels.add(clean);
          }
        }
      }
      if (hop.modelMap) {
        for (const sourceModel of Object.keys(hop.modelMap)) {
          const clean = sourceModel.trim();
          if (clean && !clean.includes('*')) {
            candidateModels.add(clean);
          }
        }
      }
      if (narrowedAtEntry) {
        break;
      }
    }

    if (!includeDefaultPool && !isPassthroughChannel(root)) {
      const upstream = root.upstreamModel.trim();
      if (upstream && !upstream.includes('*')) {
        candidateModels.add(upstream);
      }
    }

    for (const modelName of candidateModels) {
      if (
        resolveChainModelMatch(e.chainChannels, modelName, settings).matched
      ) {
        ids.add(modelName);
      }
    }
  }

  // Expose enabled virtual routing groups when at least one fallback model is routable
  for (const group of settings.routingGroups ?? []) {
    if (!group.enabled || !group.name.trim()) continue;
    const hasRoutableModel =
      activeEntries.length === 0 ||
      group.models.some((m) =>
        activeEntries.some(
          (e) => resolveChainModelMatch(e.chainChannels, m, settings).matched,
        ),
      );
    if (hasRoutableModel) {
      ids.add(group.name.trim());
    }
  }

  return Array.from(ids);
}
