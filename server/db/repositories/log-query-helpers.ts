import { roundMicroCny } from '../../core/billing-chain.js';
import {
  resolveApiKeyModelAlias,
  sanitizeStoredModelAliases,
} from '../../core/model-aliases.js';
import { resolvePricingRule } from '../../core/pricing.js';
import { resolveFlashErrorGuide } from '../../core/proxy/error-guide.js';
import { isBeijingOffPeak } from '../../core/time.js';
import { stripTraceEnvelope } from '../../core/trace.js';
import {
  VALID_USAGE_AUDIT_STATUSES,
  type UsageAuditStatus,
} from '../../core/usage-auditor.js';
import { toPlainArray } from '../sqlite.js';
import type { RepositoryContext } from './context.js';
import {
  normalizeChannelSourceTypeRow,
  normalizeZero,
  safeParseJson,
} from './helpers.js';
import {
  VALID_CHANNEL_SOURCE_TYPES,
  type AttemptTraceItem,
  type BillingHopLogRecord,
  type ChannelSourceType,
  type DesensitizedUserLogView,
  type RequestLogView,
} from './types.js';

export type LogStatusGroup = '2xx' | '4xx' | '429' | '5xx';

export const VALID_LOG_STATUS_GROUPS = new Set<LogStatusGroup>([
  '2xx',
  '4xx',
  '429',
  '5xx',
]);

export interface QueryRequestLogsFilter {
  limit?: number;
  offset?: number;
  channelId?: string;
  apiKeyId?: string;
  outcome?: string;
  protocol?: string;
  model?: string;
  statusGroup?: LogStatusGroup;
  minDurationMs?: number;
  q?: string;
  sinceMs?: number;
  untilMs?: number;
}

export interface QueryUserRequestLogsFilter {
  limit?: number;
  offset?: number;
  apiKeyId?: string;
  outcome?: string;
  sourceType?: ChannelSourceType;
  model?: string;
  statusGroup?: LogStatusGroup;
  minDurationMs?: number;
  q?: string;
  sinceMs?: number;
  untilMs?: number;
}

export type QueryRequestLogsForExportFilter = Omit<
  QueryRequestLogsFilter,
  'offset'
>;

export function escapeSqlLike(raw: string): string {
  return raw.replace(/[\\%_]/g, '\\$&');
}

export function appendMultiDimLogClauses(
  whereClauses: string[],
  params: Array<string | number>,
  filter: {
    model?: string;
    statusGroup?: LogStatusGroup;
    minDurationMs?: number;
    sinceMs?: number;
    untilMs?: number;
  },
  includeUpstreamModel: boolean,
): void {
  if (filter.sinceMs && Number.isFinite(filter.sinceMs) && filter.sinceMs > 0) {
    whereClauses.push('l.created_at >= ?');
    params.push(Math.floor(filter.sinceMs));
  }
  if (
    typeof filter.untilMs === 'number' &&
    Number.isFinite(filter.untilMs) &&
    filter.untilMs > 0
  ) {
    whereClauses.push('l.created_at <= ?');
    params.push(Math.floor(filter.untilMs));
  }
  if (filter.model && filter.model.trim()) {
    const pattern = `%${escapeSqlLike(filter.model.trim().toLowerCase())}%`;
    if (includeUpstreamModel) {
      whereClauses.push(
        "(LOWER(l.request_model) LIKE ? ESCAPE '\\' OR LOWER(l.upstream_model) LIKE ? ESCAPE '\\')",
      );
      params.push(pattern, pattern);
    } else {
      whereClauses.push("LOWER(l.request_model) LIKE ? ESCAPE '\\'");
      params.push(pattern);
    }
  }
  if (filter.statusGroup && VALID_LOG_STATUS_GROUPS.has(filter.statusGroup)) {
    if (filter.statusGroup === '2xx') {
      whereClauses.push('l.status_code >= 200 AND l.status_code < 300');
    } else if (filter.statusGroup === '4xx') {
      whereClauses.push('l.status_code >= 400 AND l.status_code < 500');
    } else if (filter.statusGroup === '429') {
      whereClauses.push('l.status_code = 429');
    } else if (filter.statusGroup === '5xx') {
      whereClauses.push('l.status_code >= 500 AND l.status_code < 600');
    }
  }
  if (
    typeof filter.minDurationMs === 'number' &&
    Number.isFinite(filter.minDurationMs) &&
    filter.minDurationMs > 0
  ) {
    whereClauses.push('l.duration_ms >= ?');
    params.push(Math.floor(filter.minDurationMs));
  }
}

