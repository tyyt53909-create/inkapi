import type { Readable } from 'node:stream';
import type { CreditRoundingMode } from '../credits/units.js';
import { randomHex } from '../../db/crypto.js';
import type {
  MediaAssetRecord,
  MediaRepository,
  MediaTaskAuthMode,
  MediaTaskRecord,
} from '../../db/media/media-repo.js';
import type {
  ChannelMediaProfile,
  MediaCallerAuthContext,
} from './capabilities.js';
import {
  DEFAULT_MAX_EDIT_IMAGE_BYTES,
  createMediaError,
  deserializeMediaProfileSnapshot,
  formatIntString,
  normalizeMediaRequestInput,
  serializeMediaProfileSnapshot,
  toClientTaskStatus,
  type MediaContractError,
  type MediaTaskClientPhase,
  type MediaTaskClientStatus,
  type NormalizedImageInputAsset,
  type RawMediaRequestInput,
} from './contracts.js';
import {
  MediaBudgetLimitError,
  MediaFundingService,
  MediaInsufficientFundsError,
  MediaPrincipalForbiddenError,
} from './funding.js';
import { planMediaQuote } from './quote.js';
import type { MediaSettlementService } from './settlement.js';
import {
  DEFAULT_MEDIA_TRIAL_LIMITS,
  computeIdempotencyHash,
  computeMediaRequestDigest,
  type MediaTaskEncryptedPayload,
} from './state.js';
import {
  LocalMediaAssetStore,
  type MediaAssetStore,
} from './assets/asset-store.js';
import { inspectImageBuffer } from './assets/image-validator.js';
import {
  authorizeAssetDownload,
  issueMediaDownloadTicket,
  verifyMediaDownloadTicket,
} from './assets/tickets.js';

export interface MediaUploadedBinaryInput {
  buffer: Uint8Array;
}

export interface SubmitMediaTaskParams {
  principalScope: string;
  ownerUserId?: string | null;
  apiKeyId?: string | null;
  walletMemberId?: string | null;
  caller: MediaCallerAuthContext;
  modelAliases?: Record<string, string> | null;
  rawRequest: Omit<RawMediaRequestInput, 'inputImages' | 'maskAsset'>;
  uploadedImages?: readonly MediaUploadedBinaryInput[];
  uploadedMask?: MediaUploadedBinaryInput | null;
  profiles?: readonly ChannelMediaProfile[];
  saleCreditsPerCny: number;
  roundingMode: CreditRoundingMode;
  operatorMaxCreditsMicro?: number | null;
  availableCreditsMicro?: number | null;
  enableNativeAsync?: boolean;
  requireVerified?: boolean;
  allowPlan?: boolean;
  allowGeneralPromo?: boolean;
  allowPaidFallback?: boolean;
  now?: number;
}

export interface MediaClientAssetView {
  asset_id: string;
  index: number;
  mime_type: string;
  bytes: number;
  width: number | null;
  height: number | null;
  expires_at: number;
  expired: boolean;
  download_path: string | null;
  url: string | null;
}

export interface MediaTaskClientView {
  id: string;
  task_id: string;
  request_id: string;
  operation: string;
  model: string;
  status: MediaTaskClientStatus;
  phase: MediaTaskClientPhase;
  progress_pct: number | null;
  poll_url: string;
  created_at: number;
  updated_at: number;
  completed_at: number | null;
  cancel_requested: boolean;
  billing: {
    status: 'held' | 'settled' | 'released' | 'reconciling';
    reserved_credits_micro: string;
    settled_credits_micro?: string;
    released_credits_micro?: string;
  };
  result?: {
    data: MediaClientAssetView[];
  };
  error?: {
    code: string;
    message: string;
  };
}

