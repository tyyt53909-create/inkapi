import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  generateChallenges,
  loadDetector,
  parseNumbers,
  type Analysis,
  type AnalysisResult,
  type Challenge,
  type Detector,
} from 'lmfpd-sdk';
import type {
  AuthType,
  ChannelProtocol,
  ProviderPresetId,
} from './presets.js';
import { shouldAllowPrivateNetworkForChannel } from './ssrf.js';
import { countTextTokens } from './token-counter.js';
import { buildUpstreamHeaders, buildUpstreamUrl } from './upstream.js';
import { readResponseTextLimited, upstreamRequest } from './upstream-fetch.js';
import type { ChannelRecord } from '../db/repositories.js';

export type DetectorMode =
  | 'standard'
  | 'precise'
  | 'random_swap'
  | 'long_input'
  | 'short_vs_long';

export type DetectorVerdict =
  | 'consistent'
  | 'close'
  | 'mismatch'
  | 'drift'
  | 'inconclusive';

export interface DetectorCatalogModel {
  id: string;
  displayName: string;
  family: string;
  familyName: string;
}

export interface DetectorCatalogFamily {
  id: string;
  name: string;
  models: DetectorCatalogModel[];
}

export interface DetectorCatalogInfo {
  ready: boolean;
  builtAt: string | null;
  totalModels: number;
  families: DetectorCatalogFamily[];
  error?: string;
}

export interface DetectorSampleResult {
  batchIndex: number;
  sampleIndex: number;
  variant: 'short' | 'long';
  challengeId: string;
  expectedCount: number;
  parsedCount: number;
  state: 'complete' | 'truncated' | 'failed';
  ttftMs: number | null;
  durationMs: number;
  outputTokens: number;
  tps: number | null;
  responseModel: string | null;
  error: string;
}

export interface DetectorBatchSummary {
  batchIndex: number;
  label: string;
  variant: 'short' | 'long';
  validSamples: number;
  totalSamples: number;
  decision: Analysis['decision'] | 'failed';
  prediction: string;
  predictionName: string;
  familyPrediction: string;
  familyPredictionName: string;
  probability: number | null;
  probabilityStatus: Analysis['probability_status'] | 'unavailable';
  topCandidates: Array<{
    model: string;
    displayName: string;
    family: string;
    familyName: string;
    score: number;
    probability: number | null;
  }>;
  avgTtftMs: number | null;
  avgTps: number | null;
  echoedModels: string[];
}

export interface DetectorRunReport {
  id: string;
  createdAt: number;
  mode: DetectorMode;
  targetModel: string;
  referenceModel: string | null;
  referenceFamily: string | null;
  protocol: ChannelProtocol;
  sourceLabel: string;
  channelId: string | null;
  verdict: DetectorVerdict;
  verdictLabel: string;
  summary: string;
  findings: string[];
  driftDetected: boolean;
  tpsRatio: number | null;
  builtAt: string | null;
  durationMs: number;
  batches: DetectorBatchSummary[];
  samples: DetectorSampleResult[];
}

export interface DetectorUpstreamTarget {
  baseUrl: string;
  apiKey: string;
  authType: AuthType;
  authHeaderName: string;
  protocol: ChannelProtocol;
  extraHeaders: Record<string, string>;
  endpointOverrides?: ChannelRecord['endpointOverrides'];
  providerPreset?: ProviderPresetId;
  sourceType?: ChannelRecord['sourceType'];
  protectionPolicy?: ChannelRecord['protectionPolicy'];
  allowPrivateNetwork: boolean;
  sourceLabel: string;
  channelId: string | null;
}

const LONG_CONTEXT_BACKGROUND = [
  'Background reference notes (read for context only, do NOT summarize or mention these notes in your answer):',
  '1. Distributed Gateway Architecture: A multi-upstream LLM relay manages sticky session affinity across heterogeneous inference backends using bounded-load Rendezvous hashing and per-channel AIMD concurrency windows.',
  '2. Cache Prefix Stability: Prefix KV caches require stable system instructions, deterministic tool schemas, and minimal mutation of early conversation turns to preserve time-to-first-token efficiency under burst load.',
  '3. Streaming Transport: Server-Sent Events (SSE) frames must be parsed incrementally across chunk boundaries so UTF-8 multi-byte characters and JSON delta payloads are never corrupted or dropped during backpressure.',
  '4. Observability & Ledger Integrity: Every billable request writes an immutable double-entry ledger delta in integer micro-units, separating upstream provider cost, merchant margin, and platform commission with zero rounding drift.',
  '5. Fault Isolation: Rate limits (HTTP 429) trigger per-key exponential backoff within multi-key pools before escalating to channel-level cooldown, while permanent authentication or account revocation errors quarantine the faulty upstream immediately.',
  '6. Protocol Translation: Cross-protocol adapters normalize OpenAI Chat Completions, OpenAI Responses, Anthropic Messages, and Gemini GenerateContent payloads, preserving reasoning blocks, tool calls, and token usage accounting.',
  '7. Quota Verification: Active usage pollers query provider-specific endpoints (such as token quota APIs, billing subscription endpoints, and sliding window rate meters) to aggregate pool capacity and automatically skip depleted keys.',
  '8. Security Boundaries: Outbound requests resolve DNS ahead of connection and reject loopback, RFC1918 private networks, link-local metadata endpoints, and IPv4-mapped IPv6 bypasses unless explicitly authorized for platform-owned self-hosted nodes.',
  '9. Quality Assurance: Behavioral probes combine semantic-agnostic statistical sequences with multi-turn coding and tool-use tasks across both short prompts and long context windows to detect inconsistent upstream routing or silent model substitution.',
  '10. Operational Resilience: Graceful shutdown drains in-flight streams, flushes SQLite WAL checkpoints, and preserves hourly pre-aggregated telemetry so long-range latency percentiles and cost trends remain queryable even after raw log rotation.',
  '--- End of background notes. Now strictly follow ONLY the task below and output ONLY the requested integers without commentary. ---',
].join('\n');

