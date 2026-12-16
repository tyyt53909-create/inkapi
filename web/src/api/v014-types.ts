import type {
  ChannelProtocol,
  ChannelSourceType,
} from './channel-types';
import type {
  CreateSelfKeyPayload,
  CreditsSettings,
  UpdateSelfKeyPayload,
} from './domain-types';

export interface CatalogModelItem {
  id: string;
  label: string;
  offPeakDiscount: boolean;
  minMultiplier: number;
  maxMultiplier: number;
  inputPerMCny: number;
  outputPerMCny: number;
  cacheReadPerMCny: number;
  perRequestCny?: number;
  inputPerMCredits: number;
  outputPerMCredits: number;
  cacheReadPerMCredits: number;
  perRequestCredits?: number;
  sourceTypes: ChannelSourceType[];
  protocols: ChannelProtocol[];
  reputationScore: number | null;
  successRate: number | null;
  ttftMs: number | null;
}

export interface ModelsCatalogResponse {
  models: CatalogModelItem[];
  publicModelId: string;
  credits: CreditsSettings;
}

export type PlaygroundMessageRole = 'system' | 'user' | 'assistant';

export interface PlaygroundChatMessage {
  role: PlaygroundMessageRole;
  content: string;
}

export interface PlaygroundChatRequest {
  keyId: string;
  model: string;
  messages: PlaygroundChatMessage[];
  stream?: boolean;
  temperature?: number;
  maxTokens?: number;
}

export interface PlaygroundChatUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  totalTokens: number;
}

export interface PlaygroundStreamCallbacks {
  onDelta?: (delta: { content?: string; reasoningContent?: string }) => void;
}

export interface PlaygroundChatResult {
  requestId: string | null;
  sourceType: ChannelSourceType | null;
  content: string;
  reasoningContent: string;
  ttftMs: number | null;
  durationMs: number;
  tokensPerSec: number | null;
  usage: PlaygroundChatUsage | null;
}

export type LogStatusGroup = '2xx' | '4xx' | '429' | '5xx';
export type LogExportFormat = 'csv' | 'json';

export interface LogQueryFilters {
  limit?: number;
  offset?: number;
  channelId?: string;
  apiKeyId?: string;
  outcome?: string;
  protocol?: string;
  sourceType?: ChannelSourceType | string;
  model?: string;
  statusGroup?: LogStatusGroup | string;
  minDurationMs?: number;
  sinceMs?: number;
  untilMs?: number;
  range?: string;
  q?: string;
  [key: string]: string | number | undefined;
}

export interface LedgerExportFilters {
  kind?: string;
  sinceMs?: number;
  untilMs?: number;
  limit?: number;
}

export interface CreateSelfKeyPayloadV014 extends CreateSelfKeyPayload {
  allowedIps?: string[];
  modelAliases?: Record<string, string>;
}

export interface UpdateSelfKeyPayloadV014 extends UpdateSelfKeyPayload {
  allowedIps?: string[];
  modelAliases?: Record<string, string>;
}
