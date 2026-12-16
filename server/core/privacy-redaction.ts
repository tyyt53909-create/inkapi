import type { ChannelProtocol } from './presets.js';

export interface PrivacyRedactionConfig {
  enabled: boolean;
  restoreInResponse: boolean;
  skipSelfHosted: boolean;
  redactApiKeys: boolean;
  redactPrivateKeys: boolean;
  redactSecretsAndUrls: boolean;
  redactEmails: boolean;
  redactPhones: boolean;
  redactPrivateIps: boolean;
  customKeywords: string[];
}

export const DEFAULT_PRIVACY_REDACTION_CONFIG: PrivacyRedactionConfig = {
  enabled: false,
  restoreInResponse: true,
  skipSelfHosted: true,
  redactApiKeys: true,
  redactPrivateKeys: true,
  redactSecretsAndUrls: true,
  redactEmails: true,
  redactPhones: false,
  redactPrivateIps: false,
  customKeywords: [],
};

export type RedactionCategory =
  | 'PRIVKEY'
  | 'APIKEY'
  | 'SECRET'
  | 'EMAIL'
  | 'PHONE'
  | 'IP'
  | 'CUSTOM';

export interface RedactionMatchPreview {
  category: RedactionCategory;
  placeholder: string;
  maskedPreview: string;
  occurrences: number;
}

const PLACEHOLDER_PREFIX = '[[FS_PRIV_';
const PLACEHOLDER_RE = /\[\[FS_PRIV_[A-Z]+_\d+\]\]/g;
const MAX_PLACEHOLDER_LEN = 36;

// Keys in JSON payloads that carry structural/protocol metadata rather than user text
const SKIP_OBJECT_KEYS = new Set([
  'role',
  'type',
  'model',
  'id',
  'call_id',
  'tool_call_id',
  'tool_use_id',
  'mime_type',
  'media_type',
  'encoding',
  'finish_reason',
  'stop_reason',
  'object',
  'name',
  'format',
  'detail',
  'cache_control',
]);

// Regex rules ordered from longest / most specific to shortest to avoid partial overlap
const PEM_PRIVATE_KEY_RE =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]{16,8192}?-----END [A-Z0-9 ]*PRIVATE KEY-----/g;

// Well-known provider API keys, PATs, cloud keys, bearer JWTs
const API_KEY_PATTERNS: RegExp[] = [
  /\bsk-(?:proj-|ant-api\d*-|ant-oat\d*-|live-|test-|or-v1-|svcacct-)?[A-Za-z0-9_-]{20,160}\b/g,
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,120}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{24,140}\b/g,
  /\bglpat-[A-Za-z0-9_-]{18,80}\b/g,
  /\bAIza[0-9A-Za-z_-]{30,45}\b/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bxox[baprs]-[0-9A-Za-z-]{16,80}\b/g,
  /\b(?:eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{16,})\b/g,
];

// Connection strings with embedded credentials: postgres://user:pass@host, redis://:pass@host
// Uses greedy password match before `@host` so passwords containing `@` (e.g. P@ssw0rd!) are fully masked.
const CREDENTIAL_URL_RE =
  /\b((?:postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|redis|rediss|amqp|amqps|mssql|ftp|sftp|https?):\/\/[^/\s:@"'`]{0,80}:)([^\s"'`]{4,160})(@[^\s"'`@/?#]{2,160})/gi;

// Key-value secret assignments in .env / yaml / json / shell snippets
const ENV_SECRET_RE =
  /(\b(?:[A-Z0-9_]{0,24}(?:API_KEY|SECRET_KEY|ACCESS_KEY|PRIVATE_KEY|AUTH_TOKEN|ACCESS_TOKEN|REFRESH_TOKEN|PASSWORD|PASSWD|DB_PASS|CLIENT_SECRET|SIGNING_SECRET|WEBHOOK_SECRET))\b\s*[:=]\s*["']?)([^\s"'`,;]{8,160})(["']?)/gi;

const EMAIL_RE =
  /\b[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]{1,120}\.[A-Za-z]{2,16}\b/g;

// Mainland China mobile numbers & international E.164 numbers (+xx-xxxx...)
const PHONE_RE =
  /(?<![A-Za-z0-9_])(?:\+?86[-\s]?)?1[3-9]\d{9}(?![A-Za-z0-9_])|(?<![A-Za-z0-9_])\+[1-9]\d{1,2}[-\s]\d{3,4}[-\s]\d{4,6}(?![A-Za-z0-9_])/g;

// RFC1918 private IPv4 addresses
const PRIVATE_IP_RE =
  /\b(?:10\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)|192\.168\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)|172\.(?:1[6-9]|2\d|3[0-1])\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d))\b/g;