const SAMPLE_TIMEOUT_MS = 90_000;
const MAX_SAMPLE_CONCURRENCY = 2;

let cachedDetectorPromise: Promise<Detector> | null = null;
let cachedDataPath = '';

function resolveCacheFilePath(dataDir?: string): string {
  const baseDir = dataDir && dataDir.trim() ? dataDir.trim() : path.resolve(process.cwd(), 'data');
  return path.join(baseDir, 'lmfpd-data.bin');
}

export async function getFingerprintDetector(dataDir?: string): Promise<Detector> {
  const cachePath = resolveCacheFilePath(dataDir);
  if (cachedDetectorPromise && cachedDataPath === cachePath) {
    return cachedDetectorPromise;
  }
  fs.mkdirSync(path.dirname(cachePath), { recursive: true });
  cachedDataPath = cachePath;
  cachedDetectorPromise = loadDetector({ cache: cachePath }).catch((err) => {
    cachedDetectorPromise = null;
    throw err;
  });
  return cachedDetectorPromise;
}

export function readCatalogFromCacheFile(dataDir?: string): DetectorCatalogInfo {
  const cachePath = resolveCacheFilePath(dataDir);
  if (!fs.existsSync(cachePath)) {
    return { ready: false, builtAt: null, totalModels: 0, families: [] };
  }
  try {
    const buf = fs.readFileSync(cachePath);
    if (buf.length < 8) {
      return { ready: false, builtAt: null, totalModels: 0, families: [] };
    }
    const metaLen = buf.readUInt32LE(0);
    if (metaLen <= 0 || 4 + metaLen > buf.length) {
      return { ready: false, builtAt: null, totalModels: 0, families: [] };
    }
    const meta = JSON.parse(buf.subarray(4, 4 + metaLen).toString('utf8')) as {
      built_at?: string;
      models?: Array<{
        id: string;
        display_name?: string;
        family?: string;
        family_name?: string;
      }>;
    };
    const rawModels = Array.isArray(meta.models) ? meta.models : [];
    const familyMap = new Map<string, DetectorCatalogFamily>();
    for (const m of rawModels) {
      if (!m?.id) continue;
      const famId = (m.family || 'other').trim();
      const famName = (m.family_name || famId).trim();
      let fam = familyMap.get(famId);
      if (!fam) {
        fam = { id: famId, name: famName, models: [] };
        familyMap.set(famId, fam);
      }
      fam.models.push({
        id: m.id,
        displayName: m.display_name || m.id,
        family: famId,
        familyName: famName,
      });
    }
    const families = Array.from(familyMap.values()).sort(
      (a, b) => b.models.length - a.models.length,
    );
    return {
      ready: rawModels.length > 0,
      builtAt: typeof meta.built_at === 'string' ? meta.built_at : null,
      totalModels: rawModels.length,
      families,
    };
  } catch (err) {
    return {
      ready: false,
      builtAt: null,
      totalModels: 0,
      families: [],
      error: err instanceof Error ? err.message : '读取指纹库缓存失败',
    };
  }
}

export async function getOrLoadCatalog(dataDir?: string): Promise<DetectorCatalogInfo> {
  const existing = readCatalogFromCacheFile(dataDir);
  if (existing.ready) return existing;
  try {
    await getFingerprintDetector(dataDir);
    return readCatalogFromCacheFile(dataDir);
  } catch (err) {
    return {
      ready: false,
      builtAt: null,
      totalModels: 0,
      families: [],
      error: err instanceof Error ? err.message : '指纹库加载失败',
    };
  }
}

export function generateDetectorChallenges(count = 3): Challenge[] {
  const safeCount = Math.max(1, Math.min(3, Math.round(count)));
  return generateChallenges(safeCount);
}

