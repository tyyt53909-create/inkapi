import crypto from 'node:crypto';
import type { FlashDatabase } from '../../db/sqlite.js';
import type { FlashRepository } from '../../db/repositories.js';
import {
  MediaHoldsRepository,
  type MediaSettlementReceiptRecord,
} from '../../db/media/media-holds-repo.js';
import type {
  MediaAssetRecord,
  MediaRepository,
  MediaTaskRecord,
} from '../../db/media/media-repo.js';
import { ScopedPromoRepository } from '../../db/scoped-promo-repo.js';
import { reconcileLateBillAgainstSnapshot } from '../billing-v019/settlement-engine.js';
import { creditsPerCnyMicroToRate } from '../credits/units.js';
import { getSubscriptionBucketTracker } from '../subscriptions/bucket-tracker.js';
import {
  deserializeMediaProfileSnapshot,
  type MediaObservedUsage,
} from './contracts.js';
import { creditsMicroToMicroCny } from './funding.js';
import { settleQuoteFromSnapshot } from './quote.js';
import type { MediaTaskEncryptedPayload } from './state.js';

export interface SettleMediaTaskInTxParams {
  task: MediaTaskRecord;
  outputAssets: readonly MediaAssetRecord[];
  observedUsage?: MediaObservedUsage;
  now: number;
}

export interface SettleMediaTaskInTxResult {
  alreadyFinalized: boolean;
  receipt: MediaSettlementReceiptRecord;
  settledMicroCny: number;
  settledCreditsMicro: number;
  releasedMicroCny: number;
  releasedCreditsMicro: number;
  overAuthDeltaCreditsMicro: number;
}

export interface ReleaseMediaHoldsInTxParams {
  task: MediaTaskRecord;
  reason: string;
  now: number;
}

export interface ReleaseMediaHoldsInTxResult {
  alreadyFinalized: boolean;
  receipt: MediaSettlementReceiptRecord;
  releasedMicroCny: number;
  releasedCreditsMicro: number;
}

export interface ReconcileLateMediaBillParams {
  taskId: string;
  confirmedSaleCreditsMicro: number;
  confirmedPurchaseCostMicroCny?: number | null;
  reason: string;
  now?: number;
}

export interface ReconcileLateMediaBillResult {
  reconciled: boolean;
  taskId: string;
  requestId: string | null;
  varianceCreditsMicro: number;
  overAuthDeltaCreditsMicro: number;
}

export class MediaSettlementService {
  private readonly holdsRepo: MediaHoldsRepository;

  constructor(
    private readonly db: FlashDatabase,
    private readonly flashRepo: FlashRepository,
    private readonly mediaRepo: MediaRepository,
  ) {
    this.holdsRepo = new MediaHoldsRepository(db);
  }

  public getHoldsRepo(): MediaHoldsRepository {
    return this.holdsRepo;
  }

  private resolveSubscriptionPlanCode(subscriptionId: string): string | null {
    const row = this.db.raw
      .prepare('SELECT plan_code FROM user_subscriptions WHERE id = ? LIMIT 1')
      .get(subscriptionId) as { plan_code?: string } | undefined;
    return row?.plan_code ? String(row.plan_code) : null;
  }

  private decodeObservedUsageFromTask(
    task: MediaTaskRecord,
  ): MediaObservedUsage | undefined {
    if (!task.encryptedPayload) return undefined;
    try {
      const raw = this.mediaRepo.decryptPayloadForTask(task);
      const parsed = JSON.parse(raw) as MediaTaskEncryptedPayload;
      return parsed.observedUsage;
    } catch {
      return undefined;
    }
  }

