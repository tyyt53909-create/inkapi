import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { LocalMediaAssetStore } from '../server/core/media/assets/asset-store.js';
import type { ChannelMediaProfile } from '../server/core/media/capabilities.js';
import { MediaFundingService } from '../server/core/media/funding.js';
import { MediaTaskService } from '../server/core/media/service.js';
import { MediaSettlementService } from '../server/core/media/settlement.js';
import { computeCredentialRef } from '../server/core/media/state.js';
import {
  MediaTaskWorker,
  type MediaAdapterExecutor,
} from '../server/core/media/worker.js';
import { runLedgerReconciliationCheck } from '../server/core/payments/reconciliation-sentinel.js';
import { RuntimeState } from '../server/core/runtime-state.js';
import { activateUserSubscriptionFromOrder } from '../server/core/subscriptions/dual-track-billing.js';
import { CreditsRepository } from '../server/db/credits-repo.js';
import { IdentityRepository } from '../server/db/identity-repo.js';
import {
  MediaHoldsRepository,
  getActiveWalletMediaHoldMicroCny,
} from '../server/db/media/media-holds-repo.js';
import { MediaRepository } from '../server/db/media/media-repo.js';
import {
  FlashRepository,
  getWalletSpendableMicro,
} from '../server/db/repositories.js';
import { ScopedPromoRepository } from '../server/db/scoped-promo-repo.js';
import { FlashDatabase, PLATFORM_MERCHANT_ID } from '../server/db/sqlite.js';
import { getSubscriptionRepository } from '../server/db/subscription-repo.js';
import { TINY_VALID_PNG_BASE64 } from './fixtures/media/mock-relay-pools.js';

const cleanups: Array<() => void | Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

/** Deterministic fixed-seed PRNG (Mulberry32). */
function createSeededRng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const SECRET = 'flash-media-m3-property-fuzz-secret-key-32chars!';
const FIXED_SEED = 0x5f3759df;
const TOTAL_STEPS = 200;

