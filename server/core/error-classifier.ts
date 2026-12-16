export type UpstreamErrorKind =
  | 'key_depleted'
  | 'rate_limited'
  | 'auth_invalid'
  | 'model_unavailable'
  | 'context_overflow'
  | 'transient_server'
  | 'client_error';

export interface ClassifiedUpstreamError {
  kind: UpstreamErrorKind;
  shouldRetryKey: boolean;
  shouldFailoverChannel: boolean;
  shouldCoolChannel: boolean;
  triggerQuotaRefresh: boolean;
  effectiveStatusForCooldown: number;
  reason: string;
}

const DEPLETED_PATTERNS: RegExp[] = [
  /insufficient[_\s-]?quota/i,
  /exceeded\s+your\s+current\s+quota/i,
  /out\s+of\s+(?:extra\s+)?usage/i,
  /credit\s+balance\s+is\s+too\s+low/i,
  /quota\s+(?:exceeded|exhausted|depleted|limit\s+reached)/i,
  /billing[_\s-]?hard[_\s-]?limit/i,
  /insufficient[_\s-]?(?:balance|funds|credits)/i,
  /not\s+enough\s+(?:credits|quota|balance)/i,
  /account\s+balance\s+is\s+(?:zero|insufficient)/i,
  /额度(?:不足|已用完|已耗尽|用尽)/,
  /余额不足/,
  /欠费/,
];

const RATE_LIMIT_PATTERNS: RegExp[] = [
  /rate[_\s-]?limit(?:ed)?/i,
  /too\s+many\s+requests/i,
  /overloaded(?:_error)?/i,
  /requests?\s+per\s+(?:minute|day|second)/i,
  /tokens?\s+per\s+(?:minute|day)/i,
  /\b(?:rpm|tpm|rpd|tpd)\s*(?:limit|exceeded)/i,
  /capacity\s+(?:exceeded|exhausted)/i,
  /server\s+is\s+(?:busy|overloaded)/i,
  /请求过于频繁|限流|并发超限|负载过高/,
];

const AUTH_INVALID_PATTERNS: RegExp[] = [
  /invalid[_\s-]?api[_\s-]?key/i,
  /incorrect\s+api\s+key/i,
  /invalid[_\s-]?token/i,
  /authentication[_\s-]?error/i,
  /unauthorized/i,
  /api\s+key\s+(?:expired|revoked|disabled|not\s+found)/i,
  /无效的\s*(?:令牌|密钥|key)/i,
  /令牌已(?:过期|禁用|耗尽)/,
];

const CONTEXT_OVERFLOW_PATTERNS: RegExp[] = [
  /context[_\s-]?length[_\s-]?exceeded/i,
  /maximum\s+context\s+length/i,
  /prompt\s+is\s+too\s+long/i,
  /input\s+is\s+too\s+long/i,
  /exceeds?\s+the\s+maximum\s+(?:number\s+of\s+)?tokens/i,
  /token\s+count\s+exceeds/i,
  /max_tokens.*exceed/i,
  /上下文(?:过长|超限|超出)/,
];

const MODEL_UNAVAILABLE_PATTERNS: RegExp[] = [
  /model[_\s-]?not[_\s-]?found/i,
  /no\s+available\s+channel/i,
  /the\s+model\s+[`'"]?[^`'"]+[`'"]?\s+(?:does\s+not\s+exist|is\s+not\s+available)/i,
  /unsupported\s+model/i,
  /无可用渠道/,
  /当前分组.*没有可用渠道/,
  /模型不存在|暂不支持该模型/,
];

function extractErrorSnippet(bodyText: string): string {
  const trimmed = bodyText.trim();
  if (!trimmed) return '';
  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed) as Record<string, unknown>;
      const errObj =
        parsed.error && typeof parsed.error === 'object'
          ? (parsed.error as Record<string, unknown>)
          : parsed;
      const parts = [
        typeof errObj.code === 'string' ? errObj.code : '',
        typeof errObj.type === 'string' ? errObj.type : '',
        typeof errObj.message === 'string' ? errObj.message : '',
        typeof parsed.message === 'string' ? parsed.message : '',
        typeof parsed.detail === 'string' ? parsed.detail : '',
      ].filter(Boolean);
      if (parts.length > 0) return parts.join(' ');
    } catch {
      // Fall back to raw text
    }
  }
  return trimmed.slice(0, 2048);
}

