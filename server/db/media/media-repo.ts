import {
  canTransitionMediaTaskStatus,
  isTerminalMediaTaskStatus,
  type MediaAdapterId,
  type MediaTaskInternalStatus,
} from '../../core/media/contracts.js';
import { randomHex } from '../crypto.js';
import { toPlainArray, toPlainObject } from '../sqlite.js';
import {
  encryptTaskPayload,
  type MediaAssetRole,
  type MediaAssetVisibility,
  type MediaAttemptState,
  type MediaTaskRecord,
  type MediaAttemptRecord,
  type MediaAssetRecord,
  type CreateMediaTaskInput,
  type CreateOrReplayTaskResult,
  type MediaLeaseHandle,
  type StartupRecoverySummary,
  isUniqueConstraintError,
  mapTaskRow,
  mapAttemptRow,
  mapAssetRow,
  MediaStore,
} from './media-store.js';
export * from './media-store.js';

export class MediaRepository extends MediaStore {
  public countActiveTasksForPrincipal(
    principalScope: string,
    operationGroup: 'image' | 'video',
  ): number {
    const opFilter =
      operationGroup === 'video'
        ? "operation = 'video_generate'"
        : "operation IN ('image_generate', 'image_edit')";
    const row = this.db.raw
      .prepare(
        `SELECT COUNT(*) AS cnt FROM media_tasks
         WHERE principal_scope = ?
           AND ${opFilter}
           AND status NOT IN ('succeeded', 'failed', 'cancelled')`,
      )
      .get(principalScope) as { cnt?: number } | undefined;
    return Math.trunc(Number(row?.cnt ?? 0));
  }

  public createOrReplayTask(
    input: CreateMediaTaskInput,
    options?: {
      onCreatedInTx?: (task: MediaTaskRecord) => void;
    },
  ): CreateOrReplayTaskResult {
    const now = Math.trunc(input.now ?? Date.now());
    const taskId = input.id?.trim() || `mt_${randomHex(8)}`;
    const requestId = input.requestId?.trim() || `mreq_${randomHex(8)}`;
    const encryptedPayload = input.plaintextPayload
      ? encryptTaskPayload(taskId, 1, input.plaintextPayload, this.masterSecret)
      : '';

    const lookupExisting = (): MediaTaskRecord | null => {
      const existingRow = toPlainObject(
        this.db.raw
          .prepare(
            `SELECT * FROM media_tasks
             WHERE principal_scope = ? AND idempotency_hash = ?
             LIMIT 1`,
          )
          .get(input.principalScope, input.idempotencyHash) as
          | Record<string, unknown>
          | undefined,
      );
      return existingRow ? mapTaskRow(existingRow) : null;
    };

    try {
      return this.runImmediateTx<CreateOrReplayTaskResult>(() => {
        const existing = lookupExisting();
        if (existing) {
          if (existing.requestDigest !== input.requestDigest) {
            return { kind: 'conflict', existingTaskId: existing.id };
          }
          return { kind: 'replayed', task: existing };
        }

        this.db.raw
          .prepare(
            `INSERT INTO media_tasks (
              id, request_id, principal_scope, idempotency_hash, request_digest,
              owner_user_id, api_key_id, wallet_member_id, channel_id, profile_id,
              operation, delivery_mode, execution_strategy,
              raw_requested_model, resolved_model, status, version,
              lease_owner, lease_token, lease_until,
              next_run_at, deadline_at, hold_expires_at,
              profile_snapshot_json, encrypted_payload, parent_task_id,
              auth_mode, created_at, updated_at
            ) VALUES (
              ?, ?, ?, ?, ?,
              ?, ?, ?, ?, ?,
              ?, ?, ?,
              ?, ?, 'queued', 1,
              NULL, 0, NULL,
              ?, ?, ?,
              ?, ?, ?,
              ?, ?, ?
            )`,
          )
          .run(
            taskId,
            requestId,
            input.principalScope,
            input.idempotencyHash,
            input.requestDigest,
            input.ownerUserId ?? null,
            input.apiKeyId ?? null,
            input.walletMemberId ?? null,
            input.channelId,
            input.profileId,
            input.operation,
            input.deliveryMode,
            input.executionStrategy,
            input.rawRequestedModel,
            input.resolvedModel,
            input.nextRunAt,
            input.deadlineAt,
            input.holdExpiresAt,
            input.profileSnapshotJson,
            encryptedPayload,
            input.parentTaskId ?? null,
            input.authMode,
            now,
            now,
          );

        this.appendEventInTx({
          taskId,
          eventKey: `${taskId}:created`,
          eventType: 'created',
          source: 'api',
          taskVersion: 1,
          fromStatus: null,
          toStatus: 'queued',
          reason: `created (${input.operation}/${input.executionStrategy})`,
          now,
        });

        const created = this.getTaskById(taskId)!;
        options?.onCreatedInTx?.(created);
        return { kind: 'created', task: created };
      });
    } catch (err) {
      if (isUniqueConstraintError(err)) {
        const existing = lookupExisting();
        if (existing) {
          if (existing.requestDigest !== input.requestDigest) {
            return { kind: 'conflict', existingTaskId: existing.id };
          }
          return { kind: 'replayed', task: existing };
        }
      }
      throw err;
    }
  }

  // ==========================================================================
  // Lease Claiming, Renewal & Optimistic Conditioned Transitions
  // ==========================================================================