export interface MediaTaskServiceOptions {
  repo: MediaRepository;
  store: MediaAssetStore;
  masterSecret: string;
  publicBaseUrl?: string | null;
  publicBaseUrlFn?: () => string | null;
  /**
   * M2 safety guard: MUST stay `false` in production so free test_stub tasks
   * can never be created without real M3 funding authorization.
   */
  allowTestStubAuth?: boolean;
  authMode?: MediaTaskAuthMode;
  funding?: MediaFundingService;
  settlement?: MediaSettlementService;
  maxActiveImageTasksPerPrincipal?: number;
  maxActiveVideoTasksPerPrincipal?: number;
  maxActiveImageTasksFn?: () => number;
  maxActiveVideoTasksFn?: () => number;
  outputRetentionMs?: number;
  nowFn?: () => number;
}

export class MediaTaskService {
  private readonly repo: MediaRepository;
  private readonly store: MediaAssetStore;
  private readonly masterSecret: string;
  private readonly publicBaseUrl: string | null;
  private readonly publicBaseUrlFn?: () => string | null;
  private readonly allowTestStubAuth: boolean;
  private readonly authMode: MediaTaskAuthMode;
  private readonly funding?: MediaFundingService;
  private readonly settlement?: MediaSettlementService;
  private readonly maxActiveImageTasks: number;
  private readonly maxActiveVideoTasks: number;
  private readonly maxActiveImageTasksFn?: () => number;
  private readonly maxActiveVideoTasksFn?: () => number;
  private readonly nowFn: () => number;

  constructor(options: MediaTaskServiceOptions) {
    this.repo = options.repo;
    this.store = options.store;
    this.masterSecret = options.masterSecret;
    this.publicBaseUrl = options.publicBaseUrl ?? null;
    this.publicBaseUrlFn = options.publicBaseUrlFn;
    this.allowTestStubAuth = options.allowTestStubAuth === true;
    this.authMode = options.authMode ?? 'four_tier_hold';
    this.funding = options.funding;
    this.settlement = options.settlement;
    this.maxActiveImageTasks =
      options.maxActiveImageTasksPerPrincipal ??
      DEFAULT_MEDIA_TRIAL_LIMITS.maxActiveImageTasksPerPrincipal;
    this.maxActiveVideoTasks =
      options.maxActiveVideoTasksPerPrincipal ??
      DEFAULT_MEDIA_TRIAL_LIMITS.maxActiveVideoTasksPerPrincipal;
    this.maxActiveImageTasksFn = options.maxActiveImageTasksFn;
    this.maxActiveVideoTasksFn = options.maxActiveVideoTasksFn;
    this.nowFn = options.nowFn ?? (() => Date.now());
  }

