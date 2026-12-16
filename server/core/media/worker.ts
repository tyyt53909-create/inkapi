import { createHash } from 'node:crypto';
import type {
  MediaAttemptRecord,
  MediaLeaseHandle,
  MediaRepository,
  MediaTaskRecord,
  StartupRecoverySummary,
} from '../../db/media/media-repo.js';
import {
  deserializeMediaProfileSnapshot,
  type MediaAdapterCancelResult,
  type MediaAdapterPollResult,
  type MediaAdapterSubmitResult,
  type MediaProfileSnapshot,
} from './contracts.js';
import {
  DEFAULT_MEDIA_TRIAL_LIMITS,
  computePollBackoffMs,
  type MediaTaskEncryptedPayload,
} from './state.js';
import {
  downloadFromUpstreamToStore,
  type MediaAssetStore,
} from './assets/asset-store.js';
import { inspectImageBuffer } from './assets/image-validator.js';
import type { MediaSettlementService } from './settlement.js';

export interface MediaAdapterSubmitContext {
  task: MediaTaskRecord;
  attempt: MediaAttemptRecord;
  snapshot: MediaProfileSnapshot;
  payload: MediaTaskEncryptedPayload;
  signal: AbortSignal;
}

export interface MediaAdapterPollContext {
  task: MediaTaskRecord;
  attempt: MediaAttemptRecord;
  snapshot: MediaProfileSnapshot;
  upstreamTaskId: string;
  trustedInstance: string;
  credentialRef: string;
  signal: AbortSignal;
}

export interface MediaAdapterCancelContext {
  task: MediaTaskRecord;
  attempt: MediaAttemptRecord;
  snapshot: MediaProfileSnapshot;
  upstreamTaskId: string;
  trustedInstance: string;
  credentialRef: string;
  signal: AbortSignal;
}

export interface MediaResolvedAttemptTarget {
  trustedInstance: string;
  credentialRef: string;
  allowedDownloadDomains?: readonly string[];
  allowPrivateNetwork?: boolean;
  supportsCancel?: boolean;
}

/**
 * Pure upstream protocol executor plugged into `MediaTaskWorker`.
 * Has NO authority to debit wallets, change failover policy, or loop infinitely.
 */
export interface MediaAdapterExecutor {
  resolveTarget(
    task: MediaTaskRecord,
    snapshot: MediaProfileSnapshot,
  ): MediaResolvedAttemptTarget;
  submit(ctx: MediaAdapterSubmitContext): Promise<MediaAdapterSubmitResult>;
  poll(ctx: MediaAdapterPollContext): Promise<MediaAdapterPollResult>;
  cancel?(ctx: MediaAdapterCancelContext): Promise<MediaAdapterCancelResult>;
}

export type MediaWorkerStageHookName =
  | 'before_submit_intent'
  | 'after_submit_before_record_remote_id'
  | 'after_record_remote_id'
  | 'after_asset_disk_write_before_commit';

export interface MediaTaskWorkerOptions {
  workerId: string;
  repo: MediaRepository;
  store: MediaAssetStore;
  executor: MediaAdapterExecutor;
  getSlotLimits?: () => { maxGlobalOutboundSlots: number; maxPerChannelOutboundSlots: number };
  maxGlobalOutboundSlots?: number;
  maxPerChannelOutboundSlots?: number;
  leaseDurationMs?: number;
  leaseRenewIntervalMs?: number;
  pollIntervalMs?: number;
  pollInitialMs?: number;
  pollMaxMs?: number;
  maxCollectRetries?: number;
  outputRetentionMs?: number;
  nowFn?: () => number;
  jitterSampleFn?: () => number;
  /** Optional M3 settlement service for atomic 4-tier settle/release. */
  settlement?: MediaSettlementService;
  /** Optional dynamic gate controlling whether background pumpLoop may claim tasks. */
  canClaimFn?: () => boolean;
  /** Optional post-commit hook fired after a task reaches terminal state (e.g. prune retiringKeys). */
  onTerminalCommitted?: (task: MediaTaskRecord) => void;
  /** Optional in-transaction settlement callback (M2 test stub / M3 test hook). */
  onSettleInTx?: (task: MediaTaskRecord) => void;
  /** Deterministic stage hook for M2.4 crash-window drills. */
  onStageBoundary?: (
    stage: MediaWorkerStageHookName,
    ctx: { taskId: string; status: string },
  ) => void | Promise<void>;
}

