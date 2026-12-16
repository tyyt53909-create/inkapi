import type { SelfHostedEngineType } from '../../db/repositories.js';
import type {
  DetectedModelDetail,
  OllamaPsSummary,
  ParsedOpenMetricsResult,
  ResolvedSelfHostedEngineType,
  SelfHostedTelemetrySnapshot,
} from './types.js';

export function clamp(val: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, val));
}

export function round4(val: number): number {
  return Math.round(val * 10_000) / 10_000;
}

export function clampRatio01(val: number): number {
  if (!Number.isFinite(val)) return 0;
  return clamp(val, 0, 1);
}

/**
 * Evaluates whether a target Ollama model is currently resident in VRAM based on `/api/ps` telemetry.
 */
export function isOllamaModelLoaded(
  telemetry:
    | Pick<SelfHostedTelemetrySnapshot, 'modelLoaded' | 'loadedModels'>
    | null
    | undefined,
  channelUpstreamModel?: string,
  resolvedTargetModel?: string,
): boolean | null {
  if (!telemetry) return null;
  const loaded = telemetry.loadedModels;
  const target = (resolvedTargetModel || channelUpstreamModel || '').trim();
  if (Array.isArray(loaded)) {
    if (!target || target === '*') {
      return loaded.length > 0;
    }
    return loaded.some(
      (name) =>
        name === target ||
        name.startsWith(`${target}:`) ||
        target.startsWith(`${name}:`),
    );
  }
  return telemetry.modelLoaded;
}

export function toPositiveInt(raw: unknown): number | null {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    return Math.round(raw);
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    const n = Number(trimmed);
    if (Number.isFinite(n) && n > 0) return Math.round(n);
  }
  return null;
}

export function toNonNegativeNumber(raw: unknown): number | null {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw >= 0) {
    return raw;
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    const n = Number(trimmed);
    if (Number.isFinite(n) && n >= 0) return n;
  }
  return null;
}

export function stripTrailingV1(baseUrl: string): string {
  const trimmed = baseUrl.trim().replace(/\/+$/, '');
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed);
    const cleanPath = parsed.pathname
      .replace(/\/+$/, '')
      .replace(/\/v1$/i, '');
    return `${parsed.origin}${cleanPath}`;
  } catch {
    return trimmed.replace(/\/v1$/i, '');
  }
}

interface MetricAccumulator {
  running: number;
  hasRunning: boolean;
  waiting: number;
  hasWaiting: boolean;
  kvMax: number;
  hasKv: boolean;
  cacheHitMax: number;
  hasCacheHit: boolean;
  prefixHits: number;
  hasPrefixHits: boolean;
  prefixQueries: number;
  hasPrefixQueries: boolean;
  preemptions: number;
  hasPreemptions: boolean;
  matchedCount: number;
}

function createMetricAccumulator(): MetricAccumulator {
  return {
    running: 0,
    hasRunning: false,
    waiting: 0,
    hasWaiting: false,
    kvMax: 0,
    hasKv: false,
    cacheHitMax: 0,
    hasCacheHit: false,
    prefixHits: 0,
    hasPrefixHits: false,
    prefixQueries: 0,
    hasPrefixQueries: false,
    preemptions: 0,
    hasPreemptions: false,
    matchedCount: 0,
  };
}

function parseOpenMetricsSampleLine(
  rawLine: string,
): { name: string; value: number } | null {
  const len = rawLine.length;
  let i = 0;

  while (
    i < len &&
    (rawLine.charCodeAt(i) === 32 || rawLine.charCodeAt(i) === 9)
  ) {
    i += 1;
  }
  if (i >= len || rawLine.charCodeAt(i) === 35 /* '#' */) {
    return null;
  }

  const nameStart = i;
  while (i < len) {
    const ch = rawLine.charCodeAt(i);
    if (ch === 123 /* '{' */ || ch === 32 || ch === 9) break;
    i += 1;
  }
  if (i === nameStart) return null;
  const name = rawLine.slice(nameStart, i);

  if (i < len && rawLine.charCodeAt(i) === 123 /* '{' */) {
    i += 1;
    let inQuotes = false;
    let escaped = false;
    while (i < len) {
      const ch = rawLine.charCodeAt(i);
      if (inQuotes) {
        if (escaped) {
          escaped = false;
        } else if (ch === 92 /* '\\' */) {
          escaped = true;
        } else if (ch === 34 /* '"' */) {
          inQuotes = false;
        }
      } else if (ch === 34 /* '"' */) {
        inQuotes = true;
      } else if (ch === 125 /* '}' */) {
        i += 1;
        break;
      }
      i += 1;
    }
    if (inQuotes) return null;
  }

  const wsStart = i;
  while (
    i < len &&
    (rawLine.charCodeAt(i) === 32 || rawLine.charCodeAt(i) === 9)
  ) {
    i += 1;
  }
  if (i === wsStart || i >= len) return null;

  const valStart = i;
  while (i < len) {
    const ch = rawLine.charCodeAt(i);
    if (ch === 32 || ch === 9 || ch === 13) break;
    i += 1;
  }
  if (i === valStart) return null;

  const valToken = rawLine.slice(valStart, i);
  const value = Number(valToken);
  if (!Number.isFinite(value)) return null;

  return { name, value };
}

