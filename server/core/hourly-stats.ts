import type { DatabaseSync } from 'node:sqlite';
import {
  computeSampleCost,
  roundCny,
  type ModelPricingRule,
} from './pricing.js';
import {
  DAY_MS,
  formatBeijingDateTime,
  getBeijingDateKey,
  getBeijingDayStartMs,
  isBeijingOffPeak,
} from './time.js';
import { toPlainArray, type FlashDatabase } from '../db/sqlite.js';

export const HOUR_MS = 60 * 60 * 1000;
const HALF_HOUR_MS = 30 * 60 * 1000;

export const HOURLY_STATS_TABLE_SQL = `
CREATE TABLE IF NOT EXISTS hourly_stats (
  hour_start_ms INTEGER NOT NULL,
  is_off_peak INTEGER NOT NULL DEFAULT 0,
  date_key TEXT NOT NULL,
  channel_id TEXT NOT NULL DEFAULT '',
  api_key_id TEXT NOT NULL DEFAULT '',
  request_model TEXT NOT NULL DEFAULT '',
  upstream_model TEXT NOT NULL DEFAULT '',
  channel_source_type TEXT NOT NULL DEFAULT '',
  channel_tier INTEGER NOT NULL DEFAULT -1,
  requests INTEGER NOT NULL DEFAULT 0,
  success_requests INTEGER NOT NULL DEFAULT 0,
  error_requests INTEGER NOT NULL DEFAULT 0,
  failover_requests INTEGER NOT NULL DEFAULT 0,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  cache_read_tokens INTEGER NOT NULL DEFAULT 0,
  cache_write_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  billable_requests INTEGER NOT NULL DEFAULT 0,
  billable_input_tokens INTEGER NOT NULL DEFAULT 0,
  billable_cache_read_tokens INTEGER NOT NULL DEFAULT 0,
  billable_cache_write_tokens INTEGER NOT NULL DEFAULT 0,
  billable_output_tokens INTEGER NOT NULL DEFAULT 0,
  billable_request_units INTEGER NOT NULL DEFAULT 0,
  cost_cny REAL NOT NULL DEFAULT 0,
  ttft_sum_ms INTEGER NOT NULL DEFAULT 0,
  ttft_count INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (
    hour_start_ms,
    is_off_peak,
    channel_id,
    api_key_id,
    request_model,
    upstream_model
  )
);

CREATE INDEX IF NOT EXISTS idx_hourly_stats_hour
  ON hourly_stats(hour_start_ms);

CREATE INDEX IF NOT EXISTS idx_hourly_stats_date
  ON hourly_stats(date_key, hour_start_ms);

CREATE INDEX IF NOT EXISTS idx_hourly_stats_api_key_date
  ON hourly_stats(api_key_id, date_key, hour_start_ms);
`;

