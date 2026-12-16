import { loadUxCorpus, type UxCorpusErrorMapping } from '../ux-corpus.js';

export interface FlashErrorGuide {
  code: string;
  title: string;
  explanation: string;
  actions: string[];
}

export interface ErrorGuideMatchInput {
  status: number;
  errorType?: string;
  message?: string;
  path?: string;
  protocol?: string;
  outcome?: string;
}

const RATE_LIMIT_SYNTHETIC_GUIDES: Record<string, FlashErrorGuide> = {
  err_key_tpm_limit: {
    code: 'err_key_tpm_limit',
    title: '子 Key 触发每分钟 Token 速率上限（TPM）',
    explanation:
      '这把子 Key 在最近 1 分钟内的输入与输出 Token 消耗速度超过了设置的 TPM 令牌桶上限，网关已启动突刺限流保护。',
    actions: [
      '等待响应头 Retry-After 提示的秒数后自动或手动重试',
      '缩短单次上下文或前往「Key 与接入 → 编辑子 Key」调高 TPM 上限',
    ],
  },
  err_member_rpm_limit: {
    code: 'err_member_rpm_limit',
    title: '账号/团队钱包触发每分钟请求速率上限（RPM）',
    explanation:
      '你所在的账号或团队钱包在最近 1 分钟内的总请求次数超过了管理员设定的钱包 RPM 上限。',
    actions: [
      '等待响应头 Retry-After 提示的秒数后重试，或降低客户端并发请求数',
      '如需更高每分钟请求配额，请联系站长调高钱包 RPM 上限',
    ],
  },
  err_member_tpm_limit: {
    code: 'err_member_tpm_limit',
    title: '账号/团队钱包触发每分钟 Token 速率上限（TPM）',
    explanation:
      '你所在的账号或团队钱包在最近 1 分钟内的总 Token 消耗速率超过了管理员设定的钱包 TPM 上限。',
    actions: [
      '等待响应头 Retry-After 提示的秒数后重试，或适当精简输入上下文与 max_tokens',
      '如需更高吞吐速率，请联系站长调高钱包 TPM 上限',
    ],
  },
};

const FALLBACK_SYNTHETIC_GUIDES: Record<string, FlashErrorGuide> = {
  err_scope_not_allowed: {
    code: 'err_scope_not_allowed',
    title: '子 Key 未授权访问当前接口协议（Scope 受限）',
    explanation:
      '这把子 Key 配置了协议权限范围（Scopes），当前请求的接口协议不在该子 Key 允许调用的范围内。',
    actions: [
      '前往「Key 与接入 → 编辑子 Key」勾选当前客户端所需的接口协议权限（如 OpenAI Chat / Responses / Anthropic / Gemini）',
      '确认客户端工具配置的协议类型与该子 Key 的 Scopes 权限一致',
    ],
  },
};

let cachedGuideById: Map<string, FlashErrorGuide> | null = null;
let cachedMappings: UxCorpusErrorMapping[] | null = null;

function ensureCorpusIndex(): {
  byId: Map<string, FlashErrorGuide>;
  mappings: UxCorpusErrorMapping[];
} {
  if (cachedGuideById && cachedMappings) {
    return { byId: cachedGuideById, mappings: cachedMappings };
  }
  const corpus = loadUxCorpus();
  const byId = new Map<string, FlashErrorGuide>();
  for (const item of corpus.errorMappings) {
    byId.set(item.id, {
      code: item.id,
      title: item.scenario,
      explanation: item.plainExplanation,
      actions: item.nextActions.map((a) =>
        a.detail ? `${a.label}（${a.detail}）` : a.label,
      ),
    });
  }
  cachedGuideById = byId;
  cachedMappings = corpus.errorMappings;
  return { byId, mappings: corpus.errorMappings };
}

function cloneGuide(guide: FlashErrorGuide): FlashErrorGuide {
  return {
    code: guide.code,
    title: guide.title,
    explanation: guide.explanation,
    actions: [...guide.actions],
  };
}