  /**
   * Atomically settles frozen `media_holds` for a completing task INSIDE the
   * caller's active `BEGIN IMMEDIATE` transaction (never opens a nested group-commit
   * transaction or swallows errors).
   *
   * Permanently deduplicated via `media_settlement_receipts` (survives
   * `DELETE FROM request_logs` retention pruning).
   */
  public settleMediaTaskInTx(
    params: SettleMediaTaskInTxParams,
  ): SettleMediaTaskInTxResult {
    const { task, outputAssets } = params;
    const now = Math.trunc(params.now);

    // 1. Permanent idempotency check (independent of request_logs retention)
    const existingReceipt = this.holdsRepo.getReceiptByTaskId(task.id);
    if (existingReceipt) {
      return {
        alreadyFinalized: true,
        receipt: existingReceipt,
        settledMicroCny: existingReceipt.settledMicroCny,
        settledCreditsMicro: existingReceipt.settledCreditsMicro,
        releasedMicroCny: existingReceipt.releasedMicroCny,
        releasedCreditsMicro: existingReceipt.releasedCreditsMicro,
        overAuthDeltaCreditsMicro: existingReceipt.overAuthDeltaCreditsMicro,
      };
    }

    // 2. Parse immutable profile snapshot & observed usage
    const snapRes = deserializeMediaProfileSnapshot(task.profileSnapshotJson);
    if (!snapRes.ok) {
      throw new Error(
        `Cannot settle media task ${task.id}: invalid profile snapshot (${snapRes.message})`,
      );
    }
    const snapshot = snapRes.snapshot;
    const payloadUsage =
      params.observedUsage ?? this.decodeObservedUsageFromTask(task);
    const effectiveObserved: MediaObservedUsage = {
      // Upstream usage can include files that never passed local validation.
      deliveredUnits: Math.min(outputAssets.length, payloadUsage?.deliveredUnits ?? outputAssets.length),
      deliveredDurationSec: payloadUsage?.deliveredDurationSec,
      actualSize: payloadUsage?.actualSize,
      actualQuality: payloadUsage?.actualQuality,
      actualResolution: payloadUsage?.actualResolution,
      withAudio: payloadUsage?.withAudio,
      inputTokens: payloadUsage?.inputTokens,
      outputTokens: payloadUsage?.outputTokens,
    };

    // 3. Deterministically compute settled credits strictly from snapshot
    const quoteRes = settleQuoteFromSnapshot(snapshot, effectiveObserved);
    if (!quoteRes.ok) {
      throw new Error(
        `Cannot settle media task ${task.id}: ${quoteRes.error.message}`,
      );
    }

    // 4. Distribute settled amounts across active holds in strict seq ASC order
    const holds = this.holdsRepo.listHoldsForTask(task.id);
    let totalReservedMicroCny = 0;
    let totalReservedCreditsMicro = 0;
    for (const h of holds) {
      totalReservedMicroCny += h.reservedMicroCny;
      totalReservedCreditsMicro += h.reservedCreditsMicro;
    }

    const targetSettledCreditsMicro = Math.min(
      totalReservedCreditsMicro,
      Math.max(0, Math.trunc(quoteRes.userChargedCreditsMicro)),
    );

    let targetSettledMicroCny = 0;
    if (targetSettledCreditsMicro === 0) {
      targetSettledMicroCny = 0;
    } else if (targetSettledCreditsMicro === totalReservedCreditsMicro) {
      targetSettledMicroCny = totalReservedMicroCny;
    } else if (
      quoteRes.saleMicroCny !== null &&
      quoteRes.overAuthDeltaCreditsMicro === 0
    ) {
      targetSettledMicroCny = Math.min(
        totalReservedMicroCny,
        Math.max(0, Math.trunc(quoteRes.saleMicroCny)),
      );
    } else {
      targetSettledMicroCny = Math.min(
        totalReservedMicroCny,
        creditsMicroToMicroCny(
          targetSettledCreditsMicro,
          snapshot.saleCreditsPerCnyMicro,
          snapshot.roundingMode,
        ),
      );
    }

    const overAuthAbsorbMicroCny =
      quoteRes.overAuthDeltaCreditsMicro > 0
        ? creditsMicroToMicroCny(
            quoteRes.overAuthDeltaCreditsMicro,
            snapshot.saleCreditsPerCnyMicro,
            snapshot.roundingMode,
          )
        : 0;

    let remMicroCny = targetSettledMicroCny;
    let remCreditsMicro = targetSettledCreditsMicro;

    let scopedPromoMicroCny = 0;
    let planMicroCny = 0;
    let generalPromoMicroCny = 0;
    let paidMicroCny = 0;
    let generalPromoCreditsMicro = 0;
    let paidCreditsMicro = 0;
    let settledSubscriptionId: string | null = null;
    let settledPlanCode: string | null = null;
    const scopedPromoGrants: Array<{
      grantId: string;
      grantLabel: string;
      consumedMicroCny: number;
    }> = [];

    const promoRepo = new ScopedPromoRepository(this.db);
    const bucketTracker = getSubscriptionBucketTracker(this.db);

    for (const hold of holds) {
      if (hold.status !== 'active') continue;
      const takeMicro = Math.min(remMicroCny, hold.reservedMicroCny);
      const releaseMicro = hold.reservedMicroCny - takeMicro;
      remMicroCny -= takeMicro;

      const takeCredits = Math.min(remCreditsMicro, hold.reservedCreditsMicro);
      const releaseCredits = hold.reservedCreditsMicro - takeCredits;
      remCreditsMicro -= takeCredits;

      const nextStatus: 'settled' | 'released' =
        takeMicro > 0 || takeCredits > 0 ? 'settled' : 'released';

      const finalized = this.holdsRepo.finalizeHoldInTx({
        holdId: hold.id,
        settledMicroCny: takeMicro,
        releasedMicroCny: releaseMicro,
        settledCreditsMicro: takeCredits,
        releasedCreditsMicro: releaseCredits,
        status: nextStatus,
        now,
      });
      if (!finalized) {
        throw new Error(
          `Failed to finalize media hold ${hold.id} for task ${task.id}`,
        );
      }

      if (hold.tier === 'scoped_promo' && takeMicro > 0) {
        if (!hold.grantId) {
          throw new Error(
            `Scoped promo media hold ${hold.id} is missing grantId`,
          );
        }
        const consumed = promoRepo.consumeLockedGrantByIdInTransaction({
          grantId: hold.grantId,
          amountMicroCny: takeMicro,
          now,
        });
        if (consumed.consumedMicroCny !== takeMicro) {
          throw new Error(
            `Scoped promo grant ${hold.grantId} insufficient at settlement (expected ${takeMicro}, consumed ${consumed.consumedMicroCny})`,
          );
        }
        scopedPromoMicroCny += takeMicro;
        scopedPromoGrants.push({
          grantId: hold.grantId,
          grantLabel: consumed.grantLabel,
          consumedMicroCny: takeMicro,
        });
      } else if (hold.tier === 'plan' && takeMicro > 0) {
        if (!hold.subscriptionId) {
          throw new Error(
            `Plan media hold ${hold.id} is missing subscriptionId`,
          );
        }
        // Record into the authorization-time bucket (hold.authorizedAt), NEVER completion time
        bucketTracker.recordUsage({
          subscriptionId: hold.subscriptionId,
          spentMicroCny: takeMicro,
          tokens: 0,
          requestCount: 1,
          bucketTimestampMs: hold.authorizedAt,
          now,
          inTransaction: true,
        });
        planMicroCny += takeMicro;
        settledSubscriptionId = hold.subscriptionId;
        settledPlanCode = this.resolveSubscriptionPlanCode(hold.subscriptionId);
      } else if (hold.tier === 'general_promo') {
        generalPromoMicroCny += takeMicro;
        generalPromoCreditsMicro += takeCredits;
      } else if (hold.tier === 'paid') {
        paidMicroCny += takeMicro;
        paidCreditsMicro += takeCredits;
      }
    }

    const totalReleasedMicroCny = Math.max(
      0,
      totalReservedMicroCny - targetSettledMicroCny,
    );
    const totalReleasedCreditsMicro = Math.max(
      0,
      totalReservedCreditsMicro - targetSettledCreditsMicro,
    );

    // 5. Inspect latest attempt for upstream cost evidence & attempt number
    const latestAttempt = this.mediaRepo.getLatestTaskAttempt(task.id);
    let purchaseCostMicroCny: number | null = quoteRes.purchaseCostMicroCny;
    let upstreamRequestId: string | null =
      latestAttempt?.upstreamRequestId ?? null;
    if (latestAttempt?.costEvidenceJson) {
      try {
        const ev = JSON.parse(latestAttempt.costEvidenceJson) as Record<
          string,
          unknown
        >;
        if (
          typeof ev.purchaseCostMicroCny === 'number' &&
          Number.isFinite(ev.purchaseCostMicroCny) &&
          ev.purchaseCostMicroCny >= 0
        ) {
          purchaseCostMicroCny = Math.trunc(ev.purchaseCostMicroCny);
        }
      } catch {
        // ignore malformed evidence json
      }
    }

    // 6. Write consumption request_log, double-entry ledger, wallet/credits & billing snapshot
    const saleCreditsPerCny = creditsPerCnyMicroToRate(
      snapshot.saleCreditsPerCnyMicro,
    );
    const clientProtocol =
      task.operation === 'video_generate' ? 'media-video' : 'media-images';

    if (
      quoteRes.deliveredUnits > 0 ||
      targetSettledMicroCny > 0 ||
      overAuthAbsorbMicroCny > 0
    ) {
      this.flashRepo.recordSettledMediaRequestInTx({
        requestId: task.requestId,
        taskId: task.id,
        apiKeyId: task.apiKeyId,
        ownerUserId: task.ownerUserId,
        walletMemberId: task.walletMemberId,
        channelId: task.channelId,
        servedChannelId: snapshot.channelId,
        clientProtocol,
        upstreamProtocol: snapshot.adapterId,
        requestModel: task.rawRequestedModel,
        routableModel: task.resolvedModel,
        upstreamModel: snapshot.upstreamModel,
        deliveredUnits: quoteRes.deliveredUnits,
        inputTokens: effectiveObserved.inputTokens ?? 0,
        outputTokens: effectiveObserved.outputTokens ?? 0,
        durationMs: Math.max(0, now - task.createdAt),
        attempts: Math.max(1, task.attemptCount),
        billingSource: `media:${snapshot.pricing.priceSource}:${snapshot.pricing.meteringMode}`,
        priceVersion: snapshot.profileVersion,
        saleCreditsPerCny,
        roundingMode: snapshot.roundingMode,
        firstQuoteCreditsMicro: snapshot.quote.reservedCreditsMicro,
        authorizedMaxCreditsMicro: snapshot.authorizedMaxCreditsMicro,
        allowPlan: planMicroCny > 0,
        allowGeneralPromo: true,
        allowPaidFallback: true,
        scopedPromoMicroCny,
        planMicroCny,
        generalPromoMicroCny,
        paidMicroCny,
        overAuthAbsorbMicroCny,
        generalPromoCreditsMicro,
        paidCreditsMicro,
        totalSettledCreditsMicro: targetSettledCreditsMicro,
        overAuthDeltaCreditsMicro: quoteRes.overAuthDeltaCreditsMicro,
        scopedPromoGrants,
        subscriptionId: settledSubscriptionId,
        planCode: settledPlanCode,
        meta: {
          operation: task.operation,
          deliveredUnits: quoteRes.deliveredUnits,
          deliveredDurationSec: quoteRes.deliveredDurationSec,
          releasedCreditsMicro: totalReleasedCreditsMicro,
        },
        now,
      });

      // 7. Record 1 channel_cost_records row per settled generation attempt (never for polls)
      const costId = `ccr_${crypto.randomBytes(6).toString('hex')}`;
      const attemptNo = Math.max(1, latestAttempt?.attemptNo ?? 1);
      const costState =
        purchaseCostMicroCny !== null ? 'confirmed' : 'estimated';
      const reconciledOnce = purchaseCostMicroCny !== null ? 1 : 0;
      const upstreamUnit = snapshot.pricing.purchaseCurrency ?? 'CNY';
      const purchaseFx =
        snapshot.pricing.purchaseFxMicroCnyPerUnit !== undefined
          ? snapshot.pricing.purchaseFxMicroCnyPerUnit / 1_000_000
          : 1;
      const saleMultiplier =
        snapshot.pricing.saleMultiplierMicro !== undefined
          ? snapshot.pricing.saleMultiplierMicro / 1_000_000
          : 1;

      this.db.raw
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
          task.requestId,
          attemptNo,
          snapshot.channelId,
          task.rawRequestedModel,
          snapshot.upstreamModel,
          upstreamRequestId,
          `media:${snapshot.pricing.priceSource}`,
          costState,
          snapshot.profileVersion,
          Math.max(0, Math.trunc(effectiveObserved.inputTokens ?? 0)),
          Math.max(0, Math.trunc(effectiveObserved.outputTokens ?? 0)),
          upstreamUnit,
          purchaseFx,
          purchaseCostMicroCny,
          saleMultiplier,
          saleCreditsPerCny,
          targetSettledCreditsMicro,
          targetSettledMicroCny,
          reconciledOnce,
          JSON.stringify({
            taskId: task.id,
            operation: task.operation,
            deliveredUnits: quoteRes.deliveredUnits,
            deliveredDurationSec: quoteRes.deliveredDurationSec,
          }),
        );
    }

