import type { AuthType, ChannelProtocol } from './channel-types';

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

export interface DetectorChallenge {
  id: string;
  expected_count: number;
  prompt: string;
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
  decision: 'scored' | 'partial' | 'unscorable' | 'not_model' | 'failed';
  prediction: string;
  predictionName: string;
  familyPrediction: string;
  familyPredictionName: string;
  probability: number | null;
  probabilityStatus: 'unavailable' | 'reference_calibrated';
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

export interface RunDetectorPayload {
  channelId?: string;
  adHoc?: {
    baseUrl: string;
    apiKey?: string;
    authType?: AuthType;
    authHeaderName?: string;
    protocol?: 'openai-chat' | 'openai-responses' | 'anthropic' | 'gemini';
  };
  targetModel: string;
  referenceModelId?: string | null;
  protocol?: 'openai-chat' | 'openai-responses' | 'anthropic' | 'gemini';
  mode: DetectorMode;
}
