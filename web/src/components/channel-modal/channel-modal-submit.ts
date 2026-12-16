import type {
  AuthType,
  ChannelPayload,
  ChannelPreset,
  ChannelProtocol,
  ChannelSourceType,
  ChannelView,
  ChannelVisibility,
  ConcurrencyMode,
  ProtectionPreset,
  ProviderPresetId,
  QuotaProbeType,
  SelfHostedEngineType,
  SubscriptionProtectionPolicy,
} from '../../api';
import type { HeaderRow, ModelMapRow } from './channel-modal-constants';

export function validateMerchantRelativeOverrides(
  isMerchantPortal: boolean,
  overrides: Record<string, string>,
): string | null {
  if (!isMerchantPortal) return null;
  for (const val of Object.values(overrides)) {
    const trimmed = val.trim();
    if (!trimmed) continue;
    if (
      trimmed.includes('://') ||
      /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(trimmed)
    ) {
      return '商家渠道端点覆盖仅支持相对路径（如 /v1/chat/completions），禁止填写完整 URL';
    }
  }
  return null;
}

const ALL_OVERRIDE_PROTOCOLS: readonly ChannelProtocol[] = [
  'openai-chat',
  'openai-responses',
  'anthropic',
  'gemini',
  'openai-embeddings',
  'openai-rerank',
  'openai-images',
  'openai-audio-speech',
  'openai-audio-transcriptions',
];

export function validateHealthProbeFields(
  rawPath: string,
  rawExpectedStatus: string,
): string | null {
  const p = rawPath.trim();
  if (p) {
    if (p.length > 200) {
      return '自定义健康探针路径不能超过 200 个字符';
    }
    if (
      !p.startsWith('/') ||
      p.startsWith('//') ||
      p.includes('://') ||
      p.includes('\\') ||
      p.includes('@') ||
      p.includes('#') ||
      /[\x00-\x20\x7f]/.test(p) ||
      /(?:^|\/)\.\.(?:\/|$|\?)/.test(p)
    ) {
      return '自定义健康探针路径需以单个 / 开头且为同源相对路径（如 /health 或 /v1/models）';
    }
    try {
      const decoded = decodeURIComponent(p.split('?')[0] ?? p);
      if (
        !decoded.startsWith('/') ||
        decoded.startsWith('//') ||
        decoded.includes('\\') ||
        decoded.includes('@') ||
        /[\x00-\x1f\x7f]/.test(decoded) ||
        /(?:^|\/)\.\.(?:\/|$)/.test(decoded)
      ) {
        return '自定义健康探针路径需以单个 / 开头且为同源相对路径（如 /health 或 /v1/models）';
      }
    } catch {
      return '自定义健康探针路径包含非法的百分号编码';
    }
  }
  const st = rawExpectedStatus.trim();
  if (st) {
    if (st.length > 64) {
      return '探针期望状态码表达式不能超过 64 个字符';
    }
    const tokens = st
      .split(',')
      .map((t) => t.trim().toLowerCase())
      .filter(Boolean);
    if (tokens.length === 0 || tokens.length > 10) {
      return '探针期望状态码格式无效，支持如 200、200,204 或 2xx（最多 10 段）';
    }
    for (const tok of tokens) {
      if (/^[1-5]xx$/.test(tok)) continue;
      if (/^\d{3}$/.test(tok)) {
        const code = Number(tok);
        if (code >= 100 && code <= 599) continue;
      }
      return '探针期望状态码格式无效，支持如 200、200,204 或 2xx';
    }
  }
  return null;
}

