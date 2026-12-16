import crypto from 'node:crypto';
import type { ChannelRecord } from '../../db/repositories.js';
import { toPlainArray, toPlainObject, type FlashDatabase } from '../../db/sqlite.js';
import { shouldAllowPrivateNetworkForChannel } from '../ssrf.js';
import { buildUpstreamHeaders, buildUpstreamUrl } from '../upstream.js';
import { readResponseTextLimited, upstreamRequest } from '../upstream-fetch.js';
import {
  recordRawQuotaObservation,
  resolveChannelPoolIdentity,
} from './estimator.js';

export type CalibrationBudgetUnit = 'tokens' | 'credits' | 'requests' | 'units';

export type CalibrationJobStatus =
  | 'pending_confirmation'
  | 'running'
  | 'completed'
  | 'cancelled'
  | 'stopped_budget'
  | 'stopped_stale_reading'
  | 'stopped_error'
  | 'pending_reconcile';

export interface CalibrationPreviewInput {
  channelId: string;
  model: string;
  budgetUnit: string;
  budgetLimit: number;
  perRequestUpperBound?: number | null;
  maxRequests: number;
  maxTokensPerRequest: number;
}

export interface CalibrationPreviewResult {
  canRunHardCapped: boolean;
  reason: string;
  channelId: string;
  poolKey: string;
  model: string;
  budgetUnit: string;
  budgetLimit: number;
  perRequestUpperBound: number;
  maxRequests: number;
  maxTokensPerRequest: number;
  estimatedMaxSpend: number;
  maxExecutableRequestsByBudget: number;
  activePoolJobId: string | null;
}

export interface CalibrationJobRecord {
  id: string;
  createdAt: number;
  updatedAt: number;
  channelId: string;
  poolKey: string;
  model: string;
  actorUserId: string | null;
  idempotencyKey: string | null;
  confirmed: boolean;
  budgetUnit: CalibrationBudgetUnit;
  budgetLimit: number;
  perRequestUpperBound: number;
  budgetSpent: number;
  budgetReserved: number;
  remainingBudget: number;
  maxRequests: number;
  maxTokensPerRequest: number;
  completedRequests: number;
  staleReadingCount: number;
  status: CalibrationJobStatus;
  stopReason: string;
  operatorCostMicroCny: number;
  totalTokens: number;
}

export interface CalibrationAttemptRecord {
  id: string;
  jobId: string;
  attemptNo: number;
  createdAt: number;
  updatedAt: number;
  reservedUnits: number;
  actualUnits: number | null;
  inputTokens: number;
  outputTokens: number;
  operatorCostMicroCny: number;
  readingDeltaPct: number | null;
  status: 'pending' | 'succeeded' | 'failed' | 'cancelled';
  errorSummary: string;
}

export interface CalibrationProbeOutput {
  ok: boolean;
  actualUnits: number;
  inputTokens: number;
  outputTokens: number;
  operatorCostMicroCny: number;
  /** Optional updated percentage reading observed after this probe (null if unreadable). */
  observedUsedPct?: number | null;
  error?: string;
}

const ENFORCEABLE_BUDGET_UNITS = new Set<CalibrationBudgetUnit>([
  'tokens',
  'credits',
  'requests',
  'units',
]);

function mapJobRow(row: Record<string, unknown>): CalibrationJobRecord {
  const budgetLimit = Number(row.budget_limit ?? 0);
  const budgetSpent = Number(row.budget_spent ?? 0);
  const budgetReserved = Number(row.budget_reserved ?? 0);
  return {
    id: String(row.id),
    createdAt: Math.trunc(Number(row.created_at ?? 0)),
    updatedAt: Math.trunc(Number(row.updated_at ?? 0)),
    channelId: String(row.channel_id),
    poolKey: String(row.pool_key),
    model: String(row.model),
    actorUserId: row.actor_user_id ? String(row.actor_user_id) : null,
    idempotencyKey: row.idempotency_key ? String(row.idempotency_key) : null,
    confirmed: Number(row.confirmed ?? 0) === 1,
    budgetUnit: String(row.budget_unit) as CalibrationBudgetUnit,
    budgetLimit,
    perRequestUpperBound: Number(row.per_request_upper_bound ?? 0),
    budgetSpent,
    budgetReserved,
    remainingBudget: Math.max(0, budgetLimit - budgetSpent - budgetReserved),
    maxRequests: Math.trunc(Number(row.max_requests ?? 0)),
    maxTokensPerRequest: Math.trunc(Number(row.max_tokens_per_request ?? 0)),
    completedRequests: Math.trunc(Number(row.completed_requests ?? 0)),
    staleReadingCount: Math.trunc(Number(row.stale_reading_count ?? 0)),
    status: String(row.status) as CalibrationJobStatus,
    stopReason: String(row.stop_reason ?? ''),
    operatorCostMicroCny: Math.trunc(Number(row.operator_cost_micro_cny ?? 0)),
    totalTokens: Math.trunc(Number(row.total_tokens ?? 0)),
  };
}