  public claimNextDueTask(params: {
    workerId: string;
    now: number;
    leaseDurationMs: number;
    maxPerChannelActive?: number;
    excludeChannelIds?: ReadonlySet<string>;
  }): { task: MediaTaskRecord; lease: MediaLeaseHandle } | null {
    const { workerId, now, leaseDurationMs } = params;
    const maxPerChannel = params.maxPerChannelActive ?? 4;

    return this.runImmediateTx(() => {
      // Keep encrypted payloads out of the scheduler. Only fetch the winning
      // task in full, and filter busy channels before applying the limit.
      const excluded = Array.from(params.excludeChannelIds ?? []);
      const skip = excluded.length ? `AND t.channel_id NOT IN (${excluded.map(() => '?').join(',')})` : '';
      const candidate = this.db.raw.prepare(
        `SELECT t.id, t.status, t.version, t.lease_token AS leaseToken
         FROM media_tasks t
         WHERE t.status IN ('queued', 'running', 'collecting', 'settling')
           AND t.next_run_at <= ? AND t.hold_expires_at > ?
           AND (t.lease_until IS NULL OR t.lease_until <= ?)
           AND t.channel_id NOT IN (
             SELECT channel_id FROM media_tasks
             WHERE lease_until > ? AND status NOT IN ('succeeded', 'failed', 'cancelled')
             GROUP BY channel_id HAVING COUNT(*) >= ?
           ) ${skip}
         ORDER BY t.next_run_at, t.created_at LIMIT 1`,
      ).get(now, now, now, now, maxPerChannel, ...excluded) as
        | Pick<MediaTaskRecord, 'id' | 'status' | 'version' | 'leaseToken'>
        | undefined;

      if (candidate) {
        const nextVersion = candidate.version + 1;
        const nextLeaseToken = candidate.leaseToken + 1;
        const leaseUntil = now + leaseDurationMs;

        const res = this.db.raw
          .prepare(
            `UPDATE media_tasks
             SET lease_owner = ?,
                 lease_token = ?,
                 lease_until = ?,
                 version = ?,
                 updated_at = ?
             WHERE id = ?
               AND version = ?
               AND (lease_until IS NULL OR lease_until <= ?)`,
          )
          .run(
            workerId,
            nextLeaseToken,
            leaseUntil,
            nextVersion,
            now,
            candidate.id,
            candidate.version,
            now,
          );

        if (Number(res.changes) === 1) {
          this.appendEventInTx({
            taskId: candidate.id,
            eventKey: `${candidate.id}:claim:${nextLeaseToken}`,
            eventType: 'claimed',
            source: 'worker',
            taskVersion: nextVersion,
            fromStatus: candidate.status,
            toStatus: candidate.status,
            reason: `claimed by ${workerId}`,
            meta: { leaseToken: nextLeaseToken },
            now,
          });
          const updated = this.getTaskById(candidate.id)!;
          return {
            task: updated,
            lease: {
              taskId: updated.id,
              workerId,
              leaseToken: nextLeaseToken,
              version: nextVersion,
            },
          };
        }
      }
      return null;
    });
  }

  public renewTaskLease(
    lease: MediaLeaseHandle,
    leaseDurationMs: number,
    now = Date.now(),
  ): boolean {
    return this.runImmediateTx(() => {
      const res = this.db.raw
        .prepare(
          `UPDATE media_tasks
           SET lease_until = ?, updated_at = ?
           WHERE id = ? AND lease_owner = ? AND lease_token = ?
             AND status NOT IN ('succeeded', 'failed', 'cancelled')`,
        )
        .run(now + leaseDurationMs, now, lease.taskId, lease.workerId, lease.leaseToken);
      return Number(res.changes) === 1;
    });
  }

  public releaseTaskLease(
    lease: MediaLeaseHandle,
    nextRunAt: number,
    now = Date.now(),
  ): boolean {
    return this.runImmediateTx(() => {
      const res = this.db.raw
        .prepare(
          `UPDATE media_tasks
           SET lease_owner = NULL,
               lease_until = NULL,
               next_run_at = ?,
               updated_at = ?
           WHERE id = ? AND lease_owner = ? AND lease_token = ?`,
        )
        .run(nextRunAt, now, lease.taskId, lease.workerId, lease.leaseToken);
      return Number(res.changes) === 1;
    });
  }

  private recordStaleWorkerRejection(
    lease: MediaLeaseHandle,
    attemptedAction: string,
    now: number,
  ): void {
    const current = this.getTaskById(lease.taskId);
    if (!current) return;
    this.appendEventInTx({
      taskId: lease.taskId,
      eventKey: `${lease.taskId}:stale:${lease.workerId}:${lease.leaseToken}:${attemptedAction}:${now}`,
      eventType: 'stale_worker_rejected',
      source: 'worker',
      taskVersion: current.version,
      fromStatus: current.status,
      toStatus: current.status,
      reason: `stale worker ${lease.workerId} (token ${lease.leaseToken}) blocked on ${attemptedAction}`,
      now,
    });
  }