export function getFlashErrorGuideByCode(code: string): FlashErrorGuide | null {
  if (RATE_LIMIT_SYNTHETIC_GUIDES[code]) {
    return cloneGuide(RATE_LIMIT_SYNTHETIC_GUIDES[code]!);
  }
  const { byId } = ensureCorpusIndex();
  const found = byId.get(code);
  if (found) {
    return cloneGuide(found);
  }
  if (FALLBACK_SYNTHETIC_GUIDES[code]) {
    return cloneGuide(FALLBACK_SYNTHETIC_GUIDES[code]!);
  }
  return null;
}

export function resolveFlashErrorGuide(
  input: ErrorGuideMatchInput,
): FlashErrorGuide | null {
  const status = Number(input.status || 0);
  const outcome = (input.outcome ?? '').trim().toLowerCase();
  if (
    status > 0 &&
    status < 400 &&
    (!outcome || outcome === 'success' || outcome === 'failover_success')
  ) {
    return null;
  }

  const rawMsg = (input.message ?? '').trim();
  const rawType = (input.errorType ?? '').trim();
  const rawPath = (input.path ?? '').trim();
  const rawProto = (input.protocol ?? '').trim().toLowerCase();

  const msgLower = rawMsg.toLowerCase();
  const typeLower = rawType.toLowerCase();
  const pathLower = rawPath.toLowerCase();
  const combinedLower = `${typeLower} ${msgLower} ${pathLower}`;

  // 1. Misconfigured double /v1/v1 paths (check Anthropic /messages before generic /v1/v1)
  if (
    pathLower.includes('/v1/v1/messages') ||
    msgLower.includes('/v1/v1/messages') ||
    msgLower.includes('anthropic_base_url')
  ) {
    return getFlashErrorGuideByCode('err_anthropic_trailing_v1');
  }
  if (
    pathLower.includes('/v1/v1/') ||
    pathLower === '/v1/v1' ||
    msgLower.includes('/v1/v1/') ||
    pathLower.includes('/v1beta/v1beta')
  ) {
    return getFlashErrorGuideByCode('err_double_v1_path_404');
  }

  // 2. Token-bucket RPM / TPM limits (distinguish member wallet vs API key & RPM vs TPM)
  if (
    msgLower.includes('tpm limit exceeded for member') ||
    msgLower.includes('member tpm') ||
    msgLower.includes('wallet tpm')
  ) {
    return getFlashErrorGuideByCode('err_member_tpm_limit');
  }
  if (
    msgLower.includes('rpm limit exceeded for member') ||
    msgLower.includes('rate limit exceeded for member') ||
    msgLower.includes('member rpm') ||
    msgLower.includes('wallet rpm')
  ) {
    return getFlashErrorGuideByCode('err_member_rpm_limit');
  }
  if (
    msgLower.includes('tpm limit exceeded for this api key') ||
    msgLower.includes('key tpm')
  ) {
    return getFlashErrorGuideByCode('err_key_tpm_limit');
  }
  if (
    msgLower.includes('rate limit exceeded for this api key') ||
    msgLower.includes('rpm limit exceeded for this api key') ||
    msgLower.includes('concurrency limit exceeded for this api key')
  ) {
    return getFlashErrorGuideByCode('err_key_rpm_or_concurrency_limit');
  }

  // 3. Auth / Key / IP / Permission / Source / Group checks
  if (
    status === 401 &&
    (msgLower.includes('expired') || msgLower.includes('过期'))
  ) {
    return getFlashErrorGuideByCode('err_api_key_expired');
  }
  if (
    typeLower === 'ip_not_allowed' ||
    msgLower.includes('ip_not_allowed') ||
    msgLower.includes('ip address is not allowed') ||
    msgLower.includes('not in allowed ip') ||
    (msgLower.includes('ip') && msgLower.includes('白名单'))
  ) {
    return getFlashErrorGuideByCode('err_ip_not_allowed');
  }
  if (
    typeLower === 'scope_not_allowed' ||
    typeLower === 'err_scope_not_allowed' ||
    msgLower.includes('scope_not_allowed') ||
    msgLower.includes('is not permitted for protocol') ||
    msgLower.includes('not permitted for any ping-capable inference protocol') ||
    (msgLower.includes('scope') &&
      (status === 403 || msgLower.includes('protocol') || msgLower.includes('协议')))
  ) {
    return getFlashErrorGuideByCode('err_scope_not_allowed');
  }
  if (
    msgLower.includes('not permitted to use model') ||
    msgLower.includes('model is not allowed')
  ) {
    return getFlashErrorGuideByCode('err_key_model_not_permitted');
  }
  if (
    msgLower.includes('allowed resource source preference') ||
    msgLower.includes('source preference') ||
    msgLower.includes('资源来源偏好')
  ) {
    return getFlashErrorGuideByCode('err_source_pref_filtered_all');
  }
  if (
    msgLower.includes('allowed channel groups') ||
    msgLower.includes('channel groups')
  ) {
    return getFlashErrorGuideByCode('err_group_filtered_all');
  }

  // 4. Audio ASR errors
  if (
    msgLower.includes('25mb') ||
    msgLower.includes('audio file') ||
    msgLower.includes('unsupported audio') ||
    (rawProto === 'openai-audio-transcriptions' &&
      (status === 413 || status === 415))
  ) {
    return getFlashErrorGuideByCode('err_audio_asr_too_large_or_invalid');
  }

  // 5. Budget / Quota limits (key vs member, daily vs total)
  if (msgLower.includes('daily cost budget limit reached for member')) {
    return getFlashErrorGuideByCode('err_member_daily_budget_reached');
  }
  if (
    msgLower.includes('total cost budget limit reached for member') ||
    msgLower.includes('monthly cost budget limit reached for member') ||
    msgLower.includes('insufficient remaining budget for member')
  ) {
    return getFlashErrorGuideByCode('err_member_total_budget_reached');
  }
  if (
    msgLower.includes('daily cost budget limit reached for this api key') ||
    msgLower.includes('daily token limit reached for this api key') ||
    msgLower.includes('monthly cost budget limit reached for this api key')
  ) {
    return getFlashErrorGuideByCode('err_key_daily_limit_reached');
  }
  if (msgLower.includes('total cost budget limit reached for this api key')) {
    return getFlashErrorGuideByCode('err_key_total_limit_reached');
  }

  // 6. Payload / context length overflow
  if (
    status === 413 ||
    msgLower.includes('request body exceeds') ||
    msgLower.includes('context_length_exceeded') ||
    msgLower.includes('maximum context length') ||
    msgLower.includes('prompt is too long') ||
    msgLower.includes('上下文过长')
  ) {
    return getFlashErrorGuideByCode('err_payload_too_large_or_context_overflow');
  }

  // 7. Model / Channel accessibility
  if (
    msgLower.includes('no accessible upstream channels available for model') ||
    msgLower.includes('is not enabled on this gateway') ||
    msgLower.includes('no enabled upstream channel matches model') ||
    msgLower.includes('no enabled upstream channels configured')
  ) {
    return getFlashErrorGuideByCode('err_no_accessible_channel_for_model');
  }

  // 8. Upstream quota depletion / proactive quota guard
  if (
    msgLower.includes('insufficient_quota') ||
    msgLower.includes('exceeded your current quota') ||
    msgLower.includes('credit balance is too low') ||
    msgLower.includes('quota guard') ||
    msgLower.includes('quota-guarded') ||
    msgLower.includes('水位保护') ||
    (msgLower.includes('余额不足') && status >= 500)
  ) {
    return getFlashErrorGuideByCode('err_upstream_quota_depleted');
  }

  // 9. Corpus pattern scan across all 18 entries
  const { mappings } = ensureCorpusIndex();
  for (const item of mappings) {
    for (const pat of item.matchPatterns) {
      if (pat && combinedLower.includes(pat.toLowerCase())) {
        return getFlashErrorGuideByCode(item.id);
      }
    }
  }

  // 10. Upstream transient failure / stream interruption / cooling / overload
  if (
    outcome === 'stream_interrupted' ||
    typeLower === 'upstream_error' ||
    typeLower === 'upstream_redirect_blocked' ||
    typeLower === 'overloaded_error' ||
    msgLower.includes('upstream') ||
    msgLower.includes('上游') ||
    msgLower.includes('cooling down') ||
    msgLower.includes('temporarily unavailable') ||
    msgLower.includes('流式输出中断') ||
    status === 502 ||
    status === 503 ||
    status === 504
  ) {
    return getFlashErrorGuideByCode('err_all_upstream_failed');
  }

  // 11. Status-code fallbacks
  if (status === 401 || typeLower === 'authentication_error') {
    return getFlashErrorGuideByCode('err_invalid_api_key');
  }
  if (status === 429) {
    return getFlashErrorGuideByCode('err_key_rpm_or_concurrency_limit');
  }

  return null;
}

