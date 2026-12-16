import { DAY_MS, getBeijingDateKey, getBeijingDayStartMs } from './time.js';
import { toPlainArray, type FlashDatabase } from '../db/sqlite.js';

export interface CacheStatsTotals {
  requests: number;
  inputTokens: number;
  cacheReadTokens: number;
  cacheHitRate: number;
}

export interface CacheStatsDailyPoint extends CacheStatsTotals {
  date: string;
}

export interface CacheStatsBreakdownRow extends CacheStatsTotals {
  id: string;
  name: string;
  prefix: string;
}

export interface CacheStatsPayload {
  days: 7 | 30;
  rangeStartDate: string;
  rangeEndDate: string;
  totals: CacheStatsTotals;
  daily: CacheStatsDailyPoint[];
  byKey: CacheStatsBreakdownRow[];
  byModel: CacheStatsBreakdownRow[];
}

export interface CacheSparklineEntry {
  inputTokens: number;
  cacheReadTokens: number;
  hitRate: number;
  spark: number[];
}

export type CacheStatsScope =
  | { kind: 'member'; memberId: string }
  | { kind: 'key'; keyId: string }
  | { kind: 'owner'; ownerUserId: string };

export function parseCacheDays(raw: string | undefined | null): 7 | 30 | null {
  if (raw === undefined || raw === null || raw.trim() === '') return 7;
  if (raw === '7') return 7;
  if (raw === '30') return 30;
  return null;
}

export function computeCacheHitRate(
  cacheReadTokens: number,
  inputTokens: number,
): number {
  if (!Number.isFinite(inputTokens) || inputTokens <= 0) return 0;
  if (Number.isNaN(cacheReadTokens)) return 0;
  const cacheRead = Math.max(0, cacheReadTokens);
  if (!Number.isFinite(cacheRead)) return 1;
  const rate = cacheRead / inputTokens;
  return Math.round(Math.min(1, rate) * 10_000) / 10_000;
}

function resolveScopeFilter(scope: CacheStatsScope): {
  where: string;
  param: string;
} {
  if (scope.kind === 'member') {
    return { where: 'k.member_id = ?', param: scope.memberId };
  }
  if (scope.kind === 'owner') {
    return {
      where: 'k.owner_user_id = ? AND k.org_id IS NULL',
      param: scope.ownerUserId,
    };
  }
  return { where: 'h.api_key_id = ?', param: scope.keyId };
}

function buildOrderedDates(days: 7 | 30, now: number): {
  startDayMs: number;
  startDateKey: string;
  dates: string[];
} {
  const todayStartMs = getBeijingDayStartMs(now);
  const startDayMs = todayStartMs - (days - 1) * DAY_MS;
  const dates: string[] = [];
  for (let i = 0; i < days; i += 1) {
    dates.push(getBeijingDateKey(startDayMs + i * DAY_MS));
  }
  return {
    startDayMs,
    startDateKey: dates[0]!,
    dates,
  };
}

function sumTotals(
  rows: Array<{
    requests: number;
    input_tokens: number;
    cache_read_tokens: number;
  }>,
): CacheStatsTotals {
  let requests = 0;
  let inputTokens = 0;
  let cacheReadTokens = 0;
  for (const row of rows) {
    requests += Math.max(0, Number(row.requests || 0));
    inputTokens += Math.max(0, Number(row.input_tokens || 0));
    cacheReadTokens += Math.max(0, Number(row.cache_read_tokens || 0));
  }
  return {
    requests,
    inputTokens,
    cacheReadTokens,
    cacheHitRate: computeCacheHitRate(cacheReadTokens, inputTokens),
  };
}