  /**
   * Persists send intent (`media_attempts.state = 'sending'` + task `submitting`)
   * BEFORE making any outbound upstream network call.
   */
  public beginSubmittingAttempt(params: {
    lease: MediaLeaseHandle;
    channelId: string;
    upstreamModel: string;
    adapterId: MediaAdapterId;
    trustedInstance: string;
    credentialRef: string;
    now: number;
    /** Optional in-transaction callback executed only when transitioning into a terminal state (`failed` / `cancelled`). */
    onTerminalInTx?: (task: MediaTaskRecord) => void;
  }):
    | { ok: true; attempt: MediaAttemptRecord; lease: MediaLeaseHandle; task: MediaTaskRecord }
    | { ok: false; stale: boolean; reason: string } {
    const { lease, now } = params;
    return this.runImmediateTx(() => {
      const task = this.getTaskById(lease.taskId);
      if (
        !task ||
        task.version !== lease.version ||
        task.leaseOwner !== lease.workerId ||
        task.leaseToken !== lease.leaseToken
      ) {
        this.recordStaleWorkerRejection(lease, 'begin_submit', now);
        return { ok: false, stale: true, reason: 'stale_lease_or_version' };
      }
      if (task.cancelRequestedAt !== null && task.status === 'queued') {
        // Honour pending cancellation before making any outbound call
        const nextVersion = task.version + 1;
        this.db.raw
          .prepare(
            `UPDATE media_tasks
             SET status = 'cancelled', version = ?, lease_owner = NULL, lease_until = NULL,
                 encrypted_payload = '', completed_at = ?, updated_at = ?
             WHERE id = ? AND version = ?`,
          )
          .run(nextVersion, now, now, task.id, task.version);
        this.db.raw
          .prepare(
            `UPDATE media_assets
             SET visibility = 'deleted', updated_at = ?
             WHERE task_id = ? AND role IN ('input', 'mask')`,
          )
          .run(now, task.id);
        this.appendEventInTx({
          taskId: task.id,
          eventKey: `${task.id}:cancelled_before_submit:${nextVersion}`,
          eventType: 'cancelled',
          source: 'worker',
          taskVersion: nextVersion,
          fromStatus: task.status,
          toStatus: 'cancelled',
          reason: 'cancelled prior to upstream submit',
          now,
        });
        const cancelledTask = this.getTaskById(task.id)!;
        params.onTerminalInTx?.(cancelledTask);
        return { ok: false, stale: false, reason: 'cancelled_before_submit' };
      }
      if (!canTransitionMediaTaskStatus(task.status, 'submitting')) {
        return {
          ok: false,
          stale: false,
          reason: `illegal_transition:${task.status}->submitting`,
        };
      }

      const nextAttemptNo = task.attemptCount + 1;
      const attemptId = `matt_${randomHex(6)}`;
      const nextVersion = task.version + 1;

      this.db.raw
        .prepare(
          `INSERT INTO media_attempts (
            id, task_id, attempt_no, channel_id, upstream_model, adapter_id,
            trusted_instance, credential_ref, state, send_started_at,
            created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'sending', ?, ?, ?)`,
        )
        .run(
          attemptId,
          task.id,
          nextAttemptNo,
          params.channelId,
          params.upstreamModel,
          params.adapterId,
          params.trustedInstance,
          params.credentialRef,
          now,
          now,
          now,
        );

      const res = this.db.raw
        .prepare(
          `UPDATE media_tasks
           SET status = 'submitting',
               attempt_count = ?,
               version = ?,
               updated_at = ?
           WHERE id = ? AND version = ? AND lease_owner = ? AND lease_token = ?`,
        )
        .run(
          nextAttemptNo,
          nextVersion,
          now,
          task.id,
          task.version,
          lease.workerId,
          lease.leaseToken,
        );
      if (Number(res.changes) !== 1) {
        throw new Error('Concurrent version conflict during beginSubmittingAttempt');
      }

      this.appendEventInTx({
        taskId: task.id,
        eventKey: `${task.id}:submit_intent:${nextAttemptNo}`,
        eventType: 'submit_intent',
        source: 'worker',
        taskVersion: nextVersion,
        fromStatus: task.status,
        toStatus: 'submitting',
        reason: `persisted attempt #${nextAttemptNo} before outbound call`,
        meta: { attemptNo: nextAttemptNo, adapterId: params.adapterId },
        now,
      });

      const updatedTask = this.getTaskById(task.id)!;
      const attempt = this.getAttemptById(attemptId)!;
      return {
        ok: true,
        attempt,
        task: updatedTask,
        lease: { ...lease, version: nextVersion },
      };
    });
  }

  public getAttemptById(attemptId: string): MediaAttemptRecord | null {
    const row = toPlainObject(
      this.db.raw
        .prepare('SELECT * FROM media_attempts WHERE id = ? LIMIT 1')
        .get(attemptId) as Record<string, unknown> | undefined,
    );
    return row ? mapAttemptRow(row) : null;
  }

  public listTaskAttempts(taskId: string): MediaAttemptRecord[] {
    const rows = toPlainArray(
      this.db.raw
        .prepare(
          'SELECT * FROM media_attempts WHERE task_id = ? ORDER BY attempt_no ASC',
        )
        .all(taskId) as Array<Record<string, unknown>>,
    );
    return rows.map(mapAttemptRow);
  }

