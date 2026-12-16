import type { ChannelProtocol } from '../../core/presets.js';

export interface NormalizedUsage {
  inputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
  reasoningTokens?: number;
}

export function emptyUsage(): NormalizedUsage {
  return {
    inputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    outputTokens: 0,
    reasoningTokens: 0,
  };
}

export function extractUsageFromPayload(
  protocol: ChannelProtocol,
  payload: unknown,
): NormalizedUsage | null {
  if (!payload || typeof payload !== 'object') return null;
  const obj = payload as Record<string, unknown>;

  if (protocol === 'gemini') {
    const meta = (obj.usageMetadata ?? obj.usage_metadata) as
      | Record<string, unknown>
      | undefined;
    if (!meta || typeof meta !== 'object') return null;
    const inputTokens =
      Number(meta.promptTokenCount ?? meta.prompt_token_count ?? 0) || 0;
    const candidatesTokens =
      Number(meta.candidatesTokenCount ?? meta.candidates_token_count ?? 0) ||
      0;
    const thoughtsTokens =
      Number(meta.thoughtsTokenCount ?? meta.thoughts_token_count ?? 0) || 0;
    const cacheRead =
      Number(
        meta.cachedContentTokenCount ?? meta.cached_content_token_count ?? 0,
      ) || 0;
    return {
      inputTokens,
      cacheReadTokens: Math.min(cacheRead, inputTokens || cacheRead),
      cacheWriteTokens: 0,
      outputTokens: candidatesTokens + thoughtsTokens,
      reasoningTokens: thoughtsTokens,
    };
  }

  const usage =
    (obj.usage as Record<string, unknown> | undefined) ??
    ((obj.message as Record<string, unknown> | undefined)?.usage as
      | Record<string, unknown>
      | undefined) ??
    ((obj.response as Record<string, unknown> | undefined)?.usage as
      | Record<string, unknown>
      | undefined);

  if (protocol === 'openai-rerank') {
    const meta = obj.meta as Record<string, unknown> | undefined;
    const billed = meta?.billed_units as Record<string, unknown> | undefined;
    const tokens = meta?.tokens as Record<string, unknown> | undefined;
    const promptTokens =
      Number(
        usage?.prompt_tokens ??
          usage?.input_tokens ??
          usage?.total_tokens ??
          tokens?.input_tokens ??
          billed?.input_tokens ??
          0,
      ) || 0;
    if (promptTokens <= 0 && !usage) return null;
    return {
      inputTokens: promptTokens,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 0,
      reasoningTokens: 0,
    };
  }

  if (!usage || typeof usage !== 'object') return null;

  if (
    protocol === 'openai-embeddings' ||
    protocol === 'openai-images' ||
    protocol === 'openai-audio-speech' ||
    protocol === 'openai-audio-transcriptions'
  ) {
    const promptTokens =
      Number(
        usage.prompt_tokens ?? usage.input_tokens ?? usage.total_tokens ?? 0,
      ) || 0;
    const outputTokens =
      protocol === 'openai-images' ||
      protocol === 'openai-audio-speech' ||
      protocol === 'openai-audio-transcriptions'
        ? Number(usage.output_tokens ?? usage.completion_tokens ?? 0) || 0
        : 0;
    return {
      inputTokens: promptTokens,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      outputTokens,
      reasoningTokens: 0,
    };
  }

  if (protocol === 'anthropic') {
    const baseInput = Number(usage.input_tokens ?? 0) || 0;
    const cacheRead =
      Number(
        usage.cache_read_input_tokens ??
          usage.cache_read_tokens ??
          usage.cached_tokens ??
          0,
      ) || 0;
    const cacheWrite =
      Number(
        usage.cache_creation_input_tokens ?? usage.cache_write_tokens ?? 0,
      ) || 0;
    const output = Number(usage.output_tokens ?? 0) || 0;
    const totalInput = baseInput + cacheRead + cacheWrite;
    return {
      inputTokens: totalInput,
      cacheReadTokens: cacheRead,
      cacheWriteTokens: cacheWrite,
      outputTokens: output,
    };
  }

  const promptTokens =
    Number(usage.prompt_tokens ?? usage.input_tokens ?? 0) || 0;
  const outputTokens =
    Number(usage.completion_tokens ?? usage.output_tokens ?? 0) || 0;
  const promptDetails = (usage.prompt_tokens_details ??
    usage.input_tokens_details) as Record<string, unknown> | undefined;
  const cacheRead =
    Number(
      usage.prompt_cache_hit_tokens ??
        promptDetails?.cached_tokens ??
        usage.cache_read_tokens ??
        usage.cached_tokens ??
        0,
    ) || 0;

  const completionDetails = (usage.completion_tokens_details ??
    usage.output_tokens_details) as Record<string, unknown> | undefined;
  const reasoningTokens = Number(completionDetails?.reasoning_tokens ?? 0) || 0;

  return {
    inputTokens: promptTokens,
    cacheReadTokens: Math.min(cacheRead, promptTokens || cacheRead),
    cacheWriteTokens: 0,
    outputTokens,
    reasoningTokens,
  };
}