function buildOperatorWhere(
  filter: QueryRequestLogsFilter,
): { whereSql: string; params: Array<string | number> } {
  const whereClauses: string[] = [];
  const params: Array<string | number> = [];

  if (filter.channelId) {
    whereClauses.push('l.channel_id = ?');
    params.push(filter.channelId);
  }
  if (filter.apiKeyId) {
    whereClauses.push('l.api_key_id = ?');
    params.push(filter.apiKeyId);
  }
  if (filter.outcome) {
    if (filter.outcome === 'errors') {
      whereClauses.push("l.outcome IN ('error', 'stream_interrupted')");
    } else {
      whereClauses.push('l.outcome = ?');
      params.push(filter.outcome);
    }
  }
  if (filter.protocol) {
    whereClauses.push('l.client_protocol = ?');
    params.push(filter.protocol);
  }
  appendMultiDimLogClauses(whereClauses, params, filter, true);
  if (filter.q && filter.q.trim()) {
    const pattern = `%${escapeSqlLike(filter.q.trim())}%`;
    whereClauses.push(
      "(l.error_summary LIKE ? ESCAPE '\\' OR l.request_model LIKE ? ESCAPE '\\' OR l.upstream_model LIKE ? ESCAPE '\\' OR l.id LIKE ? ESCAPE '\\')",
    );
    params.push(pattern, pattern, pattern, pattern);
  }

  const whereSql =
    whereClauses.length > 0 ? `WHERE ${whereClauses.join(' AND ')}` : '';
  return { whereSql, params };
}

function mapOperatorLogRow(
  r: Record<string, unknown>,
  includeTrace: boolean,
): RequestLogView {
  const rawAudit = String(r.usage_audit_status ?? '') as UsageAuditStatus;
  return {
    id: String(r.id),
    createdAt: Number(r.created_at),
    apiKeyId: r.api_key_id ? String(r.api_key_id) : null,
    apiKeyName: r.api_key_name ? String(r.api_key_name) : null,
    channelId: r.channel_id ? String(r.channel_id) : null,
    channelName: r.channel_name ? String(r.channel_name) : null,
    ...(includeTrace
      ? {
          servedChannelId: r.served_channel_id ? String(r.served_channel_id) : null,
          underlyingMerchantId: r.underlying_merchant_id
            ? String(r.underlying_merchant_id)
            : null,
          billingHops: safeParseJson<BillingHopLogRecord[]>(
            typeof r.billing_hops_json === 'string' ? r.billing_hops_json : '[]',
            [],
          ),
        }
      : {}),
    clientProtocol: String(r.client_protocol),
    upstreamProtocol: String(r.upstream_protocol),
    translated: Number(r.translated) === 1,
    requestModel: String(r.request_model),
    upstreamModel: String(r.upstream_model),
    stream: Number(r.stream) === 1,
    statusCode: Number(r.status_code),
    outcome: String(r.outcome),
    attempts: Number(r.attempts),
    stickyHit: Number(r.sticky_hit) === 1,
    ttftMs: r.ttft_ms !== null && r.ttft_ms !== undefined ? Number(r.ttft_ms) : null,
    durationMs: Number(r.duration_ms),
    inputTokens: Number(r.input_tokens),
    cacheReadTokens: Number(r.cache_read_tokens),
    cacheWriteTokens: Number(r.cache_write_tokens),
    outputTokens: Number(r.output_tokens),
    platformInputTokens: Number(r.platform_input_tokens ?? 0),
    platformOutputTokens: Number(r.platform_output_tokens ?? 0),
    usageAuditStatus: VALID_USAGE_AUDIT_STATUSES.has(rawAudit) ? rawAudit : 'verified_ok',
    costCny: normalizeZero(roundMicroCny(Number(r.cost_cny ?? 0))),
    merchantId: r.merchant_id ? String(r.merchant_id) : null,
    merchantEarningCny: normalizeZero(roundMicroCny(Number(r.merchant_earning_cny ?? 0))),
    platformCommissionCny: normalizeZero(roundMicroCny(Number(r.platform_commission_cny ?? 0))),
    errorSummary: String(r.error_summary || ''),
    errorGuide:
      Number(r.status_code) >= 400 ||
      (String(r.outcome) !== 'success' && String(r.outcome) !== 'failover_success')
        ? resolveFlashErrorGuide({
            status: Number(r.status_code),
            message: String(r.error_summary || ''),
            protocol: String(r.client_protocol),
            outcome: String(r.outcome),
          })
        : null,
    attemptTrace: includeTrace
      ? stripTraceEnvelope(
          safeParseJson<AttemptTraceItem[]>(
            typeof r.attempt_trace_json === 'string'
              ? r.attempt_trace_json
              : '[]',
            [],
          ),
        )
      : [],
  };
}