export function parseOpenMetricsForEngine(
  text: string,
  engineHint?: SelfHostedEngineType,
): ParsedOpenMetricsResult {
  const vllm = createMetricAccumulator();
  const sglang = createMetricAccumulator();
  const llamacpp = createMetricAccumulator();

  let start = 0;
  const totalLen = text.length;
  while (start < totalLen) {
    let end = text.indexOf('\n', start);
    if (end === -1) end = totalLen;
    let lineEnd = end;
    if (lineEnd > start && text.charCodeAt(lineEnd - 1) === 13 /* '\r' */) {
      lineEnd -= 1;
    }
    const line = text.slice(start, lineEnd);
    start = end + 1;

    const sample = parseOpenMetricsSampleLine(line);
    if (!sample) continue;

    const norm = sample.name.replace(/:/g, '_');
    const val = sample.value;

    if (norm === 'vllm_num_requests_running') {
      vllm.running += Math.max(0, val);
      vllm.hasRunning = true;
      vllm.matchedCount += 1;
    } else if (norm === 'vllm_num_requests_waiting') {
      vllm.waiting += Math.max(0, val);
      vllm.hasWaiting = true;
      vllm.matchedCount += 1;
    } else if (
      norm === 'vllm_kv_cache_usage_perc' ||
      norm === 'vllm_gpu_cache_usage_perc'
    ) {
      const ratio = clampRatio01(val);
      vllm.kvMax = vllm.hasKv ? Math.max(vllm.kvMax, ratio) : ratio;
      vllm.hasKv = true;
      vllm.matchedCount += 1;
    } else if (
      norm === 'vllm_prefix_cache_hits' ||
      norm === 'vllm_prefix_cache_hits_total'
    ) {
      vllm.prefixHits += Math.max(0, val);
      vllm.hasPrefixHits = true;
      vllm.matchedCount += 1;
    } else if (
      norm === 'vllm_prefix_cache_queries' ||
      norm === 'vllm_prefix_cache_queries_total'
    ) {
      vllm.prefixQueries += Math.max(0, val);
      vllm.hasPrefixQueries = true;
      vllm.matchedCount += 1;
    } else if (
      norm === 'vllm_num_preemptions_total' ||
      norm === 'vllm_num_preemptions'
    ) {
      vllm.preemptions += Math.max(0, val);
      vllm.hasPreemptions = true;
      vllm.matchedCount += 1;
    } else if (norm === 'sglang_num_running_reqs') {
      sglang.running += Math.max(0, val);
      sglang.hasRunning = true;
      sglang.matchedCount += 1;
    } else if (norm === 'sglang_num_queue_reqs') {
      sglang.waiting += Math.max(0, val);
      sglang.hasWaiting = true;
      sglang.matchedCount += 1;
    } else if (norm === 'sglang_token_usage') {
      const ratio = clampRatio01(val);
      sglang.kvMax = sglang.hasKv ? Math.max(sglang.kvMax, ratio) : ratio;
      sglang.hasKv = true;
      sglang.matchedCount += 1;
    } else if (norm === 'sglang_cache_hit_rate') {
      const ratio = clampRatio01(val);
      sglang.cacheHitMax = sglang.hasCacheHit
        ? Math.max(sglang.cacheHitMax, ratio)
        : ratio;
      sglang.hasCacheHit = true;
      sglang.matchedCount += 1;
    } else if (norm === 'llamacpp_requests_processing') {
      llamacpp.running += Math.max(0, val);
      llamacpp.hasRunning = true;
      llamacpp.matchedCount += 1;
    } else if (norm === 'llamacpp_requests_deferred') {
      llamacpp.waiting += Math.max(0, val);
      llamacpp.hasWaiting = true;
      llamacpp.matchedCount += 1;
    } else if (norm === 'llamacpp_kv_cache_usage_ratio') {
      const ratio = clampRatio01(val);
      llamacpp.kvMax = llamacpp.hasKv ? Math.max(llamacpp.kvMax, ratio) : ratio;
      llamacpp.hasKv = true;
      llamacpp.matchedCount += 1;
    }
  }

  let chosenEngine: 'vllm' | 'sglang' | 'llamacpp' | null = null;
  let chosen: MetricAccumulator | null = null;

  if (engineHint === 'vllm' && vllm.matchedCount > 0) {
    chosenEngine = 'vllm';
    chosen = vllm;
  } else if (engineHint === 'sglang' && sglang.matchedCount > 0) {
    chosenEngine = 'sglang';
    chosen = sglang;
  } else if (engineHint === 'llamacpp' && llamacpp.matchedCount > 0) {
    chosenEngine = 'llamacpp';
    chosen = llamacpp;
  } else {
    const candidates: Array<{
      engine: 'vllm' | 'sglang' | 'llamacpp';
      acc: MetricAccumulator;
    }> = [
      { engine: 'vllm', acc: vllm },
      { engine: 'sglang', acc: sglang },
      { engine: 'llamacpp', acc: llamacpp },
    ];
    candidates.sort((a, b) => b.acc.matchedCount - a.acc.matchedCount);
    if (candidates[0] && candidates[0].acc.matchedCount > 0) {
      chosenEngine = candidates[0].engine;
      chosen = candidates[0].acc;
    }
  }

  if (!chosen || !chosenEngine) {
    return {
      detectedEngine: null,
      runningReqs: null,
      waitingReqs: null,
      kvCacheUsageRatio: null,
      engineCacheHitRate: null,
      preemptionsTotal: null,
      matchedMetricsCount: 0,
    };
  }

  let engineCacheHitRate: number | null = null;
  if (chosen.hasCacheHit) {
    engineCacheHitRate = round4(chosen.cacheHitMax);
  } else if (chosen.hasPrefixQueries && chosen.prefixQueries > 0) {
    engineCacheHitRate = round4(
      clamp(chosen.prefixHits / chosen.prefixQueries, 0, 1),
    );
  }

  return {
    detectedEngine: chosenEngine,
    runningReqs: chosen.hasRunning ? Math.round(chosen.running) : null,
    waitingReqs: chosen.hasWaiting ? Math.round(chosen.waiting) : null,
    kvCacheUsageRatio: chosen.hasKv ? round4(chosen.kvMax) : null,
    engineCacheHitRate,
    preemptionsTotal: chosen.hasPreemptions
      ? Math.round(chosen.preemptions)
      : null,
    matchedMetricsCount: chosen.matchedCount,
  };
}

