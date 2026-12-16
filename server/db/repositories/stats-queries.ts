import { roundMicroCny } from '../../core/billing-chain.js';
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

export class StatsQueriesRepo {
  constructor(private readonly ctx: RepositoryContext) {}

  public queryRequestLogs(filter: {
    limit?: number;
    offset?: number;
    channelId?: string;
    apiKeyId?: string;
    outcome?: string;
    protocol?: string;
    q?: string;
    sinceMs?: number;
  }): { items: RequestLogView[]; total: number } {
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
    if (filter.sinceMs && Number.isFinite(filter.sinceMs)) {
      whereClauses.push('l.created_at >= ?');
      params.push(Math.floor(filter.sinceMs));
    }
    if (filter.q && filter.q.trim()) {
      const pattern = `%${filter.q.trim()}%`;
      whereClauses.push(
        '(l.error_summary LIKE ? OR l.request_model LIKE ? OR l.upstream_model LIKE ? OR l.id LIKE ?)',
      );
      params.push(pattern, pattern, pattern, pattern);
    }

    const whereSql =
      whereClauses.length > 0 ? `WHERE ${whereClauses.join(' AND ')}` : '';
    const limit = Math.min(Math.max(filter.limit ?? 50, 1), 200);
    const offset = Math.max(filter.offset ?? 0, 0);

    const countRow = this.ctx.db.raw
      .prepare(`SELECT COUNT(*) AS cnt FROM request_logs l ${whereSql}`)
      .get(...params) as { cnt: number };

    const rows = toPlainArray(
      this.ctx.db.raw
        .prepare(
          `SELECT
            l.*,
            c.name AS channel_name,
            k.name AS api_key_name
           FROM request_logs l
           LEFT JOIN channels c ON c.id = l.channel_id
           LEFT JOIN api_keys k ON k.id = l.api_key_id
           ${whereSql}
           ORDER BY l.created_at DESC, l.rowid DESC
           LIMIT ? OFFSET ?`,
        )
        .all(...params, limit, offset) as Array<Record<string, unknown>>,
    );

    const items: RequestLogView[] = rows.map((r) => ({
      id: String(r.id),
      createdAt: Number(r.created_at),
      apiKeyId: r.api_key_id ? String(r.api_key_id) : null,
      apiKeyName: r.api_key_name ? String(r.api_key_name) : null,
      channelId: r.channel_id ? String(r.channel_id) : null,
      channelName: r.channel_name ? String(r.channel_name) : null,
      servedChannelId: r.served_channel_id ? String(r.served_channel_id) : null,
      underlyingMerchantId: r.underlying_merchant_id
        ? String(r.underlying_merchant_id)
        : null,
      billingHops: safeParseJson<BillingHopLogRecord[]>(
        typeof r.billing_hops_json === 'string' ? r.billing_hops_json : '[]',
        [],
      ),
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
      ttftMs:
        r.ttft_ms !== null && r.ttft_ms !== undefined
          ? Number(r.ttft_ms)
          : null,
      durationMs: Number(r.duration_ms),
      inputTokens: Number(r.input_tokens),
      cacheReadTokens: Number(r.cache_read_tokens),
      cacheWriteTokens: Number(r.cache_write_tokens),
      outputTokens: Number(r.output_tokens),
      platformInputTokens: Number(r.platform_input_tokens ?? 0),
      platformOutputTokens: Number(r.platform_output_tokens ?? 0),
      usageAuditStatus: VALID_USAGE_AUDIT_STATUSES.has(
        String(r.usage_audit_status ?? '') as UsageAuditStatus,
      )
        ? (String(r.usage_audit_status) as UsageAuditStatus)
        : 'verified_ok',
      costCny: normalizeZero(roundMicroCny(Number(r.cost_cny ?? 0))),
      merchantId: r.merchant_id ? String(r.merchant_id) : null,
      merchantEarningCny: normalizeZero(
        roundMicroCny(Number(r.merchant_earning_cny ?? 0)),
      ),
      platformCommissionCny: normalizeZero(
        roundMicroCny(Number(r.platform_commission_cny ?? 0)),
      ),
      errorSummary: String(r.error_summary || ''),
      attemptTrace: stripTraceEnvelope(
        safeParseJson<AttemptTraceItem[]>(
          typeof r.attempt_trace_json === 'string' ? r.attempt_trace_json : '[]',
          [],
        ),
      ),
    }));

    return {
      items,
      total: Number(countRow?.cnt ?? 0),
    };
  }

