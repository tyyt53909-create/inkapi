import { Hono } from 'hono';
import { z } from 'zod';
import {
  deserializeMediaProfileSnapshot,
  toClientTaskStatus,
} from '../core/media/contracts.js';
import type { MediaGatewayRuntime } from '../core/media/runtime.js';
import type { FlashRepository } from '../db/repositories.js';
import { toPlainArray, toPlainObject, type FlashDatabase } from '../db/sqlite.js';

export interface MediaAdminRouteDeps {
  db: FlashDatabase;
  repo: FlashRepository;
  mediaRuntime: MediaGatewayRuntime;
}

const reasonSchema = z.object({
  reason: z.string().trim().max(300).optional().default(''),
});

const reconcileBillSchema = z.object({
  actualPurchaseMicroCny: z.number().int().min(0).max(1_000_000_000_000),
  upstreamRequestId: z.string().trim().max(160).optional(),
  reason: z.string().trim().max(300).optional().default('operator_reconcile'),
});

const pauseSalesSchema = z.object({
  paused: z.boolean(),
});

/**
 * Operator media operations, redacted exception queue, per-channel metrics,
 * and reconciliation controls (`/api/media-admin/*`).
 * Protected by `operatorGuard` in `server/app.ts`.
 * NEVER returns plaintext user prompts or upstream API keys.
 */
