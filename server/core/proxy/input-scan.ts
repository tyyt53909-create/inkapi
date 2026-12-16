import {
  countTextTokensRaw,
  resolveModelTokenizerProfile,
} from '../token-counter.js';

const LARGE_BASE64_CHAR_THRESHOLD = 4_096;
const CONTEXT_BASE64_CHAR_THRESHOLD = 2_048;
const FIXED_IMAGE_TOKENS = 256;
const CONTEXT_FIXED_IMAGE_TOKENS = 1_000;
const BASE64_HEAD_RE = /^[A-Za-z0-9+/=_-]+$/;
const MAX_INPUT_NODES = 6_000;
const MAX_CONTEXT_NODES = 4_000;
const PER_MESSAGE_OVERHEAD_TOKENS = 4;
const MAX_COLLECTED_INPUT_CHARS = 2 * 1024 * 1024; // 2 MB char budget for extraction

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

interface SinglePassWalkState {
  chunks: string[];
  totalChars: number;
  fixedTokens: number;
  asciiChars: number;
  nonAsciiChars: number;
  contextFixedTokens: number;
  visitedNodes: number;
  seen: WeakSet<object>;
}

function pushTextChunk(state: SinglePassWalkState, text: string): void {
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

function walkInputSinglePass(
  value: unknown,
  keyHint: string,
  state: SinglePassWalkState,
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
  const withinContextBudget = state.visitedNodes < MAX_CONTEXT_NODES;
  state.visitedNodes += 1;

  if (typeof value === 'string') {
    if (isLikelyLargeBase64Payload(value, keyHint)) {
      state.fixedTokens += FIXED_IMAGE_TOKENS;
    } else {
      pushTextChunk(state, value);
    }

    if (withinContextBudget) {
      if (
        value.length > CONTEXT_BASE64_CHAR_THRESHOLD &&
        (value.startsWith('data:') ||
          keyHint === 'data' ||
          keyHint === 'b64_json')
      ) {
        state.contextFixedTokens += CONTEXT_FIXED_IMAGE_TOKENS;
      } else {
        for (let i = 0; i < value.length; i += 1) {
          if (value.charCodeAt(i) <= 0x7f) {
            state.asciiChars += 1;
          } else {
            state.nonAsciiChars += 1;
          }
        }
      }
    }
    return;
  }

  if (typeof value === 'number' || typeof value === 'boolean') {
    const str = String(value);
    pushTextChunk(state, str);
    if (withinContextBudget) {
      state.asciiChars += str.length;
    }
    return;
  }

  if (typeof value === 'object') {
    if (state.seen.has(value)) return;
    state.seen.add(value);
    if (Array.isArray(value)) {
      for (const item of value) {
        if (state.visitedNodes >= MAX_INPUT_NODES) break;
        walkInputSinglePass(item, keyHint, state, includeObjectKeys, depth + 1);
      }
      return;
    }
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (state.visitedNodes >= MAX_INPUT_NODES) break;
      const keyWithinContextBudget = state.visitedNodes < MAX_CONTEXT_NODES;
      if (includeObjectKeys) {
        pushTextChunk(state, `${k}: `);
        if (keyWithinContextBudget) {
          state.asciiChars += k.length + 2;
        }
      }
      walkInputSinglePass(v, k, state, includeObjectKeys, depth + 1);
    }
  }
}

export interface RequestInputScanResult {
  inputTokens: number;
  estimatedContextTokens: number;
  totalChars: number;
  asciiChars: number;
  nonAsciiChars: number;
  visitedNodes: number;
}

/**
 * Single-pass request input scanner (Audit Top-10 #10):
 * Computes both calibrated BPE input tokens (matching countRequestInputTokens)
 * and ASCII/non-ASCII context length estimates in ONE traversal over
 * system / instructions / messages / input / tools.
 */
export function scanRequestInput(
  body: Record<string, unknown>,
  model?: string | null,
): RequestInputScanResult {
  if (!body || typeof body !== 'object') {
    return {
      inputTokens: 0,
      estimatedContextTokens: 256,
      totalChars: 0,
      asciiChars: 0,
      nonAsciiChars: 0,
      visitedNodes: 0,
    };
  }
  const resolvedModel =
    model ?? (typeof body.model === 'string' ? body.model : undefined);
  const profile = resolveModelTokenizerProfile(resolvedModel);

  const state: SinglePassWalkState = {
    chunks: [],
    totalChars: 0,
    fixedTokens: 0,
    asciiChars: 0,
    nonAsciiChars: 0,
    contextFixedTokens: 0,
    visitedNodes: 0,
    seen: new WeakSet<object>(),
  };
  state.seen.add(body);

  let messageOverhead = 0;
  if (body.system !== undefined) {
    messageOverhead += PER_MESSAGE_OVERHEAD_TOKENS;
    walkInputSinglePass(body.system, 'system', state, false, 0);
  }
  if (body.instructions !== undefined) {
    messageOverhead += PER_MESSAGE_OVERHEAD_TOKENS;
    walkInputSinglePass(body.instructions, 'instructions', state, false, 0);
  }
  if (body.systemInstruction !== undefined) {
    messageOverhead += PER_MESSAGE_OVERHEAD_TOKENS;
    walkInputSinglePass(
      body.systemInstruction,
      'systemInstruction',
      state,
      false,
      0,
    );
  }
  if (body.system_instruction !== undefined) {
    messageOverhead += PER_MESSAGE_OVERHEAD_TOKENS;
    walkInputSinglePass(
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
    walkInputSinglePass(body.messages, 'messages', state, false, 0);
  }
  if (body.contents !== undefined) {
    if (Array.isArray(body.contents)) {
      messageOverhead += body.contents.length * PER_MESSAGE_OVERHEAD_TOKENS;
    } else {
      messageOverhead += PER_MESSAGE_OVERHEAD_TOKENS;
    }
    walkInputSinglePass(body.contents, 'contents', state, false, 0);
  }
  if (body.input !== undefined) {
    if (Array.isArray(body.input)) {
      messageOverhead += body.input.length * PER_MESSAGE_OVERHEAD_TOKENS;
    } else {
      messageOverhead += PER_MESSAGE_OVERHEAD_TOKENS;
    }
    walkInputSinglePass(body.input, 'input', state, false, 0);
  }
  if (body.tools !== undefined) {
    walkInputSinglePass(body.tools, 'tools', state, true, 0);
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

  const inputTokens = Math.max(
    0,
    Math.round(textTokens * profile.calibrationFactor) +
      state.fixedTokens +
      (textTokens > 0 || state.fixedTokens > 0 ? messageOverhead : 0),
  );

  const estimatedContextTokens =
    state.asciiChars === 0 &&
    state.nonAsciiChars === 0 &&
    state.contextFixedTokens === 0
      ? Math.max(0, inputTokens) + 256
      : Math.max(
          0,
          Math.ceil(state.asciiChars / 4 + state.nonAsciiChars / 1.8) +
            state.contextFixedTokens,
        ) + 256;

  return {
    inputTokens,
    estimatedContextTokens,
    totalChars: state.totalChars,
    asciiChars: state.asciiChars,
    nonAsciiChars: state.nonAsciiChars,
    visitedNodes: state.visitedNodes,
  };
}
