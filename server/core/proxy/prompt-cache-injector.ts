import crypto from 'node:crypto';
import type {
  ChannelRecord,
  PromptCacheInjectMode,
} from '../../db/repositories/types.js';
import { selectBoundedLoadHrw, type HrwNode } from '../consistent-hash.js';
import type { ChannelProtocol } from '../presets.js';
import type { RouteCandidate, RoutePlan } from '../router/scoring.js';
import type { RuntimeState } from '../runtime-state.js';

export const MAX_ANTHROPIC_CACHE_BREAKPOINTS = 4;
export const DEFAULT_MIN_SYSTEM_CACHE_CHARS = 1024;
export const DEFAULT_MIN_TOOLS_CACHE_CHARS = 1024;
export const DEFAULT_MIN_HISTORY_CACHE_CHARS = 1024;

const EPHEMERAL_CACHE_CONTROL = Object.freeze({ type: 'ephemeral' });

export interface PromptCacheInjectOptions {
  upstreamProtocol: ChannelProtocol;
  mode?: PromptCacheInjectMode | null;
  minSystemChars?: number;
  minToolsChars?: number;
  minHistoryChars?: number;
  /** P1-11: Skip auto_inject when global sticky TTL <= 0 (avoids 1.25x cache-write loss). */
  stickyTtlSeconds?: number;
  /** P1-11: Skip auto_inject when this candidate will not establish/hold sticky affinity. */
  shouldWriteSticky?: boolean;
}

export interface PromptCacheInjectResult {
  payload: Record<string, unknown>;
  applied: boolean;
  existingCount: number;
  injectedCount: number;
  totalBreakpoints: number;
  targets: Array<'tools' | 'system' | 'history'>;
}

function isPlainObject(val: unknown): val is Record<string, unknown> {
  return Boolean(val && typeof val === 'object' && !Array.isArray(val));
}

function hasCacheControlMarker(obj: Record<string, unknown>): boolean {
  return isPlainObject(obj.cache_control);
}

function countBreakpointsRecursive(
  node: unknown,
  visited: Set<unknown>,
  depth: number,
): number {
  if (depth > 16 || node === null || node === undefined || typeof node !== 'object') {
    return 0;
  }
  if (visited.has(node)) return 0;
  visited.add(node);

  if (Array.isArray(node)) {
    let total = 0;
    for (const item of node) {
      total += countBreakpointsRecursive(item, visited, depth + 1);
    }
    return total;
  }

  const obj = node as Record<string, unknown>;
  let total = hasCacheControlMarker(obj) ? 1 : 0;
  for (const [k, v] of Object.entries(obj)) {
    if (k === 'cache_control') continue;
    if (v && typeof v === 'object') {
      total += countBreakpointsRecursive(v, visited, depth + 1);
    }
  }
  return total;
}

/**
 * Recursively counts all existing `cache_control` breakpoints across top-level
 * `body.cache_control`, `system`, `tools`, and `messages` in an Anthropic Messages payload.
 */
export function countAnthropicCacheControlBreakpoints(
  body: Record<string, unknown>,
): number {
  const visited = new Set<unknown>();
  let total = hasCacheControlMarker(body) ? 1 : 0;
  if (body.system !== undefined) {
    total += countBreakpointsRecursive(body.system, visited, 0);
  }
  if (body.tools !== undefined) {
    total += countBreakpointsRecursive(body.tools, visited, 0);
  }
  if (body.messages !== undefined) {
    total += countBreakpointsRecursive(body.messages, visited, 0);
  }
  return total;
}

