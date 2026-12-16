import type { Context } from 'hono';
import { z } from 'zod';
import { isValidQuietHoursRange } from '../../core/account-protector.js';
import type { MediaGatewayRuntime } from '../../core/media/runtime.js';
import type { EndpointOverrides } from '../../core/presets.js';
import { isProtectedRemoveParamPath } from '../../core/proxy/param-sanitizer.js';
import type { RuntimeState } from '../../core/runtime-state.js';
import type { SelfHostedTelemetryPoller } from '../../core/self-hosted-poller.js';
import {
  validateUpstreamBaseUrl,
  validateUpstreamBaseUrlWithDns,
} from '../../core/ssrf.js';
import {
  validateHealthProbeExpectedStatus,
  validateHealthProbePath,
} from '../../core/upstream.js';
import type { UsagePoller } from '../../core/usage-poller.js';
import type { MagpiePluginManager } from '../../core/magpie-plugins/index.js';
import type { MerchantPortalRepository } from '../../db/merchant-portal-repo.js';
import type { FlashRepository } from '../../db/repositories.js';
import type { FlashDatabase } from '../../db/sqlite.js';

export { validateUpstreamBaseUrl, validateUpstreamBaseUrlWithDns };

export interface ChannelsRouteDeps {
  db?: FlashDatabase;
  repo: FlashRepository;
  runtime: RuntimeState;
  usagePoller?: UsagePoller;
  selfHostedPoller?: SelfHostedTelemetryPoller;
  merchantPortal?: MerchantPortalRepository;
  magpiePlugins?: MagpiePluginManager;
  mediaRuntime?: MediaGatewayRuntime;
}

const protocolEnum = z.enum([
  'openai-chat',
  'openai-responses',
  'anthropic',
  'gemini',
  'openai-embeddings',
  'openai-rerank',
  'openai-images',
  'openai-audio-speech',
  'openai-audio-transcriptions',
]);
const authTypeEnum = z.enum(['bearer', 'x-api-key', 'custom-header', 'none']);
const quotaProbeTypeEnum = z.enum([
  'auto',
  'new-api',
  'sub2api',
  'openai-billing',
  'deepseek-balance',
  'opencode-go',
  'none',
]);
const presetEnum = z.enum([
  'opencode-go',
  'opendesign-go',
  'sub2api-relay',
  'new-api-relay',
  'deepseek-official',
  'gemini-official',
  'openrouter',
  'siliconflow',
  'openai-relay',
  'magpie-plugin',
  'magpie-local',
  'vllm',
  'sglang',
  'ollama',
  'llamacpp',
  'claude-sub-relay',
  'codex-sub-relay',
  'custom',
]);
const visibilityEnum = z.enum(['public', 'invite', 'team', 'private']);
const sourceTypeEnum = z.enum([
  'official_payg',
  'subscription_relay',
  'self_hosted',
]);
const engineTypeEnum = z.enum([
  'auto',
  'vllm',
  'sglang',
  'ollama',
  'llamacpp',
  'openai-compatible',
  'cloud',
]);
const concurrencyModeEnum = z.enum(['manual', 'auto']);
const promptCacheInjectModeEnum = z.enum(['off', 'auto_inject']);
const removeParamPathSchema = z
  .string()
  .trim()
  .min(1)
  .max(120)
  .refine(
    (v) =>
      /^[A-Za-z0-9_$-]+(?:\.[A-Za-z0-9_$-]+)*$/.test(v) &&
      !v
        .split('.')
        .some((seg) => seg === '__proto__' || seg === 'prototype' || seg === 'constructor'),
    { message: 'removeParams 参数路径格式无效（仅支持字母数字、下划线、短横线与点路径）' },
  )
  .refine((v) => !isProtectedRemoveParamPath(v), {
    message:
      'removeParams 禁止剥离核心协议或预算封顶受保护字段（如 model、messages、stream_options、max_tokens、generationConfig.maxOutputTokens 等）',
  });
const protectionPresetEnum = z.enum([
  'conservative',
  'balanced',
  'aggressive',
  'custom',
]);

