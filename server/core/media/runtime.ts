import crypto from 'node:crypto';
import path from 'node:path';
import type { AppConfig } from '../../config.js';
import { isProductionEnv } from '../../config.js';
import { randomHex } from '../../db/crypto.js';
import {
  MediaHoldsRepository,
  getActiveKeyMediaHoldInWindowMicroCny,
  getActiveKeyMediaHoldMicroCny,
  getActiveMemberMediaHoldInWindowMicroCny,
  getActiveScopedPromoMediaHoldMicroCny,
  getActiveSubscriptionMediaHoldMicroCny,
  getActiveWalletGeneralPromoHoldMicroCny,
  getActiveWalletMediaHoldMicroCny,
} from '../../db/media/media-holds-repo.js';
import { MediaRepository } from '../../db/media/media-repo.js';
import {
  toMicroCnyInt,
  type ApiKeyRecord,
  type ChannelRecord,
  type FlashRepository,
  type MemberRecord,
} from '../../db/repositories.js';
import { ScopedPromoRepository } from '../../db/scoped-promo-repo.js';
import { PLATFORM_MERCHANT_ID, type FlashDatabase } from '../../db/sqlite.js';
import { getSubscriptionRepository } from '../../db/subscription-repo.js';
import { isSubscriptionEligibleForChannel } from '../billing-v019/settlement-engine.js';
import {
  cnyMicroToCreditsMicroWithTail,
  creditsPerCnyMicroToRate,
} from '../credits/units.js';
import { checkMonthlyCap } from '../quota-billing.js';
import type { RuntimeState } from '../runtime-state.js';
import { isPrivateOrReservedHostname } from '../ssrf.js';
import { getSubscriptionBucketTracker } from '../subscriptions/bucket-tracker.js';
import { computePlanRemainingQuota } from '../subscriptions/dual-track-billing.js';
import { DAY_MS, getBeijingDayStartMs } from '../time.js';
import {
  selectActiveCredentialForSubmit,
} from './adapters/credential-resolver.js';
import { MediaAdapterDispatcher } from './adapters/dispatcher.js';
import { executeRelayImagesSync } from './adapters/relay-images-sync.js';
import { LocalMediaAssetStore } from './assets/asset-store.js';
import { inspectImageBuffer } from './assets/image-validator.js';
import type {
  ChannelMediaProfile,
  MediaCallerAuthContext,
} from './capabilities.js';
import {
  DEFAULT_MAX_EDIT_IMAGE_BYTES,
  createMediaError,
  normalizeMediaRequestInput,
  type MediaContractError,
  type MediaOperation,
  type MediaProfileSnapshot,
  type NormalizedImageInputAsset,
  type RawMediaRequestInput,
} from './contracts.js';
import {
  MediaFundingService,
  creditsMicroToMicroCny,
} from './funding.js';
import { planMediaQuote, settleQuoteFromSnapshot } from './quote.js';
import { MediaTaskService, type MediaUploadedBinaryInput } from './service.js';
import { MediaSettlementService } from './settlement.js';
import { MediaTaskWorker } from './worker.js';

export interface MediaGatewayRuntimeDeps {
  config: AppConfig;
  db: FlashDatabase;
  repo: FlashRepository;
  runtime: RuntimeState;
}

export interface ExecuteSyncMediaDirectParams {
  apiKey: ApiKeyRecord;
  member: MemberRecord | null;
  rawRequest: Omit<RawMediaRequestInput, 'inputImages' | 'maskAsset'>;
  uploadedImages?: readonly MediaUploadedBinaryInput[];
  uploadedMask?: MediaUploadedBinaryInput | null;
  signal?: AbortSignal;
  now?: number;
}

export type ExecuteSyncMediaDirectResult =
  | {
      ok: true;
      requestId: string;
      channelId: string;
      upstreamModel: string;
      resolvedModel: string;
      created: number;
      data: Array<Record<string, unknown>>;
      usage?: { input_tokens?: number; output_tokens?: number; total_tokens?: number };
      settledCreditsMicro: number;
    }
  | {
      ok: false;
      error: MediaContractError;
      upstreamStatus?: number;
    };

function resolveSafePublicBaseUrl(
  rawUrl: string | null | undefined,
  config: AppConfig,
): string | null {
  const clean = (rawUrl ?? '').trim().replace(/\/+$/, '');
  if (!clean) return null;
  try {
    const parsed = new URL(clean);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    if (
      isProductionEnv(config) &&
      !config.allowInProcessLoopback &&
      isPrivateOrReservedHostname(parsed.hostname)
    ) {
      return null;
    }
    return clean;
  } catch {
    return null;
  }
}

function buildCallerContextFromApiKey(
  apiKey: ApiKeyRecord,
  allowVideo: boolean,
): MediaCallerAuthContext {
  const orgId = apiKey.orgId?.trim() || null;
  return {
    allowedModels: apiKey.allowedModels,
    scopes: apiKey.scopes,
    allowVideo,
    orgId,
    isByok: false,
  };
}

export class MediaGatewayRuntime {
  public readonly mediaRepo: MediaRepository;
  public readonly holdsRepo: MediaHoldsRepository;
  public readonly store: LocalMediaAssetStore;
  public readonly funding: MediaFundingService;
  public readonly settlement: MediaSettlementService;
  public readonly dispatcher: MediaAdapterDispatcher;
  public readonly service: MediaTaskService;
  public readonly worker: MediaTaskWorker;

