import type { ChannelProtocol } from './presets.js';

export type ModerationStage = 'pre_request' | 'post_response';
export type ModerationAction = 'allow' | 'block' | 'audit';
export type ModerationMode = 'block' | 'audit';

export interface ModerationConfig {
  enabled: boolean;
  mode: ModerationMode;
  failOpen: boolean;
  hookTimeoutMs: number;
  maxScanChars: number;
  blockedKeywords: string[];
  blockedPatterns: string[];
  blockMessage: string;
}

export const DEFAULT_MODERATION_CONFIG: ModerationConfig = {
  enabled: false,
  mode: 'block',
  failOpen: true,
  hookTimeoutMs: 2_000,
  maxScanChars: 32_000,
  blockedKeywords: [],
  blockedPatterns: [],
  blockMessage: 'Request blocked by content moderation policy.',
};

export interface ModerationContext {
  stage: ModerationStage;
  requestId: string;
  traceId: string;
  clientProtocol: ChannelProtocol;
  requestModel: string;
  apiKeyId: string;
  ownerUserId: string | null;
  memberId: string | null;
  orgId: string | null;
  isStream: boolean;
  text: string;
  rawBody?: Record<string, unknown>;
  now: number;
}

export interface ModerationDecision {
  action: ModerationAction;
  hookName: string;
  category?: string;
  reason?: string;
  statusCode?: number;
}

export interface ModerationHook {
  readonly name: string;
  readonly stages?: readonly ModerationStage[];
  evaluate(
    ctx: ModerationContext,
  ): Promise<ModerationDecision | null> | ModerationDecision | null;
}

export interface ModerationEvaluationResult {
  action: ModerationAction;
  hookName: string | null;
  category: string | null;
  reason: string | null;
  statusCode: number;
}

const MAX_KEYWORDS = 100;
const MAX_KEYWORD_LEN = 120;
const MAX_PATTERNS = 30;
const MAX_PATTERN_LEN = 160;
const MAX_BLOCK_MESSAGE_LEN = 240;
const MIN_HOOK_TIMEOUT_MS = 100;
const MAX_HOOK_TIMEOUT_MS = 15_000;
const MIN_SCAN_CHARS = 1_000;
const MAX_SCAN_CHARS = 200_000;