function measureContentChars(val: unknown, cap = 65_536): number {
  if (typeof val === 'string') {
    return Math.min(val.length, cap);
  }
  if (Array.isArray(val)) {
    let total = 0;
    for (const item of val) {
      if (total >= cap) return cap;
      total += measureContentChars(item, cap - total);
    }
    return Math.min(total, cap);
  }
  if (isPlainObject(val)) {
    let total = 0;
    if (typeof val.text === 'string') total += val.text.length;
    if (typeof val.content === 'string') total += val.content.length;
    else if (Array.isArray(val.content)) {
      total += measureContentChars(val.content, cap - total);
    }
    if (typeof val.name === 'string') total += val.name.length;
    if (typeof val.description === 'string') total += val.description.length;
    if (val.input_schema !== undefined) {
      try {
        total += JSON.stringify(val.input_schema).length;
      } catch {
        // ignore
      }
    }
    if (val.input !== undefined) {
      try {
        total += JSON.stringify(val.input).length;
      } catch {
        // ignore
      }
    }
    return Math.min(total, cap);
  }
  return 0;
}

function isCacheableContentBlock(block: unknown): block is Record<string, unknown> {
  if (!isPlainObject(block)) return false;
  const blockType = typeof block.type === 'string' ? block.type : '';
  if (blockType === 'thinking' || blockType === 'redacted_thinking') {
    return false;
  }
  if (blockType === 'text' && typeof block.text === 'string' && block.text.length === 0) {
    return false;
  }
  return true;
}

/**
 * Immutably injects Anthropic Prompt Cache `cache_control: { type: 'ephemeral' }`
 * breakpoints strictly under the 3 iron laws:
 * 1. Only activates for `upstreamProtocol === 'anthropic'` AND `mode === 'auto_inject'`.
 * 2. Counts all existing `cache_control` markers across `system`, `tools`, and `messages`;
 *    never exceeds Anthropic's hard limit of 4 total breakpoints.
 * 3. Only marks stable, sufficiently long prefixes (tools, system, penultimate history).
 */