function mapAttemptRow(row: Record<string, unknown>): CalibrationAttemptRecord {
  return {
    id: String(row.id),
    jobId: String(row.job_id),
    attemptNo: Math.trunc(Number(row.attempt_no ?? 1)),
    createdAt: Math.trunc(Number(row.created_at ?? 0)),
    updatedAt: Math.trunc(Number(row.updated_at ?? 0)),
    reservedUnits: Number(row.reserved_units ?? 0),
    actualUnits:
      row.actual_units !== null && row.actual_units !== undefined
        ? Number(row.actual_units)
        : null,
    inputTokens: Math.trunc(Number(row.input_tokens ?? 0)),
    outputTokens: Math.trunc(Number(row.output_tokens ?? 0)),
    operatorCostMicroCny: Math.trunc(Number(row.operator_cost_micro_cny ?? 0)),
    readingDeltaPct:
      row.reading_delta_pct !== null && row.reading_delta_pct !== undefined
        ? Number(row.reading_delta_pct)
        : null,
    status: String(row.status) as CalibrationAttemptRecord['status'],
    errorSummary: String(row.error_summary ?? ''),
  };
}

export function getCalibrationJob(
  db: FlashDatabase,
  jobId: string,
): CalibrationJobRecord | null {
  const row = toPlainObject(
    db.raw
      .prepare('SELECT * FROM channel_calibration_jobs WHERE id = ? LIMIT 1')
      .get(jobId.trim()) as Record<string, unknown> | undefined,
  );
  return row ? mapJobRow(row) : null;
}

export function listCalibrationJobs(
  db: FlashDatabase,
  channelId?: string,
  limit = 20,
): CalibrationJobRecord[] {
  const safeLimit = Math.max(1, Math.min(100, Math.floor(limit)));
  const rows = toPlainArray(
    channelId
      ? (db.raw
          .prepare(
            `SELECT * FROM channel_calibration_jobs
             WHERE channel_id = ?
             ORDER BY created_at DESC LIMIT ?`,
          )
          .all(channelId.trim(), safeLimit) as Array<Record<string, unknown>>)
      : (db.raw
          .prepare(
            `SELECT * FROM channel_calibration_jobs
             ORDER BY created_at DESC LIMIT ?`,
          )
          .all(safeLimit) as Array<Record<string, unknown>>),
  );
  return rows.map(mapJobRow);
}

export function listCalibrationAttempts(
  db: FlashDatabase,
  jobId: string,
): CalibrationAttemptRecord[] {
  const rows = toPlainArray(
    db.raw
      .prepare(
        `SELECT * FROM channel_calibration_attempts
         WHERE job_id = ?
         ORDER BY attempt_no ASC`,
      )
      .all(jobId.trim()) as Array<Record<string, unknown>>,
  );
  return rows.map(mapAttemptRow);
}

export function findActiveCalibrationJobForPool(
  db: FlashDatabase,
  poolKey: string,
): CalibrationJobRecord | null {
  const row = toPlainObject(
    db.raw
      .prepare(
        `SELECT * FROM channel_calibration_jobs
         WHERE pool_key = ?
           AND status IN ('running', 'pending_reconcile')
         ORDER BY created_at DESC
         LIMIT 1`,
      )
      .get(poolKey.trim()) as Record<string, unknown> | undefined,
  );
  return row ? mapJobRow(row) : null;
}

/**
 * Evaluates whether a requested calibration plan has an enforceable hard budget
 * cap. Refuses percentage-based hard caps or unbounded single-request costs so
 * natural sampling is preserved instead of promising an unenforceable limit.
 */
