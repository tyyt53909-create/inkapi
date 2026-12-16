import crypto from 'node:crypto';
import type { ChannelRecord } from '../../db/repositories.js';
import { toPlainArray, toPlainObject, type FlashDatabase } from '../../db/sqlite.js';
import type { ChannelQuotaSnapshot, UsageWindowMeter } from '../runtime/types-windows.js';
import type {
  ChannelQuotaEstimateReport,
  ComparableIntervalSample,
  ExcludedIntervalEvidence,
  NormalizedTokenBreakdown,
  QuotaEstimateState,
  QuotaKeySharingMode,
  QuotaSampleOrigin,
  QuotaWindowType,
  RawQuotaObservationInput,
  RawQuotaObservationRecord,
  ScenarioRemainingEstimate,
  WindowEstimateDetail,
} from './types.js';

const DEFAULT_STALE_THRESHOLD_MS = 30 * 60_000;
const ACTIVE_WINDOW_TYPES: ReadonlyArray<'short' | 'weekly' | 'monthly'> = [
  'short',
  'weekly',
  'monthly',
];

export function fingerprintSecretKey(rawKey: string): string {
  const clean = rawKey.trim();
  if (!clean) return '';
  return `kf_${crypto.createHash('sha256').update(clean).digest('hex').slice(0, 12)}`;
}

export function detectDecimalPrecision(val: number | null | undefined): number {
  if (typeof val !== 'number' || !Number.isFinite(val)) return 0;
  const s = String(val);
  const dot = s.indexOf('.');
  if (dot < 0) return 0;
  return Math.min(6, s.length - dot - 1);
}

export function normalizeUsageBreakdown(params: {
  inputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
  cacheReported?: boolean;
}): NormalizedTokenBreakdown {
  const safeInput = Math.max(0, Math.round(params.inputTokens || 0));
  const safeCacheRead = Math.min(
    safeInput,
    Math.max(0, Math.round(params.cacheReadTokens || 0)),
  );
  const otherInputTokens = Math.max(0, safeInput - safeCacheRead);
  const normalizedInputTokens = safeCacheRead + otherInputTokens;
  const safeCacheWrite = Math.max(0, Math.round(params.cacheWriteTokens || 0));
  const safeOutput = Math.max(0, Math.round(params.outputTokens || 0));
  const totalTokens = normalizedInputTokens + safeOutput;
  const cacheReported =
    params.cacheReported !== undefined
      ? params.cacheReported
      : safeCacheRead > 0 || safeCacheWrite > 0;
  const cacheHitRate =
    cacheReported && normalizedInputTokens > 0
      ? Math.round((safeCacheRead / normalizedInputTokens) * 10_000) / 10_000
      : null;

  return {
    totalTokens,
    normalizedInputTokens,
    cacheReadTokens: safeCacheRead,
    otherInputTokens,
    cacheWriteTokens: safeCacheWrite,
    outputTokens: safeOutput,
    cacheHitRate,
    cacheReported,
  };
}

function mapObservationRow(
  row: Record<string, unknown>,
): RawQuotaObservationRecord {
  let meta: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(String(row.meta_json ?? '{}')) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      meta = parsed as Record<string, unknown>;
    }
  } catch {
    meta = {};
  }
  const rawUsedPct =
    row.raw_used_pct !== null && row.raw_used_pct !== undefined
      ? Number(row.raw_used_pct)
      : null;
  const rawRemainingPct =
    row.raw_remaining_pct !== null && row.raw_remaining_pct !== undefined
      ? Number(row.raw_remaining_pct)
      : rawUsedPct !== null
        ? Math.max(0, Math.min(100, 100 - rawUsedPct))
        : null;
  return {
    id: String(row.id),
    observedAt: Math.trunc(Number(row.observed_at ?? 0)),
    channelId: String(row.channel_id),
    poolKey: String(row.pool_key),
    sharedGroupKnown: Number(row.shared_group_known ?? 0) === 1,
    keyFingerprint: String(row.key_fingerprint ?? ''),
    source: String(row.source ?? 'unknown'),
    windowType: String(row.window_type) as QuotaWindowType,
    valueKind: (row.value_kind ?? 'used_pct') as RawQuotaObservationRecord['valueKind'],
    rawUsedPct,
    rawRemainingPct,
    rawUsedAmount:
      row.raw_used_amount !== null && row.raw_used_amount !== undefined
        ? Number(row.raw_used_amount)
        : null,
    rawLimitAmount:
      row.raw_limit_amount !== null && row.raw_limit_amount !== undefined
        ? Number(row.raw_limit_amount)
        : null,
    rawUnit: String(row.raw_unit ?? 'pct'),
    precisionDecimals: Math.max(0, Math.trunc(Number(row.precision_decimals ?? 0))),
    periodKey: String(row.period_key ?? ''),
    resetsAt:
      row.resets_at !== null && row.resets_at !== undefined
        ? Math.trunc(Number(row.resets_at))
        : null,
    lastSuccessAt:
      row.last_success_at !== null && row.last_success_at !== undefined
        ? Math.trunc(Number(row.last_success_at))
        : null,
    syncOk: Number(row.sync_ok ?? 1) === 1,
    errorSummary: String(row.error_summary ?? ''),
    sampleOrigin: row.sample_origin === 'calibration' ? 'calibration' : 'natural',
    meta,
  };
}

export function setChannelQuotaPoolBinding(
  db: FlashDatabase,
  params: {
    channelId: string;
    sharedPoolId: string;
    keySharingMode: QuotaKeySharingMode;
    now?: number;
  },
): void {
  const now = Math.floor(params.now ?? Date.now());
  db.raw
    .prepare(
      `INSERT OR REPLACE INTO channel_quota_pool_bindings (
        channel_id, shared_pool_id, key_sharing_mode, updated_at
      ) VALUES (?, ?, ?, ?)`,
    )
    .run(
      params.channelId.trim(),
      params.sharedPoolId.trim(),
      params.keySharingMode,
      now,
    );
}