export function mergeUsage(
  base: NormalizedUsage,
  incoming: NormalizedUsage | null,
): NormalizedUsage {
  if (!incoming) return base;
  return {
    inputTokens: Math.max(base.inputTokens, incoming.inputTokens),
    cacheReadTokens: Math.max(base.cacheReadTokens, incoming.cacheReadTokens),
    cacheWriteTokens: Math.max(
      base.cacheWriteTokens,
      incoming.cacheWriteTokens,
    ),
    outputTokens: Math.max(base.outputTokens, incoming.outputTokens),
    reasoningTokens: Math.max(
      base.reasoningTokens ?? 0,
      incoming.reasoningTokens ?? 0,
    ),
  };
}

const LARGE_BASE64_CHAR_THRESHOLD = 4096;
const FIXED_IMAGE_FALLBACK_TOKENS = 256;
const BASE64_HEAD_RE = /^[A-Za-z0-9+/=_-]+$/;
const MAX_INPUT_ESTIMATE_NODES = 4000;

export const MAX_SSE_BUFFER_CHARS = 2 * 1024 * 1024;

export function formatSseEvent(event: string, data: unknown): string {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

export function estimateTextTokensFromChars(chars: number): number {
  if (!Number.isFinite(chars) || chars <= 0) return 0;
  return Math.max(1, Math.ceil(chars / 3));
}

function isLikelyLargeBase64Payload(value: string, keyHint: string): boolean {
  if (value.length <= LARGE_BASE64_CHAR_THRESHOLD) return false;
  if (value.startsWith('data:')) return true;
  if (keyHint === 'data' || keyHint === 'b64_json') return true;
  const sample = value.slice(0, 256).replace(/\s+/g, '');
  return sample.length >= 128 && BASE64_HEAD_RE.test(sample);
}

function accumulateInputEstimate(
  value: unknown,
  keyHint: string,
  state: {
    textChars: number;
    fixedTokens: number;
    visitedNodes: number;
    seen: WeakSet<object>;
  },
  includeObjectKeys: boolean,
  depth: number,
): void {
  if (
    value === null ||
    value === undefined ||
    depth > 32 ||
    state.visitedNodes >= MAX_INPUT_ESTIMATE_NODES
  ) {
    return;
  }
  state.visitedNodes += 1;
  if (typeof value === 'string') {
    if (isLikelyLargeBase64Payload(value, keyHint)) {
      state.fixedTokens += FIXED_IMAGE_FALLBACK_TOKENS;
    } else {
      state.textChars += value.length;
    }
    return;
  }
  if (typeof value === 'number' || typeof value === 'boolean') {
    state.textChars += String(value).length;
    return;
  }
  if (typeof value === 'object') {
    if (state.seen.has(value)) return;
    state.seen.add(value);
    if (Array.isArray(value)) {
      for (const item of value) {
        if (state.visitedNodes >= MAX_INPUT_ESTIMATE_NODES) break;
        accumulateInputEstimate(
          item,
          keyHint,
          state,
          includeObjectKeys,
          depth + 1,
        );
      }
      return;
    }
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (state.visitedNodes >= MAX_INPUT_ESTIMATE_NODES) break;
      if (includeObjectKeys) {
        state.textChars += k.length + 2;
      }
      accumulateInputEstimate(v, k, state, includeObjectKeys, depth + 1);
    }
  }
}

