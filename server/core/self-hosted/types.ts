import type {
  ChannelRecord,
  ConcurrencyMode,
  SelfHostedEngineType,
} from '../../db/repositories.js';
import type {
  AuthType,
  ChannelProtocol,
  EndpointOverrides,
} from '../presets.js';

export type ResolvedSelfHostedEngineType = Exclude<
  SelfHostedEngineType,
  'auto' | 'cloud'
>;

export interface SelfHostedTelemetrySnapshot {
  engineType: ResolvedSelfHostedEngineType;
  engineVersion: string | null;
  metricsSupported: boolean;
  runningReqs: number | null;
  waitingReqs: number | null;
  kvCacheUsageRatio: number | null;
  engineCacheHitRate: number | null;
  preemptionsTotal: number | null;
  totalSlots: number | null;
  modelLoaded: boolean | null;
  loadedModels?: string[];
  vramRatio: number | null;
  effectiveMaxConcurrency: number;
  loadFactor: number;
  loadSaturated: boolean;
  fetchedAt: number;
  error: string;
}

export interface DetectedModelDetail {
  id: string;
  maxContextTokens: number | null;
  quantization: string | null;
  parameterSize: string | null;
  loadedInVram: boolean | null;
}

export interface EngineTelemetrySample {
  runningReqs: number | null;
  waitingReqs: number | null;
  kvCacheUsageRatio: number | null;
}

export interface DetectSelfHostedEngineSpec {
  baseUrl: string;
  apiKey?: string;
  authType?: AuthType;
  authHeaderName?: string;
  extraHeaders?: Record<string, string>;
  endpointOverrides?: EndpointOverrides;
  engineHint?: SelfHostedEngineType;
}

export type ProbeHttpTransport = (
  input: string | URL,
  init?: RequestInit,
) => Promise<Response>;

export interface DetectSelfHostedEngineOptions {
  timeoutMs?: number;
  maxBytes?: number;
  allowPrivateNetwork?: boolean;
  fetchImpl?: ProbeHttpTransport;
}

export interface DetectSelfHostedEngineResult {
  ok: boolean;
  engineType: ResolvedSelfHostedEngineType;
  engineVersion: string | null;
  metricsSupported: boolean;
  latencyMs: number;
  totalSlots: number | null;
  recommendedMinConcurrency: number;
  recommendedMaxConcurrency: number;
  recommendedConcurrencyMode: ConcurrencyMode;
  recommendedProtocols: ChannelProtocol[];
  models: string[];
  modelDetails: DetectedModelDetail[];
  telemetrySample: EngineTelemetrySample | null;
  error: string;
}

export interface ParsedOpenMetricsResult {
  detectedEngine: 'vllm' | 'sglang' | 'llamacpp' | null;
  runningReqs: number | null;
  waitingReqs: number | null;
  kvCacheUsageRatio: number | null;
  engineCacheHitRate: number | null;
  preemptionsTotal: number | null;
  matchedMetricsCount: number;
}

export interface SelfHostedPollerOptions {
  getActiveCount?: (channelId: string) => number;
  getEffectiveMaxConcurrency?: (channel: ChannelRecord) => number;
  onSnapshot?: (
    channelId: string,
    snapshot: SelfHostedTelemetrySnapshot,
  ) => void;
  timeoutMs?: number;
  metricsSuppressMs?: number;
  fetchImpl?: ProbeHttpTransport;
}

export interface OllamaPsSummary {
  ok: boolean;
  status: number;
  models: Array<{
    name: string;
    size: number | null;
    sizeVram: number | null;
    contextLength: number | null;
    loadedInVram: boolean;
    vramRatio: number | null;
  }>;
  networkError: string;
  timedOut: boolean;
}

export interface OllamaTagsProbeResult {
  ok: boolean;
  models: string[];
  modelDetails: DetectedModelDetail[];
}

export interface HttpProbeOutcome {
  ok: boolean;
  status: number;
  text: string;
  json: unknown;
  networkError: string;
  timedOut: boolean;
}

export const DEFAULT_PROBE_TIMEOUT_MS = 4_000;
export const DEFAULT_PROBE_MAX_BYTES = 65_536;
export const METRICS_PROBE_MAX_BYTES = 1_048_576;
export const DEFAULT_METRICS_SUPPRESS_MS = 30 * 60_000;
export const METRICS_UNSUPPORTED_STATUSES = new Set([401, 403, 404, 405, 501]);