    // 8. Persist permanent settlement receipt inside the same explicit tx
    const inserted = this.holdsRepo.insertReceiptInTx({
      taskId: task.id,
      requestId: task.requestId,
      terminalKind: 'settled',
      settledMicroCny: targetSettledMicroCny,
      settledCreditsMicro: targetSettledCreditsMicro,
      releasedMicroCny: totalReleasedMicroCny,
      releasedCreditsMicro: totalReleasedCreditsMicro,
      overAuthDeltaCreditsMicro: quoteRes.overAuthDeltaCreditsMicro,
      purchaseCostMicroCny,
      breakdown: {
        scopedPromoMicroCny,
        planMicroCny,
        generalPromoMicroCny,
        paidMicroCny,
        overAuthAbsorbMicroCny,
        deliveredUnits: quoteRes.deliveredUnits,
        deliveredDurationSec: quoteRes.deliveredDurationSec,
        subscriptionId: settledSubscriptionId,
        scopedPromoGrants,
      },
      now,
    });
    if (!inserted) {
      throw new Error(
        `Duplicate media settlement receipt collision for task ${task.id}`,
      );
    }

    const receipt = this.holdsRepo.getReceiptByTaskId(task.id)!;
    return {
      alreadyFinalized: false,
      receipt,
      settledMicroCny: targetSettledMicroCny,
      settledCreditsMicro: targetSettledCreditsMicro,
      releasedMicroCny: totalReleasedMicroCny,
      releasedCreditsMicro: totalReleasedCreditsMicro,
      overAuthDeltaCreditsMicro: quoteRes.overAuthDeltaCreditsMicro,
    };
  }

  /**
   * Atomically releases 100% of active `media_holds` for a failed, cancelled,
   * or reconciling-timeout task INSIDE the caller's active `BEGIN IMMEDIATE` tx.
   *
   * - Generates ZERO consumption `request_logs` or `ledger_entries`.
   * - NEVER extends expired scoped-promo grant expiration dates.
   * - Permanently deduplicated via `media_settlement_receipts`.
   */
  public releaseMediaHoldsInTx(
    params: ReleaseMediaHoldsInTxParams,
  ): ReleaseMediaHoldsInTxResult {
    const { task, reason } = params;
    const now = Math.trunc(params.now);

    const existingReceipt = this.holdsRepo.getReceiptByTaskId(task.id);
    if (existingReceipt) {
      return {
        alreadyFinalized: true,
        receipt: existingReceipt,
        releasedMicroCny: existingReceipt.releasedMicroCny,
        releasedCreditsMicro: existingReceipt.releasedCreditsMicro,
      };
    }

    const holds = this.holdsRepo.listHoldsForTask(task.id);
    let totalReleasedMicroCny = 0;
    let totalReleasedCreditsMicro = 0;

    for (const hold of holds) {
      if (hold.status !== 'active') continue;
      const ok = this.holdsRepo.finalizeHoldInTx({
        holdId: hold.id,
        settledMicroCny: 0,
        releasedMicroCny: hold.reservedMicroCny,
        settledCreditsMicro: 0,
        releasedCreditsMicro: hold.reservedCreditsMicro,
        status: 'released',
        now,
      });
      if (!ok) {
        throw new Error(
          `Failed to release media hold ${hold.id} for task ${task.id}`,
        );
      }
      totalReleasedMicroCny += hold.reservedMicroCny;
      totalReleasedCreditsMicro += hold.reservedCreditsMicro;
    }

    this.holdsRepo.insertReceiptInTx({
      taskId: task.id,
      requestId: task.requestId,
      terminalKind: 'released',
      settledMicroCny: 0,
      settledCreditsMicro: 0,
      releasedMicroCny: totalReleasedMicroCny,
      releasedCreditsMicro: totalReleasedCreditsMicro,
      overAuthDeltaCreditsMicro: 0,
      purchaseCostMicroCny: null,
      breakdown: { reason },
      now,
    });

    const receipt = this.holdsRepo.getReceiptByTaskId(task.id)!;
    return {
      alreadyFinalized: false,
      receipt,
      releasedMicroCny: totalReleasedMicroCny,
      releasedCreditsMicro: totalReleasedCreditsMicro,
    };
  }

  /**
   * Reconciles a late-arriving upstream bill for an already-settled media task.
   * Records variance on `media_settlement_receipts`, isolates any over-auth
   * excess in `request_billing_snapshots.over_auth_delta_credits_micro`, and
   * updates `channel_cost_records` — NEVER back-charges the user's wallet.
   */
  public reconcileLateMediaBill(
    params: ReconcileLateMediaBillParams,
  ): ReconcileLateMediaBillResult {
    const now = Math.trunc(params.now ?? Date.now());
    const confirmedCredits = Math.max(
      0,
      Math.trunc(params.confirmedSaleCreditsMicro),
    );
    return this.mediaRepo.runImmediateTx(() => {
      const receipt = this.holdsRepo.getReceiptByTaskId(params.taskId);
      if (!receipt || receipt.terminalKind !== 'settled') {
        return {
          reconciled: false,
          taskId: params.taskId,
          requestId: receipt?.requestId ?? null,
          varianceCreditsMicro: 0,
          overAuthDeltaCreditsMicro: 0,
        };
      }

      const varianceCreditsMicro =
        confirmedCredits - receipt.settledCreditsMicro;
      this.holdsRepo.recordLateBillVarianceInTx({
        taskId: params.taskId,
        varianceCreditsMicro,
        purchaseCostMicroCny: params.confirmedPurchaseCostMicroCny ?? null,
        reason: params.reason,
        now,
      });

      const snapRec = reconcileLateBillAgainstSnapshot(this.db, {
        requestId: receipt.requestId,
        confirmedSaleCreditsMicro: confirmedCredits,
        now,
      });

      if (
        params.confirmedPurchaseCostMicroCny !== undefined &&
        params.confirmedPurchaseCostMicroCny !== null
      ) {
        this.db.raw
          .prepare(
            `UPDATE channel_cost_records
             SET standardized_cost_micro_cny = ?,
                 cost_state = 'confirmed',
                 reconciled_once = 1,
                 updated_at = ?
             WHERE request_id = ?`,
          )
          .run(
            Math.max(0, Math.trunc(params.confirmedPurchaseCostMicroCny)),
            now,
            receipt.requestId,
          );
      }

      return {
        reconciled: true,
        taskId: params.taskId,
        requestId: receipt.requestId,
        varianceCreditsMicro,
        overAuthDeltaCreditsMicro: snapRec.overAuthDeltaCreditsMicro,
      };
    });
  }

  /**
   * Expires `reconciling` tasks past their `hold_expires_at` deadline and
   * atomically releases their frozen holds in the same explicit transaction.
   */
  public expireTimedOutReconcilingTasks(now = Date.now()): MediaTaskRecord[] {
    this.mediaRepo.recoverOnStartup(now);
    const expired = this.mediaRepo.expireTimedOutReconcilingTasks(now, (task) => {
      this.releaseMediaHoldsInTx({
        task,
        reason: 'reconcile_hold_expired',
        now,
      });
    });
    if (expired.length > 0) {
      this.invalidateCachesAfterTx(true);
    }
    return expired;
  }

  /**
   * Synchronizes or clears in-memory caches after an explicit media transaction
   * commits or rolls back, preventing stale wallet/bucket balances.
   */
  public invalidateCachesAfterTx(committed: boolean): void {
    if (committed) {
      this.flashRepo.invalidateUsageCachesAfterExternalTx();
      return;
    }
    this.db.invalidateAllCaches();
    this.flashRepo.invalidateCaches();
    getSubscriptionBucketTracker(this.db).clearCache();
  }
}
