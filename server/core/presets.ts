export type ChannelProtocol =
  | 'openai-chat'
  | 'openai-responses'
  | 'anthropic'
  | 'gemini'
  | 'openai-embeddings'
  | 'openai-rerank'
  | 'openai-images'
  | 'openai-audio-speech'
  | 'openai-audio-transcriptions';

export type AuthType = 'bearer' | 'x-api-key' | 'custom-header' | 'none';

export type QuotaProbeType =
  | 'auto'
  | 'new-api'
  | 'sub2api'
  | 'openai-billing'
  | 'deepseek-balance'
  | 'opencode-go'
  | 'none';

export type ProviderPresetId =
  | 'opencode-go'
  | 'opendesign-go'
  | 'sub2api-relay'
  | 'new-api-relay'
  | 'deepseek-official'
  | 'gemini-official'
  | 'openrouter'
  | 'siliconflow'
  | 'openai-relay'
  | 'magpie-plugin'
  | 'magpie-local'
  | 'vllm'
  | 'sglang'
  | 'ollama'
  | 'llamacpp'
  | 'claude-sub-relay'
  | 'codex-sub-relay'
  | 'custom';

export interface EndpointOverrides {
  'openai-chat'?: string;
  'openai-responses'?: string;
  anthropic?: string;
  gemini?: string;
  'openai-embeddings'?: string;
  'openai-rerank'?: string;
  'openai-images'?: string;
  'openai-audio-speech'?: string;
  'openai-audio-transcriptions'?: string;
  models?: string;
}

export interface ChannelPreset {
  id: ProviderPresetId;
  name: string;
  providerLabel: string;
  description: string;
  defaultBaseUrl: string;
  defaultModel: string;
  defaultProtocols: ChannelProtocol[];
  defaultTier: number;
  defaultWeight: number;
  defaultMaxConcurrency: number;
  defaultMinConcurrency?: number;
  defaultConcurrencyMode?: 'manual' | 'auto';
  defaultKeepWarm?: boolean;
  defaultRpmLimit: number | null;
  defaultQuotaGuardPercent: number | null;
  defaultAuthType: AuthType;
  defaultQuotaProbeType?: QuotaProbeType;
  defaultSourceType?: 'official_payg' | 'subscription_relay' | 'self_hosted';
  defaultEngineType?:
    | 'auto'
    | 'vllm'
    | 'sglang'
    | 'ollama'
    | 'llamacpp'
    | 'openai-compatible'
    | 'cloud';
  defaultProtectionPreset?: 'conservative' | 'balanced' | 'aggressive' | 'custom';
  defaultChannelGroup?: string;
  defaultEndpointOverrides: EndpointOverrides;
  defaultExtraHeaders: Record<string, string>;
}