export function buildOverridesPayload(params: {
  protocols: ChannelProtocol[];
  overridesMap?: Partial<Record<ChannelProtocol | 'models', string>>;
  overrideChat?: string;
  overrideResponses?: string;
  overrideAnthropic?: string;
  overrideModels?: string;
  existingOverrides?: Partial<Record<ChannelProtocol | 'models', string>>;
}): Record<string, string> {
  const out: Record<string, string> = {};
  if (params.overridesMap) {
    for (const proto of ALL_OVERRIDE_PROTOCOLS) {
      const val = params.overridesMap[proto]?.trim();
      if (params.protocols.includes(proto) && val) {
        out[proto] = val;
      }
    }
    const modelsVal = params.overridesMap.models?.trim();
    if (modelsVal) {
      out.models = modelsVal;
    }
    return out;
  }

  if (
    params.protocols.includes('openai-chat') &&
    params.overrideChat?.trim()
  ) {
    out['openai-chat'] = params.overrideChat.trim();
  }
  if (
    params.protocols.includes('openai-responses') &&
    params.overrideResponses?.trim()
  ) {
    out['openai-responses'] = params.overrideResponses.trim();
  }
  if (
    params.protocols.includes('anthropic') &&
    params.overrideAnthropic?.trim()
  ) {
    out.anthropic = params.overrideAnthropic.trim();
  }
  if (params.overrideModels?.trim()) {
    out.models = params.overrideModels.trim();
  }
  for (const extraProto of [
    'gemini',
    'openai-embeddings',
    'openai-rerank',
    'openai-images',
    'openai-audio-speech',
    'openai-audio-transcriptions',
  ] as const) {
    const prev = params.existingOverrides?.[extraProto]?.trim();
    if (params.protocols.includes(extraProto) && prev) {
      out[extraProto] = prev;
    }
  }
  return out;
}

export function buildExtraHeadersPayload(
  extraHeaders: HeaderRow[],
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const row of extraHeaders) {
    if (row.key.trim()) {
      out[row.key.trim()] = row.value.trim();
    }
  }
  return out;
}

function parseUniqueCommaLines(raw: string): string[] {
  return Array.from(
    new Set(
      raw
        .split(/[\n,]/)
        .map((s) => s.trim())
        .filter(Boolean),
    ),
  );
}

export interface ChannelSubmissionFormValues {
  editing: ChannelView | null;
  isMerchantPortal: boolean;
  isEditingResale: boolean;
  resaleMaxHopReached: boolean;
  allPresets: ChannelPreset[];
  presetId: ProviderPresetId;
  providerLabel: string;
  name: string;
  baseUrl: string;
  apiKey: string;
  keyPoolMode?: 'single' | 'pool';
  apiKeysText?: string;
  authType: AuthType;
  authHeaderName: string;
  upstreamModel: string;
  modelPatternsText: string;
  modelMapRows: ModelMapRow[];
  channelGroup: string;
  quotaProbeType: QuotaProbeType;
  lowBalanceGuardCny: string;
  protocols: ChannelProtocol[];
  tier: number;
  weightStr: string;
  maxConcStr: string;
  rpmLimit: string;
  quotaGuardPercent: string;
  sourceType: ChannelSourceType;
  ownerMerchantId: string;
  visibility: ChannelVisibility;
  merchantMultiplierStr: string;
  allowResale: boolean;
  notes: string;
  engineType: Exclude<SelfHostedEngineType, 'cloud'>;
  maxContextTokensStr: string;
  concurrencyMode: ConcurrencyMode;
  minConcStr: string;
  keepWarm: boolean;
  allowPrivateTarget: boolean;
  subRiskAccepted: boolean;
  protectionPreset: ProtectionPreset;
  maxActiveSessionsStr: string;
  minIntervalMsStr: string;
  jitterMsStr: string;
  win5hMaxReqStr: string;
  winDailyMaxReqStr: string;
  winWeeklyMaxCostStr: string;
  subGuardPercentStr: string;
  quietHoursText: string;
  stripGatewayUserAgent: boolean;
  overridesMap?: Partial<Record<ChannelProtocol | 'models', string>>;
  overrideChat?: string;
  overrideResponses?: string;
  overrideAnthropic?: string;
  overrideModels?: string;
  healthProbePath?: string;
  healthProbeExpectedStatus?: string;
  extraHeaders: HeaderRow[];
  magpiePluginAccountId?: string | null;
  magpiePluginMode?: 'native' | 'bridge' | null;
}

export type ChannelSubmissionBuildResult =
  | {
      ok: false;
      error: string;
      toastInfo?: string;
    }
  | {
      ok: true;
      mode: 'resale';
      resalePayload: Partial<ChannelPayload>;
    }
  | {
      ok: true;
      mode: 'standard';
      payload: ChannelPayload;
    };