export interface SensitiveUpstreamRedactionHints {
  urls?: Array<string | null | undefined>;
  secrets?: Array<string | null | undefined>;
}

export function redactSensitiveUpstreamErrorText(
  raw: string,
  hints?: SensitiveUpstreamRedactionHints,
): string {
  if (!raw) return raw;
  let out = raw;
  for (const secret of hints?.secrets ?? []) {
    const clean = typeof secret === 'string' ? secret.trim() : '';
    if (clean.length >= 6 && out.includes(clean)) {
      out = out.split(clean).join('[REDACTED]');
    }
  }
  for (const url of hints?.urls ?? []) {
    const clean = typeof url === 'string' ? url.trim() : '';
    if (clean.length >= 8 && out.includes(clean)) {
      out = out.split(clean).join('[redacted-url]');
    }
  }
  return out
    .replace(/\b(Bearer)\s+[A-Za-z0-9._~+/=-]+/gi, '$1 [REDACTED]')
    .replace(
      /([?&](?:api_key|apikey|key|token|secret|access_token)=)[^&\s"'<>#]+/gi,
      '$1[REDACTED]',
    )
    .replace(
      /\b(x-api-key|x-goog-api-key|authorization)\s*[:=]\s*[^\s,"';}]+/gi,
      '$1: [REDACTED]',
    )
    .replace(/\bfs-admin-[A-Za-z0-9._~-]+/gi, 'fs-admin-[REDACTED]')
    .replace(/\bfs-sk-[A-Za-z0-9._~-]+/gi, 'fs-sk-[REDACTED]')
    .replace(/(?<![A-Za-z0-9_-])sk-[A-Za-z0-9._~-]+/g, 'sk-[REDACTED]')
    .replace(/\bAIza[0-9A-Za-z_-]{6,}/g, 'AIza[REDACTED]')
    .replace(/\bhttps?:\/\/[^\s"'<>)\]}]+/gi, '[redacted-url]')
    .replace(/\b(?:\d{1,3}\.){3}\d{1,3}(?::\d+)?\b/g, '[redacted-host]')
    .replace(/\[[0-9a-fA-F:]+\](?::\d+)?/g, '[redacted-host]')
    .replace(
      /\b(?:localhost|[\w-]+(?:\.[\w-]+)*\.(?:internal|local|lan|corp|home|arpa|svc|cluster\.local))(?::\d+)?\b/gi,
      '[redacted-host]',
    );
}

export function sanitizeUpstreamErrorType(
  rawType: string | undefined,
  status: number,
): string {
  const fallback =
    status >= 400 && status < 500 ? 'invalid_request_error' : 'upstream_error';
  const trimmed = (rawType ?? '').trim();
  if (!trimmed || trimmed.length > 64) return fallback;
  if (!/^[A-Za-z0-9_.-]+$/.test(trimmed)) return fallback;
  if (/^(?:sk-|fs-sk-|fs-admin-|AIza)/i.test(trimmed)) return fallback;
  return trimmed;
}

export function extractUpstreamErrorDetails(
  rawText: string,
  fallbackSummary: string,
  status = 400,
): { message: string; type: string; code: string } {
  const defaultType =
    status >= 400 && status < 500 ? 'invalid_request_error' : 'upstream_error';
  const trimmed = rawText.trim();
  if (!trimmed) {
    return {
      message: fallbackSummary,
      type: defaultType,
      code: defaultType,
    };
  }
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const obj = parsed as Record<string, unknown>;
      if (
        obj.error &&
        typeof obj.error === 'object' &&
        !Array.isArray(obj.error)
      ) {
        const errObj = obj.error as Record<string, unknown>;
        const message =
          typeof errObj.message === 'string' && errObj.message.trim()
            ? errObj.message.trim()
            : typeof obj.message === 'string' && obj.message.trim()
              ? obj.message.trim()
              : fallbackSummary;
        const type =
          typeof errObj.type === 'string' && errObj.type.trim()
            ? errObj.type.trim()
            : typeof errObj.status === 'string' && errObj.status.trim()
              ? errObj.status.trim()
              : typeof obj.type === 'string' &&
                  obj.type.trim() &&
                  obj.type.trim() !== 'error'
                ? obj.type.trim()
                : defaultType;
        const code =
          typeof errObj.code === 'string' && errObj.code.trim()
            ? errObj.code.trim()
            : type;
        return { message, type, code };
      }
      if (typeof obj.error === 'string' && obj.error.trim()) {
        return {
          message: obj.error.trim(),
          type: defaultType,
          code: defaultType,
        };
      }
      if (typeof obj.message === 'string' && obj.message.trim()) {
        const type =
          typeof obj.type === 'string' && obj.type.trim()
            ? obj.type.trim()
            : defaultType;
        return { message: obj.message.trim(), type, code: type };
      }
    }
  } catch {
    // Non-JSON upstream error body
  }
  return {
    message: trimmed.slice(0, 500),
    type: defaultType,
    code: defaultType,
  };
}

function mapHttpStatusToGeminiRpcStatus(status: number): string {
  if (status === 401) return 'UNAUTHENTICATED';
  if (status === 403) return 'PERMISSION_DENIED';
  if (status === 404) return 'NOT_FOUND';
  if (status === 429) return 'RESOURCE_EXHAUSTED';
  if (status >= 400 && status < 500) return 'INVALID_ARGUMENT';
  return 'INTERNAL';
}

export function attachFlashGuideToErrorPayload(
  rawText: string,
  meta: {
    status: number;
    protocol: string;
    fallbackSummary: string;
    redactSensitive?: boolean;
    redactionHints?: SensitiveUpstreamRedactionHints;
  },
): string {
  const details = extractUpstreamErrorDetails(
    rawText,
    meta.fallbackSummary,
    meta.status,
  );
  const guide = resolveFlashErrorGuide({
    status: meta.status,
    errorType: details.type,
    message: details.message || rawText || meta.fallbackSummary,
    protocol: meta.protocol,
  });
  const finalMessage = meta.redactSensitive
    ? redactSensitiveUpstreamErrorText(details.message, meta.redactionHints)
    : details.message;
  const finalType = meta.redactSensitive
    ? sanitizeUpstreamErrorType(details.type, meta.status)
    : details.type;
  const finalCode = meta.redactSensitive
    ? sanitizeUpstreamErrorType(details.code, meta.status)
    : details.code;

  if (meta.protocol === 'anthropic') {
    return JSON.stringify({
      type: 'error',
      error: {
        type: finalType,
        message: finalMessage,
        ...(guide ? { flash_guide: guide } : {}),
      },
    });
  }
  if (meta.protocol === 'gemini') {
    return JSON.stringify({
      error: {
        code: meta.status,
        message: finalMessage,
        status: mapHttpStatusToGeminiRpcStatus(meta.status),
        details: [{ reason: finalType }],
        ...(guide ? { flash_guide: guide } : {}),
      },
    });
  }
  return JSON.stringify({
    error: {
      message: finalMessage,
      type: finalType,
      code: finalCode,
      ...(guide ? { flash_guide: guide } : {}),
    },
  });
}

export function resetErrorGuideCache(): void {
  cachedGuideById = null;
  cachedMappings = null;
}