export function createMediaAdminRoutes(deps: MediaAdminRouteDeps): Hono {
  const router = new Hono();

  router.get('/overview', (c) => {
    const channels = deps.repo.listChannels();
    const channelMap = new Map(channels.map((ch) => [ch.id, ch]));
    const profiles = deps.mediaRuntime.mediaRepo.listMediaProfiles();
    const profileCountByChannel = new Map<
      string,
      { total: number; enabled: number; verified: number }
    >();
    for (const p of profiles) {
      const cur = profileCountByChannel.get(p.channelId) ?? {
        total: 0,
        enabled: 0,
        verified: 0,
      };
      cur.total += 1;
      if (p.enabled) cur.enabled += 1;
      if (p.verifiedAt !== null) cur.verified += 1;
      profileCountByChannel.set(p.channelId, cur);
    }

    const statsRows = deps.mediaRuntime.mediaRepo.getChannelMediaStats();
    const statsByChannel = new Map(statsRows.map((s) => [s.channelId, s]));

    // Include every channel that has either media profiles OR historical media tasks
    const relevantChannelIds = Array.from(
      new Set([
        ...profileCountByChannel.keys(),
        ...statsByChannel.keys(),
      ]),
    );

    let totalTasks = 0;
    let totalSucceeded = 0;
    let totalFailed = 0;
    let totalCancelled = 0;
    let totalReconciling = 0;
    let totalActive = 0;
    let totalActiveHoldMicroCny = 0;
    let totalReconcilingHoldMicroCny = 0;
    let totalAssetBytes = 0;
    let totalAssetCount = 0;

    const byChannel = relevantChannelIds.map((channelId) => {
      const ch = channelMap.get(channelId);
      const st = statsByChannel.get(channelId);
      const pc = profileCountByChannel.get(channelId) ?? {
        total: 0,
        enabled: 0,
        verified: 0,
      };
      const tCount = st?.totalTasks ?? 0;
      const succ = st?.succeededTasks ?? 0;
      const fail = st?.failedTasks ?? 0;
      const canc = st?.cancelledTasks ?? 0;
      const rec = st?.reconcilingTasks ?? 0;
      const act = st?.activeTasks ?? 0;
      const activeHold = st?.activeHoldMicroCny ?? 0;
      const recHold = st?.reconcilingHoldMicroCny ?? 0;
      const bytes = st?.assetBytes ?? 0;
      const files = st?.assetCount ?? 0;

      totalTasks += tCount;
      totalSucceeded += succ;
      totalFailed += fail;
      totalCancelled += canc;
      totalReconciling += rec;
      totalActive += act;
      totalActiveHoldMicroCny += activeHold;
      totalReconcilingHoldMicroCny += recHold;
      totalAssetBytes += bytes;
      totalAssetCount += files;

      const settledDenominator = succ + fail + rec;
      const deliverySuccessRate =
        settledDenominator > 0
          ? Math.round((succ / settledDenominator) * 10_000) / 100
          : null;

      return {
        channelId,
        channelName: ch?.name ?? '(已删除渠道)',
        channelEnabled: ch?.enabled ?? false,
        profileCount: pc.total,
        enabledProfileCount: pc.enabled,
        verifiedProfileCount: pc.verified,
        salesPaused: pc.total > 0 && pc.enabled === 0,
        totalTasks: tCount,
        succeededTasks: succ,
        failedTasks: fail,
        cancelledTasks: canc,
        reconcilingTasks: rec,
        activeTasks: act,
        deliverySuccessRate,
        avgQueueWaitMs: st?.avgQueueWaitMs ?? null,
        avgTotalDurationMs: st?.avgTotalDurationMs ?? null,
        activeHoldMicroCny: activeHold,
        reconcilingHoldMicroCny: recHold,
        assetBytes: bytes,
        assetCount: files,
      };
    });

    const alerts: Array<{
      severity: 'warn' | 'danger';
      code: string;
      message: string;
    }> = [];
    if (totalReconciling > 0) {
      alerts.push({
        severity: 'warn',
        code: 'reconciling_tasks_pending',
        message: `当前有 ${totalReconciling} 笔待核对媒体任务（冻结待核账 ¥${(totalReconcilingHoldMicroCny / 1_000_000).toFixed(4)}）`,
      });
    }
    const varianceRow = toPlainObject(
      deps.db.raw
        .prepare(
          `SELECT COUNT(*) AS cnt FROM media_events
           WHERE event_type = 'late_bill_variance'
             AND created_at >= ?`,
        )
        .get(Date.now() - 7 * 24 * 60 * 60 * 1000) as
        | Record<string, unknown>
        | undefined,
    );
    const varianceCount7d = Math.trunc(Number(varianceRow?.cnt ?? 0));
    if (varianceCount7d > 0) {
      alerts.push({
        severity: 'warn',
        code: 'late_bill_variance_detected',
        message: `近 7 天记录 ${varianceCount7d} 条上游晚到账单差额事件`,
      });
    }

    const settings = deps.db.getSystemSettingsReadonly();
    return c.json({
      settings: settings.media,
      summary: {
        totalTasks,
        succeededTasks: totalSucceeded,
        failedTasks: totalFailed,
        cancelledTasks: totalCancelled,
        reconcilingTasks: totalReconciling,
        activeTasks: totalActive,
        activeHoldMicroCny: totalActiveHoldMicroCny,
        reconcilingHoldMicroCny: totalReconcilingHoldMicroCny,
        assetBytes: totalAssetBytes,
        assetCount: totalAssetCount,
        varianceCount7d,
      },
      alerts,
      channels: byChannel,
    });
  });

  router.get('/tasks', (c) => {
    const status = c.req.query('status')?.trim() || 'all';
    const channelId = c.req.query('channelId')?.trim() || undefined;
    const onlyAbnormal =
      c.req.query('onlyAbnormal') === '1' ||
      c.req.query('onlyAbnormal') === 'true';
    const limit = Math.max(1, Math.min(100, Number(c.req.query('limit') ?? 50) || 50));
    const offset = Math.max(0, Number(c.req.query('offset') ?? 0) || 0);

    const listed = deps.mediaRuntime.mediaRepo.listTasksForAdmin({
      status,
      channelId,
      onlyAbnormal,
      limit,
      offset,
    });
    const channels = deps.repo.listChannels();
    const channelNameById = new Map(channels.map((ch) => [ch.id, ch.name]));

    const items = listed.items.map((task) => {
      const snapRes = deserializeMediaProfileSnapshot(task.profileSnapshotJson);
      const holds = deps.mediaRuntime.holdsRepo.listHoldsForTask(task.id);
      const receipt = deps.mediaRuntime.holdsRepo.getReceiptByTaskId(task.id);
      const latestAttempt = deps.mediaRuntime.mediaRepo.getLatestTaskAttempt(task.id);
      const reservedMicroCny = holds.reduce((s, h) => s + h.reservedMicroCny, 0);
      const settledMicroCny = holds.reduce((s, h) => s + h.settledMicroCny, 0);
      const releasedMicroCny = holds.reduce((s, h) => s + h.releasedMicroCny, 0);
      const activeHoldMicroCny = holds
        .filter((h) => h.status === 'active')
        .reduce(
          (s, h) => s + Math.max(0, h.reservedMicroCny - h.settledMicroCny - h.releasedMicroCny),
          0,
        );
      const costRow = toPlainObject(
        deps.db.raw
          .prepare(
            `SELECT standardized_cost_micro_cny, cost_state, upstream_request_id
             FROM channel_cost_records
             WHERE request_id = ?
             ORDER BY created_at DESC LIMIT 1`,
          )
          .get(task.requestId) as Record<string, unknown> | undefined,
      );
      const clientStatus = toClientTaskStatus(task.status);
      const billingStatus =
        task.status === 'succeeded'
          ? 'settled'
          : task.status === 'failed' || task.status === 'cancelled'
            ? 'released'
            : task.status === 'reconciling'
              ? 'reconciling'
              : 'held';

      return {
        taskId: task.id,
        requestId: task.requestId,
        channelId: task.channelId,
        channelName: channelNameById.get(task.channelId) ?? '(已删除渠道)',
        profileId: task.profileId,
        operation: task.operation,
        executionStrategy: task.executionStrategy,
        model: task.resolvedModel,
        status: task.status,
        clientStatus: clientStatus.status,
        billingStatus,
        attemptCount: task.attemptCount,
        pollCount: task.pollCount,
        collectRetryCount: task.collectRetryCount,
        hasUpstreamTaskId: Boolean(latestAttempt?.upstreamTaskId),
        upstreamTaskId: latestAttempt?.upstreamTaskId ?? null,
        upstreamRequestId:
          latestAttempt?.upstreamRequestId ??
          (costRow?.upstream_request_id ? String(costRow.upstream_request_id) : null),
        reservedMicroCny,
        settledMicroCny: receipt?.settledMicroCny ?? settledMicroCny,
        releasedMicroCny: receipt?.releasedMicroCny ?? releasedMicroCny,
        activeHoldMicroCny,
        estimatedPurchaseMicroCny: snapRes.ok
          ? snapRes.snapshot.quote.purchaseCostMicroCny
          : null,
        upstreamCostMicroCny:
          costRow?.standardized_cost_micro_cny !== null &&
          costRow?.standardized_cost_micro_cny !== undefined
            ? Math.trunc(Number(costRow.standardized_cost_micro_cny))
            : null,
        holdExpiresAt: task.holdExpiresAt,
        deadlineAt: task.deadlineAt,
        errorCode: task.errorCode,
        errorMessage: task.errorMessage,
        createdAt: task.createdAt,
        updatedAt: task.updatedAt,
        completedAt: task.completedAt,
      };
    });

    return c.json({ total: listed.total, limit, offset, items });
  });

  router.get('/tasks/:id', (c) => {
    const taskId = c.req.param('id');
    const task = deps.mediaRuntime.mediaRepo.getTaskById(taskId);
    if (!task) {
      return c.json({ error: 'not_found', message: '媒体任务不存在' }, 404);
    }
    const ch = deps.repo.getChannelById(task.channelId);
    const attempts = deps.mediaRuntime.mediaRepo
      .listTaskAttempts(task.id)
      .map((a) => ({
        id: a.id,
        attemptNo: a.attemptNo,
        channelId: a.channelId,
        upstreamModel: a.upstreamModel,
        adapterId: a.adapterId,
        trustedInstance: a.trustedInstance,
        // Redacted HMAC prefix only — NEVER expose credential secrets
        credentialRefPrefix: a.credentialRef ? a.credentialRef.slice(0, 12) : '',
        state: a.state,
        sendStartedAt: a.sendStartedAt,
        acceptedAt: a.acceptedAt,
        upstreamTaskId: a.upstreamTaskId,
        upstreamRequestId: a.upstreamRequestId,
        errorCode: a.errorCode,
        errorSummary: a.errorSummary,
        createdAt: a.createdAt,
        updatedAt: a.updatedAt,
      }));
    const events = deps.mediaRuntime.mediaRepo.listTaskEvents(task.id);
    const holds = deps.mediaRuntime.holdsRepo
      .listHoldsForTask(task.id)
      .map((h) => ({
        id: h.id,
        seq: h.seq,
        tier: h.tier,
        reservedMicroCny: h.reservedMicroCny,
        settledMicroCny: h.settledMicroCny,
        releasedMicroCny: h.releasedMicroCny,
        reservedCreditsMicro: h.reservedCreditsMicro,
        settledCreditsMicro: h.settledCreditsMicro,
        releasedCreditsMicro: h.releasedCreditsMicro,
        status: h.status,
        authorizedAt: h.authorizedAt,
        updatedAt: h.updatedAt,
      }));
    const receipt = deps.mediaRuntime.holdsRepo.getReceiptByTaskId(task.id);
    const assets = deps.mediaRuntime.mediaRepo
      .listTaskAssets(task.id)
      .map((a) => ({
        id: a.id,
        role: a.role,
        seq: a.seq,
        mimeType: a.mimeType,
        bytes: a.bytes,
        width: a.width,
        height: a.height,
        visibility: a.visibility,
        expiresAt: a.expiresAt,
      }));
    const costRecords = toPlainArray(
      deps.db.raw
        .prepare(
          `SELECT id, attempt_no, channel_id, billing_source, cost_state,
                  standardized_cost_micro_cny, legacy_billed_micro_cny,
                  upstream_request_id, created_at, updated_at
           FROM channel_cost_records
           WHERE request_id = ?
           ORDER BY created_at DESC`,
        )
        .all(task.requestId) as Array<Record<string, unknown>>,
    );

    return c.json({
      task: {
        taskId: task.id,
        requestId: task.requestId,
        channelId: task.channelId,
        channelName: ch?.name ?? '(已删除渠道)',
        profileId: task.profileId,
        operation: task.operation,
        executionStrategy: task.executionStrategy,
        model: task.resolvedModel,
        status: task.status,
        version: task.version,
        attemptCount: task.attemptCount,
        pollCount: task.pollCount,
        collectRetryCount: task.collectRetryCount,
        holdExpiresAt: task.holdExpiresAt,
        deadlineAt: task.deadlineAt,
        errorCode: task.errorCode,
        errorMessage: task.errorMessage,
        createdAt: task.createdAt,
        updatedAt: task.updatedAt,
        completedAt: task.completedAt,
      },
      attempts,
      events,
      holds,
      receipt,
      assets,
      costRecords,
    });
  });

  // Safe collect retry (never re-runs upstream inference!)
  router.post('/tasks/:id/retry-collect', async (c) => {
    const taskId = c.req.param('id');
    const body = await c.req.json().catch(() => ({}));
    const parsed = reasonSchema.safeParse(body);
    const actorId = c.get('user')?.id ?? 'operator';
    const res = deps.mediaRuntime.mediaRepo.adminRecoverReconcilingTask({
      taskId,
      toStatus: 'collecting',
      reason: parsed.success ? parsed.data.reason : '',
      actorId,
    });
    if (!res.ok) {
      return c.json(
        { error: res.reason, message: `无法补取该任务（${res.reason}）` },
        res.reason === 'task_not_found' ? 404 : 409,
      );
    }
    return c.json({ ok: true, taskId: res.task.id, status: res.task.status });
  });

  // Safe re-poll for tasks that already hold an upstream_task_id
  router.post('/tasks/:id/repoll', async (c) => {
    const taskId = c.req.param('id');
    const body = await c.req.json().catch(() => ({}));
    const parsed = reasonSchema.safeParse(body);
    const actorId = c.get('user')?.id ?? 'operator';
    const res = deps.mediaRuntime.mediaRepo.adminRecoverReconcilingTask({
      taskId,
      toStatus: 'running',
      reason: parsed.success ? parsed.data.reason : '',
      actorId,
    });
    if (!res.ok) {
      return c.json(
        { error: res.reason, message: `无法重查该任务（${res.reason}）` },
        res.reason === 'task_not_found' ? 404 : 409,
      );
    }
    return c.json({ ok: true, taskId: res.task.id, status: res.task.status });
  });

  // Operator-confirmed release of reconciling hold -> terminal failed + atomic hold release
  router.post('/tasks/:id/release-hold', async (c) => {
    const taskId = c.req.param('id');
    const body = await c.req.json().catch(() => ({}));
    const parsed = reasonSchema.safeParse(body);
    const actorId = c.get('user')?.id ?? 'operator';
    const now = Date.now();
    const res = deps.mediaRuntime.mediaRepo.adminRecoverReconcilingTask({
      taskId,
      toStatus: 'failed',
      reason:
        (parsed.success && parsed.data.reason) ||
        '运营人工核实未出图，释放冻结资金',
      actorId,
      now,
      onTerminalInTx: (failedTask) => {
        if (failedTask.authMode === 'four_tier_hold') {
          deps.mediaRuntime.settlement.releaseMediaHoldsInTx({
            task: failedTask,
            reason: `operator_release:${actorId}`,
            now,
          });
        }
      },
    });
    if (!res.ok) {
      return c.json(
        { error: res.reason, message: `无法解冻该任务（${res.reason}）` },
        res.reason === 'task_not_found' ? 404 : 409,
      );
    }
    deps.mediaRuntime.settlement.invalidateCachesAfterTx(true);
    try {
      deps.repo.pruneIdleRetiringKeys(res.task.channelId);
    } catch {
      // non-fatal
    }
    for (const key of res.inputObjectKeysToDelete) {
      await deps.mediaRuntime.store.delete(key).catch(() => {});
    }
    deps.db.recordSecurityAudit({
      actorUserId: actorId,
      action: 'media_task_operator_hold_released',
      targetType: 'media_task',
      targetId: res.task.id,
      details: {
        requestId: res.task.requestId,
        channelId: res.task.channelId,
        reason: parsed.success ? parsed.data.reason : '',
      },
    });
    return c.json({ ok: true, taskId: res.task.id, status: res.task.status });
  });

  // Record late upstream bill / reconciliation variance (no silent user post-debit!)
  router.post('/tasks/:id/reconcile-bill', async (c) => {
    const taskId = c.req.param('id');
    const body = await c.req.json().catch(() => null);
    const parsed = reconcileBillSchema.safeParse(body);
    if (!parsed.success) {
      return c.json(
        {
          error: 'invalid_request',
          message: parsed.error.issues[0]?.message ?? '核账参数无效',
        },
        400,
      );
    }
    const settings = deps.db.getSystemSettingsReadonly();
    const saleCreditsPerCnyMicro = Math.round(
      settings.credits.saleCreditsPerCny * 10_000,
    );
    const confirmedSaleCreditsMicro = Math.round(
      (parsed.data.actualPurchaseMicroCny * saleCreditsPerCnyMicro) / 1_000_000,
    );
    const res = deps.mediaRuntime.settlement.reconcileLateMediaBill({
      taskId,
      confirmedSaleCreditsMicro,
      confirmedPurchaseCostMicroCny: parsed.data.actualPurchaseMicroCny,
      reason: parsed.data.reason,
    });
    if (!res.reconciled) {
      return c.json({ error: 'not_found', message: '核账目标任务不存在或未结算' }, 404);
    }
    const exceededUserCharge = res.overAuthDeltaCreditsMicro > 0;
    deps.db.recordSecurityAudit({
      actorUserId: c.get('user')?.id ?? 'operator',
      action: 'media_task_late_bill_reconciled',
      targetType: 'media_task',
      targetId: taskId,
      details: {
        actualPurchaseMicroCny: parsed.data.actualPurchaseMicroCny,
        varianceCreditsMicro: res.varianceCreditsMicro,
        overAuthDeltaCreditsMicro: res.overAuthDeltaCreditsMicro,
        exceededUserCharge,
        reason: parsed.data.reason,
      },
    });
    return c.json({
      ok: true,
      taskId,
      varianceMicroCny: Math.round(
        (res.varianceCreditsMicro * 1_000_000) / Math.max(1, saleCreditsPerCnyMicro),
      ),
      varianceCreditsMicro: res.varianceCreditsMicro,
      exceededUserCharge,
    });
  });

  // Quick single-channel pause / resume for media sales (toggles media_profiles.enabled)
  router.post('/channels/:channelId/pause-sales', async (c) => {
    const channelId = c.req.param('channelId');
    const channel = deps.repo.getChannelById(channelId);
    if (!channel) {
      return c.json({ error: 'not_found', message: '渠道不存在' }, 404);
    }
    const body = await c.req.json().catch(() => null);
    const parsed = pauseSalesSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: 'invalid_request', message: '请传 paused 布尔值' }, 400);
    }
    const profiles = deps.mediaRuntime.mediaRepo.listMediaProfiles({ channelId });
    const now = Date.now();
    for (const p of profiles) {
      deps.mediaRuntime.mediaRepo.upsertMediaProfile(
        { ...p, enabled: !parsed.data.paused },
        now,
      );
    }
    deps.db.recordSecurityAudit({
      actorUserId: c.get('user')?.id ?? 'operator',
      action: parsed.data.paused
        ? 'media_channel_sales_paused'
        : 'media_channel_sales_resumed',
      targetType: 'channel',
      targetId: channelId,
      details: { affectedProfiles: profiles.length },
    });
    return c.json({
      ok: true,
      channelId,
      paused: parsed.data.paused,
      affectedProfiles: profiles.length,
    });
  });

  return router;
}
