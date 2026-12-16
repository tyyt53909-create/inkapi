import type {
  ChannelPreset,
  ChannelProtocol,
  ChannelSourceType,
  ChannelVisibility,
  ConcurrencyMode,
  ProtectionPreset,
  ProviderPresetId,
  QuotaProbeType,
  SelfHostedEngineType,
} from '../../api';
import { inferChannelSourceType } from '../../utils/format';

export interface HeaderRow {
  key: string;
  value: string;
}

export interface ModelMapRow {
  source: string;
  target: string;
}

export const GROUP_PRESETS = ['default', 'monthly', 'relay'] as const;
export const CONTEXT_WINDOW_CHIPS = [16384, 32768, 65536, 131072] as const;

export const QUOTA_PROBE_OPTIONS: Array<{
  value: QuotaProbeType;
  label: string;
}> = [
  { value: 'auto', label: '自动识别（推荐）' },
  { value: 'new-api', label: 'New-API / One-API 令牌余额（/api/usage/token）' },
  { value: 'sub2api', label: 'Sub2API 用量与余额（/v1/usage）' },
  { value: 'openai-billing', label: 'OpenAI 兼容账单（/dashboard/billing）' },
  { value: 'deepseek-balance', label: 'DeepSeek 官方余额' },
  { value: 'opencode-go', label: 'OpenCode Go 水位' },
  { value: 'none', label: '关闭探针' },
];

export const LEGACY_HIDDEN_CREATION_PRESETS: ReadonlySet<ProviderPresetId> =
  new Set(['claude-sub-relay', 'codex-sub-relay']);

export const RELAY_POOL_PRESET_IDS: ReadonlySet<ProviderPresetId> = new Set([
  'sub2api-relay',
  'new-api-relay',
]);

export const SOURCE_CATEGORY_OPTIONS: Array<{
  value: ChannelSourceType;
  label: string;
}> = [
  { value: 'official_payg', label: '官方按量' },
  { value: 'self_hosted', label: '自部署模型' },
  { value: 'subscription_relay', label: '中转池 / 订阅' },
];

export const ENGINE_TYPE_OPTIONS: Array<{
  value: Exclude<SelfHostedEngineType, 'cloud'>;
  label: string;
}> = [
  { value: 'auto', label: '自动识别 (auto)' },
  { value: 'vllm', label: 'vLLM' },
  { value: 'sglang', label: 'SGLang' },
  { value: 'ollama', label: 'Ollama' },
  { value: 'llamacpp', label: 'llama.cpp' },
  { value: 'openai-compatible', label: 'OpenAI 兼容接口' },
];

export const CONCURRENCY_MODE_OPTIONS: Array<{
  value: ConcurrencyMode;
  label: string;
}> = [
  { value: 'auto', label: '自动调优 AIMD' },
  { value: 'manual', label: '手动固定' },
];

export const PROTECTION_PRESET_OPTIONS: Array<{
  value: ProtectionPreset;
  label: string;
}> = [
  { value: 'conservative', label: '稳健养号' },
  { value: 'balanced', label: '均衡' },
  { value: 'aggressive', label: '激进' },
  { value: 'custom', label: '自定义' },
];

export const PROTECTION_TEMPLATES: Record<
  Exclude<ProtectionPreset, 'custom'>,
  {
    maxActiveSessions: number;
    minIntervalMs: number;
    jitterMs: number;
    guardPercent: number;
    rolling5hMaxRequests: number;
    dailyMaxRequests: number;
    quietHoursBeijing: string;
  }
> = {
  conservative: {
    maxActiveSessions: 3,
    minIntervalMs: 1500,
    jitterMs: 1200,
    guardPercent: 85,
    rolling5hMaxRequests: 80,
    dailyMaxRequests: 300,
    quietHoursBeijing: '02:30-06:30',
  },
  balanced: {
    maxActiveSessions: 5,
    minIntervalMs: 800,
    jitterMs: 600,
    guardPercent: 85,
    rolling5hMaxRequests: 150,
    dailyMaxRequests: 600,
    quietHoursBeijing: '',
  },
  aggressive: {
    maxActiveSessions: 10,
    minIntervalMs: 200,
    jitterMs: 200,
    guardPercent: 90,
    rolling5hMaxRequests: 300,
    dailyMaxRequests: 1200,
    quietHoursBeijing: '',
  },
};