function maskPreview(secret: string): string {
  const clean = secret.replace(/\s+/g, ' ').trim();
  if (clean.length <= 6) return '***';
  if (clean.length <= 12) {
    return `${clean.slice(0, 2)}***${clean.slice(-2)}`;
  }
  return `${clean.slice(0, 4)}***${clean.slice(-4)}`;
}

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function normalizePrivacyRedactionConfig(
  raw?: Partial<PrivacyRedactionConfig> | null,
): PrivacyRedactionConfig {
  const keywords = Array.isArray(raw?.customKeywords)
    ? Array.from(
        new Set(
          raw.customKeywords
            .map((k) => (typeof k === 'string' ? k.trim() : ''))
            .filter((k) => k.length >= 2 && k.length <= 120),
        ),
      ).slice(0, 30)
    : DEFAULT_PRIVACY_REDACTION_CONFIG.customKeywords;

  return {
    enabled:
      typeof raw?.enabled === 'boolean'
        ? raw.enabled
        : DEFAULT_PRIVACY_REDACTION_CONFIG.enabled,
    restoreInResponse:
      typeof raw?.restoreInResponse === 'boolean'
        ? raw.restoreInResponse
        : DEFAULT_PRIVACY_REDACTION_CONFIG.restoreInResponse,
    skipSelfHosted:
      typeof raw?.skipSelfHosted === 'boolean'
        ? raw.skipSelfHosted
        : DEFAULT_PRIVACY_REDACTION_CONFIG.skipSelfHosted,
    redactApiKeys:
      typeof raw?.redactApiKeys === 'boolean'
        ? raw.redactApiKeys
        : DEFAULT_PRIVACY_REDACTION_CONFIG.redactApiKeys,
    redactPrivateKeys:
      typeof raw?.redactPrivateKeys === 'boolean'
        ? raw.redactPrivateKeys
        : DEFAULT_PRIVACY_REDACTION_CONFIG.redactPrivateKeys,
    redactSecretsAndUrls:
      typeof raw?.redactSecretsAndUrls === 'boolean'
        ? raw.redactSecretsAndUrls
        : DEFAULT_PRIVACY_REDACTION_CONFIG.redactSecretsAndUrls,
    redactEmails:
      typeof raw?.redactEmails === 'boolean'
        ? raw.redactEmails
        : DEFAULT_PRIVACY_REDACTION_CONFIG.redactEmails,
    redactPhones:
      typeof raw?.redactPhones === 'boolean'
        ? raw.redactPhones
        : DEFAULT_PRIVACY_REDACTION_CONFIG.redactPhones,
    redactPrivateIps:
      typeof raw?.redactPrivateIps === 'boolean'
        ? raw.redactPrivateIps
        : DEFAULT_PRIVACY_REDACTION_CONFIG.redactPrivateIps,
    customKeywords: keywords,
  };
}

/**
 * Per-request deterministic redaction table.
 * Maps each unique sensitive value to a stable placeholder `[[FS_PRIV_<CAT>_<N>]]`
 * and supports lossless restoration in both non-stream JSON and chunked SSE streams.
 */
export class PrivacyRedactionSession {
  private readonly config: PrivacyRedactionConfig;
  private readonly secretToPlaceholder = new Map<string, string>();
  private readonly placeholderToSecret = new Map<string, string>();
  private readonly placeholderCategory = new Map<string, RedactionCategory>();
  private readonly placeholderOccurrences = new Map<string, number>();
  private counter = 0;
  private totalReplacements = 0;

  constructor(config: PrivacyRedactionConfig) {
    this.config = config;
  }

  public get uniqueSecretCount(): number {
    return this.placeholderToSecret.size;
  }

  public get redactedCount(): number {
    return this.totalReplacements;
  }

  public get canRestore(): boolean {
    return (
      this.config.restoreInResponse && this.placeholderToSecret.size > 0
    );
  }