export function injectAnthropicPromptCache(
  body: Record<string, unknown>,
  options: PromptCacheInjectOptions,
): PromptCacheInjectResult {
  if (
    options.upstreamProtocol !== 'anthropic' ||
    options.mode !== 'auto_inject' ||
    (options.stickyTtlSeconds !== undefined && options.stickyTtlSeconds <= 0) ||
    options.shouldWriteSticky === false
  ) {
    return {
      payload: body,
      applied: false,
      existingCount: 0,
      injectedCount: 0,
      totalBreakpoints: 0,
      targets: [],
    };
  }

  const existingCount = countAnthropicCacheControlBreakpoints(body);
  if (existingCount >= MAX_ANTHROPIC_CACHE_BREAKPOINTS) {
    return {
      payload: body,
      applied: false,
      existingCount,
      injectedCount: 0,
      totalBreakpoints: existingCount,
      targets: [],
    };
  }

  const minToolsChars = Math.max(
    1,
    options.minToolsChars ?? DEFAULT_MIN_TOOLS_CACHE_CHARS,
  );
  const minSystemChars = Math.max(
    1,
    options.minSystemChars ?? DEFAULT_MIN_SYSTEM_CACHE_CHARS,
  );
  const minHistoryChars = Math.max(
    1,
    options.minHistoryChars ?? DEFAULT_MIN_HISTORY_CACHE_CHARS,
  );

  let remaining = MAX_ANTHROPIC_CACHE_BREAKPOINTS - existingCount;
  let injectedCount = 0;
  const targets: Array<'tools' | 'system' | 'history'> = [];
  let nextPayload: Record<string, unknown> = body;
  const ensureClonedRoot = () => {
    if (nextPayload === body) {
      nextPayload = { ...body };
    }
  };

  // Priority 1: tools (last tool definition caches the full tool schema prefix)
  if (remaining > 0 && Array.isArray(body.tools) && body.tools.length > 0) {
    const lastIdx = body.tools.length - 1;
    const lastTool = body.tools[lastIdx];
    if (
      isPlainObject(lastTool) &&
      !hasCacheControlMarker(lastTool) &&
      measureContentChars(body.tools) >= minToolsChars
    ) {
      ensureClonedRoot();
      const clonedTools = body.tools.slice();
      clonedTools[lastIdx] = {
        ...lastTool,
        cache_control: { ...EPHEMERAL_CACHE_CONTROL },
      };
      nextPayload.tools = clonedTools;
      remaining -= 1;
      injectedCount += 1;
      targets.push('tools');
    }
  }

  // Priority 2: system prompt (string -> single text block, or array -> last eligible block)
  if (remaining > 0 && body.system !== undefined) {
    if (
      typeof body.system === 'string' &&
      body.system.trim().length >= minSystemChars
    ) {
      ensureClonedRoot();
      nextPayload.system = [
        {
          type: 'text',
          text: body.system,
          cache_control: { ...EPHEMERAL_CACHE_CONTROL },
        },
      ];
      remaining -= 1;
      injectedCount += 1;
      targets.push('system');
    } else if (
      Array.isArray(body.system) &&
      body.system.length > 0 &&
      measureContentChars(body.system) >= minSystemChars
    ) {
      const lastIdx = body.system.length - 1;
      const lastBlock = body.system[lastIdx];
      if (
        isCacheableContentBlock(lastBlock) &&
        !hasCacheControlMarker(lastBlock)
      ) {
        ensureClonedRoot();
        const clonedSystem = body.system.slice();
        clonedSystem[lastIdx] = {
          ...lastBlock,
          cache_control: { ...EPHEMERAL_CACHE_CONTROL },
        };
        nextPayload.system = clonedSystem;
        remaining -= 1;
        injectedCount += 1;
        targets.push('system');
      }
    }
  }

  // Priority 3: multi-turn history (penultimate turn in >= 3 message conversation)
  if (remaining > 0 && Array.isArray(body.messages) && body.messages.length >= 3) {
    const targetIdx = body.messages.length - 2;
    const targetMsg = body.messages[targetIdx];
    if (isPlainObject(targetMsg) && !hasCacheControlMarker(targetMsg)) {
      let historyChars = 0;
      for (let i = 0; i <= targetIdx; i += 1) {
        historyChars += measureContentChars(body.messages[i]);
      }
      if (historyChars >= minHistoryChars) {
        const content = targetMsg.content;
        if (typeof content === 'string' && content.trim().length > 0) {
          ensureClonedRoot();
          const clonedMessages = body.messages.slice();
          clonedMessages[targetIdx] = {
            ...targetMsg,
            content: [
              {
                type: 'text',
                text: content,
                cache_control: { ...EPHEMERAL_CACHE_CONTROL },
              },
            ],
          };
          nextPayload.messages = clonedMessages;
          remaining -= 1;
          injectedCount += 1;
          targets.push('history');
        } else if (Array.isArray(content) && content.length > 0) {
          const alreadyMarked = content.some(
            (b) => isPlainObject(b) && hasCacheControlMarker(b),
          );
          if (!alreadyMarked) {
            let blockIdx = -1;
            for (let j = content.length - 1; j >= 0; j -= 1) {
              if (isCacheableContentBlock(content[j])) {
                blockIdx = j;
                break;
              }
            }
            if (blockIdx >= 0) {
              ensureClonedRoot();
              const clonedBlocks = content.slice();
              const blockObj = content[blockIdx] as Record<string, unknown>;
              clonedBlocks[blockIdx] = {
                ...blockObj,
                cache_control: { ...EPHEMERAL_CACHE_CONTROL },
              };
              const clonedMessages = body.messages.slice();
              clonedMessages[targetIdx] = {
                ...targetMsg,
                content: clonedBlocks,
              };
              nextPayload.messages = clonedMessages;
              remaining -= 1;
              injectedCount += 1;
              targets.push('history');
            }
          }
        }
      }
    }
  }

  const totalBreakpoints = countAnthropicCacheControlBreakpoints(nextPayload);
  if (totalBreakpoints > MAX_ANTHROPIC_CACHE_BREAKPOINTS) {
    return {
      payload: body,
      applied: false,
      existingCount,
      injectedCount: 0,
      totalBreakpoints: existingCount,
      targets: [],
    };
  }

  return {
    payload: nextPayload,
    applied: injectedCount > 0,
    existingCount,
    injectedCount,
    totalBreakpoints,
    targets,
  };
}