  public async submitAsyncTask(
    params: SubmitMediaTaskParams,
  ): Promise<
    | { ok: true; replayed: boolean; task: MediaTaskRecord; view: MediaTaskClientView }
    | { ok: false; error: MediaContractError }
  > {
    const now = Math.trunc(params.now ?? this.nowFn());

    if (this.authMode === 'test_stub' && !this.allowTestStubAuth) {
      return {
        ok: false,
        error: createMediaError(
          'no_eligible_channel',
          'Media task test_stub authorization is forbidden in production mode.',
        ),
      };
    }

    if (this.authMode === 'four_tier_hold' && !this.funding) {
      return {
        ok: false,
        error: createMediaError(
          'no_eligible_channel',
          'Media funding service is required when authMode is four_tier_hold.',
        ),
      };
    }

    if (!params.principalScope.trim()) {
      return {
        ok: false,
        error: createMediaError(
          'invalid_media_request',
          'principalScope must be non-empty.',
        ),
      };
    }

    // 1. Inspect any uploaded input images & mask with pure-JS validator BEFORE touching DB
    const inspectedImages: NormalizedImageInputAsset[] = [];
    const rawUploads = params.uploadedImages ?? [];
    for (let i = 0; i < rawUploads.length; i += 1) {
      const buf = rawUploads[i]!.buffer;
      if (buf.byteLength > DEFAULT_MAX_EDIT_IMAGE_BYTES) {
        return {
          ok: false,
          error: createMediaError(
            'payload_too_large',
            `Uploaded image #${i} exceeds per-image limit (${DEFAULT_MAX_EDIT_IMAGE_BYTES} bytes).`,
          ),
        };
      }
      const inspect = inspectImageBuffer(buf);
      if (!inspect.ok) {
        return {
          ok: false,
          error: createMediaError(
            'invalid_media_request',
            `Uploaded image #${i} invalid: ${inspect.reason}`,
          ),
        };
      }
      inspectedImages.push({
        index: i,
        mimeType: inspect.metadata.mimeType,
        bytes: inspect.metadata.bytes,
        width: inspect.metadata.width,
        height: inspect.metadata.height,
        hasAlpha: inspect.metadata.hasAlpha,
        animated: inspect.metadata.animated,
      });
    }

    let inspectedMask: NormalizedImageInputAsset | null = null;
    if (params.uploadedMask) {
      if (params.uploadedMask.buffer.byteLength > DEFAULT_MAX_EDIT_IMAGE_BYTES) {
        return {
          ok: false,
          error: createMediaError(
            'payload_too_large',
            `Uploaded mask exceeds per-image limit (${DEFAULT_MAX_EDIT_IMAGE_BYTES} bytes).`,
          ),
        };
      }
      const maskInspect = inspectImageBuffer(params.uploadedMask.buffer);
      if (!maskInspect.ok) {
        return {
          ok: false,
          error: createMediaError(
            'invalid_mask_asset',
            `Uploaded mask invalid: ${maskInspect.reason}`,
          ),
        };
      }
      inspectedMask = {
        index: 0,
        mimeType: maskInspect.metadata.mimeType,
        bytes: maskInspect.metadata.bytes,
        width: maskInspect.metadata.width,
        height: maskInspect.metadata.height,
        hasAlpha: maskInspect.metadata.hasAlpha,
        animated: maskInspect.metadata.animated,
      };
    }

    // 2. Normalize request (resolves single-pass model alias, checks Idempotency-Key)
    const norm = normalizeMediaRequestInput(
      {
        ...params.rawRequest,
        delivery: 'async',
        inputImages: inspectedImages,
        maskAsset: inspectedMask,
        hasMask: inspectedMask !== null || params.rawRequest.hasMask,
      },
      {
        modelAliases: params.modelAliases,
        requireIdempotencyKeyForAsync: true,
      },
    );
    if (!norm.ok) return norm;
    const req = norm.request;

    // 3. Stage uploaded binaries to store to get exact SHA-256 for request digest
    const stagedObjects: Array<{
      assetId: string;
      role: 'input' | 'mask';
      seq: number;
      objectKey: string;
      mimeType: string;
      bytes: number;
      width: number;
      height: number;
      sha256: string;
    }> = [];

    const cleanupStagedObjects = async () => {
      for (const obj of stagedObjects) {
        await this.store.delete(obj.objectKey).catch(() => {});
      }
    };

    try {
      for (let i = 0; i < rawUploads.length; i += 1) {
        const stored = await this.store.putBuffer(rawUploads[i]!.buffer, {
          maxBytes: DEFAULT_MAX_EDIT_IMAGE_BYTES,
          keyPrefix: 'in',
        });
        const meta = inspectedImages[i]!;
        stagedObjects.push({
          assetId: `masset_${randomHex(6)}`,
          role: 'input',
          seq: i,
          objectKey: stored.objectKey,
          mimeType: meta.mimeType,
          bytes: stored.bytes,
          width: meta.width,
          height: meta.height,
          sha256: stored.sha256,
        });
      }
      if (params.uploadedMask && inspectedMask) {
        const storedMask = await this.store.putBuffer(params.uploadedMask.buffer, {
          maxBytes: DEFAULT_MAX_EDIT_IMAGE_BYTES,
          keyPrefix: 'msk',
        });
        stagedObjects.push({
          assetId: `masset_${randomHex(6)}`,
          role: 'mask',
          seq: 0,
          objectKey: storedMask.objectKey,
          mimeType: inspectedMask.mimeType,
          bytes: storedMask.bytes,
          width: inspectedMask.width,
          height: inspectedMask.height,
          sha256: storedMask.sha256,
        });
      }

      const inputShas = stagedObjects
        .filter((s) => s.role === 'input')
        .map((s) => s.sha256);
      const maskSha =
        stagedObjects.find((s) => s.role === 'mask')?.sha256 ?? null;

      const idempotencyHash = computeIdempotencyHash(
        params.principalScope,
        req.idempotencyKey!,
      );
      const requestDigest = computeMediaRequestDigest(req, inputShas, maskSha);

      // 4. Plan capability + pure quote BEFORE reserving or creating task
      const candidateProfiles =
        params.profiles ??
        this.repo.listMediaProfiles({ operation: req.operation, onlyEnabled: true });

      const plan = planMediaQuote({
        request: req,
        caller: params.caller,
        profiles: candidateProfiles,
        pricingContext: {
          saleCreditsPerCny: params.saleCreditsPerCny,
          roundingMode: params.roundingMode,
          operatorMaxCreditsMicro: params.operatorMaxCreditsMicro,
          availableCreditsMicro: params.availableCreditsMicro,
          enableNativeAsync: params.enableNativeAsync,
          requireVerified: params.requireVerified,
          now,
        },
      });
      if (!plan.ok) {
        await cleanupStagedObjects();
        return { ok: false, error: plan.error };
      }

      // 5. Enforce per-principal active concurrency cap ONLY for genuinely new tasks
      //    (replays of existing idempotency keys must still return the original task)
      const opGroup = req.modality;
      const activeCap =
        opGroup === 'video'
          ? (this.maxActiveVideoTasksFn?.() ?? this.maxActiveVideoTasks)
          : (this.maxActiveImageTasksFn?.() ?? this.maxActiveImageTasks);

      const maskStaged = stagedObjects.find((s) => s.role === 'mask') ?? null;
      const payloadObj: MediaTaskEncryptedPayload = {
        prompt: req.prompt,
        size: plan.primary.snapshot.resolvedSpec.size,
        quality: plan.primary.snapshot.resolvedSpec.quality,
        style: req.style,
        background: req.background,
        outputFormat: req.outputFormat,
        responseFormat: req.responseFormat,
        durationSec: plan.primary.snapshot.resolvedSpec.durationSec,
        withAudio: plan.primary.snapshot.resolvedSpec.withAudio,
        resolution: plan.primary.snapshot.resolvedSpec.resolution,
        n: req.n,
        inputAssets: stagedObjects
          .filter((s) => s.role === 'input')
          .map((s) => ({
            assetId: s.assetId,
            objectKey: s.objectKey,
            mimeType: s.mimeType,
            seq: s.seq,
          })),
        maskAsset: maskStaged
          ? {
              assetId: maskStaged.assetId,
              objectKey: maskStaged.objectKey,
              mimeType: maskStaged.mimeType,
            }
          : null,
      };

      const execDeadlineMs =
        opGroup === 'video'
          ? DEFAULT_MEDIA_TRIAL_LIMITS.videoExecutionDeadlineMs
          : DEFAULT_MEDIA_TRIAL_LIMITS.imageExecutionDeadlineMs;

      const createdOrReplayed = this.repo.createOrReplayTask(
        {
          principalScope: params.principalScope,
          idempotencyHash,
          requestDigest,
          ownerUserId: params.ownerUserId ?? null,
          apiKeyId: params.apiKeyId ?? null,
          walletMemberId: params.walletMemberId ?? null,
          channelId: plan.primary.match.profile.channelId,
          profileId: plan.primary.match.profile.id,
          operation: req.operation,
          deliveryMode: 'async',
          executionStrategy: plan.primary.match.executionStrategy,
          rawRequestedModel: req.rawRequestedModel,
          resolvedModel: req.resolvedModel,
          nextRunAt: now,
          deadlineAt: now + execDeadlineMs,
          holdExpiresAt: now + DEFAULT_MEDIA_TRIAL_LIMITS.holdAbsoluteDeadlineMs,
          profileSnapshotJson: serializeMediaProfileSnapshot(plan.primary.snapshot),
          plaintextPayload: JSON.stringify(payloadObj),
          authMode: this.authMode,
          now,
        },
        {
          onCreatedInTx: (newTask) => {
            // Count includes newTask itself, so active count must be <= activeCap
            const activeNow = this.repo.countActiveTasksForPrincipal(
              params.principalScope,
              opGroup,
            );
            if (activeNow > activeCap) {
              throw new Error('MEDIA_CONCURRENCY_LIMIT');
            }

            // Bind staged input/mask assets to this task inside the same tx
            for (const st of stagedObjects) {
              this.repo.upsertAsset({
                id: st.assetId,
                taskId: newTask.id,
                ownerUserId: newTask.ownerUserId,
                apiKeyId: newTask.apiKeyId,
                principalScope: newTask.principalScope,
                role: st.role,
                seq: st.seq,
                objectKey: st.objectKey,
                mimeType: st.mimeType,
                bytes: st.bytes,
                width: st.width,
                height: st.height,
                sha256: st.sha256,
                visibility: 'staging',
                expiresAt:
                  now + DEFAULT_MEDIA_TRIAL_LIMITS.unlinkedInputRetentionMs,
                now,
              });
            }

            // Atomically reserve 4-tier holds in media_holds inside the same tx
            if (this.authMode === 'four_tier_hold' && this.funding) {
              this.funding.reserveFourTierHoldsInTx({
                task: newTask,
                snapshot: plan.primary.snapshot,
                ownerUserId: params.ownerUserId ?? null,
                walletMemberId: params.walletMemberId ?? null,
                apiKeyId: params.apiKeyId ?? null,
                allowPlan: params.allowPlan,
                allowGeneralPromo: params.allowGeneralPromo,
                allowPaidFallback: params.allowPaidFallback,
                now,
              });
            }
          },
        },
      );

      if (createdOrReplayed.kind === 'conflict') {
        await cleanupStagedObjects();
        return {
          ok: false,
          error: createMediaError(
            'idempotency_conflict',
            'Idempotency-Key was already used with a different request payload.',
            { existingTaskId: createdOrReplayed.existingTaskId },
          ),
        };
      }

      if (createdOrReplayed.kind === 'replayed') {
        // Original task already owns its own inputs -> clean up duplicate staged files
        await cleanupStagedObjects();
        return {
          ok: true,
          replayed: true,
          task: createdOrReplayed.task,
          view: this.buildClientTaskView(createdOrReplayed.task, now),
        };
      }

      return {
        ok: true,
        replayed: false,
        task: createdOrReplayed.task,
        view: this.buildClientTaskView(createdOrReplayed.task, now),
      };
    } catch (err) {
      await cleanupStagedObjects();
      if (err instanceof Error && err.message === 'MEDIA_CONCURRENCY_LIMIT') {
        return {
          ok: false,
          error: createMediaError(
            'concurrency_limit_exceeded',
            `Active ${req.modality} tasks exceeded per-user concurrency limit.`,
          ),
        };
      }
      if (err instanceof MediaInsufficientFundsError) {
        return {
          ok: false,
          error: createMediaError('insufficient_balance', err.message, {
            requiredCreditsMicro: err.requiredCreditsMicro,
            requiredMicroCny: err.requiredMicroCny,
            shortfallMicroCny: err.shortfallMicroCny,
          }),
        };
      }
      if (err instanceof MediaBudgetLimitError) {
        return {
          ok: false,
          error: createMediaError('budget_limit_exceeded', err.message, {
            scope: err.scope,
          }),
        };
      }
      if (err instanceof MediaPrincipalForbiddenError) {
        return {
          ok: false,
          error: createMediaError(err.code, err.message),
        };
      }
      if (
        err instanceof Error &&
        err.name === 'MediaAssetTooLargeError'
      ) {
        return {
          ok: false,
          error: createMediaError('payload_too_large', err.message),
        };
      }
      throw err;
    }
  }