export function estimateRequestInputTokens(
  body: Record<string, unknown>,
): number {
  if (!body || typeof body !== 'object') return 0;
  const state = {
    textChars: 0,
    fixedTokens: 0,
    visitedNodes: 0,
    seen: new WeakSet<object>(),
  };
  state.seen.add(body);
  if (body.system !== undefined) {
    accumulateInputEstimate(body.system, 'system', state, false, 0);
  }
  if (body.instructions !== undefined) {
    accumulateInputEstimate(body.instructions, 'instructions', state, false, 0);
  }
  if (body.messages !== undefined) {
    accumulateInputEstimate(body.messages, 'messages', state, false, 0);
  }
  if (body.input !== undefined) {
    accumulateInputEstimate(body.input, 'input', state, false, 0);
  }
  if (body.systemInstruction !== undefined) {
    accumulateInputEstimate(
      body.systemInstruction,
      'systemInstruction',
      state,
      false,
      0,
    );
  }
  if (body.system_instruction !== undefined) {
    accumulateInputEstimate(
      body.system_instruction,
      'system_instruction',
      state,
      false,
      0,
    );
  }
  if (body.contents !== undefined) {
    accumulateInputEstimate(body.contents, 'contents', state, false, 0);
  }
  if (body.tools !== undefined) {
    accumulateInputEstimate(body.tools, 'tools', state, true, 0);
  }
  return estimateTextTokensFromChars(state.textChars) + state.fixedTokens;
}

export function estimateResponseOutputChars(
  protocol: ChannelProtocol,
  payload: unknown,
): number {
  if (!payload || typeof payload !== 'object') return 0;
  const obj = payload as Record<string, unknown>;
  let chars = 0;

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
          if (typeof p.text === 'string') chars += p.text.length;
          const fc = (p.functionCall ?? p.function_call) as
            | Record<string, unknown>
            | undefined;
          if (fc && typeof fc === 'object') {
            if (typeof fc.name === 'string') chars += fc.name.length;
            if (typeof fc.args === 'string') {
              chars += fc.args.length;
            } else if (fc.args !== undefined) {
              try {
                chars += JSON.stringify(fc.args).length;
              } catch {
                // Ignore non-serializable args
              }
            }
          }
        }
      }
    }
    return chars;
  }

  if (protocol === 'anthropic') {
    if (typeof obj.content === 'string') {
      chars += obj.content.length;
    } else if (Array.isArray(obj.content)) {
      for (const raw of obj.content) {
        if (typeof raw === 'string') {
          chars += raw.length;
          continue;
        }
        if (!raw || typeof raw !== 'object') continue;
        const block = raw as Record<string, unknown>;
        if (typeof block.text === 'string') chars += block.text.length;
        if (typeof block.thinking === 'string') chars += block.thinking.length;
        if (block.type === 'tool_use') {
          if (typeof block.name === 'string') chars += block.name.length;
          if (typeof block.input === 'string') {
            chars += block.input.length;
          } else if (block.input !== undefined) {
            try {
              chars += JSON.stringify(block.input).length;
            } catch {
              // Ignore non-serializable input
            }
          }
        }
      }
    }
    return chars;
  }

  if (protocol === 'openai-responses') {
    if (Array.isArray(obj.output)) {
      for (const rawItem of obj.output) {
        if (!rawItem || typeof rawItem !== 'object') continue;
        const item = rawItem as Record<string, unknown>;
        if (Array.isArray(item.content)) {
          for (const part of item.content) {
            if (typeof part === 'string') {
              chars += part.length;
            } else if (part && typeof part === 'object') {
              const p = part as Record<string, unknown>;
              if (typeof p.text === 'string') chars += p.text.length;
              if (typeof p.refusal === 'string') chars += p.refusal.length;
            }
          }
        }
        if (Array.isArray(item.summary)) {
          for (const part of item.summary) {
            if (part && typeof part === 'object') {
              const p = part as Record<string, unknown>;
              if (typeof p.text === 'string') chars += p.text.length;
            }
          }
        }
        if (typeof item.text === 'string') chars += item.text.length;
        if (item.type === 'function_call') {
          if (typeof item.name === 'string') chars += item.name.length;
          if (typeof item.arguments === 'string') {
            chars += item.arguments.length;
          } else if (item.arguments !== undefined) {
            try {
              chars += JSON.stringify(item.arguments).length;
            } catch {
              // Ignore non-serializable arguments
            }
          }
        }
      }
    }
    if (chars === 0 && typeof obj.output_text === 'string') {
      chars += obj.output_text.length;
    }
    return chars;
  }

  if (Array.isArray(obj.choices)) {
    for (const rawChoice of obj.choices) {
      if (!rawChoice || typeof rawChoice !== 'object') continue;
      const choice = rawChoice as Record<string, unknown>;
      const msg = (choice.message ?? choice.delta) as
        | Record<string, unknown>
        | undefined;
      if (msg && typeof msg === 'object') {
        if (typeof msg.content === 'string') {
          chars += msg.content.length;
        } else if (Array.isArray(msg.content)) {
          for (const part of msg.content) {
            if (typeof part === 'string') {
              chars += part.length;
            } else if (part && typeof part === 'object') {
              const p = part as Record<string, unknown>;
              if (typeof p.text === 'string') chars += p.text.length;
            }
          }
        }
        if (typeof msg.reasoning_content === 'string') {
          chars += msg.reasoning_content.length;
        }
        if (typeof msg.reasoning === 'string') {
          chars += msg.reasoning.length;
        }
        if (typeof msg.refusal === 'string') {
          chars += msg.refusal.length;
        }
        if (Array.isArray(msg.tool_calls)) {
          for (const rawTc of msg.tool_calls) {
            if (!rawTc || typeof rawTc !== 'object') continue;
            const fn = (rawTc as Record<string, unknown>).function as
              | Record<string, unknown>
              | undefined;
            if (fn && typeof fn === 'object') {
              if (typeof fn.name === 'string') chars += fn.name.length;
              if (typeof fn.arguments === 'string') {
                chars += fn.arguments.length;
              }
            }
          }
        }
        if (msg.function_call && typeof msg.function_call === 'object') {
          const fc = msg.function_call as Record<string, unknown>;
          if (typeof fc.name === 'string') chars += fc.name.length;
          if (typeof fc.arguments === 'string') chars += fc.arguments.length;
        }
      } else if (typeof choice.text === 'string') {
        chars += choice.text.length;
      }
    }
  }
  return chars;
}