function buildHourlyStatsTriggerSql(includeByokColumn: boolean): string {
  const channelIdExpr = includeByokColumn
    ? "COALESCE(NEW.channel_id, NEW.byok_channel_id, '')"
    : "COALESCE(NEW.channel_id, '')";
  return `
DROP TRIGGER IF EXISTS trg_request_logs_hourly_stats;
CREATE TRIGGER trg_request_logs_hourly_stats
AFTER INSERT ON request_logs
BEGIN
  INSERT INTO hourly_stats (
    hour_start_ms,
    is_off_peak,
    date_key,
    channel_id,
    api_key_id,
    request_model,
    upstream_model,
    channel_source_type,
    channel_tier,
    requests,
    success_requests,
    error_requests,
    failover_requests,
    input_tokens,
    cache_read_tokens,
    cache_write_tokens,
    output_tokens,
    billable_requests,
    billable_input_tokens,
    billable_cache_read_tokens,
    billable_cache_write_tokens,
    billable_output_tokens,
    billable_request_units,
    cost_cny,
    ttft_sum_ms,
    ttft_count
  ) VALUES (
    (NEW.created_at / 3600000) * 3600000,
    CASE
      WHEN ((((NEW.created_at + 28800000) / 60000) % 1440 + 1440) % 1440) >= 30
       AND ((((NEW.created_at + 28800000) / 60000) % 1440 + 1440) % 1440) < 510
      THEN 1
      ELSE 0
    END,
    strftime('%Y-%m-%d', (NEW.created_at + 28800000) / 1000, 'unixepoch'),
    ${channelIdExpr},
    COALESCE(NEW.api_key_id, ''),
    COALESCE(NEW.request_model, ''),
    COALESCE(NEW.upstream_model, ''),
    COALESCE((SELECT source_type FROM channels WHERE id = NEW.channel_id), ''),
    COALESCE((SELECT tier FROM channels WHERE id = NEW.channel_id), -1),
    1,
    CASE WHEN NEW.outcome IN ('success', 'failover_success') THEN 1 ELSE 0 END,
    CASE WHEN NEW.outcome IN ('error', 'stream_interrupted') THEN 1 ELSE 0 END,
    CASE WHEN NEW.outcome = 'failover_success' THEN 1 ELSE 0 END,
    MAX(0, COALESCE(NEW.input_tokens, 0)),
    MIN(MAX(0, COALESCE(NEW.input_tokens, 0)), MAX(0, COALESCE(NEW.cache_read_tokens, 0))),
    MIN(
      MAX(0, MAX(0, COALESCE(NEW.input_tokens, 0)) - MIN(MAX(0, COALESCE(NEW.input_tokens, 0)), MAX(0, COALESCE(NEW.cache_read_tokens, 0)))),
      MAX(0, COALESCE(NEW.cache_write_tokens, 0))
    ),
    MAX(0, COALESCE(NEW.output_tokens, 0)),
    CASE
      WHEN NEW.outcome IN ('success', 'failover_success')
        OR (NEW.outcome IN ('client_aborted', 'stream_interrupted') AND COALESCE(NEW.cost_cny, 0) > 0)
      THEN 1
      ELSE 0
    END,
    CASE
      WHEN NEW.outcome IN ('success', 'failover_success')
        OR (NEW.outcome IN ('client_aborted', 'stream_interrupted') AND COALESCE(NEW.cost_cny, 0) > 0)
      THEN MAX(0, COALESCE(NEW.input_tokens, 0))
      ELSE 0
    END,
    CASE
      WHEN NEW.outcome IN ('success', 'failover_success')
        OR (NEW.outcome IN ('client_aborted', 'stream_interrupted') AND COALESCE(NEW.cost_cny, 0) > 0)
      THEN MIN(MAX(0, COALESCE(NEW.input_tokens, 0)), MAX(0, COALESCE(NEW.cache_read_tokens, 0)))
      ELSE 0
    END,
    CASE
      WHEN NEW.outcome IN ('success', 'failover_success')
        OR (NEW.outcome IN ('client_aborted', 'stream_interrupted') AND COALESCE(NEW.cost_cny, 0) > 0)
      THEN MIN(
        MAX(0, MAX(0, COALESCE(NEW.input_tokens, 0)) - MIN(MAX(0, COALESCE(NEW.input_tokens, 0)), MAX(0, COALESCE(NEW.cache_read_tokens, 0)))),
        MAX(0, COALESCE(NEW.cache_write_tokens, 0))
      )
      ELSE 0
    END,
    CASE
      WHEN NEW.outcome IN ('success', 'failover_success')
        OR (NEW.outcome IN ('client_aborted', 'stream_interrupted') AND COALESCE(NEW.cost_cny, 0) > 0)
      THEN MAX(0, COALESCE(NEW.output_tokens, 0))
      ELSE 0
    END,
    CASE
      WHEN NEW.outcome IN ('success', 'failover_success')
      THEN MAX(0, COALESCE(NEW.request_units, 1))
      ELSE 0
    END,
    ROUND(MAX(0, COALESCE(NEW.cost_cny, 0)), 6),
    CASE
      WHEN NEW.ttft_ms IS NOT NULL AND NEW.outcome IN ('success', 'failover_success')
      THEN MAX(0, NEW.ttft_ms)
      ELSE 0
    END,
    CASE
      WHEN NEW.ttft_ms IS NOT NULL AND NEW.outcome IN ('success', 'failover_success')
      THEN 1
      ELSE 0
    END
  )
  ON CONFLICT(
    hour_start_ms,
    is_off_peak,
    channel_id,
    api_key_id,
    request_model,
    upstream_model
  )
  DO UPDATE SET
    channel_source_type = CASE
      WHEN excluded.channel_source_type != '' THEN excluded.channel_source_type
      ELSE hourly_stats.channel_source_type
    END,
    channel_tier = CASE
      WHEN excluded.channel_tier >= 0 THEN excluded.channel_tier
      ELSE hourly_stats.channel_tier
    END,
    requests = hourly_stats.requests + 1,
    success_requests = hourly_stats.success_requests + excluded.success_requests,
    error_requests = hourly_stats.error_requests + excluded.error_requests,
    failover_requests = hourly_stats.failover_requests + excluded.failover_requests,
    input_tokens = hourly_stats.input_tokens + excluded.input_tokens,
    cache_read_tokens = hourly_stats.cache_read_tokens + excluded.cache_read_tokens,
    cache_write_tokens = hourly_stats.cache_write_tokens + excluded.cache_write_tokens,
    output_tokens = hourly_stats.output_tokens + excluded.output_tokens,
    billable_requests = hourly_stats.billable_requests + excluded.billable_requests,
    billable_input_tokens = hourly_stats.billable_input_tokens + excluded.billable_input_tokens,
    billable_cache_read_tokens = hourly_stats.billable_cache_read_tokens + excluded.billable_cache_read_tokens,
    billable_cache_write_tokens = hourly_stats.billable_cache_write_tokens + excluded.billable_cache_write_tokens,
    billable_output_tokens = hourly_stats.billable_output_tokens + excluded.billable_output_tokens,
    billable_request_units = hourly_stats.billable_request_units + excluded.billable_request_units,
    cost_cny = ROUND(hourly_stats.cost_cny + excluded.cost_cny, 6),
    ttft_sum_ms = hourly_stats.ttft_sum_ms + excluded.ttft_sum_ms,
    ttft_count = hourly_stats.ttft_count + excluded.ttft_count;
END;
`;
}

