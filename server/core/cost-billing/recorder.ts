import crypto from 'node:crypto';
import { toPlainArray, toPlainObject, type FlashDatabase } from '../../db/sqlite.js';
import type { ChannelRecord } from '../../db/repositories.js';
import {
  cnyMicroToCreditsMicroWithTail,
  creditsMicroToCredits,
  creditsPerCnyToMicro,
} from '../credits/units.js';
import {
  computeShadowChannelCost,
  extractUpstreamCostFromResponse,
  normalizeChannelCostConfig,
} from './adapter.js';
import { reconcileLateBillAgainstSnapshot } from '../billing-v019/settlement-engine.js';
import type {
  ChannelBillingSource,
  ChannelCostAnomalyAction,
  ChannelCostAnomalyRecord,
  ChannelCostBillingConfig,
  ChannelCostRecord,
  ChannelCostState,
  NormalizedChannelCostConfig,
} from './types.js';

function mapCostRow(row: Record<string, unknown>): ChannelCostRecord {
  const shadowMicro =
    row.shadow_sale_credits_micro !== null &&
    row.shadow_sale_credits_micro !== undefined
      ? Math.trunc(Number(row.shadow_sale_credits_micro))
      : null;
  let meta: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(String(row.meta_json ?? '{}')) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      meta = parsed as Record<string, unknown>;
    }
  } catch {
    meta = {};
  }
  return {
    id: String(row.id),
    createdAt: Math.trunc(Number(row.created_at ?? 0)),
    updatedAt: Math.trunc(Number(row.updated_at ?? 0)),
    requestId: String(row.request_id),
    attemptNo: Math.max(1, Math.trunc(Number(row.attempt_no ?? 1))),
    channelId: String(row.channel_id),
    requestModel: String(row.request_model ?? ''),
    upstreamModel: String(row.upstream_model ?? ''),
    stream: Number(row.stream ?? 0) === 1,
    upstreamRequestId: row.upstream_request_id
      ? String(row.upstream_request_id)
      : null,
    billingSource: String(row.billing_source) as ChannelBillingSource,
    costState: String(row.cost_state) as ChannelCostState,
    priceVersion: Math.max(1, Math.trunc(Number(row.price_version ?? 1))),
    inputTokens: Math.max(0, Math.trunc(Number(row.input_tokens ?? 0))),
    cacheReadTokens: Math.max(0, Math.trunc(Number(row.cache_read_tokens ?? 0))),
    cacheWriteTokens: Math.max(
      0,
      Math.trunc(Number(row.cache_write_tokens ?? 0)),
    ),
    outputTokens: Math.max(0, Math.trunc(Number(row.output_tokens ?? 0))),
    upstreamUnit: String(row.upstream_unit ?? 'USD'),
    upstreamRawCost:
      row.upstream_raw_cost !== null && row.upstream_raw_cost !== undefined
        ? Number(row.upstream_raw_cost)
        : null,
    purchaseFxCnyPerUnit: Number(row.purchase_fx_cny_per_unit ?? 7.2),
    standardizedCostMicroCny:
      row.standardized_cost_micro_cny !== null &&
      row.standardized_cost_micro_cny !== undefined
        ? Math.trunc(Number(row.standardized_cost_micro_cny))
        : null,
    saleMultiplier: Number(row.sale_multiplier ?? 1),
    saleCreditsPerCny: Number(row.sale_credits_per_cny ?? 100),
    shadowSaleCreditsMicro: shadowMicro,
    shadowSaleCredits:
      shadowMicro !== null ? creditsMicroToCredits(shadowMicro) : null,
    legacyBilledMicroCny: Math.trunc(Number(row.legacy_billed_micro_cny ?? 0)),
    reconciledOnce: Number(row.reconciled_once ?? 0) === 1,
    lookupAttempts: Math.max(0, Math.trunc(Number(row.lookup_attempts ?? 0))),
    nextLookupAt:
      row.next_lookup_at !== null && row.next_lookup_at !== undefined
        ? Math.trunc(Number(row.next_lookup_at))
        : null,
    anomalyFlag:
      row.anomaly_flag === 'warn' ||
      row.anomaly_flag === 'throttle' ||
      row.anomaly_flag === 'pause'
        ? row.anomaly_flag
        : null,
    anomalyReason: String(row.anomaly_reason ?? ''),
    meta,
  };
}

function mapAnomalyRow(row: Record<string, unknown>): ChannelCostAnomalyRecord {
  return {
    id: String(row.id),
    createdAt: Math.trunc(Number(row.created_at ?? 0)),
    channelId: String(row.channel_id),
    requestId: row.request_id ? String(row.request_id) : null,
    upstreamModel: String(row.upstream_model ?? ''),
    baselineUnitCostMicroCny: Math.trunc(
      Number(row.baseline_unit_cost_micro_cny ?? 0),
    ),
    observedUnitCostMicroCny: Math.trunc(
      Number(row.observed_unit_cost_micro_cny ?? 0),
    ),
    changePct: Number(row.change_pct ?? 0),
    action: (row.action === 'pause' || row.action === 'throttle'
      ? row.action
      : 'warn') as ChannelCostAnomalyAction,
    reason: String(row.reason ?? ''),
  };
}

