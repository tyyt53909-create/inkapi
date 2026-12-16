import { countTokens as countO200kTokens } from 'gpt-tokenizer/encoding/o200k_base';
import { countTokens as countCl100kTokens } from 'gpt-tokenizer/encoding/cl100k_base';
import type { ChannelProtocol } from './presets.js';

export type TokenizerEncoding = 'o200k_base' | 'cl100k_base';

export interface ModelTokenizerProfile {
  encoding: TokenizerEncoding;
  calibrationFactor: number;
}

const SAMPLE_THRESHOLD_CHARS = 65_536;
const HEAD_SAMPLE_CHARS = 32_768;
const TAIL_SAMPLE_CHARS = 16_384;
const STREAM_FLUSH_CHARS = 4_096;
const LARGE_BASE64_CHAR_THRESHOLD = 4_096;
const FIXED_IMAGE_TOKENS = 256;
const BASE64_HEAD_RE = /^[A-Za-z0-9+/=_-]+$/;
const MAX_INPUT_NODES = 6_000;
const PER_MESSAGE_OVERHEAD_TOKENS = 4;

export function resolveModelTokenizerProfile(
  model?: string | null,
): ModelTokenizerProfile {
  const m = (model ?? '').trim().toLowerCase();
  if (!m) {
    return { encoding: 'o200k_base', calibrationFactor: 1.0 };
  }
  if (m.includes('claude') || m.includes('anthropic')) {
    return { encoding: 'o200k_base', calibrationFactor: 1.08 };
  }
  if (m.includes('deepseek')) {
    return { encoding: 'o200k_base', calibrationFactor: 1.03 };
  }
  if (m.includes('qwen')) {
    return { encoding: 'o200k_base', calibrationFactor: 0.98 };
  }
  if (m.includes('gemini')) {
    return { encoding: 'o200k_base', calibrationFactor: 1.02 };
  }
  if (
    m.includes('gpt-3.5') ||
    (m.includes('gpt-4') && !m.includes('gpt-4o') && !m.includes('gpt-4.1'))
  ) {
    return { encoding: 'cl100k_base', calibrationFactor: 1.0 };
  }
  return { encoding: 'o200k_base', calibrationFactor: 1.0 };
}

function encodeRawCount(text: string, encoding: TokenizerEncoding): number {
  if (!text) return 0;
  try {
    return encoding === 'cl100k_base'
      ? countCl100kTokens(text)
      : countO200kTokens(text);
  } catch {
    return Math.max(1, Math.ceil(text.length / 3));
  }
}

/**
 * Counts tokens in arbitrary text with a strict event-loop guardrail:
 * - Texts up to 64 KB are counted with exact pure-JS BPE.
 * - Larger texts run exact BPE on the first 32 KB + last 16 KB and linearly
 *   extrapolate the middle slice using the measured local token density.
 */
export function countTextTokensRaw(
  text: string,
  encoding: TokenizerEncoding = 'o200k_base',
): number {
  if (!text) return 0;
  const len = text.length;
  if (len <= SAMPLE_THRESHOLD_CHARS) {
    return encodeRawCount(text, encoding);
  }
  const head = text.slice(0, HEAD_SAMPLE_CHARS);
  const tail = text.slice(len - TAIL_SAMPLE_CHARS);
  const sampledChars = HEAD_SAMPLE_CHARS + TAIL_SAMPLE_CHARS;
  const sampledTokens =
    encodeRawCount(head, encoding) + encodeRawCount(tail, encoding);
  const middleChars = len - sampledChars;
  const density = sampledTokens / sampledChars;
  return Math.max(1, Math.round(sampledTokens + middleChars * density));
}

export function countTextTokens(text: string, model?: string | null): number {
  if (!text) return 0;
  const profile = resolveModelTokenizerProfile(model);
  const raw = countTextTokensRaw(text, profile.encoding);
  if (raw <= 0) return 0;
  return Math.max(1, Math.round(raw * profile.calibrationFactor));
}