  private maintenanceTimer: ReturnType<typeof setInterval> | null = null;

  constructor(private readonly deps: MediaGatewayRuntimeDeps) {
    this.mediaRepo = new MediaRepository(deps.db, deps.config.secret);
    this.holdsRepo = new MediaHoldsRepository(deps.db);
    this.store = new LocalMediaAssetStore(path.join(deps.config.dataDir, 'media'));
    this.funding = new MediaFundingService(deps.db, deps.runtime);
    this.settlement = new MediaSettlementService(
      deps.db,
      deps.repo,
      this.mediaRepo,
    );
    this.dispatcher = new MediaAdapterDispatcher({
      repo: deps.repo,
      mediaRepo: this.mediaRepo,
      runtime: deps.runtime,
      store: this.store,
      masterSecret: deps.config.secret,
    });
    this.service = new MediaTaskService({
      repo: this.mediaRepo,
      store: this.store,
      masterSecret: deps.config.secret,
      publicBaseUrlFn: () => this.resolveEffectivePublicBaseUrl(),
      authMode: 'four_tier_hold',
      funding: this.funding,
      settlement: this.settlement,
      maxActiveImageTasksFn: () =>
        deps.db.getSystemSettingsReadonly().media.maxActiveImageTasksPerPrincipal,
      maxActiveVideoTasksFn: () =>
        deps.db.getSystemSettingsReadonly().media.maxActiveVideoTasksPerPrincipal,
    });
    this.worker = new MediaTaskWorker({
      workerId: `media-worker-${process.pid}`,
      repo: this.mediaRepo,
      store: this.store,
      executor: this.dispatcher,
      settlement: this.settlement,
      getSlotLimits: () => deps.db.getSystemSettingsReadonly().media,
      canClaimFn: () =>
        deps.db.getSystemSettingsReadonly().media.workerClaimingEnabled,
      onTerminalCommitted: (task) => {
        try {
          deps.repo.pruneIdleRetiringKeys(task.channelId);
        } catch {
          // Non-fatal retiring key cleanup
        }
      },
    });
  }

  public resolveEffectivePublicBaseUrl(): string | null {
    const mediaCfg = this.deps.db.getSystemSettingsReadonly().media;
    return (
      resolveSafePublicBaseUrl(mediaCfg.publicBaseUrl, this.deps.config) ??
      resolveSafePublicBaseUrl(this.deps.config.publicBaseUrl, this.deps.config)
    );
  }

  public start(): void {
    this.worker.recoverOnStartup(Date.now());
    this.worker.start();
    if (!this.maintenanceTimer) {
      this.maintenanceTimer = setInterval(() => {
        try {
          this.settlement.expireTimedOutReconcilingTasks(Date.now());
        } catch {
          // Keep background maintenance resilient
        }
        void this.service
          .cleanupExpiredAndOrphanAssets(Date.now())
          .catch(() => {});
      }, 60_000);
      this.maintenanceTimer.unref?.();
    }
  }

  public async stop(drainTimeoutMs = 5_000): Promise<void> {
    if (this.maintenanceTimer) {
      clearInterval(this.maintenanceTimer);
      this.maintenanceTimer = null;
    }
    await this.worker.stop(drainTimeoutMs);
  }

  /**
   * Lists enabled media profiles whose underlying channel is enabled, healthy
   * (not quarantined), and allowed by the caller's group/source-type filters.
   */
  public listEligibleProfilesForCaller(params: {
    apiKey: ApiKeyRecord;
    member: MemberRecord | null;
    operation: MediaOperation;
  }): ChannelMediaProfile[] {
    const profiles = this.mediaRepo.listMediaProfiles({
      operation: params.operation,
      onlyEnabled: true,
    });
    if (profiles.length === 0) return [];

    const keyGroups =
      params.apiKey.allowedGroups && params.apiKey.allowedGroups.length > 0
        ? new Set(params.apiKey.allowedGroups)
        : null;
    const memberGroups =
      params.member?.allowedGroups && params.member.allowedGroups.length > 0
        ? new Set(params.member.allowedGroups)
        : null;
    const keySources =
      params.apiKey.allowedSourceTypes &&
      params.apiKey.allowedSourceTypes.length > 0
        ? new Set(params.apiKey.allowedSourceTypes)
        : null;
    const memberSources =
      params.member?.allowedSourceTypes &&
      params.member.allowedSourceTypes.length > 0
        ? new Set(params.member.allowedSourceTypes)
        : null;

    const out: ChannelMediaProfile[] = [];
    for (const p of profiles) {
      const ch = this.deps.repo.getChannelById(p.channelId);
      if (!ch || !ch.enabled || ch.healthStatus === 'quarantined') continue;
      if (keyGroups && !keyGroups.has(ch.channelGroup)) continue;
      if (memberGroups && !memberGroups.has(ch.channelGroup)) continue;
      if (keySources && !keySources.has(ch.sourceType)) continue;
      if (memberSources && !memberSources.has(ch.sourceType)) continue;
      out.push({
        ...p,
        channelName: ch.name,
        channelEnabled: ch.enabled,
        channelTier: ch.tier,
      });
    }
    return out;
  }