/**
 * Computes effective weighted token count so cost-change comparisons compare
 * apples-to-apples across cache hit ratios and input/output ratios.
 * Weighting: uncached input = 1, cache_read = 0.1, cache_write = 1.25, output = 4.
 */
export function computeWeightedComparableTokens(params: {
  inputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
}): number {
  const safeIn = Math.max(0, Math.trunc(params.inputTokens));
  const safeCacheRead = Math.min(safeIn, Math.max(0, Math.trunc(params.cacheReadTokens)));
  const safeCacheWrite = Math.min(
    safeIn - safeCacheRead,
    Math.max(0, Math.trunc(params.cacheWriteTokens)),
  );
  const uncachedIn = Math.max(0, safeIn - safeCacheRead - safeCacheWrite);
  const safeOut = Math.max(0, Math.trunc(params.outputTokens));
  return uncachedIn + safeCacheRead * 0.1 + safeCacheWrite * 1.25 + safeOut * 4;
}

export function loadChannelCostConfigFromDb(
  db: FlashDatabase,
  channelId: string,
): { config: NormalizedChannelCostConfig; status: string } {
  const settings = db.getSystemSettings();
  const row = toPlainObject(
    db.raw
      .prepare(
        'SELECT cost_billing_config_json, cost_billing_status FROM channels WHERE id = ? LIMIT 1',
      )
      .get(channelId) as
      | { cost_billing_config_json?: string; cost_billing_status?: string }
      | undefined,
  );
  let rawCfg: ChannelCostBillingConfig = {};
  if (row?.cost_billing_config_json) {
    try {
      const parsed = JSON.parse(row.cost_billing_config_json) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        rawCfg = parsed as ChannelCostBillingConfig;
      }
    } catch {
      rawCfg = {};
    }
  }
  return {
    config: normalizeChannelCostConfig(
      rawCfg,
      settings.credits.upstreamUsdToCnyRate ?? settings.relayQuota.usdToCnyRate,
    ),
    status: String(row?.cost_billing_status ?? 'unconfigured'),
  };
}

export function saveChannelCostConfig(
  db: FlashDatabase,
  channelId: string,
  patch: ChannelCostBillingConfig,
): NormalizedChannelCostConfig {
  const { config: prev } = loadChannelCostConfigFromDb(db, channelId);
  const settings = db.getSystemSettings();
  const merged: ChannelCostBillingConfig = {
    ...prev,
    ...patch,
    priceVersion: (prev.priceVersion ?? 1) + 1,
  };
  const normalized = normalizeChannelCostConfig(
    merged,
    settings.credits.upstreamUsdToCnyRate ?? settings.relayQuota.usdToCnyRate,
  );
  const hasReliableSource =
    normalized.independentPricing ||
    normalized.syncedPriceTable.length > 0 ||
    normalized.manualBasePrices.length > 0 ||
    normalized.detectedCapabilities.some((c) => c !== 'unpriced') ||
    (normalized.preferredSource !== null &&
      normalized.preferredSource !== 'unpriced');
  const nextStatus = hasReliableSource ? 'priced' : 'unpriced';

  db.raw
    .prepare(
      `UPDATE channels
       SET cost_billing_config_json = ?,
           cost_billing_status = ?,
           updated_at = ?
       WHERE id = ?`,
    )
    .run(JSON.stringify(normalized), nextStatus, Date.now(), channelId);

  return normalized;
}

/**
 * Evaluates whether a newly confirmed record represents an abnormal price spike
 * compared against recent confirmed baseline records for the same
 * `(channelId, upstreamModel, upstreamUnit)` with comparable cache/output weighting.
 */
