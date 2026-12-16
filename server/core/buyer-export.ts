import { Hono, type Context } from 'hono';
import { getCookie } from 'hono/cookie';
import { roundMicroCny } from './billing-chain.js';
import {
  resolveApiKeyModelAlias,
  sanitizeStoredModelAliases,
} from './model-aliases.js';
import { resolvePricingRule } from './pricing.js';
import { resolveFlashErrorGuide } from './proxy/error-guide.js';
import {
  formatBeijingDateTime,
  getBeijingDateKey,
  isBeijingOffPeak,
} from './time.js';
import {
  VALID_USAGE_AUDIT_STATUSES,
  type UsageAuditStatus,
} from './usage-auditor.js';
import type { IdentityRepository } from '../db/identity-repo.js';
import {
  VALID_LEDGER_ENTRY_KINDS,
  type LedgerAccountType,
  type LedgerEntryKind,
} from '../db/ledger-repo.js';
import {
  normalizeChannelSourceTypeRow,
  safeParseJson,
} from '../db/repositories/helpers.js';
import {
  appendMultiDimLogClauses,
  escapeSqlLike,
} from '../db/repositories/log-query-helpers.js';
import {
  VALID_CHANNEL_SOURCE_TYPES,
  VALID_LOG_STATUS_GROUPS,
  type BillingHopLogRecord,
  type ChannelSourceType,
  type DesensitizedUserLogView,
  type FlashRepository,
  type LogStatusGroup,
  type QueryUserRequestLogsFilter,
} from '../db/repositories.js';
import { toPlainArray, type FlashDatabase } from '../db/sqlite.js';
import {
  SESSION_COOKIE_NAME,
  buildAuthenticatedUser,
  type AuthenticatedUser,
} from '../routes/auth.js';

const FORMULA_START_RE = /^[=+\-@\t\r]/;

const RANGE_MS: Record<string, number> = {
  '1h': 60 * 60 * 1000,
  '24h': 24 * 60 * 60 * 1000,
  '7d': 7 * 24 * 60 * 60 * 1000,
  '30d': 30 * 24 * 60 * 60 * 1000,
};

function normalizeZero(val: number): number {
  return Object.is(val, -0) ? 0 : val;
}

export class BuyerExportValidationError extends Error {
  public readonly code: string;

  constructor(message: string, code = 'invalid_request') {
    super(message);
    this.name = 'BuyerExportValidationError';
    this.code = code;
  }
}

export interface BuyerLogExportFilters {
  apiKeyId?: string;
  outcome?: string;
  sourceType?: ChannelSourceType;
  model?: string;
  statusGroup?: LogStatusGroup;
  minDurationMs?: number;
  sinceMs?: number;
  untilMs?: number;
  q?: string;
  limit?: number;
}

export interface BuyerLedgerExportFilters {
  kind?: string;
  sinceMs?: number;
  untilMs?: number;
  limit?: number;
}

export interface BuyerExportResult {
  filename: string;
  contentType: string;
  body: string;
}

export interface BuyerExportLogItem extends DesensitizedUserLogView {
  createdAtIso: string;
  creditsCost: number;
}

export interface BuyerExportLedgerItem {
  id: string;
  createdAt: number;
  createdAtIso: string;
  requestId: string | null;
  requestModel: string | null;
  accountType: LedgerAccountType;
  kind: LedgerEntryKind;
  amountCny: number;
  creditsAmount: number;
  merchantId: string | null;
  merchantName: string | null;
  note: string;
}