const protectionPolicySchema = z
  .object({
    preset: protectionPresetEnum.optional(),
    maxActiveSessions: z.number().int().min(1).max(500).optional(),
    sessionIdleReleaseSec: z.number().int().min(30).max(86_400).optional(),
    minIntervalMs: z.number().int().min(0).max(60_000).optional(),
    jitterMs: z.number().int().min(0).max(60_000).optional(),
    maxInlineWaitMs: z.number().int().min(0).max(10_000).optional(),
    windows: z
      .object({
        rolling5hMaxRequests: z
          .number()
          .int()
          .min(1)
          .max(10_000_000)
          .nullable()
          .optional(),
        rolling5hMaxTokens: z
          .number()
          .int()
          .min(1)
          .max(100_000_000_000)
          .nullable()
          .optional(),
        dailyMaxRequests: z
          .number()
          .int()
          .min(1)
          .max(10_000_000)
          .nullable()
          .optional(),
        weeklyMaxCostCny: z
          .number()
          .positive()
          .max(1_000_000)
          .nullable()
          .optional(),
      })
      .optional(),
    guardPercent: z.number().int().min(10).max(100).optional(),
    quietHoursBeijing: z
      .string()
      .refine((v) => !v.trim() || isValidQuietHoursRange(v.trim()), {
        message: '静默时段格式需为起止不同的 HH:MM-HH:MM（如 02:30-06:30）',
      })
      .nullable()
      .optional(),
    stripGatewayUserAgent: z.boolean().optional(),
  })
  .optional();

export function allowPrivateNetworkForContext(c: Context): boolean {
  const user = c.get('user');
  if (user?.role === 'operator') return true;
  if (Boolean(c.get('authLoopbackBypass'))) return true;
  return false;
}

export function isSameOriginUrl(aRaw: string, bRaw: string): boolean {
  try {
    return new URL(aRaw.trim()).origin === new URL(bRaw.trim()).origin;
  } catch {
    return false;
  }
}

const modelMapSchema = z
  .record(z.string().min(1).max(120), z.string().min(1).max(160))
  .refine((obj) => Object.keys(obj).length <= 60, {
    message: '模型映射最多支持 60 条',
  })
  .optional();

const endpointOverridesSchema = z
  .object({
    'openai-chat': z.string().max(256).optional(),
    'openai-responses': z.string().max(256).optional(),
    anthropic: z.string().max(256).optional(),
    gemini: z.string().max(256).optional(),
    'openai-embeddings': z.string().max(256).optional(),
    'openai-rerank': z.string().max(256).optional(),
    'openai-images': z.string().max(256).optional(),
    'openai-audio-speech': z.string().max(256).optional(),
    'openai-audio-transcriptions': z.string().max(256).optional(),
    models: z.string().max(256).optional(),
  })
  .optional();

const HTTP_HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

const httpUrlSchema = z
  .string()
  .url('请输入有效的 Base URL（需包含 http:// 或 https://）')
  .refine(
    (val) => {
      try {
        const u = new URL(val);
        return u.protocol === 'http:' || u.protocol === 'https:';
      } catch {
        return false;
      }
    },
    { message: 'Base URL 仅支持 http:// 或 https:// 协议' },
  );

const extraHeadersSchema = z
  .record(z.string(), z.string())
  .refine(
    (obj) =>
      Object.keys(obj).every((k) => {
        const trimmed = k.trim();
        return !trimmed || HTTP_HEADER_NAME_RE.test(trimmed);
      }),
    { message: '额外请求头名称包含非法字符（仅支持 ASCII Token 字符）' },
  )
  .optional();

const authHeaderNameSchema = z
  .string()
  .max(80)
  .refine((v) => !v.trim() || HTTP_HEADER_NAME_RE.test(v.trim()), {
    message: '自定义鉴权头名称包含非法字符',
  });

