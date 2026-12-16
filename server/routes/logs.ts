import { Hono } from 'hono';
import { computeSampleCost, roundCny } from '../core/pricing.js';
import { formatBeijingDateTime, getBeijingDateKey } from '../core/time.js';
import {
  VALID_LOG_STATUS_GROUPS,
  type FlashRepository,
  type LogStatusGroup,
  type QueryRequestLogsForExportFilter,
} from '../db/repositories.js';
import type { FlashDatabase } from '../db/sqlite.js';

export interface LogsRouteDeps {
  db: FlashDatabase;
  repo: FlashRepository;
}

const RANGE_MS: Record<string, number> = {
  '1h': 60 * 60 * 1000,
  '24h': 24 * 60 * 60 * 1000,
  '7d': 7 * 24 * 60 * 60 * 1000,
  '30d': 30 * 24 * 60 * 60 * 1000,
};

function escapeCsvCell(value: string | number | boolean | null | undefined): string {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return String(value);
  }
  const raw = value === null || value === undefined ? '' : String(value);
  // Neutralize spreadsheet formula injection (=, +, -, @, tab, CR), including after leading whitespace
  const neutralized =
    /^[=+\-@\t\r]/.test(raw) || /^[=+\-@\t\r]/.test(raw.trimStart())
      ? `'${raw}`
      : raw;
  if (/[",\r\n]/.test(neutralized)) {
    return `"${neutralized.replace(/"/g, '""')}"`;
  }
  return neutralized;
}

function parseLogFilter(
  query: (key: string) => string | undefined,
):
  | { ok: true; filter: QueryRequestLogsForExportFilter }
  | { ok: false; message: string } {
  const channelId = query('channelId') || undefined;
  const apiKeyId = query('apiKeyId') || undefined;
  const outcome = query('outcome') || undefined;
  const protocol = query('protocol') || undefined;
  const model = query('model')?.trim() || undefined;
  const q = query('q')?.trim() || undefined;
  const range = query('range')?.trim() || '';
  const sinceParam = query('sinceMs')?.trim();
  const untilParam = query('untilMs')?.trim();
  const minDurationParam = query('minDurationMs')?.trim();
  const rawStatusGroup = query('statusGroup')?.trim();

  let statusGroup: LogStatusGroup | undefined;
  if (rawStatusGroup) {
    if (!VALID_LOG_STATUS_GROUPS.has(rawStatusGroup as LogStatusGroup)) {
      return {
        ok: false,
        message: '无效的状态码分组筛选参数（仅支持 2xx、4xx、429、5xx）',
      };
    }
    statusGroup = rawStatusGroup as LogStatusGroup;
  }

  let sinceMs: number | undefined;
  if (sinceParam && Number.isFinite(Number(sinceParam)) && Number(sinceParam) > 0) {
    sinceMs = Math.floor(Number(sinceParam));
  } else if (range && RANGE_MS[range]) {
    sinceMs = Date.now() - RANGE_MS[range];
  }

  let untilMs: number | undefined;
  if (untilParam && Number.isFinite(Number(untilParam)) && Number(untilParam) > 0) {
    untilMs = Math.floor(Number(untilParam));
  }

  let minDurationMs: number | undefined;
  if (
    minDurationParam &&
    Number.isFinite(Number(minDurationParam)) &&
    Number(minDurationParam) > 0
  ) {
    minDurationMs = Math.floor(Number(minDurationParam));
  }

  return {
    ok: true,
    filter: {
      channelId,
      apiKeyId,
      outcome,
      protocol,
      model,
      statusGroup,
      minDurationMs,
      q,
      sinceMs,
      untilMs,
    },
  };
}