  /**
   * Transitions a leased task to a new internal state with optional attempt
   * update, encrypted payload update (or terminal wipe), and lease release.
   */
  public transitionTaskWithLease(params: {
    lease: MediaLeaseHandle;
    toStatus: MediaTaskInternalStatus;
    eventType: string;
    source?: string;
    reason?: string;
    meta?: Record<string, unknown>;
    nextRunAt?: number;
    releaseLease?: boolean;
    incrementPollCount?: boolean;
    incrementCollectRetry?: boolean;
    progressPct?: number | null;
    plaintextPayload?: string | null; // null => keep existing; '' => wipe; non-empty => re-encrypt
    errorCode?: string;
    errorMessage?: string;
    attemptUpdate?: {
      attemptId: string;
      state: MediaAttemptState;
      acceptedAt?: number | null;
      upstreamTaskId?: string | null;
      upstreamRequestId?: string | null;
      acceptanceEvidence?: Record<string, unknown>;
      costEvidence?: Record<string, unknown>;
      errorCode?: string;
      errorSummary?: string;
    };
    now: number;
    /** Optional in-transaction callback executed only when transitioning into a terminal state (`failed` / `cancelled`). */
    onTerminalInTx?: (task: MediaTaskRecord) => void;
  }):
    | { ok: true; task: MediaTaskRecord; lease: MediaLeaseHandle }
    | { ok: false; stale: boolean; reason: string } {
    const { lease, toStatus, now } = params;
    return this.runImmediateTx(() => {
      const task = this.getTaskById(lease.taskId);
      if (
        !task ||
        task.version !== lease.version ||
        task.leaseOwner !== lease.workerId ||
        task.leaseToken !== lease.leaseToken
      ) {
        this.recordStaleWorkerRejection(lease, `transition:${toStatus}`, now);
        return { ok: false, stale: true, reason: 'stale_lease_or_version' };
      }

      if (
        task.status !== toStatus &&
        !canTransitionMediaTaskStatus(task.status, toStatus)
      ) {
        return {
          ok: false,
          stale: false,
          reason: `illegal_transition:${task.status}->${toStatus}`,
        };
      }

      const terminal = isTerminalMediaTaskStatus(toStatus);
      const nextVersion = task.version + 1;
      const releaseLease = terminal || params.releaseLease === true;

      let nextEncryptedPayload = task.encryptedPayload;
      if (terminal || params.plaintextPayload === '') {
        nextEncryptedPayload = '';
      } else if (typeof params.plaintextPayload === 'string') {
        nextEncryptedPayload = encryptTaskPayload(
          task.id,
          nextVersion,
          params.plaintextPayload,
          this.masterSecret,
        );
      }

      if (params.attemptUpdate) {
        const au = params.attemptUpdate;
        this.db.raw
          .prepare(
            `UPDATE media_attempts
             SET state = ?,
                 accepted_at = COALESCE(?, accepted_at),
                 upstream_task_id = COALESCE(?, upstream_task_id),
                 upstream_request_id = COALESCE(?, upstream_request_id),
                 acceptance_evidence_json = COALESCE(?, acceptance_evidence_json),
                 cost_evidence_json = COALESCE(?, cost_evidence_json),
                 error_code = COALESCE(?, error_code),
                 error_summary = COALESCE(?, error_summary),
                 updated_at = ?
             WHERE id = ? AND task_id = ?`,
          )
          .run(
            au.state,
            au.acceptedAt ?? null,
            au.upstreamTaskId ?? null,
            au.upstreamRequestId ?? null,
            au.acceptanceEvidence ? JSON.stringify(au.acceptanceEvidence) : null,
            au.costEvidence ? JSON.stringify(au.costEvidence) : null,
            au.errorCode ?? null,
            au.errorSummary ? au.errorSummary.slice(0, 400) : null,
            now,
            au.attemptId,
            task.id,
          );
      }

      const res = this.db.raw
        .prepare(
          `UPDATE media_tasks
           SET status = ?,
               version = ?,
               lease_owner = ?,
               lease_until = ?,
               next_run_at = ?,
               poll_count = poll_count + ?,
               collect_retry_count = collect_retry_count + ?,
               progress_pct = ?,
               encrypted_payload = ?,
               error_code = ?,
               error_message = ?,
               completed_at = ?,
               updated_at = ?
           WHERE id = ? AND version = ? AND lease_owner = ? AND lease_token = ?`,
        )
        .run(
          toStatus,
          nextVersion,
          releaseLease ? null : lease.workerId,
          releaseLease ? null : task.leaseUntil,
          params.nextRunAt ?? task.nextRunAt,
          params.incrementPollCount ? 1 : 0,
          params.incrementCollectRetry ? 1 : 0,
          params.progressPct !== undefined ? params.progressPct : task.progressPct,
          nextEncryptedPayload,
          params.errorCode ?? task.errorCode,
          (params.errorMessage ?? task.errorMessage).slice(0, 400),
          terminal ? now : task.completedAt,
          now,
          task.id,
          task.version,
          lease.workerId,
          lease.leaseToken,
        );

      if (Number(res.changes) !== 1) {
        this.recordStaleWorkerRejection(lease, `transition:${toStatus}`, now);
        return { ok: false, stale: true, reason: 'concurrent_update_lost' };
      }

      this.appendEventInTx({
        taskId: task.id,
        eventKey: `${task.id}:${params.eventType}:v${nextVersion}`,
        eventType: params.eventType,
        source: params.source ?? 'worker',
        taskVersion: nextVersion,
        fromStatus: task.status,
        toStatus,
        reason: params.reason ?? '',
        meta: params.meta,
        now,
      });

      const updated = this.getTaskById(task.id)!;
      if (terminal) {
        params.onTerminalInTx?.(updated);
      }
      return {
        ok: true,
        task: updated,
        lease: { ...lease, version: nextVersion },
      };
    });
  }