  /**
   * Pure read-only local lookup (NEVER triggers upstream inference).
   * Cross-principal queries return `404 media_not_found`.
   */
  public getTaskView(
    taskId: string,
    principalScope: string,
    now = this.nowFn(),
  ):
    | { ok: true; task: MediaTaskRecord; view: MediaTaskClientView }
    | { ok: false; error: MediaContractError } {
    const task = this.repo.getTaskForPrincipal(taskId, principalScope);
    if (!task) {
      return {
        ok: false,
        error: createMediaError('media_not_found', 'Media task not found.'),
      };
    }
    return {
      ok: true,
      task,
      view: this.buildClientTaskView(task, now),
    };
  }

  public async cancelTask(
    taskId: string,
    principalScope: string,
    now = this.nowFn(),
  ): Promise<
    | { ok: true; task: MediaTaskRecord; view: MediaTaskClientView; cancelledImmediately: boolean }
    | { ok: false; error: MediaContractError }
  > {
    const inputAssetsBefore = this.repo
      .listTaskAssets(taskId)
      .filter((a) => a.role === 'input' || a.role === 'mask');

    const res = this.repo.requestTaskCancel(taskId, principalScope, now, {
      onCancelledInTx: (cancelledTask) => {
        if (cancelledTask.authMode === 'four_tier_hold' && this.settlement) {
          this.settlement.releaseMediaHoldsInTx({
            task: cancelledTask,
            reason: 'cancelled_while_queued',
            now,
          });
        }
      },
    });
    if (!res.ok) {
      return {
        ok: false,
        error: createMediaError('media_not_found', 'Media task not found.'),
      };
    }
    if (res.cancelledImmediately) {
      this.settlement?.invalidateCachesAfterTx(true);
      for (const a of inputAssetsBefore) {
        await this.store.delete(a.objectKey).catch(() => {});
      }
    }
    return {
      ok: true,
      task: res.task,
      view: this.buildClientTaskView(res.task, now),
      cancelledImmediately: res.cancelledImmediately,
    };
  }