export function previewCalibrationPlan(
  db: FlashDatabase,
  input: CalibrationPreviewInput,
): CalibrationPreviewResult {
  const poolIdentity = resolveChannelPoolIdentity(db, input.channelId);
  const activePoolJob = findActiveCalibrationJobForPool(db, poolIdentity.poolKey);
  const cleanUnit = String(input.budgetUnit || '').trim().toLowerCase();
  const budgetLimit = Number(input.budgetLimit);
  const maxRequests = Math.floor(Number(input.maxRequests));
  const maxTokensPerRequest = Math.floor(Number(input.maxTokensPerRequest));

  let upperBound =
    typeof input.perRequestUpperBound === 'number' &&
    Number.isFinite(input.perRequestUpperBound)
      ? input.perRequestUpperBound
      : NaN;
  if (!Number.isFinite(upperBound)) {
    if (cleanUnit === 'requests') {
      upperBound = 1;
    } else if (cleanUnit === 'tokens' && maxTokensPerRequest > 0) {
      // Fixed calibration prompt (~64 tokens) + explicit maxTokensPerRequest
      upperBound = maxTokensPerRequest + 64;
    }
  }

  let canRunHardCapped = true;
  let reason = '';

  if (!ENFORCEABLE_BUDGET_UNITS.has(cleanUnit as CalibrationBudgetUnit)) {
    canRunHardCapped = false;
    reason = `预算单位 "${input.budgetUnit}" 无法作为单次最坏消耗的硬上限（禁止依赖百分比承诺硬上限），请改用 tokens/credits/requests 或保留自然采样`;
  } else if (!Number.isFinite(budgetLimit) || budgetLimit <= 0) {
    canRunHardCapped = false;
    reason = '预算上限必须为正数';
  } else if (!Number.isFinite(maxTokensPerRequest) || maxTokensPerRequest <= 0) {
    canRunHardCapped = false;
    reason = '必须明确配置单次输出 Token 上限（max_tokens），无法约束单次最坏成本时禁止启动硬上限校准';
  } else if (!Number.isFinite(upperBound) || upperBound <= 0) {
    canRunHardCapped = false;
    reason = '无法确定单次请求最坏消耗上界，请保留自然采样';
  } else if (upperBound > budgetLimit) {
    canRunHardCapped = false;
    reason = `单次最坏消耗上界 (${upperBound}) 已超过总预算 (${budgetLimit})，无法发起请求`;
  } else if (!Number.isFinite(maxRequests) || maxRequests <= 0) {
    canRunHardCapped = false;
    reason = '最高请求次数必须 >= 1';
  } else if (activePoolJob) {
    canRunHardCapped = false;
    reason =
      activePoolJob.status === 'pending_reconcile'
        ? `共享额度池 ${poolIdentity.poolKey} 存在重启后待核对的未决校准任务 (${activePoolJob.id})，须先核对后再启动新任务`
        : `共享额度池 ${poolIdentity.poolKey} 已有运行中的校准任务 (${activePoolJob.id})，按池串行执行禁止并发启动`;
  }

  const maxExecutableByBudget =
    canRunHardCapped && upperBound > 0
      ? Math.min(maxRequests, Math.floor(budgetLimit / upperBound))
      : 0;

  return {
    canRunHardCapped,
    reason,
    channelId: input.channelId,
    poolKey: poolIdentity.poolKey,
    model: input.model.trim(),
    budgetUnit: cleanUnit,
    budgetLimit: Number.isFinite(budgetLimit) ? budgetLimit : 0,
    perRequestUpperBound: Number.isFinite(upperBound) ? upperBound : 0,
    maxRequests: Number.isFinite(maxRequests) ? Math.max(0, maxRequests) : 0,
    maxTokensPerRequest: Number.isFinite(maxTokensPerRequest)
      ? Math.max(0, maxTokensPerRequest)
      : 0,
    estimatedMaxSpend: canRunHardCapped
      ? Math.min(budgetLimit, maxExecutableByBudget * upperBound)
      : 0,
    maxExecutableRequestsByBudget: maxExecutableByBudget,
    activePoolJobId: activePoolJob?.id ?? null,
  };
}

/**
 * On startup / restart: scans any `running` calibration jobs and marks them
 * `pending_reconcile` whenever they have an unresolved `pending` attempt (or
 * were interrupted mid-flight), preventing blind re-sends after a crash!
 */