function normalizeModelToken(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/^models\//, '')
    .replace(/^[^/]+\//, '') // strip provider prefix like anthropic/ or openai/
    .replace(/-\d{8}$/, '') // strip YYYYMMDD date suffix
    .replace(/-\d{4}$/, '') // strip MMDD date suffix
    .replace(/[\s_]+/g, '-');
}

export function matchReferenceModel(
  targetModel: string,
  catalog: DetectorCatalogInfo,
  explicitRef?: string | null,
): { model: DetectorCatalogModel | null; family: string | null } {
  const allModels = catalog.families.flatMap((f) => f.models);
  if (explicitRef && explicitRef.trim()) {
    const exact = allModels.find(
      (m) =>
        m.id.toLowerCase() === explicitRef.trim().toLowerCase() ||
        m.displayName.toLowerCase() === explicitRef.trim().toLowerCase(),
    );
    if (exact) {
      return { model: exact, family: exact.family };
    }
  }

  const normTarget = normalizeModelToken(targetModel);
  if (!normTarget) return { model: null, family: null };

  // 1. Exact normalized match
  for (const m of allModels) {
    if (
      normalizeModelToken(m.id) === normTarget ||
      normalizeModelToken(m.displayName) === normTarget
    ) {
      return { model: m, family: m.family };
    }
  }

  // 2. Dotted/dashed version normalization (e.g. claude-sonnet-4-6 vs claude-sonnet-4.6)
  const dotNorm = (s: string) => s.replace(/(\d)-(\d)/g, '$1.$2');
  const normTargetDot = dotNorm(normTarget);
  for (const m of allModels) {
    if (dotNorm(normalizeModelToken(m.id)) === normTargetDot) {
      return { model: m, family: m.family };
    }
  }

  // 3. Substring / prefix best match
  let bestMatch: DetectorCatalogModel | null = null;
  let bestScore = 0;
  for (const m of allModels) {
    const mid = dotNorm(normalizeModelToken(m.id));
    if (normTargetDot.includes(mid) || mid.includes(normTargetDot)) {
      const score = Math.min(mid.length, normTargetDot.length) / Math.max(mid.length, normTargetDot.length);
      if (score > bestScore && score >= 0.6) {
        bestScore = score;
        bestMatch = m;
      }
    }
  }
  if (bestMatch) {
    return { model: bestMatch, family: bestMatch.family };
  }

  // 4. Infer family alone if model version is newer than reference bank
  const familyKeywords: Array<[RegExp, string]> = [
    [/claude/i, 'claude'],
    [/gpt-|chatgpt|o1|o3|o4|codex/i, 'gpt'],
    [/gemini/i, 'gemini'],
    [/deepseek/i, 'deepseek'],
    [/qwen/i, 'qwen'],
    [/glm/i, 'glm'],
    [/kimi|moonshot/i, 'kimi'],
    [/grok/i, 'grok'],
    [/minimax/i, 'minimax'],
    [/seed|doubao/i, 'seed'],
    [/hunyuan/i, 'hunyuan'],
    [/step/i, 'step'],
    [/mimo/i, 'mimo'],
  ];
  for (const [re, fam] of familyKeywords) {
    if (re.test(normTarget)) {
      return { model: null, family: fam };
    }
  }

  return { model: null, family: null };
}

function buildChallengeRequestBody(params: {
  protocol: ChannelProtocol;
  model: string;
  prompt: string;
  disableThinking: boolean;
  includeStreamOptions?: boolean;
}): Record<string, unknown> {
  const { protocol, model, prompt, disableThinking, includeStreamOptions = true } = params;
  if (protocol === 'anthropic') {
    return {
      model,
      max_tokens: 8192,
      stream: true,
      ...(disableThinking ? { thinking: { type: 'disabled' } } : {}),
      messages: [{ role: 'user', content: prompt }],
    };
  }
  if (protocol === 'openai-responses') {
    return {
      model,
      stream: true,
      store: false,
      input: [{ role: 'user', content: prompt }],
    };
  }
  if (protocol === 'gemini') {
    return {
      contents: [{ role: 'user', parts: [{ text: prompt }] }],
    };
  }
  // openai-chat: omit max_tokens so reasoning models & GPT-5/o3 don't truncate or reject it
  return {
    model,
    stream: true,
    ...(includeStreamOptions ? { stream_options: { include_usage: true } } : {}),
    messages: [{ role: 'user', content: prompt }],
  };
}

async function consumeStreamOrJsonReply(
  resp: Response,
  protocol: ChannelProtocol,
  startMs: number,
): Promise<{
  text: string;
  responseModel: string | null;
  ttftMs: number | null;
  durationMs: number;
  outputTokens: number;
}> {
  const contentType = (resp.headers.get('content-type') || '').toLowerCase();
  let text = '';
  let responseModel: string | null = null;
  let ttftMs: number | null = null;
  let reportedOutputTokens: number | null = null;

  if (!contentType.includes('text/event-stream') || !resp.body) {
    const raw = await readResponseTextLimited(resp, 512_000);
    const durationMs = Math.max(1, Date.now() - startMs);
    try {
      const json = JSON.parse(raw) as Record<string, unknown>;
      if (typeof json.model === 'string' && json.model.trim()) {
        responseModel = json.model.trim();
      } else if (typeof json.modelVersion === 'string' && json.modelVersion.trim()) {
        responseModel = json.modelVersion.trim();
      }
      if (protocol === 'anthropic') {
        const content = Array.isArray(json.content) ? json.content : [];
        for (const blk of content) {
          if (blk && typeof blk === 'object' && (blk as Record<string, unknown>).type === 'text') {
            text += String((blk as Record<string, unknown>).text ?? '');
          }
        }
        const usage = json.usage as Record<string, unknown> | undefined;
        if (typeof usage?.output_tokens === 'number') {
          reportedOutputTokens = usage.output_tokens;
        }
      } else if (protocol === 'openai-responses') {
        if (typeof json.output_text === 'string') {
          text = json.output_text;
        } else if (Array.isArray(json.output)) {
          for (const item of json.output) {
            const parts = (item as Record<string, unknown>)?.content;
            if (Array.isArray(parts)) {
              for (const p of parts) {
                if (typeof (p as Record<string, unknown>)?.text === 'string') {
                  text += String((p as Record<string, unknown>).text);
                }
              }
            }
          }
        }
      } else if (protocol === 'gemini') {
        const cands = Array.isArray(json.candidates) ? json.candidates : [];
        const parts = ((cands[0] as Record<string, unknown>)?.content as Record<string, unknown>)?.parts;
        if (Array.isArray(parts)) {
          for (const p of parts) {
            if (typeof (p as Record<string, unknown>)?.text === 'string') {
              text += String((p as Record<string, unknown>).text);
            }
          }
        }
      } else {
        const choices = Array.isArray(json.choices) ? json.choices : [];
        const msg = (choices[0] as Record<string, unknown>)?.message as Record<string, unknown> | undefined;
        if (typeof msg?.content === 'string') {
          text = msg.content;
        }
        const usage = json.usage as Record<string, unknown> | undefined;
        if (typeof usage?.completion_tokens === 'number') {
          reportedOutputTokens = usage.completion_tokens;
        }
      }
    } catch {
      text = raw;
    }
    const outputTokens =
      reportedOutputTokens !== null && reportedOutputTokens > 0
        ? reportedOutputTokens
        : countTextTokens(text);
    return {
      text,
      responseModel,
      ttftMs: durationMs,
      durationMs,
      outputTokens,
    };
  }

  const reader = resp.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  const processDataLine = (payloadStr: string) => {
    const trimmed = payloadStr.trim();
    if (!trimmed || trimmed === '[DONE]') return;
    let obj: Record<string, unknown>;
    try {
      obj = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      return;
    }

    if (!responseModel) {
      if (typeof obj.model === 'string' && obj.model.trim()) {
        responseModel = obj.model.trim();
      } else if (typeof obj.modelVersion === 'string' && obj.modelVersion.trim()) {
        responseModel = obj.modelVersion.trim();
      } else if (
        obj.message &&
        typeof obj.message === 'object' &&
        typeof (obj.message as Record<string, unknown>).model === 'string'
      ) {
        responseModel = String((obj.message as Record<string, unknown>).model).trim();
      } else if (
        obj.response &&
        typeof obj.response === 'object' &&
        typeof (obj.response as Record<string, unknown>).model === 'string'
      ) {
        responseModel = String((obj.response as Record<string, unknown>).model).trim();
      }
    }

    let deltaText = '';
    if (protocol === 'anthropic') {
      if (
        obj.type === 'content_block_delta' &&
        obj.delta &&
        typeof obj.delta === 'object' &&
        (obj.delta as Record<string, unknown>).type === 'text_delta'
      ) {
        deltaText = String((obj.delta as Record<string, unknown>).text ?? '');
      }
      const usage = obj.usage as Record<string, unknown> | undefined;
      if (typeof usage?.output_tokens === 'number') {
        reportedOutputTokens = usage.output_tokens;
      }
    } else if (protocol === 'openai-responses') {
      if (obj.type === 'response.output_text.delta' && typeof obj.delta === 'string') {
        deltaText = obj.delta;
      }
      const respObj = obj.response as Record<string, unknown> | undefined;
      const usage = (respObj?.usage ?? obj.usage) as Record<string, unknown> | undefined;
      if (typeof usage?.output_tokens === 'number') {
        reportedOutputTokens = usage.output_tokens;
      }
    } else if (protocol === 'gemini') {
      const cands = Array.isArray(obj.candidates) ? obj.candidates : [];
      const parts = ((cands[0] as Record<string, unknown>)?.content as Record<string, unknown>)?.parts;
      if (Array.isArray(parts)) {
        for (const p of parts) {
          if (typeof (p as Record<string, unknown>)?.text === 'string') {
            deltaText += String((p as Record<string, unknown>).text);
          }
        }
      }
      const meta = obj.usageMetadata as Record<string, unknown> | undefined;
      if (typeof meta?.candidatesTokenCount === 'number') {
        reportedOutputTokens = meta.candidatesTokenCount;
      }
    } else {
      const choices = Array.isArray(obj.choices) ? obj.choices : [];
      const delta = (choices[0] as Record<string, unknown>)?.delta as Record<string, unknown> | undefined;
      if (typeof delta?.content === 'string') {
        deltaText = delta.content;
      }
      const usage = obj.usage as Record<string, unknown> | undefined;
      if (typeof usage?.completion_tokens === 'number') {
        reportedOutputTokens = usage.completion_tokens;
      }
    }

    if (deltaText) {
      if (ttftMs === null) {
        ttftMs = Math.max(1, Date.now() - startMs);
      }
      text += deltaText;
    }
  };

  try {
    let totalBytes = 0;
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      totalBytes += value.byteLength;
      if (totalBytes > 1_000_000) break;
      buffer += decoder.decode(value, { stream: true });
      let nlIdx = buffer.indexOf('\n');
      while (nlIdx !== -1) {
        const line = buffer.slice(0, nlIdx).replace(/\r$/, '');
        buffer = buffer.slice(nlIdx + 1);
        if (line.startsWith('data:')) {
          processDataLine(line.slice(5));
        }
        nlIdx = buffer.indexOf('\n');
      }
    }
    if (buffer.trim().startsWith('data:')) {
      processDataLine(buffer.trim().slice(5));
    }
  } finally {
    await reader.cancel().catch(() => {});
  }

  const durationMs = Math.max(1, Date.now() - startMs);
  const outputTokens =
    reportedOutputTokens !== null && reportedOutputTokens > 0
      ? reportedOutputTokens
      : countTextTokens(text);

  return {
    text,
    responseModel,
    ttftMs,
    durationMs,
    outputTokens,
  };
}