export function computePendingUtf8Bytes(
  chunk: Uint8Array,
  prevNeeded: number,
): number {
  const len = chunk.byteLength;
  if (len === 0) return prevNeeded;
  if (chunk[len - 1]! < 0x80) return 0;
  let lastAscii = len - 2;
  while (lastAscii >= 0 && chunk[lastAscii]! >= 0x80) {
    lastAscii -= 1;
  }
  let need = lastAscii >= 0 ? 0 : prevNeeded;
  for (let i = lastAscii + 1; i < len; i += 1) {
    const b = chunk[i]!;
    if (need > 0) {
      if ((b & 0xc0) === 0x80) {
        need -= 1;
        continue;
      }
      need = 0;
    }
    if (b >= 0xc2 && b <= 0xdf) need = 1;
    else if (b >= 0xe0 && b <= 0xef) need = 2;
    else if (b >= 0xf0 && b <= 0xf4) need = 3;
    else need = 0;
  }
  return need;
}

function hasNonNullUsageField(payload: string): boolean {
  let idx = payload.indexOf('"usage"');
  while (idx !== -1) {
    let pos = idx + 7;
    while (
      pos < payload.length &&
      (payload.charCodeAt(pos) === 32 || payload.charCodeAt(pos) === 9)
    ) {
      pos += 1;
    }
    if (payload.charCodeAt(pos) !== 58) {
      // Not a key-value pair (e.g. inside a string literal): fall back safely.
      return true;
    }
    pos += 1;
    while (
      pos < payload.length &&
      (payload.charCodeAt(pos) === 32 || payload.charCodeAt(pos) === 9)
    ) {
      pos += 1;
    }
    const isNull =
      payload.startsWith('null', pos) &&
      (() => {
        const after = payload.charCodeAt(pos + 4);
        return (
          Number.isNaN(after) ||
          after === 44 ||
          after === 125 ||
          after === 32 ||
          after === 9 ||
          after === 10 ||
          after === 13
        );
      })();
    if (!isNull) {
      return true;
    }
    idx = payload.indexOf('"usage"', pos + 4);
  }
  return false;
}

/**
 * Fast-path extractor for simple OpenAI Chat SSE chunks (`delta.content` only,
 * no escapes, no non-null usage/error/tool_calls/reasoning/refusal). Returns
 * the exact content string when matched, or `null` to fall back to `JSON.parse`.
 */
export function tryExtractSimpleOpenAiChatSseContent(
  payload: string,
): string | null {
  if (
    hasNonNullUsageField(payload) ||
    payload.includes('"error"') ||
    payload.includes('"tool_calls"') ||
    payload.includes('"function_call"') ||
    payload.includes('"reasoning') ||
    payload.includes('"refusal"')
  ) {
    return null;
  }
  const keyIdx = payload.indexOf('"content":"');
  if (keyIdx === -1) return null;
  // Bail out if multiple choices/contents appear
  if (payload.indexOf('"content":"', keyIdx + 11) !== -1) return null;
  const valStart = keyIdx + 11;
  const quoteEnd = payload.indexOf('"', valStart);
  if (quoteEnd === -1) return null;
  const raw = payload.slice(valStart, quoteEnd);
  if (raw.includes('\\')) return null;
  return raw;
}