// Reject obvious catastrophic backtracking constructs such as `(a+)+`, `(.+)*`, `(a|aa)+`.
const UNSAFE_NESTED_QUANTIFIER_RE =
  /\((?:[^()\\]|\\.)*[+*?]\s*\)\s*[+*{]|\((?:[^()\\]|\\.)*\{[0-9,]+\}\s*\)\s*[+*{]/;

export function isSafeModerationRegex(pattern: string): boolean {
  if (!pattern || pattern.length > MAX_PATTERN_LEN) return false;
  if (UNSAFE_NESTED_QUANTIFIER_RE.test(pattern)) return false;
  try {
    new RegExp(pattern, 'i');
    return true;
  } catch {
    return false;
  }
}

export function normalizeModerationConfig(
  raw?: Partial<ModerationConfig> | null,
): ModerationConfig {
  const src = raw && typeof raw === 'object' ? raw : {};
  const enabled =
    typeof src.enabled === 'boolean'
      ? src.enabled
      : DEFAULT_MODERATION_CONFIG.enabled;
  const mode: ModerationMode =
    src.mode === 'audit' ? 'audit' : 'block';
  const failOpen =
    typeof src.failOpen === 'boolean'
      ? src.failOpen
      : DEFAULT_MODERATION_CONFIG.failOpen;
  const hookTimeoutMs =
    typeof src.hookTimeoutMs === 'number' && Number.isFinite(src.hookTimeoutMs)
      ? Math.max(
          MIN_HOOK_TIMEOUT_MS,
          Math.min(MAX_HOOK_TIMEOUT_MS, Math.round(src.hookTimeoutMs)),
        )
      : DEFAULT_MODERATION_CONFIG.hookTimeoutMs;
  const maxScanChars =
    typeof src.maxScanChars === 'number' && Number.isFinite(src.maxScanChars)
      ? Math.max(
          MIN_SCAN_CHARS,
          Math.min(MAX_SCAN_CHARS, Math.round(src.maxScanChars)),
        )
      : DEFAULT_MODERATION_CONFIG.maxScanChars;

  const blockedKeywords: string[] = [];
  if (Array.isArray(src.blockedKeywords)) {
    const seen = new Set<string>();
    for (const item of src.blockedKeywords) {
      if (typeof item !== 'string') continue;
      const trimmed = item.trim().slice(0, MAX_KEYWORD_LEN);
      if (!trimmed) continue;
      const key = trimmed.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      blockedKeywords.push(trimmed);
      if (blockedKeywords.length >= MAX_KEYWORDS) break;
    }
  }

  const blockedPatterns: string[] = [];
  if (Array.isArray(src.blockedPatterns)) {
    const seen = new Set<string>();
    for (const item of src.blockedPatterns) {
      if (typeof item !== 'string') continue;
      const trimmed = item.trim().slice(0, MAX_PATTERN_LEN);
      if (!trimmed || seen.has(trimmed)) continue;
      if (!isSafeModerationRegex(trimmed)) continue;
      seen.add(trimmed);
      blockedPatterns.push(trimmed);
      if (blockedPatterns.length >= MAX_PATTERNS) break;
    }
  }

  const blockMessage =
    typeof src.blockMessage === 'string' && src.blockMessage.trim().length > 0
      ? src.blockMessage.trim().slice(0, MAX_BLOCK_MESSAGE_LEN)
      : DEFAULT_MODERATION_CONFIG.blockMessage;

  return {
    enabled,
    mode,
    failOpen,
    hookTimeoutMs,
    maxScanChars,
    blockedKeywords,
    blockedPatterns,
    blockMessage,
  };
}

const SKIP_BASE64_THRESHOLD = 2_048;
const BASE64_SAMPLE_RE = /^[A-Za-z0-9+/=_-]+$/;

function isLargeBase64Like(val: string, keyHint: string): boolean {
  if (val.length <= SKIP_BASE64_THRESHOLD) return false;
  if (val.startsWith('data:') || keyHint === 'data' || keyHint === 'b64_json') {
    return true;
  }
  const head = val.slice(0, 256);
  if (/[ \t]/.test(head)) return false;
  const compact = head.replace(/[\r\n]+/g, '');
  return compact.length >= 128 && BASE64_SAMPLE_RE.test(compact);
}

const EXTRACT_KEYS = [
  'messages',
  'input',
  'prompt',
  'system',
  'systemInstruction',
  'system_instruction',
  'contents',
  'query',
  'documents',
  'instructions',
] as const;

/**
 * Extracts user-authored text fields from OpenAI / Anthropic / Gemini / Embeddings / Rerank / Images / TTS bodies
 * while bounding total chars and skipping large base64 blobs.
 */
export function extractModerationInputText(
  body: Record<string, unknown> | null | undefined,
  maxChars = DEFAULT_MODERATION_CONFIG.maxScanChars,
): string {
  if (!body || typeof body !== 'object') return '';
  const limit = Math.max(
    MIN_SCAN_CHARS,
    Math.min(MAX_SCAN_CHARS, Math.round(maxChars || DEFAULT_MODERATION_CONFIG.maxScanChars)),
  );
  const chunks: string[] = [];
  let total = 0;
  let visited = 0;
  const seen = new WeakSet<object>();

  const push = (str: string) => {
    if (!str || total >= limit) return;
    const remain = limit - total;
    if (str.length <= remain) {
      chunks.push(str);
      total += str.length;
    } else {
      chunks.push(str.slice(0, remain));
      total += remain;
    }
  };

  const walk = (val: unknown, keyHint: string, depth: number) => {
    if (val === null || val === undefined || depth > 24 || visited >= 4_000 || total >= limit) {
      return;
    }
    visited += 1;
    if (typeof val === 'string') {
      if (!isLargeBase64Like(val, keyHint)) {
        push(val);
        push('\n');
      }
      return;
    }
    if (typeof val !== 'object') return;
    if (seen.has(val)) return;
    seen.add(val);
    if (Array.isArray(val)) {
      for (const item of val) {
        if (total >= limit || visited >= 4_000) break;
        walk(item, keyHint, depth + 1);
      }
      return;
    }
    const obj = val as Record<string, unknown>;
    for (const [k, v] of Object.entries(obj)) {
      if (total >= limit || visited >= 4_000) break;
      if (
        k === 'type' ||
        k === 'role' ||
        k === 'id' ||
        k === 'model' ||
        k === 'mimeType' ||
        k === 'mime_type' ||
        k === 'media_type'
      ) {
        continue;
      }
      walk(v, k, depth + 1);
    }
  };

  for (const key of EXTRACT_KEYS) {
    if (key in body && body[key] !== undefined) {
      walk(body[key], key, 0);
    }
  }
  return chunks.join('').trim();
}

/**
 * Extracts assistant output text from non-streaming OpenAI / Anthropic / Gemini / Responses JSON payloads.
 */
export function extractModerationOutputText(
  payload: unknown,
  maxChars = DEFAULT_MODERATION_CONFIG.maxScanChars,
): string {
  if (!payload || typeof payload !== 'object') return '';
  const obj = payload as Record<string, unknown>;
  const limit = Math.max(
    MIN_SCAN_CHARS,
    Math.min(MAX_SCAN_CHARS, Math.round(maxChars || DEFAULT_MODERATION_CONFIG.maxScanChars)),
  );
  const parts: string[] = [];
  let total = 0;

  const push = (str: unknown) => {
    if (typeof str !== 'string' || !str || total >= limit) return;
    const remain = limit - total;
    if (str.length <= remain) {
      parts.push(str);
      total += str.length;
    } else {
      parts.push(str.slice(0, remain));
      total += remain;
    }
  };

  // OpenAI Chat Completions
  if (Array.isArray(obj.choices)) {
    for (const choice of obj.choices) {
      if (!choice || typeof choice !== 'object') continue;
      const ch = choice as Record<string, unknown>;
      const msg = ch.message as Record<string, unknown> | undefined;
      if (msg) {
        push(msg.content);
        push(msg.reasoning_content);
      }
      push(ch.text);
    }
  }
  // OpenAI Responses
  if (typeof obj.output_text === 'string') {
    push(obj.output_text);
  }
  if (Array.isArray(obj.output)) {
    for (const item of obj.output) {
      if (!item || typeof item !== 'object') continue;
      const content = (item as Record<string, unknown>).content;
      if (Array.isArray(content)) {
        for (const block of content) {
          if (block && typeof block === 'object') {
            push((block as Record<string, unknown>).text);
          }
        }
      }
    }
  }
  // Anthropic Messages
  if (Array.isArray(obj.content)) {
    for (const block of obj.content) {
      if (block && typeof block === 'object') {
        push((block as Record<string, unknown>).text);
      }
    }
  }
  // Gemini generateContent
  if (Array.isArray(obj.candidates)) {
    for (const cand of obj.candidates) {
      if (!cand || typeof cand !== 'object') continue;
      const content = (cand as Record<string, unknown>).content as
        | Record<string, unknown>
        | undefined;
      if (content && Array.isArray(content.parts)) {
        for (const part of content.parts) {
          if (part && typeof part === 'object') {
            push((part as Record<string, unknown>).text);
          }
        }
      }
    }
  }
  return parts.join('\n').trim();
}

function evaluateBuiltinRules(
  text: string,
  config: ModerationConfig,
): ModerationDecision | null {
  if (!config.enabled || !text) return null;
  const scanned =
    text.length > config.maxScanChars ? text.slice(0, config.maxScanChars) : text;

  if (config.blockedKeywords.length > 0) {
    const lower = scanned.toLowerCase();
    for (let i = 0; i < config.blockedKeywords.length; i += 1) {
      const kw = config.blockedKeywords[i]!;
      if (lower.includes(kw.toLowerCase())) {
        return {
          action: config.mode === 'audit' ? 'audit' : 'block',
          hookName: 'builtin_rules',
          category: 'keyword_match',
          reason: config.blockMessage,
          statusCode: 400,
        };
      }
    }
  }

  for (let i = 0; i < config.blockedPatterns.length; i += 1) {
    const rawPattern = config.blockedPatterns[i]!;
    if (!isSafeModerationRegex(rawPattern)) continue;
    try {
      const re = new RegExp(rawPattern, 'i');
      if (re.test(scanned)) {
        return {
          action: config.mode === 'audit' ? 'audit' : 'block',
          hookName: 'builtin_rules',
          category: 'pattern_match',
          reason: config.blockMessage,
          statusCode: 400,
        };
      }
    } catch {
      // Ignore malformed pattern
    }
  }

  return null;
}

async function runHookWithTimeout(
  hook: ModerationHook,
  ctx: ModerationContext,
  timeoutMs: number,
): Promise<ModerationDecision | null> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    const result = hook.evaluate(ctx);
    if (!(result instanceof Promise)) {
      return result;
    }
    return await Promise.race([
      result,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`Moderation hook "${hook.name}" timed out (${timeoutMs}ms)`));
        }, timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }
}