async function runSingleChallengeSample(params: {
  target: DetectorUpstreamTarget;
  model: string;
  challenge: Challenge;
  batchIndex: number;
  sampleIndex: number;
  variant: 'short' | 'long';
}): Promise<{ sample: DetectorSampleResult; rawText: string }> {
  const { target, model, challenge, batchIndex, sampleIndex, variant } = params;
  const prompt =
    variant === 'long'
      ? `${LONG_CONTEXT_BACKGROUND}\n\n${challenge.prompt}`
      : challenge.prompt;

  const url = buildUpstreamUrl(
    {
      baseUrl: target.baseUrl,
      endpointOverrides: target.endpointOverrides ?? {},
    },
    target.protocol,
    target.protocol === 'gemini' ? { model, stream: true } : undefined,
  );
  const headers = buildUpstreamHeaders(
    {
      apiKey: target.apiKey,
      authType: target.authType,
      authHeaderName: target.authHeaderName,
      extraHeaders: target.extraHeaders,
      baseUrl: target.baseUrl,
      providerPreset: target.providerPreset,
      sourceType: target.sourceType,
      protectionPolicy: target.protectionPolicy,
    },
    target.protocol,
    {
      'x-opencode-session': `ses_${crypto.randomBytes(12).toString('hex')}`,
      'x-session-id': `ses_${crypto.randomBytes(8).toString('hex')}`,
    },
  );

  const attemptSend = async (
    disableThinking: boolean,
    includeStreamOptions = true,
  ) => {
    const startMs = Date.now();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), SAMPLE_TIMEOUT_MS);
    try {
      const body = buildChallengeRequestBody({
        protocol: target.protocol,
        model,
        prompt,
        disableThinking,
        includeStreamOptions,
      });
      const resp = await upstreamRequest(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: controller.signal,
        allowPrivateNetwork: target.allowPrivateNetwork,
        redirectMode: 'manual',
      });
      if (!resp.ok) {
        const errText = await readResponseTextLimited(resp, 4096);
        return {
          ok: false as const,
          status: resp.status,
          error: `HTTP ${resp.status}: ${errText.trim().slice(0, 180)}`,
          durationMs: Math.max(1, Date.now() - startMs),
        };
      }
      const reply = await consumeStreamOrJsonReply(resp, target.protocol, startMs);
      return { ok: true as const, reply };
    } catch (err) {
      return {
        ok: false as const,
        status: 0,
        error: err instanceof Error ? err.message : '请求上游失败',
        durationMs: Math.max(1, Date.now() - startMs),
      };
    } finally {
      clearTimeout(timer);
    }
  };

  let res = await attemptSend(target.protocol === 'anthropic', true);
  // Retry once without thinking:disabled if Anthropic upstream rejects the thinking parameter
  if (!res.ok && target.protocol === 'anthropic' && res.status === 400) {
    res = await attemptSend(false, true);
  }
  // Retry once without stream_options if OpenAI-compatible upstream rejects stream_options
  if (!res.ok && target.protocol === 'openai-chat' && res.status === 400) {
    res = await attemptSend(false, false);
  }

  if (!res.ok) {
    return {
      rawText: '',
      sample: {
        batchIndex,
        sampleIndex,
        variant,
        challengeId: challenge.id,
        expectedCount: challenge.expected_count,
        parsedCount: 0,
        state: 'failed',
        ttftMs: null,
        durationMs: res.durationMs,
        outputTokens: 0,
        tps: null,
        responseModel: null,
        error: res.error,
      },
    };
  }

  const nums = parseNumbers(res.reply.text);
  const decodeMs = Math.max(
    50,
    res.reply.ttftMs !== null && res.reply.durationMs > res.reply.ttftMs
      ? res.reply.durationMs - res.reply.ttftMs
      : res.reply.durationMs,
  );
  const tps =
    res.reply.outputTokens >= 10
      ? Math.round(((res.reply.outputTokens * 1000) / decodeMs) * 10) / 10
      : null;

  const isComplete = nums.length >= Math.floor(challenge.expected_count * 0.75);
  return {
    rawText: res.reply.text,
    sample: {
      batchIndex,
      sampleIndex,
      variant,
      challengeId: challenge.id,
      expectedCount: challenge.expected_count,
      parsedCount: nums.length,
      state: isComplete ? 'complete' : 'truncated',
      ttftMs: res.reply.ttftMs,
      durationMs: res.reply.durationMs,
      outputTokens: res.reply.outputTokens,
      tps,
      responseModel: res.reply.responseModel,
      error: isComplete
        ? ''
        : `有效数字偏少（${nums.length}/${challenge.expected_count}）`,
    },
  };
}