describe('Media M3.4 — Fixed-Seed 200-Step Stateful Financial & Lifecycle Property Fuzz Test', () => {
  it('maintains all 7 financial, hold, ledger, and reconciliation invariants across 200 interleaved steps on a real file SQLite DB', async () => {
    const rng = createSeededRng(FIXED_SEED);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flash-media-m3-fuzz-'));
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));

    const db = new FlashDatabase(path.join(dir, 'fuzz.sqlite'), {
      singleMerchant: true,
    });
    cleanups.push(() => db.close());

    db.updateSystemSettings({
      credits: {
        unitName: '积分',
        perCny: 100,
        rechargeCreditsPerCny: 100,
        saleCreditsPerCny: 100,
        upstreamUsdToCnyRate: 7.2,
        rateVersion: 1,
        roundingMode: 'half_up',
      },
      modelPricing: [
        {
          pattern: '*',
          label: 'Fuzz Chat Rate',
          inputPerM: 10,
          cacheReadPerM: 1,
          outputPerM: 100,
          offPeakDiscount: false,
        },
      ],
      verification: {
        ...db.getSystemSettings().verification,
        tokenAuditEnabled: false,
      },
    });

    const flashRepo = new FlashRepository(db, SECRET);
    const identity = new IdentityRepository(db);
    const runtime = new RuntimeState(db);
    cleanups.push(() => runtime.close());
    const mediaRepo = new MediaRepository(db, SECRET);
    const holdsRepo = new MediaHoldsRepository(db);
    const creditsRepo = new CreditsRepository(db);
    const store = new LocalMediaAssetStore(path.join(dir, 'media'));
    const funding = new MediaFundingService(db, runtime);
    const settlement = new MediaSettlementService(db, flashRepo, mediaRepo);

    let clock = 1_765_700_000_000;

    const ch = flashRepo.createChannel({
      name: 'Fuzz-Pool',
      baseUrl: 'https://fuzz.example.invalid/v1',
      tier: 1,
      providerPreset: 'new-api',
      apiKey: 'sk-fuzz',
      protocols: ['openai-chat', 'openai-images'],
      upstreamModel: 'fuzz-model',
      modelPatterns: ['*'],
      channelGroup: 'fuzz_pool',
      ownerMerchantId: PLATFORM_MERCHANT_ID,
      sourceType: 'official_payg',
      enabled: true,
      visibility: 'public',
      allowPaygAccess: true,
    });

    // Wallet: 500cr paid (¥5.00) + 150cr general promo (¥1.50) = 650cr (¥6.50)
    const member = flashRepo.createMember({
      name: 'FuzzUser',
      totalCostLimitCny: 5.0,
    });
    db.raw
      .prepare(
        `UPDATE members
         SET total_cost_limit_cny = 6.5,
             promo_credit_cny = 1.5,
             withdrawable_earned_cny = 2.0,
             updated_at = ?
         WHERE id = ?`,
      )
      .run(clock, member.id);
    db.raw
      .prepare(
        `INSERT INTO ledger_entries (id, created_at, request_id, account_type, account_id, kind, amount_cny, merchant_id, hop, note)
         VALUES ('le_fuzz_gp_w', ?, NULL, 'wallet', ?, 'adjust', 1.5, NULL, 0, 'fuzz_general_promo'),
                ('le_fuzz_gp_p', ?, NULL, 'platform', 'platform', 'adjust', -1.5, NULL, 0, 'fuzz_general_promo')`,
      )
      .run(clock, member.id, clock);
    creditsRepo.creditWalletCreditsInTransaction({
      memberId: member.id,
      bucket: 'promo',
      creditsMicro: 1_500_000,
      refType: 'promo_grant',
      refId: 'fuzz_promo_seed',
      idempotencyKey: 'fuzz_promo_seed',
      now: clock,
    });
    flashRepo.invalidateCaches();

    const user = await identity.createUser({
      username: 'fuzz_user',
      role: 'user',
      walletMemberId: member.id,
    });
    const key = flashRepo.createApiKey({
      name: 'Fuzz-Key',
      memberId: member.id,
      ownerUserId: user.id,
      allowedProtocols: ['openai-chat', 'openai-images', 'media-images', 'media-video'],
    });
    const principalScope = `key:${key.record.id}`;

    // Monthly plan: 200cr
    const subRepo = getSubscriptionRepository(db);
    subRepo.upsertPlan({
      code: 'plan_fuzz_200',
      name: 'Fuzz Plan 200cr',
      priceMicroCny: 2_000_000,
      durationDays: 30,
      window5hMicroCny: 2_000_000,
      dailyLimitMicroCny: 2_000_000,
      monthlyLimitMicroCny: 2_000_000,
      allowedModels: ['*'],
      preferChannelGroup: 'fuzz_pool',
      fallbackChannelGroup: 'fuzz_pool',
    });
    activateUserSubscriptionFromOrder(db, {
      userId: user.id,
      walletMemberId: member.id,
      planCode: 'plan_fuzz_200',
      sourceOrderId: 'ord_fuzz_200',
      autoFallbackWallet: true,
      now: clock,
    });

    // Two scoped promo grants (one expiring midway through the fuzz run!)
    const promoRepo = new ScopedPromoRepository(db);
    promoRepo.createGrant({
      userId: user.id,
      walletMemberId: member.id,
      label: 'Fuzz Scoped Short',
      totalMicroCny: 1_200_000, // 120cr
      allowedModels: ['img-fuzz'],
      allowedChannelGroups: ['fuzz_pool'],
      expiresAt: clock + 60_000,
      now: clock,
    });
    promoRepo.createGrant({
      userId: user.id,
      walletMemberId: member.id,
      label: 'Fuzz Scoped Long',
      totalMicroCny: 800_000, // 80cr
      allowedModels: ['*'],
      allowedChannelGroups: ['fuzz_pool'],
      expiresAt: clock + 86_400_000,
      now: clock,
    });

    // Image profile (30cr/img, maxN=3, async-over-sync) + Async image profile (25cr/img, native_async)
    const syncImgProfile: ChannelMediaProfile = {
      id: 'prof_fuzz_sync_img',
      version: 1,
      channelId: ch.id,
      channelName: 'Fuzz-Pool',
      channelTier: 1,
      entryModel: 'img-fuzz',
      upstreamModel: 'img-fuzz',
      operation: 'image_generate',
      adapterId: 'relay-images-sync',
      submitModes: ['sync'],
      supportsCancel: false,
      credentialGroup: 'fuzz_pool',
      enabled: true,
      verifiedAt: clock - 1000,
      supportedResponseFormats: ['b64_json'],
      defaultResponseFormat: 'b64_json',
      allowedDownloadDomains: [],
      allowedSizes: ['1024x1024'],
      allowedQualities: ['standard'],
      autoSpecPolicy: 'pin_default',
      defaultSize: '1024x1024',
      defaultQuality: 'standard',
      maxBatchN: 3,
      partialDeliveryPolicy: 'by_delivered_units',
      maxResponseBytesPerUnit: 15 * 1024 * 1024,
      maxTotalResponseBytes: 64 * 1024 * 1024,
      pricing: {
        pricingVersion: 1,
        priceSource: 'independent_sale',
        meteringMode: 'per_image',
        independentUnit: 'credits_micro',
        specRates: [
          { size: '1024x1024', quality: 'standard', unitAmount: 300_000 },
        ],
      },
    };
    const asyncImgProfile: ChannelMediaProfile = {
      ...syncImgProfile,
      id: 'prof_fuzz_async_img',
      entryModel: 'img-async-fuzz',
      upstreamModel: 'img-async-fuzz',
      adapterId: 'sub2api-images-async',
      submitModes: ['native_async'],
      supportsCancel: true,
      pricing: {
        pricingVersion: 1,
        priceSource: 'independent_sale',
        meteringMode: 'per_image',
        independentUnit: 'credits_micro',
        specRates: [
          { size: '1024x1024', quality: 'standard', unitAmount: 250_000 },
        ],
      },
    };
    mediaRepo.upsertMediaProfile(syncImgProfile, clock);
    mediaRepo.upsertMediaProfile(asyncImgProfile, clock);

    const service = new MediaTaskService({
      repo: mediaRepo,
      store,
      masterSecret: SECRET,
      authMode: 'four_tier_hold',
      funding,
      settlement,
      maxActiveImageTasksPerPrincipal: 8,
      maxActiveVideoTasksPerPrincipal: 4,
      nowFn: () => clock,
    });

    const remotePollCounter = new Map<string, number>();
    const executor: MediaAdapterExecutor = {
      resolveTarget: () => ({
        trustedInstance: 'https://fuzz.example.invalid',
        credentialRef: computeCredentialRef(ch.id, 'fuzz_pool'),
        supportsCancel: true,
      }),
      submit: async ({ task, snapshot }) => {
        const roll = rng();
        if (snapshot.executionStrategy === 'native_async') {
          if (roll < 0.12) {
            return {
              kind: 'rejected_no_charge',
              statusCode: 400,
              errorCode: 'upstream_rejected',
              message: 'Deterministic mock rejection',
            };
          }
          if (roll < 0.22) {
            return { kind: 'uncertain', reason: 'mock_504_timeout' };
          }
          const remoteId = `rem_${task.id}_${task.attemptCount}`;
          remotePollCounter.set(remoteId, 0);
          return {
            kind: 'accepted',
            upstreamTaskId: remoteId,
            pollAfterMs: 100,
          };
        }
        // Sync execution
        if (roll < 0.15) {
          return {
            kind: 'rejected_no_charge',
            statusCode: 422,
            errorCode: 'content_filtered',
            message: 'Mock sync reject',
          };
        }
        if (roll < 0.25) {
          return { kind: 'uncertain', reason: 'mock_sync_reset' };
        }
        const n = snapshot.resolvedSpec.n;
        const delivered =
          n > 1 && roll < 0.65 ? Math.max(1, n - 1) : n;
        return {
          kind: 'completed',
          items: Array.from({ length: delivered }, (_, i) => ({
            index: i,
            b64Json: TINY_VALID_PNG_BASE64,
            mimeType: 'image/png' as const,
          })),
          usage: { deliveredUnits: delivered },
        };
      },
      poll: async ({ upstreamTaskId, snapshot }) => {
        const c = (remotePollCounter.get(upstreamTaskId) ?? 0) + 1;
        remotePollCounter.set(upstreamTaskId, c);
        const roll = rng();
        if (c === 1 && roll < 0.4) {
          return { kind: 'processing', progressPct: 50, pollAfterMs: 100 };
        }
        if (roll < 0.2) {
          return {
            kind: 'failed',
            confirmedNoDelivery: true,
            errorCode: 'render_failed',
            message: 'Deterministic poll fail',
          };
        }
        const n = snapshot.resolvedSpec.n;
        const delivered = n > 1 && roll < 0.6 ? n - 1 : n;
        return {
          kind: 'completed',
          items: Array.from({ length: delivered }, (_, i) => ({
            index: i,
            b64Json: TINY_VALID_PNG_BASE64,
            mimeType: 'image/png' as const,
          })),
          usage: { deliveredUnits: delivered },
        };
      },
      cancel: async () => ({ kind: 'cancelled' }),
    };

    const worker = new MediaTaskWorker({
      workerId: 'w_fuzz',
      repo: mediaRepo,
      store,
      executor,
      settlement,
      pollInitialMs: 50,
      pollMaxMs: 200,
      jitterSampleFn: () => 0,
      nowFn: () => clock,
    });

    interface KnownSubmission {
      idempotencyKey: string;
      model: string;
      n: number;
      prompt: string;
      taskId: string;
    }
    const submissions: KnownSubmission[] = [];
    const activeChatLeases: string[] = [];
    let submitSeq = 0;
    let chatSeq = 0;
    const stats = {
      submitsOk: 0,
      submitsRejected: 0,
      replays: 0,
      cancels: 0,
      workerTicks: 0,
      restarts: 0,
      reconcileSweeps: 0,
      chatOps: 0,
    };

    const assertAllInvariants = (step: number) => {
      db.flushGroupCommit({ rethrow: true });
      const freshMember = flashRepo.getMemberById(member.id)!;
      expect(freshMember.lockedCny, `step ${step}: locked_cny must stay 0`).toBe(0);

      // 1) Available wallet spendable (minus active wallet holds) >= 0
      const spendableMicro = getWalletSpendableMicro(freshMember)!;
      const activeWalletHolds = getActiveWalletMediaHoldMicroCny(db, member.id);
      expect(
        spendableMicro - activeWalletHolds,
        `step ${step}: spendable - activeWalletHolds >= 0`,
      ).toBeGreaterThanOrEqual(0);

      // 2 & 3) Global ledger zero-sum & reconciliation sentinel + credit ledger zero-sum
      const recon = runLedgerReconciliationCheck({ db, now: clock });
      expect(recon.allOk, `step ${step}: reconciliation allOk`).toBe(true);
      expect(recon.ledgerSumMicro, `step ${step}: ledger zero-sum`).toBe(0);
      expect(
        recon.walletMismatches,
        `step ${step}: reconciliation wallet mismatches`,
      ).toHaveLength(0);
      const creditCheck = creditsRepo.verifyCreditLedgerZeroSum();
      expect(creditCheck.ok, `step ${step}: credit ledger zero-sum`).toBe(true);

      // 4) Zero active holds for terminal tasks
      expect(
        holdsRepo.countActiveHoldsForTerminalTasks(),
        `step ${step}: no active holds on terminal tasks`,
      ).toBe(0);

      // 5) Every hold row satisfies conservation equations
      const allHolds = db.raw
        .prepare('SELECT * FROM media_holds')
        .all() as Array<{
        id: string;
        status: string;
        reserved_micro_cny: number;
        settled_micro_cny: number;
        released_micro_cny: number;
        reserved_credits_micro: number;
        settled_credits_micro: number;
        released_credits_micro: number;
      }>;
      for (const h of allHolds) {
        if (h.status === 'active') {
          expect(h.settled_micro_cny).toBe(0);
          expect(h.released_micro_cny).toBe(0);
          expect(h.settled_credits_micro).toBe(0);
          expect(h.released_credits_micro).toBe(0);
        } else {
          expect(h.settled_micro_cny + h.released_micro_cny).toBe(
            h.reserved_micro_cny,
          );
          expect(h.settled_credits_micro + h.released_credits_micro).toBe(
            h.reserved_credits_micro,
          );
        }
      }

      // 6) Settled credits never exceed authorized max credits
      const receipts = db.raw
        .prepare(
          `SELECT r.task_id, r.settled_credits_micro, t.profile_snapshot_json
           FROM media_settlement_receipts r
           JOIN media_tasks t ON t.id = r.task_id`,
        )
        .all() as Array<{
        task_id: string;
        settled_credits_micro: number;
        profile_snapshot_json: string;
      }>;
      for (const r of receipts) {
        const snap = JSON.parse(r.profile_snapshot_json) as {
          authorizedMaxCreditsMicro: number;
        };
        expect(
          r.settled_credits_micro,
          `step ${step}: task ${r.task_id} settled <= authorized`,
        ).toBeLessThanOrEqual(snap.authorizedMaxCreditsMicro);
      }

      // 7) At most 1 channel_cost_records row per request_id
      const dupCost = db.raw
        .prepare(
          `SELECT request_id, COUNT(*) AS cnt
           FROM channel_cost_records
           GROUP BY request_id
           HAVING cnt > 1`,
        )
        .all();
      expect(dupCost, `step ${step}: duplicate channel_cost_records`).toHaveLength(
        0,
      );
    };

    for (let step = 1; step <= TOTAL_STEPS; step += 1) {
      clock += 1_000;
      const action = rng();

      if (action < 0.28) {
        // Submit new media task
        submitSeq += 1;
        const useAsync = rng() < 0.45;
        const model = useAsync ? 'img-async-fuzz' : 'img-fuzz';
        const n = 1 + Math.floor(rng() * 3);
        const prompt = `Fuzz prompt #${submitSeq}`;
        const idempotencyKey = `fuzz-idem-${submitSeq}`;
        const res = await service.submitAsyncTask({
          principalScope,
          ownerUserId: user.id,
          apiKeyId: key.record.id,
          walletMemberId: member.id,
          caller: {
            scopes: ['openai-images'],
          },
          rawRequest: {
            operation: 'image_generate',
            delivery: 'async',
            model,
            prompt,
            n,
            size: '1024x1024',
            quality: 'standard',
            idempotencyKey,
          },
          saleCreditsPerCny: 100,
          roundingMode: 'half_up',
          enableNativeAsync: true,
          now: clock,
        });
        if (res.ok) {
          stats.submitsOk += 1;
          submissions.push({
            idempotencyKey,
            model,
            n,
            prompt,
            taskId: res.task.id,
          });
        } else {
          stats.submitsRejected += 1;
        }
      } else if (action < 0.38 && submissions.length > 0) {
        // Idempotent replay of an existing submission
        const target =
          submissions[Math.floor(rng() * submissions.length)]!;
        const replay = await service.submitAsyncTask({
          principalScope,
          ownerUserId: user.id,
          apiKeyId: key.record.id,
          walletMemberId: member.id,
          caller: {
            scopes: ['openai-images'],
          },
          rawRequest: {
            operation: 'image_generate',
            delivery: 'async',
            model: target.model,
            prompt: target.prompt,
            n: target.n,
            size: '1024x1024',
            quality: 'standard',
            idempotencyKey: target.idempotencyKey,
          },
          saleCreditsPerCny: 100,
          roundingMode: 'half_up',
          enableNativeAsync: true,
          now: clock,
        });
        expect(replay.ok).toBe(true);
        if (replay.ok) {
          expect(replay.replayed).toBe(true);
          expect(replay.task.id).toBe(target.taskId);
        }
        stats.replays += 1;
      } else if (action < 0.50 && submissions.length > 0) {
        // Cancel a randomly chosen task
        const target =
          submissions[Math.floor(rng() * submissions.length)]!;
        const cancelRes = await service.cancelTask(
          target.taskId,
          principalScope,
          clock,
        );
        expect(cancelRes.ok).toBe(true);
        stats.cancels += 1;
      } else if (action < 0.78) {
        // Advance worker execution by 1 step
        await worker.runOnce(clock);
        stats.workerTicks += 1;
      } else if (action < 0.85) {
        // Simulated process restart / crash recovery
        worker.recoverOnStartup(clock, { forceReleaseAllLeases: true });
        stats.restarts += 1;
      } else if (action < 0.92) {
        // Reconciling hold timeout sweep (advance reconciling hold_expires_at on oldest reconciling task occasionally)
        const recRow = db.raw
          .prepare(
            "SELECT id, hold_expires_at FROM media_tasks WHERE status = 'reconciling' LIMIT 1",
          )
          .get() as { id: string; hold_expires_at: number } | undefined;
        if (recRow) {
          settlement.expireTimedOutReconcilingTasks(recRow.hold_expires_at + 1);
          stats.reconcileSweeps += 1;
        }
      } else {
        // Concurrent chat reservation / settlement / release
        stats.chatOps += 1;
        if (activeChatLeases.length > 0 && rng() < 0.5) {
          const leaseId = activeChatLeases.pop()!;
          runtime.releasePendingCost(leaseId);
        } else {
          const fresh = flashRepo.getMemberById(member.id)!;
          const avail =
            (getWalletSpendableMicro(fresh) ?? 0) -
            runtime.getMemberPendingMicro(member.id);
          if (avail >= 100_000) {
            const leaseId = runtime.reservePendingCost(
              key.record.id,
              member.id,
              0.1,
            );
            if (rng() < 0.5) {
              // Settle a tiny chat request (10cr = 100,000 micro-CNY) and release lease
              chatSeq += 1;
              flashRepo.insertRequestLog({
                id: `req_fuzz_chat_${chatSeq}`,
                apiKeyId: key.record.id,
                ownerUserId: user.id,
                walletMemberId: member.id,
                channelId: ch.id,
                servedChannelId: ch.id,
                clientProtocol: 'openai-chat',
                upstreamProtocol: 'openai-chat',
                translated: false,
                requestModel: 'deepseek-chat',
                upstreamModel: 'deepseek-chat',
                stream: false,
                statusCode: 200,
                outcome: 'success',
                attempts: 1,
                stickyHit: false,
                ttftMs: 5,
                durationMs: 20,
                inputTokens: 1_000,
                cacheReadTokens: 0,
                cacheWriteTokens: 0,
                outputTokens: 900, // 0.01 + 0.09 = ¥0.10 = 10cr
              });
              db.flushGroupCommit({ rethrow: true });
              runtime.releasePendingCost(leaseId);
            } else {
              activeChatLeases.push(leaseId);
            }
          }
        }
      }

      assertAllInvariants(step);
    }

    // Release any lingering in-flight chat leases & drain remaining tasks cleanly
    while (activeChatLeases.length > 0) {
      runtime.releasePendingCost(activeChatLeases.pop()!);
    }
    for (let i = 0; i < 60; i += 1) {
      clock += 500;
      const worked = await worker.runOnce(clock);
      if (!worked) break;
    }
    // Expire any remaining reconciling tasks past their hold deadline
    settlement.expireTimedOutReconcilingTasks(clock + 100 * 3_600_000);
    assertAllInvariants(TOTAL_STEPS + 1);

    // Ensure the fuzz run actually exercised meaningful volume across actions!
    expect(stats.submitsOk).toBeGreaterThanOrEqual(10);
    expect(stats.workerTicks).toBeGreaterThanOrEqual(20);
    expect(stats.cancels).toBeGreaterThanOrEqual(5);
    expect(stats.replays).toBeGreaterThanOrEqual(5);
    expect(stats.restarts).toBeGreaterThanOrEqual(3);
  });
});