export function extractSseChunkOutputText(
  protocol: ChannelProtocol,
  parsed: Record<string, unknown>,
): string {
  if (protocol === 'openai-chat') {
    const choices = parsed.choices;
    if (Array.isArray(choices) && choices.length === 1) {
      const choice = choices[0] as Record<string, unknown> | undefined;
      if (choice && typeof choice === 'object') {
        const delta = choice.delta as Record<string, unknown> | undefined;
        if (
          delta &&
          typeof delta === 'object' &&
          typeof delta.content === 'string' &&
          delta.reasoning_content === undefined &&
          delta.reasoning === undefined &&
          delta.refusal === undefined &&
          delta.tool_calls === undefined &&
          delta.function_call === undefined
        ) {
          return delta.content;
        }
      }
    }
  }
  const parts: string[] = [];

  if (protocol === 'gemini') {
    if (Array.isArray(parsed.candidates)) {
      for (const rawCand of parsed.candidates) {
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
    const type = typeof parsed.type === 'string' ? parsed.type : '';
    if (type === 'content_block_delta') {
      const delta = parsed.delta as Record<string, unknown> | undefined;
      if (delta && typeof delta === 'object') {
        if (typeof delta.text === 'string') parts.push(delta.text);
        if (typeof delta.thinking === 'string') parts.push(delta.thinking);
        if (typeof delta.partial_json === 'string') {
          parts.push(delta.partial_json);
        }
      }
    } else if (type === 'content_block_start') {
      const block = parsed.content_block as Record<string, unknown> | undefined;
      if (block && typeof block === 'object') {
        if (typeof block.text === 'string') parts.push(block.text);
        if (typeof block.thinking === 'string') parts.push(block.thinking);
      }
    }
    return parts.join('');
  }

  if (protocol === 'openai-responses') {
    const type = typeof parsed.type === 'string' ? parsed.type : '';
    if (type.endsWith('.delta')) {
      if (typeof parsed.delta === 'string') {
        parts.push(parsed.delta);
      } else if (parsed.delta && typeof parsed.delta === 'object') {
        const d = parsed.delta as Record<string, unknown>;
        if (typeof d.text === 'string') parts.push(d.text);
        if (typeof d.thinking === 'string') parts.push(d.thinking);
        if (typeof d.arguments === 'string') parts.push(d.arguments);
        if (typeof d.partial_json === 'string') parts.push(d.partial_json);
      }
    }
    return parts.join('');
  }

  if (Array.isArray(parsed.choices)) {
    for (const rawChoice of parsed.choices) {
      if (!rawChoice || typeof rawChoice !== 'object') continue;
      const choice = rawChoice as Record<string, unknown>;
      const delta = choice.delta as Record<string, unknown> | undefined;
      if (delta && typeof delta === 'object') {
        if (typeof delta.content === 'string') parts.push(delta.content);
        if (typeof delta.reasoning_content === 'string') {
          parts.push(delta.reasoning_content);
        }
        if (typeof delta.reasoning === 'string') parts.push(delta.reasoning);
        if (typeof delta.refusal === 'string') parts.push(delta.refusal);
        if (Array.isArray(delta.tool_calls)) {
          for (const rawTc of delta.tool_calls) {
            if (!rawTc || typeof rawTc !== 'object') continue;
            const fn = (rawTc as Record<string, unknown>).function as
              | Record<string, unknown>
              | undefined;
            if (fn && typeof fn === 'object') {
              if (typeof fn.arguments === 'string') parts.push(fn.arguments);
            }
          }
        }
        if (delta.function_call && typeof delta.function_call === 'object') {
          const fc = delta.function_call as Record<string, unknown>;
          if (typeof fc.arguments === 'string') parts.push(fc.arguments);
        }
      } else if (typeof choice.text === 'string') {
        parts.push(choice.text);
      }
    }
  }
  return parts.join('');
}

export function extractAnthropicTextBlocks(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((block) => {
      if (typeof block === 'string') return block;
      if (block && typeof block === 'object') {
        const b = block as Record<string, unknown>;
        if (b.type === 'text' && typeof b.text === 'string') return b.text;
      }
      return '';
    })
    .filter(Boolean)
    .join('\n');
}

export function mapAnthropicStopReason(reason: unknown): string {
  switch (reason) {
    case 'length':
      return 'max_tokens';
    case 'tool_calls':
      return 'tool_use';
    case 'content_filter':
      return 'refusal';
    default:
      return 'end_turn';
  }
}

export function mapOpenAiFinishReason(stopReason: unknown): string {
  switch (stopReason) {
    case 'max_tokens':
      return 'length';
    case 'tool_use':
      return 'tool_calls';
    default:
      return 'stop';
  }
}