function summarizeBatch(params: {
  detector: Detector;
  batchIndex: number;
  label: string;
  variant: 'short' | 'long';
  samplePairs: Array<{ sample: DetectorSampleResult; rawText: string }>;
}): DetectorBatchSummary {
  const { detector, batchIndex, label, variant, samplePairs } = params;
  const outputs = samplePairs
    .filter((p) => p.sample.state !== 'failed' && p.sample.parsedCount > 0)
    .map((p) => ({
      text: p.rawText,
      expected_count: p.sample.expectedCount,
    }));

  const ttfts = samplePairs
    .map((p) => p.sample.ttftMs)
    .filter((v): v is number => v !== null && v > 0);
  const tpsList = samplePairs
    .map((p) => p.sample.tps)
    .filter((v): v is number => v !== null && v > 0);
  const echoedModels = Array.from(
    new Set(
      samplePairs
        .map((p) => p.sample.responseModel)
        .filter((v): v is string => Boolean(v && v.trim())),
    ),
  );

  const avgTtftMs =
    ttfts.length > 0
      ? Math.round(ttfts.reduce((a, b) => a + b, 0) / ttfts.length)
      : null;
  const avgTps =
    tpsList.length > 0
      ? Math.round(
          (tpsList.reduce((a, b) => a + b, 0) / tpsList.length) * 10,
        ) / 10
      : null;

  if (outputs.length === 0) {
    return {
      batchIndex,
      label,
      variant,
      validSamples: 0,
      totalSamples: samplePairs.length,
      decision: 'failed',
      prediction: '',
      predictionName: '',
      familyPrediction: '',
      familyPredictionName: '',
      probability: null,
      probabilityStatus: 'unavailable',
      topCandidates: [],
      avgTtftMs,
      avgTps,
      echoedModels,
    };
  }

  const analysis = detector.analyze(outputs.slice(0, 3), { strict: false });
  const topCandidates = (analysis.results ?? []).slice(0, 5).map((r: AnalysisResult) => ({
    model: r.model,
    displayName: r.display_name,
    family: r.family,
    familyName: r.family_name,
    score: Math.round(r.score * 1000) / 1000,
    probability:
      r.probability !== null && Number.isFinite(r.probability)
        ? Math.round(r.probability * 1000) / 1000
        : null,
  }));

  return {
    batchIndex,
    label,
    variant,
    validSamples: outputs.length,
    totalSamples: samplePairs.length,
    decision: analysis.decision,
    prediction: analysis.prediction || '',
    predictionName: analysis.prediction_name || '',
    familyPrediction: analysis.family_prediction || '',
    familyPredictionName: analysis.family_prediction_name || '',
    probability:
      analysis.probability !== null && Number.isFinite(analysis.probability)
        ? Math.round(analysis.probability * 1000) / 1000
        : null,
    probabilityStatus: analysis.probability_status,
    topCandidates,
    avgTtftMs,
    avgTps,
    echoedModels,
  };
}