  private register(secret: string, category: RedactionCategory): string {
    if (!secret || secret.includes(PLACEHOLDER_PREFIX)) {
      return secret;
    }
    let placeholder = this.secretToPlaceholder.get(secret);
    if (!placeholder) {
      this.counter += 1;
      placeholder = `${PLACEHOLDER_PREFIX}${category}_${this.counter}]]`;
      this.secretToPlaceholder.set(secret, placeholder);
      this.placeholderToSecret.set(placeholder, secret);
      this.placeholderCategory.set(placeholder, category);
      this.placeholderOccurrences.set(placeholder, 0);
    }
    this.placeholderOccurrences.set(
      placeholder,
      (this.placeholderOccurrences.get(placeholder) ?? 0) + 1,
    );
    this.totalReplacements += 1;
    return placeholder;
  }

  public redactText(input: string): string {
    if (!input || input.length < 2) return input;
    // Skip huge data URIs (base64 images / audio)
    if (input.startsWith('data:') && input.includes(';base64,')) {
      return input;
    }

    let text = input;

    // 1. PEM Private Keys (multi-line blocks first)
    if (this.config.redactPrivateKeys && text.includes('PRIVATE KEY-----')) {
      text = text.replace(PEM_PRIVATE_KEY_RE, (match) =>
        this.register(match, 'PRIVKEY'),
      );
    }

    // 2. Custom keywords (sorted longest-first)
    if (this.config.customKeywords.length > 0) {
      const sorted = [...this.config.customKeywords].sort(
        (a, b) => b.length - a.length,
      );
      for (const kw of sorted) {
        if (!kw || !text.includes(kw)) continue;
        const re = new RegExp(escapeRegExp(kw), 'g');
        text = text.replace(re, (match) => this.register(match, 'CUSTOM'));
      }
    }

    // 3. Provider API keys / PATs / JWTs
    if (this.config.redactApiKeys) {
      for (const re of API_KEY_PATTERNS) {
        re.lastIndex = 0;
        text = text.replace(re, (match) => this.register(match, 'APIKEY'));
      }
    }

    // 4. Connection URLs with passwords & .env-style secret assignments
    if (this.config.redactSecretsAndUrls) {
      CREDENTIAL_URL_RE.lastIndex = 0;
      text = text.replace(
        CREDENTIAL_URL_RE,
        (_full, prefix: string, password: string, suffix: string) =>
          `${prefix}${this.register(password, 'SECRET')}${suffix}`,
      );

      ENV_SECRET_RE.lastIndex = 0;
      text = text.replace(
        ENV_SECRET_RE,
        (_full, prefix: string, secretVal: string, quote: string) => {
          // Avoid masking placeholders or obvious template vars like $API_KEY / ${SECRET}
          if (
            secretVal.startsWith('$') ||
            secretVal.startsWith('{{') ||
            secretVal.includes(PLACEHOLDER_PREFIX) ||
            /^(?:true|false|null|none|undefined|your[_-]|example|changeme)/i.test(
              secretVal,
            )
          ) {
            return _full;
          }
          return `${prefix}${this.register(secretVal, 'SECRET')}${quote}`;
        },
      );
    }

    // 5. Email addresses
    if (this.config.redactEmails && text.includes('@')) {
      EMAIL_RE.lastIndex = 0;
      text = text.replace(EMAIL_RE, (match) => this.register(match, 'EMAIL'));
    }

    // 6. Phone numbers
    if (this.config.redactPhones) {
      PHONE_RE.lastIndex = 0;
      text = text.replace(PHONE_RE, (match) => this.register(match, 'PHONE'));
    }

    // 7. RFC1918 Private IPs
    if (this.config.redactPrivateIps) {
      PRIVATE_IP_RE.lastIndex = 0;
      text = text.replace(PRIVATE_IP_RE, (match) => this.register(match, 'IP'));
    }

    return text;
  }

  /**
   * Deeply redacts string content inside a cloned request payload without
   * mutating the caller's object or corrupting protocol metadata keys.
   */
  public redactPayload<T>(payload: T): T {
    return this.walkRedact(payload, '') as T;
  }