export class ModerationPipeline {
  private readonly hooks: ModerationHook[] = [];

  constructor(initialHooks?: readonly ModerationHook[]) {
    if (initialHooks) {
      for (const hook of initialHooks) {
        this.registerHook(hook);
      }
    }
  }

  public registerHook(hook: ModerationHook): void {
    const cleanName = hook.name?.trim();
    if (!cleanName) {
      throw new Error('Moderation hook must have a non-empty name');
    }
    this.unregisterHook(cleanName);
    this.hooks.push(hook);
  }

  public unregisterHook(name: string): boolean {
    const idx = this.hooks.findIndex((h) => h.name === name);
    if (idx === -1) return false;
    this.hooks.splice(idx, 1);
    return true;
  }

  public listHooks(): string[] {
    return this.hooks.map((h) => h.name);
  }

  public hasActiveEvaluators(
    stage: ModerationStage,
    config: ModerationConfig,
  ): boolean {
    if (
      stage === 'pre_request' &&
      config.enabled &&
      (config.blockedKeywords.length > 0 || config.blockedPatterns.length > 0)
    ) {
      return true;
    }
    return this.hooks.some((h) => {
      const stages = h.stages ?? ['pre_request'];
      return stages.includes(stage);
    });
  }

  public async evaluate(
    ctx: ModerationContext,
    rawConfig?: ModerationConfig | null,
  ): Promise<ModerationEvaluationResult> {
    const config = rawConfig ?? DEFAULT_MODERATION_CONFIG;
    if (!this.hasActiveEvaluators(ctx.stage, config)) {
      return {
        action: 'allow',
        hookName: null,
        category: null,
        reason: null,
        statusCode: 200,
      };
    }

    let audited: ModerationDecision | null = null;

    if (ctx.stage === 'pre_request') {
      const builtin = evaluateBuiltinRules(ctx.text, config);
      if (builtin) {
        if (builtin.action === 'block') {
          return {
            action: 'block',
            hookName: builtin.hookName,
            category: builtin.category ?? 'policy_violation',
            reason: builtin.reason || config.blockMessage,
            statusCode: builtin.statusCode ?? 400,
          };
        }
        if (builtin.action === 'audit') {
          audited = builtin;
        }
      }
    }

    for (const hook of this.hooks) {
      const stages = hook.stages ?? ['pre_request'];
      if (!stages.includes(ctx.stage)) continue;
      try {
        const decision = await runHookWithTimeout(hook, ctx, config.hookTimeoutMs);
        if (!decision || decision.action === 'allow') continue;
        if (decision.action === 'block') {
          return {
            action: 'block',
            hookName: decision.hookName || hook.name,
            category: decision.category ?? 'policy_violation',
            reason: decision.reason || config.blockMessage,
            statusCode:
              typeof decision.statusCode === 'number' &&
              decision.statusCode >= 400 &&
              decision.statusCode <= 599
                ? decision.statusCode
                : 400,
          };
        }
        if (decision.action === 'audit' && !audited) {
          audited = {
            ...decision,
            hookName: decision.hookName || hook.name,
          };
        }
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        console.warn(
          `[Flash Studio][Moderation] Hook "${hook.name}" failed (${config.failOpen ? 'fail-open' : 'fail-closed'}): ${errMsg}`,
        );
        if (!config.failOpen) {
          return {
            action: 'block',
            hookName: hook.name,
            category: 'moderation_unavailable',
            reason: 'Content moderation service is temporarily unavailable.',
            statusCode: 503,
          };
        }
      }
    }

    if (audited) {
      return {
        action: 'audit',
        hookName: audited.hookName,
        category: audited.category ?? 'policy_flagged',
        reason: audited.reason ?? null,
        statusCode: 200,
      };
    }

    return {
      action: 'allow',
      hookName: null,
      category: null,
      reason: null,
      statusCode: 200,
    };
  }
}