function evaluateOverallVerdict(params: {
  mode: DetectorMode;
  targetModel: string;
  referenceModel: DetectorCatalogModel | null;
  referenceFamily: string | null;
  batches: DetectorBatchSummary[];
  samples: DetectorSampleResult[];
}): {
  verdict: DetectorVerdict;
  verdictLabel: string;
  summary: string;
  findings: string[];
  driftDetected: boolean;
  tpsRatio: number | null;
} {
  const { mode, targetModel, referenceModel, referenceFamily, batches, samples } =
    params;
  const findings: string[] = [];
  const scoredBatches = batches.filter(
    (b) => b.decision === 'scored' || b.decision === 'partial',
  );

  // Check echoed model anomalies
  const allEchoed = Array.from(
    new Set(batches.flatMap((b) => b.echoedModels)),
  );
  if (allEchoed.length > 1) {
    findings.push(
      `响应头/体回显了多个不同 model 字段（${allEchoed.join(' / ')}），疑似后端混池路由`,
    );
  }

  // Check TPS drift between batch 0 and batch 1
  let tpsRatio: number | null = null;
  if (
    batches.length >= 2 &&
    batches[0]!.avgTps !== null &&
    batches[1]!.avgTps !== null &&
    batches[0]!.avgTps > 0 &&
    batches[1]!.avgTps > 0
  ) {
    const hi = Math.max(batches[0]!.avgTps, batches[1]!.avgTps);
    const lo = Math.min(batches[0]!.avgTps, batches[1]!.avgTps);
    tpsRatio = Math.round((hi / lo) * 100) / 100;
    if (tpsRatio >= 2.2) {
      findings.push(
        `${batches[0]!.label} (${batches[0]!.avgTps} tok/s) 与 ${batches[1]!.label} (${batches[1]!.avgTps} tok/s) 吐字速率相差 ${tpsRatio}×，物理速度特征异常跳变`,
      );
    }
  }

  if (scoredBatches.length === 0) {
    const sampleErrors = Array.from(
      new Set(samples.map((s) => s.error.trim()).filter(Boolean)),
    );
    if (sampleErrors.length > 0) {
      for (const err of sampleErrors.slice(0, 3)) {
        findings.push(`采样异常：${err}`);
      }
    } else {
      findings.push(
        '模型回复的数字序列不符合自然语言模型采样特征（可能被截断或经规则脚本生成）',
      );
    }
    const primaryErr = sampleErrors[0] ?? '';
    return {
      verdict: 'inconclusive',
      verdictLabel: '样本不足 / 无法判定',
      summary: primaryErr
        ? `未能采集到有效指纹样本（${primaryErr.slice(0, 120)}），请查看下方采样明细或切换协议重试。`
        : '未能采集到足够有效的数字指纹样本，建议检查模型 ID、协议或改用精准模式重试。',
      findings,
      driftDetected: false,
      tpsRatio,
    };
  }

  // Cross-batch drift check (random_swap or short_vs_long)
  let driftDetected = false;
  if (scoredBatches.length >= 2) {
    const b0 = scoredBatches[0]!;
    const b1 = scoredBatches[1]!;
    if (
      b0.familyPrediction &&
      b1.familyPrediction &&
      b0.familyPrediction !== b1.familyPrediction
    ) {
      driftDetected = true;
      findings.push(
        `${b0.label} 识别为 ${b0.predictionName || b0.familyPredictionName}，而 ${b1.label} 突变为 ${b1.predictionName || b1.familyPredictionName}，高度疑似${
          mode === 'short_vs_long' ? '长输入偷换模型' : '随机掺假混池'
        }`,
      );
    } else if (
      b0.prediction &&
      b1.prediction &&
      b0.prediction !== b1.prediction
    ) {
      const b1InB0Top2 = b0.topCandidates
        .slice(0, 2)
        .some((c) => c.model === b1.prediction);
      if (!b1InB0Top2) {
        driftDetected = true;
        findings.push(
          `${b0.label}（${b0.predictionName}）与 ${b1.label}（${b1.predictionName}）预测型号不一致，存在波动或混池嫌疑`,
        );
      }
    }
  }
  if (allEchoed.length > 1 || (tpsRatio !== null && tpsRatio >= 2.5)) {
    driftDetected = true;
  }

  const primary = scoredBatches[0]!;
  const primaryPred = primary.prediction;
  const primaryFam = primary.familyPrediction;

  if (driftDetected) {
    return {
      verdict: 'drift',
      verdictLabel:
        mode === 'short_vs_long' ? '疑似长文本偷换' : '疑似随机掺水',
      summary:
        mode === 'short_vs_long'
          ? '短输入与长输入批次的指纹归属或吐字速率出现明显分歧，建议停用或进一步复测。'
          : '连续两批检测的指纹特征出现漂移，疑似存在按比例掺假或混池调度。',
      findings,
      driftDetected: true,
      tpsRatio,
    };
  }

  if (referenceModel) {
    const isTop1Exact = primaryPred === referenceModel.id;
    const isTop2Exact = primary.topCandidates
      .slice(0, 2)
      .some((c) => c.model === referenceModel.id);
    const sameFamily = primaryFam === referenceModel.family;

    if (isTop1Exact) {
      findings.unshift(
        `数字指纹 Top-1 直接命中对照型号 ${referenceModel.displayName}${
          primary.probability !== null
            ? `（校准置信度 ${Math.round(primary.probability * 100)}%）`
            : ''
        }`,
      );
      return {
        verdict: 'consistent',
        verdictLabel: '指纹一致',
        summary: `检测指纹与标称模型 ${referenceModel.displayName} 高度吻合，未发现明显换模或掺水迹象。`,
        findings,
        driftDetected: false,
        tpsRatio,
      };
    }

    if (isTop2Exact || sameFamily) {
      findings.unshift(
        `Top-1 为同家族 ${primary.predictionName || primaryPred}（对照型号：${referenceModel.displayName}），相近版本可能存在重叠`,
      );
      return {
        verdict: 'close',
        verdictLabel: '同系相近',
        summary: `指纹落在同家族（${primary.familyPredictionName || primaryFam}），最接近 ${primary.predictionName || primaryPred}；建议用「精准核验（3 次）」或叠加 P1 能力暗访复核。`,
        findings,
        driftDetected: false,
        tpsRatio,
      };
    }

    findings.unshift(
      `标称型号为 ${referenceModel.displayName}（${referenceModel.familyName}），但数字指纹指向跨家族模型 ${primary.predictionName || primaryPred}（${primary.familyPredictionName || primaryFam}）`,
    );
    return {
      verdict: 'mismatch',
      verdictLabel: '不一致 · 疑似换模',
      summary: `检测指纹与 ${referenceModel.displayName} 显著不符，行为特征更接近 ${primary.predictionName || primaryPred}，高度疑似被中转站替换模型。`,
      findings,
      driftDetected: false,
      tpsRatio,
    };
  }

  if (referenceFamily) {
    if (primaryFam === referenceFamily) {
      findings.unshift(
        `标称模型 ${targetModel} 暂未独立收录，但指纹归属同家族（${primary.familyPredictionName} · 最接近 ${primary.predictionName}）`,
      );
      return {
        verdict: 'close',
        verdictLabel: '同家族吻合',
        summary: `当前型号未单独收录于指纹库，但其行为归属 ${primary.familyPredictionName} 家族（最接近 ${primary.predictionName}），与标称家族一致。`,
        findings,
        driftDetected: false,
        tpsRatio,
      };
    }
    findings.unshift(
      `标称模型 ${targetModel} 属于 ${referenceFamily} 家族，但指纹指向 ${primary.familyPredictionName}（${primary.predictionName}）`,
    );
    return {
      verdict: 'mismatch',
      verdictLabel: '跨家族不符',
      summary: `行为指纹指向 ${primary.familyPredictionName} · ${primary.predictionName}，与标称模型 ${targetModel} 所属家族不符，疑似换模。`,
      findings,
      driftDetected: false,
      tpsRatio,
    };
  }

  findings.unshift(
    `未匹配到对照型号，当前指纹最接近 ${primary.predictionName || primaryPred}（${primary.familyPredictionName || primaryFam}）`,
  );
  return {
    verdict: 'inconclusive',
    verdictLabel: '已完成指纹采样',
    summary: `指纹特征最接近 ${primary.predictionName || primaryPred}（${primary.familyPredictionName || primaryFam}）；可手动指定对照型号复核是否一致。`,
    findings,
    driftDetected: false,
    tpsRatio,
  };
}

