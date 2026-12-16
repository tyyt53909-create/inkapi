import type { ChannelProtocol } from '../presets.js';

const FORBIDDEN_SEGMENTS = new Set(['__proto__', 'prototype', 'constructor']);
const SAFE_PATH_RE = /^[A-Za-z0-9_$-]+(?:\.[A-Za-z0-9_$-]+)*$/;

/**
 * P0-3: Core protocol & budget-capping fields that channel-configured `removeParams`
 * MUST NEVER strip (case-insensitive, including parent objects whose deletion would
 * indirectly remove a protected child field).
 */
export const PROTECTED_REMOVE_PARAM_PATHS: readonly string[] = [
  'model',
  'messages',
  'input',
  'contents',
  'prompt',
  'stream',
  'stream_options',
  'stream_options.include_usage',
  'max_tokens',
  'max_completion_tokens',
  'max_output_tokens',
  'generationconfig',
  'generationconfig.maxoutputtokens',
  'generationconfig.max_output_tokens',
  'generation_config',
  'generation_config.maxoutputtokens',
  'generation_config.max_output_tokens',
];

const PROTECTED_CORE_SUBTREE_ROOTS: readonly string[] = [
  'model',
  'messages',
  'input',
  'contents',
  'prompt',
  'stream',
  'stream_options',
  'stream_options.include_usage',
  'max_tokens',
  'max_completion_tokens',
  'max_output_tokens',
  'generationconfig.maxoutputtokens',
  'generationconfig.max_output_tokens',
  'generation_config.maxoutputtokens',
  'generation_config.max_output_tokens',
];

export const MERCHANT_ALLOWED_REMOVE_PARAM_ROOTS: ReadonlySet<string> = new Set([
  'user',
  'metadata',
  'service_tier',
]);

/**
 * Returns `true` if `rawPath` directly targets a protected core/budget field,
 * targets an ancestor container of a protected field (e.g. `generationConfig` or
 * `stream_options`), or targets a nested child inside a protected core payload field.
 * Sibling non-billing fields under `generationConfig` (e.g. `generationConfig.thinkingConfig`)
 * remain allowed for operators.
 */
export function isProtectedRemoveParamPath(rawPath: string): boolean {
  if (typeof rawPath !== 'string') return false;
  const lower = rawPath.trim().toLowerCase();
  if (!lower) return false;
  for (const p of PROTECTED_REMOVE_PARAM_PATHS) {
    if (lower === p || p.startsWith(`${lower}.`)) {
      return true;
    }
  }
  for (const root of PROTECTED_CORE_SUBTREE_ROOTS) {
    if (lower.startsWith(`${root}.`)) {
      return true;
    }
  }
  return false;
}

/**
 * Validates `removeParams` submitted by third-party merchants in the merchant portal.
 * Only permits a narrow non-billing whitelist (`user`, `metadata`, `service_tier` and
 * their safe sub-paths); rejects everything else with a human-readable error message.
 */
export function validateMerchantRemoveParams(
  removeParams?: readonly string[] | null,
): string | null {
  if (!Array.isArray(removeParams) || removeParams.length === 0) {
    return null;
  }
  for (const raw of removeParams) {
    if (typeof raw !== 'string') {
      return '商家渠道 removeParams 包含无效参数项';
    }
    const trimmed = raw.trim();
    if (!trimmed) continue;
    if (isProtectedRemoveParamPath(trimmed)) {
      return `商家渠道禁止移除受保护的计费/核心参数「${trimmed}」`;
    }
    const root = trimmed.split('.')[0]?.toLowerCase() ?? '';
    if (!MERCHANT_ALLOWED_REMOVE_PARAM_ROOTS.has(root)) {
      return `商家渠道仅允许移除安全非计费参数白名单（user / metadata / service_tier），禁止配置「${trimmed}」`;
    }
  }
  return null;
}

const PROTOCOL_INCOMPATIBLE_PARAMS: Readonly<
  Partial<Record<ChannelProtocol, readonly string[]>>
> = {
  anthropic: [
    'frequency_penalty',
    'presence_penalty',
    'logit_bias',
    'logprobs',
    'top_logprobs',
    'seed',
    'n',
    'stream_options',
    'reasoning_effort',
    'parallel_tool_calls',
    'response_format',
    'extra_body',
  ],
  gemini: [
    'reasoning_effort',
    'thinking',
    'anthropic_version',
    'stream_options',
    'frequency_penalty',
    'presence_penalty',
    'logit_bias',
    'extra_body',
  ],
  'openai-chat': [
    'anthropic_version',
    'generationConfig',
    'generation_config',
    'systemInstruction',
    'system_instruction',
    'safetySettings',
  ],
  'openai-responses': [
    'anthropic_version',
    'generationConfig',
    'generation_config',
    'systemInstruction',
    'system_instruction',
    'safetySettings',
    'stream_options',
  ],
};