export function previewModeration(
  text: string,
  config: ModerationConfig,
): {
  action: ModerationAction;
  hookName: string | null;
  category: string | null;
  reason: string | null;
} {
  const decision = evaluateBuiltinRules(text, { ...config, enabled: true });
  if (!decision) {
    return {
      action: 'allow',
      hookName: null,
      category: null,
      reason: null,
    };
  }
  return {
    action: decision.action,
    hookName: decision.hookName,
    category: decision.category ?? null,
    reason: decision.reason ?? null,
  };
}

export const DEFAULT_MODERATION_PIPELINE = new ModerationPipeline();

export interface PreRequestModerationGateInput {
  pipeline?: ModerationPipeline;
  config: ModerationConfig;
  requestId: string;
  traceId: string;
  clientProtocol: ChannelProtocol;
  apiKeyId: string;
  ownerUserId: string | null;
  memberId: string | null;
  orgId: string | null;
  body: Record<string, unknown>;
  now: number;
  recordAudit?: (entry: {
    actorUserId?: string | null;
    action: string;
    targetType: string;
    targetId: string;
    details?: Record<string, unknown>;
    now?: number;
  }) => void;
  onBlocked?: (statusCode: number, reason: string) => void;
}

export interface PreRequestModerationGateResult {
  allowed: boolean;
  flagged: boolean;
  statusCode: number;
  reason: string;
  hookName: string | null;
  category: string | null;
}