export async function runModelFingerprintDetection(params: {
  target: DetectorUpstreamTarget;
  targetModel: string;
  mode: DetectorMode;
  referenceModelId?: string | null;
  dataDir?: string;
}): Promise<DetectorRunReport> {
  const startMs = Date.now();
  const { target, targetModel, mode, referenceModelId, dataDir } = params;
  const detector = await getFingerprintDetector(dataDir);
  const catalog = readCatalogFromCacheFile(dataDir);
  const ref = matchReferenceModel(targetModel, catalog, referenceModelId);

  const batchPlans: Array<{
    batchIndex: number;
    label: string;
    variant: 'short' | 'long';
    count: number;
  }> =
    mode === 'precise'
      ? [{ batchIndex: 0, label: '精准核验批次', variant: 'short', count: 3 }]
      : mode === 'long_input'
        ? [{ batchIndex: 0, label: '长输入背景批次', variant: 'long', count: 2 }]
        : mode === 'random_swap'
          ? [
              { batchIndex: 0, label: '第一批（常规）', variant: 'short', count: 2 },
              { batchIndex: 1, label: '第二批（常规复测）', variant: 'short', count: 2 },
            ]
          : mode === 'short_vs_long'
            ? [
                { batchIndex: 0, label: '短输入批次', variant: 'short', count: 2 },
                { batchIndex: 1, label: '长输入批次（~2.8K 背景）', variant: 'long', count: 2 },
              ]
            : [{ batchIndex: 0, label: '标准检测批次', variant: 'short', count: 2 }];

  const batches: DetectorBatchSummary[] = [];
  const allSamples: DetectorSampleResult[] = [];

  for (const plan of batchPlans) {
    const challenges = generateDetectorChallenges(plan.count);
    const pairs: Array<{ sample: DetectorSampleResult; rawText: string }> =
      new Array(challenges.length);
    let cursor = 0;
    const workers = Math.min(MAX_SAMPLE_CONCURRENCY, challenges.length);
    await Promise.all(
      Array.from({ length: workers }, async () => {
        while (cursor < challenges.length) {
          const idx = cursor;
          cursor += 1;
          pairs[idx] = await runSingleChallengeSample({
            target,
            model: targetModel,
            challenge: challenges[idx]!,
            batchIndex: plan.batchIndex,
            sampleIndex: idx,
            variant: plan.variant,
          });
        }
      }),
    );
    for (const pair of pairs) {
      allSamples.push(pair.sample);
    }
    batches.push(
      summarizeBatch({
        detector,
        batchIndex: plan.batchIndex,
        label: plan.label,
        variant: plan.variant,
        samplePairs: pairs,
      }),
    );
  }

  const evalResult = evaluateOverallVerdict({
    mode,
    targetModel,
    referenceModel: ref.model,
    referenceFamily: ref.family,
    batches,
    samples: allSamples,
  });

  return {
    id: `det_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`,
    createdAt: Date.now(),
    mode,
    targetModel,
    referenceModel: ref.model?.id ?? null,
    referenceFamily: ref.family,
    protocol: target.protocol,
    sourceLabel: target.sourceLabel,
    channelId: target.channelId,
    verdict: evalResult.verdict,
    verdictLabel: evalResult.verdictLabel,
    summary: evalResult.summary,
    findings: evalResult.findings,
    driftDetected: evalResult.driftDetected,
    tpsRatio: evalResult.tpsRatio,
    builtAt: detector.builtAt || catalog.builtAt,
    durationMs: Math.max(1, Date.now() - startMs),
    batches,
    samples: allSamples,
  };
}