  /**
   * Returns true if `resolvedModel` has at least one active media profile
   * configured on an enabled channel (used to guard `/v1beta` & `/v1/responses`
   * against unmanaged media billing bypasses, and to route sync `/v1/images/generations`
   * when `syncProfileRoutingEnabled` is turned on).
   */
  public hasActiveMediaProfileForModel(
    resolvedModel: string,
    operation?: MediaOperation,
  ): boolean {
    const clean = resolvedModel.trim().toLowerCase();
    if (!clean) return false;
    const profiles = this.mediaRepo.listMediaProfiles({
      ...(operation ? { operation } : {}),
      onlyEnabled: true,
    });
    for (const p of profiles) {
      if (p.entryModel.trim().toLowerCase() !== clean) continue;
      const ch = this.deps.repo.getChannelById(p.channelId);
      if (ch && ch.enabled && ch.healthStatus !== 'quarantined') {
        return true;
      }
    }
    return false;
  }

  /**
   * Lightweight sync direct execution for `POST /v1/images/generations` (when
   * migrated via `syncProfileRoutingEnabled`) and `POST /v1/images/edits`:
   * - Shares M1 capability check, pure-JS image/mask validation & spec quote
   * - Reserves in-memory 4-tier leases during the upstream call (visible to
   *   concurrent chat & async media tasks, zero rows in `media_tasks`, zero disk files)
   * - Settles atomically in ONE explicit `BEGIN IMMEDIATE` tx on 200 (zero drift)
   * - Only fails over to non-price-increasing backup on definite pre-charge 4xx rejection
   */
  public async executeSyncMediaDirect(
    params: ExecuteSyncMediaDirectParams,
  ): Promise<ExecuteSyncMediaDirectResult> {
    const startTime = Math.trunc(params.now ?? Date.now());
    const settings = this.deps.db.getSystemSettingsReadonly();
    const caller = buildCallerContextFromApiKey(params.apiKey, false);

    // 1. Validate uploaded input images & mask with pure-JS validator BEFORE any upstream call
    const inspectedImages: NormalizedImageInputAsset[] = [];
    const validatedImageBuffers: Array<{ buffer: Buffer; mimeType: string }> = [];
    const rawUploads = params.uploadedImages ?? [];
    for (let i = 0; i < rawUploads.length; i += 1) {
      const buf = Buffer.from(rawUploads[i]!.buffer);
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
      validatedImageBuffers.push({
        buffer: buf,
        mimeType: inspect.metadata.mimeType,
      });
    }

    let inspectedMask: NormalizedImageInputAsset | null = null;
    let validatedMaskBuffer: { buffer: Buffer; mimeType: string } | null = null;
    if (params.uploadedMask) {
      const maskBuf = Buffer.from(params.uploadedMask.buffer);
      if (maskBuf.byteLength > DEFAULT_MAX_EDIT_IMAGE_BYTES) {
        return {
          ok: false,
          error: createMediaError(
            'payload_too_large',
            `Uploaded mask exceeds per-image limit (${DEFAULT_MAX_EDIT_IMAGE_BYTES} bytes).`,
          ),
        };
      }
      const maskInspect = inspectImageBuffer(maskBuf);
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
      validatedMaskBuffer = {
        buffer: maskBuf,
        mimeType: maskInspect.metadata.mimeType,
      };
    }

    // 2. Normalize request (resolves model alias before authorization)
    const norm = normalizeMediaRequestInput(
      {
        ...params.rawRequest,
        delivery: 'sync',
        inputImages: inspectedImages,
        maskAsset: inspectedMask,
        hasMask: inspectedMask !== null || params.rawRequest.hasMask,
      },
      {
        modelAliases: params.apiKey.modelAliases,
        requireIdempotencyKeyForAsync: false,
      },
    );
    if (!norm.ok) return norm;
    const req = norm.request;

    // 3. Plan capability + pure quote (V1 no-price-increase failover!)
    const eligibleProfiles = this.listEligibleProfilesForCaller({
      apiKey: params.apiKey,
      member: params.member,
      operation: req.operation,
    });
    const plan = planMediaQuote({
      request: req,
      caller,
      profiles: eligibleProfiles,
      pricingContext: {
        saleCreditsPerCny: settings.credits.saleCreditsPerCny,
        roundingMode: settings.credits.roundingMode,
        enableNativeAsync: false,
        requireVerified: settings.media.requireVerifiedProfiles,
        now: startTime,
      },
    });
    if (!plan.ok) {
      return { ok: false, error: plan.error };
    }

    const candidates = [plan.primary, ...plan.backups];
    const requestId = `req_${randomHex(6)}`;
    const walletMemberId =
      params.member?.id ??
      params.apiKey.memberId ??
      this.deps.repo.getUserWalletMemberId(params.apiKey.ownerUserId);

    let lastRejectedError: MediaContractError | null = null;
    let lastRejectedStatus: number | undefined;

    for (let attemptIdx = 0; attemptIdx < candidates.length; attemptIdx += 1) {
      const cand = candidates[attemptIdx]!;
      const snapshot = cand.snapshot;
      const picked = selectActiveCredentialForSubmit({
        repo: this.deps.repo,
        runtime: this.deps.runtime,
        channelId: snapshot.channelId,
        masterSecret: this.deps.config.secret,
        now: startTime,
      });
      if (!picked) {
        lastRejectedError = createMediaError(
          'no_eligible_channel',
          'Selected media channel has no available credentials.',
        );
        lastRejectedStatus = 503;
        continue;
      }

      // 4. Pre-flight 4-tier budget check & temporary in-memory lease reservation
      const reserve = this.reserveInMemorySyncMediaBudget({
        apiKey: params.apiKey,
        walletMemberId,
        ownerUserId: params.apiKey.ownerUserId,
        channel: picked.channel,
        resolvedModel: req.resolvedModel,
        snapshot,
        now: startTime,
      });
      if (!reserve.ok) {
        return { ok: false, error: reserve.error };
      }

      try {
        const execRes = await executeRelayImagesSync({
          channel: picked.channel,
          apiKey: picked.apiKey,
          snapshot,
          prompt: req.prompt,
          style: req.style,
          background: req.background,
          outputFormat: req.outputFormat,
          images: validatedImageBuffers,
          mask: validatedMaskBuffer,
          signal: params.signal,
        });

        if (execRes.submitResult.kind === 'completed') {
          const settledCreditsMicro = this.settleSyncMediaSuccessInTx({
            requestId,
            apiKey: params.apiKey,
            walletMemberId,
            ownerUserId: params.apiKey.ownerUserId,
            channel: picked.channel,
            rawRequestedModel: req.rawRequestedModel,
            resolvedModel: req.resolvedModel,
            snapshot,
            walletBlocked: reserve.walletBlocked,
            observedUsage: execRes.submitResult.usage ?? {},
            upstreamRequestId: execRes.submitResult.upstreamRequestId ?? null,
            attemptNo: attemptIdx + 1,
            startTime,
            now: Date.now(),
          });
          this.deps.runtime.markSuccess(picked.channel.id);

          const u = execRes.submitResult.usage;
          const usageOut =
            u && (u.inputTokens !== undefined || u.outputTokens !== undefined)
              ? {
                  input_tokens: u.inputTokens ?? 0,
                  output_tokens: u.outputTokens ?? 0,
                  total_tokens: (u.inputTokens ?? 0) + (u.outputTokens ?? 0),
                }
              : undefined;

          return {
            ok: true,
            requestId,
            channelId: picked.channel.id,
            upstreamModel: snapshot.upstreamModel,
            resolvedModel: req.resolvedModel,
            created: execRes.created ?? Math.floor(Date.now() / 1000),
            data: execRes.rawDataItems ?? [],
            ...(usageOut ? { usage: usageOut } : {}),
            settledCreditsMicro,
          };
        }

        if (execRes.submitResult.kind === 'rejected_no_charge') {
          lastRejectedStatus = execRes.submitResult.statusCode;
          lastRejectedError = createMediaError(
            execRes.submitResult.statusCode === 429
              ? 'concurrency_limit_exceeded'
              : 'invalid_media_request',
            execRes.submitResult.message,
          );
          // Definite pre-charge rejection: safe to try next non-price-increasing backup
          continue;
        }

        // Uncertain (5xx / timeout / parse error / empty data): NEVER blind failover!
        const uncertainReason =
          execRes.submitResult.kind === 'uncertain'
            ? execRes.submitResult.reason
            : execRes.submitResult.kind;
        return {
          ok: false,
          upstreamStatus: execRes.httpStatus ?? 502,
          error: createMediaError(
            'no_eligible_channel',
            `Upstream sync image error (${uncertainReason}); refusing blind failover.`,
          ),
        };
      } finally {
        reserve.release();
      }
    }

    return {
      ok: false,
      upstreamStatus: lastRejectedStatus ?? 503,
      error:
        lastRejectedError ??
        createMediaError(
          'no_eligible_channel',
          'No eligible media channel could fulfill the sync image request.',
        ),
    };
  }