  /**
   * Atomically publishes staged output assets, marks input/mask assets deleted,
   * clears encrypted payload, invokes optional in-tx settlement callback, and
   * marks the task `succeeded`. Fenced strictly by version + leaseOwner + leaseToken.
   */
  public publishOutputsAndCompleteTask(params: {
    lease: MediaLeaseHandle;
    now: number;
    verifiedOutputs?: readonly MediaAssetRecord[];
    onSettleInTx?: (task: MediaTaskRecord, outputAssets: MediaAssetRecord[]) => void;
  }):
    | {
        ok: true;
        task: MediaTaskRecord;
        publishedAssets: MediaAssetRecord[];
        inputObjectKeysToDelete: string[];
      }
    | { ok: false; stale: boolean; reason: string } {
    const { lease, now } = params;
    return this.runImmediateTx(() => {
      const task = this.getTaskById(lease.taskId);
      if (
        !task ||
        task.version !== lease.version ||
        task.leaseOwner !== lease.workerId ||
        task.leaseToken !== lease.leaseToken
      ) {
        this.recordStaleWorkerRejection(lease, 'complete_task', now);
        return { ok: false, stale: true, reason: 'stale_lease_or_version' };
      }
      if (isTerminalMediaTaskStatus(task.status)) {
        return { ok: false, stale: true, reason: `already_terminal:${task.status}` };
      }
      if (task.status !== 'settling') {
        return {
          ok: false,
          stale: false,
          reason: `expected_settling_got:${task.status}`,
        };
      }

      const stagedOutputs = this.listTaskAssets(task.id, 'output').filter(
        (a) => a.visibility === 'staging' || a.visibility === 'published',
      );
      const verified = params.verifiedOutputs;
      if (verified && (verified.length !== stagedOutputs.length ||
        stagedOutputs.some((a, i) => a.expiresAt <= now ||
          a.objectKey !== verified[i]?.objectKey || a.sha256 !== verified[i]?.sha256))) {
        return { ok: false, stale: false, reason: 'staged_outputs_changed' };
      }
      if (stagedOutputs.length === 0) {
        return { ok: false, stale: false, reason: 'no_staged_output_assets' };
      }

      const inputAssets = this.listTaskAssets(task.id).filter(
        (a) =>
          (a.role === 'input' || a.role === 'mask') && a.visibility !== 'deleted',
      );
      const inputObjectKeysToDelete = inputAssets.map((a) => a.objectKey);

      params.onSettleInTx?.(task, stagedOutputs);

      this.db.raw
        .prepare(
          `UPDATE media_assets
           SET visibility = 'published', updated_at = ?
           WHERE task_id = ? AND role = 'output' AND visibility = 'staging'`,
        )
        .run(now, task.id);

      if (inputAssets.length > 0) {
        this.db.raw
          .prepare(
            `UPDATE media_assets
             SET visibility = 'deleted', updated_at = ?
             WHERE task_id = ? AND role IN ('input', 'mask')`,
          )
          .run(now, task.id);
      }

      const nextVersion = task.version + 1;
      const res = this.db.raw
        .prepare(
          `UPDATE media_tasks
           SET status = 'succeeded',
               version = ?,
               lease_owner = NULL,
               lease_until = NULL,
               progress_pct = 100,
               encrypted_payload = '',
               completed_at = ?,
               updated_at = ?
           WHERE id = ? AND version = ? AND lease_owner = ? AND lease_token = ?`,
        )
        .run(
          nextVersion,
          now,
          now,
          task.id,
          task.version,
          lease.workerId,
          lease.leaseToken,
        );

      if (Number(res.changes) !== 1) {
        throw new Error('Concurrent version conflict during publishOutputsAndCompleteTask');
      }

      this.appendEventInTx({
        taskId: task.id,
        eventKey: `${task.id}:settled`,
        eventType: 'settled',
        source: 'worker',
        taskVersion: nextVersion,
        fromStatus: 'settling',
        toStatus: 'succeeded',
        reason: `published ${stagedOutputs.length} output asset(s)`,
        meta: { outputCount: stagedOutputs.length },
        now,
      });

      return {
        ok: true,
        task: this.getTaskById(task.id)!,
        publishedAssets: this.listTaskAssets(task.id, 'output').filter(
          (a) => a.visibility === 'published',
        ),
        inputObjectKeysToDelete,
      };
    });
  }