export async function runPreRequestModerationGate(
  input: PreRequestModerationGateInput,
): Promise<PreRequestModerationGateResult> {
  const pipeline = input.pipeline ?? DEFAULT_MODERATION_PIPELINE;
  if (!pipeline.hasActiveEvaluators('pre_request', input.config)) {
    return {
      allowed: true,
      flagged: false,
      statusCode: 200,
      reason: '',
      hookName: null,
      category: null,
    };
  }
  const requestModel =
    typeof input.body.model === 'string' && input.body.model.trim()
      ? input.body.model.trim()
      : '';
  const text = extractModerationInputText(input.body, input.config.maxScanChars);
  const res = await pipeline.evaluate(
    {
      stage: 'pre_request',
      requestId: input.requestId,
      traceId: input.traceId,
      clientProtocol: input.clientProtocol,
      requestModel,
      apiKeyId: input.apiKeyId,
      ownerUserId: input.ownerUserId,
      memberId: input.memberId,
      orgId: input.orgId,
      isStream: input.body.stream === true,
      text,
      rawBody: input.body,
      now: input.now,
    },
    input.config,
  );

  if (res.action === 'block') {
    const reason = res.reason || input.config.blockMessage;
    input.recordAudit?.({
      actorUserId: input.ownerUserId,
      action: 'moderation_blocked',
      targetType: 'api_key',
      targetId: input.apiKeyId,
      details: {
        stage: 'pre_request',
        hookName: res.hookName,
        category: res.category,
        protocol: input.clientProtocol,
        model: requestModel,
        requestId: input.requestId,
      },
      now: input.now,
    });
    input.onBlocked?.(res.statusCode, reason);
    return {
      allowed: false,
      flagged: true,
      statusCode: res.statusCode,
      reason,
      hookName: res.hookName,
      category: res.category,
    };
  }

  if (res.action === 'audit') {
    input.recordAudit?.({
      actorUserId: input.ownerUserId,
      action: 'moderation_flagged',
      targetType: 'api_key',
      targetId: input.apiKeyId,
      details: {
        stage: 'pre_request',
        hookName: res.hookName,
        category: res.category,
        protocol: input.clientProtocol,
        model: requestModel,
        requestId: input.requestId,
      },
      now: input.now,
    });
    return {
      allowed: true,
      flagged: true,
      statusCode: 200,
      reason: res.reason ?? '',
      hookName: res.hookName,
      category: res.category,
    };
  }

  return {
    allowed: true,
    flagged: false,
    statusCode: 200,
    reason: '',
    hookName: null,
    category: null,
  };
}