export const HOURLY_STATS_TRIGGER_SQL = buildHourlyStatsTriggerSql(true);
const LEGACY_HOURLY_STATS_TRIGGER_SQL = buildHourlyStatsTriggerSql(false);

function requestLogsHasByokColumn(raw: DatabaseSync): boolean {
  const cols = raw.prepare('PRAGMA table_info(request_logs)').all() as Array<{
    name?: string;
  }>;
  return cols.some((c) => c.name === 'byok_channel_id');
}

export function installHourlyStatsTrigger(raw: DatabaseSync): void {
  raw.exec(
    requestLogsHasByokColumn(raw)
      ? HOURLY_STATS_TRIGGER_SQL
      : LEGACY_HOURLY_STATS_TRIGGER_SQL,
  );
}

export function backfillHourlyStatsFromRequestLogs(raw: DatabaseSync): void {
  const channelIdExpr = requestLogsHasByokColumn(raw)
    ? "COALESCE(l.channel_id, l.byok_channel_id, '')"
    : "COALESCE(l.channel_id, '')";
  raw.exec(`
    DELETE FROM hourly_stats;
    INSERT INTO hourly_stats (
      hour_start_ms,
      is_off_peak,
      date_key,
      channel_id,
      api_key_id,
      request_model,
      upstream_model,
      channel_source_type,
      channel_tier,
      requests,
      success_requests,
      error_requests,
      failover_requests,
      input_tokens,
      cache_read_tokens,
      cache_write_tokens,
      output_tokens,
      billable_requests,
      billable_input_tokens,
      billable_cache_read_tokens,
      billable_cache_write_tokens,
      billable_output_tokens,
      billable_request_units,
      cost_cny,
      ttft_sum_ms,
      ttft_count
    )
    SELECT
      (l.created_at / 3600000) * 3600000 AS hour_start_ms,
      CASE
        WHEN ((((l.created_at + 28800000) / 60000) % 1440 + 1440) % 1440) >= 30
         AND ((((l.created_at + 28800000) / 60000) % 1440 + 1440) % 1440) < 510
        THEN 1
        ELSE 0
      END AS is_off_peak,
      strftime('%Y-%m-%d', (l.created_at + 28800000) / 1000, 'unixepoch') AS date_key,
      ${channelIdExpr} AS channel_id,
      COALESCE(l.api_key_id, '') AS api_key_id,
      COALESCE(l.request_model, '') AS request_model,
      COALESCE(l.upstream_model, '') AS upstream_model,
      MAX(COALESCE(c.source_type, '')) AS channel_source_type,
      MAX(COALESCE(c.tier, -1)) AS channel_tier,
      COUNT(*) AS requests,
      SUM(CASE WHEN l.outcome IN ('success', 'failover_success') THEN 1 ELSE 0 END) AS success_requests,
      SUM(CASE WHEN l.outcome IN ('error', 'stream_interrupted') THEN 1 ELSE 0 END) AS error_requests,
      SUM(CASE WHEN l.outcome = 'failover_success' THEN 1 ELSE 0 END) AS failover_requests,
      SUM(MAX(0, COALESCE(l.input_tokens, 0))) AS input_tokens,
      SUM(MIN(MAX(0, COALESCE(l.input_tokens, 0)), MAX(0, COALESCE(l.cache_read_tokens, 0)))) AS cache_read_tokens,
      SUM(MIN(
        MAX(0, MAX(0, COALESCE(l.input_tokens, 0)) - MIN(MAX(0, COALESCE(l.input_tokens, 0)), MAX(0, COALESCE(l.cache_read_tokens, 0)))),
        MAX(0, COALESCE(l.cache_write_tokens, 0))
      )) AS cache_write_tokens,
      SUM(MAX(0, COALESCE(l.output_tokens, 0))) AS output_tokens,
      SUM(CASE
        WHEN l.outcome IN ('success', 'failover_success')
          OR (l.outcome IN ('client_aborted', 'stream_interrupted') AND COALESCE(l.cost_cny, 0) > 0)
        THEN 1 ELSE 0
      END) AS billable_requests,
      SUM(CASE
        WHEN l.outcome IN ('success', 'failover_success')
          OR (l.outcome IN ('client_aborted', 'stream_interrupted') AND COALESCE(l.cost_cny, 0) > 0)
        THEN MAX(0, COALESCE(l.input_tokens, 0)) ELSE 0
      END) AS billable_input_tokens,
      SUM(CASE
        WHEN l.outcome IN ('success', 'failover_success')
          OR (l.outcome IN ('client_aborted', 'stream_interrupted') AND COALESCE(l.cost_cny, 0) > 0)
        THEN MIN(MAX(0, COALESCE(l.input_tokens, 0)), MAX(0, COALESCE(l.cache_read_tokens, 0))) ELSE 0
      END) AS billable_cache_read_tokens,
      SUM(CASE
        WHEN l.outcome IN ('success', 'failover_success')
          OR (l.outcome IN ('client_aborted', 'stream_interrupted') AND COALESCE(l.cost_cny, 0) > 0)
        THEN MIN(
          MAX(0, MAX(0, COALESCE(l.input_tokens, 0)) - MIN(MAX(0, COALESCE(l.input_tokens, 0)), MAX(0, COALESCE(l.cache_read_tokens, 0)))),
          MAX(0, COALESCE(l.cache_write_tokens, 0))
        ) ELSE 0
      END) AS billable_cache_write_tokens,
      SUM(CASE
        WHEN l.outcome IN ('success', 'failover_success')
          OR (l.outcome IN ('client_aborted', 'stream_interrupted') AND COALESCE(l.cost_cny, 0) > 0)
        THEN MAX(0, COALESCE(l.output_tokens, 0)) ELSE 0
      END) AS billable_output_tokens,
      SUM(CASE
        WHEN l.outcome IN ('success', 'failover_success')
        THEN MAX(0, COALESCE(l.request_units, 1)) ELSE 0
      END) AS billable_request_units,
      ROUND(SUM(MAX(0, COALESCE(l.cost_cny, 0))), 6) AS cost_cny,
      SUM(CASE
        WHEN l.ttft_ms IS NOT NULL AND l.outcome IN ('success', 'failover_success')
        THEN MAX(0, l.ttft_ms) ELSE 0
      END) AS ttft_sum_ms,
      SUM(CASE
        WHEN l.ttft_ms IS NOT NULL AND l.outcome IN ('success', 'failover_success')
        THEN 1 ELSE 0
      END) AS ttft_count
    FROM request_logs l
    LEFT JOIN channels c ON c.id = l.channel_id
    GROUP BY
      (l.created_at / 3600000) * 3600000,
      CASE
        WHEN ((((l.created_at + 28800000) / 60000) % 1440 + 1440) % 1440) >= 30
         AND ((((l.created_at + 28800000) / 60000) % 1440 + 1440) % 1440) < 510
        THEN 1
        ELSE 0
      END,
      ${channelIdExpr},
      COALESCE(l.api_key_id, ''),
      COALESCE(l.request_model, ''),
      COALESCE(l.upstream_model, '');
  `);
}