function deriveFallbackCacheAffinityKey(params: {
  apiKeyId: string;
  requestModel: string;
  body: Record<string, unknown>;
}): string {
  const sysPrefix =
    typeof params.body.system === 'string'
      ? params.body.system.slice(0, 512)
      : Array.isArray(params.body.system)
        ? JSON.stringify(params.body.system).slice(0, 512)
        : '';
  const toolsPrefix = Array.isArray(params.body.tools)
    ? JSON.stringify(params.body.tools).slice(0, 512)
    : '';
  const digest = crypto
    .createHash('sha256')
    .update(
      `${params.apiKeyId}|${params.requestModel.toLowerCase()}|${sysPrefix}|${toolsPrefix}`,
      'utf8',
    )
    .digest('hex')
    .slice(0, 24);
  return `${params.apiKeyId}:acache:${digest}`;
}

export function isAutoInjectAnthropicCandidate(
  cand: Pick<RouteCandidate, 'upstreamProtocol' | 'physicalChannel'>,
): boolean {
  return (
    cand.upstreamProtocol === 'anthropic' &&
    cand.physicalChannel.promptCacheInjectMode === 'auto_inject'
  );
}

/**
 * P1-11: Deterministic per-fingerprint key selection for multi-key Anthropic channels
 * with `promptCacheInjectMode === 'auto_inject'` so prompt cache prefixes stay pinned
 * to the same upstream API key instead of being fragmented by round-robin.
 */
export function selectPromptCacheAffinityApiKey(params: {
  channel: Pick<
    ChannelRecord,
    'id' | 'apiKey' | 'apiKeys' | 'promptCacheInjectMode'
  >;
  upstreamProtocol: ChannelProtocol;
  fingerprint: string;
  keyPool: RuntimeState['keyPool'];
  now: number;
  triedKeySet: ReadonlySet<number>;
}): ReturnType<RuntimeState['keyPool']['selectApiKey']> {
  const pool =
    params.channel.apiKeys && params.channel.apiKeys.length > 0
      ? params.channel.apiKeys
      : params.channel.apiKey
        ? [params.channel.apiKey]
        : [];
  const useAffinity =
    params.upstreamProtocol === 'anthropic' &&
    params.channel.promptCacheInjectMode === 'auto_inject' &&
    Boolean(params.fingerprint) &&
    pool.length > 1;
  if (!useAffinity) {
    return params.keyPool.selectApiKey(
      params.channel,
      params.now,
      params.triedKeySet,
    );
  }

  const summary = params.keyPool.getPoolSummary(
    params.channel.id,
    pool.length,
    params.now,
  );
  if (summary.cooledKeys > 0) {
    return params.keyPool.selectApiKey(
      params.channel,
      params.now,
      params.triedKeySet,
    );
  }

  const digest = crypto
    .createHash('sha256')
    .update(`${params.channel.id}|${params.fingerprint}`, 'utf8')
    .digest();
  const baseIdx = digest.readUInt32BE(0) % pool.length;
  for (let offset = 0; offset < pool.length; offset += 1) {
    const idx = (baseIdx + offset) % pool.length;
    if (params.triedKeySet.has(idx)) continue;
    if (params.keyPool.isKeyDepleted(params.channel.id, idx)) continue;
    return {
      apiKey: pool[idx]!,
      keyIndex: idx,
      poolSize: pool.length,
      healthyKeys: summary.healthyKeys,
      cooledKeys: summary.cooledKeys,
    };
  }
  return params.keyPool.selectApiKey(
    params.channel,
    params.now,
    params.triedKeySet,
  );
}

/**
 * Iron Law 3: Binds Anthropic `auto_inject` requests to deterministic HRW
 * sticky routing (`consistent-hash.ts`) so repeated turns hit the same upstream
 * channel and warm prefix cache instead of paying 1.25x cache-write penalties
 * on random nodes.
 */