export function escapeBuyerCsvCell(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'number') {
    return Number.isFinite(value) ? String(normalizeZero(value)) : '';
  }
  if (typeof value === 'boolean') return value ? 'true' : 'false';

  let s = String(value);
  if (FORMULA_START_RE.test(s) || FORMULA_START_RE.test(s.trimStart())) {
    s = `'${s}`;
  }
  if (/[",\r\n]/.test(s)) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

export function buildBuyerCsvWithBom(
  headers: readonly string[],
  rows: ReadonlyArray<ReadonlyArray<unknown>>,
): string {
  const lines = [headers.map((h) => escapeBuyerCsvCell(h)).join(',')];
  for (const row of rows) {
    lines.push(row.map((cell) => escapeBuyerCsvCell(cell)).join(','));
  }
  return `\uFEFF${lines.join('\r\n')}\r\n`;
}

function clampExportLimit(rawLimit: number | undefined): number {
  if (typeof rawLimit === 'number' && Number.isFinite(rawLimit)) {
    return Math.min(Math.max(Math.floor(rawLimit), 1), 5000);
  }
  return 2000;
}

function validateFormat(format: string): 'csv' | 'json' {
  if (format !== 'csv' && format !== 'json') {
    throw new BuyerExportValidationError('导出格式仅支持 csv 或 json');
  }
  return format;
}

export function queryPersonalUserRequestLogs(
  db: FlashDatabase,
  ownerUserId: string,
  filter: QueryUserRequestLogsFilter = {},
): { items: DesensitizedUserLogView[]; total: number } {
  const trimmedOwner = ownerUserId.trim();
  if (!trimmedOwner) return { items: [], total: 0 };

  const whereClauses: string[] = [
    'k.owner_user_id = ?',
    'k.org_id IS NULL',
    'l.org_id IS NULL',
  ];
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
    whereClauses.push(
      "(l.request_model LIKE ? ESCAPE '\\' OR l.id LIKE ? ESCAPE '\\')",
    );
    params.push(pattern, pattern);
  }

  const whereSql = `WHERE ${whereClauses.join(' AND ')}`;
  const limit = Math.min(Math.max(Math.floor(filter.limit ?? 50), 1), 5000);
  const offset = Math.max(Math.floor(filter.offset ?? 0), 0);

  const countRow = db.raw
    .prepare(
      `SELECT COUNT(*) AS cnt FROM request_logs l
       INNER JOIN api_keys k ON k.id = l.api_key_id
       LEFT JOIN channels c ON c.id = l.channel_id
       LEFT JOIN channels sc ON sc.id = l.served_channel_id
       ${whereSql}`,
    )
    .get(...params) as { cnt?: number } | undefined;

  const rows = toPlainArray(
    db.raw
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

  const settings = db.getSystemSettingsReadonly();
  const items: DesensitizedUserLogView[] = rows.map((r) => {
    const hasJoinedChannel =
      Boolean(r.joined_channel_id) || Boolean(r.served_source_type);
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
      ttftMs:
        r.ttft_ms !== null && r.ttft_ms !== undefined ? Number(r.ttft_ms) : null,
      durationMs: Number(r.duration_ms),
      inputTokens: Number(r.input_tokens),
      cacheReadTokens: Number(r.cache_read_tokens),
      cacheWriteTokens: Number(r.cache_write_tokens),
      outputTokens: Number(r.output_tokens),
      platformInputTokens: Number(r.platform_input_tokens ?? 0),
      platformOutputTokens: Number(r.platform_output_tokens ?? 0),
      usageAuditStatus: VALID_USAGE_AUDIT_STATUSES.has(rawAudit)
        ? rawAudit
        : 'verified_ok',
      costCny,
      isResale,
      errorSummary: safeErrorSummary,
      errorGuide,
    };
  });

  return { items, total: Number(countRow?.cnt ?? 0) };
}

export function exportBuyerLogs(params: {
  repo: FlashRepository;
  db: FlashDatabase;
  userId: string;
  format: 'csv' | 'json';
  filters?: BuyerLogExportFilters;
}): BuyerExportResult {
  const format = validateFormat(params.format);
  const filters = params.filters ?? {};

  if (
    filters.sourceType &&
    !VALID_CHANNEL_SOURCE_TYPES.has(filters.sourceType)
  ) {
    throw new BuyerExportValidationError('无效的来源类型筛选参数');
  }
  if (
    filters.statusGroup &&
    !VALID_LOG_STATUS_GROUPS.has(filters.statusGroup)
  ) {
    throw new BuyerExportValidationError(
      '无效的状态码分组筛选参数（仅支持 2xx、4xx、429、5xx）',
    );
  }

  const limit = clampExportLimit(filters.limit);
  const credits = params.db.getSystemSettings().credits;
  const queried = queryPersonalUserRequestLogs(params.db, params.userId, {
    ...filters,
    limit,
    offset: 0,
  });

  const items: BuyerExportLogItem[] = queried.items.map((r) => ({
    id: r.id,
    createdAt: r.createdAt,
    createdAtIso: new Date(r.createdAt).toISOString(),
    apiKeyId: r.apiKeyId,
    apiKeyName: r.apiKeyName,
    sourceType: r.sourceType,
    clientProtocol: r.clientProtocol,
    requestModel: r.requestModel,
    stream: r.stream,
    statusCode: r.statusCode,
    outcome: r.outcome,
    attempts: r.attempts,
    stickyHit: r.stickyHit,
    ttftMs: r.ttftMs,
    durationMs: r.durationMs,
    inputTokens: r.inputTokens,
    cacheReadTokens: r.cacheReadTokens,
    cacheWriteTokens: r.cacheWriteTokens,
    outputTokens: r.outputTokens,
    platformInputTokens: r.platformInputTokens,
    platformOutputTokens: r.platformOutputTokens,
    usageAuditStatus: r.usageAuditStatus,
    costCny: r.costCny,
    creditsCost: normalizeZero(roundMicroCny(r.costCny * credits.perCny)),
    isResale: r.isResale,
    errorSummary: r.errorSummary,
    errorGuide: r.errorGuide ?? null,
  }));

  const dateStamp = getBeijingDateKey();
  if (format === 'json') {
    return {
      filename: `flash-studio-my-logs-${dateStamp}.json`,
      contentType: 'application/json; charset=utf-8',
      body: JSON.stringify(
        {
          exportedAt: new Date().toISOString(),
          total: queried.total,
          creditsUnit: credits.unitName,
          items,
        },
        null,
        2,
      ),
    };
  }

  const headers = [
    '时间(北京时间)', '时间(ISO)', '请求ID', '子Key', '算力来源', '协议', '请求模型',
    '流式', '状态码', '结果', '尝试次数', '粘性命中', '首字延迟(ms)', '总耗时(ms)',
    '输入Token', '缓存读Token', '缓存写Token', '输出Token', '核定输入Token', '核定输出Token',
    '审计状态', '实扣金额(CNY)', `实扣积分(${credits.unitName})`, '转售链路', '错误摘要',
  ];

  const rows = items.map((r) => [
    formatBeijingDateTime(r.createdAt), r.createdAtIso, r.id, r.apiKeyName ?? '',
    r.sourceType ?? '', r.clientProtocol, r.requestModel, r.stream ? '是' : '否',
    r.statusCode, r.outcome, r.attempts, r.stickyHit ? '是' : '否', r.ttftMs ?? '',
    r.durationMs, r.inputTokens, r.cacheReadTokens, r.cacheWriteTokens, r.outputTokens,
    r.platformInputTokens, r.platformOutputTokens, r.usageAuditStatus, r.costCny,
    r.creditsCost, r.isResale ? '是' : '否', r.errorSummary,
  ]);

  return {
    filename: `flash-studio-my-logs-${dateStamp}.csv`,
    contentType: 'text/csv; charset=utf-8',
    body: buildBuyerCsvWithBom(headers, rows),
  };
}

export function exportBuyerLedger(params: {
  db: FlashDatabase;
  identity: IdentityRepository;
  userId: string;
  format: 'csv' | 'json';
  filters?: BuyerLedgerExportFilters;
}): BuyerExportResult {
  const format = validateFormat(params.format);
  const filters = params.filters ?? {};
  const rawKind = filters.kind?.trim() || undefined;
  if (rawKind && !VALID_LEDGER_ENTRY_KINDS.has(rawKind as LedgerEntryKind)) {
    throw new BuyerExportValidationError('无效的账本流水类型');
  }

  const limit = clampExportLimit(filters.limit);
  const credits = params.db.getSystemSettings().credits;
  const trimmedUserId = params.userId.trim();
  const freshUser = trimmedUserId
    ? params.identity.getUserById(trimmedUserId)
    : undefined;

  let total = 0;
  let items: BuyerExportLedgerItem[] = [];

  if (freshUser) {
    const walletId = freshUser.walletMemberId ?? null;
    const ownMerchants = params.identity.listMerchantsByOwner(freshUser.id);
    const ownMerchantIds = ownMerchants.map((m) => m.id);

    const scopeOrClauses: string[] = [];
    const sqlParams: Array<string | number> = [];

    if (walletId) {
      const ownMerchantClause =
        ownMerchantIds.length > 0
          ? `(l.kind IN ('merchant_earning', 'pending_settle', 'deposit_lock', 'deposit_unlock', 'deposit_slash', 'complaint_reversal') AND l.merchant_id IN (${ownMerchantIds.map(() => '?').join(', ')}))`
          : '0';
      scopeOrClauses.push(
        `(l.account_type = 'wallet' AND l.account_id = ? AND (
          (l.kind = 'usage_charge' AND l.request_id IS NOT NULL AND EXISTS (
            SELECT 1 FROM request_logs rl
            INNER JOIN api_keys ak ON ak.id = rl.api_key_id
            WHERE rl.id = l.request_id AND ak.owner_user_id = ?
          ))
          OR (l.kind IN ('complaint_refund', 'fraud_compensation') AND l.request_id IS NOT NULL AND (
            EXISTS (
              SELECT 1 FROM request_logs rl
              INNER JOIN api_keys ak ON ak.id = rl.api_key_id
              WHERE rl.id = l.request_id AND ak.owner_user_id = ?
            )
            OR EXISTS (
              SELECT 1 FROM complaints cmp
              WHERE cmp.request_id = l.request_id AND cmp.complainant_user_id = ?
            )
          ))
          OR ${ownMerchantClause}
          OR l.kind IN ('adjust', 'payment_topup', 'payment_bonus', 'payment_refund', 'payment_dispute', 'org_fund')
        ))`,
      );
      sqlParams.push(
        walletId,
        freshUser.id,
        freshUser.id,
        freshUser.id,
        ...ownMerchantIds,
      );
    }

    scopeOrClauses.push(
      `(l.account_type = 'api_key' AND EXISTS (
        SELECT 1 FROM api_keys ak2
        WHERE ak2.id = l.account_id AND ak2.owner_user_id = ? AND ak2.org_id IS NULL
      ))`,
    );
    sqlParams.push(freshUser.id);

    if (ownMerchantIds.length > 0) {
      const placeholders = ownMerchantIds.map(() => '?').join(', ');
      scopeOrClauses.push(
        `(l.account_type IN ('merchant', 'merchant_pending', 'merchant_deposit') AND l.account_id IN (${placeholders}))`,
      );
      sqlParams.push(...ownMerchantIds);
    }

    const whereClauses: string[] = [`(${scopeOrClauses.join(' OR ')})`];
    if (rawKind) {
      whereClauses.push('l.kind = ?');
      sqlParams.push(rawKind);
    }
    if (
      typeof filters.sinceMs === 'number' &&
      Number.isFinite(filters.sinceMs) &&
      filters.sinceMs > 0
    ) {
      whereClauses.push('l.created_at >= ?');
      sqlParams.push(Math.floor(filters.sinceMs));
    }
    if (
      typeof filters.untilMs === 'number' &&
      Number.isFinite(filters.untilMs) &&
      filters.untilMs > 0
    ) {
      whereClauses.push('l.created_at <= ?');
      sqlParams.push(Math.floor(filters.untilMs));
    }

    const whereSql = `WHERE ${whereClauses.join(' AND ')}`;

    const countRow = params.db.raw
      .prepare(`SELECT COUNT(*) AS cnt FROM ledger_entries l ${whereSql}`)
      .get(...sqlParams) as { cnt?: number } | undefined;
    total = Number(countRow?.cnt ?? 0);

    const rows = toPlainArray(
      params.db.raw
        .prepare(
          `SELECT
            l.id,
            l.created_at,
            l.request_id,
            l.account_type,
            l.kind,
            l.amount_cny,
            l.merchant_id,
            l.note,
            rl.request_model,
            m.name AS merchant_name
           FROM ledger_entries l
           LEFT JOIN request_logs rl ON rl.id = l.request_id
           LEFT JOIN merchants m ON m.id = l.merchant_id
           ${whereSql}
           ORDER BY l.created_at DESC, l.rowid DESC
           LIMIT ?`,
        )
        .all(...sqlParams, limit) as Array<Record<string, unknown>>,
    );

    items = rows.map((r) => {
      const kind = String(r.kind) as LedgerEntryKind;
      const isMerchantEarning = kind === 'merchant_earning';
      const isOwnMerchantEntry = Boolean(
        r.merchant_id && ownMerchantIds.includes(String(r.merchant_id)),
      );
      const createdAt = Number(r.created_at);
      const amountCny = normalizeZero(roundMicroCny(Number(r.amount_cny ?? 0)));
      return {
        id: String(r.id),
        createdAt,
        createdAtIso: new Date(createdAt).toISOString(),
        requestId: r.request_id ? String(r.request_id) : null,
        requestModel: r.request_model ? String(r.request_model) : null,
        accountType: String(r.account_type) as LedgerAccountType,
        kind,
        amountCny,
        creditsAmount: normalizeZero(roundMicroCny(amountCny * credits.perCny)),
        merchantId:
          (isMerchantEarning || isOwnMerchantEntry) && r.merchant_id
            ? String(r.merchant_id)
            : null,
        merchantName:
          (isMerchantEarning || isOwnMerchantEntry) && r.merchant_name
            ? String(r.merchant_name)
            : null,
        note: String(r.note ?? ''),
      };
    });
  }

  const dateStamp = getBeijingDateKey();
  if (format === 'json') {
    return {
      filename: `flash-studio-my-ledger-${dateStamp}.json`,
      contentType: 'application/json; charset=utf-8',
      body: JSON.stringify(
        {
          exportedAt: new Date().toISOString(),
          total,
          creditsUnit: credits.unitName,
          items,
        },
        null,
        2,
      ),
    };
  }

  const headers = [
    '流水ID', '时间(北京时间)', '时间(ISO)', '请求ID', '请求模型',
    '账户类型', '流水类型', '变动金额(CNY)', `变动积分(${credits.unitName})`, '商家名称', '备注',
  ];

  const rows = items.map((r) => [
    r.id, formatBeijingDateTime(r.createdAt), r.createdAtIso, r.requestId ?? '',
    r.requestModel ?? '', r.accountType, r.kind, r.amountCny, r.creditsAmount,
    r.merchantName ?? '', r.note,
  ]);

  return {
    filename: `flash-studio-my-ledger-${dateStamp}.csv`,
    contentType: 'text/csv; charset=utf-8',
    body: buildBuyerCsvWithBom(headers, rows),
  };
}

export function parseBuyerLogFilterQuery(
  c: Context,
): QueryUserRequestLogsFilter {
  const rawLimit = c.req.query('limit');
  const parsedLimit = rawLimit !== undefined ? Number(rawLimit) : Number.NaN;
  const rawOffset = c.req.query('offset');
  const parsedOffset = rawOffset !== undefined ? Number(rawOffset) : Number.NaN;

  const rawSource = c.req.query('sourceType')?.trim();
  if (
    rawSource &&
    !VALID_CHANNEL_SOURCE_TYPES.has(rawSource as ChannelSourceType)
  ) {
    throw new BuyerExportValidationError('无效的来源类型筛选参数');
  }

  const rawStatusGroup = c.req.query('statusGroup')?.trim();
  if (
    rawStatusGroup &&
    !VALID_LOG_STATUS_GROUPS.has(rawStatusGroup as LogStatusGroup)
  ) {
    throw new BuyerExportValidationError(
      '无效的状态码分组筛选参数（仅支持 2xx、4xx、429、5xx）',
    );
  }

  const range = c.req.query('range')?.trim() || '';
  const sinceParam = c.req.query('sinceMs')?.trim();
  let sinceMs: number | undefined;
  if (sinceParam && Number.isFinite(Number(sinceParam)) && Number(sinceParam) > 0) {
    sinceMs = Math.floor(Number(sinceParam));
  } else if (range && RANGE_MS[range]) {
    sinceMs = Date.now() - RANGE_MS[range];
  }

  const untilParam = c.req.query('untilMs')?.trim();
  const untilMs =
    untilParam && Number.isFinite(Number(untilParam)) && Number(untilParam) > 0
      ? Math.floor(Number(untilParam))
      : undefined;

  const minDurationParam = c.req.query('minDurationMs')?.trim();
  const minDurationMs =
    minDurationParam &&
    Number.isFinite(Number(minDurationParam)) &&
    Number(minDurationParam) > 0
      ? Math.floor(Number(minDurationParam))
      : undefined;

  return {
    limit: Number.isFinite(parsedLimit) ? parsedLimit : undefined,
    offset: Number.isFinite(parsedOffset) ? parsedOffset : undefined,
    apiKeyId: c.req.query('apiKeyId')?.trim() || undefined,
    outcome: c.req.query('outcome')?.trim() || undefined,
    sourceType: (rawSource as ChannelSourceType | undefined) || undefined,
    model: c.req.query('model')?.trim() || undefined,
    statusGroup: (rawStatusGroup as LogStatusGroup | undefined) || undefined,
    minDurationMs,
    sinceMs,
    untilMs,
    q: c.req.query('q')?.trim() || undefined,
  };
}

function resolveBuyerUser(
  c: Context,
  identity: IdentityRepository,
): AuthenticatedUser | null {
  const existing = c.get('user');
  if (existing) return existing;
  const rawToken = getCookie(c, SESSION_COOKIE_NAME);
  if (!rawToken) return null;
  const session = identity.getSessionByToken(rawToken, Date.now());
  if (!session) return null;
  const user = identity.getUserById(session.userId);
  if (!user || user.status !== 'active') return null;
  return buildAuthenticatedUser(identity, user);
}

function toExportHttpResponse(exported: BuyerExportResult): Response {
  return new Response(exported.body, {
    status: 200,
    headers: {
      'Content-Type': exported.contentType,
      'Content-Disposition': `attachment; filename="${exported.filename}"`,
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    },
  });
}

function parsePositiveIntParam(raw: string | undefined): number | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) return undefined;
  const n = Number(trimmed);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : undefined;
}