export const channelBaseShape = {
  name: z.string().min(1, '请输入渠道名称').max(80),
  providerPreset: presetEnum,
  providerLabel: z.string().max(60),
  baseUrl: z.string().max(512),
  apiKey: z.string().max(512),
  apiKeys: z
    .array(z.string().max(512))
    .max(50, '单个渠道最多支持配置 50 个轮询 API Key'),
  authType: authTypeEnum,
  authHeaderName: authHeaderNameSchema,
  upstreamModel: z.string().max(160),
  modelPatterns: z.array(z.string().min(1).max(120)).max(30),
  protocols: z.array(protocolEnum).min(1, '至少选择一个支持的协议'),
  endpointOverrides: endpointOverridesSchema,
  extraHeaders: extraHeadersSchema,
  channelGroup: z.string().max(60),
  modelMap: modelMapSchema,
  quotaProbeType: quotaProbeTypeEnum,
  lowBalanceGuardCny: z.number().min(0).max(1_000_000).nullable(),
  tier: z.number().int().min(1).max(9),
  weight: z.number().int().min(1).max(1000),
  maxConcurrency: z.number().int().min(1).max(500),
  rpmLimit: z.number().int().min(1).max(10_000).nullable(),
  quotaGuardPercent: z.number().int().min(10).max(100).nullable(),
  healthProbePath: z
    .string()
    .max(200)
    .refine((v) => validateHealthProbePath(v).ok, {
      message: '自定义健康探针路径需为以 / 开头的安全同源相对路径（禁止完整 URL、// 或 ..）',
    }),
  healthProbeExpectedStatus: z
    .string()
    .max(64)
    .refine((v) => validateHealthProbeExpectedStatus(v).ok, {
      message: '期望状态码格式无效（支持如 200、200,204 或 2xx）',
    }),
  enabled: z.boolean(),
  notes: z.string().max(300),
  ownerMerchantId: z
    .string()
    .trim()
    .min(1, '所属商家 ID 不能为空')
    .max(80),
  visibility: visibilityEnum,
  sourceType: sourceTypeEnum,
  merchantMultiplier: z
    .number()
    .min(0.01, '商家倍率需在 0.01 ~ 100 之间')
    .max(100, '商家倍率需在 0.01 ~ 100 之间'),
  engineType: engineTypeEnum,
  maxContextTokens: z
    .number()
    .int()
    .min(512, '最大上下文长度需在 512 ~ 10,000,000 之间')
    .max(10_000_000, '最大上下文长度需在 512 ~ 10,000,000 之间')
    .nullable(),
  concurrencyMode: concurrencyModeEnum,
  minConcurrency: z.number().int().min(1).max(500),
  keepWarm: z.boolean(),
  protectionPolicy: protectionPolicySchema,
  allowResale: z.boolean(),
  allowPrivateTarget: z.boolean(),
  upstreamChannelId: z.string().trim().max(80).nullable(),
  removeParams: z.array(removeParamPathSchema).max(60),
  promptCacheInjectMode: promptCacheInjectModeEnum,
  maxActiveUsers: z.number().int().min(1).max(1000).nullable(),
  activeUserIdleSec: z.number().int().min(30).max(86_400),
  allowedPlanCodes: z.array(z.string().trim().min(1).max(64)).max(20),
  allowPaygAccess: z.boolean(),
  speedTier: z.enum(['standard', 'ultra_fast']),
};

export const createChannelSchema = z.object({
  ...channelBaseShape,
  providerPreset: presetEnum.default('custom'),
  providerLabel: z.string().max(60).optional(),
  baseUrl: z.string().max(512).optional().default(''),
  apiKey: z.string().max(512).optional().default(''),
  apiKeys: z
    .array(z.string().max(512))
    .max(50, '单个渠道最多支持配置 50 个轮询 API Key')
    .optional(),
  authType: authTypeEnum.default('bearer'),
  authHeaderName: authHeaderNameSchema.optional().default(''),
  upstreamModel: z.string().max(160).optional().default('*'),
  modelPatterns: z.array(z.string().min(1).max(120)).max(30).optional().default([]),
  protocols: z.array(protocolEnum).min(1, '至少选择一个支持的协议').optional(),
  channelGroup: z.string().max(60).optional(),
  quotaProbeType: quotaProbeTypeEnum.optional(),
  lowBalanceGuardCny: z.number().min(0).max(1_000_000).nullable().optional(),
  tier: z.number().int().min(1).max(9).default(1),
  weight: z.number().int().min(1).max(1000).default(100),
  maxConcurrency: z.number().int().min(1).max(500).default(6),
  rpmLimit: z.number().int().min(1).max(10_000).nullable().optional(),
  quotaGuardPercent: z.number().int().min(10).max(100).nullable().optional(),
  healthProbePath: channelBaseShape.healthProbePath.optional(),
  healthProbeExpectedStatus: channelBaseShape.healthProbeExpectedStatus.optional(),
  enabled: z.boolean().default(true),
  notes: z.string().max(300).optional().default(''),
  ownerMerchantId: channelBaseShape.ownerMerchantId.optional(),
  visibility: visibilityEnum.optional(),
  sourceType: sourceTypeEnum.optional(),
  merchantMultiplier: channelBaseShape.merchantMultiplier.optional(),
  engineType: engineTypeEnum.optional(),
  maxContextTokens: channelBaseShape.maxContextTokens.optional(),
  concurrencyMode: concurrencyModeEnum.optional(),
  minConcurrency: channelBaseShape.minConcurrency.optional(),
  keepWarm: z.boolean().optional(),
  allowResale: z.boolean().optional(),
  allowPrivateTarget: z.boolean().optional(),
  upstreamChannelId: z.string().trim().max(80).nullable().optional(),
  removeParams: z.array(removeParamPathSchema).max(60).optional().default([]),
  promptCacheInjectMode: promptCacheInjectModeEnum.optional().default('off'),
  maxActiveUsers: channelBaseShape.maxActiveUsers.optional(),
  activeUserIdleSec: channelBaseShape.activeUserIdleSec.optional(),
  allowedPlanCodes: channelBaseShape.allowedPlanCodes.optional().default([]),
  allowPaygAccess: z.boolean().optional(),
  speedTier: channelBaseShape.speedTier.optional(),
  riskAcknowledged: z.boolean().optional(),
  magpiePluginAccountId: z.string().trim().max(120).nullable().optional(),
});