export function computeSelfHostedLoad(
  kvCacheUsageRatio: number | null,
  waitingReqs: number | null,
  effectiveMaxConcurrency: number,
): { loadFactor: number; loadSaturated: boolean } {
  const safeEffective = Math.max(1, Math.round(effectiveMaxConcurrency || 1));
  const queueThreshold = Math.max(4, safeEffective);
  const kvPenalty =
    kvCacheUsageRatio !== null && Number.isFinite(kvCacheUsageRatio)
      ? clamp(kvCacheUsageRatio, 0, 1)
      : 0;
  const queuePenalty =
    waitingReqs !== null && Number.isFinite(waitingReqs) && waitingReqs > 0
      ? clamp(waitingReqs / queueThreshold, 0, 1)
      : 0;

  const loadFactor = round4(
    clamp(1 - 0.55 * kvPenalty - 0.45 * queuePenalty, 0.15, 1.0),
  );

  const loadSaturated =
    (kvCacheUsageRatio !== null &&
      kvCacheUsageRatio >= 0.96 &&
      (waitingReqs ?? 0) > 0) ||
    (waitingReqs !== null && waitingReqs >= queueThreshold);

  return { loadFactor, loadSaturated };
}

export function extractOpenAiModelsList(json: unknown): {
  models: string[];
  detailsById: Map<string, DetectedModelDetail>;
  hasVllmSignature: boolean;
  hasOllamaSignature: boolean;
} {
  const detailsById = new Map<string, DetectedModelDetail>();
  const models: string[] = [];
  let hasVllmSignature = false;
  let hasOllamaSignature = false;

  const rawItems: unknown[] =
    json &&
    typeof json === 'object' &&
    Array.isArray((json as { data?: unknown[] }).data)
      ? (json as { data: unknown[] }).data
      : Array.isArray(json)
        ? json
        : [];

  for (const item of rawItems) {
    if (typeof item === 'string' && item.trim()) {
      const id = item.trim();
      models.push(id);
      if (!detailsById.has(id)) {
        detailsById.set(id, {
          id,
          maxContextTokens: null,
          quantization: null,
          parameterSize: null,
          loadedInVram: null,
        });
      }
      continue;
    }
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    const id = typeof obj.id === 'string' ? obj.id.trim() : '';
    if (!id) continue;

    if (
      typeof obj.owned_by === 'string' &&
      obj.owned_by.trim().toLowerCase() === 'vllm'
    ) {
      hasVllmSignature = true;
    }
    if (
      typeof obj.owned_by === 'string' &&
      obj.owned_by.trim().toLowerCase() === 'library'
    ) {
      hasOllamaSignature = true;
    }

    const maxModelLen = toPositiveInt(obj.max_model_len);
    if (maxModelLen !== null) {
      hasVllmSignature = true;
    }
    const maxContextTokens =
      maxModelLen ??
      toPositiveInt(obj.context_length) ??
      toPositiveInt(obj.max_context_length);

    models.push(id);
    detailsById.set(id, {
      id,
      maxContextTokens,
      quantization: null,
      parameterSize: null,
      loadedInVram: null,
    });
  }

  return {
    models: Array.from(new Set(models)),
    detailsById,
    hasVllmSignature,
    hasOllamaSignature,
  };
}