export function registerBuyerExportRoutes(
  router: Hono,
  deps: { db: FlashDatabase; repo: FlashRepository; identity: IdentityRepository },
): Hono {
  router.get('/logs/export', (c) => {
    const user = resolveBuyerUser(c, deps.identity);
    if (!user) return c.json({ error: 'unauthorized', message: '请先登录' }, 401);
    const rawFormat = (c.req.query('format') || 'csv').trim().toLowerCase();
    try {
      const format = validateFormat(rawFormat);
      const filters = parseBuyerLogFilterQuery(c);
      return toExportHttpResponse(
        exportBuyerLogs({ repo: deps.repo, db: deps.db, userId: user.id, format, filters }),
      );
    } catch (err) {
      if (err instanceof BuyerExportValidationError) {
        return c.json({ error: err.code, message: err.message }, 400);
      }
      throw err;
    }
  });

  router.get('/ledger/export', (c) => {
    const user = resolveBuyerUser(c, deps.identity);
    if (!user) return c.json({ error: 'unauthorized', message: '请先登录' }, 401);
    const rawFormat = (c.req.query('format') || 'csv').trim().toLowerCase();
    const limitParam = c.req.query('limit')?.trim();
    const limit = limitParam && Number.isFinite(Number(limitParam)) ? Number(limitParam) : undefined;
    try {
      const format = validateFormat(rawFormat);
      return toExportHttpResponse(
        exportBuyerLedger({
          db: deps.db,
          identity: deps.identity,
          userId: user.id,
          format,
          filters: {
            kind: c.req.query('kind')?.trim() || undefined,
            sinceMs: parsePositiveIntParam(c.req.query('sinceMs')),
            untilMs: parsePositiveIntParam(c.req.query('untilMs')),
            limit,
          },
        }),
      );
    } catch (err) {
      if (err instanceof BuyerExportValidationError) {
        return c.json({ error: err.code, message: err.message }, 400);
      }
      throw err;
    }
  });

  return router;
}