function isLikelyLargeBase64Payload(value: string, keyHint: string): boolean {
  if (value.length <= LARGE_BASE64_CHAR_THRESHOLD) return false;
  if (value.startsWith('data:')) return true;
  if (keyHint === 'data' || keyHint === 'b64_json') return true;
  // Real Base64 streams may wrap with CR/LF but do not contain normal word spaces/tabs
  const rawHead = value.slice(0, 256);
  if (/[ \t]/.test(rawHead)) return false;
  const sample = rawHead.replace(/[\r\n]+/g, '');
  return sample.length >= 128 && BASE64_HEAD_RE.test(sample);
}

interface InputWalkState {
  chunks: string[];
  totalChars: number;
  fixedTokens: number;
  visitedNodes: number;
  seen: WeakSet<object>;
}

const MAX_COLLECTED_INPUT_CHARS = 2 * 1024 * 1024; // 2 MB char budget for extraction

function pushTextChunk(state: InputWalkState, text: string): void {
  if (!text) return;
  if (state.totalChars < MAX_COLLECTED_INPUT_CHARS) {
    const remaining = MAX_COLLECTED_INPUT_CHARS - state.totalChars;
    if (text.length <= remaining) {
      state.chunks.push(text);
    } else {
      state.chunks.push(text.slice(0, remaining));
    }
  }
  state.totalChars += text.length;
}

function walkInputValue(
  value: unknown,
  keyHint: string,
  state: InputWalkState,
  includeObjectKeys: boolean,
  depth: number,
): void {
  if (
    value === null ||
    value === undefined ||
    depth > 32 ||
    state.visitedNodes >= MAX_INPUT_NODES
  ) {
    return;
  }
  state.visitedNodes += 1;
  if (typeof value === 'string') {
    if (isLikelyLargeBase64Payload(value, keyHint)) {
      state.fixedTokens += FIXED_IMAGE_TOKENS;
    } else {
      pushTextChunk(state, value);
    }
    return;
  }
  if (typeof value === 'number' || typeof value === 'boolean') {
    pushTextChunk(state, String(value));
    return;
  }
  if (typeof value === 'object') {
    if (state.seen.has(value)) return;
    state.seen.add(value);
    if (Array.isArray(value)) {
      for (const item of value) {
        if (state.visitedNodes >= MAX_INPUT_NODES) break;
        walkInputValue(item, keyHint, state, includeObjectKeys, depth + 1);
      }
      return;
    }
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (state.visitedNodes >= MAX_INPUT_NODES) break;
      if (includeObjectKeys) {
        pushTextChunk(state, `${k}: `);
      }
      walkInputValue(v, k, state, includeObjectKeys, depth + 1);
    }
  }
}

export function countRequestInputTokens(
  body: Record<string, unknown>,
  model?: string | null,
): number {
  if (!body || typeof body !== 'object') return 0;
  const resolvedModel =
    model ?? (typeof body.model === 'string' ? body.model : undefined);
  const profile = resolveModelTokenizerProfile(resolvedModel);

  const state: InputWalkState = {
    chunks: [],
    totalChars: 0,
    fixedTokens: 0,
    visitedNodes: 0,
    seen: new WeakSet<object>(),
  };
  state.seen.add(body);

  let messageOverhead = 0;
  if (body.system !== undefined) {
    messageOverhead += PER_MESSAGE_OVERHEAD_TOKENS;
    walkInputValue(body.system, 'system', state, false, 0);
  }
  if (body.instructions !== undefined) {
    messageOverhead += PER_MESSAGE_OVERHEAD_TOKENS;
    walkInputValue(body.instructions, 'instructions', state, false, 0);
  }
  if (body.systemInstruction !== undefined) {
    messageOverhead += PER_MESSAGE_OVERHEAD_TOKENS;
    walkInputValue(body.systemInstruction, 'systemInstruction', state, false, 0);
  }
  if (body.system_instruction !== undefined) {
    messageOverhead += PER_MESSAGE_OVERHEAD_TOKENS;
    walkInputValue(
      body.system_instruction,
      'system_instruction',
      state,
      false,
      0,
    );
  }
  if (body.messages !== undefined) {
    if (Array.isArray(body.messages)) {
      messageOverhead += body.messages.length * PER_MESSAGE_OVERHEAD_TOKENS;
    }
    walkInputValue(body.messages, 'messages', state, false, 0);
  }
  if (body.contents !== undefined) {
    if (Array.isArray(body.contents)) {
      messageOverhead += body.contents.length * PER_MESSAGE_OVERHEAD_TOKENS;
    } else {
      messageOverhead += PER_MESSAGE_OVERHEAD_TOKENS;
    }
    walkInputValue(body.contents, 'contents', state, false, 0);
  }
  if (body.input !== undefined) {
    if (Array.isArray(body.input)) {
      messageOverhead += body.input.length * PER_MESSAGE_OVERHEAD_TOKENS;
    } else {
      messageOverhead += PER_MESSAGE_OVERHEAD_TOKENS;
    }
    walkInputValue(body.input, 'input', state, false, 0);
  }
  if (body.tools !== undefined) {
    walkInputValue(body.tools, 'tools', state, true, 0);
  }

  let textTokens = 0;
  if (state.chunks.length > 0) {
    const joined = state.chunks.join('\n');
    const collectedRaw = countTextTokensRaw(joined, profile.encoding);
    if (state.totalChars > joined.length && joined.length > 0) {
      textTokens = Math.round(collectedRaw * (state.totalChars / joined.length));
    } else {
      textTokens = collectedRaw;
    }
  }

  const total =
    Math.round(textTokens * profile.calibrationFactor) +
    state.fixedTokens +
    (textTokens > 0 || state.fixedTokens > 0 ? messageOverhead : 0);
  return Math.max(0, total);
}