export function reconcilePendingCalibrationJobs(
  db: FlashDatabase,
  now = Date.now(),
): { reconciledToPending: number; jobIds: string[] } {
  const runningRows = toPlainArray(
    db.raw
      .prepare(
        `SELECT id FROM channel_calibration_jobs WHERE status = 'running'`,
      )
      .all() as Array<{ id: string }>,
  );
  const jobIds: string[] = [];
  for (const r of runningRows) {
    const id = String(r.id);
    db.raw
      .prepare(
        `UPDATE channel_calibration_jobs
         SET status = 'pending_reconcile',
             stop_reason = '进程重启检测到未决校准尝试，已暂停追加请求等待核对',
             updated_at = ?
         WHERE id = ? AND status = 'running'`,
      )
      .run(now, id);
    jobIds.push(id);
  }
  return { reconciledToPending: jobIds.length, jobIds };
}

export function resolveReconciledCalibrationJob(
  db: FlashDatabase,
  params: {
    jobId: string;
    attemptActualUnits?: number;
    now?: number;
  },
): CalibrationJobRecord | null {
  const now = Math.floor(params.now ?? Date.now());
  const job = getCalibrationJob(db, params.jobId);
  if (!job || job.status !== 'pending_reconcile') return job;

  db.withSavepoint('sp_reconcile_cal_job', () => {
    const pendingAttempts = listCalibrationAttempts(db, job.id).filter(
      (a) => a.status === 'pending',
    );
    let addedSpend = 0;
    let releasedReserve = 0;
    for (const att of pendingAttempts) {
      const actual =
        params.attemptActualUnits !== undefined
          ? Math.max(0, params.attemptActualUnits)
          : att.reservedUnits;
      addedSpend += actual;
      releasedReserve += att.reservedUnits;
      db.raw
        .prepare(
          `UPDATE channel_calibration_attempts
           SET actual_units = ?, status = 'succeeded', updated_at = ?
           WHERE id = ? AND status = 'pending'`,
        )
        .run(actual, now, att.id);
    }
    db.raw
      .prepare(
        `UPDATE channel_calibration_jobs
         SET budget_spent = budget_spent + ?,
             budget_reserved = MAX(0, budget_reserved - ?),
             status = 'completed',
             stop_reason = '重启未决尝试已核对完结',
             updated_at = ?
         WHERE id = ?`,
      )
      .run(addedSpend, releasedReserve, now, job.id);
  });

  return getCalibrationJob(db, job.id);
}

export function cancelCalibrationJob(
  db: FlashDatabase,
  jobId: string,
  reason = '运营者手动取消校准任务',
  now = Date.now(),
): CalibrationJobRecord | null {
  db.raw
    .prepare(
      `UPDATE channel_calibration_jobs
       SET status = 'cancelled',
           stop_reason = ?,
           updated_at = ?
       WHERE id = ?
         AND status IN ('pending_confirmation', 'running', 'pending_reconcile')`,
    )
    .run(reason, Math.floor(now), jobId.trim());
  return getCalibrationJob(db, jobId);
}