export interface HourlyBucketRawRow extends Record<string, unknown> {
  hour_start_ms: number;
  is_off_peak: number;
  date_key: string;
  channel_id: string;
  channel_name: string | null;
  channel_tier: number | null;
  channel_source_type: string | null;
  snap_channel_tier: number;
  snap_channel_source_type: string;
  api_key_id: string;
  api_key_name: string | null;
  request_model: string;
  upstream_model: string;
  requests: number;
  success_requests: number;
  error_requests: number;
  failover_requests: number;
  input_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  output_tokens: number;
  billable_requests: number;
  billable_input_tokens: number;
  billable_cache_read_tokens: number;
  billable_cache_write_tokens: number;
  billable_output_tokens: number;
  billable_request_units: number;
  cost_cny: number;
  ttft_sum_ms: number;
  ttft_count: number;
}

export function resolveRepresentativeTimestamp(
  hourStartMs: number,
  wantOffPeak: boolean,
): number {
  if (isBeijingOffPeak(hourStartMs) === wantOffPeak) {
    return hourStartMs;
  }
  return hourStartMs + HALF_HOUR_MS;
}

export function queryHourlyBucketRowsSince(
  db: FlashDatabase,
  rangeStartMs: number,
): HourlyBucketRawRow[] {
  const minHourMs = Math.floor(rangeStartMs / HOUR_MS) * HOUR_MS;
  const startDateKey = getBeijingDateKey(rangeStartMs);
  return toPlainArray(
    db.raw
      .prepare(
        `SELECT
          h.hour_start_ms,
          h.is_off_peak,
          h.date_key,
          h.channel_id,
          c.name AS channel_name,
          c.tier AS channel_tier,
          c.source_type AS channel_source_type,
          h.channel_tier AS snap_channel_tier,
          h.channel_source_type AS snap_channel_source_type,
          h.api_key_id,
          k.name AS api_key_name,
          h.request_model,
          h.upstream_model,
          h.requests,
          h.success_requests,
          h.error_requests,
          h.failover_requests,
          h.input_tokens,
          h.cache_read_tokens,
          h.cache_write_tokens,
          h.output_tokens,
          h.billable_requests,
          h.billable_input_tokens,
          h.billable_cache_read_tokens,
          h.billable_cache_write_tokens,
          h.billable_output_tokens,
          h.billable_request_units,
          h.cost_cny,
          h.ttft_sum_ms,
          h.ttft_count
         FROM hourly_stats h
         LEFT JOIN channels c ON c.id = NULLIF(h.channel_id, '')
         LEFT JOIN api_keys k ON k.id = NULLIF(h.api_key_id, '')
         WHERE h.hour_start_ms >= ? AND h.date_key >= ?
           AND h.channel_id NOT LIKE 'byok_%'`,
      )
      .all(minHourMs, startDateKey) as unknown as HourlyBucketRawRow[],
  );
}