export function executeQueryRequestLogs(
  ctx: RepositoryContext,
  filter: QueryRequestLogsFilter = {},
): { items: RequestLogView[]; total: number } {
  const { whereSql, params } = buildOperatorWhere(filter);
  const limit = Math.min(Math.max(Math.floor(filter.limit ?? 50), 1), 200);
  const offset = Math.max(Math.floor(filter.offset ?? 0), 0);

  const countRow = ctx.db.raw
    .prepare(`SELECT COUNT(*) AS cnt FROM request_logs l ${whereSql}`)
    .get(...params) as { cnt?: number } | undefined;

  const rows = toPlainArray(
    ctx.db.raw
      .prepare(
        `SELECT l.*, c.name AS channel_name, k.name AS api_key_name
         FROM request_logs l
         LEFT JOIN channels c ON c.id = l.channel_id
         LEFT JOIN api_keys k ON k.id = l.api_key_id
         ${whereSql}
         ORDER BY l.created_at DESC, l.rowid DESC
         LIMIT ? OFFSET ?`,
      )
      .all(...params, limit, offset) as Array<Record<string, unknown>>,
  );

  return {
    items: rows.map((r) => mapOperatorLogRow(r, true)),
    total: Number(countRow?.cnt ?? 0),
  };
}

export function executeQueryUserRequestLogs(
  ctx: RepositoryContext,
  ownerUserId: string,
  filter: QueryUserRequestLogsFilter = {},
): { items: DesensitizedUserLogView[]; total: number } {
  const trimmedOwner = ownerUserId.trim();
  if (!trimmedOwner) return { items: [], total: 0 };

  const whereClauses: string[] = ['k.owner_user_id = ?'];
  const params: Array<string | number> = [trimmedOwner];

  if (filter.apiKeyId && filter.apiKeyId.trim()) {
    whereClauses.push('l.api_key_id = ?');
    params.push(filter.apiKeyId.trim());
  }
  if (filter.outcome) {
    if (filter.outcome === 'errors') {
      whereClauses.push("l.outcome IN ('error', 'stream_interrupted')");
    } else {
      whereClauses.push('l.outcome = ?');
      params.push(filter.outcome);
    }
  }
  if (filter.sourceType && VALID_CHANNEL_SOURCE_TYPES.has(filter.sourceType)) {
    whereClauses.push(
      "l.channel_id IS NOT NULL AND COALESCE(sc.source_type, c.source_type, 'official_payg') = ?",
    );
    params.push(filter.sourceType);
  }
  appendMultiDimLogClauses(whereClauses, params, filter, false);
  if (filter.q && filter.q.trim()) {
    const pattern = `%${escapeSqlLike(filter.q.trim())}%`;
    whereClauses.push("(l.request_model LIKE ? ESCAPE '\\' OR l.id LIKE ? ESCAPE '\\')");
    params.push(pattern, pattern);
  }

  const whereSql = `WHERE ${whereClauses.join(' AND ')}`;
  const limit = Math.min(Math.max(Math.floor(filter.limit ?? 50), 1), 5000);
  const offset = Math.max(Math.floor(filter.offset ?? 0), 0);

  const countRow = ctx.db.raw
    .prepare(
      `SELECT COUNT(*) AS cnt FROM request_logs l
       INNER JOIN api_keys k ON k.id = l.api_key_id
       LEFT JOIN channels c ON c.id = l.channel_id
       LEFT JOIN channels sc ON sc.id = l.served_channel_id
       ${whereSql}`,
    )
    .get(...params) as { cnt?: number } | undefined;

  const rows = toPlainArray(
    ctx.db.raw
      .prepare(
        `SELECT
          l.id, l.created_at, l.api_key_id, k.name AS api_key_name,
          k.model_aliases_json AS api_key_model_aliases_json,
          k.price_multiplier AS api_key_price_multiplier,
          l.channel_id, l.served_channel_id, l.billing_hops_json,
          c.id AS joined_channel_id, c.source_type AS channel_source_type,
          c.upstream_channel_id AS channel_upstream_channel_id,
          sc.source_type AS served_source_type,
          l.client_protocol, l.request_model, l.stream, l.status_code,
          l.outcome, l.attempts, l.sticky_hit, l.ttft_ms, l.duration_ms,
          l.input_tokens, l.cache_read_tokens, l.cache_write_tokens, l.output_tokens,
          l.platform_input_tokens, l.platform_output_tokens, l.usage_audit_status,
          l.cost_cny, l.error_summary
         FROM request_logs l
         INNER JOIN api_keys k ON k.id = l.api_key_id
         LEFT JOIN channels c ON c.id = l.channel_id
         LEFT JOIN channels sc ON sc.id = l.served_channel_id
         ${whereSql}
         ORDER BY l.created_at DESC, l.rowid DESC
         LIMIT ? OFFSET ?`,
      )
      .all(...params, limit, offset) as Array<Record<string, unknown>>,
  );

  const settings = ctx.db.getSystemSettingsReadonly();

  const items: DesensitizedUserLogView[] = rows.map((r) => {
    const hasJoinedChannel = Boolean(r.joined_channel_id) || Boolean(r.served_source_type);
    const effectiveSourceTypeRaw = r.served_source_type ?? r.channel_source_type;
    const sourceType: ChannelSourceType | null = hasJoinedChannel
      ? normalizeChannelSourceTypeRow(
          effectiveSourceTypeRaw ? String(effectiveSourceTypeRaw) : null,
          null,
        )
      : null;
    const parsedHops = safeParseJson<BillingHopLogRecord[]>(
      typeof r.billing_hops_json === 'string' ? r.billing_hops_json : '[]',
      [],
    );
    const isResale = Boolean(
      (r.served_channel_id &&
        r.channel_id &&
        String(r.served_channel_id) !== String(r.channel_id)) ||
        (typeof r.channel_upstream_channel_id === 'string' &&
          r.channel_upstream_channel_id.trim().length > 0) ||
        parsedHops.length > 1,
    );
    const statusCode = Number(r.status_code);
    const outcome = String(r.outcome);
    const rawError = String(r.error_summary || '');
    const hasChannel =
      Boolean(r.channel_id) ||
      Boolean(r.served_channel_id) ||
      Number(r.attempts ?? 0) > 0;
    let safeErrorSummary = '';
    if (outcome === 'client_aborted') {
      safeErrorSummary = '客户端已中止请求';
    } else if (outcome === 'stream_interrupted') {
      safeErrorSummary = '流式输出中断';
    } else if (outcome !== 'success' && outcome !== 'failover_success') {
      if (hasChannel) {
        safeErrorSummary =
          statusCode >= 500
            ? `上游服务暂时繁忙 (HTTP ${statusCode})`
            : `上游请求异常 (HTTP ${statusCode || 502})`;
      } else if (
        rawError.includes('quota-guarded') ||
        rawError.includes('proactive quota guard')
      ) {
        safeErrorSummary = '上游渠道触发水位保护，请稍后重试';
      } else {
        safeErrorSummary = rawError;
      }
    }
    const isNonSuccess =
      statusCode >= 400 ||
      (outcome !== 'success' && outcome !== 'failover_success');
    const errorGuide = isNonSuccess
      ? resolveFlashErrorGuide({
          status: statusCode,
          message: rawError || safeErrorSummary,
          protocol: String(r.client_protocol),
          outcome,
        })
      : null;
    const rawAudit = String(r.usage_audit_status ?? '') as UsageAuditStatus;
    const createdAt = Number(r.created_at);
    const requestModel = String(r.request_model || '');
    const keyAliases = sanitizeStoredModelAliases(r.api_key_model_aliases_json);
    const aliasResult = resolveApiKeyModelAlias(requestModel, keyAliases);
    const resolvedModel = aliasResult.resolvedModel || requestModel || null;
    const costCny = normalizeZero(roundMicroCny(Number(r.cost_cny ?? 0)));
    const pricingRule = resolvePricingRule(
      resolvedModel ?? requestModel,
      '',
      settings.modelPricing,
    );
    const offPeakApplied = Boolean(
      (outcome === 'success' || outcome === 'failover_success' || costCny > 0) &&
        isBeijingOffPeak(createdAt) &&
        pricingRule.offPeakDiscount,
    );
    const rawKeyMult = Number(r.api_key_price_multiplier);
    const priceMultiplier =
      Number.isFinite(rawKeyMult) && rawKeyMult > 0
        ? Math.round(rawKeyMult * 10_000) / 10_000
        : 1;
    return {
      id: String(r.id),
      createdAt,
      apiKeyId: r.api_key_id ? String(r.api_key_id) : null,
      apiKeyName: r.api_key_name ? String(r.api_key_name) : null,
      sourceType,
      clientProtocol: String(r.client_protocol),
      requestModel,
      resolvedModel,
      offPeakApplied,
      priceMultiplier,
      stream: Number(r.stream) === 1,
      statusCode,
      outcome,
      attempts: Number(r.attempts),
      stickyHit: Number(r.sticky_hit) === 1,
      ttftMs: r.ttft_ms !== null && r.ttft_ms !== undefined ? Number(r.ttft_ms) : null,
      durationMs: Number(r.duration_ms),
      inputTokens: Number(r.input_tokens),
      cacheReadTokens: Number(r.cache_read_tokens),
      cacheWriteTokens: Number(r.cache_write_tokens),
      outputTokens: Number(r.output_tokens),
      platformInputTokens: Number(r.platform_input_tokens ?? 0),
      platformOutputTokens: Number(r.platform_output_tokens ?? 0),
      usageAuditStatus: VALID_USAGE_AUDIT_STATUSES.has(rawAudit) ? rawAudit : 'verified_ok',
      costCny,
      isResale,
      errorSummary: safeErrorSummary,
      errorGuide,
    };
  });

  return { items, total: Number(countRow?.cnt ?? 0) };
}