export function buildCacheStats(params: {
  db: FlashDatabase;
  scope: CacheStatsScope;
  days: 7 | 30;
  now?: number;
}): CacheStatsPayload {
  const { db, scope, days } = params;
  const now = params.now ?? Date.now();
  const { startDayMs, startDateKey, dates } = buildOrderedDates(days, now);
  const filter = resolveScopeFilter(scope);

  const dailyRows = toPlainArray(
    db.raw
      .prepare(
        `SELECT
          h.date_key AS date,
          COALESCE(SUM(h.requests), 0) AS requests,
          COALESCE(SUM(h.input_tokens), 0) AS input_tokens,
          COALESCE(SUM(h.cache_read_tokens), 0) AS cache_read_tokens
         FROM hourly_stats h
         INNER JOIN api_keys k ON k.id = h.api_key_id
         WHERE ${filter.where}
           AND h.date_key >= ?
           AND h.hour_start_ms >= ?
         GROUP BY h.date_key`,
      )
      .all(filter.param, startDateKey, startDayMs) as Array<{
      date: string;
      requests: number;
      input_tokens: number;
      cache_read_tokens: number;
    }>,
  );

  const dailyMap = new Map(dailyRows.map((row) => [String(row.date), row]));
  const daily: CacheStatsDailyPoint[] = dates.map((date) => {
    const row = dailyMap.get(date);
    const inputTokens = Math.max(0, Number(row?.input_tokens || 0));
    const cacheReadTokens = Math.max(0, Number(row?.cache_read_tokens || 0));
    return {
      date,
      requests: Math.max(0, Number(row?.requests || 0)),
      inputTokens,
      cacheReadTokens,
      cacheHitRate: computeCacheHitRate(cacheReadTokens, inputTokens),
    };
  });

  const totals = sumTotals(dailyRows);

  const byModelRows = toPlainArray(
    db.raw
      .prepare(
        `SELECT
          TRIM(h.request_model) AS name,
          COALESCE(SUM(h.requests), 0) AS requests,
          COALESCE(SUM(h.input_tokens), 0) AS input_tokens,
          COALESCE(SUM(h.cache_read_tokens), 0) AS cache_read_tokens
         FROM hourly_stats h
         INNER JOIN api_keys k ON k.id = h.api_key_id
         WHERE ${filter.where}
           AND h.date_key >= ?
           AND h.hour_start_ms >= ?
         GROUP BY TRIM(h.request_model)
         ORDER BY cache_read_tokens DESC, requests DESC
         LIMIT 12`,
      )
      .all(filter.param, startDateKey, startDayMs) as Array<{
      name: string;
      requests: number;
      input_tokens: number;
      cache_read_tokens: number;
    }>,
  );

  const byModel: CacheStatsBreakdownRow[] = byModelRows
    .map((row) => {
      const name = String(row.name || '').trim() || 'unknown';
      const entry = sumTotals([row]);
      return { id: name, name, prefix: '', ...entry };
    })
    .filter((row) => row.requests > 0 || row.inputTokens > 0);

  let byKey: CacheStatsBreakdownRow[] = [];
  if (scope.kind !== 'key') {
    const byKeyRows = toPlainArray(
      db.raw
        .prepare(
          `SELECT
            h.api_key_id AS id,
            k.name AS name,
            k.key_prefix AS prefix,
            COALESCE(SUM(h.requests), 0) AS requests,
            COALESCE(SUM(h.input_tokens), 0) AS input_tokens,
            COALESCE(SUM(h.cache_read_tokens), 0) AS cache_read_tokens
           FROM hourly_stats h
           INNER JOIN api_keys k ON k.id = h.api_key_id
           WHERE ${filter.where}
             AND h.date_key >= ?
             AND h.hour_start_ms >= ?
           GROUP BY h.api_key_id
           ORDER BY cache_read_tokens DESC, requests DESC
           LIMIT 20`,
        )
        .all(filter.param, startDateKey, startDayMs) as Array<{
        id: string;
        name: string;
        prefix: string;
        requests: number;
        input_tokens: number;
        cache_read_tokens: number;
      }>,
    );
    byKey = byKeyRows
      .map((row) => {
        const id = String(row.id || '');
        return {
          id,
          name: String(row.name || id),
          prefix: String(row.prefix || ''),
          ...sumTotals([row]),
        };
      })
      .filter((row) => row.id !== '');
  }

  return {
    days,
    rangeStartDate: dates[0]!,
    rangeEndDate: dates[dates.length - 1]!,
    totals,
    daily,
    byKey,
    byModel,
  };
}

export function loadCacheSparklines(params: {
  db: FlashDatabase;
  scope: 'member' | 'key';
  days: 7 | 30;
  now?: number;
  ownerUserId?: string;
}): Map<string, CacheSparklineEntry> {
  const { db, scope, days } = params;
  const now = params.now ?? Date.now();
  const { startDayMs, startDateKey, dates } = buildOrderedDates(days, now);
  const entityExpr =
    scope === 'member' ? 'k.member_id' : 'h.api_key_id';
  const ownerUserId = params.ownerUserId?.trim() ?? '';
  const ownerFilter =
    scope === 'key' && ownerUserId
      ? ' AND k.owner_user_id = ?'
      : '';
  const queryParams: Array<string | number> = [startDateKey, startDayMs];
  if (ownerFilter) queryParams.push(ownerUserId);

  const rows = toPlainArray(
    db.raw
      .prepare(
        `SELECT
          ${entityExpr} AS entity_id,
          h.date_key AS date,
          COALESCE(SUM(h.input_tokens), 0) AS input_tokens,
          COALESCE(SUM(h.cache_read_tokens), 0) AS cache_read_tokens
         FROM hourly_stats h
         INNER JOIN api_keys k ON k.id = h.api_key_id
         WHERE ${entityExpr} IS NOT NULL
           AND h.date_key >= ?
           AND h.hour_start_ms >= ?
           ${ownerFilter}
         GROUP BY ${entityExpr}, h.date_key`,
      )
      .all(...queryParams) as Array<{
      entity_id: string;
      date: string;
      input_tokens: number;
      cache_read_tokens: number;
    }>,
  );

  const byEntity = new Map<
    string,
    Map<string, { inputTokens: number; cacheReadTokens: number }>
  >();
  for (const row of rows) {
    const entityId = String(row.entity_id || '');
    if (!entityId) continue;
    const date = String(row.date || '');
    let dayMap = byEntity.get(entityId);
    if (!dayMap) {
      dayMap = new Map();
      byEntity.set(entityId, dayMap);
    }
    dayMap.set(date, {
      inputTokens: Math.max(0, Number(row.input_tokens || 0)),
      cacheReadTokens: Math.max(0, Number(row.cache_read_tokens || 0)),
    });
  }

  const result = new Map<string, CacheSparklineEntry>();
  for (const [entityId, dayMap] of byEntity) {
    let totalInput = 0;
    let totalCache = 0;
    const spark = dates.map((date) => {
      const day = dayMap.get(date);
      const inputTokens = day?.inputTokens ?? 0;
      const cacheReadTokens = day?.cacheReadTokens ?? 0;
      totalInput += inputTokens;
      totalCache += cacheReadTokens;
      return computeCacheHitRate(cacheReadTokens, inputTokens);
    });
    result.set(entityId, {
      inputTokens: totalInput,
      cacheReadTokens: totalCache,
      hitRate: computeCacheHitRate(totalCache, totalInput),
      spark,
    });
  }
  return result;
}