export const FALLBACK_STAGE3_PRESETS: ChannelPreset[] = [
  {
    id: 'vllm',
    name: 'vLLM 推理集群',
    providerLabel: 'vLLM',
    description: 'vLLM 高吞吐推理服务（支持 PagedAttention 与 Metrics 探针）',
    defaultBaseUrl: 'http://127.0.0.1:8000',
    defaultModel: '*',
    defaultProtocols: ['openai-chat'],
    defaultTier: 1,
    defaultWeight: 100,
    defaultMaxConcurrency: 16,
    defaultRpmLimit: null,
    defaultQuotaGuardPercent: null,
    defaultAuthType: 'none',
    defaultQuotaProbeType: 'none',
    defaultChannelGroup: 'default',
    defaultSourceType: 'self_hosted',
    defaultEngineType: 'vllm',
    defaultConcurrencyMode: 'auto',
    defaultMinConcurrency: 1,
    defaultKeepWarm: false,
    defaultEndpointOverrides: {},
    defaultExtraHeaders: {},
  },
  {
    id: 'sglang',
    name: 'SGLang 推理引擎',
    providerLabel: 'SGLang',
    description: 'SGLang RadixAttention 高命中前缀缓存集群',
    defaultBaseUrl: 'http://127.0.0.1:30000',
    defaultModel: '*',
    defaultProtocols: ['openai-chat'],
    defaultTier: 1,
    defaultWeight: 100,
    defaultMaxConcurrency: 16,
    defaultRpmLimit: null,
    defaultQuotaGuardPercent: null,
    defaultAuthType: 'none',
    defaultQuotaProbeType: 'none',
    defaultChannelGroup: 'default',
    defaultSourceType: 'self_hosted',
    defaultEngineType: 'sglang',
    defaultConcurrencyMode: 'auto',
    defaultMinConcurrency: 1,
    defaultKeepWarm: false,
    defaultEndpointOverrides: {},
    defaultExtraHeaders: {},
  },
  {
    id: 'ollama',
    name: 'Ollama 本地模型',
    providerLabel: 'Ollama',
    description: '本地或局域网 Ollama 实例（支持热加载监测与常驻保活）',
    defaultBaseUrl: 'http://127.0.0.1:11434',
    defaultModel: '*',
    defaultProtocols: ['openai-chat'],
    defaultTier: 1,
    defaultWeight: 100,
    defaultMaxConcurrency: 4,
    defaultRpmLimit: null,
    defaultQuotaGuardPercent: null,
    defaultAuthType: 'none',
    defaultQuotaProbeType: 'none',
    defaultChannelGroup: 'default',
    defaultSourceType: 'self_hosted',
    defaultEngineType: 'ollama',
    defaultConcurrencyMode: 'auto',
    defaultMinConcurrency: 1,
    defaultKeepWarm: true,
    defaultEndpointOverrides: {},
    defaultExtraHeaders: {},
  },
  {
    id: 'llamacpp',
    name: 'llama.cpp',
    providerLabel: 'llama.cpp',
    description: 'llama-server 轻量推理服务（自动探测并发槽位）',
    defaultBaseUrl: 'http://127.0.0.1:8080',
    defaultModel: '*',
    defaultProtocols: ['openai-chat'],
    defaultTier: 1,
    defaultWeight: 100,
    defaultMaxConcurrency: 4,
    defaultRpmLimit: null,
    defaultQuotaGuardPercent: null,
    defaultAuthType: 'none',
    defaultQuotaProbeType: 'none',
    defaultChannelGroup: 'default',
    defaultSourceType: 'self_hosted',
    defaultEngineType: 'llamacpp',
    defaultConcurrencyMode: 'auto',
    defaultMinConcurrency: 1,
    defaultKeepWarm: false,
    defaultEndpointOverrides: {},
    defaultExtraHeaders: {},
  },
  {
    id: 'magpie-plugin',
    name: 'Magpie 订阅插件',
    providerLabel: 'Magpie 订阅插件',
    description:
      '通过 Magpie / OpenCode 订阅插件登录不同订阅账号（优先原生运行，支持本机 Magpie 桥接）',
    defaultBaseUrl: '',
    defaultModel: '*',
    defaultProtocols: ['openai-chat', 'anthropic', 'openai-responses'],
    defaultTier: 1,
    defaultWeight: 100,
    defaultMaxConcurrency: 4,
    defaultRpmLimit: null,
    defaultQuotaGuardPercent: 85,
    defaultAuthType: 'none',
    defaultQuotaProbeType: 'auto',
    defaultChannelGroup: 'default',
    defaultSourceType: 'subscription_relay',
    defaultProtectionPreset: 'conservative',
    defaultEndpointOverrides: {},
    defaultExtraHeaders: {},
  },
  {
    id: 'sub2api-relay',
    name: 'Sub2API 中转池',
    providerLabel: 'Sub2API',
    description:
      '接入 Sub2API 订阅中转密钥充当用量池，支持多 Key 轮询汇总剩余额度与空 Key 自动避让',
    defaultBaseUrl: '',
    defaultModel: '*',
    defaultProtocols: ['openai-chat', 'anthropic', 'openai-responses'],
    defaultTier: 1,
    defaultWeight: 100,
    defaultMaxConcurrency: 6,
    defaultRpmLimit: null,
    defaultQuotaGuardPercent: null,
    defaultAuthType: 'bearer',
    defaultQuotaProbeType: 'sub2api',
    defaultChannelGroup: 'default',
    defaultSourceType: 'subscription_relay',
    defaultProtectionPreset: 'balanced',
    defaultEndpointOverrides: {},
    defaultExtraHeaders: {},
  },
  {
    id: 'new-api-relay',
    name: 'New-API / One-API 中转池',
    providerLabel: 'New-API',
    description:
      '接入 New-API / One-API / VoAPI 密钥充当用量池，原生查询 /api/usage/token 剩余额度并支持多 Key 汇总',
    defaultBaseUrl: '',
    defaultModel: '*',
    defaultProtocols: ['openai-chat', 'anthropic', 'openai-responses'],
    defaultTier: 1,
    defaultWeight: 100,
    defaultMaxConcurrency: 8,
    defaultRpmLimit: null,
    defaultQuotaGuardPercent: null,
    defaultAuthType: 'bearer',
    defaultQuotaProbeType: 'new-api',
    defaultChannelGroup: 'default',
    defaultSourceType: 'subscription_relay',
    defaultProtectionPreset: 'balanced',
    defaultEndpointOverrides: {},
    defaultExtraHeaders: {},
  },
  {
    id: 'claude-sub-relay',
    name: 'Claude 订阅转发',
    providerLabel: 'Claude 订阅',
    description: 'Claude 订阅中转号（默认启用稳健养号策略）',
    defaultBaseUrl: '',
    defaultModel: '*',
    defaultProtocols: ['anthropic'],
    defaultTier: 1,
    defaultWeight: 100,
    defaultMaxConcurrency: 2,
    defaultRpmLimit: null,
    defaultQuotaGuardPercent: null,
    defaultAuthType: 'bearer',
    defaultQuotaProbeType: 'sub2api',
    defaultChannelGroup: 'default',
    defaultSourceType: 'subscription_relay',
    defaultProtectionPreset: 'conservative',
    defaultEndpointOverrides: {},
    defaultExtraHeaders: {},
  },
  {
    id: 'codex-sub-relay',
    name: 'Codex / ChatGPT 订阅转发',
    providerLabel: 'Codex 订阅',
    description: 'Codex / ChatGPT 订阅中转号（默认启用稳健养号策略）',
    defaultBaseUrl: '',
    defaultModel: '*',
    defaultProtocols: ['openai-responses', 'openai-chat'],
    defaultTier: 1,
    defaultWeight: 100,
    defaultMaxConcurrency: 2,
    defaultRpmLimit: null,
    defaultQuotaGuardPercent: null,
    defaultAuthType: 'bearer',
    defaultQuotaProbeType: 'sub2api',
    defaultChannelGroup: 'default',
    defaultSourceType: 'subscription_relay',
    defaultProtectionPreset: 'conservative',
    defaultEndpointOverrides: {},
    defaultExtraHeaders: {},
  },
];