export function parseOllamaPsPayload(json: unknown): OllamaPsSummary['models'] {
  if (!json || typeof json !== 'object') return [];
  const rawModels = (json as { models?: unknown[] }).models;
  if (!Array.isArray(rawModels)) return [];

  const out: OllamaPsSummary['models'] = [];
  for (const item of rawModels) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    const name =
      typeof obj.name === 'string' && obj.name.trim()
        ? obj.name.trim()
        : typeof obj.model === 'string' && obj.model.trim()
          ? obj.model.trim()
          : '';
    if (!name) continue;
    const size = toNonNegativeNumber(obj.size);
    const sizeVram = toNonNegativeNumber(obj.size_vram);
    const contextLength = toPositiveInt(obj.context_length);
    const vramRatio =
      size !== null && size > 0 && sizeVram !== null
        ? round4(clamp(sizeVram / size, 0, 1))
        : sizeVram !== null && sizeVram > 0
          ? 1
          : sizeVram === 0
            ? 0
            : null;
    const loadedInVram = sizeVram !== null ? sizeVram > 0 : true;
    out.push({
      name,
      size,
      sizeVram,
      contextLength,
      loadedInVram,
      vramRatio,
    });
  }
  return out;
}

export function parseLlamaCppSlots(json: unknown): {
  totalSlots: number;
  runningReqs: number;
} | null {
  if (!Array.isArray(json)) return null;
  let runningReqs = 0;
  for (const slot of json) {
    if (!slot || typeof slot !== 'object') continue;
    const obj = slot as Record<string, unknown>;
    if (
      obj.is_processing === true ||
      (typeof obj.state === 'number' && obj.state > 0)
    ) {
      runningReqs += 1;
    }
  }
  return {
    totalSlots: json.length,
    runningReqs,
  };
}

export function recommendedMaxForEngine(
  engineType: ResolvedSelfHostedEngineType,
  totalSlots: number | null,
): number {
  switch (engineType) {
    case 'llamacpp':
      return totalSlots !== null && totalSlots > 0 ? totalSlots : 4;
    case 'ollama':
      return 4;
    case 'vllm':
    case 'sglang':
      return 16;
    case 'openai-compatible':
    default:
      return 8;
  }
}