  private walkRedact(value: unknown, keyName: string): unknown {
    if (typeof value === 'string') {
      if (SKIP_OBJECT_KEYS.has(keyName)) return value;
      return this.redactText(value);
    }
    if (Array.isArray(value)) {
      let changed = false;
      const next = value.map((item) => {
        const res = this.walkRedact(item, '');
        if (res !== item) changed = true;
        return res;
      });
      return changed ? next : value;
    }
    if (value && typeof value === 'object') {
      const obj = value as Record<string, unknown>;
      // Skip inline base64 binary media blocks (Anthropic image/document or Gemini inlineData)
      if (
        (obj.type === 'base64' && typeof obj.data === 'string') ||
        (typeof obj.mimeType === 'string' && typeof obj.data === 'string')
      ) {
        return value;
      }
      let changed = false;
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(obj)) {
        const res = this.walkRedact(v, k);
        if (res !== v) changed = true;
        out[k] = res;
      }
      return changed ? out : value;
    }
    return value;
  }

  public restoreText(text: string): string {
    if (!text || this.placeholderToSecret.size === 0 || !text.includes('[[')) {
      return text;
    }
    PLACEHOLDER_RE.lastIndex = 0;
    return text.replace(PLACEHOLDER_RE, (ph) => {
      return this.placeholderToSecret.get(ph) ?? ph;
    });
  }

  public restorePayload<T>(payload: T): T {
    if (!this.canRestore) return payload;
    return this.walkRestore(payload) as T;
  }

  private walkRestore(value: unknown): unknown {
    if (typeof value === 'string') {
      return this.restoreText(value);
    }
    if (Array.isArray(value)) {
      let changed = false;
      const next = value.map((item) => {
        const res = this.walkRestore(item);
        if (res !== item) changed = true;
        return res;
      });
      return changed ? next : value;
    }
    if (value && typeof value === 'object') {
      const obj = value as Record<string, unknown>;
      let changed = false;
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(obj)) {
        const res = this.walkRestore(v);
        if (res !== v) changed = true;
        out[k] = res;
      }
      return changed ? out : value;
    }
    return value;
  }

  public getMatchPreviews(): RedactionMatchPreview[] {
    const out: RedactionMatchPreview[] = [];
    for (const [placeholder, secret] of this.placeholderToSecret.entries()) {
      out.push({
        category: this.placeholderCategory.get(placeholder) ?? 'SECRET',
        placeholder,
        maskedPreview: maskPreview(secret),
        occurrences: this.placeholderOccurrences.get(placeholder) ?? 1,
      });
    }
    return out;
  }
}

/**
 * Computes the length of the longest trailing suffix of `text` that could be
 * the incomplete beginning of a `[[FS_PRIV_...]]` placeholder.
 * Returns 0 for normal text so streaming adds zero latency unless `[` appears.
 */