export function extractResponseOutputText(
  protocol: ChannelProtocol,
  payload: unknown,
): string {
  if (!payload || typeof payload !== 'object') return '';
  const obj = payload as Record<string, unknown>;
  const parts: string[] = [];

  if (protocol === 'gemini') {
    if (Array.isArray(obj.candidates)) {
      for (const rawCand of obj.candidates) {
        if (!rawCand || typeof rawCand !== 'object') continue;
        const content = (rawCand as Record<string, unknown>).content as
          | Record<string, unknown>
          | undefined;
        const cParts = content?.parts;
        if (!Array.isArray(cParts)) continue;
        for (const rawPart of cParts) {
          if (!rawPart || typeof rawPart !== 'object') continue;
          const p = rawPart as Record<string, unknown>;
          if (typeof p.text === 'string') parts.push(p.text);
          const fc = (p.functionCall ?? p.function_call) as
            | Record<string, unknown>
            | undefined;
          if (fc && typeof fc === 'object') {
            if (typeof fc.name === 'string') parts.push(fc.name);
            if (typeof fc.args === 'string') {
              parts.push(fc.args);
            } else if (fc.args !== undefined) {
              try {
                parts.push(JSON.stringify(fc.args));
              } catch {
                // Ignore non-serializable args
              }
            }
          }
        }
      }
    }
    return parts.join('');
  }

  if (protocol === 'anthropic') {
    if (typeof obj.content === 'string') {
      parts.push(obj.content);
    } else if (Array.isArray(obj.content)) {
      for (const raw of obj.content) {
        if (typeof raw === 'string') {
          parts.push(raw);
          continue;
        }
        if (!raw || typeof raw !== 'object') continue;
        const block = raw as Record<string, unknown>;
        if (typeof block.text === 'string') parts.push(block.text);
        if (typeof block.thinking === 'string') parts.push(block.thinking);
        if (block.type === 'tool_use') {
          if (typeof block.name === 'string') parts.push(block.name);
          if (typeof block.input === 'string') {
            parts.push(block.input);
          } else if (block.input !== undefined) {
            try {
              parts.push(JSON.stringify(block.input));
            } catch {
              // Ignore non-serializable input
            }
          }
        }
      }
    }
    return parts.join('');
  }

  if (protocol === 'openai-responses') {
    if (Array.isArray(obj.output)) {
      for (const rawItem of obj.output) {
        if (!rawItem || typeof rawItem !== 'object') continue;
        const item = rawItem as Record<string, unknown>;
        if (Array.isArray(item.content)) {
          for (const part of item.content) {
            if (typeof part === 'string') {
              parts.push(part);
            } else if (part && typeof part === 'object') {
              const p = part as Record<string, unknown>;
              if (typeof p.text === 'string') parts.push(p.text);
              if (typeof p.refusal === 'string') parts.push(p.refusal);
            }
          }
        }
        if (Array.isArray(item.summary)) {
          for (const part of item.summary) {
            if (part && typeof part === 'object') {
              const p = part as Record<string, unknown>;
              if (typeof p.text === 'string') parts.push(p.text);
            }
          }
        }
        if (typeof item.text === 'string') parts.push(item.text);
        if (item.type === 'function_call') {
          if (typeof item.name === 'string') parts.push(item.name);
          if (typeof item.arguments === 'string') {
            parts.push(item.arguments);
          } else if (item.arguments !== undefined) {
            try {
              parts.push(JSON.stringify(item.arguments));
            } catch {
              // Ignore non-serializable arguments
            }
          }
        }
      }
    }
    if (parts.length === 0 && typeof obj.output_text === 'string') {
      parts.push(obj.output_text);
    }
    return parts.join('');
  }

  // OpenAI Chat Completions
  if (Array.isArray(obj.choices)) {
    for (const rawChoice of obj.choices) {
      if (!rawChoice || typeof rawChoice !== 'object') continue;
      const choice = rawChoice as Record<string, unknown>;
      const msg = (choice.message ?? choice.delta) as
        | Record<string, unknown>
        | undefined;
      if (msg && typeof msg === 'object') {
        if (typeof msg.content === 'string') {
          parts.push(msg.content);
        } else if (Array.isArray(msg.content)) {
          for (const part of msg.content) {
            if (typeof part === 'string') {
              parts.push(part);
            } else if (part && typeof part === 'object') {
              const p = part as Record<string, unknown>;
              if (typeof p.text === 'string') parts.push(p.text);
            }
          }
        }
        if (typeof msg.reasoning_content === 'string') {
          parts.push(msg.reasoning_content);
        }
        if (typeof msg.reasoning === 'string') {
          parts.push(msg.reasoning);
        }
        if (typeof msg.refusal === 'string') {
          parts.push(msg.refusal);
        }
        if (Array.isArray(msg.tool_calls)) {
          for (const rawTc of msg.tool_calls) {
            if (!rawTc || typeof rawTc !== 'object') continue;
            const fn = (rawTc as Record<string, unknown>).function as
              | Record<string, unknown>
              | undefined;
            if (fn && typeof fn === 'object') {
              if (typeof fn.name === 'string') parts.push(fn.name);
              if (typeof fn.arguments === 'string') parts.push(fn.arguments);
            }
          }
        }
        if (msg.function_call && typeof msg.function_call === 'object') {
          const fc = msg.function_call as Record<string, unknown>;
          if (typeof fc.name === 'string') parts.push(fc.name);
          if (typeof fc.arguments === 'string') parts.push(fc.arguments);
        }
      } else if (typeof choice.text === 'string') {
        parts.push(choice.text);
      }
    }
  }
  return parts.join('');
}