  /**
   * Authorizes and opens a read stream for either an authenticated owner
   * (`principalScope`) OR a bearer-less signed download ticket (`ticket`).
   */
  public async openAuthorizedAssetDownload(params: {
    assetId?: string;
    principalScope?: string;
    ticket?: string;
    range?: { start: number; end?: number };
    now?: number;
  }): Promise<
    | { ok: true; asset: MediaAssetRecord; stream: Readable }
    | { ok: false; error: MediaContractError }
  > {
    const now = Math.trunc(params.now ?? this.nowFn());
    let targetAssetId = params.assetId ?? '';
    let targetPrincipal = params.principalScope ?? '';

    if (params.ticket !== undefined) {
      const verified = verifyMediaDownloadTicket(
        params.ticket,
        this.masterSecret,
        now,
      );
      if (!verified.ok) return verified;
      targetAssetId = verified.claims.assetId;
      targetPrincipal = verified.claims.principalScope;
    }

    if (!targetAssetId || !targetPrincipal) {
      return {
        ok: false,
        error: createMediaError('media_not_found', 'Media asset not found.'),
      };
    }

    const auth = await authorizeAssetDownload({
      repo: this.repo,
      store: this.store,
      assetId: targetAssetId,
      principalScope: targetPrincipal,
      now,
    });
    if (!auth.ok) return auth;

    const stream = await this.store.openReadStream(
      auth.asset.objectKey,
      params.range,
    );
    return { ok: true, asset: auth.asset, stream };
  }