export function getChannelQuotaPoolBinding(
  db: FlashDatabase,
  channelId: string,
): {
  channelId: string;
  sharedPoolId: string;
  keySharingMode: QuotaKeySharingMode;
  updatedAt: number;
} | null {
  const row = toPlainObject(
    db.raw
      .prepare(
        'SELECT * FROM channel_quota_pool_bindings WHERE channel_id = ? LIMIT 1',
      )
      .get(channelId.trim()) as Record<string, unknown> | undefined,
  );
  if (!row) return null;
  const mode =
    row.key_sharing_mode === 'shared_account' ||
    row.key_sharing_mode === 'independent_keys'
      ? row.key_sharing_mode
      : 'unknown';
  return {
    channelId: String(row.channel_id),
    sharedPoolId: String(row.shared_pool_id),
    keySharingMode: mode,
    updatedAt: Math.trunc(Number(row.updated_at ?? 0)),
  };
}

export function resolveChannelPoolIdentity(
  db: FlashDatabase,
  channelId: string,
): {
  poolKey: string;
  keySharingMode: QuotaKeySharingMode;
  sharedGroupKnown: boolean;
  memberChannelIds: string[];
} {
  const binding = getChannelQuotaPoolBinding(db, channelId);
  if (binding && binding.sharedPoolId && binding.keySharingMode === 'shared_account') {
    const peerRows = toPlainArray(
      db.raw
        .prepare(
          `SELECT channel_id FROM channel_quota_pool_bindings
           WHERE shared_pool_id = ? AND key_sharing_mode = 'shared_account'`,
        )
        .all(binding.sharedPoolId) as Array<{ channel_id: string }>,
    );
    const ids = Array.from(
      new Set([channelId, ...peerRows.map((r) => String(r.channel_id))]),
    );
    return {
      poolKey: `pool:${binding.sharedPoolId}`,
      keySharingMode: 'shared_account',
      sharedGroupKnown: true,
      memberChannelIds: ids,
    };
  }
  if (binding && binding.keySharingMode === 'independent_keys') {
    return {
      poolKey: binding.sharedPoolId ? `ind:${binding.sharedPoolId}` : `ch:${channelId}`,
      keySharingMode: 'independent_keys',
      sharedGroupKnown: true,
      memberChannelIds: [channelId],
    };
  }
  return {
    poolKey: `ch:${channelId}`,
    keySharingMode: binding?.keySharingMode ?? 'unknown',
    sharedGroupKnown: false,
    memberChannelIds: [channelId],
  };
}