  /**
   * Idempotent cancel request. Queued unclaimed tasks cancel immediately in one
   * atomic condition; in-flight tasks record `cancel_requested_at` for worker
   * arbitration; terminal tasks return unchanged.
   */
  public requestTaskCancel(
    taskId: string,
    principalScope: string,
    now = Date.now(),
    options?: {
      onCancelledInTx?: (task: MediaTaskRecord) => void;
    },
  ): { ok: true; task: MediaTaskRecord; cancelledImmediately: boolean } | { ok: false } {
    return this.runImmediateTx(() => {
      const task = this.getTaskForPrincipal(taskId, principalScope);
      if (!task) return { ok: false };
      if (isTerminalMediaTaskStatus(task.status)) {
        return { ok: true, task, cancelledImmediately: task.status === 'cancelled' };
      }

      const canImmediateCancel =
        task.status === 'queued' &&
        task.attemptCount === 0 &&
        (task.leaseUntil === null || task.leaseUntil <= now);

      if (canImmediateCancel) {
        const nextVersion = task.version + 1;
        const res = this.db.raw
          .prepare(
            `UPDATE media_tasks
             SET status = 'cancelled',
                 cancel_requested_at = COALESCE(cancel_requested_at, ?),
                 version = ?,
                 lease_owner = NULL,
                 lease_until = NULL,
                 encrypted_payload = '',
                 completed_at = ?,
                 updated_at = ?
             WHERE id = ? AND version = ? AND status = 'queued'`,
          )
          .run(now, nextVersion, now, now, task.id, task.version);

        if (Number(res.changes) === 1) {
          this.db.raw
            .prepare(
              `UPDATE media_assets
               SET visibility = 'deleted', updated_at = ?
               WHERE task_id = ? AND role IN ('input', 'mask')`,
            )
            .run(now, task.id);
          this.appendEventInTx({
            taskId: task.id,
            eventKey: `${task.id}:cancelled:v${nextVersion}`,
            eventType: 'cancelled',
            source: 'cancel',
            taskVersion: nextVersion,
            fromStatus: 'queued',
            toStatus: 'cancelled',
            reason: 'cancelled while queued',
            now,
          });
          const cancelledTask = this.getTaskById(task.id)!;
          options?.onCancelledInTx?.(cancelledTask);
          return {
            ok: true,
            task: cancelledTask,
            cancelledImmediately: true,
          };
        }
      }

      // Cancellation is an intent, not a transfer of worker ownership. The
      // outstanding submit must still be able to persist its remote ID.
      if (task.cancelRequestedAt !== null) {
        return { ok: true, task, cancelledImmediately: false };
      }
      this.db.raw.prepare(
        'UPDATE media_tasks SET cancel_requested_at = ?, updated_at = ? WHERE id = ? AND version = ?',
      ).run(now, now, task.id, task.version);
      this.appendEventInTx({
        taskId: task.id,
        eventKey: `${task.id}:cancel_requested:${task.version}`,
        eventType: 'cancel_requested',
        source: 'cancel',
        taskVersion: task.version,
        fromStatus: task.status,
        toStatus: task.status,
        reason: 'cancel requested while task active',
        now,
      });
      return {
        ok: true,
        task: this.getTaskById(task.id)!,
        cancelledImmediately: false,
      };
    });
  }

  // ==========================================================================
  // Assets Repository
  // ==========================================================================

  public upsertAsset(params: {
    id?: string;
    taskId: string;
    ownerUserId?: string | null;
    apiKeyId?: string | null;
    principalScope: string;
    role: MediaAssetRole;
    seq: number;
    objectKey: string;
    mimeType: string;
    bytes: number;
    width?: number | null;
    height?: number | null;
    sha256: string;
    visibility?: MediaAssetVisibility;
    expiresAt: number;
    now?: number;
  }): { asset: MediaAssetRecord; replacedObjectKey: string | null } {
    const now = Math.trunc(params.now ?? Date.now());
    const id = params.id?.trim() || `masset_${randomHex(6)}`;
    const visibility = params.visibility ?? 'staging';

    return this.runImmediateTx(() => {
      const prev = toPlainObject(
        this.db.raw
          .prepare(
            'SELECT object_key FROM media_assets WHERE task_id = ? AND role = ? AND seq = ? LIMIT 1',
          )
          .get(params.taskId, params.role, params.seq) as
          | Record<string, unknown>
          | undefined,
      );
      const replacedObjectKey =
        prev?.object_key && String(prev.object_key) !== params.objectKey
          ? String(prev.object_key)
          : null;

      this.db.raw
        .prepare(
          `INSERT INTO media_assets (
            id, task_id, owner_user_id, api_key_id, principal_scope, role, seq,
            object_key, mime_type, bytes, width, height, sha256,
            visibility, expires_at, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(task_id, role, seq) DO UPDATE SET
            object_key = excluded.object_key,
            mime_type = excluded.mime_type,
            bytes = excluded.bytes,
            width = excluded.width,
            height = excluded.height,
            sha256 = excluded.sha256,
            visibility = excluded.visibility,
            expires_at = excluded.expires_at,
            updated_at = excluded.updated_at`,
        )
        .run(
          id,
          params.taskId,
          params.ownerUserId ?? null,
          params.apiKeyId ?? null,
          params.principalScope,
          params.role,
          params.seq,
          params.objectKey,
          params.mimeType,
          params.bytes,
          params.width ?? null,
          params.height ?? null,
          params.sha256,
          visibility,
          params.expiresAt,
          now,
          now,
        );

      const savedRow = toPlainObject(
        this.db.raw
          .prepare(
            'SELECT * FROM media_assets WHERE task_id = ? AND role = ? AND seq = ? LIMIT 1',
          )
          .get(params.taskId, params.role, params.seq) as Record<string, unknown>,
      )!;
      return { asset: mapAssetRow(savedRow), replacedObjectKey };
    });
  }

  public getAssetById(assetId: string): MediaAssetRecord | null {
    const row = toPlainObject(
      this.db.raw
        .prepare('SELECT * FROM media_assets WHERE id = ? LIMIT 1')
        .get(assetId) as Record<string, unknown> | undefined,
    );
    return row ? mapAssetRow(row) : null;
  }