export const CHANNEL_PRESETS: ChannelPreset[] = [
  {
    id: 'opencode-go',
    name: 'OpenCode Go',
    providerLabel: 'OpenCode Go',
    description: '包月 Go 订阅计划，默认优先级 Tier 1',
    defaultBaseUrl: 'https://opencode.ai/zen/go/v1',
    defaultModel: 'deepseek-v4.1-flash',
    defaultProtocols: ['openai-chat', 'anthropic', 'openai-responses'],
    defaultTier: 1,
    defaultWeight: 100,
    defaultMaxConcurrency: 3,
    defaultRpmLimit: null,
    defaultQuotaGuardPercent: 85,
    defaultAuthType: 'bearer',
    defaultQuotaProbeType: 'opencode-go',
    defaultSourceType: 'subscription_relay',
    defaultEngineType: 'cloud',
    defaultChannelGroup: 'default',
    defaultEndpointOverrides: {},
    defaultExtraHeaders: {},
  },
  {
    id: 'opendesign-go',
    name: 'OpenDesign Go',
    providerLabel: 'OpenDesign Go',
    description: 'OpenDesign AMR 路由包月计划，原生双协议，默认 Tier 1',
    defaultBaseUrl: 'https://amr-link.open-design.ai',
    defaultModel: 'deepseek-v4.1-flash',
    defaultProtocols: ['openai-chat', 'anthropic'],
    defaultTier: 1,
    defaultWeight: 100,
    defaultMaxConcurrency: 6,
    defaultRpmLimit: null,
    defaultQuotaGuardPercent: null,
    defaultAuthType: 'bearer',
    defaultQuotaProbeType: 'auto',
    defaultSourceType: 'subscription_relay',
    defaultEngineType: 'cloud',
    defaultChannelGroup: 'default',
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
    defaultSourceType: 'subscription_relay',
    defaultEngineType: 'cloud',
    defaultProtectionPreset: 'balanced',
    defaultChannelGroup: 'default',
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
    defaultSourceType: 'subscription_relay',
    defaultEngineType: 'cloud',
    defaultProtectionPreset: 'balanced',
    defaultChannelGroup: 'default',
    defaultEndpointOverrides: {},
    defaultExtraHeaders: {},
  },
  {
    id: 'deepseek-official',
    name: 'DeepSeek 官方 API',
    providerLabel: 'DeepSeek 官方',
    description: '官方按量兜底通道（支持峰谷定价与三协议），默认 Tier 2',
    defaultBaseUrl: 'https://api.deepseek.com',
    defaultModel: 'deepseek-flash',
    defaultProtocols: ['openai-chat', 'openai-responses', 'anthropic'],
    defaultTier: 2,
    defaultWeight: 100,
    defaultMaxConcurrency: 10,
    defaultRpmLimit: null,
    defaultQuotaGuardPercent: null,
    defaultAuthType: 'bearer',
    defaultQuotaProbeType: 'deepseek-balance',
    defaultSourceType: 'official_payg',
    defaultEngineType: 'cloud',
    defaultChannelGroup: 'default',
    defaultEndpointOverrides: {},
    defaultExtraHeaders: {},
  },
  {
    id: 'gemini-official',
    name: 'Google Gemini 官方 API',
    providerLabel: 'Google Gemini',
    description:
      'Google AI Studio / Gemini 原生 /v1beta 通道（支持原生 Gemini、OpenAI 与 Anthropic 双向互译）',
    defaultBaseUrl: 'https://generativelanguage.googleapis.com',
    defaultModel: 'gemini-2.5-flash',
    defaultProtocols: ['gemini'],
    defaultTier: 2,
    defaultWeight: 100,
    defaultMaxConcurrency: 10,
    defaultRpmLimit: null,
    defaultQuotaGuardPercent: null,
    defaultAuthType: 'x-api-key',
    defaultQuotaProbeType: 'none',
    defaultSourceType: 'official_payg',
    defaultEngineType: 'cloud',
    defaultChannelGroup: 'default',
    defaultEndpointOverrides: {},
    defaultExtraHeaders: {},
  },
  {
    id: 'openrouter',
    name: 'OpenRouter 聚合平台',
    providerLabel: 'OpenRouter',
    description: 'OpenRouter 多模型聚合按量通道，支持全家族模型与 Embeddings 接入',
    defaultBaseUrl: 'https://openrouter.ai/api/v1',
    defaultModel: '*',
    defaultProtocols: ['openai-chat', 'openai-responses', 'openai-embeddings'],
    defaultTier: 2,
    defaultWeight: 100,
    defaultMaxConcurrency: 10,
    defaultRpmLimit: null,
    defaultQuotaGuardPercent: null,
    defaultAuthType: 'bearer',
    defaultQuotaProbeType: 'none',
    defaultSourceType: 'official_payg',
    defaultEngineType: 'cloud',
    defaultChannelGroup: 'default',
    defaultEndpointOverrides: {},
    defaultExtraHeaders: {},
  },
  {
    id: 'siliconflow',
    name: 'SiliconFlow 硅基流动',
    providerLabel: 'SiliconFlow',
    description:
      '国内高速推理、向量检索、Rerank 重排、FLUX 文生图与 CosyVoice/SenseVoice 语音通道',
    defaultBaseUrl: 'https://api.siliconflow.cn/v1',
    defaultModel: '*',
    defaultProtocols: [
      'openai-chat',
      'anthropic',
      'openai-embeddings',
      'openai-rerank',
      'openai-images',
      'openai-audio-speech',
      'openai-audio-transcriptions',
    ],
    defaultTier: 2,
    defaultWeight: 100,
    defaultMaxConcurrency: 10,
    defaultRpmLimit: null,
    defaultQuotaGuardPercent: null,
    defaultAuthType: 'bearer',
    defaultQuotaProbeType: 'none',
    defaultSourceType: 'official_payg',
    defaultEngineType: 'cloud',
    defaultChannelGroup: 'default',
    defaultEndpointOverrides: {},
    defaultExtraHeaders: {},
  },
  {
    id: 'openai-relay',
    name: '通用中转站（One-API / New-API）',
    providerLabel: '第三方中转',
    description:
      '兼容 One-API / New-API / VoAPI / Flash Studio 级联，支持多模型透传与余额自动拉取',
    defaultBaseUrl: '',
    defaultModel: '*',
    defaultProtocols: ['openai-chat', 'anthropic', 'openai-responses'],
    defaultTier: 1,
    defaultWeight: 100,
    defaultMaxConcurrency: 6,
    defaultRpmLimit: null,
    defaultQuotaGuardPercent: null,
    defaultAuthType: 'bearer',
    defaultQuotaProbeType: 'openai-billing',
    defaultSourceType: 'official_payg',
    defaultEngineType: 'cloud',
    defaultChannelGroup: 'default',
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
    defaultSourceType: 'subscription_relay',
    defaultEngineType: 'cloud',
    defaultProtectionPreset: 'conservative',
    defaultChannelGroup: 'default',
    defaultEndpointOverrides: {},
    defaultExtraHeaders: {},
  },
  {
    id: 'magpie-local',
    name: 'Magpie 本地网关',
    providerLabel: 'Magpie',
    description: '接入本机或局域网 Magpie 网关（默认 127.0.0.1:3425，支持三协议与拉取模型）',
    defaultBaseUrl: 'http://127.0.0.1:3425',
    defaultModel: 'deepseek-v4.1-flash',
    defaultProtocols: ['openai-chat', 'anthropic', 'openai-responses'],
    defaultTier: 2,
    defaultWeight: 100,
    defaultMaxConcurrency: 6,
    defaultRpmLimit: null,
    defaultQuotaGuardPercent: null,
    defaultAuthType: 'none',
    defaultQuotaProbeType: 'auto',
    defaultSourceType: 'self_hosted',
    defaultEngineType: 'openai-compatible',
    defaultChannelGroup: 'default',
    defaultEndpointOverrides: {},
    defaultExtraHeaders: {},
  },
  {
    id: 'vllm',
    name: 'vLLM 推理集群',
    providerLabel: 'vLLM',
    description: '自部署 vLLM OpenAI 兼容推理集群，支持 /metrics KV Cache 采集与 AIMD 自动并发',
    defaultBaseUrl: 'http://127.0.0.1:8000',
    defaultModel: '*',
    defaultProtocols: ['openai-chat'],
    defaultTier: 1,
    defaultWeight: 100,
    defaultMaxConcurrency: 16,
    defaultMinConcurrency: 1,
    defaultConcurrencyMode: 'auto',
    defaultRpmLimit: null,
    defaultQuotaGuardPercent: null,
    defaultAuthType: 'none',
    defaultQuotaProbeType: 'none',
    defaultSourceType: 'self_hosted',
    defaultEngineType: 'vllm',
    defaultChannelGroup: 'default',
    defaultEndpointOverrides: {},
    defaultExtraHeaders: {},
  },
  {
    id: 'sglang',
    name: 'SGLang 推理集群',
    providerLabel: 'SGLang',
    description: '自部署 SGLang RadixAttention 推理引擎，支持前缀缓存命中采集与 AIMD 自动并发',
    defaultBaseUrl: 'http://127.0.0.1:30000',
    defaultModel: '*',
    defaultProtocols: ['openai-chat'],
    defaultTier: 1,
    defaultWeight: 100,
    defaultMaxConcurrency: 16,
    defaultMinConcurrency: 1,
    defaultConcurrencyMode: 'auto',
    defaultRpmLimit: null,
    defaultQuotaGuardPercent: null,
    defaultAuthType: 'none',
    defaultQuotaProbeType: 'none',
    defaultSourceType: 'self_hosted',
    defaultEngineType: 'sglang',
    defaultChannelGroup: 'default',
    defaultEndpointOverrides: {},
    defaultExtraHeaders: {},
  },
  {
    id: 'ollama',
    name: 'Ollama 本地/局域网模型',
    providerLabel: 'Ollama',
    description: '接入本机或局域网 Ollama，支持 /api/ps 显存热加载感知与 30 分钟保活',
    defaultBaseUrl: 'http://127.0.0.1:11434',
    defaultModel: '*',
    defaultProtocols: ['openai-chat'],
    defaultTier: 1,
    defaultWeight: 100,
    defaultMaxConcurrency: 4,
    defaultMinConcurrency: 1,
    defaultConcurrencyMode: 'auto',
    defaultKeepWarm: true,
    defaultRpmLimit: null,
    defaultQuotaGuardPercent: null,
    defaultAuthType: 'none',
    defaultQuotaProbeType: 'none',
    defaultSourceType: 'self_hosted',
    defaultEngineType: 'ollama',
    defaultChannelGroup: 'default',
    defaultEndpointOverrides: {},
    defaultExtraHeaders: {},
  },
  {
    id: 'llamacpp',
    name: 'llama.cpp (llama-server)',
    providerLabel: 'llama.cpp',
    description: '自部署 llama.cpp llama-server，自动读取 /props 槽位与 /slots 实时并发',
    defaultBaseUrl: 'http://127.0.0.1:8080',
    defaultModel: '*',
    defaultProtocols: ['openai-chat'],
    defaultTier: 1,
    defaultWeight: 100,
    defaultMaxConcurrency: 4,
    defaultMinConcurrency: 1,
    defaultConcurrencyMode: 'auto',
    defaultRpmLimit: null,
    defaultQuotaGuardPercent: null,
    defaultAuthType: 'none',
    defaultQuotaProbeType: 'none',
    defaultSourceType: 'self_hosted',
    defaultEngineType: 'llamacpp',
    defaultChannelGroup: 'default',
    defaultEndpointOverrides: {},
    defaultExtraHeaders: {},
  },
  {
    id: 'claude-sub-relay',
    name: 'Claude 订阅转发号',
    providerLabel: 'Claude 订阅转发',
    description: 'Anthropic 协议订阅转发渠道，默认启用稳健养号护盾与封号秒切隔离',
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
    defaultSourceType: 'subscription_relay',
    defaultEngineType: 'cloud',
    defaultProtectionPreset: 'conservative',
    defaultChannelGroup: 'default',
    defaultEndpointOverrides: {},
    defaultExtraHeaders: {},
  },
  {
    id: 'codex-sub-relay',
    name: 'Codex / ChatGPT 订阅转发号',
    providerLabel: 'Codex 订阅转发',
    description: 'OpenAI Responses / Chat 协议订阅转发渠道，默认启用稳健养号护盾与封号秒切隔离',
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
    defaultSourceType: 'subscription_relay',
    defaultEngineType: 'cloud',
    defaultProtectionPreset: 'conservative',
    defaultChannelGroup: 'default',
    defaultEndpointOverrides: {},
    defaultExtraHeaders: {},
  },
  {
    id: 'custom',
    name: '自定义提供商',
    providerLabel: '',
    description: '自由配置任意 OpenAI / Responses / Anthropic 兼容上游',
    defaultBaseUrl: '',
    defaultModel: 'deepseek-v4.1-flash',
    defaultProtocols: ['openai-chat'],
    defaultTier: 1,
    defaultWeight: 100,
    defaultMaxConcurrency: 6,
    defaultRpmLimit: null,
    defaultQuotaGuardPercent: null,
    defaultAuthType: 'bearer',
    defaultQuotaProbeType: 'auto',
    defaultSourceType: 'official_payg',
    defaultEngineType: 'cloud',
    defaultChannelGroup: 'default',
    defaultEndpointOverrides: {},
    defaultExtraHeaders: {},
  },
];

export function getPresetById(id: string): ChannelPreset | undefined {
  return CHANNEL_PRESETS.find((preset) => preset.id === id);
}
