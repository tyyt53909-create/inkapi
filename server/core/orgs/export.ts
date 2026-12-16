import { roundMicroCny } from '../billing-chain.js';
import { computeSampleCost } from '../pricing.js';
import { formatBeijingDateTime } from '../time.js';
import { getOrgBillingRepository } from '../../db/org-billing-repo.js';
import { toMicroCnyInt } from '../../db/repositories/helpers.js';
import { toPlainArray, type FlashDatabase } from '../../db/sqlite.js';
import {
  OrgValidationError,
  getBeijingMonthKey,
  getBeijingMonthRangeMs,
  type OrgRole,
} from './types.js';

/**
 * Neutralizes spreadsheet formula injection (CSV Injection / DDE):
 * prefixes cells whose raw OR leading-whitespace-trimmed value starts with
 * `=`, `+`, `-`, `@`, `\t`, or `\r` with a single quote `'`.
 */
const FORMULA_INJECTION_START_RE = /^[=+\-@\t\r]/;

export function sanitizeOrgCsvCell(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return '';
    return String(Object.is(value, -0) ? 0 : value);
  }
  if (typeof value === 'boolean') return value ? 'true' : 'false';

  let s = String(value);
  if (
    FORMULA_INJECTION_START_RE.test(s) ||
    FORMULA_INJECTION_START_RE.test(s.trimStart())
  ) {
    s = `'${s}`;
  }
  if (/[",\r\n]/.test(s)) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

export function buildOrgCsvWithBom(
  headers: readonly string[],
  rows: ReadonlyArray<ReadonlyArray<unknown>>,
): string {
  const lines = [headers.map((h) => sanitizeOrgCsvCell(h)).join(',')];
  for (const row of rows) {
    lines.push(row.map((cell) => sanitizeOrgCsvCell(cell)).join(','));
  }
  return `\uFEFF${lines.join('\r\n')}\r\n`;
}

export interface OrgBillingExportResult {
  filename: string;
  contentType: string;
  body: string;
}

interface OrgExportLogRow extends Record<string, unknown> {
  id: string;
  created_at: number;
  api_key_id: string | null;
  api_key_name: string | null;
  owner_user_id: string | null;
  username: string | null;
  display_name: string | null;
  org_project_id: string | null;
  project_name: string | null;
  byok_channel_id: string | null;
  byok_channel_name: string | null;
  request_model: string;
  upstream_model: string | null;
  status_code: number;
  outcome: string;
  input_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  output_tokens: number;
  request_units: number | null;
  cost_cny: number;
}

export function exportOrgMonthlyBilling(params: {
  db: FlashDatabase;
  orgId: string;
  monthKey?: string;
  format: 'csv' | 'json';
  viewerRole: OrgRole;
  viewerUserId: string;
  canViewAllBilling?: boolean;
  now?: number;
}): OrgBillingExportResult {
  if (params.format !== 'csv' && params.format !== 'json') {
    throw new OrgValidationError('导出格式仅支持 csv 或 json');
  }

  const now = params.now ?? Date.now();
  const monthKey = params.monthKey?.trim() || getBeijingMonthKey(now);
  const { startMs, endMs } = getBeijingMonthRangeMs(monthKey);
  const billingRepo = getOrgBillingRepository(params.db);
  const canViewAll =
    params.canViewAllBilling !== undefined
      ? params.canViewAllBilling
      : params.viewerRole !== 'member';
  const overview = billingRepo.getOrgBillingOverview({
    orgId: params.orgId,
    monthKey,
    viewerRole: params.viewerRole,
    viewerUserId: params.viewerUserId,
    canViewAllBilling: canViewAll,
    now,
  });
  const settings = params.db.getSystemSettingsReadonly();
  const credits = settings.credits;
  const modelPricing = settings.modelPricing;
  const restrictUserId = canViewAll ? null : params.viewerUserId;

  const logRows = toPlainArray(
    (restrictUserId
      ? params.db.raw
          .prepare(
            `SELECT
               l.id,
               l.created_at,
               l.api_key_id,
               k.name AS api_key_name,
               k.owner_user_id,
               u.username,
               u.display_name,
               l.org_project_id,
               p.name AS project_name,
               l.byok_channel_id,
               bc.name AS byok_channel_name,
               l.request_model,
               l.upstream_model,
               l.status_code,
               l.outcome,
               l.input_tokens,
               l.cache_read_tokens,
               l.cache_write_tokens,
               l.output_tokens,
               l.request_units,
               l.cost_cny
             FROM request_logs l
             LEFT JOIN api_keys k ON k.id = l.api_key_id
             LEFT JOIN users u ON u.id = k.owner_user_id
             LEFT JOIN org_projects p ON p.id = l.org_project_id AND p.org_id = l.org_id
             LEFT JOIN org_byok_channels bc ON bc.id = l.byok_channel_id AND bc.org_id = l.org_id
             WHERE l.org_id = ?
               AND l.created_at >= ? AND l.created_at < ?
               AND k.owner_user_id = ?
             ORDER BY l.created_at DESC
             LIMIT 5000`,
          )
          .all(params.orgId, startMs, endMs, restrictUserId)
      : params.db.raw
          .prepare(
            `SELECT
               l.id,
               l.created_at,
               l.api_key_id,
               k.name AS api_key_name,
               k.owner_user_id,
               u.username,
               u.display_name,
               l.org_project_id,
               p.name AS project_name,
               l.byok_channel_id,
               bc.name AS byok_channel_name,
               l.request_model,
               l.upstream_model,
               l.status_code,
               l.outcome,
               l.input_tokens,
               l.cache_read_tokens,
               l.cache_write_tokens,
               l.output_tokens,
               l.request_units,
               l.cost_cny
             FROM request_logs l
             LEFT JOIN api_keys k ON k.id = l.api_key_id
             LEFT JOIN users u ON u.id = k.owner_user_id
             LEFT JOIN org_projects p ON p.id = l.org_project_id AND p.org_id = l.org_id
             LEFT JOIN org_byok_channels bc ON bc.id = l.byok_channel_id AND bc.org_id = l.org_id
             WHERE l.org_id = ?
               AND l.created_at >= ? AND l.created_at < ?
             ORDER BY l.created_at DESC
             LIMIT 5000`,
          )
          .all(params.orgId, startMs, endMs)) as OrgExportLogRow[],
  );

  const computeRowByokRefCny = (r: OrgExportLogRow): number => {
    if (!r.byok_channel_id) return 0;
    if (
      r.outcome !== 'success' &&
      r.outcome !== 'failover_success' &&
      r.outcome !== 'client_aborted' &&
      r.outcome !== 'stream_interrupted'
    ) {
      return 0;
    }
    const sample = computeSampleCost(
      {
        createdAt: Number(r.created_at),
        inputTokens: Math.max(0, Number(r.input_tokens ?? 0)),
        cacheReadTokens: Math.max(0, Number(r.cache_read_tokens ?? 0)),
        cacheWriteTokens: Math.max(0, Number(r.cache_write_tokens ?? 0)),
        outputTokens: Math.max(0, Number(r.output_tokens ?? 0)),
        requestUnits: Math.max(1, Number(r.request_units ?? 1)),
        tier: 2,
        sourceType: 'official_payg',
        requestModel: String(r.request_model ?? ''),
        upstreamModel: String(r.upstream_model || r.request_model || ''),
      },
      modelPricing,
    );
    const refMicro = Math.max(
      0,
      toMicroCnyInt(sample.estimatedPaygCostCny + sample.monthlySavedCny),
    );
    return roundMicroCny(refMicro / 1_000_000);
  };

  const safeSlug = overview.orgSlug.replace(/[^a-z0-9_-]/gi, '-') || overview.orgId;

  if (params.format === 'json') {
    return {
      filename: `flash-studio-org-${safeSlug}-${monthKey}.json`,
      contentType: 'application/json; charset=utf-8',
      body: JSON.stringify(
        {
          exportedAt: new Date(now).toISOString(),
          monthKey,
          creditsUnit: credits.unitName,
          creditsPerCny: credits.perCny,
          overview,
          records: logRows.map((r) => ({
            id: r.id,
            createdAt: r.created_at,
            createdAtBeijing: formatBeijingDateTime(r.created_at),
            memberUserId: r.owner_user_id,
            memberUsername: r.username ?? '',
            memberDisplayName: r.display_name ?? r.username ?? '',
            projectId: r.org_project_id,
            projectName: r.project_name ?? '',
            apiKeyId: r.api_key_id,
            apiKeyName: r.api_key_name ?? '',
            channelMode: r.byok_channel_id ? 'byok' : 'platform',
            byokChannelId: r.byok_channel_id,
            byokChannelName: r.byok_channel_name ?? '',
            requestModel: r.request_model,
            statusCode: r.status_code,
            outcome: r.outcome,
            inputTokens: r.input_tokens,
            cacheReadTokens: r.cache_read_tokens,
            outputTokens: r.output_tokens,
            costCny: roundMicroCny(Number(r.cost_cny ?? 0)),
            creditsCost: roundMicroCny(Number(r.cost_cny ?? 0) * credits.perCny),
            byokRefCostCny: computeRowByokRefCny(r),
          })),
        },
        null,
        2,
      ),
    };
  }

  const headers = [
    '记录类型',
    '时间(北京时间)',
    '请求ID',
    '成员用户名',
    '成员显示名',
    '成员角色',
    '项目名称',
    '子Key名称',
    '通道模式',
    'BYOK渠道',
    '请求模型',
    '请求次数',
    '输入Token',
    '缓存读Token',
    '输出Token',
    '平台实扣(CNY)',
    `平台实扣(${credits.unitName})`,
    'BYOK参考消耗(CNY)',
    '月度预算(CNY)',
  ];

  const rows: Array<Array<unknown>> = [];

  // Member monthly summaries
  for (const m of overview.byMember) {
    const spentCny = roundMicroCny(m.spentMicroCny / 1_000_000);
    const byokCny = roundMicroCny(m.byokSpentMicroCny / 1_000_000);
    const budgetCny =
      m.monthlyBudgetMicroCny !== null
        ? roundMicroCny(m.monthlyBudgetMicroCny / 1_000_000)
        : '';
    rows.push([
      'member_summary',
      monthKey,
      '',
      m.username,
      m.displayName,
      m.role,
      '',
      '',
      'mixed',
      '',
      '',
      m.requestCount,
      '',
      '',
      '',
      spentCny,
      roundMicroCny(spentCny * credits.perCny),
      byokCny,
      budgetCny,
    ]);
  }

  // Project monthly summaries
  for (const p of overview.byProject) {
    const spentCny = roundMicroCny(p.spentMicroCny / 1_000_000);
    const byokCny = roundMicroCny(p.byokSpentMicroCny / 1_000_000);
    const budgetCny =
      p.monthlyBudgetMicroCny !== null
        ? roundMicroCny(p.monthlyBudgetMicroCny / 1_000_000)
        : '';
    rows.push([
      'project_summary',
      monthKey,
      '',
      '',
      '',
      '',
      p.projectName,
      '',
      'mixed',
      '',
      '',
      p.requestCount,
      '',
      '',
      '',
      spentCny,
      roundMicroCny(spentCny * credits.perCny),
      byokCny,
      budgetCny,
    ]);
  }

  // Request detail rows
  for (const r of logRows) {
    const costCny = roundMicroCny(Number(r.cost_cny ?? 0));
    const byokRefCostCny = computeRowByokRefCny(r);
    rows.push([
      'request_detail',
      formatBeijingDateTime(r.created_at),
      r.id,
      r.username ?? '',
      r.display_name ?? r.username ?? '',
      '',
      r.project_name ?? '',
      r.api_key_name ?? '',
      r.byok_channel_id ? 'byok' : 'platform',
      r.byok_channel_name ?? '',
      r.request_model,
      1,
      r.input_tokens,
      r.cache_read_tokens,
      r.output_tokens,
      costCny,
      roundMicroCny(costCny * credits.perCny),
      byokRefCostCny,
      '',
    ]);
  }

  return {
    filename: `flash-studio-org-${safeSlug}-${monthKey}.csv`,
    contentType: 'text/csv; charset=utf-8',
    body: buildOrgCsvWithBom(headers, rows),
  };
}