export class MediaTaskWorker {
  private readonly workerId: string;
  private readonly repo: MediaRepository;
  private readonly store: MediaAssetStore;
  private readonly executor: MediaAdapterExecutor;
  private readonly getSlotLimits?: MediaTaskWorkerOptions['getSlotLimits'];
  private readonly maxGlobalOutbound: number;
  private readonly maxPerChannelOutbound: number;
  private readonly leaseDurationMs: number;
  private readonly leaseRenewIntervalMs: number;
  private readonly pollIntervalMs: number;
  private readonly pollInitialMs: number;
  private readonly pollMaxMs: number;
  private readonly maxCollectRetries: number;
  private readonly outputRetentionMs: number;
  private readonly nowFn: () => number;
  private readonly jitterSampleFn?: () => number;
  private readonly settlement?: MediaSettlementService;
  private readonly canClaimFn?: () => boolean;
  private readonly onTerminalCommitted?: (task: MediaTaskRecord) => void;
  private readonly onSettleInTx?: (task: MediaTaskRecord) => void;
  private readonly onStageBoundary?: MediaTaskWorkerOptions['onStageBoundary'];

  private running = false;
  private stopping = false;
  private tickTimer: ReturnType<typeof setTimeout> | null = null;
  private refillScheduled = false;
  private activeInFlight = new Set<Promise<void>>();
  private activeOutboundSlots = 0;

  constructor(options: MediaTaskWorkerOptions) {
    this.getSlotLimits = options.getSlotLimits;
    this.workerId = options.workerId;
    this.repo = options.repo;
    this.store = options.store;
    this.executor = options.executor;
    this.maxGlobalOutbound = Math.max(
      1,
      Math.trunc(
        options.maxGlobalOutboundSlots ??
          DEFAULT_MEDIA_TRIAL_LIMITS.maxGlobalOutboundSlots,
      ),
    );
    this.maxPerChannelOutbound = Math.max(
      1,
      Math.trunc(
        options.maxPerChannelOutboundSlots ??
          DEFAULT_MEDIA_TRIAL_LIMITS.maxPerChannelOutboundSlots,
      ),
    );
    this.leaseDurationMs = Math.max(
      500,
      Math.trunc(
        options.leaseDurationMs ??
          DEFAULT_MEDIA_TRIAL_LIMITS.defaultLeaseDurationMs,
      ),
    );
    this.leaseRenewIntervalMs = Math.max(
      200,
      Math.trunc(
        options.leaseRenewIntervalMs ?? Math.floor(this.leaseDurationMs / 3),
      ),
    );
    this.pollIntervalMs = Math.max(20, Math.trunc(options.pollIntervalMs ?? 200));
    this.pollInitialMs =
      options.pollInitialMs ?? DEFAULT_MEDIA_TRIAL_LIMITS.defaultPollInitialMs;
    this.pollMaxMs =
      options.pollMaxMs ?? DEFAULT_MEDIA_TRIAL_LIMITS.defaultPollMaxMs;
    this.maxCollectRetries =
      options.maxCollectRetries ?? DEFAULT_MEDIA_TRIAL_LIMITS.maxCollectRetries;
    this.outputRetentionMs =
      options.outputRetentionMs ?? DEFAULT_MEDIA_TRIAL_LIMITS.outputRetentionMs;
    this.nowFn = options.nowFn ?? (() => Date.now());
    this.jitterSampleFn = options.jitterSampleFn;
    this.settlement = options.settlement;
    this.canClaimFn = options.canClaimFn;
    this.onTerminalCommitted = options.onTerminalCommitted;
    this.onSettleInTx = options.onSettleInTx;
    this.onStageBoundary = options.onStageBoundary;
  }

  public recoverOnStartup(
    now = this.nowFn(),
    options?: { forceReleaseAllLeases?: boolean },
  ): StartupRecoverySummary {
    return this.repo.recoverOnStartup(now, options);
  }

  public start(): void {
    if (this.running) return;
    this.running = true;
    this.stopping = false;
    this.scheduleNextTick();
  }

  /**
   * Stops claiming new tasks immediately and waits up to `drainTimeoutMs` for
   * active handlers to finish cleanly before shutdown closes SQLite.
   */
  public async stop(drainTimeoutMs = 5_000): Promise<void> {
    this.stopping = true;
    this.running = false;
    if (this.tickTimer) {
      clearTimeout(this.tickTimer);
      this.tickTimer = null;
    }
    if (this.activeInFlight.size === 0) return;
    await Promise.race([
      Promise.allSettled(Array.from(this.activeInFlight)),
      new Promise<void>((resolve) => {
        const t = setTimeout(resolve, Math.max(50, drainTimeoutMs));
        t.unref?.();
      }),
    ]);
  }