export async function runControlledCalibration(params: {
  db: FlashDatabase;
  channel: ChannelRecord;
  model: string;
  actorUserId?: string | null;
  confirmed: boolean;
  idempotencyKey?: string | null;
  budgetUnit: string;
  budgetLimit: number;
  perRequestUpperBound?: number | null;
  maxRequests: number;
  maxTokensPerRequest: number;
  /** Stop early if readings fail to update across this many consecutive probes (default 2). */
  maxStaleReadings?: number;
  /** Stop early once cumulative percentage delta reaches this threshold (default 2%). */
  targetDeltaPct?: number;
  /** Injectable probe executor (defaults to real bounded chat completion call). */
  executeProbe?: (args: {
    jobId: string;
    attemptNo: number;
    channel: ChannelRecord;
    model: string;
    maxTokens: number;
  }) => Promise<CalibrationProbeOutput>;
  /** Optional initial baseline usedPct before first probe. */
  initialUsedPct?: number | null;
  now?: () => number;
}): Promise<{
  ok: boolean;
  duplicate?: boolean;
  error?: string;
  job: CalibrationJobRecord | null;
  attempts: CalibrationAttemptRecord[];
}> {
  const getNow = params.now ?? (() => Date.now());
  const { db, channel } = params;

  if (!params.confirmed) {
    return {
      ok: false,
      error: '启动手动校准必须先展示预估消耗并由运营者明确确认 (confirmed: true)',
      job: null,
      attempts: [],
    };
  }

  // Deduplicate by idempotencyKey
  if (params.idempotencyKey?.trim()) {
    const existingByKey = toPlainObject(
      db.raw
        .prepare(
          'SELECT * FROM channel_calibration_jobs WHERE idempotency_key = ? LIMIT 1',
        )
        .get(params.idempotencyKey.trim()) as Record<string, unknown> | undefined,
    );
    if (existingByKey) {
      const existingJob = mapJobRow(existingByKey);
      return {
        ok: true,
        duplicate: true,
        job: existingJob,
        attempts: listCalibrationAttempts(db, existingJob.id),
      };
    }
  }

  const preview = previewCalibrationPlan(db, {
    channelId: channel.id,
    model: params.model,
    budgetUnit: params.budgetUnit,
    budgetLimit: params.budgetLimit,
    perRequestUpperBound: params.perRequestUpperBound,
    maxRequests: params.maxRequests,
    maxTokensPerRequest: params.maxTokensPerRequest,
  });

  if (!preview.canRunHardCapped) {
    const activeJob = preview.activePoolJobId
      ? getCalibrationJob(db, preview.activePoolJobId)
      : null;
    return {
      ok: false,
      duplicate: Boolean(activeJob),
      error: preview.reason,
      job: activeJob,
      attempts: activeJob ? listCalibrationAttempts(db, activeJob.id) : [],
    };
  }

  const jobId = `cal_${crypto.randomBytes(6).toString('hex')}`;
  const startTs = Math.floor(getNow());

  // Atomically insert job as `running` while verifying no concurrent active job on same pool
  let poolConflictJob: CalibrationJobRecord | null = null;
  db.withSavepoint('sp_start_cal_job', () => {
    const existingActive = findActiveCalibrationJobForPool(db, preview.poolKey);
    if (existingActive) {
      poolConflictJob = existingActive;
      return;
    }
    db.raw
      .prepare(
        `INSERT INTO channel_calibration_jobs (
          id, created_at, updated_at, channel_id, pool_key, model, actor_user_id,
          idempotency_key, confirmed, budget_unit, budget_limit, per_request_upper_bound,
          budget_spent, budget_reserved, max_requests, max_tokens_per_request,
          completed_requests, stale_reading_count, status, stop_reason,
          operator_cost_micro_cny, total_tokens, meta_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, 0, 0, ?, ?, 0, 0, 'running', '', 0, 0, '{}')`,
      )
      .run(
        jobId,
        startTs,
        startTs,
        channel.id,
        preview.poolKey,
        preview.model,
        params.actorUserId ?? null,
        params.idempotencyKey?.trim() || null,
        preview.budgetUnit,
        preview.budgetLimit,
        preview.perRequestUpperBound,
        preview.maxRequests,
        preview.maxTokensPerRequest,
      );
  });

  if (poolConflictJob) {
    const conflict = poolConflictJob as CalibrationJobRecord;
    return {
      ok: false,
      duplicate: true,
      error: `共享额度池 ${preview.poolKey} 已有进行中的校准任务 (${conflict.id})`,
      job: conflict,
      attempts: listCalibrationAttempts(db, conflict.id),
    };
  }

  const probeFn =
    params.executeProbe ??
    (async (args): Promise<CalibrationProbeOutput> => {
      const url = buildUpstreamUrl(args.channel, 'openai-chat');
      const headers = buildUpstreamHeaders(args.channel, 'openai-chat');
      const payload = JSON.stringify({
        model: args.model,
        messages: [{ role: 'user', content: 'Calibration ping. Reply OK.' }],
        max_tokens: args.maxTokens,
        stream: false,
      });
      const resp = await upstreamRequest(url, {
        method: 'POST',
        headers,
        body: payload,
        allowPrivateNetwork: shouldAllowPrivateNetworkForChannel(
          undefined,
          args.channel,
        ),
        redirectMode: 'manual',
      });
      const text = await readResponseTextLimited(resp, 65_536);
      if (!resp.ok) {
        return {
          ok: false,
          actualUnits: 0,
          inputTokens: 0,
          outputTokens: 0,
          operatorCostMicroCny: 0,
          error: `HTTP ${resp.status}: ${text.slice(0, 120)}`,
        };
      }
      const parsed = JSON.parse(text) as {
        usage?: { prompt_tokens?: number; completion_tokens?: number };
      };
      const inTok = Math.max(0, Math.trunc(Number(parsed.usage?.prompt_tokens ?? 16)));
      const outTok = Math.max(0, Math.trunc(Number(parsed.usage?.completion_tokens ?? 16)));
      const units =
        preview.budgetUnit === 'requests'
          ? 1
          : preview.budgetUnit === 'tokens'
            ? inTok + outTok
            : preview.perRequestUpperBound;
      return {
        ok: true,
        actualUnits: units,
        inputTokens: inTok,
        outputTokens: outTok,
        operatorCostMicroCny: 0,
      };
    });

  const maxStaleReadings = Math.max(1, Math.floor(params.maxStaleReadings ?? 2));
  const targetDeltaPct =
    typeof params.targetDeltaPct === 'number' && params.targetDeltaPct > 0
      ? params.targetDeltaPct
      : 2;

  let lastObservedPct: number | null =
    params.initialUsedPct !== undefined ? params.initialUsedPct : null;
  let cumulativeDeltaPct = 0;

  for (let attemptNo = 1; attemptNo <= preview.maxRequests; attemptNo += 1) {
    const current = getCalibrationJob(db, jobId);
    if (!current) break;
    if (current.status !== 'running') {
      // Cancelled or paused externally
      break;
    }

    // Strict pre-request budget check & atomic reservation
    const remainingBefore =
      current.budgetLimit - current.budgetSpent - current.budgetReserved;
    if (remainingBefore < current.perRequestUpperBound) {
      db.raw
        .prepare(
          `UPDATE channel_calibration_jobs
           SET status = 'stopped_budget',
               stop_reason = ?,
               updated_at = ?
           WHERE id = ? AND status = 'running'`,
        )
        .run(
          `剩余预算 (${remainingBefore}) 小于单次最坏上界 (${current.perRequestUpperBound})，已停止追加请求`,
          Math.floor(getNow()),
          jobId,
        );
      break;
    }

    const attemptId = `cala_${crypto.randomBytes(6).toString('hex')}`;
    const attNow = Math.floor(getNow());
    db.withSavepoint('sp_reserve_cal_attempt', () => {
      db.raw
        .prepare(
          `INSERT INTO channel_calibration_attempts (
            id, job_id, attempt_no, created_at, updated_at,
            reserved_units, actual_units, input_tokens, output_tokens,
            operator_cost_micro_cny, reading_delta_pct, status, error_summary
          ) VALUES (?, ?, ?, ?, ?, ?, NULL, 0, 0, 0, NULL, 'pending', '')`,
        )
        .run(attemptId, jobId, attemptNo, attNow, attNow, current.perRequestUpperBound);

      db.raw
        .prepare(
          `UPDATE channel_calibration_jobs
           SET budget_reserved = budget_reserved + ?, updated_at = ?
           WHERE id = ?`,
        )
        .run(current.perRequestUpperBound, attNow, jobId);
    });

    let probeResult: CalibrationProbeOutput;
    try {
      probeResult = await probeFn({
        jobId,
        attemptNo,
        channel,
        model: preview.model,
        maxTokens: preview.maxTokensPerRequest,
      });
    } catch (err) {
      probeResult = {
        ok: false,
        actualUnits: 0,
        inputTokens: 0,
        outputTokens: 0,
        operatorCostMicroCny: 0,
        error: err instanceof Error ? err.message : 'Calibration probe failed',
      };
    }

    const doneTs = Math.floor(getNow());
    const afterProbeJob = getCalibrationJob(db, jobId);
    const actualUnits = Math.max(0, Number(probeResult.actualUnits || 0));

    let deltaPct: number | null = null;
    let staleInc = 0;
    if (
      probeResult.ok &&
      typeof probeResult.observedUsedPct === 'number' &&
      Number.isFinite(probeResult.observedUsedPct)
    ) {
      // Persist calibration observation tagged `sampleOrigin: 'calibration'`
      // so it NEVER pollutes natural traffic burn-rate!
      recordRawQuotaObservation(db, {
        observedAt: doneTs,
        channelId: channel.id,
        source: 'calibration',
        windowType: 'weekly',
        rawUsedPct: probeResult.observedUsedPct,
        sampleOrigin: 'calibration',
      });
      if (lastObservedPct !== null) {
        deltaPct = Math.max(0, probeResult.observedUsedPct - lastObservedPct);
        if (deltaPct <= 0.0001) {
          staleInc = 1;
        } else {
          cumulativeDeltaPct += deltaPct;
        }
      }
      lastObservedPct = probeResult.observedUsedPct;
    }

    db.withSavepoint('sp_finalize_cal_attempt', () => {
      db.raw
        .prepare(
          `UPDATE channel_calibration_attempts
           SET actual_units = ?,
               input_tokens = ?,
               output_tokens = ?,
               operator_cost_micro_cny = ?,
               reading_delta_pct = ?,
               status = ?,
               error_summary = ?,
               updated_at = ?
           WHERE id = ?`,
        )
        .run(
          actualUnits,
          Math.max(0, Math.trunc(probeResult.inputTokens || 0)),
          Math.max(0, Math.trunc(probeResult.outputTokens || 0)),
          Math.max(0, Math.trunc(probeResult.operatorCostMicroCny || 0)),
          deltaPct,
          probeResult.ok ? 'succeeded' : 'failed',
          (probeResult.error ?? '').slice(0, 300),
          doneTs,
          attemptId,
        );

      const nextStaleCount =
        staleInc > 0
          ? (afterProbeJob?.staleReadingCount ?? 0) + staleInc
          : 0;
      db.raw
        .prepare(
          `UPDATE channel_calibration_jobs
           SET budget_spent = budget_spent + ?,
               budget_reserved = MAX(0, budget_reserved - ?),
               completed_requests = completed_requests + ?,
               stale_reading_count = ?,
               operator_cost_micro_cny = operator_cost_micro_cny + ?,
               total_tokens = total_tokens + ?,
               updated_at = ?
           WHERE id = ?`,
        )
        .run(
          actualUnits,
          current.perRequestUpperBound,
          probeResult.ok ? 1 : 0,
          nextStaleCount,
          Math.max(0, Math.trunc(probeResult.operatorCostMicroCny || 0)),
          Math.max(0, Math.trunc(probeResult.inputTokens || 0)) +
            Math.max(0, Math.trunc(probeResult.outputTokens || 0)),
          doneTs,
          jobId,
        );
    });

    // Re-check stop conditions after settling this attempt
    const updatedJob = getCalibrationJob(db, jobId)!;
    if (updatedJob.status !== 'running') {
      break;
    }
    if (!probeResult.ok) {
      db.raw
        .prepare(
          `UPDATE channel_calibration_jobs
           SET status = 'stopped_error', stop_reason = ?, updated_at = ?
           WHERE id = ? AND status = 'running'`,
        )
        .run(probeResult.error || '上游探测异常，已中止校准', doneTs, jobId);
      break;
    }
    if (updatedJob.staleReadingCount >= maxStaleReadings) {
      db.raw
        .prepare(
          `UPDATE channel_calibration_jobs
           SET status = 'stopped_stale_reading',
               stop_reason = ?,
               updated_at = ?
           WHERE id = ? AND status = 'running'`,
        )
        .run(
          `连续 ${updatedJob.staleReadingCount} 次探测后上游读数无更新（迟滞），已自动停止追加请求`,
          doneTs,
          jobId,
        );
      break;
    }
    if (cumulativeDeltaPct >= targetDeltaPct) {
      db.raw
        .prepare(
          `UPDATE channel_calibration_jobs
           SET status = 'completed',
               stop_reason = ?,
               updated_at = ?
           WHERE id = ? AND status = 'running'`,
        )
        .run(
          `已采集到足够可辨识变化 (+${cumulativeDeltaPct.toFixed(2)}%)，校准完成`,
          doneTs,
          jobId,
        );
      break;
    }
  }

  // If loop ended cleanly at maxRequests while still running, mark completed
  const finalCheck = getCalibrationJob(db, jobId);
  if (finalCheck && finalCheck.status === 'running') {
    db.raw
      .prepare(
        `UPDATE channel_calibration_jobs
         SET status = 'completed',
             stop_reason = '已达到配置的最大校准请求次数，任务完成',
             updated_at = ?
         WHERE id = ? AND status = 'running'`,
      )
      .run(Math.floor(getNow()), jobId);
  }

  const finalJob = getCalibrationJob(db, jobId);
  return {
    ok: true,
    job: finalJob,
    attempts: listCalibrationAttempts(db, jobId),
  };
}