function trailingPlaceholderPrefixLen(text: string): number {
  const maxCheck = Math.min(text.length, MAX_PLACEHOLDER_LEN);
  const tailStart = text.length - maxCheck;
  const tail = text.slice(tailStart);
  const openIdx = tail.lastIndexOf('[');
  if (openIdx === -1) return 0;

  // Walk backwards if there is a `[[` right before `openIdx`
  const candidateIdx =
    openIdx > 0 && tail[openIdx - 1] === '[' ? openIdx - 1 : openIdx;
  const cand = tail.slice(candidateIdx);

  // If it already closed with `]]`, it's complete (not partial)
  if (cand.includes(']]')) return 0;

  if (cand.length <= PLACEHOLDER_PREFIX.length) {
    return PLACEHOLDER_PREFIX.startsWith(cand) ? cand.length : 0;
  }

  if (
    cand.startsWith(PLACEHOLDER_PREFIX) &&
    /^\[\[FS_PRIV_[A-Z0-9_]*\]?$/.test(cand)
  ) {
    return cand.length;
  }

  return 0;
}

class TextStreamRestorer {
  private pending = '';
  private readonly session: PrivacyRedactionSession;

  constructor(session: PrivacyRedactionSession) {
    this.session = session;
  }

  public push(delta: string): string {
    if (!delta) return '';
    const combined = this.pending + delta;
    const restored = this.session.restoreText(combined);
    const holdLen = trailingPlaceholderPrefixLen(restored);
    if (holdLen > 0) {
      this.pending = restored.slice(restored.length - holdLen);
      return restored.slice(0, restored.length - holdLen);
    }
    this.pending = '';
    return restored;
  }

  public flush(): string {
    if (!this.pending) return '';
    const out = this.session.restoreText(this.pending);
    this.pending = '';
    return out;
  }
}

/**
 * Protocol-aware SSE chunk restorer that handles placeholders split across
 * arbitrary delta chunks and safely re-serializes JSON events so restored
 * secrets containing quotes or newlines never break SSE JSON parsing.
 */
export class SsePrivacyRestorer {
  private readonly clientProtocol: ChannelProtocol;
  private readonly session: PrivacyRedactionSession;
  private readonly channelRestorers = new Map<string, TextStreamRestorer>();
  private lineBuffer = '';
  private lastOpenAiTemplate: Record<string, unknown> | null = null;
  private lastAnthropicIndex = 0;

  constructor(
    clientProtocol: ChannelProtocol,
    session: PrivacyRedactionSession,
  ) {
    this.clientProtocol = clientProtocol;
    this.session = session;
  }

  private getRestorer(key: string): TextStreamRestorer {
    let r = this.channelRestorers.get(key);
    if (!r) {
      r = new TextStreamRestorer(this.session);
      this.channelRestorers.set(key, r);
    }
    return r;
  }

  public push(chunkText: string): string {
    if (!chunkText) return '';
    this.lineBuffer += chunkText;
    let output = '';

    // Process complete SSE lines preserving exact line endings
    let nlIdx = this.lineBuffer.indexOf('\n');
    while (nlIdx !== -1) {
      const rawLine = this.lineBuffer.slice(0, nlIdx + 1);
      this.lineBuffer = this.lineBuffer.slice(nlIdx + 1);
      output += this.processLine(rawLine);
      nlIdx = this.lineBuffer.indexOf('\n');
    }

    return output;
  }

  public finish(): string {
    let output = '';
    if (this.lineBuffer) {
      output += this.processLine(this.lineBuffer);
      this.lineBuffer = '';
    }
    output += this.flushHeldTextEvents();
    return output;
  }

  private processLine(rawLine: string): string {
    const trimmed = rawLine.trim();
    if (!trimmed.startsWith('data:')) {
      return rawLine;
    }
    const payloadStr = trimmed.slice(5).trim();
    if (!payloadStr) return rawLine;

    // Before emitting [DONE], flush any pending buffered suffix
    if (payloadStr === '[DONE]') {
      return this.flushHeldTextEvents() + rawLine;
    }

    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(payloadStr) as Record<string, unknown>;
    } catch {
      return rawLine;
    }

    const lineEnding = rawLine.endsWith('\r\n')
      ? '\r\n'
      : rawLine.endsWith('\n')
        ? '\n'
        : '';

    if (this.clientProtocol === 'openai-chat') {
      return this.processOpenAiChatEvent(parsed, rawLine, lineEnding);
    }
    if (this.clientProtocol === 'anthropic') {
      return this.processAnthropicEvent(parsed, rawLine, lineEnding);
    }
    if (this.clientProtocol === 'openai-responses') {
      return this.processOpenAiResponsesEvent(parsed, rawLine, lineEnding);
    }
    return this.processGeminiEvent(parsed, rawLine, lineEnding);
  }

  private processOpenAiChatEvent(
    parsed: Record<string, unknown>,
    rawLine: string,
    lineEnding: string,
  ): string {
    const choices = parsed.choices;
    if (!Array.isArray(choices) || choices.length === 0) {
      return rawLine;
    }
    this.lastOpenAiTemplate = {
      id: parsed.id ?? 'chatcmpl-restored',
      object: parsed.object ?? 'chat.completion.chunk',
      created: parsed.created ?? Math.floor(Date.now() / 1000),
      model: parsed.model ?? '',
    };

    let mutated = false;
    for (let i = 0; i < choices.length; i += 1) {
      const choice = choices[i] as Record<string, unknown> | null;
      if (!choice || typeof choice !== 'object') continue;
      const delta = choice.delta as Record<string, unknown> | undefined;
      const isFinishing = Boolean(choice.finish_reason);

      if (delta && typeof delta === 'object') {
        if (typeof delta.content === 'string') {
          const next = this.getRestorer(`c:${i}`).push(delta.content);
          if (next !== delta.content) {
            delta.content = next;
            mutated = true;
          }
        }
        if (typeof delta.reasoning_content === 'string') {
          const next = this.getRestorer(`r:${i}`).push(delta.reasoning_content);
          if (next !== delta.reasoning_content) {
            delta.reasoning_content = next;
            mutated = true;
          }
        }
        if (Array.isArray(delta.tool_calls)) {
          for (const tc of delta.tool_calls as Array<Record<string, unknown>>) {
            const fn = tc?.function as Record<string, unknown> | undefined;
            if (fn && typeof fn.arguments === 'string') {
              const tcIdx = Number(tc.index ?? 0);
              const next = this.getRestorer(`tc:${i}:${tcIdx}`).push(
                fn.arguments,
              );
              if (next !== fn.arguments) {
                fn.arguments = next;
                mutated = true;
              }
            }
          }
        }
      }

      if (isFinishing) {
        const flushedContent = this.getRestorer(`c:${i}`).flush();
        if (flushedContent) {
          const targetDelta =
            delta && typeof delta === 'object' ? delta : {};
          targetDelta.content =
            (typeof targetDelta.content === 'string'
              ? targetDelta.content
              : '') + flushedContent;
          choice.delta = targetDelta;
          mutated = true;
        }
        const flushedReasoning = this.getRestorer(`r:${i}`).flush();
        if (flushedReasoning) {
          const targetDelta =
            delta && typeof delta === 'object' ? delta : {};
          targetDelta.reasoning_content =
            (typeof targetDelta.reasoning_content === 'string'
              ? targetDelta.reasoning_content
              : '') + flushedReasoning;
          choice.delta = targetDelta;
          mutated = true;
        }
      }
    }

    return mutated ? `data: ${JSON.stringify(parsed)}${lineEnding}` : rawLine;
  }

  private processAnthropicEvent(
    parsed: Record<string, unknown>,
    rawLine: string,
    lineEnding: string,
  ): string {
    const type = parsed.type;
    if (type === 'content_block_delta') {
      const idx = Number(parsed.index ?? 0);
      this.lastAnthropicIndex = idx;
      const delta = parsed.delta as Record<string, unknown> | undefined;
      if (!delta || typeof delta !== 'object') return rawLine;
      let mutated = false;
      if (typeof delta.text === 'string') {
        const next = this.getRestorer(`a:text:${idx}`).push(delta.text);
        if (next !== delta.text) {
          delta.text = next;
          mutated = true;
        }
      }
      if (typeof delta.thinking === 'string') {
        const next = this.getRestorer(`a:think:${idx}`).push(delta.thinking);
        if (next !== delta.thinking) {
          delta.thinking = next;
          mutated = true;
        }
      }
      if (typeof delta.partial_json === 'string') {
        const next = this.getRestorer(`a:json:${idx}`).push(delta.partial_json);
        if (next !== delta.partial_json) {
          delta.partial_json = next;
          mutated = true;
        }
      }
      return mutated ? `data: ${JSON.stringify(parsed)}${lineEnding}` : rawLine;
    }

    if (type === 'content_block_stop') {
      const idx = Number(parsed.index ?? this.lastAnthropicIndex);
      let prefix = '';
      const flushText = this.getRestorer(`a:text:${idx}`).flush();
      if (flushText) {
        prefix += `event: content_block_delta\ndata: ${JSON.stringify({
          type: 'content_block_delta',
          index: idx,
          delta: { type: 'text_delta', text: flushText },
        })}\n\n`;
      }
      const flushThink = this.getRestorer(`a:think:${idx}`).flush();
      if (flushThink) {
        prefix += `event: content_block_delta\ndata: ${JSON.stringify({
          type: 'content_block_delta',
          index: idx,
          delta: { type: 'thinking_delta', thinking: flushThink },
        })}\n\n`;
      }
      const flushJson = this.getRestorer(`a:json:${idx}`).flush();
      if (flushJson) {
        prefix += `event: content_block_delta\ndata: ${JSON.stringify({
          type: 'content_block_delta',
          index: idx,
          delta: { type: 'input_json_delta', partial_json: flushJson },
        })}\n\n`;
      }
      return prefix + rawLine;
    }

    return rawLine;
  }

  private processOpenAiResponsesEvent(
    parsed: Record<string, unknown>,
    rawLine: string,
    lineEnding: string,
  ): string {
    const type = String(parsed.type ?? '');
    if (type.endsWith('.delta') && typeof parsed.delta === 'string') {
      const next = this.getRestorer(`resp:${type}`).push(parsed.delta);
      if (next !== parsed.delta) {
        parsed.delta = next;
        return `data: ${JSON.stringify(parsed)}${lineEnding}`;
      }
      return rawLine;
    }
    if (type.endsWith('.done')) {
      const restored = this.session.restorePayload(parsed);
      return restored !== parsed
        ? `data: ${JSON.stringify(restored)}${lineEnding}`
        : rawLine;
    }
    return rawLine;
  }

  private processGeminiEvent(
    parsed: Record<string, unknown>,
    rawLine: string,
    lineEnding: string,
  ): string {
    const candidates = parsed.candidates;
    if (!Array.isArray(candidates)) return rawLine;
    let mutated = false;
    for (let i = 0; i < candidates.length; i += 1) {
      const cand = candidates[i] as Record<string, unknown> | null;
      const content = cand?.content as Record<string, unknown> | undefined;
      const parts = content?.parts;
      if (!Array.isArray(parts)) continue;
      for (let p = 0; p < parts.length; p += 1) {
        const part = parts[p] as Record<string, unknown> | null;
        if (part && typeof part.text === 'string') {
          const next = this.getRestorer(`gem:${i}:${p}`).push(part.text);
          if (next !== part.text) {
            part.text = next;
            mutated = true;
          }
        }
      }
      if (cand?.finishReason) {
        const tail = this.getRestorer(`gem:${i}:0`).flush();
        if (tail && parts.length > 0 && typeof (parts[0] as Record<string, unknown>).text === 'string') {
          (parts[0] as Record<string, unknown>).text =
            String((parts[0] as Record<string, unknown>).text) + tail;
          mutated = true;
        }
      }
    }
    return mutated ? `data: ${JSON.stringify(parsed)}${lineEnding}` : rawLine;
  }

  private flushHeldTextEvents(): string {
    let out = '';
    for (const [key, restorer] of this.channelRestorers.entries()) {
      const tail = restorer.flush();
      if (!tail) continue;
      if (this.clientProtocol === 'openai-chat' && key.startsWith('c:')) {
        const base = this.lastOpenAiTemplate ?? {
          id: 'chatcmpl-restored',
          object: 'chat.completion.chunk',
          created: Math.floor(Date.now() / 1000),
          model: '',
        };
        out += `data: ${JSON.stringify({
          ...base,
          choices: [{ index: 0, delta: { content: tail }, finish_reason: null }],
        })}\n\n`;
      } else if (
        this.clientProtocol === 'anthropic' &&
        key.startsWith('a:text:')
      ) {
        out += `event: content_block_delta\ndata: ${JSON.stringify({
          type: 'content_block_delta',
          index: this.lastAnthropicIndex,
          delta: { type: 'text_delta', text: tail },
        })}\n\n`;
      } else if (this.clientProtocol === 'openai-responses') {
        out += `data: ${JSON.stringify({
          type: 'response.output_text.delta',
          delta: tail,
        })}\n\n`;
      } else if (this.clientProtocol === 'gemini') {
        out += `data: ${JSON.stringify({
          candidates: [
            { content: { role: 'model', parts: [{ text: tail }] } },
          ],
        })}\n\n`;
      }
    }
    return out;
  }
}

export function previewPrivacyRedaction(
  text: string,
  configInput?: Partial<PrivacyRedactionConfig> | null,
): {
  redactedText: string;
  restoredText: string;
  redactedCount: number;
  uniqueSecretCount: number;
  matches: RedactionMatchPreview[];
} {
  const config = normalizePrivacyRedactionConfig({
    ...configInput,
    enabled: true,
  });
  const session = new PrivacyRedactionSession(config);
  const redactedText = session.redactText(text);
  const restoredText = config.restoreInResponse
    ? session.restoreText(redactedText)
    : redactedText;
  return {
    redactedText,
    restoredText,
    redactedCount: session.redactedCount,
    uniqueSecretCount: session.uniqueSecretCount,
    matches: session.getMatchPreviews(),
  };
}