  /**
   * Expires overdue media assets, removes their physical objects, and sweeps
   * orphan files on disk that are not referenced by any active DB record.
   */
  public async cleanupExpiredAndOrphanAssets(
    now = this.nowFn(),
    options?: { orphanGraceMs?: number },
  ): Promise<{ expiredCount: number; orphansRemoved: number; tempFilesRemoved: number }> {
    const expired = this.repo.markExpiredAssetsDeleted(now);
    for (const asset of expired) {
      await this.store.delete(asset.objectKey).catch(() => {});
    }

    const referenced = this.repo.listReferencedObjectKeys();
    const graceMs = options?.orphanGraceMs ?? 60_000;
    const diskObjects = await this.store.listObjectKeys();
    let orphansRemoved = 0;
    for (const obj of diskObjects) {
      if (referenced.has(obj.objectKey)) continue;
      if (graceMs <= 0 || now - obj.mtimeMs >= graceMs) {
        const deleted = await this.store.delete(obj.objectKey).catch(() => false);
        if (deleted) orphansRemoved += 1;
      }
    }

    let tempFilesRemoved = 0;
    if (this.store instanceof LocalMediaAssetStore) {
      tempFilesRemoved = await this.store.sweepStaleTempFiles(graceMs, now);
    }

    return {
      expiredCount: expired.length,
      orphansRemoved,
      tempFilesRemoved,
    };
  }