export function countResponseOutputTokens(
  protocol: ChannelProtocol,
  payload: unknown,
  model?: string | null,
): number {
  const text = extractResponseOutputText(protocol, payload);
  if (!text) return 0;
  return countTextTokens(text, model);
}

/**
 * Privacy-preserving streaming output token counter:
 * buffers at most ~4 KB of incremental text, runs BPE, accumulates the count,
 * and immediately discards the raw text (zero conversation content retention).
 */
export class StreamingTokenCounter {
  private readonly profile: ModelTokenizerProfile;
  private buffer = '';
  private accumulatedRawTokens = 0;
  private observedChars = 0;

  constructor(model?: string | null) {
    this.profile = resolveModelTokenizerProfile(model);
  }

  public push(text: string): void {
    if (!text) return;
    this.observedChars += text.length;
    this.buffer += text;
    if (this.buffer.length >= STREAM_FLUSH_CHARS) {
      this.accumulatedRawTokens += countTextTokensRaw(
        this.buffer,
        this.profile.encoding,
      );
      this.buffer = '';
    }
  }

  public getObservedChars(): number {
    return this.observedChars;
  }

  public getTokens(): number {
    if (this.buffer.length > 0) {
      this.accumulatedRawTokens += countTextTokensRaw(
        this.buffer,
        this.profile.encoding,
      );
      this.buffer = '';
    }
    if (this.accumulatedRawTokens <= 0) return 0;
    return Math.max(
      1,
      Math.round(this.accumulatedRawTokens * this.profile.calibrationFactor),
    );
  }
}