export function evaluateAndApplyCostAnomaly(params: {
  db: FlashDatabase;
  channelId: string;
  requestId: string;
  upstreamModel: string;
  upstreamUnit: string;
  standardizedCostMicroCny: number;
  inputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
  config: NormalizedChannelCostConfig;
  now?: number;
}): {
  action: ChannelCostAnomalyAction | null;
  changePct: number;
  reason: string;
  anomaly: ChannelCostAnomalyRecord | null;
} {
  const { db, channelId, upstreamModel, upstreamUnit, config } = params;
  const now = Math.floor(params.now ?? Date.now());
  const observedWeight = computeWeightedComparableTokens(params);
  if (observedWeight < 100 || params.standardizedCostMicroCny <= 0) {
    return { action: null, changePct: 0, reason: '', anomaly: null };
  }

  // Load recent confirmed baseline records for same channel + model + unit (excluding current request)
  const historyRows = toPlainArray(
    db.raw
      .prepare(
        `SELECT standardized_cost_micro_cny, input_tokens, cache_read_tokens,
                cache_write_tokens, output_tokens
         FROM channel_cost_records
         WHERE channel_id = ?
           AND upstream_model = ?
           AND upstream_unit = ?
           AND cost_state = 'confirmed'
           AND standardized_cost_micro_cny > 0
           AND request_id <> ?
         ORDER BY created_at DESC
         LIMIT 20`,
      )
      .all(channelId, upstreamModel, upstreamUnit, params.requestId) as Array<{
      standardized_cost_micro_cny: number;
      input_tokens: number;
      cache_read_tokens: number;
      cache_write_tokens: number;
      output_tokens: number;
    }>,
  );

  if (historyRows.length < 3) {
    return { action: null, changePct: 0, reason: '', anomaly: null };
  }

  let totalCost = 0;
  let totalWeight = 0;
  for (const r of historyRows) {
    const w = computeWeightedComparableTokens({
      inputTokens: Number(r.input_tokens ?? 0),
      cacheReadTokens: Number(r.cache_read_tokens ?? 0),
      cacheWriteTokens: Number(r.cache_write_tokens ?? 0),
      outputTokens: Number(r.output_tokens ?? 0),
    });
    if (w > 0) {
      totalCost += Number(r.standardized_cost_micro_cny ?? 0);
      totalWeight += w;
    }
  }
  if (totalWeight <= 0 || totalCost <= 0) {
    return { action: null, changePct: 0, reason: '', anomaly: null };
  }

  // Micro-CNY per 1M weighted tokens
  const baselineUnitMicro = Math.round((totalCost / totalWeight) * 1_000_000);
  const observedUnitMicro = Math.round(
    (params.standardizedCostMicroCny / observedWeight) * 1_000_000,
  );
  if (baselineUnitMicro <= 0) {
    return { action: null, changePct: 0, reason: '', anomaly: null };
  }

  const changePct =
    Math.round(((observedUnitMicro - baselineUnitMicro) / baselineUnitMicro) * 10_000) /
    100;

  let action: ChannelCostAnomalyAction | null = null;
  if (changePct >= config.anomalyPausePct) {
    action = 'pause';
  } else if (changePct >= config.anomalyThrottlePct) {
    action = 'throttle';
  } else if (changePct >= config.anomalyWarnPct) {
    action = 'warn';
  }

  if (!action) {
    return { action: null, changePct, reason: '', anomaly: null };
  }

  const reason = `同模型 ${upstreamModel}（${upstreamUnit}）单位标准化成本较基线飙升 +${changePct.toFixed(1)}%（基线 ${baselineUnitMicro} -> 当前 ${observedUnitMicro} 微元/1M加权Token），触发 ${action}`;
  const anomalyId = `cca_${crypto.randomBytes(6).toString('hex')}`;
  db.raw
    .prepare(
      `INSERT INTO channel_cost_anomalies (
        id, created_at, channel_id, request_id, upstream_model,
        baseline_unit_cost_micro_cny, observed_unit_cost_micro_cny,
        change_pct, action, reason
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      anomalyId,
      now,
      channelId,
      params.requestId,
      upstreamModel,
      baselineUnitMicro,
      observedUnitMicro,
      changePct,
      action,
      reason,
    );

  if (action === 'throttle') {
    db.raw
      .prepare(
        `UPDATE channels SET cost_billing_status = 'throttled', updated_at = ? WHERE id = ?`,
      )
      .run(now, channelId);
  } else if (action === 'pause') {
    db.raw
      .prepare(
        `UPDATE channels
         SET cost_billing_status = 'paused_anomaly', enabled = 0, updated_at = ?
         WHERE id = ?`,
      )
      .run(now, channelId);
  }

  const saved = toPlainObject(
    db.raw
      .prepare('SELECT * FROM channel_cost_anomalies WHERE id = ? LIMIT 1')
      .get(anomalyId) as Record<string, unknown> | undefined,
  );
  return {
    action,
    changePct,
    reason,
    anomaly: saved ? mapAnomalyRow(saved) : null,
  };
}

/**
 * Non-blocking M3 shadow billing recorder. Persists per-attempt cost & shadow
 * selling credit estimates WITHOUT touching user wallets or `ledger_entries`.
 */
export function recordAttemptShadowCost(params: {
  db: FlashDatabase;
  requestId: string;
  attemptNo: number;
  channel: Pick<ChannelRecord, 'id' | 'sourceType'>;
  requestModel: string;
  upstreamModel: string;
  stream: boolean;
  inputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
  responseHeaders?: Headers | Record<string, string | undefined> | null;
  responseBody?: Record<string, unknown> | null;
  legacyBilledMicroCny?: number;
  streamInterruptedWithoutUsage?: boolean;
  now?: number;
}): ChannelCostRecord | null {
  try {
    const now = Math.floor(params.now ?? Date.now());
    const settings = params.db.getSystemSettings();
    const { config } = loadChannelCostConfigFromDb(params.db, params.channel.id);
    const signal = extractUpstreamCostFromResponse({
      responseHeaders: params.responseHeaders,
      responseBody: params.responseBody,
      defaultUnit: config.purchaseUnitName,
    });
    const calc = computeShadowChannelCost({
      config,
      sourceType: params.channel.sourceType,
      requestModel: params.requestModel,
      upstreamModel: params.upstreamModel,
      inputTokens: params.inputTokens,
      cacheReadTokens: params.cacheReadTokens,
      cacheWriteTokens: params.cacheWriteTokens,
      outputTokens: params.outputTokens,
      signal,
      saleCreditsPerCny: settings.credits.saleCreditsPerCny,
      roundingMode: settings.credits.roundingMode,
      streamInterruptedWithoutUsage: params.streamInterruptedWithoutUsage,
    });

    let anomalyFlag: ChannelCostAnomalyAction | null = null;
    let anomalyReason = '';
    if (
      calc.costState === 'confirmed' &&
      calc.standardizedCostMicroCny !== null &&
      calc.standardizedCostMicroCny > 0
    ) {
      const anom = evaluateAndApplyCostAnomaly({
        db: params.db,
        channelId: params.channel.id,
        requestId: params.requestId,
        upstreamModel: params.upstreamModel,
        upstreamUnit: calc.upstreamUnit,
        standardizedCostMicroCny: calc.standardizedCostMicroCny,
        inputTokens: params.inputTokens,
        cacheReadTokens: params.cacheReadTokens,
        cacheWriteTokens: params.cacheWriteTokens,
        outputTokens: params.outputTokens,
        config,
        now,
      });
      anomalyFlag = anom.action;
      anomalyReason = anom.reason;
    }

    const id = `ccr_${crypto.randomBytes(6).toString('hex')}`;
    const reconciledOnce =
      calc.costState === 'confirmed' || calc.costState === 'confirmed_zero'
        ? 1
        : 0;
    const nextLookupAt =
      calc.costState === 'pending_lookup' ? now + 3_000 : null;

    params.db.raw
      .prepare(
        `INSERT OR IGNORE INTO channel_cost_records (
          id, created_at, updated_at, request_id, attempt_no, channel_id,
          request_model, upstream_model, stream, upstream_request_id,
          billing_source, cost_state, price_version,
          input_tokens, cache_read_tokens, cache_write_tokens, output_tokens,
          upstream_unit, upstream_raw_cost, purchase_fx_cny_per_unit,
          standardized_cost_micro_cny, sale_multiplier, sale_credits_per_cny,
          shadow_sale_credits_micro, legacy_billed_micro_cny,
          reconciled_once, lookup_attempts, next_lookup_at,
          anomaly_flag, anomaly_reason, meta_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?)`,
      )
      .run(
        id,
        now,
        now,
        params.requestId,
        Math.max(1, Math.trunc(params.attemptNo)),
        params.channel.id,
        params.requestModel,
        params.upstreamModel,
        params.stream ? 1 : 0,
        signal.upstreamRequestId,
        calc.billingSource,
        calc.costState,
        config.priceVersion,
        Math.max(0, Math.trunc(params.inputTokens)),
        Math.max(0, Math.trunc(params.cacheReadTokens)),
        Math.max(0, Math.trunc(params.cacheWriteTokens)),
        Math.max(0, Math.trunc(params.outputTokens)),
        calc.upstreamUnit,
        calc.upstreamRawCost,
        calc.purchaseFxCnyPerUnit,
        calc.standardizedCostMicroCny,
        calc.saleMultiplier,
        calc.saleCreditsPerCny,
        calc.shadowSaleCreditsMicro,
        Math.max(0, Math.trunc(params.legacyBilledMicroCny ?? 0)),
        reconciledOnce,
        nextLookupAt,
        anomalyFlag,
        anomalyReason,
        JSON.stringify({
          canAutoSell: calc.canAutoSell,
          sourceType: params.channel.sourceType,
          streamInterruptedWithoutUsage: Boolean(
            params.streamInterruptedWithoutUsage,
          ),
        }),
      );

    const row = toPlainObject(
      params.db.raw
        .prepare(
          'SELECT * FROM channel_cost_records WHERE request_id = ? AND attempt_no = ? LIMIT 1',
        )
        .get(params.requestId, Math.max(1, Math.trunc(params.attemptNo))) as
        | Record<string, unknown>
        | undefined,
    );
    return row ? mapCostRow(row) : null;
  } catch {
    // Shadow recording MUST NEVER disrupt or block inference requests
    return null;
  }
}

/**
 * Applies a late-arriving upstream bill result (e.g. from OpenRouter `/generation`
 * or New-API `/api/log/self`) atomically with `reconciled_once = 0` CAS guard so
 * duplicate bill callbacks/polls are reconciled AT MOST ONCE.
 */
export function applyUpstreamBillResult(
  db: FlashDatabase,
  params: {
    requestId: string;
    attemptNo?: number;
    upstreamRawCost: number | null;
    upstreamUnit?: string;
    now?: number;
  },
): { applied: boolean; duplicate: boolean; record: ChannelCostRecord | null } {
  const now = Math.floor(params.now ?? Date.now());
  const attemptNo = Math.max(1, Math.trunc(params.attemptNo ?? 1));
  const row = toPlainObject(
    db.raw
      .prepare(
        'SELECT * FROM channel_cost_records WHERE request_id = ? AND attempt_no = ? LIMIT 1',
      )
      .get(params.requestId, attemptNo) as Record<string, unknown> | undefined,
  );
  if (!row) {
    return { applied: false, duplicate: false, record: null };
  }
  const existing = mapCostRow(row);
  if (existing.reconciledOnce) {
    return { applied: false, duplicate: true, record: existing };
  }

  if (params.upstreamRawCost === null || !Number.isFinite(params.upstreamRawCost)) {
    const nextAttempts = existing.lookupAttempts + 1;
    const backoffMs = Math.min(300_000, 5_000 * Math.pow(2, nextAttempts - 1));
    const giveUp = nextAttempts >= 5;
    db.raw
      .prepare(
        `UPDATE channel_cost_records
         SET lookup_attempts = ?,
             cost_state = ?,
             next_lookup_at = ?,
             updated_at = ?
         WHERE id = ? AND reconciled_once = 0`,
      )
      .run(
        nextAttempts,
        giveUp ? 'undetermined' : 'pending_lookup',
        giveUp ? null : now + backoffMs,
        now,
        existing.id,
      );
    const updatedRow = toPlainObject(
      db.raw
        .prepare('SELECT * FROM channel_cost_records WHERE id = ? LIMIT 1')
        .get(existing.id) as Record<string, unknown> | undefined,
    );
    return {
      applied: false,
      duplicate: false,
      record: updatedRow ? mapCostRow(updatedRow) : existing,
    };
  }

  const unit = (params.upstreamUnit ?? existing.upstreamUnit).toUpperCase();
  const { config } = loadChannelCostConfigFromDb(db, existing.channelId);
  const fx = unit === 'CNY' ? 1 : existing.purchaseFxCnyPerUnit;
  const rawCost = Math.max(0, params.upstreamRawCost);
  const standardizedMicro = Math.max(0, Math.round(rawCost * fx * 1_000_000));
  const markedUpMicro = Math.max(
    0,
    Math.round(standardizedMicro * existing.saleMultiplier),
  );
  const saleConv = cnyMicroToCreditsMicroWithTail(
    markedUpMicro,
    creditsPerCnyToMicro(existing.saleCreditsPerCny),
    db.getSystemSettings().credits.roundingMode,
  );
  const nextState: ChannelCostState =
    rawCost === 0 ? 'confirmed_zero' : 'confirmed';

  let anomalyFlag: ChannelCostAnomalyAction | null = null;
  let anomalyReason = '';
  if (nextState === 'confirmed' && standardizedMicro > 0) {
    const anom = evaluateAndApplyCostAnomaly({
      db,
      channelId: existing.channelId,
      requestId: existing.requestId,
      upstreamModel: existing.upstreamModel,
      upstreamUnit: unit,
      standardizedCostMicroCny: standardizedMicro,
      inputTokens: existing.inputTokens,
      cacheReadTokens: existing.cacheReadTokens,
      cacheWriteTokens: existing.cacheWriteTokens,
      outputTokens: existing.outputTokens,
      config,
      now,
    });
    anomalyFlag = anom.action;
    anomalyReason = anom.reason;
  }

  const res = db.raw
    .prepare(
      `UPDATE channel_cost_records
       SET cost_state = ?,
           upstream_unit = ?,
           upstream_raw_cost = ?,
           standardized_cost_micro_cny = ?,
           shadow_sale_credits_micro = ?,
           reconciled_once = 1,
           lookup_attempts = lookup_attempts + 1,
           next_lookup_at = NULL,
           anomaly_flag = COALESCE(?, anomaly_flag),
           anomaly_reason = CASE WHEN ? <> '' THEN ? ELSE anomaly_reason END,
           updated_at = ?
       WHERE id = ? AND reconciled_once = 0`,
    )
    .run(
      nextState,
      unit,
      rawCost,
      standardizedMicro,
      saleConv.creditsMicro,
      anomalyFlag,
      anomalyReason,
      anomalyReason,
      now,
      existing.id,
    );

  const updatedRow = toPlainObject(
    db.raw
      .prepare('SELECT * FROM channel_cost_records WHERE id = ? LIMIT 1')
      .get(existing.id) as Record<string, unknown> | undefined,
  );
  if (Number(res.changes) !== 1) {
    return {
      applied: false,
      duplicate: true,
      record: updatedRow ? mapCostRow(updatedRow) : existing,
    };
  }
  try {
    reconcileLateBillAgainstSnapshot(db, {
      requestId: existing.requestId,
      confirmedSaleCreditsMicro: saleConv.creditsMicro,
      now,
    });
  } catch {
    // Keep M3 late-bill reconciliation isolated if snapshot table not used
  }
  return {
    applied: true,
    duplicate: false,
    record: updatedRow ? mapCostRow(updatedRow) : existing,
  };
}

/**
 * Queries persisted `pending_lookup` records whose `next_lookup_at <= now` and
 * reconciles them against the channel's configured async lookup endpoint
 * (OpenRouter `/api/v1/generation?id=...` or New-API `/api/log/self?keyword=...`).
 */
export async function reconcilePendingCostLookups(params: {
  db: FlashDatabase;
  resolveChannelCredentials: (
    channelId: string,
  ) => { baseUrl: string; apiKey: string } | null;
  fetchImpl?: typeof fetch;
  limit?: number;
  now?: number;
}): Promise<{ checked: number; reconciled: number; stillPending: number }> {
  const now = Math.floor(params.now ?? Date.now());
  const limit = Math.max(1, Math.min(100, Math.floor(params.limit ?? 30)));
  const fetchFn = params.fetchImpl ?? fetch;

  const pendingRows = toPlainArray(
    params.db.raw
      .prepare(
        `SELECT * FROM channel_cost_records
         WHERE cost_state = 'pending_lookup'
           AND reconciled_once = 0
           AND upstream_request_id IS NOT NULL
           AND (next_lookup_at IS NULL OR next_lookup_at <= ?)
         ORDER BY created_at ASC
         LIMIT ?`,
      )
      .all(now, limit) as Array<Record<string, unknown>>,
  ).map(mapCostRow);

  let reconciled = 0;
  let stillPending = 0;

  for (const rec of pendingRows) {
    const creds = params.resolveChannelCredentials(rec.channelId);
    const { config } = loadChannelCostConfigFromDb(params.db, rec.channelId);
    if (!creds || !config.asyncLookupPath || !rec.upstreamRequestId) {
      stillPending += 1;
      continue;
    }
    const rootBase = creds.baseUrl.replace(/\/+$/, '').replace(/\/v1$/i, '');
    const pathStr = config.asyncLookupPath.replace(
      '{id}',
      encodeURIComponent(rec.upstreamRequestId),
    );
    const url = pathStr.startsWith('http://') || pathStr.startsWith('https://')
      ? pathStr
      : `${rootBase}${pathStr.startsWith('/') ? '' : '/'}${pathStr}`;

    let rawCost: number | null = null;
    let unit = rec.upstreamUnit;
    try {
      const resp = await fetchFn(url, {
        method: 'GET',
        headers: {
          Accept: 'application/json',
          ...(creds.apiKey ? { Authorization: `Bearer ${creds.apiKey}` } : {}),
        },
        signal: AbortSignal.timeout(5_000),
      });
      if (resp.ok) {
        const json = (await resp.json()) as Record<string, unknown>;
        const data = json.data;
        if (data && typeof data === 'object' && !Array.isArray(data)) {
          const obj = data as Record<string, unknown>;
          const totalCost = obj.total_cost ?? obj.cost;
          if (typeof totalCost === 'number' && Number.isFinite(totalCost) && totalCost >= 0) {
            rawCost = totalCost;
            unit = 'USD';
          }
        } else if (Array.isArray(data) && data.length > 0) {
          // New-API `/api/log/self?keyword={id}` returns an array of log entries
          const first = data[0] as Record<string, unknown>;
          const quota = first.quota ?? first.cost_quota;
          if (typeof quota === 'number' && Number.isFinite(quota) && quota >= 0) {
            rawCost = quota;
            unit = 'QUOTA_UNIT';
          }
        }
      }
    } catch {
      rawCost = null;
    }

    const res = applyUpstreamBillResult(params.db, {
      requestId: rec.requestId,
      attemptNo: rec.attemptNo,
      upstreamRawCost: rawCost,
      upstreamUnit: unit,
      now,
    });
    if (res.applied) reconciled += 1;
    else stillPending += 1;
  }

  return { checked: pendingRows.length, reconciled, stillPending };
}

export function listChannelCostRecords(
  db: FlashDatabase,
  opts?: { channelId?: string; costState?: ChannelCostState; limit?: number },
): ChannelCostRecord[] {
  const where: string[] = [];
  const args: Array<string | number> = [];
  if (opts?.channelId) {
    where.push('channel_id = ?');
    args.push(opts.channelId);
  }
  if (opts?.costState) {
    where.push('cost_state = ?');
    args.push(opts.costState);
  }
  const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
  const limit = Math.max(1, Math.min(200, Math.floor(opts?.limit ?? 50)));
  const rows = toPlainArray(
    db.raw
      .prepare(
        `SELECT * FROM channel_cost_records ${whereSql}
         ORDER BY created_at DESC, rowid DESC LIMIT ?`,
      )
      .all(...args, limit) as Array<Record<string, unknown>>,
  );
  return rows.map(mapCostRow);
}

export function listChannelCostAnomalies(
  db: FlashDatabase,
  opts?: { channelId?: string; limit?: number },
): ChannelCostAnomalyRecord[] {
  const limit = Math.max(1, Math.min(200, Math.floor(opts?.limit ?? 50)));
  const rows = toPlainArray(
    opts?.channelId
      ? (db.raw
          .prepare(
            `SELECT * FROM channel_cost_anomalies
             WHERE channel_id = ?
             ORDER BY created_at DESC LIMIT ?`,
          )
          .all(opts.channelId, limit) as Array<Record<string, unknown>>)
      : (db.raw
          .prepare(
            'SELECT * FROM channel_cost_anomalies ORDER BY created_at DESC LIMIT ?',
          )
          .all(limit) as Array<Record<string, unknown>>),
  );
  return rows.map(mapAnomalyRow);
}

export interface CostReconciliationSummary {
  /** Standardized confirmed upstream purchase cost (micro-CNY). */
  purchaseCostMicroCny: number;
  /** Net cash received from paid payment orders minus settled refunds (micro-CNY). */
  cashTopupRevenueMicroCny: number;
  /** Shadow selling credit deduction total (integer credit-micros). */
  shadowSaleCreditsMicro: number;
  shadowSaleCredits: number;
  /** Legacy billed amount across the same shadow-recorded requests (micro-CNY). */
  legacyBilledMicroCny: number;
  /** Variable gross margin estimate (shadow sale CNY equivalent - confirmed purchase cost). */
  estimatedGrossProfitMicroCny: number;
  /** Separate bucket: fixed monthly cost of self-hosted / subscription channels (CNY). */
  fixedMonthlyCostCny: number;
  /** Separate bucket: general + scoped promo grants issued (micro-CNY). */
  promoGrantsTotalMicroCny: number;
  /** Separate bucket: active monthly plan quota cap total (micro-CNY). */
  monthlyPlanPoolMicroCny: number;
  /** Counts by state (confirmed, confirmed_zero, pending_lookup, undetermined, unpriced). */
  countsByState: Record<ChannelCostState, number>;
  /** Records whose cost cannot yet be attributed (pending_lookup + undetermined + unpriced). */
  unattributedCount: number;
  recentRecords: ChannelCostRecord[];
  recentAnomalies: ChannelCostAnomalyRecord[];
}

export function buildCostReconciliationSummary(
  db: FlashDatabase,
  opts?: { channelId?: string; limit?: number },
): CostReconciliationSummary {
  const whereSql = opts?.channelId ? 'WHERE channel_id = ?' : '';
  const whereArgs = opts?.channelId ? [opts.channelId] : [];

  const aggRow = db.raw
    .prepare(
      `SELECT
        COALESCE(SUM(CASE WHEN cost_state IN ('confirmed', 'confirmed_zero') THEN COALESCE(standardized_cost_micro_cny, 0) ELSE 0 END), 0) AS purchase_micro,
        COALESCE(SUM(CASE WHEN cost_state IN ('confirmed', 'confirmed_zero') THEN COALESCE(shadow_sale_credits_micro, 0) ELSE 0 END), 0) AS shadow_credits_micro,
        COALESCE(SUM(legacy_billed_micro_cny), 0) AS legacy_micro,
        COALESCE(SUM(CASE WHEN cost_state = 'confirmed' THEN 1 ELSE 0 END), 0) AS cnt_confirmed,
        COALESCE(SUM(CASE WHEN cost_state = 'confirmed_zero' THEN 1 ELSE 0 END), 0) AS cnt_zero,
        COALESCE(SUM(CASE WHEN cost_state = 'pending_lookup' THEN 1 ELSE 0 END), 0) AS cnt_pending,
        COALESCE(SUM(CASE WHEN cost_state = 'undetermined' THEN 1 ELSE 0 END), 0) AS cnt_undetermined,
        COALESCE(SUM(CASE WHEN cost_state = 'unpriced' THEN 1 ELSE 0 END), 0) AS cnt_unpriced
       FROM channel_cost_records ${whereSql}`,
    )
    .get(...whereArgs) as Record<string, number> | undefined;

  const purchaseCostMicroCny = Math.trunc(Number(aggRow?.purchase_micro ?? 0));
  const shadowSaleCreditsMicro = Math.trunc(
    Number(aggRow?.shadow_credits_micro ?? 0),
  );
  const legacyBilledMicroCny = Math.trunc(Number(aggRow?.legacy_micro ?? 0));

  const countsByState: Record<ChannelCostState, number> = {
    confirmed: Math.trunc(Number(aggRow?.cnt_confirmed ?? 0)),
    confirmed_zero: Math.trunc(Number(aggRow?.cnt_zero ?? 0)),
    pending_lookup: Math.trunc(Number(aggRow?.cnt_pending ?? 0)),
    undetermined: Math.trunc(Number(aggRow?.cnt_undetermined ?? 0)),
    unpriced: Math.trunc(Number(aggRow?.cnt_unpriced ?? 0)),
  };

  // Net cash received (separate from credit deductions!)
  let cashTopupRevenueMicroCny = 0;
  try {
    const payRow = db.raw
      .prepare(
        `SELECT COALESCE(SUM(paid_amount_micro_cny), 0) AS paid
         FROM payment_orders WHERE status IN ('paid', 'refunded', 'disputed')`,
      )
      .get() as { paid?: number } | undefined;
    const refRow = db.raw
      .prepare(
        `SELECT COALESCE(SUM(refund_micro_cny), 0) AS ref
         FROM payment_refunds WHERE status = 'settled'`,
      )
      .get() as { ref?: number } | undefined;
    cashTopupRevenueMicroCny =
      Math.trunc(Number(payRow?.paid ?? 0)) -
      Math.trunc(Number(refRow?.ref ?? 0));
  } catch {
    cashTopupRevenueMicroCny = 0;
  }

  // Fixed monthly costs (separate bucket)
  let fixedMonthlyCostCny = 0;
  const chRows = toPlainArray(
    db.raw
      .prepare('SELECT cost_billing_config_json FROM channels')
      .all() as Array<{ cost_billing_config_json?: string }>,
  );
  for (const r of chRows) {
    try {
      const cfg = JSON.parse(String(r.cost_billing_config_json ?? '{}')) as {
        fixedMonthlyCostCny?: unknown;
      };
      if (
        typeof cfg.fixedMonthlyCostCny === 'number' &&
        Number.isFinite(cfg.fixedMonthlyCostCny) &&
        cfg.fixedMonthlyCostCny > 0
      ) {
        fixedMonthlyCostCny += cfg.fixedMonthlyCostCny;
      }
    } catch {
      // ignore
    }
  }

  // Promo grants (separate bucket: general promo + scoped promo)
  let promoGrantsTotalMicroCny = 0;
  try {
    const mPromo = db.raw
      .prepare('SELECT COALESCE(SUM(ROUND(promo_credit_cny * 1000000)), 0) AS s FROM members')
      .get() as { s?: number } | undefined;
    const sPromo = db.raw
      .prepare('SELECT COALESCE(SUM(total_micro_cny), 0) AS s FROM scoped_promo_grants')
      .get() as { s?: number } | undefined;
    promoGrantsTotalMicroCny =
      Math.trunc(Number(mPromo?.s ?? 0)) + Math.trunc(Number(sPromo?.s ?? 0));
  } catch {
    promoGrantsTotalMicroCny = 0;
  }

  // Active monthly plan quota pool (separate bucket)
  let monthlyPlanPoolMicroCny = 0;
  try {
    const planRow = db.raw
      .prepare(
        `SELECT COALESCE(SUM(p.monthly_limit_micro_cny), 0) AS s
         FROM user_subscriptions s
         INNER JOIN subscription_plans p ON p.code = s.plan_code
         WHERE s.status = 'active'`,
      )
      .get() as { s?: number } | undefined;
    monthlyPlanPoolMicroCny = Math.trunc(Number(planRow?.s ?? 0));
  } catch {
    monthlyPlanPoolMicroCny = 0;
  }

  const saleRate = db.getSystemSettings().credits.saleCreditsPerCny || 100;
  const shadowSaleEquivalentMicroCny = Math.round(
    (shadowSaleCreditsMicro * 100) / saleRate,
  );
  const estimatedGrossProfitMicroCny =
    shadowSaleEquivalentMicroCny - purchaseCostMicroCny;

  return {
    purchaseCostMicroCny,
    cashTopupRevenueMicroCny,
    shadowSaleCreditsMicro,
    shadowSaleCredits: creditsMicroToCredits(shadowSaleCreditsMicro),
    legacyBilledMicroCny,
    estimatedGrossProfitMicroCny,
    fixedMonthlyCostCny: Math.round(fixedMonthlyCostCny * 100) / 100,
    promoGrantsTotalMicroCny,
    monthlyPlanPoolMicroCny,
    countsByState,
    unattributedCount:
      countsByState.pending_lookup +
      countsByState.undetermined +
      countsByState.unpriced,
    recentRecords: listChannelCostRecords(db, opts),
    recentAnomalies: listChannelCostAnomalies(db, opts),
  };
}