export function recordRawQuotaObservation(
  db: FlashDatabase,
  input: RawQuotaObservationInput,
): RawQuotaObservationRecord {
  const observedAt = Math.floor(input.observedAt ?? Date.now());
  const id = `qo_${crypto.randomBytes(6).toString('hex')}`;
  const poolIdentity = resolveChannelPoolIdentity(db, input.channelId);
  const poolKey = input.poolKey?.trim() || poolIdentity.poolKey;
  const sharedGroupKnown =
    input.sharedGroupKnown !== undefined
      ? input.sharedGroupKnown
      : poolIdentity.sharedGroupKnown;
  const syncOk = input.syncOk !== false;

  let rawUsedPct =
    typeof input.rawUsedPct === 'number' && Number.isFinite(input.rawUsedPct)
      ? Math.max(0, Math.min(100, input.rawUsedPct))
      : null;
  let rawRemainingPct =
    typeof input.rawRemainingPct === 'number' &&
    Number.isFinite(input.rawRemainingPct)
      ? Math.max(0, Math.min(100, input.rawRemainingPct))
      : null;
  if (rawUsedPct === null && rawRemainingPct !== null) {
    rawUsedPct = Math.max(0, Math.min(100, 100 - rawRemainingPct));
  } else if (rawRemainingPct === null && rawUsedPct !== null) {
    rawRemainingPct = Math.max(0, Math.min(100, 100 - rawUsedPct));
  } else if (
    rawUsedPct === null &&
    rawRemainingPct === null &&
    typeof input.rawUsedAmount === 'number' &&
    typeof input.rawLimitAmount === 'number' &&
    input.rawLimitAmount > 0
  ) {
    rawUsedPct = Math.max(
      0,
      Math.min(100, (input.rawUsedAmount / input.rawLimitAmount) * 100),
    );
    rawRemainingPct = Math.max(0, Math.min(100, 100 - rawUsedPct));
  }

  const precisionDecimals =
    input.precisionDecimals !== undefined
      ? Math.max(0, Math.trunc(input.precisionDecimals))
      : Math.max(
          detectDecimalPrecision(rawUsedPct),
          detectDecimalPrecision(rawRemainingPct),
        );

  const resetsAt =
    typeof input.resetsAt === 'number' && Number.isFinite(input.resetsAt)
      ? Math.trunc(input.resetsAt)
      : null;
  const periodKey =
    input.periodKey?.trim() ||
    (resetsAt ? `reset:${Math.floor(resetsAt / 60_000)}` : '');
  const lastSuccessAt =
    input.lastSuccessAt !== undefined
      ? input.lastSuccessAt
      : syncOk
        ? observedAt
        : null;

  db.raw
    .prepare(
      `INSERT INTO channel_quota_observations (
        id, observed_at, channel_id, pool_key, shared_group_known, key_fingerprint,
        source, window_type, value_kind, raw_used_pct, raw_remaining_pct,
        raw_used_amount, raw_limit_amount, raw_unit, precision_decimals,
        period_key, resets_at, last_success_at, sync_ok, error_summary,
        sample_origin, meta_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      id,
      observedAt,
      input.channelId,
      poolKey,
      sharedGroupKnown ? 1 : 0,
      input.keyFingerprint ?? '',
      input.source,
      input.windowType,
      input.valueKind ?? 'used_pct',
      rawUsedPct,
      rawRemainingPct,
      input.rawUsedAmount ?? null,
      input.rawLimitAmount ?? null,
      input.rawUnit ?? 'pct',
      precisionDecimals,
      periodKey,
      resetsAt,
      lastSuccessAt,
      syncOk ? 1 : 0,
      (input.errorSummary ?? '').slice(0, 300),
      input.sampleOrigin ?? 'natural',
      JSON.stringify(input.meta ?? {}),
    );

  const row = toPlainObject(
    db.raw
      .prepare('SELECT * FROM channel_quota_observations WHERE id = ? LIMIT 1')
      .get(id) as Record<string, unknown> | undefined,
  );
  return mapObservationRow(row!);
}

/**
 * Persists raw unrounded observations from a polled `ChannelQuotaSnapshot`.
 * Called inside `UsagePoller` (background polling only — zero inference calls).
 */
export function recordQuotaSnapshotObservations(params: {
  db: FlashDatabase;
  channel: Pick<ChannelRecord, 'id' | 'apiKey' | 'apiKeys'>;
  snapshot: ChannelQuotaSnapshot;
  sampleOrigin?: QuotaSampleOrigin;
}): void {
  const { db, channel, snapshot } = params;
  const keyFp = fingerprintSecretKey(
    (Array.isArray(channel.apiKeys) && channel.apiKeys[0]) || channel.apiKey || '',
  );
  const observedAt = snapshot.fetchedAt || Date.now();
  const syncOk = !snapshot.error;

  const persistMeter = (
    windowType: 'short' | 'weekly' | 'monthly',
    meter: UsageWindowMeter | null,
  ) => {
    if (!meter) return;
    const rawPct =
      typeof meter.rawPercent === 'number' && Number.isFinite(meter.rawPercent)
        ? meter.rawPercent
        : meter.percent;
    const resetsMs = meter.resetsAt ? Date.parse(meter.resetsAt) : NaN;
    recordRawQuotaObservation(db, {
      observedAt,
      channelId: channel.id,
      keyFingerprint: keyFp,
      source: snapshot.source,
      windowType,
      valueKind: 'used_pct',
      rawUsedPct: rawPct,
      rawRemainingPct: Math.max(0, Math.min(100, 100 - rawPct)),
      rawUsedAmount: meter.rawUsedAmount ?? null,
      rawLimitAmount: meter.rawLimitAmount ?? null,
      rawUnit: meter.rawUnit ?? 'pct',
      precisionDecimals:
        meter.precisionDecimals ?? detectDecimalPrecision(rawPct),
      resetsAt: Number.isFinite(resetsMs) ? resetsMs : null,
      lastSuccessAt: syncOk ? observedAt : null,
      syncOk,
      errorSummary: snapshot.error || '',
      sampleOrigin: params.sampleOrigin ?? 'natural',
    });
  };

  persistMeter('short', snapshot.rolling);
  persistMeter('weekly', snapshot.weekly);
  persistMeter('monthly', snapshot.monthly);

  if (!snapshot.rolling && !snapshot.weekly && !snapshot.monthly && !syncOk) {
    recordRawQuotaObservation(db, {
      observedAt,
      channelId: channel.id,
      keyFingerprint: keyFp,
      source: snapshot.source,
      windowType: 'monthly',
      syncOk: false,
      errorSummary: snapshot.error,
      sampleOrigin: params.sampleOrigin ?? 'natural',
    });
  }
}

interface RequestLogUsageRow {
  created_at: number;
  request_model: string;
  upstream_model: string;
  input_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  output_tokens: number;
  error_summary: string;
}

function queryPoolRequestsInRange(
  db: FlashDatabase,
  channelIds: readonly string[],
  startMs: number,
  endMs: number,
): RequestLogUsageRow[] {
  if (channelIds.length === 0 || endMs <= startMs) return [];
  const placeholders = channelIds.map(() => '?').join(', ');
  return toPlainArray(
    db.raw
      .prepare(
        `SELECT created_at, request_model, upstream_model,
                input_tokens, cache_read_tokens, cache_write_tokens, output_tokens,
                error_summary
         FROM request_logs
         WHERE COALESCE(served_channel_id, channel_id) IN (${placeholders})
           AND created_at > ? AND created_at <= ?
           AND outcome IN ('success', 'failover_success', 'client_aborted', 'stream_interrupted')
           AND (input_tokens > 0 OR output_tokens > 0)
           AND COALESCE(client_protocol, '') NOT IN ('openai-images', 'media-images', 'media-video')
           AND COALESCE(client_protocol, '') NOT LIKE 'media-%'
         ORDER BY created_at ASC`,
      )
      .all(...channelIds, startMs, endMs) as Array<Record<string, unknown>>,
  ).map((r) => ({
    created_at: Math.trunc(Number(r.created_at ?? 0)),
    request_model: String(r.request_model ?? ''),
    upstream_model: String(r.upstream_model ?? ''),
    input_tokens: Math.max(0, Math.trunc(Number(r.input_tokens ?? 0))),
    cache_read_tokens: Math.max(0, Math.trunc(Number(r.cache_read_tokens ?? 0))),
    cache_write_tokens: Math.max(0, Math.trunc(Number(r.cache_write_tokens ?? 0))),
    output_tokens: Math.max(0, Math.trunc(Number(r.output_tokens ?? 0))),
    error_summary: String(r.error_summary ?? ''),
  }));
}

/**
 * Deduplicates near-simultaneous observations from multiple keys sharing the same
 * account/pool so a single shared package is counted ONCE.
 */
function deduplicateSharedPoolObservations(
  observations: readonly RawQuotaObservationRecord[],
  sharedGroupKnown: boolean,
): RawQuotaObservationRecord[] {
  if (!sharedGroupKnown || observations.length <= 1) {
    return [...observations];
  }
  const deduped: RawQuotaObservationRecord[] = [];
  for (const obs of observations) {
    const prev = deduped[deduped.length - 1];
    if (
      prev &&
      obs.syncOk === prev.syncOk &&
      Math.abs(obs.observedAt - prev.observedAt) <= 10_000 &&
      obs.keyFingerprint !== prev.keyFingerprint &&
      obs.rawUsedPct !== null &&
      prev.rawUsedPct !== null &&
      Math.abs(obs.rawUsedPct - prev.rawUsedPct) <= 0.01
    ) {
      // Duplicate reading of the same shared package via another key -> keep highest precision
      if (obs.precisionDecimals > prev.precisionDecimals) {
        deduped[deduped.length - 1] = obs;
      }
      continue;
    }
    deduped.push(obs);
  }
  return deduped;
}

function projectBreakdownFromRatio(
  estimatedTotalTokens: number,
  sampleInput: number,
  sampleCacheRead: number,
  sampleOtherInput: number,
  sampleCacheWrite: number,
  sampleOutput: number,
  sampleTotal: number,
  cacheReported: boolean,
): NormalizedTokenBreakdown {
  const safeEst = Math.max(0, Math.round(estimatedTotalTokens));
  if (safeEst === 0 || sampleTotal <= 0) {
    return {
      totalTokens: safeEst,
      normalizedInputTokens: 0,
      cacheReadTokens: 0,
      otherInputTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 0,
      cacheHitRate: null,
      cacheReported,
    };
  }
  const cacheReadTokens = Math.round((safeEst * sampleCacheRead) / sampleTotal);
  const otherInputTokens = Math.round((safeEst * sampleOtherInput) / sampleTotal);
  const normalizedInputTokens = cacheReadTokens + otherInputTokens;
  const outputTokens = Math.max(0, safeEst - normalizedInputTokens);
  const cacheWriteTokens = Math.round((safeEst * sampleCacheWrite) / sampleTotal);
  const cacheHitRate =
    cacheReported && sampleInput > 0
      ? Math.round((sampleCacheRead / sampleInput) * 10_000) / 10_000
      : null;

  return {
    totalTokens: normalizedInputTokens + outputTokens,
    normalizedInputTokens,
    cacheReadTokens,
    otherInputTokens,
    cacheWriteTokens,
    outputTokens,
    cacheHitRate,
    cacheReported,
  };
}

function computeWalkForwardBacktest(
  batches: readonly ComparableIntervalSample[],
): { backtestErrorPct: number | null; lowRatio: number; highRatio: number } {
  if (batches.length < 3) {
    return { backtestErrorPct: null, lowRatio: 1, highRatio: 1 };
  }
  const errors: number[] = [];
  const ratios: number[] = [];
  for (let i = 0; i < batches.length; i += 1) {
    const b = batches[i]!;
    if (b.deltaUsedPct > 0 && b.breakdown.totalTokens > 0) {
      ratios.push(b.breakdown.totalTokens / b.deltaUsedPct);
    }
    if (i >= 2) {
      let prevTok = 0;
      let prevPct = 0;
      for (let j = 0; j < i; j += 1) {
        prevTok += batches[j]!.breakdown.totalTokens;
        prevPct += batches[j]!.deltaUsedPct;
      }
      if (prevPct > 0 && b.breakdown.totalTokens > 0) {
        const predicted = (prevTok / prevPct) * b.deltaUsedPct;
        const errPct =
          Math.abs(predicted - b.breakdown.totalTokens) / b.breakdown.totalTokens;
        errors.push(errPct * 100);
      }
    }
  }
  if (errors.length === 0 || ratios.length < 3) {
    return { backtestErrorPct: null, lowRatio: 1, highRatio: 1 };
  }
  const avgErr =
    Math.round((errors.reduce((s, e) => s + e, 0) / errors.length) * 10) / 10;
  const sortedRatios = [...ratios].sort((a, b) => a - b);
  const median = sortedRatios[Math.floor(sortedRatios.length / 2)]!;
  const lo = sortedRatios[0]!;
  const hi = sortedRatios[sortedRatios.length - 1]!;
  return {
    backtestErrorPct: avgErr,
    lowRatio: median > 0 ? Math.min(1, lo / median) : 1,
    highRatio: median > 0 ? Math.max(1, hi / median) : 1,
  };
}

/**
 * Estimates remaining Token & Request capacity for a single channel (pure read —
 * ZERO inference requests, ZERO wallet/routing mutations).
 */
export function estimateChannelRemainingQuota(
  db: FlashDatabase,
  channelId: string,
  options?: {
    now?: number;
    staleThresholdMs?: number;
  },
): ChannelQuotaEstimateReport {
  const now = Math.floor(options?.now ?? Date.now());
  const staleThresholdMs = Math.max(
    60_000,
    Math.floor(options?.staleThresholdMs ?? DEFAULT_STALE_THRESHOLD_MS),
  );

  const chRow = toPlainObject(
    db.raw
      .prepare('SELECT id, name FROM channels WHERE id = ? LIMIT 1')
      .get(channelId.trim()) as { id?: string; name?: string } | undefined,
  );
  const channelName = String(chRow?.name ?? channelId);
  const poolIdentity = resolveChannelPoolIdentity(db, channelId);

  const allObsRows = toPlainArray(
    db.raw
      .prepare(
        `SELECT * FROM channel_quota_observations
         WHERE pool_key = ? OR channel_id = ?
         ORDER BY observed_at ASC, rowid ASC`,
      )
      .all(poolIdentity.poolKey, channelId) as Array<Record<string, unknown>>,
  ).map(mapObservationRow);

  // Check for ambiguous multi-key sharing when sharedGroupKnown is false
  const distinctKeyFps = new Set(
    allObsRows.map((o) => o.keyFingerprint).filter(Boolean),
  );
  const ambiguousMultiKey =
    !poolIdentity.sharedGroupKnown && distinctKeyFps.size > 1;
  const aggregationNote = ambiguousMultiKey
    ? `检测到 ${distinctKeyFps.size} 把不同 Key 读数且共享关系未明确，已暂停跨 Key 汇总，仅按最近单 Key 观测保守展示`
    : poolIdentity.keySharingMode === 'shared_account'
      ? `已按共享额度池 ${poolIdentity.poolKey} 去重合并（${poolIdentity.memberChannelIds.length} 个关联渠道）`
      : '';

  // If ambiguous multi-key sharing, restrict to the latest key's observations only (never sum across unclear keys!)
  const latestKeyFp =
    ambiguousMultiKey && allObsRows.length > 0
      ? allObsRows[allObsRows.length - 1]!.keyFingerprint
      : '';
  const scopedObs = ambiguousMultiKey
    ? allObsRows.filter((o) => !o.keyFingerprint || o.keyFingerprint === latestKeyFp)
    : allObsRows;

  const comparableIntervals: ComparableIntervalSample[] = [];
  const excludedIntervals: ExcludedIntervalEvidence[] = [];

  // Latest state per window
  const latestByWindow = new Map<
    'short' | 'weekly' | 'monthly',
    {
      latestObs: RawQuotaObservationRecord | null;
      latestOkObs: RawQuotaObservationRecord | null;
      isStale: boolean;
    }
  >();

  let overallLastSuccessAt: number | null = null;
  for (const obs of scopedObs) {
    if (obs.syncOk && obs.lastSuccessAt !== null) {
      if (overallLastSuccessAt === null || obs.lastSuccessAt > overallLastSuccessAt) {
        overallLastSuccessAt = obs.lastSuccessAt;
      }
    }
  }

  for (const win of ACTIVE_WINDOW_TYPES) {
    const rawWinObs = scopedObs.filter((o) => o.windowType === win);
    const winObs = deduplicateSharedPoolObservations(
      rawWinObs,
      poolIdentity.sharedGroupKnown,
    );
    const latestObs = winObs.length > 0 ? winObs[winObs.length - 1]! : null;
    let latestOkObs: RawQuotaObservationRecord | null = null;
    for (let i = winObs.length - 1; i >= 0; i -= 1) {
      if (winObs[i]!.syncOk) {
        latestOkObs = winObs[i]!;
        break;
      }
    }
    const isStale = Boolean(
      latestOkObs &&
        (now - latestOkObs.observedAt > staleThresholdMs ||
          (latestObs && !latestObs.syncOk && now - latestOkObs.observedAt > staleThresholdMs)),
    );
    latestByWindow.set(win, { latestObs, latestOkObs, isStale });

    // Walk consecutive observations to extract comparable batches (accumulating across unmoved integer ticks!)
    let anchorObs: RawQuotaObservationRecord | null = null;
    let carryStartMs = 0;
    let carryReqs = 0;
    let carryInput = 0;
    let carryCacheRead = 0;
    let carryOtherInput = 0;
    let carryCacheWrite = 0;
    let carryOutput = 0;
    let carryCacheReported = false;
    const carryModels = new Set<string>();
    let carryOrigin: QuotaSampleOrigin = 'natural';

    const resetCarry = (nextAnchor: RawQuotaObservationRecord) => {
      anchorObs = nextAnchor;
      carryStartMs = nextAnchor.observedAt;
      carryReqs = 0;
      carryInput = 0;
      carryCacheRead = 0;
      carryOtherInput = 0;
      carryCacheWrite = 0;
      carryOutput = 0;
      carryCacheReported = false;
      carryModels.clear();
      carryOrigin = nextAnchor.sampleOrigin;
    };

    for (const obs of winObs) {
      if (!obs.syncOk) {
        excludedIntervals.push({
          windowType: win,
          startMs: anchorObs ? anchorObs.observedAt : obs.observedAt,
          endMs: obs.observedAt,
          reason: 'sync_failed',
          detail: obs.errorSummary || '上游同步失败，跳过该次观测',
        });
        // Do not bridge blind gaps across failed syncs
        anchorObs = null;
        continue;
      }
      if (obs.rawUsedPct === null) continue;
      if (!anchorObs) {
        resetCarry(obs);
        continue;
      }

      const prevObs = anchorObs;
      const prevUsed = prevObs.rawUsedPct!;
      const currUsed = obs.rawUsedPct;

      // 1. Cross-period reset detection
      const resetChanged =
        prevObs.resetsAt !== null &&
        obs.resetsAt !== null &&
        Math.abs(obs.resetsAt - prevObs.resetsAt) > 60_000;
      const crossedResetClock =
        prevObs.resetsAt !== null &&
        prevObs.observedAt < prevObs.resetsAt &&
        obs.observedAt >= prevObs.resetsAt;
      if (resetChanged || crossedResetClock) {
        excludedIntervals.push({
          windowType: win,
          startMs: prevObs.observedAt,
          endMs: obs.observedAt,
          reason: 'period_reset',
          detail: '跨周期重置，自动切分样本区间',
        });
        resetCarry(obs);
        continue;
      }

      const deltaUsedPct = currUsed - prevUsed;

      // 2. Unexplained refill / quota increase (remaining jumped up without reset)
      if (deltaUsedPct < -0.0001) {
        excludedIntervals.push({
          windowType: win,
          startMs: prevObs.observedAt,
          endMs: obs.observedAt,
          reason: 'unexplained_refill',
          detail: `窗口已用比例异常回落 ${deltaUsedPct.toFixed(2)}%（可能增购、换套餐或滚动窗口回补），已剔除`,
        });
        resetCarry(obs);
        continue;
      }

      // Query requests served in (prevObs.observedAt, obs.observedAt]
      const segReqs = queryPoolRequestsInRange(
        db,
        poolIdentity.memberChannelIds,
        prevObs.observedAt,
        obs.observedAt,
      );
      for (const r of segReqs) {
        const norm = normalizeUsageBreakdown({
          inputTokens: r.input_tokens,
          cacheReadTokens: r.cache_read_tokens,
          cacheWriteTokens: r.cache_write_tokens,
          outputTokens: r.output_tokens,
        });
        carryReqs += 1;
        carryInput += norm.normalizedInputTokens;
        carryCacheRead += norm.cacheReadTokens;
        carryOtherInput += norm.otherInputTokens;
        carryCacheWrite += norm.cacheWriteTokens;
        carryOutput += norm.outputTokens;
        if (norm.cacheReported) carryCacheReported = true;
        const m = (r.upstream_model || r.request_model).trim();
        if (m) carryModels.add(m);
      }
      if (obs.sampleOrigin === 'calibration') {
        carryOrigin = 'calibration';
      }

      // 3. Zero percentage movement -> accumulate across integer rounding boundary!
      if (deltaUsedPct <= 0.00001) {
        // Advance anchor timestamp so next segment doesn't double-count these requests,
        // while keeping carryStartMs and accumulated totals intact!
        anchorObs = obs;
        continue;
      }

      // 4. Anomalous jump / external shared usage (percentage moved with zero gateway traffic!)
      const carryTotalTokens = carryInput + carryOutput;
      if (carryReqs === 0 || carryTotalTokens === 0) {
        excludedIntervals.push({
          windowType: win,
          startMs: carryStartMs,
          endMs: obs.observedAt,
          reason: 'zero_traffic_jump',
          detail: `窗口消耗 +${deltaUsedPct.toFixed(2)}% 但网关无对应流量（可能外部共用账号），已剔除`,
        });
        resetCarry(obs);
        continue;
      }
      if (deltaUsedPct > 50 && carryTotalTokens < 5_000) {
        excludedIntervals.push({
          windowType: win,
          startMs: carryStartMs,
          endMs: obs.observedAt,
          reason: 'anomalous_jump',
          detail: `消耗跳变 +${deltaUsedPct.toFixed(2)}% 与极低用量 (${carryTotalTokens} tokens) 不匹配，已剔除`,
        });
        resetCarry(obs);
        continue;
      }

      // Valid comparable sample batch!
      const modelsList = Array.from(carryModels).sort();
      const pureModel = modelsList.length === 1 ? modelsList[0]! : null;
      comparableIntervals.push({
        windowType: win,
        startMs: carryStartMs,
        endMs: obs.observedAt,
        deltaUsedPct: Math.round(deltaUsedPct * 10_000) / 10_000,
        requests: carryReqs,
        breakdown: {
          totalTokens: carryTotalTokens,
          normalizedInputTokens: carryInput,
          cacheReadTokens: carryCacheRead,
          otherInputTokens: carryOtherInput,
          cacheWriteTokens: carryCacheWrite,
          outputTokens: carryOutput,
          cacheHitRate:
            carryCacheReported && carryInput > 0
              ? Math.round((carryCacheRead / carryInput) * 10_000) / 10_000
              : null,
          cacheReported: carryCacheReported,
        },
        models: modelsList,
        pureModel,
        precisionDecimals: Math.min(prevObs.precisionDecimals, obs.precisionDecimals),
        origin: carryOrigin,
      });

      resetCarry(obs);
    }
  }

  // Helper to evaluate a scenario (either 'combined' or a specific pure single model)
  const buildScenario = (
    scenarioId: string,
    label: string,
    kind: 'combined' | 'single_model',
    targetModel: string | null,
  ): ScenarioRemainingEstimate => {
    const windowEstimates: WindowEstimateDetail[] = [];

    for (const win of ACTIVE_WINDOW_TYPES) {
      const stateInfo = latestByWindow.get(win)!;
      const okObs = stateInfo.latestOkObs;
      if (!okObs) continue;

      const rawUsedPct = okObs.rawUsedPct;
      const rawRemainingPct =
        okObs.rawRemainingPct !== null
          ? okObs.rawRemainingPct
          : rawUsedPct !== null
            ? Math.max(0, Math.min(100, 100 - rawUsedPct))
            : null;

      // Filter comparable batches for this window + scenario
      const winBatches = comparableIntervals.filter(
        (b) =>
          b.windowType === win &&
          (kind === 'combined' || b.pureModel === targetModel),
      );

      let sumTokens = 0;
      let sumReqs = 0;
      let sumDeltaPct = 0;
      for (const b of winBatches) {
        sumTokens += b.breakdown.totalTokens;
        sumReqs += b.requests;
        sumDeltaPct += b.deltaUsedPct;
      }

      // Check direct upstream token reporting
      const isDirectUpstreamTokens =
        okObs.rawUnit === 'tokens' &&
        okObs.rawLimitAmount !== null &&
        okObs.rawLimitAmount > 0 &&
        okObs.rawUsedAmount !== null;

      // Check exhausted window (0 remaining!)
      const isExhausted = rawRemainingPct !== null && rawRemainingPct <= 0;

      // Integer rounding boundary protection: 1 single request crossing a 1% integer boundary
      // with no other batches is too noisy to claim a solid estimate.
      const isSingleRequestIntegerBoundary =
        winBatches.length === 1 &&
        winBatches[0]!.precisionDecimals === 0 &&
        winBatches[0]!.requests <= 1 &&
        winBatches[0]!.deltaUsedPct <= 1;

      let winState: QuotaEstimateState;
      let tokensPerPct: number | null = null;
      let requestsPerPct: number | null = null;
      let estRemTokens: number | null = null;
      let estRemReqs: number | null = null;
      let confidence: WindowEstimateDetail['confidence'] = 'none';

      if (stateInfo.isStale) {
        winState = 'stale';
        confidence = 'none';
      } else if (isDirectUpstreamTokens) {
        winState = 'upstream_reported';
        estRemTokens = Math.max(
          0,
          Math.round(okObs.rawLimitAmount! - okObs.rawUsedAmount!),
        );
        tokensPerPct = Math.round(okObs.rawLimitAmount! / 100);
        if (sumDeltaPct > 0 && sumReqs > 0) {
          requestsPerPct = sumReqs / sumDeltaPct;
          estRemReqs =
            rawRemainingPct !== null
              ? Math.round(rawRemainingPct * requestsPerPct)
              : null;
        }
        confidence = 'high';
      } else if (isExhausted) {
        winState = sumDeltaPct > 0 ? 'estimated' : 'upstream_reported';
        estRemTokens = 0;
        estRemReqs = 0;
        if (sumDeltaPct > 0) {
          tokensPerPct = sumTokens / sumDeltaPct;
          requestsPerPct = sumReqs / sumDeltaPct;
        }
        confidence = 'high';
      } else if (
        sumDeltaPct > 0 &&
        sumTokens > 0 &&
        rawRemainingPct !== null &&
        !isSingleRequestIntegerBoundary
      ) {
        winState = 'estimated';
        tokensPerPct = sumTokens / sumDeltaPct;
        requestsPerPct = sumReqs / sumDeltaPct;
        estRemTokens = Math.round(rawRemainingPct * tokensPerPct);
        estRemReqs = Math.round(rawRemainingPct * requestsPerPct);
        confidence =
          winBatches.length >= 3 || sumDeltaPct >= 5
            ? 'high'
            : sumDeltaPct >= 2 || sumReqs >= 5
              ? 'medium'
              : 'low';
      } else {
        winState = 'insufficient_samples';
        confidence = isSingleRequestIntegerBoundary ? 'low' : 'none';
      }

      windowEstimates.push({
        windowType: win,
        state: winState,
        rawUsedPct,
        rawRemainingPct,
        precisionDecimals: okObs.precisionDecimals,
        resetsAt: okObs.resetsAt,
        lastSuccessAt: okObs.lastSuccessAt,
        tokensPerPct: tokensPerPct !== null ? Math.round(tokensPerPct) : null,
        requestsPerPct:
          requestsPerPct !== null
            ? Math.round(requestsPerPct * 100) / 100
            : null,
        estimatedRemainingTokens: estRemTokens,
        estimatedRemainingRequests: estRemReqs,
        sampleBatches: winBatches.length,
        sampleRequests: sumReqs,
        cumulativeDeltaPct: Math.round(sumDeltaPct * 100) / 100,
        confidence,
      });
    }

    // Select limiting window = minimum estimatedRemainingTokens across active windows!
    const validEstimableWindows = windowEstimates.filter(
      (w) =>
        w.state !== 'stale' &&
        w.estimatedRemainingTokens !== null,
    );
    const anyStale =
      windowEstimates.length > 0 &&
      windowEstimates.every((w) => w.state === 'stale');

    let limitingWin: WindowEstimateDetail | null = null;
    for (const w of validEstimableWindows) {
      if (
        !limitingWin ||
        w.estimatedRemainingTokens! < limitingWin.estimatedRemainingTokens!
      ) {
        limitingWin = w;
      }
    }

    // Aggregate sample structure for this scenario (preferring batches of limiting window, else all matching batches)
    const structureBatches = comparableIntervals.filter(
      (b) =>
        (limitingWin ? b.windowType === limitingWin.windowType : true) &&
        (kind === 'combined' || b.pureModel === targetModel),
    );
    let sInput = 0;
    let sCacheRead = 0;
    let sOtherInput = 0;
    let sCacheWrite = 0;
    let sOutput = 0;
    let sTotal = 0;
    let sReqs = 0;
    let sDelta = 0;
    let sCacheReported = false;
    for (const b of structureBatches) {
      sInput += b.breakdown.normalizedInputTokens;
      sCacheRead += b.breakdown.cacheReadTokens;
      sOtherInput += b.breakdown.otherInputTokens;
      sCacheWrite += b.breakdown.cacheWriteTokens;
      sOutput += b.breakdown.outputTokens;
      sTotal += b.breakdown.totalTokens;
      sReqs += b.requests;
      sDelta += b.deltaUsedPct;
      if (b.breakdown.cacheReported) sCacheReported = true;
    }

    let state: QuotaEstimateState = 'insufficient_samples';
    if (anyStale) {
      state = 'stale';
    } else if (limitingWin) {
      state = limitingWin.state;
    }

    const estTokens = limitingWin ? limitingWin.estimatedRemainingTokens : null;
    const estReqs = limitingWin ? limitingWin.estimatedRemainingRequests : null;
    const projectedBreakdown =
      estTokens !== null
        ? projectBreakdownFromRatio(
            estTokens,
            sInput,
            sCacheRead,
            sOtherInput,
            sCacheWrite,
            sOutput,
            sTotal,
            sCacheReported,
          )
        : null;

    // P1: Backtest & ETA vs Reset (ONLY when >= 3 comparable batches exist!)
    const backtest = computeWalkForwardBacktest(structureBatches);
    const empiricalRangeTokens =
      backtest.backtestErrorPct !== null && estTokens !== null && estTokens > 0
        ? {
            low: Math.max(0, Math.round(estTokens * backtest.lowRatio)),
            high: Math.round(estTokens * backtest.highRatio),
          }
        : null;

    // Natural-only burn rate (explicitly excluding calibration samples!)
    const naturalBatches = structureBatches.filter((b) => b.origin === 'natural');
    let etaExhaustAtMs: number | null = null;
    let resetComparison: ScenarioRemainingEstimate['resetComparison'] =
      'insufficient_history';
    if (naturalBatches.length >= 3 && estTokens !== null && estTokens > 0) {
      const spanStart = naturalBatches[0]!.startMs;
      const spanEnd = naturalBatches[naturalBatches.length - 1]!.endMs;
      const spanHours = (spanEnd - spanStart) / 3_600_000;
      const natTokens = naturalBatches.reduce(
        (s, b) => s + b.breakdown.totalTokens,
        0,
      );
      if (spanHours > 0.01 && natTokens > 0) {
        const tokensPerHour = natTokens / spanHours;
        etaExhaustAtMs = Math.round(now + (estTokens / tokensPerHour) * 3_600_000);
        if (limitingWin?.resetsAt && limitingWin.resetsAt > now) {
          resetComparison =
            etaExhaustAtMs < limitingWin.resetsAt
              ? 'may_exhaust_before_reset'
              : 'likely_unused_at_reset';
        }
      }
    }

    return {
      scenarioId,
      label,
      kind,
      model: targetModel,
      state,
      limitingWindow: limitingWin?.windowType ?? null,
      estimatedRemainingTokens: estTokens,
      estimatedRemainingRequests: estReqs,
      projectedBreakdown,
      sampleBatches: structureBatches.length,
      sampleRequests: sReqs,
      cumulativeDeltaPct: Math.round(sDelta * 100) / 100,
      windowEstimates,
      backtestErrorPct: backtest.backtestErrorPct,
      empiricalRangeTokens,
      etaExhaustAtMs,
      resetComparison,
    };
  };

  const combined = buildScenario('combined', '近期真实组合', 'combined', null);

  // Build single-model scenarios ONLY for models that have pure attributable batches!
  // Mixed unattributable batches NEVER duplicate consumption onto individual models.
  const pureModels = Array.from(
    new Set(
      comparableIntervals
        .map((b) => b.pureModel)
        .filter((m): m is string => Boolean(m)),
    ),
  ).sort();
  const modelScenarios = pureModels.map((model) =>
    buildScenario(`model:${model}`, `全部用于 ${model}`, 'single_model', model),
  );

  const observedRequestCount = comparableIntervals.reduce(
    (s, b) => s + b.requests,
    0,
  );
  const observedTotalTokens = comparableIntervals.reduce(
    (s, b) => s + b.breakdown.totalTokens,
    0,
  );

  return {
    channelId,
    channelName,
    poolKey: poolIdentity.poolKey,
    keySharingMode: poolIdentity.keySharingMode,
    sharedGroupKnown: poolIdentity.sharedGroupKnown,
    aggregationNote,
    state: combined.state,
    limitingWindow: combined.limitingWindow,
    lastSuccessAt: overallLastSuccessAt,
    generatedAt: now,
    scenariosAreMutuallyExclusive: true,
    usedForBillingOrFailover: false,
    windows: combined.windowEstimates,
    combined,
    modelScenarios,
    evidence: {
      comparableIntervals,
      excludedIntervals,
      observedRequestCount,
      observedTotalTokens,
    },
  };
}

export function estimateAllChannelsQuota(
  db: FlashDatabase,
  options?: {
    sort?: 'default' | 'remaining_asc' | 'soonest_exhaust';
    now?: number;
    staleThresholdMs?: number;
  },
): ChannelQuotaEstimateReport[] {
  const rows = toPlainArray(
    db.raw
      .prepare('SELECT id FROM channels ORDER BY tier ASC, weight DESC, id ASC')
      .all() as Array<{ id: string }>,
  );
  const reports = rows.map((r) =>
    estimateChannelRemainingQuota(db, String(r.id), options),
  );
  const sortMode = options?.sort ?? 'default';

  if (sortMode === 'remaining_asc') {
    reports.sort((a, b) => {
      const aTok = a.combined.estimatedRemainingTokens;
      const bTok = b.combined.estimatedRemainingTokens;
      if (aTok !== null && bTok !== null && aTok !== bTok) return aTok - bTok;
      if (aTok !== null && bTok === null) return -1;
      if (aTok === null && bTok !== null) return 1;
      const aPct = minRawRemainingPct(a);
      const bPct = minRawRemainingPct(b);
      if (aPct !== null && bPct !== null && aPct !== bPct) return aPct - bPct;
      if (aPct !== null && bPct === null) return -1;
      if (aPct === null && bPct !== null) return 1;
      return a.channelName.localeCompare(b.channelName);
    });
  } else if (sortMode === 'soonest_exhaust') {
    reports.sort((a, b) => {
      const aEta = a.combined.etaExhaustAtMs;
      const bEta = b.combined.etaExhaustAtMs;
      if (aEta !== null && bEta !== null && aEta !== bEta) return aEta - bEta;
      if (aEta !== null && bEta === null) return -1;
      if (aEta === null && bEta !== null) return 1;
      const aPct = minRawRemainingPct(a);
      const bPct = minRawRemainingPct(b);
      if (aPct !== null && bPct !== null && aPct !== bPct) return aPct - bPct;
      if (aPct !== null && bPct === null) return -1;
      if (aPct === null && bPct !== null) return 1;
      return a.channelName.localeCompare(b.channelName);
    });
  }

  return reports;
}

function minRawRemainingPct(report: ChannelQuotaEstimateReport): number | null {
  let min: number | null = null;
  for (const w of report.windows) {
    if (w.rawRemainingPct !== null) {
      min = min === null ? w.rawRemainingPct : Math.min(min, w.rawRemainingPct);
    }
  }
  return min;
}
