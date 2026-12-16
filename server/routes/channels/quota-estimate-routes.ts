import type { Hono } from 'hono';
import { z } from 'zod';
import {
  estimateAllChannelsQuota,
  estimateChannelRemainingQuota,
  setChannelQuotaPoolBinding,
} from '../../core/quota-estimator/estimator.js';
import {
  cancelCalibrationJob,
  listCalibrationAttempts,
  listCalibrationJobs,
  previewCalibrationPlan,
  reconcilePendingCalibrationJobs,
  resolveReconciledCalibrationJob,
  runControlledCalibration,
} from '../../core/quota-estimator/calibration.js';
import type { ChannelsRouteDeps } from './schemas.js';

const poolBindingSchema = z.object({
  sharedPoolId: z.string().trim().min(1).max(80),
  keySharingMode: z.enum(['shared_account', 'independent_keys', 'unknown']),
});

const calibrationPreviewSchema = z.object({
  model: z.string().trim().min(1).max(120),
  budgetUnit: z.string().trim().min(1).max(32),
  budgetLimit: z.number().finite(),
  perRequestUpperBound: z.number().finite().optional().nullable(),
  maxRequests: z.number().int().min(1).max(50),
  maxTokensPerRequest: z.number().int().min(0).max(32_000),
});

const calibrationStartSchema = calibrationPreviewSchema.extend({
  confirmed: z.boolean(),
  idempotencyKey: z.string().trim().max(120).optional().nullable(),
  maxStaleReadings: z.number().int().min(1).max(10).optional(),
  targetDeltaPct: z.number().positive().max(100).optional(),
});

/**
 * Operator-only routes for M5 remaining-quota estimation & natural sampling.
 * Strictly read-only queries against persisted observations & request_logs —
 * viewing or refreshing these endpoints triggers ZERO inference calls.
 */
export function registerChannelQuotaEstimateRoutes(
  router: Hono,
  deps: ChannelsRouteDeps,
): void {
  // On process startup/restart, transition any interrupted `running` calibration jobs
  // into `pending_reconcile` so they are never blindly re-sent before reconciling.
  if (deps.db) {
    try {
      reconcilePendingCalibrationJobs(deps.db);
    } catch {
      // Ignore if table unavailable during partial initialization
    }
  }

  router.get('/quota-estimates', (c) => {
    if (!deps.db) {
      return c.json({ error: 'Database unavailable' }, 503);
    }
    const rawSort = (c.req.query('sort') ?? 'default').trim();
    const sort =
      rawSort === 'remaining_asc' || rawSort === 'soonest_exhaust'
        ? rawSort
        : 'default';
    const items = estimateAllChannelsQuota(deps.db, { sort });
    return c.json({
      items,
      sort,
      generatedAt: Date.now(),
      usedForBillingOrFailover: false,
    });
  });

  router.get('/:id/quota-estimate', (c) => {
    if (!deps.db) {
      return c.json({ error: 'Database unavailable' }, 503);
    }
    const id = c.req.param('id').trim();
    const existing = deps.repo.getChannelById(id);
    if (!existing) {
      return c.json({ error: 'Channel not found' }, 404);
    }
    const report = estimateChannelRemainingQuota(deps.db, id);
    return c.json({ estimate: report });
  });

  router.put('/:id/quota-pool-binding', async (c) => {
    if (!deps.db) {
      return c.json({ error: 'Database unavailable' }, 503);
    }
    const id = c.req.param('id').trim();
    const existing = deps.repo.getChannelById(id);
    if (!existing) {
      return c.json({ error: 'Channel not found' }, 404);
    }
    const body = await c.req.json().catch(() => null);
    const parsed = poolBindingSchema.safeParse(body);
    if (!parsed.success) {
      return c.json(
        { error: 'Invalid quota pool binding payload', details: parsed.error.issues },
        400,
      );
    }
    setChannelQuotaPoolBinding(deps.db, {
      channelId: id,
      sharedPoolId: parsed.data.sharedPoolId,
      keySharingMode: parsed.data.keySharingMode,
    });
    const report = estimateChannelRemainingQuota(deps.db, id);
    return c.json({ ok: true, estimate: report });
  });

  // --- M6 Operator-only Controlled Calibration Routes ---

  router.get('/:id/calibration/jobs', (c) => {
    if (!deps.db) return c.json({ error: 'Database unavailable' }, 503);
    const id = c.req.param('id').trim();
    const existing = deps.repo.getChannelById(id);
    if (!existing) return c.json({ error: 'Channel not found' }, 404);
    const jobs = listCalibrationJobs(deps.db, id, 20).map((job) => ({
      ...job,
      attempts: listCalibrationAttempts(deps.db!, job.id),
    }));
    return c.json({ jobs });
  });

  router.post('/:id/calibration/preview', async (c) => {
    if (!deps.db) return c.json({ error: 'Database unavailable' }, 503);
    const id = c.req.param('id').trim();
    const existing = deps.repo.getChannelById(id);
    if (!existing) return c.json({ error: 'Channel not found' }, 404);
    const body = await c.req.json().catch(() => null);
    const parsed = calibrationPreviewSchema.safeParse(body);
    if (!parsed.success) {
      return c.json(
        { error: 'Invalid calibration preview payload', details: parsed.error.issues },
        400,
      );
    }
    const preview = previewCalibrationPlan(deps.db, {
      channelId: id,
      ...parsed.data,
    });
    return c.json({ preview });
  });

  router.post('/:id/calibration/start', async (c) => {
    if (!deps.db) return c.json({ error: 'Database unavailable' }, 503);
    const id = c.req.param('id').trim();
    const existing = deps.repo.getChannelById(id);
    if (!existing) return c.json({ error: 'Channel not found' }, 404);
    const body = await c.req.json().catch(() => null);
    const parsed = calibrationStartSchema.safeParse(body);
    if (!parsed.success) {
      return c.json(
        { error: 'Invalid calibration start payload', details: parsed.error.issues },
        400,
      );
    }
    const user = c.get('user');
    const result = await runControlledCalibration({
      db: deps.db,
      channel: existing,
      actorUserId: user?.id ?? null,
      ...parsed.data,
    });
    if (!result.ok) {
      return c.json(
        {
          ok: false,
          duplicate: Boolean(result.duplicate),
          error: result.error || 'Calibration cannot be started',
          job: result.job,
          attempts: result.attempts,
        },
        result.duplicate ? 409 : 400,
      );
    }
    return c.json({
      ok: true,
      duplicate: Boolean(result.duplicate),
      job: result.job,
      attempts: result.attempts,
    });
  });

  router.post('/:id/calibration/:jobId/cancel', (c) => {
    if (!deps.db) return c.json({ error: 'Database unavailable' }, 503);
    const jobId = c.req.param('jobId').trim();
    const job = cancelCalibrationJob(deps.db, jobId);
    if (!job) return c.json({ error: 'Calibration job not found' }, 404);
    return c.json({ ok: true, job });
  });

  router.post('/:id/calibration/:jobId/reconcile', async (c) => {
    if (!deps.db) return c.json({ error: 'Database unavailable' }, 503);
    const jobId = c.req.param('jobId').trim();
    const body = (await c.req.json().catch(() => ({}))) as {
      attemptActualUnits?: number;
    };
    const job = resolveReconciledCalibrationJob(deps.db, {
      jobId,
      attemptActualUnits:
        typeof body?.attemptActualUnits === 'number'
          ? body.attemptActualUnits
          : undefined,
    });
    if (!job) return c.json({ error: 'Calibration job not found' }, 404);
    return c.json({ ok: true, job });
  });
}