const CODING_CLIENT_UA_RE =
  /(?:cherry[\s-]*studio|cursor|aider|cline|roo[\s-]*code|continue|opencode)/i;

const CLIENT_PROTOCOL_EXTRA_STRIP: Readonly<
  Partial<Record<ChannelProtocol, readonly string[]>>
> = {
  anthropic: ['prediction', 'store', 'service_tier', 'user'],
  gemini: ['prediction', 'store', 'service_tier', 'user'],
};

export interface SanitizeUpstreamParamsOptions {
  channelRemoveParams?: readonly string[] | null;
  upstreamProtocol?: ChannelProtocol;
  clientUserAgent?: string | null;
  extraRemoveParams?: readonly string[] | null;
}

export interface SanitizeUpstreamParamsResult {
  payload: Record<string, unknown>;
  removedPaths: string[];
}

function isPlainObject(val: unknown): val is Record<string, unknown> {
  return Boolean(val && typeof val === 'object' && !Array.isArray(val));
}

export function resolveBuiltInRemoveParams(
  upstreamProtocol?: ChannelProtocol,
  clientUserAgent?: string | null,
): string[] {
  if (!upstreamProtocol) return [];
  const out: string[] = [];
  const base = PROTOCOL_INCOMPATIBLE_PARAMS[upstreamProtocol];
  if (base) out.push(...base);
  if (
    clientUserAgent &&
    CODING_CLIENT_UA_RE.test(clientUserAgent) &&
    CLIENT_PROTOCOL_EXTRA_STRIP[upstreamProtocol]
  ) {
    out.push(...CLIENT_PROTOCOL_EXTRA_STRIP[upstreamProtocol]!);
  }
  return out;
}

function parseSafePath(rawPath: string): string[] | null {
  const trimmed = rawPath.trim();
  if (!trimmed || trimmed.length > 120 || !SAFE_PATH_RE.test(trimmed)) {
    return null;
  }
  const segments = trimmed.split('.');
  if (segments.some((seg) => !seg || FORBIDDEN_SEGMENTS.has(seg))) {
    return null;
  }
  return segments;
}

function deletePathImmutable(
  obj: Record<string, unknown>,
  segments: readonly string[],
  depth = 0,
): { next: Record<string, unknown>; removed: boolean } {
  const key = segments[depth];
  if (!key || !Object.prototype.hasOwnProperty.call(obj, key)) {
    return { next: obj, removed: false };
  }

  if (depth === segments.length - 1) {
    const cloned: Record<string, unknown> = { ...obj };
    delete cloned[key];
    return { next: cloned, removed: true };
  }

  const child = obj[key];
  if (!isPlainObject(child)) {
    return { next: obj, removed: false };
  }

  const sub = deletePathImmutable(child, segments, depth + 1);
  if (!sub.removed) {
    return { next: obj, removed: false };
  }

  return {
    next: {
      ...obj,
      [key]: sub.next,
    },
    removed: true,
  };
}

/**
 * Immutably strips channel-configured `remove_params` (top-level keys or dot-paths)
 * plus protocol/client safety rules from the outgoing upstream payload without
 * mutating the original request body or audit data.
 */
export function sanitizeUpstreamParams(
  body: Record<string, unknown>,
  options?: SanitizeUpstreamParamsOptions,
): SanitizeUpstreamParamsResult {
  const builtInPaths: string[] = [];
  if (options?.upstreamProtocol) {
    builtInPaths.push(
      ...resolveBuiltInRemoveParams(
        options.upstreamProtocol,
        options.clientUserAgent,
      ),
    );
  }
  const configuredPaths: string[] = [];
  if (Array.isArray(options?.channelRemoveParams)) {
    configuredPaths.push(...options.channelRemoveParams);
  }
  if (Array.isArray(options?.extraRemoveParams)) {
    configuredPaths.push(...options.extraRemoveParams);
  }

  if (builtInPaths.length === 0 && configuredPaths.length === 0) {
    return { payload: body, removedPaths: [] };
  }

  const seen = new Set<string>();
  const removedPaths: string[] = [];
  let current = body;

  const applyList = (list: readonly string[], enforceProtectedGuard: boolean) => {
    for (const rawPath of list) {
      if (typeof rawPath !== 'string') continue;
      const trimmed = rawPath.trim();
      if (!trimmed || seen.has(trimmed)) continue;
      if (enforceProtectedGuard && isProtectedRemoveParamPath(trimmed)) {
        continue;
      }
      seen.add(trimmed);
      const segments = parseSafePath(trimmed);
      if (!segments) continue;

      const res = deletePathImmutable(current, segments);
      if (res.removed) {
        current = res.next;
        removedPaths.push(trimmed);
      }
    }
  };

  applyList(builtInPaths, false);
  applyList(configuredPaths, true);

  return {
    payload: current,
    removedPaths,
  };
}