  private scheduleNextTick(delayMs = this.pollIntervalMs): void {
    if (!this.running || this.stopping) return;
    if (this.tickTimer) {
      if (delayMs >= this.pollIntervalMs) return;
      clearTimeout(this.tickTimer);
      this.tickTimer = null;
    }
    this.tickTimer = setTimeout(() => {
      this.tickTimer = null;
      this.refillScheduled = false;
      void this.pumpLoop();
    }, delayMs);
    this.tickTimer.unref?.();
  }

  private async pumpLoop(): Promise<void> {
    if (!this.running || this.stopping) return;
    if (this.canClaimFn && !this.canClaimFn()) {
      this.scheduleNextTick();
      return;
    }
    const limits = this.getSlotLimits?.();
    while (
      this.running &&
      !this.stopping &&
      this.activeOutboundSlots < (limits?.maxGlobalOutboundSlots ?? this.maxGlobalOutbound)
    ) {
      const claimed = this.repo.claimNextDueTask({
        workerId: this.workerId,
        now: this.nowFn(),
        leaseDurationMs: this.leaseDurationMs,
        maxPerChannelActive: limits?.maxPerChannelOutboundSlots ?? this.maxPerChannelOutbound,
      });
      if (!claimed) break;
      this.activeOutboundSlots += 1;
      const p = this.processClaimedTask(claimed.task, claimed.lease)
        .catch(() => {
          // Worker tick errors (e.g. transient DB commit failure) leave task safely for retry
        })
        .finally(() => {
          this.activeOutboundSlots = Math.max(0, this.activeOutboundSlots - 1);
          this.activeInFlight.delete(p);
          if (this.running && !this.stopping && !this.refillScheduled) {
            this.refillScheduled = true;
            this.scheduleNextTick(0);
          }
        });
      this.activeInFlight.add(p);
    }
    this.scheduleNextTick();
  }

  /**
   * Deterministic single-step execution helper (claims and processes at most 1
   * due task synchronously awaited). Ideal for tests and controlled recovery drills.
   */
  public async runOnce(now = this.nowFn()): Promise<boolean> {
    if (this.stopping) return false;
    const limits = this.getSlotLimits?.();
    if (this.activeOutboundSlots >= (limits?.maxGlobalOutboundSlots ?? this.maxGlobalOutbound)) return false;
    const claimed = this.repo.claimNextDueTask({
      workerId: this.workerId,
      now,
      leaseDurationMs: this.leaseDurationMs,
      maxPerChannelActive: limits?.maxPerChannelOutboundSlots ?? this.maxPerChannelOutbound,
    });
    if (!claimed) return false;
    this.activeOutboundSlots += 1;
    try {
      await this.processClaimedTask(claimed.task, claimed.lease);
    } finally {
      this.activeOutboundSlots = Math.max(0, this.activeOutboundSlots - 1);
    }
    return true;
  }

  /**
   * Runs one step on an already-claimed lease (exposed for deterministic
   * stale-worker / duplicate-claim race tests).
   */
  public async processClaimedTask(
    task: MediaTaskRecord,
    lease: MediaLeaseHandle,
  ): Promise<void> {
    const controller = new AbortController();
    const currentLease = lease;
    const renewTimer = setInterval(() => {
      const ok = this.repo.renewTaskLease(
        currentLease,
        this.leaseDurationMs,
        this.nowFn(),
      );
      if (!ok) {
        controller.abort('lease_lost');
      }
    }, this.leaseRenewIntervalMs);
    renewTimer.unref?.();

    try {
      const snapRes = deserializeMediaProfileSnapshot(task.profileSnapshotJson);
      if (!snapRes.ok) {
        const failNow = this.nowFn();
        this.repo.transitionTaskWithLease({
          lease: currentLease,
          toStatus: 'failed',
          eventType: 'failed',
          reason: `corrupted snapshot: ${snapRes.message}`,
          errorCode: 'invalid_media_request',
          errorMessage: snapRes.message,
          now: failNow,
          onTerminalInTx: this.makeTerminalReleaseCallback(
            'corrupted_snapshot',
            failNow,
          ),
        });
        this.settlement?.invalidateCachesAfterTx(true);
        return;
      }
      const snapshot = snapRes.snapshot;

      if (task.status === 'queued') {
        await this.handleQueued(task, currentLease, snapshot, controller.signal);
        return;
      }
      if (task.status === 'running') {
        await this.handleRunning(task, currentLease, snapshot, controller.signal);
        return;
      }
      if (task.status === 'collecting') {
        await this.handleCollecting(task, currentLease, snapshot, controller.signal);
        return;
      }
      if (task.status === 'settling') {
        await this.handleSettling(task, currentLease, snapshot);
        return;
      }
    } finally {
      clearInterval(renewTimer);
    }
  }