export interface HourlySeriesPoint {
  hourStartMs: number;
  beijingHourLabel: string;
  requests: number;
  successRequests: number;
  errorRequests: number;
  inputTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  totalTokens: number;
  avgTtftMs: number | null;
  costCny: number;
  baselineCostCny: number;
  estimatedPaygCostCny: number;
  totalSavedCny: number;
}

export interface HourlyStatsPayload {
  hours: number;
  points: HourlySeriesPoint[];
}

export function computeHourlyStatsSeries(
  db: FlashDatabase,
  hoursInput = 24,
  now = Date.now(),
): HourlyStatsPayload {
  const hours = Math.min(720, Math.max(1, Math.round(hoursInput || 24)));
  const currentHourMs = Math.floor(now / HOUR_MS) * HOUR_MS;
  const startHourMs = currentHourMs - (hours - 1) * HOUR_MS;
  const rules: ModelPricingRule[] = db.getSystemSettings().modelPricing;

  const buckets = new Map<
    number,
    {
      hourStartMs: number;
      requests: number;
      successRequests: number;
      errorRequests: number;
      inputTokens: number;
      cacheReadTokens: number;
      outputTokens: number;
      ttftSum: number;
      ttftCount: number;
      costCny: number;
      baselineCostCny: number;
      estimatedPaygCostCny: number;
    }
  >();

  const orderedHours: number[] = [];
  for (let i = 0; i < hours; i += 1) {
    const hMs = startHourMs + i * HOUR_MS;
    orderedHours.push(hMs);
    buckets.set(hMs, {
      hourStartMs: hMs,
      requests: 0,
      successRequests: 0,
      errorRequests: 0,
      inputTokens: 0,
      cacheReadTokens: 0,
      outputTokens: 0,
      ttftSum: 0,
      ttftCount: 0,
      costCny: 0,
      baselineCostCny: 0,
      estimatedPaygCostCny: 0,
    });
  }

  const rows = toPlainArray(
    db.raw
      .prepare(
        `SELECT
          h.hour_start_ms,
          h.is_off_peak,
          c.tier AS channel_tier,
          c.source_type AS channel_source_type,
          h.channel_tier AS snap_channel_tier,
          h.channel_source_type AS snap_channel_source_type,
          h.request_model,
          h.upstream_model,
          h.requests,
          h.success_requests,
          h.error_requests,
          h.input_tokens,
          h.cache_read_tokens,
          h.output_tokens,
          h.billable_requests,
          h.billable_input_tokens,
          h.billable_cache_read_tokens,
          h.billable_cache_write_tokens,
          h.billable_output_tokens,
          h.billable_request_units,
          h.cost_cny,
          h.ttft_sum_ms,
          h.ttft_count
         FROM hourly_stats h
         LEFT JOIN channels c ON c.id = NULLIF(h.channel_id, '')
         WHERE h.hour_start_ms >= ? AND h.hour_start_ms <= ?
           AND h.channel_id NOT LIKE 'byok_%'`,
      )
      .all(startHourMs, currentHourMs) as Array<Record<string, unknown>>,
  );

  for (const r of rows) {
    const hMs = Number(r.hour_start_ms);
    const target = buckets.get(hMs);
    if (!target) continue;
    target.requests += Number(r.requests || 0);
    target.successRequests += Number(r.success_requests || 0);
    target.errorRequests += Number(r.error_requests || 0);
    target.inputTokens += Number(r.input_tokens || 0);
    target.cacheReadTokens += Number(r.cache_read_tokens || 0);
    target.outputTokens += Number(r.output_tokens || 0);
    target.ttftSum += Number(r.ttft_sum_ms || 0);
    target.ttftCount += Number(r.ttft_count || 0);
    target.costCny += Number(r.cost_cny || 0);

    const billableReqs = Number(r.billable_requests || 0);
    if (billableReqs > 0) {
      const tier =
        r.channel_tier !== null && r.channel_tier !== undefined
          ? Number(r.channel_tier)
          : Number(r.snap_channel_tier) >= 0
            ? Number(r.snap_channel_tier)
            : null;
      const sourceType =
        (typeof r.channel_source_type === 'string' && r.channel_source_type) ||
        (typeof r.snap_channel_source_type === 'string' &&
          r.snap_channel_source_type) ||
        null;
      const sample = computeSampleCost(
        {
          createdAt: resolveRepresentativeTimestamp(
            hMs,
            Number(r.is_off_peak) === 1,
          ),
          inputTokens: Number(r.billable_input_tokens || 0),
          cacheReadTokens: Number(r.billable_cache_read_tokens || 0),
          cacheWriteTokens: Number(r.billable_cache_write_tokens || 0),
          outputTokens: Number(r.billable_output_tokens || 0),
          requestUnits: Number(r.billable_request_units || 0),
          tier,
          sourceType,
          requestModel: String(r.request_model || ''),
          upstreamModel: String(r.upstream_model || ''),
        },
        rules,
      );
      target.baselineCostCny += sample.baselineCostCny;
      target.estimatedPaygCostCny += sample.estimatedPaygCostCny;
    }
  }

  const points: HourlySeriesPoint[] = orderedHours.map((hMs) => {
    const b = buckets.get(hMs)!;
    const saved = Math.max(0, b.baselineCostCny - b.estimatedPaygCostCny);
    return {
      hourStartMs: hMs,
      beijingHourLabel: formatBeijingDateTime(hMs).slice(5, 16),
      requests: b.requests,
      successRequests: b.successRequests,
      errorRequests: b.errorRequests,
      inputTokens: b.inputTokens,
      cacheReadTokens: b.cacheReadTokens,
      outputTokens: b.outputTokens,
      totalTokens: b.inputTokens + b.outputTokens,
      avgTtftMs: b.ttftCount > 0 ? Math.round(b.ttftSum / b.ttftCount) : null,
      costCny: roundCny(b.costCny),
      baselineCostCny: roundCny(b.baselineCostCny),
      estimatedPaygCostCny: roundCny(b.estimatedPaygCostCny),
      totalSavedCny: roundCny(saved),
    };
  });

  return { hours, points };
}