/**
 * Classifies both standard HTTP error statuses and non-standard vendor error
 * bodies (e.g. HTTP 400/200 returning "insufficient_quota", "out of extra usage",
 * "context_length_exceeded", or "无可用渠道") into routing/failover actions.
 */
export function classifyUpstreamError(
  statusCode: number,
  bodyText: string,
): ClassifiedUpstreamError {
  const snippet = extractErrorSnippet(bodyText);

  if (statusCode === 402 || DEPLETED_PATTERNS.some((re) => re.test(snippet))) {
    return {
      kind: 'key_depleted',
      shouldRetryKey: true,
      shouldFailoverChannel: true,
      shouldCoolChannel: true,
      triggerQuotaRefresh: true,
      effectiveStatusForCooldown: 402,
      reason: '上游密钥/账户额度已耗尽（语义识别自动切源）',
    };
  }

  if (statusCode === 429 || RATE_LIMIT_PATTERNS.some((re) => re.test(snippet))) {
    return {
      kind: 'rate_limited',
      shouldRetryKey: true,
      shouldFailoverChannel: true,
      shouldCoolChannel: true,
      triggerQuotaRefresh: true,
      effectiveStatusForCooldown: 429,
      reason: '上游触发限流或过载（语义识别自动切源）',
    };
  }

  if (statusCode === 401 || AUTH_INVALID_PATTERNS.some((re) => re.test(snippet))) {
    return {
      kind: 'auth_invalid',
      shouldRetryKey: true,
      shouldFailoverChannel: true,
      shouldCoolChannel: true,
      triggerQuotaRefresh: false,
      effectiveStatusForCooldown: 401,
      reason: '上游鉴权失效（语义识别自动换 Key/切源）',
    };
  }

  if (CONTEXT_OVERFLOW_PATTERNS.some((re) => re.test(snippet))) {
    return {
      kind: 'context_overflow',
      shouldRetryKey: false,
      shouldFailoverChannel: true,
      shouldCoolChannel: false,
      triggerQuotaRefresh: false,
      effectiveStatusForCooldown: 400,
      reason: '请求超出当前模型上下文窗口（尝试降级至大窗口备用模型）',
    };
  }

  if (
    statusCode === 404 ||
    MODEL_UNAVAILABLE_PATTERNS.some((re) => re.test(snippet))
  ) {
    return {
      kind: 'model_unavailable',
      shouldRetryKey: false,
      shouldFailoverChannel: true,
      shouldCoolChannel: false,
      triggerQuotaRefresh: false,
      effectiveStatusForCooldown: 404,
      reason: '当前上游暂不可用此模型（自动切换备用渠道/模型）',
    };
  }

  if (
    statusCode === 403 ||
    statusCode === 408 ||
    statusCode >= 500
  ) {
    return {
      kind: 'transient_server',
      shouldRetryKey: statusCode === 403,
      shouldFailoverChannel: true,
      shouldCoolChannel: true,
      triggerQuotaRefresh: statusCode === 403,
      effectiveStatusForCooldown: statusCode,
      reason: `上游返回 HTTP ${statusCode}`,
    };
  }

  return {
    kind: 'client_error',
    shouldRetryKey: false,
    shouldFailoverChannel: false,
    shouldCoolChannel: false,
    triggerQuotaRefresh: false,
    effectiveStatusForCooldown: statusCode,
    reason: `上游返回客户端错误 HTTP ${statusCode}`,
  };
}