  private makeTerminalReleaseCallback(
    reason: string,
    now: number,
  ): ((terminalTask: MediaTaskRecord) => void) | undefined {
    if (!this.settlement) return undefined;
    return (terminalTask) => {
      if (terminalTask.authMode === 'four_tier_hold') {
        this.settlement!.releaseMediaHoldsInTx({
          task: terminalTask,
          reason,
          now,
        });
      }
    };
  }

  private decodePayload(task: MediaTaskRecord): MediaTaskEncryptedPayload | null {
    if (!task.encryptedPayload) return null;
    try {
      const raw = this.repo.decryptPayloadForTask(task);
      return JSON.parse(raw) as MediaTaskEncryptedPayload;
    } catch {
      return null;
    }
  }

  private async handleQueued(
    task: MediaTaskRecord,
    lease: MediaLeaseHandle,
    snapshot: MediaProfileSnapshot,
    signal: AbortSignal,
  ): Promise<void> {
    const now = this.nowFn();
    if (now >= task.deadlineAt) {
      this.repo.transitionTaskWithLease({
        lease,
        toStatus: 'failed',
        eventType: 'expired',
        reason: 'queued deadline exceeded before submit',
        errorCode: 'queue_timeout',
        errorMessage: 'Media task timed out while queued.',
        now,
        onTerminalInTx: this.makeTerminalReleaseCallback('queue_timeout', now),
      });
      this.settlement?.invalidateCachesAfterTx(true);
      return;
    }

    const payload = this.decodePayload(task);
    if (!payload) {
      this.repo.transitionTaskWithLease({
        lease,
        toStatus: 'failed',
        eventType: 'failed',
        reason: 'missing encrypted input payload before submit',
        errorCode: 'invalid_media_request',
        errorMessage: 'Task input payload unavailable.',
        now,
        onTerminalInTx: this.makeTerminalReleaseCallback('missing_payload', now),
      });
      this.settlement?.invalidateCachesAfterTx(true);
      return;
    }

    await this.onStageBoundary?.('before_submit_intent', {
      taskId: task.id,
      status: task.status,
    });

    const target = this.executor.resolveTarget(task, snapshot);
    const beginNow = this.nowFn();
    const began = this.repo.beginSubmittingAttempt({
      lease,
      channelId: snapshot.channelId,
      upstreamModel: snapshot.upstreamModel,
      adapterId: snapshot.adapterId,
      trustedInstance: target.trustedInstance,
      credentialRef: target.credentialRef,
      now: beginNow,
      onTerminalInTx: this.makeTerminalReleaseCallback(
        'cancelled_before_submit',
        beginNow,
      ),
    });
    if (!began.ok) {
      if (began.reason === 'cancelled_before_submit') {
        this.settlement?.invalidateCachesAfterTx(true);
      }
      return;
    }

    let result: MediaAdapterSubmitResult;
    try {
      result = await this.executor.submit({
        task: began.task,
        attempt: began.attempt,
        snapshot,
        payload,
        signal,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Upstream submit exception';
      this.repo.transitionTaskWithLease({
        lease: began.lease,
        toStatus: 'reconciling',
        eventType: 'reconciled',
        reason: `submit threw uncertain error: ${msg}`,
        errorCode: 'submit_outcome_uncertain',
        errorMessage: 'Upstream submission interrupted; awaiting reconciliation.',
        attemptUpdate: {
          attemptId: began.attempt.id,
          state: 'uncertain',
          errorCode: 'submit_exception',
          errorSummary: msg,
        },
        releaseLease: true,
        now: this.nowFn(),
      });
      return;
    }

    await this.onStageBoundary?.('after_submit_before_record_remote_id', {
      taskId: task.id,
      status: 'submitting',
    });

    const postNow = this.nowFn();
    if (result.kind === 'completed') {
      const nextPayload: MediaTaskEncryptedPayload = {
        ...payload,
        pendingOutputs: [...result.items],
        observedUsage: result.usage,
      };
      this.repo.transitionTaskWithLease({
        lease: began.lease,
        toStatus: 'collecting',
        eventType: 'submitted_sync',
        reason: `sync submit returned ${result.items.length} item(s)`,
        nextRunAt: postNow,
        releaseLease: true,
        plaintextPayload: JSON.stringify(nextPayload),
        attemptUpdate: {
          attemptId: began.attempt.id,
          state: 'completed',
          acceptedAt: postNow,
          upstreamRequestId: result.upstreamRequestId ?? null,
          costEvidence: result.upstreamCost
            ? { ...result.upstreamCost }
            : undefined,
        },
        now: postNow,
      });
      return;
    }

    if (result.kind === 'accepted') {
      const pollDelay = computePollBackoffMs({
        pollCount: 0,
        retryAfterMs: result.pollAfterMs,
        initialMs: this.pollInitialMs,
        maxMs: this.pollMaxMs,
        jitterSample: this.jitterSampleFn?.(),
      });
      const updated = this.repo.transitionTaskWithLease({
        lease: began.lease,
        toStatus: 'running',
        eventType: 'submitted_async',
        reason: 'upstream accepted async task',
        nextRunAt: Math.min(task.deadlineAt, postNow + pollDelay),
        releaseLease: true,
        attemptUpdate: {
          attemptId: began.attempt.id,
          state: 'accepted',
          acceptedAt: postNow,
          upstreamTaskId: result.upstreamTaskId,
          upstreamRequestId: result.upstreamRequestId ?? null,
        },
        now: postNow,
      });
      if (updated.ok) {
        await this.onStageBoundary?.('after_record_remote_id', {
          taskId: task.id,
          status: 'running',
        });
      }
      return;
    }

    if (result.kind === 'rejected_no_charge') {
      const failedRes = this.repo.transitionTaskWithLease({
        lease: began.lease,
        toStatus: 'failed',
        eventType: 'failed',
        reason: `upstream rejected without charge (${result.statusCode})`,
        errorCode: result.errorCode,
        errorMessage: result.message,
        attemptUpdate: {
          attemptId: began.attempt.id,
          state: 'failed',
          errorCode: result.errorCode,
          errorSummary: result.message,
        },
        now: postNow,
        onTerminalInTx: this.makeTerminalReleaseCallback(
          `rejected_no_charge:${result.errorCode}`,
          postNow,
        ),
      });
      this.settlement?.invalidateCachesAfterTx(true);
      if (failedRes.ok) this.onTerminalCommitted?.(failedRes.task);
      return;
    }

    // uncertain -> reconciling (never blind retry)
    this.repo.transitionTaskWithLease({
      lease: began.lease,
      toStatus: 'reconciling',
      eventType: 'reconciled',
      reason: result.reason,
      errorCode: 'submit_outcome_uncertain',
      errorMessage: 'Upstream submission outcome uncertain; awaiting reconciliation.',
      releaseLease: true,
      attemptUpdate: {
        attemptId: began.attempt.id,
        state: 'uncertain',
        upstreamRequestId: result.upstreamRequestId ?? null,
        errorCode: 'uncertain',
        errorSummary: result.reason,
      },
      now: postNow,
    });
  }

  private async handleRunning(
    task: MediaTaskRecord,
    lease: MediaLeaseHandle,
    snapshot: MediaProfileSnapshot,
    signal: AbortSignal,
  ): Promise<void> {
    const now = this.nowFn();
    const attempt = this.repo.getLatestTaskAttempt(task.id);
    if (!attempt || !attempt.upstreamTaskId) {
      this.repo.transitionTaskWithLease({
        lease,
        toStatus: 'reconciling',
        eventType: 'reconciled',
        reason: 'running task missing upstream_task_id',
        errorCode: 'missing_upstream_task_id',
        errorMessage: 'Task missing upstream reference; awaiting reconciliation.',
        releaseLease: true,
        now,
      });
      return;
    }

    if (now >= task.deadlineAt) {
      this.repo.transitionTaskWithLease({
        lease,
        toStatus: 'reconciling',
        eventType: 'reconciled',
        reason: 'execution deadline reached while polling upstream',
        errorCode: 'poll_deadline_exceeded',
        errorMessage: 'Upstream task exceeded execution deadline; awaiting reconciliation.',
        releaseLease: true,
        now,
      });
      return;
    }

    const target = this.executor.resolveTarget(task, snapshot);

    // If user requested cancel AND upstream supports cancel, try upstream cancel first
    if (task.cancelRequestedAt !== null && target.supportsCancel && this.executor.cancel) {
      const cancelRes = await this.executor
        .cancel({
          task,
          attempt,
          snapshot,
          upstreamTaskId: attempt.upstreamTaskId,
          trustedInstance: attempt.trustedInstance,
          credentialRef: attempt.credentialRef,
          signal,
        })
        .catch(
          (err): MediaAdapterCancelResult => ({
            kind: 'uncertain',
            reason: err instanceof Error ? err.message : 'cancel error',
          }),
        );
      if (cancelRes.kind === 'cancelled') {
        const cancelNow = this.nowFn();
        const cancelledRes = this.repo.transitionTaskWithLease({
          lease,
          toStatus: 'cancelled',
          eventType: 'cancelled',
          reason: 'upstream confirmed cancellation',
          now: cancelNow,
          onTerminalInTx: this.makeTerminalReleaseCallback(
            'upstream_cancelled',
            cancelNow,
          ),
        });
        this.settlement?.invalidateCachesAfterTx(true);
        if (cancelledRes.ok) this.onTerminalCommitted?.(cancelledRes.task);
        return;
      }
      // If already_completed or unsupported, fall through to poll for actual outcome
    }

    let pollRes: MediaAdapterPollResult;
    try {
      pollRes = await this.executor.poll({
        task,
        attempt,
        snapshot,
        upstreamTaskId: attempt.upstreamTaskId,
        trustedInstance: attempt.trustedInstance,
        credentialRef: attempt.credentialRef,
        signal,
      });
    } catch (err) {
      // Transient network error while polling -> schedule next poll with backoff
      const postNow = this.nowFn();
      const delay = computePollBackoffMs({
        pollCount: task.pollCount + 1,
        initialMs: this.pollInitialMs,
        maxMs: this.pollMaxMs,
        jitterSample: this.jitterSampleFn?.(),
      });
      this.repo.transitionTaskWithLease({
        lease,
        toStatus: 'running',
        eventType: 'polled',
        reason: `transient poll error: ${err instanceof Error ? err.message : 'network error'}`,
        nextRunAt: Math.min(task.deadlineAt, postNow + delay),
        incrementPollCount: true,
        releaseLease: true,
        now: postNow,
      });
      return;
    }

    const postNow = this.nowFn();
    if (pollRes.kind === 'processing') {
      const delay = computePollBackoffMs({
        pollCount: task.pollCount + 1,
        retryAfterMs: pollRes.pollAfterMs,
        initialMs: this.pollInitialMs,
        maxMs: this.pollMaxMs,
        jitterSample: this.jitterSampleFn?.(),
      });
      this.repo.transitionTaskWithLease({
        lease,
        toStatus: 'running',
        eventType: 'polled',
        reason: 'upstream still processing',
        progressPct: pollRes.progressPct,
        nextRunAt: Math.min(task.deadlineAt, postNow + delay),
        incrementPollCount: true,
        releaseLease: true,
        now: postNow,
      });
      return;
    }

    if (pollRes.kind === 'completed') {
      const existingPayload = this.decodePayload(task) ?? {
        prompt: '',
        size: snapshot.resolvedSpec.size,
        quality: snapshot.resolvedSpec.quality,
        style: null,
        background: null,
        outputFormat: null,
        responseFormat: null,
        durationSec: snapshot.resolvedSpec.durationSec,
        withAudio: snapshot.resolvedSpec.withAudio,
        resolution: snapshot.resolvedSpec.resolution,
        n: snapshot.resolvedSpec.n,
        inputAssets: [],
        maskAsset: null,
      };
      const nextPayload: MediaTaskEncryptedPayload = {
        ...existingPayload,
        pendingOutputs: [...pollRes.items],
        observedUsage: pollRes.usage,
      };
      this.repo.transitionTaskWithLease({
        lease,
        toStatus: 'collecting',
        eventType: 'collect_started',
        reason: `upstream completed with ${pollRes.items.length} output item(s)`,
        nextRunAt: postNow,
        releaseLease: true,
        incrementPollCount: true,
        plaintextPayload: JSON.stringify(nextPayload),
        attemptUpdate: {
          attemptId: attempt.id,
          state: 'completed',
          costEvidence: pollRes.upstreamCost
            ? { ...pollRes.upstreamCost }
            : undefined,
        },
        now: postNow,
      });
      return;
    }

    if (pollRes.kind === 'failed' && pollRes.confirmedNoDelivery) {
      const failedPollRes = this.repo.transitionTaskWithLease({
        lease,
        toStatus: 'failed',
        eventType: 'failed',
        reason: `upstream confirmed failure: ${pollRes.message}`,
        errorCode: pollRes.errorCode,
        errorMessage: pollRes.message,
        attemptUpdate: {
          attemptId: attempt.id,
          state: 'failed',
          errorCode: pollRes.errorCode,
          errorSummary: pollRes.message,
        },
        now: postNow,
        onTerminalInTx: this.makeTerminalReleaseCallback(
          `upstream_failed:${pollRes.errorCode}`,
          postNow,
        ),
      });
      this.settlement?.invalidateCachesAfterTx(true);
      if (failedPollRes.ok) this.onTerminalCommitted?.(failedPollRes.task);
      return;
    }

    // uncertain / unconfirmed failure / task 404 -> reconciling (NEVER blind re-POST)
    this.repo.transitionTaskWithLease({
      lease,
      toStatus: 'reconciling',
      eventType: 'reconciled',
      reason:
        pollRes.kind === 'uncertain'
          ? pollRes.reason
          : `unconfirmed upstream failure: ${pollRes.message}`,
      errorCode: 'poll_outcome_uncertain',
      errorMessage: 'Unable to confirm upstream task status; awaiting reconciliation.',
      releaseLease: true,
      now: postNow,
    });
  }

  private async handleCollecting(
    task: MediaTaskRecord,
    lease: MediaLeaseHandle,
    snapshot: MediaProfileSnapshot,
    signal: AbortSignal,
  ): Promise<void> {
    const now = this.nowFn();
    const payload = this.decodePayload(task);
    const pending = payload?.pendingOutputs ?? [];

    // Check if assets are already staged on disk from a prior run before crash
    const existingStaged = this.repo
      .listTaskAssets(task.id, 'output')
      .filter((a) => a.visibility === 'staging' || a.visibility === 'published');

    const verifiedExisting: number[] = [];
    for (const asset of existingStaged) {
      const st = await this.store.stat(asset.objectKey);
      if (st.exists && st.bytes === asset.bytes) {
        verifiedExisting.push(asset.seq);
      }
    }

    if (pending.length === 0 && verifiedExisting.length === 0) {
      this.repo.transitionTaskWithLease({
        lease,
        toStatus: 'reconciling',
        eventType: 'reconciled',
        reason: 'collecting stage has neither pending output locators nor staged files',
        errorCode: 'missing_collect_outputs',
        errorMessage: 'Generated outputs missing; awaiting reconciliation.',
        releaseLease: true,
        now,
      });
      return;
    }

    const target = this.executor.resolveTarget(task, snapshot);
    const maxBytesPerItem = Math.max(
      1024 * 1024,
      Math.min(snapshot.maxResponseBytes, 64 * 1024 * 1024),
    );
    const expiresAt = now + this.outputRetentionMs;
    let stagedCount = verifiedExisting.length;
    let transientError: string | null = null;
    let nonRetryableSecurityError: string | null = null;

    for (let i = 0; i < pending.length; i += 1) {
      const item = pending[i]!;
      const seq = Number.isInteger(item.index) ? item.index : i;
      if (verifiedExisting.includes(seq)) continue;

      let storedObj: { objectKey: string; bytes: number; sha256: string } | null = null;
      try {
        if (item.b64Json) {
          const decoded = Buffer.from(item.b64Json, 'base64');
          storedObj = await this.store.putBuffer(decoded, {
            maxBytes: maxBytesPerItem,
            keyPrefix: 'out',
          });
        } else if (item.url) {
          storedObj = await downloadFromUpstreamToStore(item.url, this.store, {
            maxBytes: maxBytesPerItem,
            allowedDomains: target.allowedDownloadDomains,
            allowPrivateNetwork: target.allowPrivateNetwork,
            signal,
            keyPrefix: 'out',
          });
        } else {
          continue;
        }

        // Pure-JS image structure validation for image outputs
        let width: number | null = null;
        let height: number | null = null;
        let mimeType = item.mimeType ?? 'image/png';
        if (snapshot.operation !== 'video_generate') {
          const buf = await this.store.readBuffer(
            storedObj.objectKey,
            maxBytesPerItem,
          );
          const inspected = inspectImageBuffer(buf);
          if (!inspected.ok) {
            await this.store.delete(storedObj.objectKey).catch(() => {});
            transientError = `invalid downloaded image: ${inspected.reason}`;
            continue;
          }
          width = inspected.metadata.width;
          height = inspected.metadata.height;
          mimeType = inspected.metadata.mimeType;
        }

        await this.onStageBoundary?.('after_asset_disk_write_before_commit', {
          taskId: task.id,
          status: 'collecting',
        });

        const saved = this.repo.upsertAsset({
          taskId: task.id,
          ownerUserId: task.ownerUserId,
          apiKeyId: task.apiKeyId,
          principalScope: task.principalScope,
          role: 'output',
          seq,
          objectKey: storedObj.objectKey,
          mimeType,
          bytes: storedObj.bytes,
          width,
          height,
          sha256: storedObj.sha256,
          visibility: 'staging',
          expiresAt,
          now: this.nowFn(),
        });
        if (saved.replacedObjectKey) {
          await this.store.delete(saved.replacedObjectKey).catch(() => {});
        }
        stagedCount += 1;
      } catch (err) {
        if (storedObj) {
          await this.store.delete(storedObj.objectKey).catch(() => {});
        }
        const msg =
          err instanceof Error ? err.message : 'collect download failed';
        if (
          /allowedDownloadDomains|Disallowed media download scheme|SSRF|private network|内网|回环/i.test(
            msg,
          )
        ) {
          nonRetryableSecurityError = msg;
        } else {
          transientError = msg;
        }
      }
    }

    const postNow = this.nowFn();
    if (stagedCount === 0) {
      if (nonRetryableSecurityError && !transientError) {
        this.repo.transitionTaskWithLease({
          lease,
          toStatus: 'reconciling',
          eventType: 'reconciled',
          reason: `untrusted download blocked: ${nonRetryableSecurityError}`,
          errorCode: 'untrusted_download_url',
          errorMessage: 'Upstream returned an untrusted download URL; awaiting reconciliation.',
          releaseLease: true,
          now: postNow,
        });
        return;
      }
      // Retry collecting WITHOUT re-running inference up to maxCollectRetries
      if (task.collectRetryCount + 1 <= this.maxCollectRetries) {
        const delay = computePollBackoffMs({
          pollCount: task.collectRetryCount + 1,
          initialMs: this.pollInitialMs,
          maxMs: this.pollMaxMs,
          jitterSample: this.jitterSampleFn?.(),
        });
        this.repo.transitionTaskWithLease({
          lease,
          toStatus: 'collecting',
          eventType: 'collect_retry',
          reason: `collect retry #${task.collectRetryCount + 1}: ${transientError ?? 'no valid outputs'}`,
          nextRunAt: postNow + delay,
          incrementCollectRetry: true,
          releaseLease: true,
          now: postNow,
        });
        return;
      }
      this.repo.transitionTaskWithLease({
        lease,
        toStatus: 'reconciling',
        eventType: 'reconciled',
        reason: `collect retries exhausted: ${transientError ?? 'unable to retrieve outputs'}`,
        errorCode: 'collect_failed',
        errorMessage: 'Failed to retrieve generated media outputs; awaiting reconciliation.',
        releaseLease: true,
        now: postNow,
      });
      return;
    }

    // All valid outputs are safely on disk and verified -> move to settling
    this.repo.transitionTaskWithLease({
      lease,
      toStatus: 'settling',
      eventType: 'asset_staged',
      reason: `staged ${stagedCount} verified output asset(s)`,
      nextRunAt: postNow,
      releaseLease: true,
      now: postNow,
    });
  }

  private async handleSettling(
    task: MediaTaskRecord,
    lease: MediaLeaseHandle,
    snapshot: MediaProfileSnapshot,
  ): Promise<void> {
    const staged = this.repo.listTaskAssets(task.id, 'output').filter(
      (a) => a.visibility === 'staging' || a.visibility === 'published',
    );
    const reconcile = () => this.repo.transitionTaskWithLease({
      lease, toStatus: 'reconciling', eventType: 'reconciled',
      errorCode: 'missing_collect_outputs',
      errorMessage: 'Output verification failed. Awaiting reconciliation.',
      releaseLease: true, now: this.nowFn(),
    });
    if (!staged.length || (snapshot.partialDeliveryPolicy === 'all_or_nothing' &&
        staged.length !== snapshot.resolvedSpec.n)) {
      reconcile();
      return;
    }
    // Hash outside the write transaction. Recheck the same rows at publish time.
    for (const asset of staged) {
      try {
        const hash = createHash('sha256');
        let bytes = 0;
        const stream = await this.store.openReadStream(asset.objectKey);
        for await (const chunk of stream) {
          bytes += chunk.length;
          if (bytes > asset.bytes) break;
          hash.update(chunk);
        }
        if (bytes === asset.bytes && hash.digest('hex') === asset.sha256) continue;
      } catch {
        // Missing or unreadable output must not result in a debit.
      }
      reconcile();
      return;
    }
    const now = this.nowFn();
    let res: ReturnType<MediaRepository['publishOutputsAndCompleteTask']>;
    try {
      res = this.repo.publishOutputsAndCompleteTask({
        lease,
        now,
        verifiedOutputs: staged,
        onSettleInTx: (settledTask, outputAssets) => {
          if (settledTask.authMode === 'four_tier_hold' && this.settlement) {
            this.settlement.settleMediaTaskInTx({
              task: settledTask,
              outputAssets,
              now,
            });
          }
          this.onSettleInTx?.(settledTask);
        },
      });
    } catch (err) {
      // Explicit tx rolled back (e.g. COMMIT failure or DB error): clear all caches
      this.settlement?.invalidateCachesAfterTx(false);
      throw err;
    }
    if (!res.ok) {
      if (!res.stale) reconcile();
      return;
    }
    this.settlement?.invalidateCachesAfterTx(true);
    this.onTerminalCommitted?.(res.task);

    // Delete input/mask files on disk after terminal commit
    for (const key of res.inputObjectKeysToDelete) {
      await this.store.delete(key).catch(() => {});
    }
  }
}