export function executeQueryRequestLogsForExport(
  ctx: RepositoryContext,
  filter: QueryRequestLogsForExportFilter = {},
): Array<
  RequestLogView & {
    channelTier: number | null;
    channelSourceType: string | null;
    requestUnits: number;
  }
> {
  const { whereSql, params } = buildOperatorWhere(filter);
  const limit = Math.min(Math.max(Math.floor(filter.limit ?? 5000), 1), 10_000);

  const rows = toPlainArray(
    ctx.db.raw
      .prepare(
        `SELECT
          l.id, l.created_at, l.api_key_id, l.channel_id, l.client_protocol,
          l.upstream_protocol, l.translated, l.request_model, l.upstream_model,
          l.stream, l.status_code, l.outcome, l.attempts, l.sticky_hit,
          l.ttft_ms, l.duration_ms, l.input_tokens, l.cache_read_tokens,
          l.cache_write_tokens, l.output_tokens, l.request_units, l.platform_input_tokens,
          l.platform_output_tokens, l.usage_audit_status, l.cost_cny,
          l.merchant_id, l.merchant_earning_cny, l.platform_commission_cny,
          l.error_summary, c.name AS channel_name, c.tier AS channel_tier,
          c.source_type AS channel_source_type, k.name AS api_key_name
         FROM request_logs l
         LEFT JOIN channels c ON c.id = l.channel_id
         LEFT JOIN api_keys k ON k.id = l.api_key_id
         ${whereSql}
         ORDER BY l.created_at DESC, l.rowid DESC
         LIMIT ?`,
      )
      .all(...params, limit) as Array<Record<string, unknown>>,
  );

  return rows.map((r) => ({
    ...mapOperatorLogRow(r, false),
    channelTier:
      r.channel_tier !== null && r.channel_tier !== undefined
        ? Number(r.channel_tier)
        : null,
    channelSourceType: r.channel_source_type
      ? String(r.channel_source_type)
      : null,
    requestUnits:
      r.request_units !== null && r.request_units !== undefined
        ? Number(r.request_units)
        : 1,
  }));
}