  public buildClientTaskView(
    task: MediaTaskRecord,
    now = this.nowFn(),
  ): MediaTaskClientView {
    const { status, phase } = toClientTaskStatus(task.status);
    const snapRes = deserializeMediaProfileSnapshot(task.profileSnapshotJson);
    const reservedCreditsMicro = snapRes.ok
      ? snapRes.snapshot.quote.reservedCreditsMicro
      : 0;

    const billingStatus: MediaTaskClientView['billing']['status'] =
      task.status === 'succeeded'
        ? 'settled'
        : task.status === 'failed' || task.status === 'cancelled'
          ? 'released'
          : task.status === 'reconciling'
            ? 'reconciling'
            : 'held';

    const pollUrl =
      task.operation === 'video_generate'
        ? `/v1/videos/${task.id}`
        : `/v1/images/tasks/${task.id}`;

    const receipt = this.settlement
      ? this.settlement.getHoldsRepo().getReceiptByTaskId(task.id)
      : this.funding
        ? this.funding.getHoldsRepo().getReceiptByTaskId(task.id)
        : null;

    const view: MediaTaskClientView = {
      id: task.id,
      task_id: task.id,
      request_id: task.requestId,
      operation: task.operation,
      model: task.rawRequestedModel,
      status,
      phase,
      progress_pct: task.progressPct,
      poll_url: pollUrl,
      created_at: task.createdAt,
      updated_at: task.updatedAt,
      completed_at: task.completedAt,
      cancel_requested: task.cancelRequestedAt !== null,
      billing: {
        status: billingStatus,
        reserved_credits_micro: formatIntString(reservedCreditsMicro),
        ...(receipt
          ? {
              settled_credits_micro: formatIntString(receipt.settledCreditsMicro),
              released_credits_micro: formatIntString(receipt.releasedCreditsMicro),
            }
          : {}),
      },
    };

    if (task.status === 'succeeded') {
      const outputs = this.repo.listTaskAssets(task.id, 'output');
      view.result = {
        data: outputs.map((asset) => {
          const isExpired =
            asset.visibility !== 'published' || asset.expiresAt <= now;
          if (isExpired) {
            return {
              asset_id: asset.id,
              index: asset.seq,
              mime_type: asset.mimeType,
              bytes: asset.bytes,
              width: asset.width,
              height: asset.height,
              expires_at: asset.expiresAt,
              expired: true,
              download_path: null,
              url: null,
            };
          }
          const effectivePublicBase =
            this.publicBaseUrlFn?.() ?? this.publicBaseUrl;
          const ticketRes = issueMediaDownloadTicket({
            assetId: asset.id,
            taskId: task.id,
            principalScope: task.principalScope,
            assetExpiresAt: asset.expiresAt,
            secret: this.masterSecret,
            publicBaseUrl: effectivePublicBase,
            now,
          });
          const authAssetPath =
            task.operation === 'video_generate'
              ? `/v1/videos/${task.id}/content`
              : `/v1/images/assets/${asset.id}`;
          return {
            asset_id: asset.id,
            index: asset.seq,
            mime_type: asset.mimeType,
            bytes: asset.bytes,
            width: asset.width,
            height: asset.height,
            expires_at: asset.expiresAt,
            expired: false,
            download_path: ticketRes.ok
              ? ticketRes.ticket.relativePath
              : authAssetPath,
            url: ticketRes.ok ? ticketRes.ticket.absoluteUrl : null,
          };
        }),
      };
    }

    if (task.status === 'failed' || task.status === 'reconciling') {
      view.error = {
        code: task.errorCode || 'media_task_failed',
        message: task.errorMessage || 'Media task did not complete.',
      };
    }

    return view;
  }
}