export function reverseHourlyStatsRefund(
  raw: DatabaseSync,
  params: {
    requestId: string;
    refundCny: number;
    fallbackCreatedAt?: number;
    fallbackChannelId?: string | null;
    fallbackApiKeyId?: string | null;
    fallbackRequestModel?: string | null;
  },
): { reversed: boolean; amountCny: number } {
  const safeRefund = Math.round(Math.max(0, params.refundCny) * 1_000_000) / 1_000_000;
  if (!Number.isFinite(safeRefund) || safeRefund <= 0) {
    return { reversed: false, amountCny: 0 };
  }

  const reqRow = raw
    .prepare(
      `SELECT created_at, channel_id, api_key_id, request_model, upstream_model
       FROM request_logs
       WHERE id = ?
       LIMIT 1`,
    )
    .get(params.requestId) as
    | {
        created_at?: number;
        channel_id?: string | null;
        api_key_id?: string | null;
        request_model?: string | null;
        upstream_model?: string | null;
      }
    | undefined;

  const createdAt = Number(reqRow?.created_at ?? params.fallbackCreatedAt ?? 0);
  if (!Number.isFinite(createdAt) || createdAt <= 0) {
    return { reversed: false, amountCny: 0 };
  }

  const hourStartMs = Math.floor(createdAt / HOUR_MS) * HOUR_MS;
  const isOffPeak = isBeijingOffPeak(createdAt) ? 1 : 0;
  const channelId = String(reqRow?.channel_id ?? params.fallbackChannelId ?? '');
  const apiKeyId = String(reqRow?.api_key_id ?? params.fallbackApiKeyId ?? '');
  const requestModel = String(
    reqRow?.request_model ?? params.fallbackRequestModel ?? '',
  );
  const upstreamModel = String(reqRow?.upstream_model ?? '');

  if (reqRow) {
    const exactRes = raw
      .prepare(
        `UPDATE hourly_stats
         SET cost_cny = ROUND(MAX(0, cost_cny - ?), 6)
         WHERE hour_start_ms = ?
           AND is_off_peak = ?
           AND channel_id = ?
           AND api_key_id = ?
           AND request_model = ?
           AND upstream_model = ?`,
      )
      .run(
        safeRefund,
        hourStartMs,
        isOffPeak,
        channelId,
        apiKeyId,
        requestModel,
        upstreamModel,
      );
    if (Number(exactRes.changes ?? 0) > 0) {
      return { reversed: true, amountCny: safeRefund };
    }
  }

  // Fallback if raw request_logs row was pruned before arbitration
  const candidate = raw
    .prepare(
      `SELECT channel_id, api_key_id, request_model, upstream_model
       FROM hourly_stats
       WHERE hour_start_ms = ?
         AND is_off_peak = ?
         AND channel_id = ?
         AND api_key_id = ?
         AND request_model = ?
         AND cost_cny > 0
       ORDER BY cost_cny DESC
       LIMIT 1`,
    )
    .get(hourStartMs, isOffPeak, channelId, apiKeyId, requestModel) as
    | {
        channel_id: string;
        api_key_id: string;
        request_model: string;
        upstream_model: string;
      }
    | undefined;

  if (!candidate) {
    return { reversed: false, amountCny: 0 };
  }

  const fallbackRes = raw
    .prepare(
      `UPDATE hourly_stats
       SET cost_cny = ROUND(MAX(0, cost_cny - ?), 6)
       WHERE hour_start_ms = ?
         AND is_off_peak = ?
         AND channel_id = ?
         AND api_key_id = ?
         AND request_model = ?
         AND upstream_model = ?`,
    )
    .run(
      safeRefund,
      hourStartMs,
      isOffPeak,
      String(candidate.channel_id),
      String(candidate.api_key_id),
      String(candidate.request_model),
      String(candidate.upstream_model),
    );
  return {
    reversed: Number(fallbackRes.changes ?? 0) > 0,
    amountCny: Number(fallbackRes.changes ?? 0) > 0 ? safeRefund : 0,
  };
}

export function pruneOldHourlyStats(
  db: FlashDatabase,
  keepDays = 365,
  now = Date.now(),
): number {
  const safeDays = Math.max(30, Math.floor(keepDays));
  const cutoffMs = getBeijingDayStartMs(now) - safeDays * DAY_MS;
  const res = db.raw
    .prepare('DELETE FROM hourly_stats WHERE hour_start_ms < ?')
    .run(cutoffMs);
  return Number(res.changes ?? 0);
}
