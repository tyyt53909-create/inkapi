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