export async function analyzeManualDetectorReplies(params: {
  targetModel: string;
  referenceModelId?: string | null;
  outputs: Array<{ text: string; expectedCount: number }>;
  dataDir?: string;
}): Promise<DetectorRunReport> {
  const startMs = Date.now();
  const detector = await getFingerprintDetector(params.dataDir);
  const catalog = readCatalogFromCacheFile(params.dataDir);
  const ref = matchReferenceModel(
    params.targetModel,
    catalog,
    params.referenceModelId,
  );

  const pairs = params.outputs.slice(0, 3).map((item, idx) => {
    const nums = parseNumbers(item.text);
    const isComplete = nums.length >= Math.floor(item.expectedCount * 0.75);
    return {
      rawText: item.text,
      sample: {
        batchIndex: 0,
        sampleIndex: idx,
        variant: 'short' as const,
        challengeId: `manual-${idx + 1}`,
        expectedCount: item.expectedCount,
        parsedCount: nums.length,
        state: (nums.length === 0
          ? 'failed'
          : isComplete
            ? 'complete'
            : 'truncated') as DetectorSampleResult['state'],
        ttftMs: null,
        durationMs: 0,
        outputTokens: countTextTokens(item.text),
        tps: null,
        responseModel: null,
        error:
          nums.length === 0
            ? '未解析出 1~355 有效整数序列'
            : isComplete
              ? ''
              : `有效数字偏少（${nums.length}/${item.expectedCount}）`,
      },
    };
  });

  const batch = summarizeBatch({
    detector,
    batchIndex: 0,
    label: '手动粘贴比对',
    variant: 'short',
    samplePairs: pairs,
  });

  const evalResult = evaluateOverallVerdict({
    mode: params.outputs.length >= 3 ? 'precise' : 'standard',
    targetModel: params.targetModel,
    referenceModel: ref.model,
    referenceFamily: ref.family,
    batches: [batch],
    samples: pairs.map((p) => p.sample),
  });

  return {
    id: `det_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`,
    createdAt: Date.now(),
    mode: params.outputs.length >= 3 ? 'precise' : 'standard',
    targetModel: params.targetModel,
    referenceModel: ref.model?.id ?? null,
    referenceFamily: ref.family,
    protocol: 'openai-chat',
    sourceLabel: '手动粘贴回答',
    channelId: null,
    verdict: evalResult.verdict,
    verdictLabel: evalResult.verdictLabel,
    summary: evalResult.summary,
    findings: evalResult.findings,
    driftDetected: false,
    tpsRatio: null,
    builtAt: detector.builtAt || catalog.builtAt,
    durationMs: Math.max(1, Date.now() - startMs),
    batches: [batch],
    samples: pairs.map((p) => p.sample),
  };
}

export function resolveChannelDetectorTarget(
  channel: ChannelRecord,
  preferredProtocol?: ChannelProtocol,
): DetectorUpstreamTarget {
  const supportedChatProtocols: ChannelProtocol[] = [
    'openai-chat',
    'anthropic',
    'openai-responses',
    'gemini',
  ];
  let protocol: ChannelProtocol = 'openai-chat';
  if (
    preferredProtocol &&
    supportedChatProtocols.includes(preferredProtocol) &&
    channel.protocols.includes(preferredProtocol)
  ) {
    protocol = preferredProtocol;
  } else {
    protocol =
      supportedChatProtocols.find((p) => channel.protocols.includes(p)) ??
      'openai-chat';
  }

  return {
    baseUrl: channel.baseUrl,
    apiKey: channel.apiKey,
    authType: channel.authType,
    authHeaderName: channel.authHeaderName,
    protocol,
    extraHeaders: channel.extraHeaders ?? {},
    endpointOverrides: channel.endpointOverrides,
    providerPreset: channel.providerPreset,
    sourceType: channel.sourceType,
    protectionPolicy: channel.protectionPolicy,
    allowPrivateNetwork: shouldAllowPrivateNetworkForChannel(
      undefined,
      channel,
    ),
    sourceLabel: channel.name,
    channelId: channel.id,
  };
}