  private reserveInMemorySyncMediaBudget(params: {
    apiKey: ApiKeyRecord;
    walletMemberId: string | null;
    ownerUserId: string | null;
    channel: ChannelRecord;
    resolvedModel: string;
    snapshot: MediaProfileSnapshot;
    now: number;
  }):
    | { ok: true; walletBlocked?: boolean; release: () => void }
    | { ok: false; error: MediaContractError } {
    const { apiKey, walletMemberId, ownerUserId, channel, snapshot, now } = params;
    const requiredCreditsMicro = snapshot.quote.reservedCreditsMicro;
    if (requiredCreditsMicro <= 0) {
      return { ok: true, release: () => {} };
    }
    const requiredMicroCny =
      snapshot.quote.saleMicroCny !== null && snapshot.quote.saleMicroCny > 0
        ? Math.max(
            snapshot.quote.saleMicroCny,
            creditsMicroToMicroCny(
              requiredCreditsMicro,
              snapshot.saleCreditsPerCnyMicro,
              'ceil',
            ),
          )
        : creditsMicroToMicroCny(
            requiredCreditsMicro,
            snapshot.saleCreditsPerCnyMicro,
            'ceil',
          );

    const freshMember = walletMemberId
      ? this.deps.repo.getMemberById(walletMemberId) ?? null
      : null;
    if (freshMember && !freshMember.enabled) {
      return {
        ok: false,
        error: createMediaError('invalid_media_request', 'Wallet member is disabled.'),
      };
    }

    const dayStart = getBeijingDayStartMs(now);
    const dayEnd = dayStart + DAY_MS;
    const keyProxyPending = this.deps.runtime.getProxyOnlyKeyPendingMicro(apiKey.id);
    const keyMediaHoldAll = getActiveKeyMediaHoldMicroCny(this.deps.db, apiKey.id);
    const keyMediaHoldToday = getActiveKeyMediaHoldInWindowMicroCny(
      this.deps.db,
      apiKey.id,
      dayStart,
      dayEnd,
    );
    const memberProxyPending = walletMemberId
      ? this.deps.runtime.getProxyOnlyMemberPendingMicro(walletMemberId)
      : 0;
    const memberMediaHoldAll = getActiveWalletMediaHoldMicroCny(
      this.deps.db,
      walletMemberId,
    );
    const memberMediaHoldToday = getActiveMemberMediaHoldInWindowMicroCny(
      this.deps.db,
      walletMemberId,
      dayStart,
      dayEnd,
    );

    if (apiKey.enforceTotalCostLimit && apiKey.totalCostLimitCny !== null) {
      if (
        toMicroCnyInt(apiKey.usedCostCny) +
          keyProxyPending +
          keyMediaHoldAll +
          requiredMicroCny >
        toMicroCnyInt(apiKey.totalCostLimitCny)
      ) {
        return {
          ok: false,
          error: createMediaError(
            'budget_limit_exceeded',
            'Total cost budget limit reached for this API key.',
          ),
        };
      }
    }

    if (apiKey.enforceDailyCostLimit && apiKey.dailyCostSoftLimitCny !== null) {
      const row = this.deps.db.raw
        .prepare(
          'SELECT COALESCE(SUM(cost_cny), 0) AS cost FROM request_logs WHERE api_key_id = ? AND created_at >= ?',
        )
        .get(apiKey.id, dayStart) as { cost?: number } | undefined;
      if (
        toMicroCnyInt(Number(row?.cost ?? 0)) +
          keyProxyPending +
          keyMediaHoldToday +
          requiredMicroCny >
        toMicroCnyInt(apiKey.dailyCostSoftLimitCny)
      ) {
        return {
          ok: false,
          error: createMediaError(
            'budget_limit_exceeded',
            'Daily cost budget limit reached for this API key.',
          ),
        };
      }
    }

    if (
      freshMember &&
      freshMember.enforceDailyCostLimit &&
      freshMember.dailyCostLimitCny !== null
    ) {
      const row = this.deps.db.raw
        .prepare(
          `SELECT COALESCE(SUM(CASE WHEN amount_cny < 0 THEN -amount_cny ELSE 0 END), 0) AS cost
           FROM ledger_entries
           WHERE account_type = 'wallet' AND account_id = ? AND kind = 'usage_charge' AND created_at >= ?`,
        )
        .get(freshMember.id, dayStart) as { cost?: number } | undefined;
      if (
        toMicroCnyInt(Number(row?.cost ?? 0)) +
          memberProxyPending +
          memberMediaHoldToday +
          requiredMicroCny >
        toMicroCnyInt(freshMember.dailyCostLimitCny)
      ) {
        return {
          ok: false,
          error: createMediaError(
            'budget_limit_exceeded',
            `Daily cost budget limit reached for member "${freshMember.name}".`,
          ),
        };
      }
    }

    const monthly = checkMonthlyCap({
      db: this.deps.db,
      apiKey,
      member: freshMember,
      keyPendingCny: (keyProxyPending + keyMediaHoldAll) / 1_000_000,
      memberPendingCny: (memberProxyPending + memberMediaHoldAll) / 1_000_000,
      reserveCostCny: requiredMicroCny / 1_000_000,
      now,
    });
    if (monthly.breach) {
      return {
        ok: false,
        error: createMediaError('budget_limit_exceeded', monthly.breach.message),
      };
    }

    // 4-tier availability check & temporary runtime lease reservation
    let rem = requiredMicroCny;
    const scopedAllocs: Array<{ grantId: string; amountMicroCny: number }> = [];
    if (rem > 0 && (ownerUserId || walletMemberId)) {
      const promoRepo = new ScopedPromoRepository(this.deps.db);
      const grants = promoRepo.listMatchingActiveGrants({
        userId: ownerUserId,
        walletMemberId,
        channelMerchantId: channel.ownerMerchantId,
        channelGroup: channel.channelGroup,
        model: params.resolvedModel,
        now,
      });
      for (const g of grants) {
        if (rem <= 0) break;
        const avail = Math.max(
          0,
          g.remainingMicroCny -
            this.deps.runtime.getProxyOnlyScopedPromoPendingMicro(g.id) -
            getActiveScopedPromoMediaHoldMicroCny(this.deps.db, g.id),
        );
        const take = Math.min(rem, avail);
        if (take > 0) {
          scopedAllocs.push({ grantId: g.id, amountMicroCny: take });
          rem -= take;
        }
      }
    }

    let walletBlocked = false;
    let planSubId: string | null = null;
    let planReserveMicro = 0;
    if (rem > 0 && (ownerUserId || walletMemberId)) {
      const subRepo = getSubscriptionRepository(this.deps.db);
      const activeSub = subRepo.getActiveSubscriptionForCaller(
        ownerUserId,
        walletMemberId,
        now,
      );
      if (
        activeSub &&
        isSubscriptionEligibleForChannel(
          activeSub.plan.code,
          activeSub.plan.allowedModels,
          params.resolvedModel,
          channel,
        )
      ) {
        walletBlocked = !activeSub.subscription.autoFallbackWallet;
        const tracker = getSubscriptionBucketTracker(this.deps.db);
        const usage = tracker.getWindowUsage(
          activeSub.subscription.id,
          activeSub.subscription.startedAt,
          now,
          activeSub.plan.durationDays * DAY_MS,
        );
        const quota = computePlanRemainingQuota({
          window5hLimitMicroCny: activeSub.plan.window5hMicroCny,
          dailyLimitMicroCny: activeSub.plan.dailyLimitMicroCny,
          monthlyLimitMicroCny: activeSub.plan.monthlyLimitMicroCny,
          used5hMicroCny: usage.window5hSpentMicroCny,
          usedDailyMicroCny: usage.dailySpentMicroCny,
          usedMonthlyMicroCny: usage.monthlySpentMicroCny,
          pendingPlanMicroCny:
            this.deps.runtime.getProxyOnlyPlanPendingMicro(
              activeSub.subscription.id,
            ) +
            getActiveSubscriptionMediaHoldMicroCny(
              this.deps.db,
              activeSub.subscription.id,
            ),
        });
        const take = Math.min(rem, quota.planRemainingMicroCny);
        if (take > 0) {
          planSubId = activeSub.subscription.id;
          planReserveMicro = take;
          rem -= take;
        }
      }
    }

    if (rem > 0 && walletBlocked) {
      return {
        ok: false,
        error: createMediaError('budget_limit_exceeded', '月卡额度不足，已开启触顶硬停，未扣钱包。'),
      };
    }
    let walletReserveMicro = 0;
    if (rem > 0 && freshMember) {
      const unlimited =
        !freshMember.enforceTotalCostLimit ||
        freshMember.totalCostLimitCny === null;
      if (unlimited) {
        walletReserveMicro = rem;
        rem = 0;
      } else {
        const spendableBefore =
          toMicroCnyInt(freshMember.totalCostLimitCny!) +
          toMicroCnyInt(freshMember.earnedCny) -
          toMicroCnyInt(freshMember.usedCostCny) -
          toMicroCnyInt(freshMember.lockedCny) -
          toMicroCnyInt(freshMember.withdrawalLockedCny ?? 0) -
          memberProxyPending -
          memberMediaHoldAll;
        const take = Math.min(rem, Math.max(0, spendableBefore));
        walletReserveMicro = take;
        rem -= take;
      }
    }

    if (rem > 0) {
      return {
        ok: false,
        error: createMediaError(
          'insufficient_balance',
          `Insufficient authorized balance for sync media request (shortfall ${rem} micro-CNY).`,
        ),
      };
    }

    const scopedLeaseId =
      scopedAllocs.length > 0
        ? this.deps.runtime.reserveScopedPromoMicro(
            scopedAllocs.map((a) => ({
              grantId: a.grantId,
              amountMicro: a.amountMicroCny,
            })),
          )
        : '';
    const planLeaseId =
      planSubId && planReserveMicro > 0
        ? this.deps.runtime.reservePlanPendingMicro(planSubId, planReserveMicro)
        : '';
    const walletLeaseId =
      walletReserveMicro > 0
        ? this.deps.runtime.reservePendingCost(
            apiKey.id,
            walletMemberId,
            walletReserveMicro / 1_000_000,
          )
        : this.deps.runtime.reservePendingCost(
            apiKey.id,
            null,
            requiredMicroCny / 1_000_000,
          );

    let released = false;
    return {
      ok: true,
      walletBlocked,
      release: () => {
        if (released) return;
        released = true;
        if (scopedLeaseId) this.deps.runtime.releaseScopedPromoMicro(scopedLeaseId);
        if (planLeaseId) this.deps.runtime.releasePlanPendingMicro(planLeaseId);
        if (walletLeaseId) this.deps.runtime.releasePendingCost(walletLeaseId);
      },
    };
  }