export function buildAndValidateChannelSubmission(
  v: ChannelSubmissionFormValues,
): ChannelSubmissionBuildResult {
  const trimmedName = v.name.trim();
  if (!trimmedName) {
    return { ok: false, error: '请填写渠道名称' };
  }

  if (v.isEditingResale && v.editing) {
    const parsedWeight = Number(v.weightStr.trim());
    if (
      !Number.isInteger(parsedWeight) ||
      parsedWeight < 1 ||
      parsedWeight > 1000
    ) {
      return { ok: false, error: '同层权重需为 1–1000 之间的整数' };
    }
    const parsedResaleMult = Number(v.merchantMultiplierStr.trim());
    if (
      !v.merchantMultiplierStr.trim() ||
      !Number.isFinite(parsedResaleMult) ||
      parsedResaleMult < 1 ||
      parsedResaleMult > 100
    ) {
      return {
        ok: false,
        error: '转卖渠道本层加价倍率需为 1.00–100 之间的数字',
      };
    }

    const resalePayload: Partial<ChannelPayload> = {
      name: trimmedName,
      visibility: v.visibility,
      merchantMultiplier: parsedResaleMult,
      allowResale: v.resaleMaxHopReached ? false : v.allowResale,
      modelPatterns: parseUniqueCommaLines(v.modelPatternsText),
      channelGroup: v.channelGroup.trim() || 'default',
      tier: v.tier,
      weight: parsedWeight,
      notes: v.notes.trim(),
      ...(!v.isMerchantPortal
        ? { ownerMerchantId: v.ownerMerchantId || 'mch_platform' }
        : {}),
    };

    return { ok: true, mode: 'resale', resalePayload };
  }

  if (
    v.presetId === 'magpie-plugin' &&
    !v.editing &&
    !v.magpiePluginAccountId
  ) {
    return {
      ok: false,
      error: '请先在上方通过 Magpie 订阅插件登录并选用一个订阅账号',
    };
  }

  if (v.sourceType === 'subscription_relay' && !v.subRiskAccepted) {
    const msg = '请先勾选订阅号转发风控知情确认';
    return { ok: false, error: msg, toastInfo: msg };
  }

  const trimmedUrl = v.baseUrl.trim();
  const trimmedModel = v.upstreamModel.trim() || '*';

  if (!trimmedUrl) {
    return { ok: false, error: '请填写 Base URL' };
  }
  if (!/^https?:\/\//i.test(trimmedUrl)) {
    return { ok: false, error: 'Base URL 必须以 http:// 或 https:// 开头' };
  }
  if (v.authType === 'custom-header' && !v.authHeaderName.trim()) {
    return {
      ok: false,
      error: '自定义 Header 鉴权方式下必须填写鉴权头名称',
    };
  }

  const parsedConc = Number(v.maxConcStr.trim());
  if (!Number.isInteger(parsedConc) || parsedConc < 1 || parsedConc > 500) {
    return { ok: false, error: '最大并发需为 1–500 之间的整数' };
  }

  let finalMinConc = 1;
  let finalMaxContextTokens: number | null = null;
  if (v.sourceType === 'self_hosted') {
    const parsedMin = Number(v.minConcStr.trim());
    if (v.concurrencyMode === 'auto') {
      if (
        !Number.isInteger(parsedMin) ||
        parsedMin < 1 ||
        parsedMin > parsedConc
      ) {
        return {
          ok: false,
          error: `保底并发需为 1–${parsedConc} 之间的整数`,
        };
      }
      finalMinConc = parsedMin;
    } else if (Number.isInteger(parsedMin) && parsedMin >= 1) {
      finalMinConc = Math.min(parsedMin, parsedConc);
    }
    if (v.maxContextTokensStr.trim()) {
      const parsedCtx = Number(v.maxContextTokensStr.trim());
      if (
        !Number.isInteger(parsedCtx) ||
        parsedCtx < 512 ||
        parsedCtx > 10_000_000
      ) {
        return {
          ok: false,
          error: '最大上下文窗口需为 512–10,000,000 之间的整数，或留空不限',
        };
      }
      finalMaxContextTokens = parsedCtx;
    }
  }

  const parsedWeight = Number(v.weightStr.trim());
  if (
    !Number.isInteger(parsedWeight) ||
    parsedWeight < 1 ||
    parsedWeight > 1000
  ) {
    return { ok: false, error: '同层权重需为 1–1000 之间的整数' };
  }

  let finalRpm: number | null = null;
  if (v.rpmLimit.trim()) {
    const val = Number(v.rpmLimit.trim());
    if (!Number.isInteger(val) || val < 1 || val > 10000) {
      return {
        ok: false,
        error: 'RPM 上限需为 1–10000 之间的整数，或留空不限',
      };
    }
    finalRpm = val;
  }

  let finalQuotaGuard: number | null = null;
  if (v.quotaGuardPercent.trim()) {
    const val = Number(v.quotaGuardPercent.trim());
    if (!Number.isInteger(val) || val < 10 || val > 100) {
      return {
        ok: false,
        error: '水位保护阈值需为 10–100 之间的整数，或留空关闭',
      };
    }
    finalQuotaGuard = val;
  }

  let finalLowBalanceGuard: number | null = null;
  if (v.lowBalanceGuardCny.trim()) {
    const val = Number(v.lowBalanceGuardCny.trim());
    if (!Number.isFinite(val) || val < 0 || val > 1_000_000) {
      return {
        ok: false,
        error: '低余额避让阈值需为 0–1000000 之间的数字，或留空关闭',
      };
    }
    finalLowBalanceGuard = Math.round(val * 100) / 100;
  }

  const parsedMerchantMultiplier = Number(v.merchantMultiplierStr.trim());
  if (
    !v.merchantMultiplierStr.trim() ||
    !Number.isFinite(parsedMerchantMultiplier) ||
    parsedMerchantMultiplier < 0.01 ||
    parsedMerchantMultiplier > 100
  ) {
    return { ok: false, error: '商家倍率需为 0.01–100 之间的数字' };
  }

  let builtProtectionPolicy: SubscriptionProtectionPolicy | undefined;
  if (v.sourceType === 'subscription_relay') {
    const parsedSessions = Number(v.maxActiveSessionsStr.trim());
    if (
      !Number.isInteger(parsedSessions) ||
      parsedSessions < 1 ||
      parsedSessions > 500
    ) {
      return { ok: false, error: '最大活跃会话需为 1–500 之间的整数' };
    }
    const parsedMinInterval = Number(v.minIntervalMsStr.trim());
    if (
      !Number.isInteger(parsedMinInterval) ||
      parsedMinInterval < 0 ||
      parsedMinInterval > 60_000
    ) {
      return { ok: false, error: '最小请求间隔需为 0–60000 之间的整数 (ms)' };
    }
    const parsedJitter = Number(v.jitterMsStr.trim());
    if (
      !Number.isInteger(parsedJitter) ||
      parsedJitter < 0 ||
      parsedJitter > 60_000
    ) {
      return { ok: false, error: '随机抖动需为 0–60000 之间的整数 (ms)' };
    }
    const parsedSubGuard = Number(v.subGuardPercentStr.trim());
    if (
      !Number.isInteger(parsedSubGuard) ||
      parsedSubGuard < 10 ||
      parsedSubGuard > 100
    ) {
      return { ok: false, error: '养号水位避让需为 10–100 之间的整数 (%)' };
    }

    let win5hReq: number | null = null;
    if (v.win5hMaxReqStr.trim()) {
      const n = Number(v.win5hMaxReqStr.trim());
      if (!Number.isInteger(n) || n < 1 || n > 10_000_000) {
        return {
          ok: false,
          error: '5h 请求上限需为 1–10000000 之间的正整数，或留空不限',
        };
      }
      win5hReq = n;
    }

    let winDailyReq: number | null = null;
    if (v.winDailyMaxReqStr.trim()) {
      const n = Number(v.winDailyMaxReqStr.trim());
      if (!Number.isInteger(n) || n < 1 || n > 10_000_000) {
        return { ok: false, error: '24h 请求上限需为正整数，或留空不限' };
      }
      winDailyReq = n;
    }

    let winWeeklyCost: number | null = null;
    if (v.winWeeklyMaxCostStr.trim()) {
      const n = Number(v.winWeeklyMaxCostStr.trim());
      if (!Number.isFinite(n) || n <= 0 || n > 1_000_000) {
        return {
          ok: false,
          error: '7d 等效额度需为大于 0 的数字，或留空不限',
        };
      }
      winWeeklyCost = Math.round(n * 100) / 100;
    }

    const trimmedQuiet = v.quietHoursText.trim();
    if (trimmedQuiet) {
      if (
        !/^(?:[01]\d|2[0-3]):[0-5]\d-(?:[01]\d|2[0-3]):[0-5]\d$/.test(
          trimmedQuiet,
        )
      ) {
        return {
          ok: false,
          error: '夜间静默时段格式需为 HH:MM-HH:MM（如 02:30-06:30）',
        };
      }
      if (trimmedQuiet.slice(0, 5) === trimmedQuiet.slice(6, 11)) {
        return { ok: false, error: '夜间静默时段起止时间不能相同' };
      }
    }

    const existingPolicy = v.editing?.protectionPolicy;
    builtProtectionPolicy = {
      preset: v.protectionPreset,
      maxActiveSessions: parsedSessions,
      sessionIdleReleaseSec: existingPolicy?.sessionIdleReleaseSec ?? 900,
      minIntervalMs: parsedMinInterval,
      jitterMs: parsedJitter,
      maxInlineWaitMs: existingPolicy?.maxInlineWaitMs ?? 800,
      windows: {
        rolling5hMaxRequests: win5hReq,
        rolling5hMaxTokens: existingPolicy?.windows?.rolling5hMaxTokens ?? null,
        dailyMaxRequests: winDailyReq,
        weeklyMaxCostCny: winWeeklyCost,
      },
      guardPercent: parsedSubGuard,
      quietHoursBeijing: trimmedQuiet || null,
      stripGatewayUserAgent: v.stripGatewayUserAgent,
    };
  }

  const modelMap: Record<string, string> = {};
  for (const row of v.modelMapRows) {
    const src = row.source.trim();
    const dst = row.target.trim();
    if (!src && !dst) continue;
    if (!src || !dst) {
      return {
        ok: false,
        error: '模型映射每行需同时填写客户端模型名和上游模型名',
      };
    }
    modelMap[src] = dst;
  }

  const overridesPayload = buildOverridesPayload({
    protocols: v.protocols,
    overridesMap: v.overridesMap,
    overrideChat: v.overrideChat,
    overrideResponses: v.overrideResponses,
    overrideAnthropic: v.overrideAnthropic,
    overrideModels: v.overrideModels,
    existingOverrides: v.editing?.endpointOverrides,
  });
  const overrideErr = validateMerchantRelativeOverrides(
    v.isMerchantPortal,
    overridesPayload,
  );
  if (overrideErr) {
    return { ok: false, error: overrideErr };
  }

  const trimmedProbePath = (v.healthProbePath ?? '').trim();
  const trimmedProbeExpectedStatus = (v.healthProbeExpectedStatus ?? '').trim();
  const probeErr = validateHealthProbeFields(
    trimmedProbePath,
    trimmedProbeExpectedStatus,
  );
  if (probeErr) {
    return { ok: false, error: probeErr };
  }

  const trimmedLabel = v.providerLabel.trim();
  const presetFallbackLabel = v.allPresets.find(
    (p) => p.id === v.presetId,
  )?.providerLabel;
  const resolvedProviderLabel =
    trimmedLabel ||
    (v.presetId === 'custom'
      ? trimmedName
      : v.editing
        ? (presetFallbackLabel ?? '')
        : undefined);

  const isLocalBridgeSubmission =
    v.magpiePluginMode === 'bridge' &&
    /^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?(?:\/|$)/i.test(
      trimmedUrl,
    );

  const payload: ChannelPayload = {
    name: trimmedName,
    providerPreset: isLocalBridgeSubmission ? 'magpie-local' : v.presetId,
    ...(resolvedProviderLabel !== undefined
      ? { providerLabel: resolvedProviderLabel }
      : {}),
    baseUrl: trimmedUrl,
    authType: v.authType,
    authHeaderName: v.authHeaderName.trim(),
    upstreamModel: trimmedModel,
    modelPatterns: parseUniqueCommaLines(v.modelPatternsText),
    channelGroup: v.channelGroup.trim() || 'default',
    modelMap,
    quotaProbeType:
      v.sourceType === 'self_hosted' && v.quotaProbeType === 'auto'
        ? 'none'
        : isLocalBridgeSubmission
          ? 'auto'
          : v.quotaProbeType,
    lowBalanceGuardCny:
      v.sourceType === 'self_hosted' || isLocalBridgeSubmission
        ? null
        : finalLowBalanceGuard,
    protocols: v.protocols,
    endpointOverrides: overridesPayload,
    extraHeaders: buildExtraHeadersPayload(v.extraHeaders),
    healthProbePath: trimmedProbePath,
    healthProbeExpectedStatus: trimmedProbeExpectedStatus,
    tier: v.tier,
    weight: parsedWeight,
    maxConcurrency: parsedConc,
    rpmLimit: finalRpm,
    quotaGuardPercent: finalQuotaGuard,
    sourceType: isLocalBridgeSubmission ? 'self_hosted' : v.sourceType,
    ...(!v.isMerchantPortal
      ? { ownerMerchantId: v.ownerMerchantId || 'mch_platform' }
      : {}),
    visibility: v.visibility,
    merchantMultiplier: parsedMerchantMultiplier,
    allowResale: v.allowResale,
    notes: v.notes.trim(),
    ...(v.magpiePluginAccountId !== undefined
      ? { magpiePluginAccountId: v.magpiePluginAccountId }
      : {}),
    ...(isLocalBridgeSubmission
      ? {
          engineType: 'openai-compatible',
          maxContextTokens: null,
          concurrencyMode: 'manual',
          keepWarm: false,
          ...(!v.isMerchantPortal ? { allowPrivateTarget: true } : {}),
        }
      : v.sourceType === 'self_hosted'
      ? {
          engineType: v.engineType,
          maxContextTokens: finalMaxContextTokens,
          concurrencyMode: v.concurrencyMode,
          minConcurrency: finalMinConc,
          keepWarm: v.keepWarm,
          ...(!v.isMerchantPortal
            ? {
                allowPrivateTarget:
                  (v.ownerMerchantId || 'mch_platform') === 'mch_platform'
                    ? v.allowPrivateTarget
                    : false,
              }
            : {}),
        }
      : {
          engineType: 'cloud',
          maxContextTokens: null,
          concurrencyMode: 'manual',
          keepWarm: false,
          ...(!v.isMerchantPortal ? { allowPrivateTarget: false } : {}),
        }),
    ...(v.sourceType === 'subscription_relay' && !isLocalBridgeSubmission
      ? {
          riskAcknowledged: v.subRiskAccepted,
          ...(builtProtectionPolicy
            ? { protectionPolicy: builtProtectionPolicy }
            : {}),
        }
      : {}),
  };

  if (v.authType === 'none') {
    if (v.editing) {
      payload.clearApiKey = true;
    }
  } else if (v.keyPoolMode === 'pool') {
    const parsedPoolKeys = Array.from(
      new Set(
        (v.apiKeysText ?? '')
          .split(/\r?\n/)
          .map((s) => s.trim())
          .filter(Boolean),
      ),
    );
    if (parsedPoolKeys.length > 50) {
      return { ok: false, error: '多 Key 轮询池最多支持 50 把 API Key' };
    }
    if (parsedPoolKeys.length > 0) {
      payload.apiKeys = parsedPoolKeys;
      payload.apiKey = parsedPoolKeys[0];
    }
  } else if (v.apiKey.trim()) {
    const cleanSingle = v.apiKey.trim();
    payload.apiKey = cleanSingle;
    payload.apiKeys = [cleanSingle];
  }

  return { ok: true, mode: 'standard', payload };
}