  public queryUserRequestLogs(
    ownerUserId: string,
    filter: {
      limit?: number;
      offset?: number;
      apiKeyId?: string;
      outcome?: string;
      sourceType?: ChannelSourceType;
      q?: string;
      sinceMs?: number;
    } = {},
  ): { items: DesensitizedUserLogView[]; total: number } {
    const trimmedOwner = ownerUserId.trim();
    if (!trimmedOwner) {
      return { items: [], total: 0 };
    }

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
    if (
      filter.sourceType &&
      VALID_CHANNEL_SOURCE_TYPES.has(filter.sourceType)
    ) {
      whereClauses.push(
        "l.channel_id IS NOT NULL AND COALESCE(sc.source_type, c.source_type, 'official_payg') = ?",
      );
      params.push(filter.sourceType);
    }
    if (filter.sinceMs && Number.isFinite(filter.sinceMs)) {
      whereClauses.push('l.created_at >= ?');
      params.push(Math.floor(filter.sinceMs));
    }
    if (filter.q && filter.q.trim()) {
      const pattern = `%${filter.q.trim()}%`;
      whereClauses.push('(l.request_model LIKE ? OR l.id LIKE ?)');
      params.push(pattern, pattern);
    }

    const whereSql = `WHERE ${whereClauses.join(' AND ')}`;
    const limit = Math.min(Math.max(filter.limit ?? 50, 1), 200);
    const offset = Math.max(filter.offset ?? 0, 0);

    const countRow = this.ctx.db.raw
      .prepare(
        `SELECT COUNT(*) AS cnt
         FROM request_logs l
         INNER JOIN api_keys k ON k.id = l.api_key_id
         LEFT JOIN channels c ON c.id = l.channel_id
         LEFT JOIN channels sc ON sc.id = l.served_channel_id
         ${whereSql}`,
      )
      .get(...params) as { cnt?: number } | undefined;

    const rows = toPlainArray(
      this.ctx.db.raw
        .prepare(
          `SELECT
            l.id,
            l.created_at,
            l.api_key_id,
            k.name AS api_key_name,
            l.channel_id,
            l.served_channel_id,
            l.billing_hops_json,
            c.id AS joined_channel_id,
            c.source_type AS channel_source_type,
            c.tier AS channel_tier,
            c.upstream_channel_id AS channel_upstream_channel_id,
            sc.source_type AS served_source_type,
            sc.tier AS served_tier,
            l.client_protocol,
            l.request_model,
            l.stream,
            l.status_code,
            l.outcome,
            l.attempts,
            l.sticky_hit,
            l.ttft_ms,
            l.duration_ms,
            l.input_tokens,
            l.cache_read_tokens,
            l.cache_write_tokens,
            l.output_tokens,
            l.platform_input_tokens,
            l.platform_output_tokens,
            l.usage_audit_status,
            l.cost_cny,
            l.error_summary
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

    const items: DesensitizedUserLogView[] = rows.map((r) => {
      const hasJoinedChannel =
        Boolean(r.joined_channel_id) || Boolean(r.served_source_type);
      const effectiveSourceTypeRaw =
        r.served_source_type ?? r.channel_source_type;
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
      const hasChannel = Boolean(r.channel_id);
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
      return {
        id: String(r.id),
        createdAt: Number(r.created_at),
        apiKeyId: r.api_key_id ? String(r.api_key_id) : null,
        apiKeyName: r.api_key_name ? String(r.api_key_name) : null,
        sourceType,
        clientProtocol: String(r.client_protocol),
        requestModel: String(r.request_model),
        stream: Number(r.stream) === 1,
        statusCode,
        outcome,
        attempts: Number(r.attempts),
        stickyHit: Number(r.sticky_hit) === 1,
        ttftMs:
          r.ttft_ms !== null && r.ttft_ms !== undefined
            ? Number(r.ttft_ms)
            : null,
        durationMs: Number(r.duration_ms),
        inputTokens: Number(r.input_tokens),
        cacheReadTokens: Number(r.cache_read_tokens),
        cacheWriteTokens: Number(r.cache_write_tokens),
        outputTokens: Number(r.output_tokens),
        platformInputTokens: Number(r.platform_input_tokens ?? 0),
        platformOutputTokens: Number(r.platform_output_tokens ?? 0),
        usageAuditStatus: VALID_USAGE_AUDIT_STATUSES.has(
          String(r.usage_audit_status ?? '') as UsageAuditStatus,
        )
          ? (String(r.usage_audit_status) as UsageAuditStatus)
          : 'verified_ok',
        costCny: normalizeZero(roundMicroCny(Number(r.cost_cny ?? 0))),
        isResale,
        errorSummary: safeErrorSummary,
      };
    });

    return {
      items,
      total: Number(countRow?.cnt ?? 0),
    };
  }

  public listRecentErrorLogs(limit = 5): RequestLogView[] {
    const safeLimit = Math.min(Math.max(Math.floor(limit || 5), 1), 100);
    if (!this.ctx.stmtListRecentErrorLogs) {
      this.ctx.stmtListRecentErrorLogs = this.ctx.db.raw.prepare(
        `SELECT
          l.id,
          l.created_at,
          l.api_key_id,
          l.channel_id,
          l.client_protocol,
          l.upstream_protocol,
          l.translated,
          l.request_model,
          l.upstream_model,
          l.stream,
          l.status_code,
          l.outcome,
          l.attempts,
          l.sticky_hit,
          l.ttft_ms,
          l.duration_ms,
          l.input_tokens,
          l.cache_read_tokens,
          l.cache_write_tokens,
          l.output_tokens,
          l.platform_input_tokens,
          l.platform_output_tokens,
          l.usage_audit_status,
          l.cost_cny,
          l.merchant_id,
          l.merchant_earning_cny,
          l.platform_commission_cny,
          l.error_summary,
          c.name AS channel_name,
          k.name AS api_key_name
         FROM request_logs l
         LEFT JOIN channels c ON c.id = l.channel_id
         LEFT JOIN api_keys k ON k.id = l.api_key_id
         WHERE l.outcome IN ('error', 'stream_interrupted')
         ORDER BY l.created_at DESC, l.rowid DESC
         LIMIT ?`,
      );
    }

    const rows = toPlainArray(
      this.ctx.stmtListRecentErrorLogs.all(safeLimit) as Array<
        Record<string, unknown>
      >,
    );

    return rows.map((r) => ({
      id: String(r.id),
      createdAt: Number(r.created_at),
      apiKeyId: r.api_key_id ? String(r.api_key_id) : null,
      apiKeyName: r.api_key_name ? String(r.api_key_name) : null,
      channelId: r.channel_id ? String(r.channel_id) : null,
      channelName: r.channel_name ? String(r.channel_name) : null,
      servedChannelId: r.served_channel_id ? String(r.served_channel_id) : null,
      underlyingMerchantId: r.underlying_merchant_id
        ? String(r.underlying_merchant_id)
        : null,
      billingHops: safeParseJson<BillingHopLogRecord[]>(
        typeof r.billing_hops_json === 'string' ? r.billing_hops_json : '[]',
        [],
      ),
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
      ttftMs:
        r.ttft_ms !== null && r.ttft_ms !== undefined
          ? Number(r.ttft_ms)
          : null,
      durationMs: Number(r.duration_ms),
      inputTokens: Number(r.input_tokens),
      cacheReadTokens: Number(r.cache_read_tokens),
      cacheWriteTokens: Number(r.cache_write_tokens),
      outputTokens: Number(r.output_tokens),
      platformInputTokens: Number(r.platform_input_tokens ?? 0),
      platformOutputTokens: Number(r.platform_output_tokens ?? 0),
      usageAuditStatus: VALID_USAGE_AUDIT_STATUSES.has(
        String(r.usage_audit_status ?? '') as UsageAuditStatus,
      )
        ? (String(r.usage_audit_status) as UsageAuditStatus)
        : 'verified_ok',
      costCny: normalizeZero(roundMicroCny(Number(r.cost_cny ?? 0))),
      merchantId: r.merchant_id ? String(r.merchant_id) : null,
      merchantEarningCny: normalizeZero(
        roundMicroCny(Number(r.merchant_earning_cny ?? 0)),
      ),
      platformCommissionCny: normalizeZero(
        roundMicroCny(Number(r.platform_commission_cny ?? 0)),
      ),
      errorSummary: String(r.error_summary || ''),
      attemptTrace: [],
    }));
  }

  public queryRequestLogsForExport(filter: {
    limit?: number;
    channelId?: string;
    apiKeyId?: string;
    outcome?: string;
    protocol?: string;
    q?: string;
    sinceMs?: number;
  }): Array<
    RequestLogView & {
      channelTier: number | null;
      channelSourceType: string | null;
    }
  > {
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
    if (filter.sinceMs && Number.isFinite(filter.sinceMs)) {
      whereClauses.push('l.created_at >= ?');
      params.push(Math.floor(filter.sinceMs));
    }
    if (filter.q && filter.q.trim()) {
      const pattern = `%${filter.q.trim()}%`;
      whereClauses.push(
        '(l.error_summary LIKE ? OR l.request_model LIKE ? OR l.upstream_model LIKE ? OR l.id LIKE ?)',
      );
      params.push(pattern, pattern, pattern, pattern);
    }

    const whereSql =
      whereClauses.length > 0 ? `WHERE ${whereClauses.join(' AND ')}` : '';
    const limit = Math.min(Math.max(filter.limit ?? 5000, 1), 10_000);

    const rows = toPlainArray(
      this.ctx.db.raw
        .prepare(
          `SELECT
            l.id,
            l.created_at,
            l.api_key_id,
            l.channel_id,
            l.client_protocol,
            l.upstream_protocol,
            l.translated,
            l.request_model,
            l.upstream_model,
            l.stream,
            l.status_code,
            l.outcome,
            l.attempts,
            l.sticky_hit,
            l.ttft_ms,
            l.duration_ms,
            l.input_tokens,
            l.cache_read_tokens,
            l.cache_write_tokens,
            l.output_tokens,
            l.platform_input_tokens,
            l.platform_output_tokens,
            l.usage_audit_status,
            l.cost_cny,
            l.merchant_id,
            l.merchant_earning_cny,
            l.platform_commission_cny,
            l.error_summary,
            c.name AS channel_name,
            c.tier AS channel_tier,
            c.source_type AS channel_source_type,
            k.name AS api_key_name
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
      id: String(r.id),
      createdAt: Number(r.created_at),
      apiKeyId: r.api_key_id ? String(r.api_key_id) : null,
      apiKeyName: r.api_key_name ? String(r.api_key_name) : null,
      channelId: r.channel_id ? String(r.channel_id) : null,
      channelName: r.channel_name ? String(r.channel_name) : null,
      channelTier:
        r.channel_tier !== null && r.channel_tier !== undefined
          ? Number(r.channel_tier)
          : null,
      channelSourceType: r.channel_source_type
        ? String(r.channel_source_type)
        : null,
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
      ttftMs:
        r.ttft_ms !== null && r.ttft_ms !== undefined
          ? Number(r.ttft_ms)
          : null,
      durationMs: Number(r.duration_ms),
      inputTokens: Number(r.input_tokens),
      cacheReadTokens: Number(r.cache_read_tokens),
      cacheWriteTokens: Number(r.cache_write_tokens),
      outputTokens: Number(r.output_tokens),
      platformInputTokens: Number(r.platform_input_tokens ?? 0),
      platformOutputTokens: Number(r.platform_output_tokens ?? 0),
      usageAuditStatus: VALID_USAGE_AUDIT_STATUSES.has(
        String(r.usage_audit_status ?? '') as UsageAuditStatus,
      )
        ? (String(r.usage_audit_status) as UsageAuditStatus)
        : 'verified_ok',
      costCny: normalizeZero(roundMicroCny(Number(r.cost_cny ?? 0))),
      merchantId: r.merchant_id ? String(r.merchant_id) : null,
      merchantEarningCny: normalizeZero(
        roundMicroCny(Number(r.merchant_earning_cny ?? 0)),
      ),
      platformCommissionCny: normalizeZero(
        roundMicroCny(Number(r.platform_commission_cny ?? 0)),
      ),
      errorSummary: String(r.error_summary || ''),
      attemptTrace: [],
    }));
  }
}