export const PROTOCOL_OPTIONS: Array<{ id: ChannelProtocol; label: string }> = [
  { id: 'openai-chat', label: 'OpenAI Chat' },
  { id: 'anthropic', label: 'Anthropic Messages' },
  { id: 'openai-responses', label: 'OpenAI Responses' },
  { id: 'gemini', label: 'Google Gemini (/v1beta)' },
  { id: 'openai-embeddings', label: 'OpenAI Embeddings' },
  { id: 'openai-rerank', label: 'Rerank 检索重排' },
  { id: 'openai-images', label: 'Images 文生图' },
  { id: 'openai-audio-speech', label: 'TTS 语音合成' },
  { id: 'openai-audio-transcriptions', label: 'ASR 语音转写' },
];

export const VISIBILITY_OPTIONS: Array<{
  value: ChannelVisibility;
  label: string;
}> = [
  { value: 'public', label: '公开' },
  { value: 'invite', label: '凭邀请' },
  { value: 'team', label: '团队' },
  { value: 'private', label: '私有' },
];

export const PRESET_DISPLAY_ORDER: Record<ProviderPresetId, number> = {
  'deepseek-official': 10,
  'gemini-official': 15,
  openrouter: 17,
  siliconflow: 18,
  'openai-relay': 20,
  vllm: 30,
  sglang: 40,
  ollama: 50,
  llamacpp: 60,
  'magpie-local': 70,
  'magpie-plugin': 72,
  'sub2api-relay': 75,
  'new-api-relay': 78,
  'claude-sub-relay': 80,
  'codex-sub-relay': 90,
  'opencode-go': 100,
  'opendesign-go': 110,
  custom: 999,
};

export function resolvePresetSourceType(
  preset: ChannelPreset,
): ChannelSourceType {
  return inferChannelSourceType({
    sourceType: preset.defaultSourceType,
    providerPreset: preset.id,
    tier: preset.defaultTier,
  });
}