export function createLogsRoutes(deps: LogsRouteDeps): Hono {
  const router = new Hono();

  router.get('/', (c) => {
    const limit = Number(c.req.query('limit')) || 50;
    const offset = Number(c.req.query('offset')) || 0;
    const parsed = parseLogFilter((k) => c.req.query(k));
    if (!parsed.ok) {
      return c.json({ error: 'invalid_request', message: parsed.message }, 400);
    }

    const result = deps.repo.queryRequestLogs({
      limit,
      offset,
      ...parsed.filter,
    });

    return c.json(result);
  });

  router.get('/export.csv', (c) => {
    const limit = Number(c.req.query('limit')) || 5000;
    const parsed = parseLogFilter((k) => c.req.query(k));
    if (!parsed.ok) {
      return c.json({ error: 'invalid_request', message: parsed.message }, 400);
    }
    const settings = deps.db.getSystemSettings();
    const rows = deps.repo.queryRequestLogsForExport({
      limit,
      ...parsed.filter,
    });

    const header = [
      '时间(北京时间)',
      '请求ID',
      '子Key',
      '渠道',
      'Tier',
      '客户端协议',
      '上游协议',
      '请求模型',
      '上游模型',
      '状态码',
      '结果',
      '流式',
      '粘性命中',
      '尝试次数',
      '首字延迟(ms)',
      '总耗时(ms)',
      '输入Token',
      '缓存读Token',
      '缓存写Token',
      '输出Token',
      '估算原价(CNY)',
      '估算实付(CNY)',
      '估算节省(CNY)',
      '商家ID',
      '商家收益(CNY)',
      '平台抽成(CNY)',
      '错误摘要',
    ];

    const lines = [header.map(escapeCsvCell).join(',')];

    for (const r of rows) {
      const isBillable =
        r.outcome === 'success' ||
        r.outcome === 'failover_success' ||
        ((r.outcome === 'client_aborted' ||
          r.outcome === 'stream_interrupted') &&
          (r.costCny > 0 || r.inputTokens > 0 || r.outputTokens > 0));
      const cost = isBillable
        ? computeSampleCost(
            {
              createdAt: r.createdAt,
              inputTokens: r.inputTokens,
              cacheReadTokens: r.cacheReadTokens,
              cacheWriteTokens: r.cacheWriteTokens,
              outputTokens: r.outputTokens,
              requestUnits: r.requestUnits,
              tier: r.channelTier,
              sourceType: r.channelSourceType,
              requestModel: r.requestModel,
              upstreamModel: r.upstreamModel,
            },
            settings.modelPricing,
          )
        : null;

      lines.push(
        [
          formatBeijingDateTime(r.createdAt),
          r.id,
          r.apiKeyName || '',
          r.channelName || '',
          r.channelTier ?? '',
          r.clientProtocol,
          r.upstreamProtocol,
          r.requestModel,
          r.upstreamModel,
          r.statusCode,
          r.outcome,
          r.stream ? '是' : '否',
          r.stickyHit ? '是' : '否',
          r.attempts,
          r.ttftMs ?? '',
          r.durationMs,
          r.inputTokens,
          r.cacheReadTokens,
          r.cacheWriteTokens,
          r.outputTokens,
          cost ? roundCny(cost.baselineCostCny) : 0,
          cost ? roundCny(cost.estimatedPaygCostCny) : 0,
          cost ? roundCny(cost.totalSavedCny) : 0,
          r.merchantId ?? '',
          r.merchantEarningCny,
          r.platformCommissionCny,
          r.errorSummary,
        ]
          .map(escapeCsvCell)
          .join(','),
      );
    }

    // UTF-8 BOM ensures Excel opens Chinese characters cleanly without mojibake
    const csvBody = `\uFEFF${lines.join('\r\n')}\r\n`;
    const dateStamp = getBeijingDateKey();
    return new Response(csvBody, {
      status: 200,
      headers: {
        'content-type': 'text/csv; charset=utf-8',
        'content-disposition': `attachment; filename="flash-studio-logs-${dateStamp}.csv"`,
        'cache-control': 'no-store',
      },
    });
  });

  router.delete('/prune', async (c) => {
    const daysParam = c.req.query('days');
    const settings = deps.db.getSystemSettings();
    const days =
      daysParam !== undefined ? Number(daysParam) : settings.logRetentionDays;
    if (!Number.isFinite(days) || days < 0) {
      return c.json({ error: 'invalid_request', message: '无效天数' }, 400);
    }

    const deleted = await deps.repo.pruneLogsOlderThanBatched(days);
    return c.json({ ok: true, deleted });
  });

  return router;
}