export function applyPromptCacheStickyHrw(params: {
  plan: RoutePlan;
  fingerprint: string;
  prefixGroupKey: string;
  apiKeyId: string;
  requestModel: string;
  body: Record<string, unknown>;
  runtime: RuntimeState;
  now: number;
  stickyTtlSeconds?: number;
  preferredChannelGroup?: string | null;
}): {
  plan: RoutePlan;
  effectiveFingerprint: string;
  hrwBoundChannelId: string | null;
} {
  const {
    plan,
    fingerprint,
    prefixGroupKey,
    apiKeyId,
    requestModel,
    body,
    runtime,
    now,
    stickyTtlSeconds,
    preferredChannelGroup,
  } = params;

  if (
    plan.candidates.length === 0 ||
    (stickyTtlSeconds !== undefined && stickyTtlSeconds <= 0)
  ) {
    return { plan, effectiveFingerprint: fingerprint, hrwBoundChannelId: null };
  }

  const hasAutoInjectAnthropic = plan.candidates.some(
    isAutoInjectAnthropicCandidate,
  );
  if (!hasAutoInjectAnthropic) {
    return { plan, effectiveFingerprint: fingerprint, hrwBoundChannelId: null };
  }

  const effectiveFingerprint =
    fingerprint ||
    prefixGroupKey ||
    deriveFallbackCacheAffinityKey({ apiKeyId, requestModel, body });

  const first = plan.candidates[0]!;
  // P1-11: Preserve ANY existing same-tier sticky hit (including non-auto_inject channels)
  // so HRW never overwrites an active warm sticky session.
  if (first.stickyHit) {
    return {
      plan,
      effectiveFingerprint,
      hrwBoundChannelId: isAutoInjectAnthropicCandidate(first)
        ? first.physicalChannel.id
        : null,
    };
  }

  // Otherwise deterministically select the best-tier auto_inject Anthropic channel via HRW.
  // When subscription preferredChannelGroup is active and `first` belongs to it, stay within that group.
  const bestTier = first.physicalChannel.tier;
  const firstGroupLower = (first.entryChannel.channelGroup || 'default')
    .trim()
    .toLowerCase();
  const preferredGroupLower = preferredChannelGroup?.trim().toLowerCase() || '';
  const enforceGroupLock =
    Boolean(preferredGroupLower) && firstGroupLower === preferredGroupLower;
  const eligibleTopTier = plan.candidates.filter(
    (cand) =>
      cand.physicalChannel.tier === bestTier &&
      isAutoInjectAnthropicCandidate(cand) &&
      (!enforceGroupLock ||
        (cand.entryChannel.channelGroup || 'default').trim().toLowerCase() ===
          preferredGroupLower),
  );
  if (eligibleTopTier.length === 0) {
    return { plan, effectiveFingerprint, hrwBoundChannelId: null };
  }

  const hrwKey = prefixGroupKey || effectiveFingerprint;
  const hrwNodes: HrwNode[] = eligibleTopTier.map((cand) => {
    const ch = cand.physicalChannel;
    return {
      id: ch.id,
      weight: ch.weight,
      activeLoad: runtime.getActiveCount(ch.id),
      maxCapacity: runtime.getEffectiveMaxConcurrency(ch, now),
    };
  });

  const chosenId = selectBoundedLoadHrw(hrwKey, hrwNodes, 1.25);
  if (!chosenId) {
    return { plan, effectiveFingerprint, hrwBoundChannelId: null };
  }

  const chosenIdx = plan.candidates.findIndex(
    (cand) => cand.physicalChannel.id === chosenId,
  );
  if (chosenIdx <= 0) {
    return {
      plan,
      effectiveFingerprint,
      hrwBoundChannelId: chosenId,
    };
  }

  const reordered = plan.candidates.slice();
  const [chosen] = reordered.splice(chosenIdx, 1);
  reordered.unshift(chosen!);
  return {
    plan: {
      ...plan,
      candidates: reordered,
    },
    effectiveFingerprint,
    hrwBoundChannelId: chosenId,
  };
}
