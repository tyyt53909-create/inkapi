import {
  resolvePricingRule,
  type ModelPricingRule,
} from './pricing.js';
import type { ResolvedChannelEntry } from './router/visibility-resale.js';

export type RoutingGroupStrategy =
  | 'ordered_fallback'
  | 'cost_first'
  | 'length_split';

export interface RoutingGroupRule {
  id: string;
  name: string;
  description: string;
  enabled: boolean;
  strategy: RoutingGroupStrategy;
  models: string[];
  shortPromptMaxChars: number;
  shortModel: string;
}

export const DEFAULT_ROUTING_GROUPS: RoutingGroupRule[] = [];

const VALID_STRATEGIES = new Set<RoutingGroupStrategy>([
  'ordered_fallback',
  'cost_first',
  'length_split',
]);

export function normalizeRoutingGroups(raw: unknown): RoutingGroupRule[] {
  if (!Array.isArray(raw)) return [];
  const seenNames = new Set<string>();
  const out: RoutingGroupRule[] = [];

  for (let i = 0; i < raw.length && out.length < 20; i += 1) {
    const item = raw[i];
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const name = typeof rec.name === 'string' ? rec.name.trim().slice(0, 80) : '';
    if (!name) continue;
    const lowerName = name.toLowerCase();
    if (seenNames.has(lowerName)) continue;

    const rawModels = Array.isArray(rec.models) ? rec.models : [];
    const models = Array.from(
      new Set(
        rawModels
          .map((m) => (typeof m === 'string' ? m.trim().slice(0, 120) : ''))
          .filter(Boolean),
      ),
    ).slice(0, 8);
    if (models.length === 0) continue;

    const strategy: RoutingGroupStrategy =
      typeof rec.strategy === 'string' &&
      VALID_STRATEGIES.has(rec.strategy as RoutingGroupStrategy)
        ? (rec.strategy as RoutingGroupStrategy)
        : 'ordered_fallback';

    const rawId = typeof rec.id === 'string' ? rec.id.trim().slice(0, 48) : '';
    const id = rawId || `rg_${i + 1}_${lowerName.replace(/[^a-z0-9_-]/g, '_')}`;
    const description =
      typeof rec.description === 'string'
        ? rec.description.trim().slice(0, 160)
        : '';
    const enabled = typeof rec.enabled === 'boolean' ? rec.enabled : true;
    const shortPromptMaxChars =
      typeof rec.shortPromptMaxChars === 'number' &&
      Number.isFinite(rec.shortPromptMaxChars)
        ? Math.max(100, Math.min(200_000, Math.round(rec.shortPromptMaxChars)))
        : 1200;
    const shortModel =
      typeof rec.shortModel === 'string'
        ? rec.shortModel.trim().slice(0, 120)
        : '';

    seenNames.add(lowerName);
    out.push({
      id,
      name,
      description,
      enabled,
      strategy,
      models,
      shortPromptMaxChars,
      shortModel,
    });
  }

  return out;
}

export function findMatchingRoutingGroup(
  requestModel: string,
  groups: readonly RoutingGroupRule[],
): RoutingGroupRule | null {
  const needle = requestModel.trim().toLowerCase();
  if (!needle || groups.length === 0) return null;
  return (
    groups.find((g) => g.enabled && g.name.trim().toLowerCase() === needle) ??
    null
  );
}

/**
 * Resolves a virtual routing group into an ordered list of target models
 * according to its strategy (`ordered_fallback`, `cost_first`, `length_split`).
 */
export function resolveGroupModelChain(
  group: RoutingGroupRule,
  params: {
    estimatedPromptTokens: number;
    modelPricing: readonly ModelPricingRule[];
  },
): string[] {
  const baseModels = group.models.filter(Boolean);
  if (baseModels.length <= 1) return baseModels;

  if (group.strategy === 'cost_first') {
    const pricingArr = [...params.modelPricing];
    const scored = baseModels.map((model, idx) => {
      const rule = resolvePricingRule(model, model, pricingArr);
      const unitCost =
        (rule?.inputPerM ?? 5) + (rule?.outputPerM ?? 15);
      return { model, unitCost, idx };
    });
    scored.sort((a, b) => a.unitCost - b.unitCost || a.idx - b.idx);
    return scored.map((s) => s.model);
  }

  if (group.strategy === 'length_split') {
    const approxChars = Math.max(0, params.estimatedPromptTokens * 3);
    const fastModel =
      group.shortModel.trim() || baseModels[baseModels.length - 1]!;
    if (approxChars <= group.shortPromptMaxChars) {
      return Array.from(new Set([fastModel, ...baseModels]));
    }
    return Array.from(new Set([...baseModels, fastModel]));
  }

  return baseModels;
}

export interface ExplicitChannelTarget {
  matched: true;
  entries: ResolvedChannelEntry[];
  pinnedChannelName: string;
  actualModel: string;
}

/**
 * Parses explicit channel pinning syntax:
 *   1. `@<channelNameOrId>/<model>` (unambiguous prefix)
 *   2. `<channelId>/<model>` or `<exactChannelName>/<model>` when prefix matches
 *      an eligible channel (never collides with `anthropic/claude-*` model names).
 */
export function parseExplicitChannelTarget(
  requestModel: string,
  eligibleEntries: readonly ResolvedChannelEntry[],
): ExplicitChannelTarget | { matched: false } {
  const trimmed = requestModel.trim();
  const slashIdx = trimmed.indexOf('/');
  if (slashIdx <= 0 || slashIdx >= trimmed.length - 1) {
    return { matched: false };
  }

  const rawPrefix = trimmed.slice(0, slashIdx).trim();
  const actualModel = trimmed.slice(slashIdx + 1).trim();
  if (!rawPrefix || !actualModel) return { matched: false };

  const hasAtPrefix = rawPrefix.startsWith('@');
  const selector = (hasAtPrefix ? rawPrefix.slice(1) : rawPrefix)
    .trim()
    .toLowerCase();
  if (!selector) return { matched: false };

  const matchedEntries = eligibleEntries.filter((entry) => {
    const entryId = entry.entryChannel.id.trim().toLowerCase();
    const entryName = entry.entryChannel.name.trim().toLowerCase();
    const physId = entry.physicalChannel.id.trim().toLowerCase();
    const physName = entry.physicalChannel.name.trim().toLowerCase();
    return (
      entryId === selector ||
      entryName === selector ||
      physId === selector ||
      physName === selector
    );
  });

  if (matchedEntries.length === 0) {
    return { matched: false };
  }

  return {
    matched: true,
    entries: matchedEntries,
    pinnedChannelName: matchedEntries[0]!.entryChannel.name,
    actualModel,
  };
}