  public listTaskAssets(
    taskId: string,
    role?: MediaAssetRole,
  ): MediaAssetRecord[] {
    const rows = role
      ? (this.db.raw
          .prepare(
            'SELECT * FROM media_assets WHERE task_id = ? AND role = ? ORDER BY seq ASC',
          )
          .all(taskId, role) as Array<Record<string, unknown>>)
      : (this.db.raw
          .prepare(
            'SELECT * FROM media_assets WHERE task_id = ? ORDER BY role ASC, seq ASC',
          )
          .all(taskId) as Array<Record<string, unknown>>);
    return toPlainArray(rows).map(mapAssetRow);
  }

  public markExpiredAssetsDeleted(now = Date.now()): MediaAssetRecord[] {
    return this.runImmediateTx(() => {
      const expired = toPlainArray(
        this.db.raw
          .prepare(
            `SELECT * FROM media_assets
             WHERE visibility IN ('staging', 'published')
               AND expires_at <= ?`,
          )
          .all(now) as Array<Record<string, unknown>>,
      ).map(mapAssetRow);

      if (expired.length === 0) return [];

      this.db.raw
        .prepare(
          `UPDATE media_assets
           SET visibility = CASE WHEN visibility = 'published' THEN 'expired' ELSE 'deleted' END,
               updated_at = ?
           WHERE visibility IN ('staging', 'published')
             AND expires_at <= ?`,
        )
        .run(now, now);

      return expired;
    });
  }

  public listReferencedObjectKeys(): Set<string> {
    const rows = toPlainArray(
      this.db.raw
        .prepare(
          `SELECT object_key FROM media_assets
           WHERE visibility IN ('staging', 'published')`,
        )
        .all() as Array<Record<string, unknown>>,
    );
    return new Set(rows.map((r) => String(r.object_key)));
  }

  // ==========================================================================
  // Crash / Startup Recovery
  // ==========================================================================

  /**
   * Recovers interrupted tasks after crash/restart without EVER blindly
   * re-POSTing an attempt that may already have been accepted upstream:
   * - `submitting` + attempt has `upstream_task_id` -> `running` (resume polling same ID)
   * - `submitting` + attempt is `sending` with NO `upstream_task_id` -> `reconciling`
   * - `submitting` + NO attempt row -> `queued` (safe to submit)
   * - `queued`/`running`/`collecting`/`settling` with expired lease -> release lease & make due
   */
  public recoverOnStartup(
    now = Date.now(),
    options?: { forceReleaseAllLeases?: boolean },
  ): StartupRecoverySummary {
    const forceAll = options?.forceReleaseAllLeases === true;
    const summary: StartupRecoverySummary = {
      requeuedBeforeSubmit: 0,
      resumedRunningWithRemoteId: 0,
      movedToReconcilingUncertain: 0,
      releasedExpiredLeases: 0,
    };

    return this.runImmediateTx(() => {
      const activeTasks = toPlainArray(
        this.db.raw
          .prepare(
            `SELECT * FROM media_tasks
             WHERE status NOT IN ('succeeded', 'failed', 'cancelled', 'reconciling')
               AND (status = 'submitting' OR lease_owner IS NOT NULL OR lease_until IS NOT NULL
                    OR hold_expires_at <= ?)
               AND (? OR lease_until IS NULL OR lease_until <= ?)`,
          )
          .all(now, Number(forceAll), now) as Array<Record<string, unknown>>,
      ).map(mapTaskRow);

      for (const task of activeTasks) {
        const leaseActive =
          !forceAll && task.leaseUntil !== null && task.leaseUntil > now;
        if (leaseActive) continue;

        if (task.holdExpiresAt <= now) {
          this.db.raw.prepare(
            `UPDATE media_tasks SET status = 'reconciling', version = version + 1,
             lease_owner = NULL, lease_until = NULL, updated_at = ? WHERE id = ? AND version = ?`,
          ).run(now, task.id, task.version);
          this.appendEventInTx({
            taskId: task.id, eventKey: `${task.id}:hold_deadline:v${task.version + 1}`,
            eventType: 'reconciled', source: 'recovery', taskVersion: task.version + 1,
            fromStatus: task.status, toStatus: 'reconciling',
            reason: 'absolute hold deadline elapsed without active worker', now,
          });
          continue;
        }

        if (task.status === 'submitting') {
          const latestAttempt = this.getLatestTaskAttempt(task.id);
          const nextVersion = task.version + 1;

          if (!latestAttempt) {
            this.db.raw
              .prepare(
                `UPDATE media_tasks
                 SET status = 'queued', version = ?, lease_owner = NULL, lease_until = NULL,
                     next_run_at = ?, updated_at = ?
                 WHERE id = ? AND version = ?`,
              )
              .run(nextVersion, now, now, task.id, task.version);
            this.appendEventInTx({
              taskId: task.id,
              eventKey: `${task.id}:recover_requeue:v${nextVersion}`,
              eventType: 'lease_recovered',
              source: 'recovery',
              taskVersion: nextVersion,
              fromStatus: 'submitting',
              toStatus: 'queued',
              reason: 'crashed before persisting attempt; safely re-queued',
              now,
            });
            summary.requeuedBeforeSubmit += 1;
            continue;
          }

          if (latestAttempt.upstreamTaskId) {
            this.db.raw
              .prepare(
                `UPDATE media_tasks
                 SET status = 'running', version = ?, lease_owner = NULL, lease_until = NULL,
                     next_run_at = ?, updated_at = ?
                 WHERE id = ? AND version = ?`,
              )
              .run(nextVersion, now, now, task.id, task.version);
            this.appendEventInTx({
              taskId: task.id,
              eventKey: `${task.id}:recover_running:v${nextVersion}`,
              eventType: 'lease_recovered',
              source: 'recovery',
              taskVersion: nextVersion,
              fromStatus: 'submitting',
              toStatus: 'running',
              reason: 'recovered with existing upstream_task_id; resuming poll',
              meta: { attemptNo: latestAttempt.attemptNo },
              now,
            });
            summary.resumedRunningWithRemoteId += 1;
            continue;
          }

          // Upstream call may have succeeded before crash wrote upstream_task_id -> MUST reconcile, NEVER blind re-POST!
          this.db.raw
            .prepare(
              `UPDATE media_attempts
               SET state = 'uncertain', error_code = 'crash_during_submit',
                   error_summary = 'Process interrupted after send intent before upstream task ID was recorded',
                   updated_at = ?
               WHERE id = ? AND state = 'sending'`,
            )
            .run(now, latestAttempt.id);
          this.db.raw
            .prepare(
              `UPDATE media_tasks
               SET status = 'reconciling', version = ?, lease_owner = NULL, lease_until = NULL,
                   error_code = 'submit_outcome_uncertain',
                   error_message = 'Submission outcome uncertain after process interruption; awaiting reconciliation.',
                   updated_at = ?
               WHERE id = ? AND version = ?`,
            )
            .run(nextVersion, now, task.id, task.version);
          this.appendEventInTx({
            taskId: task.id,
            eventKey: `${task.id}:recover_reconcile:v${nextVersion}`,
            eventType: 'lease_recovered',
            source: 'recovery',
            taskVersion: nextVersion,
            fromStatus: 'submitting',
            toStatus: 'reconciling',
            reason:
              'interrupted after submit intent without upstream_task_id; moved to reconciling (no blind retry)',
            meta: { attemptNo: latestAttempt.attemptNo },
            now,
          });
          summary.movedToReconcilingUncertain += 1;
          continue;
        }

        // For queued/running/collecting/settling with stale lease: release lease and make runnable
        if (task.leaseOwner !== null || task.leaseUntil !== null) {
          const nextVersion = task.version + 1;
          this.db.raw
            .prepare(
              `UPDATE media_tasks
               SET version = ?, lease_owner = NULL, lease_until = NULL,
                   next_run_at = MIN(next_run_at, ?), updated_at = ?
               WHERE id = ? AND version = ?`,
            )
            .run(nextVersion, now, now, task.id, task.version);
          this.appendEventInTx({
            taskId: task.id,
            eventKey: `${task.id}:recover_lease:v${nextVersion}`,
            eventType: 'lease_recovered',
            source: 'recovery',
            taskVersion: nextVersion,
            fromStatus: task.status,
            toStatus: task.status,
            reason: `released stale lease in ${task.status} after restart`,
            now,
          });
          summary.releasedExpiredLeases += 1;
        }
      }

      return summary;
    });
  }