  private settleSyncMediaSuccessInTx(params: {
    requestId: string;
    apiKey: ApiKeyRecord;
    walletMemberId: string | null;
    ownerUserId: string | null;
    channel: ChannelRecord;
    rawRequestedModel: string;
    resolvedModel: string;
    snapshot: MediaProfileSnapshot;
    walletBlocked?: boolean;
    observedUsage: {
      deliveredUnits?: number;
      inputTokens?: number;
      outputTokens?: number;
    };
    upstreamRequestId: string | null;
    attemptNo: number;
    startTime: number;
    now: number;
  }): number {
    const { snapshot, now } = params;
    const quoteRes = settleQuoteFromSnapshot(snapshot, params.observedUsage);
    if (!quoteRes.ok) {
      throw new Error(`Sync media settlement failed: ${quoteRes.error.message}`);
    }

    let totalCredits = quoteRes.userChargedCreditsMicro;
    const totalMicroCny =
      totalCredits === 0
        ? 0
        : quoteRes.saleMicroCny !== null && quoteRes.overAuthDeltaCreditsMicro === 0
          ? quoteRes.saleMicroCny
          : creditsMicroToMicroCny(
              totalCredits,
              snapshot.saleCreditsPerCnyMicro,
              snapshot.roundingMode,
            );
    const overAuthMicroCny =
      quoteRes.overAuthDeltaCreditsMicro > 0
        ? creditsMicroToMicroCny(
            quoteRes.overAuthDeltaCreditsMicro,
            snapshot.saleCreditsPerCnyMicro,
            snapshot.roundingMode,
          )
        : 0;

    try {
      this.mediaRepo.runImmediateTx(() => {
        let walletBlocked = params.walletBlocked;
        let rem = totalMicroCny;
        let scopedMicro = 0;
        let scopedGrants: Array<{
          grantId: string;
          grantLabel: string;
          consumedMicroCny: number;
        }> = [];
        let planMicro = 0;
        let subId: string | null = null;
        let planCode: string | null = null;
        let generalPromoMicro = 0;
        let paidMicro = 0;

        if (rem > 0 && (params.ownerUserId || params.walletMemberId)) {
          const promoRepo = new ScopedPromoRepository(this.deps.db);
          const grants = promoRepo.listMatchingActiveGrants({
            userId: params.ownerUserId,
            walletMemberId: params.walletMemberId,
            channelMerchantId: params.channel.ownerMerchantId,
            channelGroup: params.channel.channelGroup,
            model: params.resolvedModel,
            now,
          });
          for (const g of grants) {
            if (rem <= 0) break;
            const held = getActiveScopedPromoMediaHoldMicroCny(this.deps.db, g.id);
            const avail = Math.max(0, g.remainingMicroCny - held);
            const take = Math.min(rem, avail);
            if (take > 0) {
              const c = promoRepo.consumeLockedGrantByIdInTransaction({
                grantId: g.id,
                amountMicroCny: take,
                now,
              });
              scopedMicro += c.consumedMicroCny;
              scopedGrants.push({
                grantId: g.id,
                grantLabel: c.grantLabel,
                consumedMicroCny: c.consumedMicroCny,
              });
              rem -= c.consumedMicroCny;
            }
          }
        }

        if (rem > 0 && (params.ownerUserId || params.walletMemberId)) {
          const subRepo = getSubscriptionRepository(this.deps.db);
          const activeSub = subRepo.getActiveSubscriptionForCaller(
            params.ownerUserId,
            params.walletMemberId,
            now,
          );
          if (
            activeSub &&
            isSubscriptionEligibleForChannel(
              activeSub.plan.code,
              activeSub.plan.allowedModels,
              params.resolvedModel,
              params.channel,
            )
          ) {
            walletBlocked ||= !activeSub.subscription.autoFallbackWallet;
            const tracker = getSubscriptionBucketTracker(this.deps.db);
            const usage = tracker.getWindowUsage(
              activeSub.subscription.id,
              activeSub.subscription.startedAt,
              now,
              activeSub.plan.durationDays * DAY_MS,
            );
            const quota = computePlanRemainingQuota({
              window5hLimitMicroCny: activeSub.plan.window5hMicroCny,
              dailyLimitMicroCny: activeSub.plan.dailyLimitMicroCny,
              monthlyLimitMicroCny: activeSub.plan.monthlyLimitMicroCny,
              used5hMicroCny: usage.window5hSpentMicroCny,
              usedDailyMicroCny: usage.dailySpentMicroCny,
              usedMonthlyMicroCny: usage.monthlySpentMicroCny,
              pendingPlanMicroCny: getActiveSubscriptionMediaHoldMicroCny(
                this.deps.db,
                activeSub.subscription.id,
              ),
            });
            const take = Math.min(rem, quota.planRemainingMicroCny);
            if (take > 0) {
              tracker.recordUsage({
                subscriptionId: activeSub.subscription.id,
                spentMicroCny: take,
                tokens: 0,
                requestCount: 1,
                bucketTimestampMs: params.startTime,
                now,
                inTransaction: true,
              });
              planMicro = take;
              subId = activeSub.subscription.id;
              planCode = activeSub.plan.code;
              rem -= take;
            }
          }
        }

        // A plan can expire or exhaust during inference. Never spill into a blocked wallet.
        const absorbed = walletBlocked ? rem : 0;
        rem -= absorbed;
        if (absorbed > 0) {
          totalCredits = Math.min(totalCredits, cnyMicroToCreditsMicroWithTail(
            totalMicroCny - absorbed, snapshot.saleCreditsPerCnyMicro, snapshot.roundingMode,
          ).creditsMicro);
        }
        if (rem > 0 && params.walletMemberId) {
          const mRow = this.deps.db.raw
            .prepare(
              `SELECT promo_credit_cny, promo_used_cny FROM members WHERE id = ? LIMIT 1`,
            )
            .get(params.walletMemberId) as
            | { promo_credit_cny: number; promo_used_cny: number }
            | undefined;
          const activePromoHold = getActiveWalletGeneralPromoHoldMicroCny(
            this.deps.db,
            params.walletMemberId,
          );
          const availPromo = mRow
            ? Math.max(
                0,
                toMicroCnyInt(Number(mRow.promo_credit_cny ?? 0)) -
                  toMicroCnyInt(Number(mRow.promo_used_cny ?? 0)) -
                  activePromoHold,
              )
            : 0;
          generalPromoMicro = Math.min(rem, availPromo);
          rem -= generalPromoMicro;
          paidMicro = rem;
          rem = 0;
        }

        const generalPromoCredits = cnyMicroToCreditsMicroWithTail(
          generalPromoMicro,
          snapshot.saleCreditsPerCnyMicro,
          snapshot.roundingMode,
        ).creditsMicro;
        const paidCredits = Math.max(
          0,
          cnyMicroToCreditsMicroWithTail(
            generalPromoMicro + paidMicro,
            snapshot.saleCreditsPerCnyMicro,
            snapshot.roundingMode,
          ).creditsMicro - generalPromoCredits,
        );
        const saleCreditsPerCny = creditsPerCnyMicroToRate(
          snapshot.saleCreditsPerCnyMicro,
        );

        this.deps.repo.recordSettledMediaRequestInTx({
          requestId: params.requestId,
          taskId: `sync_${params.requestId}`,
          apiKeyId: params.apiKey.id,
          ownerUserId: params.ownerUserId,
          walletMemberId: params.walletMemberId,
          channelId: params.channel.id,
          servedChannelId: params.channel.id,
          clientProtocol: 'media-images',
          upstreamProtocol: snapshot.adapterId,
          requestModel: params.rawRequestedModel,
          routableModel: params.resolvedModel,
          upstreamModel: snapshot.upstreamModel,
          deliveredUnits: quoteRes.deliveredUnits,
          inputTokens: params.observedUsage.inputTokens ?? 0,
          outputTokens: params.observedUsage.outputTokens ?? 0,
          durationMs: Math.max(0, now - params.startTime),
          attempts: params.attemptNo,
          billingSource: `media_sync:${snapshot.pricing.priceSource}:${snapshot.pricing.meteringMode}`,
          priceVersion: snapshot.profileVersion,
          saleCreditsPerCny,
          roundingMode: snapshot.roundingMode,
          firstQuoteCreditsMicro: snapshot.quote.reservedCreditsMicro,
          authorizedMaxCreditsMicro: snapshot.authorizedMaxCreditsMicro,
          allowPlan: planMicro > 0,
          allowGeneralPromo: !walletBlocked,
          allowPaidFallback: !walletBlocked,
          scopedPromoMicroCny: scopedMicro,
          planMicroCny: planMicro,
          generalPromoMicroCny: generalPromoMicro,
          paidMicroCny: paidMicro,
          overAuthAbsorbMicroCny: overAuthMicroCny + absorbed,
          generalPromoCreditsMicro: generalPromoCredits,
          paidCreditsMicro: paidCredits,
          totalSettledCreditsMicro: totalCredits,
          overAuthDeltaCreditsMicro: quoteRes.overAuthDeltaCreditsMicro,
          scopedPromoGrants: scopedGrants,
          subscriptionId: subId,
          planCode,
          meta: {
            delivery: 'sync',
            operation: snapshot.operation,
            deliveredUnits: quoteRes.deliveredUnits,
          },
          now,
        });

        const costId = `ccr_${crypto.randomBytes(6).toString('hex')}`;
        this.deps.db.raw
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
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, 0, 0, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, 0, NULL, NULL, '', ?)`,
          )
          .run(
            costId,
            now,
            now,
            params.requestId,
            params.attemptNo,
            params.channel.id,
            params.rawRequestedModel,
            snapshot.upstreamModel,
            params.upstreamRequestId,
            `media_sync:${snapshot.pricing.priceSource}`,
            quoteRes.purchaseCostMicroCny !== null ? 'confirmed' : 'estimated',
            snapshot.profileVersion,
            Math.max(0, Math.trunc(params.observedUsage.inputTokens ?? 0)),
            Math.max(0, Math.trunc(params.observedUsage.outputTokens ?? 0)),
            snapshot.pricing.purchaseCurrency ?? 'CNY',
            snapshot.pricing.purchaseFxMicroCnyPerUnit !== undefined
              ? snapshot.pricing.purchaseFxMicroCnyPerUnit / 1_000_000
              : 1,
            quoteRes.purchaseCostMicroCny,
            snapshot.pricing.saleMultiplierMicro !== undefined
              ? snapshot.pricing.saleMultiplierMicro / 1_000_000
              : 1,
            saleCreditsPerCny,
            totalCredits,
            totalMicroCny - absorbed,
            quoteRes.purchaseCostMicroCny !== null ? 1 : 0,
            JSON.stringify({
              delivery: 'sync',
              operation: snapshot.operation,
              deliveredUnits: quoteRes.deliveredUnits,
            }),
          );
      });
      this.settlement.invalidateCachesAfterTx(true);
      return totalCredits;
    } catch (err) {
      this.settlement.invalidateCachesAfterTx(false);
      throw err;
    }
  }
}