export const updateChannelSchema = z.object(channelBaseShape).partial().extend({
  clearApiKey: z.boolean().optional(),
  forceRevokeRemovedKeys: z.boolean().optional(),
  riskAcknowledged: z.boolean().optional(),
  magpiePluginAccountId: z.string().trim().max(120).nullable().optional(),
});

export const probeModelsSchema = z.object({
  channelId: z.string().optional(),
  baseUrl: httpUrlSchema,
  apiKey: z.string().max(512).optional().default(''),
  authType: authTypeEnum.default('bearer'),
  authHeaderName: z.string().max(80).optional().default(''),
  sourceType: sourceTypeEnum.optional(),
  allowPrivateTarget: z.boolean().optional(),
  endpointOverrides: endpointOverridesSchema,
  extraHeaders: extraHeadersSchema,
});

export const detectEngineSchema = z.object({
  channelId: z.string().optional(),
  baseUrl: httpUrlSchema,
  apiKey: z.string().max(512).optional().default(''),
  authType: authTypeEnum.default('bearer'),
  authHeaderName: z.string().max(80).optional().default(''),
  allowPrivateTarget: z.boolean().optional(),
  extraHeaders: extraHeadersSchema,
});

export const probeQuotaSchema = z.object({
  channelId: z.string().optional(),
  baseUrl: httpUrlSchema,
  apiKey: z.string().max(512).optional().default(''),
  apiKeys: z
    .array(z.string().max(512))
    .max(50, '单个渠道最多支持配置 50 个轮询 API Key')
    .optional(),
  authType: authTypeEnum.default('bearer'),
  authHeaderName: authHeaderNameSchema.optional().default(''),
  providerPreset: presetEnum.optional().default('custom'),
  sourceType: sourceTypeEnum.optional(),
  quotaProbeType: quotaProbeTypeEnum.optional().default('auto'),
  allowPrivateTarget: z.boolean().optional(),
  extraHeaders: extraHeadersSchema,
});

export const unquarantineSchema = z.object({
  runTest: z.boolean().optional().default(true),
  model: z.string().max(160).optional(),
});

export const addTeamGrantSchema = z.object({
  targetIdentifier: z
    .string()
    .trim()
    .min(1, '请输入目标用户名、用户 ID 或钱包 ID')
    .max(120),
  note: z.string().max(200).optional().default(''),
});

export const createChannelInvitesSchema = z.object({
  count: z.number().int().min(1).max(50).optional().default(1),
  maxUses: z.number().int().min(1).max(10_000).optional().default(10),
  expiresInDays: z.number().int().min(1).max(3650).nullable().optional(),
  expiresAt: z.number().int().positive().nullable().optional(),
  note: z.string().max(200).optional().default(''),
});

export const updateChannelInviteSchema = z.object({
  enabled: z.boolean(),
});

export function cleanOverrides(overrides?: EndpointOverrides): EndpointOverrides {
  if (!overrides) return {};
  const cleaned: EndpointOverrides = {};
  for (const key of [
    'openai-chat',
    'openai-responses',
    'anthropic',
    'gemini',
    'openai-embeddings',
    'openai-rerank',
    'openai-images',
    'openai-audio-speech',
    'openai-audio-transcriptions',
    'models',
  ] as const) {
    const val = overrides[key]?.trim();
    if (val) cleaned[key] = val;
  }
  return cleaned;
}

export function cleanExtraHeaders(
  headers?: Record<string, string>,
): Record<string, string> {
  if (!headers) return {};
  const cleaned: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) {
    const key = k.trim();
    if (key) cleaned[key] = v.trim();
  }
  return cleaned;
}