  /**
   * Expires `reconciling` tasks whose `hold_expires_at <= now` using optimistic
   * version checking so timeout release safely arbitrates against late settlement.
   */
  public expireTimedOutReconcilingTasks(
    now = Date.now(),
    onExpiredInTx?: (task: MediaTaskRecord) => void,
  ): MediaTaskRecord[] {
    const candidates = toPlainArray(
      this.db.raw
        .prepare(
          `SELECT * FROM media_tasks
           WHERE status = 'reconciling'
             AND hold_expires_at <= ?
           ORDER BY hold_expires_at ASC
           LIMIT 100`,
        )
        .all(now) as Array<Record<string, unknown>>,
    ).map(mapTaskRow);

    const expired: MediaTaskRecord[] = [];
    for (const candidate of candidates) {
      const done = this.runImmediateTx(() => {
        const current = this.getTaskById(candidate.id);
        if (
          !current ||
          current.status !== 'reconciling' ||
          current.version !== candidate.version ||
          current.holdExpiresAt > now
        ) {
          return null;
        }
        const nextVersion = current.version + 1;
        const res = this.db.raw
          .prepare(
            `UPDATE media_tasks
             SET status = 'failed',
                 version = ?,
                 lease_owner = NULL,
                 lease_until = NULL,
                 encrypted_payload = '',
                 error_code = 'reconcile_hold_expired',
                 error_message = 'Reconciliation hold deadline reached; frozen funds released.',
                 completed_at = ?,
                 updated_at = ?
             WHERE id = ? AND version = ? AND status = 'reconciling'`,
          )
          .run(nextVersion, now, now, current.id, current.version);
        if (Number(res.changes) !== 1) return null;

        this.appendEventInTx({
          taskId: current.id,
          eventKey: `${current.id}:reconcile_expired:v${nextVersion}`,
          eventType: 'expired',
          source: 'cleanup',
          taskVersion: nextVersion,
          fromStatus: 'reconciling',
          toStatus: 'failed',
          reason: 'reconciling hold deadline reached; releasing frozen funds',
          now,
        });
        const finalTask = this.getTaskById(current.id)!;
        onExpiredInTx?.(finalTask);
        return finalTask;
      });
      if (done) expired.push(done);
    }
    return expired;
  }
}
