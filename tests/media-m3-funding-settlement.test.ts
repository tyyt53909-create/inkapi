import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../server/app.js';
import { loadConfig } from '../server/config.js';
import { getRequestBillingSnapshot } from '../server/core/billing-v019/settlement-engine.js';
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
import {
  WithdrawalError,
  WithdrawalService,
} from '../server/core/payments/withdrawal-service.js';
import { buildKeyQuotaReport } from '../server/core/quota-billing.js';
import {
  estimateChannelRemainingQuota,
  recordRawQuotaObservation,
} from '../server/core/quota-estimator/estimator.js';
import { RuntimeState } from '../server/core/runtime-state.js';
import {
  clearTestLoopbackOrigins,
  registerTestLoopbackOrigin,
} from '../server/core/ssrf.js';
import { getSubscriptionBucketTracker } from '../server/core/subscriptions/bucket-tracker.js';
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
  toMicroCnyInt,
} from '../server/db/repositories.js';
import { ScopedPromoRepository } from '../server/db/scoped-promo-repo.js';
import { FlashDatabase, PLATFORM_MERCHANT_ID } from '../server/db/sqlite.js';
import { getSubscriptionRepository } from '../server/db/subscription-repo.js';
import { TINY_VALID_PNG_BASE64 } from './fixtures/media/mock-relay-pools.js';

const cleanups: Array<() => void | Promise<void>> = [];

afterEach(async () => {
  clearTestLoopbackOrigins();
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn();
  }
});

const MASTER_SECRET = 'flash-media-m3-funding-settlement-secret-key-32ch';

async function startMockHttpServer(
  handler: (
    req: http.IncomingMessage,
    res: http.ServerResponse,
    body: string,
  ) => void | Promise<void>,
): Promise<string> {
  const srv = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      void handler(req, res, Buffer.concat(chunks).toString('utf8'));
    });
  });
  await new Promise<void>((resolve, reject) => {
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', resolve);
  });
  cleanups.push(
    () =>
      new Promise<void>((resolve) => {
        srv.close(() => resolve());
        srv.closeAllConnections();
      }),
  );
  const addr = srv.address();
  if (!addr || typeof addr === 'string') throw new Error('Loopback bind failed');
  const origin = `http://127.0.0.1:${addr.port}`;
  cleanups.push(registerTestLoopbackOrigin(origin));
  return origin;
}

function createM3FileEnv(prefix = 'flash-media-m3-') {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanups.push(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const config = loadConfig({
    dataDir,
    secret: MASTER_SECRET,
    allowInProcessLoopback: true,
  });
  const db = new FlashDatabase(config.dbPath, { singleMerchant: true });
  cleanups.push(() => db.close());

  // 100 credits / ¥1 => 1 credit = 10,000 credit-micros = 10,000 micro-CNY = ¥0.01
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
        label: 'M3 Chat Rate',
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

  const flashRepo = new FlashRepository(db, MASTER_SECRET);
  const identity = new IdentityRepository(db);
  const runtime = new RuntimeState(db);
  cleanups.push(() => runtime.close());
  const mediaRepo = new MediaRepository(db, MASTER_SECRET);
  const holdsRepo = new MediaHoldsRepository(db);
  const creditsRepo = new CreditsRepository(db);
  const store = new LocalMediaAssetStore(path.join(dataDir, 'media-assets'));
  const funding = new MediaFundingService(db, runtime);
  const settlement = new MediaSettlementService(db, flashRepo, mediaRepo);
  const app = createApp({
    config,
    db,
    repo: flashRepo,
    identity,
    runtime,
    startedAt: Date.now(),
  });

  return {
    dataDir,
    config,
    db,
    flashRepo,
    identity,
    runtime,
    mediaRepo,
    holdsRepo,
    creditsRepo,
    store,
    funding,
    settlement,
    app,
  };
}

function makeFixedImageProfile(params: {
  id: string;
  channelId: string;
  model: string;
  creditsPerImage: number;
  maxN?: number;
  purchaseCostMicroCnyPerImage?: number;
}): ChannelMediaProfile {
  const unitMicroCny = params.creditsPerImage * 10_000;
  return {
    id: params.id,
    version: 1,
    channelId: params.channelId,
    channelName: 'Media Test Pool',
    channelTier: 1,
    entryModel: params.model,
    upstreamModel: params.model,
    operation: 'image_generate',
    adapterId: 'relay-images-sync',
    submitModes: ['sync'],
    supportsCancel: false,
    credentialGroup: 'media_pool',
    enabled: true,
    verifiedAt: 1_765_000_000_000,
    supportedResponseFormats: ['url', 'b64_json'],
    defaultResponseFormat: 'b64_json',
    allowedDownloadDomains: [],
    allowedSizes: ['1024x1024'],
    allowedQualities: ['standard'],
    autoSpecPolicy: 'pin_default',
    defaultSize: '1024x1024',
    defaultQuality: 'standard',
    maxBatchN: params.maxN ?? 4,
    partialDeliveryPolicy: 'by_delivered_units',
    maxResponseBytesPerUnit: 15 * 1024 * 1024,
    maxTotalResponseBytes: 64 * 1024 * 1024,
    pricing: {
      pricingVersion: 1,
      priceSource:
        params.purchaseCostMicroCnyPerImage !== undefined
          ? 'cost_plus_multiplier'
          : 'independent_sale',
      meteringMode: 'per_image',
      ...(params.purchaseCostMicroCnyPerImage !== undefined
        ? {
            purchaseCurrency: 'CNY' as const,
            purchaseFxMicroCnyPerUnit: 1_000_000,
            saleMultiplierMicro: Math.round(
              (unitMicroCny * 1_000_000) / params.purchaseCostMicroCnyPerImage,
            ),
            specRates: [
              {
                size: '1024x1024',
                quality: 'standard',
                unitAmount: params.purchaseCostMicroCnyPerImage,
              },
            ],
          }
        : {
            independentUnit: 'credits_micro' as const,
            specRates: [
              {
                size: '1024x1024',
                quality: 'standard',
                unitAmount: unitMicroCny,
              },
            ],
          }),
    },
  };
}

function makeVideoPerSecondProfile(params: {
  id: string;
  channelId: string;
  model: string;
  creditsPerSec: number;
  audioAddonCredits: number;
}): ChannelMediaProfile {
  return {
    id: params.id,
    version: 1,
    channelId: params.channelId,
    channelName: 'Video Test Pool',
    channelTier: 1,
    entryModel: params.model,
    upstreamModel: params.model,
    operation: 'video_generate',
    adapterId: 'newapi-video',
    submitModes: ['native_async'],
    supportsCancel: true,
    credentialGroup: 'media_pool',
    enabled: true,
    verifiedAt: 1_765_000_000_000,
    supportedResponseFormats: ['url'],
    defaultResponseFormat: 'url',
    allowedDownloadDomains: [],
    allowedSizes: [],
    allowedQualities: [],
    autoSpecPolicy: 'pin_default',
    maxBatchN: 1,
    partialDeliveryPolicy: 'single_unit_only',
    maxResponseBytesPerUnit: 64 * 1024 * 1024,
    maxTotalResponseBytes: 64 * 1024 * 1024,
    videoSpec: {
      allowedResolutions: ['720p'],
      defaultResolution: '720p',
      allowedDurationsSec: [5, 10],
      defaultDurationSec: 5,
      supportsAudio: true,
      audioDefault: false,
      minBillableSec: 5,
    },
    pricing: {
      pricingVersion: 1,
      priceSource: 'independent_sale',
      meteringMode: 'per_second',
      independentUnit: 'credits_micro',
      minBillableSec: 5,
      specRates: [
        {
          resolution: '720p',
          withAudio: true,
          unitAmount: params.creditsPerSec * 10_000,
          audioAddonAmount: params.audioAddonCredits * 10_000,
        },
        {
          resolution: '720p',
          withAudio: false,
          unitAmount: params.creditsPerSec * 10_000,
          audioAddonAmount: 0,
        },
      ],
    },
  };
}

function grantGeneralPromoCredits(
  db: FlashDatabase,
  flashRepo: FlashRepository,
  creditsRepo: CreditsRepository,
  memberId: string,
  promoCredits: number,
  now: number,
) {
  if (promoCredits <= 0) return;
  const cny = promoCredits / 100;
  const creditsMicro = promoCredits * 10_000;
  db.raw
    .prepare(
      `UPDATE members
       SET total_cost_limit_cny = ROUND(COALESCE(total_cost_limit_cny, 0) + ?, 6),
           promo_credit_cny = ROUND(promo_credit_cny + ?, 6),
           updated_at = ?
       WHERE id = ?`,
    )
    .run(cny, cny, now, memberId);
  db.raw
    .prepare(
      `INSERT INTO ledger_entries (id, created_at, request_id, account_type, account_id, kind, amount_cny, merchant_id, hop, note)
       VALUES (?, ?, NULL, 'wallet', ?, 'adjust', ?, NULL, 0, 'test_general_promo'),
              (?, ?, NULL, 'platform', 'platform', 'adjust', ?, NULL, 0, 'test_general_promo')`,
    )
    .run(
      `le_gp_w_${memberId}_${now}`,
      now,
      memberId,
      cny,
      `le_gp_p_${memberId}_${now}`,
      now,
      -cny,
    );
  creditsRepo.creditWalletCreditsInTransaction({
    memberId,
    bucket: 'promo',
    creditsMicro,
    refType: 'promo_grant',
    refId: `seed_promo_${memberId}_${now}`,
    idempotencyKey: `seed_promo_${memberId}_${now}`,
    now,
  });
  flashRepo.invalidateCaches();
}

describe('Media M3 — Real 4-Tier Funding, Atomic Settlement, Shared Pre-Flight & Withdrawal Protection', () => {
  async function prepareMixedPlan(autoFallbackWallet = true) {
    const env = createM3FileEnv('flash-media-m3-ex1-');
    let clock = 1_765_600_000_000;

    const ch = env.flashRepo.createChannel({
      name: 'Media-Pool-Ex1',
      baseUrl: 'https://relay-a.example.invalid/v1',
      tier: 1,
      providerPreset: 'new-api',
      apiKey: 'sk-mock-media-ex1',
      protocols: ['openai-images'],
      upstreamModel: 'img-gen-30',
      modelPatterns: ['img-gen-30'],
      channelGroup: 'media_pool',
      ownerMerchantId: PLATFORM_MERCHANT_ID,
      sourceType: 'official_payg',
      enabled: true,
      visibility: 'public',
      allowPaygAccess: true,
      allowedPlanCodes: [],
    });

    // Wallet: 100cr paid (¥1.00) + 10cr general promo (¥0.10) = 110cr total (¥1.10)
    const member = env.flashRepo.createMember({
      name: 'Ex1User',
      totalCostLimitCny: 1.0,
    });
    grantGeneralPromoCredits(env.db, env.flashRepo, env.creditsRepo, member.id, 10, clock);

    const user = await env.identity.createUser({
      username: 'ex1_user',
      role: 'user',
      walletMemberId: member.id,
    });
    const key = env.flashRepo.createApiKey({
      name: 'Ex1-Key',
      memberId: member.id,
      ownerUserId: user.id,
      allowedProtocols: ['openai-images', 'media-images'],
    });

    // Monthly plan: 40cr (400,000 micro-CNY)
    const subRepo = getSubscriptionRepository(env.db);
    subRepo.upsertPlan({
      code: 'plan_media_40',
      name: 'Media Plan 40cr',
      priceMicroCny: 400_000,
      durationDays: 30,
      window5hMicroCny: 400_000,
      dailyLimitMicroCny: 400_000,
      monthlyLimitMicroCny: 400_000,
      allowedModels: ['*'],
      preferChannelGroup: 'media_pool',
      fallbackChannelGroup: 'media_pool',
    });
    const activeSub = activateUserSubscriptionFromOrder(env.db, {
      userId: user.id,
      walletMemberId: member.id,
      planCode: 'plan_media_40',
      sourceOrderId: 'ord_ex1_40',
      autoFallbackWallet,
      now: clock,
    });

    // Scoped promo grant: 20cr (200,000 micro-CNY)
    const promoRepo = new ScopedPromoRepository(env.db);
    const grant = promoRepo.createGrant({
      userId: user.id,
      walletMemberId: member.id,
      label: 'Media Scoped 20cr',
      totalMicroCny: 200_000,
      allowedModels: ['img-gen-30'],
      allowedChannelGroups: ['media_pool'],
      expiresAt: clock + 86_400_000,
      now: clock,
    });

    const profile = makeFixedImageProfile({
      id: 'prof_ex1_30cr',
      channelId: ch.id,
      model: 'img-gen-30',
      creditsPerImage: 30,
      purchaseCostMicroCnyPerImage: 200_000,
    });
    env.mediaRepo.upsertMediaProfile(profile, clock);

    const service = new MediaTaskService({
      repo: env.mediaRepo,
      store: env.store,
      masterSecret: MASTER_SECRET,
      publicBaseUrl: 'https://gw.example.invalid',
      authMode: 'four_tier_hold',
      funding: env.funding,
      settlement: env.settlement,
      nowFn: () => clock,
    });

    // Submit n = 3 images => reserve 90 credits (900,000 credit-micros)
    const submitted = await service.submitAsyncTask({
      principalScope: `key:${key.record.id}`,
      ownerUserId: user.id,
      apiKeyId: key.record.id,
      walletMemberId: member.id,
      caller: {
        scopes: ['openai-images'],
      },
      rawRequest: {
        operation: 'image_generate',
        delivery: 'async',
        model: 'img-gen-30',
        prompt: 'Three serene mountain peaks at sunrise',
        n: 3,
        size: '1024x1024',
        quality: 'standard',
        idempotencyKey: 'ex1-three-images',
      },
      saleCreditsPerCny: 100,
      roundingMode: 'half_up',
      now: clock,
    });
    return { env, submitted, clock, member, grant, activeSub, ch, promoRepo, user, key, service };
  }

  it('rejects a mixed debit when the applicable plan has hard stop enabled', async () => {
    const { env, submitted, member } = await prepareMixedPlan(false);
    expect(submitted).toMatchObject({ ok: false, error: { httpStatus: 429 } });
    expect(getActiveWalletMediaHoldMicroCny(env.db, member.id)).toBe(0);
  });

  it.each(['partial', 'missing', 'corrupt', 'cancel', 'restart', 'expired', 'expired_queue'])(
    'protects wallet through %s delivery',
    async scenario => {
      const { env, submitted, clock, service } = await prepareMixedPlan();
      if (!submitted.ok) throw new Error(submitted.error.message);
      const { id, principalScope, holdExpiresAt } = submitted.task;
      const worker = new MediaTaskWorker({
        workerId: 'safety', repo: env.mediaRepo, store: env.store,
        settlement: env.settlement, nowFn: () => clock,
        onStageBoundary: async stage => {
          if (stage !== 'after_submit_before_record_remote_id') return;
          if (scenario === 'restart') throw new Error('simulated shutdown');
          if (scenario === 'cancel') await service.cancelTask(id, principalScope);
        },
        executor: {
          resolveTarget: () => ({ trustedInstance: 'https://example.invalid', credentialRef: 'test' }),
          submit: async () => ({
            kind: 'completed', usage: { deliveredUnits: 2 },
            items: [
              { index: 0, b64Json: TINY_VALID_PNG_BASE64 },
              { index: 1, b64Json: scenario === 'partial' ? 'AAAA' : TINY_VALID_PNG_BASE64 },
            ],
          }),
          poll: async () => ({ kind: 'uncertain', reason: 'unused' }),
        },
      });
      if (scenario === 'expired_queue') {
        expect(await worker.runOnce(holdExpiresAt)).toBe(false);
      } else if (scenario === 'restart') {
        await expect(worker.runOnce()).rejects.toThrow('simulated shutdown');
        worker.recoverOnStartup(clock + 1);
      } else {
        await worker.runOnce();
        expect(env.mediaRepo.getTaskById(id)?.status).toBe('collecting');
        await worker.runOnce();
        if (scenario === 'missing') {
          for (const a of env.mediaRepo.listTaskAssets(id, 'output')) await env.store.delete(a.objectKey);
        }
        if (scenario === 'corrupt') {
          const [asset] = env.mediaRepo.listTaskAssets(id, 'output');
          const file = path.join(env.dataDir, 'media-assets', 'objects', asset!.objectKey);
          fs.writeFileSync(file, Buffer.alloc(asset!.bytes));
        }
        if (scenario !== 'expired') await worker.runOnce();
        if (scenario === 'missing' || scenario === 'corrupt') {
          expect(env.mediaRepo.getTaskById(id)?.status).toBe('reconciling');
        }
      }
      env.settlement.expireTimedOutReconcilingTasks(holdExpiresAt + 1);
      expect(env.holdsRepo.listHoldsForTask(id).some(h => h.status === 'active')).toBe(false);
      expect(env.holdsRepo.getReceiptByTaskId(id)?.settledCreditsMicro).toBe(
        scenario === 'partial' ? 300_000 : scenario === 'cancel' ? 600_000 : 0,
      );
    },
  );

  it('Design §6 Example 1: holds 90 credits across 4 tiers (20 scoped + 40 plan + 10 general promo + 20 paid), settles 2 delivered images (60cr), releases 30cr, leaves 110cr permanent wallet with 0 drift', async () => {
    const fixture = await prepareMixedPlan();
    const { env, submitted, member, grant, activeSub, ch, promoRepo, user, key, service } = fixture;
    let clock = fixture.clock;
    if (!submitted.ok) throw new Error(submitted.error.message);
    const taskId = submitted.task.id;
    // Verify exact 4-tier holds in media_holds & ZERO mutation to members.locked_cny
    const holdsBefore = env.holdsRepo.listHoldsForTask(taskId);
    expect(holdsBefore).toHaveLength(4);
    expect(holdsBefore.map((h) => [h.tier, h.reservedCreditsMicro, h.status])).toEqual([
      ['scoped_promo', 200_000, 'active'],
      ['plan', 400_000, 'active'],
      ['general_promo', 100_000, 'active'],
      ['paid', 200_000, 'active'],
    ]);
    const memberDuringHold = env.flashRepo.getMemberById(member.id)!;
    expect(memberDuringHold.lockedCny).toBe(0);
    expect(getActiveWalletMediaHoldMicroCny(env.db, member.id)).toBe(300_000);

    // Reconciliation sentinel MUST pass with 0 drift even while holds are active!
    const reconDuringHold = runLedgerReconciliationCheck({ db: env.db, now: clock });
    expect(reconDuringHold.allOk).toBe(true);
    expect(reconDuringHold.ledgerSumMicro).toBe(0);
    expect(reconDuringHold.walletMismatches).toHaveLength(0);

    // Worker executes and upstream delivers ONLY 2 images (partial delivery -> 60 credits)
    const executor: MediaAdapterExecutor = {
      resolveTarget: () => ({
        trustedInstance: 'https://relay-a.example.invalid',
        credentialRef: computeCredentialRef(ch.id, 'media_pool'),
      }),
      submit: async () => ({
        kind: 'completed',
        items: [
          { index: 0, b64Json: TINY_VALID_PNG_BASE64, mimeType: 'image/png' },
          { index: 1, b64Json: TINY_VALID_PNG_BASE64, mimeType: 'image/png' },
        ],
        usage: { deliveredUnits: 2 },
        upstreamRequestId: 'up_ex1_1',
      }),
      poll: async () => ({ kind: 'uncertain', reason: 'unused' }),
    };

    const worker = new MediaTaskWorker({
      workerId: 'w_ex1',
      repo: env.mediaRepo,
      store: env.store,
      executor,
      settlement: env.settlement,
      nowFn: () => clock,
    });

    // Step 1: queued -> submitting -> collecting
    expect(await worker.runOnce(clock)).toBe(true);
    clock += 100;
    // Step 2: collecting -> settling
    expect(await worker.runOnce(clock)).toBe(true);
    clock += 100;
    // Step 3: settling -> succeeded (atomic 4-tier settlement!)
    expect(await worker.runOnce(clock)).toBe(true);

    const finalTask = env.mediaRepo.getTaskById(taskId)!;
    expect(finalTask.status).toBe('succeeded');

    // Verify exact hold settlement/release breakdown
    const holdsAfter = env.holdsRepo.listHoldsForTask(taskId);
    expect(
      holdsAfter.map((h) => [
        h.tier,
        h.settledCreditsMicro,
        h.releasedCreditsMicro,
        h.status,
      ]),
    ).toEqual([
      ['scoped_promo', 200_000, 0, 'settled'],
      ['plan', 400_000, 0, 'settled'],
      ['general_promo', 0, 100_000, 'released'],
      ['paid', 0, 200_000, 'released'],
    ]);
    expect(env.holdsRepo.countActiveHoldsForTerminalTasks()).toBe(0);

    // Permanent wallet MUST remain untouched at 110 credits (¥1.10)!
    const finalMember = env.flashRepo.getMemberById(member.id)!;
    expect(getWalletSpendableMicro(finalMember)).toBe(1_100_000);
    expect(finalMember.promoUsedCny).toBe(0);
    expect(finalMember.lockedCny).toBe(0);
    const creditAcct = env.creditsRepo.getWalletAccount(member.id)!;
    expect(creditAcct.promoCreditsMicro).toBe(100_000);
    expect(creditAcct.paidCreditsMicro).toBe(1_000_000);

    // Scoped promo grant consumed 20cr (0 remaining); monthly plan bucket recorded 40cr
    const updatedGrant = promoRepo.getById(grant.id)!;
    expect(updatedGrant.remainingMicroCny).toBe(0);
    const planUsage = getSubscriptionBucketTracker(env.db).getWindowUsage(
      activeSub.subscription.id,
      activeSub.subscription.startedAt,
      clock,
      30 * 86_400_000,
    );
    expect(planUsage.monthlySpentMicroCny).toBe(400_000);

    // Permanent receipt + billing snapshot + 1 channel_cost_records row
    const receipt = env.holdsRepo.getReceiptByTaskId(taskId)!;
    expect(receipt.terminalKind).toBe('settled');
    expect(receipt.settledCreditsMicro).toBe(600_000);
    expect(receipt.releasedCreditsMicro).toBe(300_000);
    const snap = getRequestBillingSnapshot(env.db, finalTask.requestId)!;
    expect(snap.scopedPromoDeductedMicroCny).toBe(200_000);
    expect(snap.planDeductedMicroCny).toBe(400_000);
    expect(snap.generalPromoDeductedMicroCny).toBe(0);
    expect(snap.paidDeductedMicroCny).toBe(0);
    expect(snap.totalSettledCreditsMicro).toBe(600_000);

    const costCount = (
      env.db.raw
        .prepare('SELECT COUNT(*) AS cnt FROM channel_cost_records WHERE request_id = ?')
        .get(finalTask.requestId) as { cnt: number }
    ).cnt;
    expect(costCount).toBe(1);

    // Zero reconciliation drift on BOTH legacy ledger & credit ledger!
    const reconAfter = runLedgerReconciliationCheck({ db: env.db, now: clock });
    expect(reconAfter.allOk).toBe(true);
    expect(reconAfter.ledgerSumMicro).toBe(0);
    expect(reconAfter.walletMismatches).toHaveLength(0);
    expect(env.creditsRepo.verifyCreditLedgerZeroSum().ok).toBe(true);

    // Follow-up: now scoped promo & plan are depleted -> submit 3 more images (90cr)
    // and deliver all 3 => deducts 10cr general promo + 80cr paid, leaving 20cr wallet
    clock += 1000;
    const second = await service.submitAsyncTask({
      principalScope: `key:${key.record.id}`,
      ownerUserId: user.id,
      apiKeyId: key.record.id,
      walletMemberId: member.id,
      caller: {
        scopes: ['openai-images'],
      },
      rawRequest: {
        operation: 'image_generate',
        delivery: 'async',
        model: 'img-gen-30',
        prompt: 'Three ocean waves',
        n: 3,
        size: '1024x1024',
        quality: 'standard',
        idempotencyKey: 'ex1-second-wallet-drain',
      },
      saleCreditsPerCny: 100,
      roundingMode: 'half_up',
      now: clock,
    });
    expect(second.ok).toBe(true);
    if (!second.ok) return;

    const workerFull = new MediaTaskWorker({
      workerId: 'w_ex1_full',
      repo: env.mediaRepo,
      store: env.store,
      executor: {
        ...executor,
        submit: async () => ({
          kind: 'completed',
          items: [
            { index: 0, b64Json: TINY_VALID_PNG_BASE64, mimeType: 'image/png' },
            { index: 1, b64Json: TINY_VALID_PNG_BASE64, mimeType: 'image/png' },
            { index: 2, b64Json: TINY_VALID_PNG_BASE64, mimeType: 'image/png' },
          ],
          usage: { deliveredUnits: 3 },
          upstreamRequestId: 'up_ex1_2',
        }),
      },
      settlement: env.settlement,
      nowFn: () => clock,
    });

    expect(await workerFull.runOnce(clock)).toBe(true);
    clock += 100;
    expect(await workerFull.runOnce(clock)).toBe(true);
    clock += 100;
    expect(await workerFull.runOnce(clock)).toBe(true);

    const memberAfterSecond = env.flashRepo.getMemberById(member.id)!;
    expect(getWalletSpendableMicro(memberAfterSecond)).toBe(200_000); // 20 credits left!
    expect(toMicroCnyInt(memberAfterSecond.promoUsedCny)).toBe(100_000); // 10cr promo used
    const creditAcctAfter = env.creditsRepo.getWalletAccount(member.id)!;
    expect(creditAcctAfter.promoCreditsMicro).toBe(0);
    expect(creditAcctAfter.paidCreditsMicro).toBe(200_000);
    expect(runLedgerReconciliationCheck({ db: env.db, now: clock }).walletMismatches).toHaveLength(0);
    expect(env.creditsRepo.verifyCreditLedgerZeroSum().ok).toBe(true);
  });

  it('Design §6 Example 2: 5s video + audio settles 70cr, isolates +6cr late-bill variance without back-charging wallet, and releases 70cr on failure with zero consumption log', async () => {
    const env = createM3FileEnv('flash-media-m3-ex2-');
    let clock = 1_765_610_000_000;
    const videoOrigin = await startMockHttpServer((req, res) => {
      if (req.url === '/video.mp4') {
        res.writeHead(200, { 'content-type': 'video/mp4' });
        res.end(Buffer.from('00000018667479706d70343200000000', 'hex'));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const ch = env.flashRepo.createChannel({
      name: 'Video-Pool-Ex2',
      baseUrl: videoOrigin,
      tier: 1,
      providerPreset: 'new-api',
      apiKey: 'sk-mock-video-ex2',
      protocols: ['openai-chat'],
      upstreamModel: 'veo-demo',
      modelPatterns: ['veo-demo'],
      channelGroup: 'media_pool',
      ownerMerchantId: PLATFORM_MERCHANT_ID,
      sourceType: 'self_hosted',
      enabled: true,
      visibility: 'public',
      allowPrivateTarget: true,
      allowPaygAccess: true,
    });

    // Wallet with 200 credits (¥2.00)
    const member = env.flashRepo.createMember({
      name: 'Ex2VideoUser',
      totalCostLimitCny: 2.0,
    });
    const user = await env.identity.createUser({
      username: 'ex2_user',
      role: 'user',
      walletMemberId: member.id,
    });
    const key = env.flashRepo.createApiKey({
      name: 'Ex2-Key',
      memberId: member.id,
      ownerUserId: user.id,
      allowedProtocols: ['media-video'],
    });

    const profile = makeVideoPerSecondProfile({
      id: 'prof_ex2_vid',
      channelId: ch.id,
      model: 'veo-demo',
      creditsPerSec: 12,
      audioAddonCredits: 10,
    });
    env.mediaRepo.upsertMediaProfile(profile, clock);

    const service = new MediaTaskService({
      repo: env.mediaRepo,
      store: env.store,
      masterSecret: MASTER_SECRET,
      authMode: 'four_tier_hold',
      funding: env.funding,
      settlement: env.settlement,
      nowFn: () => clock,
    });

    // Case A: 5s video + audio => 5 * 12 + 10 = 70 credits
    const subA = await service.submitAsyncTask({
      principalScope: `key:${key.record.id}`,
      ownerUserId: user.id,
      apiKeyId: key.record.id,
      walletMemberId: member.id,
      caller: {
        scopes: ['openai-images'],
        allowVideo: true,
      },
      rawRequest: {
        operation: 'video_generate',
        delivery: 'async',
        model: 'veo-demo',
        prompt: 'A drone shot over neon Tokyo',
        duration_sec: 5,
        resolution: '720p',
        with_audio: true,
        idempotencyKey: 'ex2-video-ok',
      },
      saleCreditsPerCny: 100,
      roundingMode: 'half_up',
      enableNativeAsync: true,
      now: clock,
    });
    expect(subA.ok).toBe(true);
    if (!subA.ok) return;

    let pollCount = 0;
    const workerA = new MediaTaskWorker({
      workerId: 'w_vid_a',
      repo: env.mediaRepo,
      store: env.store,
      settlement: env.settlement,
      nowFn: () => clock,
      jitterSampleFn: () => 0,
      executor: {
        resolveTarget: () => ({
          trustedInstance: videoOrigin,
          credentialRef: computeCredentialRef(ch.id, 'media_pool'),
          allowPrivateNetwork: true,
        }),
        submit: async () => ({
          kind: 'accepted',
          upstreamTaskId: 'up_vid_a',
          pollAfterMs: 1000,
        }),
        poll: async () => {
          pollCount += 1;
          if (pollCount === 1) {
            return { kind: 'processing', progressPct: 50, pollAfterMs: 1000 };
          }
          return {
            kind: 'completed',
            items: [
              { index: 0, url: `${videoOrigin}/video.mp4`, mimeType: 'video/mp4' },
            ],
            usage: { deliveredUnits: 1, deliveredDurationSec: 5, withAudio: true },
          };
        },
      },
    });

    // queued -> running
    expect(await workerA.runOnce(clock)).toBe(true);
    clock += 1500;
    // poll 1 -> processing
    expect(await workerA.runOnce(clock)).toBe(true);
    clock += 5000;
    // poll 2 -> collecting
    expect(await workerA.runOnce(clock)).toBe(true);
    clock += 100;
    // collecting -> settling
    expect(await workerA.runOnce(clock)).toBe(true);
    clock += 100;
    // settling -> succeeded (settles 70cr)
    expect(await workerA.runOnce(clock)).toBe(true);

    // Verify 70cr settled -> 130cr left, and ONLY 1 channel_cost_records row (polls didn't add rows!)
    expect(getWalletSpendableMicro(env.flashRepo.getMemberById(member.id)!)).toBe(1_300_000);
    const costRowsA = env.db.raw
      .prepare('SELECT COUNT(*) AS cnt FROM channel_cost_records WHERE request_id = ?')
      .get(subA.task.requestId) as { cnt: number };
    expect(costRowsA.cnt).toBe(1);

    // Late bill arrives claiming 76 credits (+6 credits = +60,000 credit-micros variance)
    const lateRec = env.settlement.reconcileLateMediaBill({
      taskId: subA.task.id,
      confirmedSaleCreditsMicro: 760_000,
      confirmedPurchaseCostMicroCny: 620_000,
      reason: 'upstream_late_bill_duration_rounding',
      now: clock + 60_000,
    });
    expect(lateRec.reconciled).toBe(true);
    expect(lateRec.varianceCreditsMicro).toBe(60_000);
    expect(lateRec.overAuthDeltaCreditsMicro).toBe(60_000);

    // User wallet MUST NOT be back-charged! Still exactly 130cr!
    expect(getWalletSpendableMicro(env.flashRepo.getMemberById(member.id)!)).toBe(1_300_000);
    expect(env.creditsRepo.getWalletAccount(member.id)!.paidCreditsMicro).toBe(1_300_000);
    const receiptA = env.holdsRepo.getReceiptByTaskId(subA.task.id)!;
    expect(receiptA.lateBillVarianceCreditsMicro).toBe(60_000);
    expect(receiptA.purchaseCostMicroCny).toBe(620_000);
    const snapA = getRequestBillingSnapshot(env.db, subA.task.requestId)!;
    expect(snapA.overAuthDeltaCreditsMicro).toBe(60_000);
    expect(snapA.status).toBe('reconciled');

    // Case B: Second 5s video fails upstream -> 70cr 100% released, ZERO consumption log!
    clock += 100_000;
    const subB = await service.submitAsyncTask({
      principalScope: `key:${key.record.id}`,
      ownerUserId: user.id,
      apiKeyId: key.record.id,
      walletMemberId: member.id,
      caller: {
        scopes: ['openai-images'],
        allowVideo: true,
      },
      rawRequest: {
        operation: 'video_generate',
        delivery: 'async',
        model: 'veo-demo',
        prompt: 'Failing video render',
        duration_sec: 5,
        resolution: '720p',
        with_audio: true,
        idempotencyKey: 'ex2-video-fail',
      },
      saleCreditsPerCny: 100,
      roundingMode: 'half_up',
      enableNativeAsync: true,
      now: clock,
    });
    expect(subB.ok).toBe(true);
    if (!subB.ok) return;

    const workerB = new MediaTaskWorker({
      workerId: 'w_vid_b',
      repo: env.mediaRepo,
      store: env.store,
      settlement: env.settlement,
      nowFn: () => clock,
      jitterSampleFn: () => 0,
      executor: {
        resolveTarget: () => ({
          trustedInstance: videoOrigin,
          credentialRef: computeCredentialRef(ch.id, 'media_pool'),
          allowPrivateNetwork: true,
        }),
        submit: async () => ({
          kind: 'accepted',
          upstreamTaskId: 'up_vid_b',
          pollAfterMs: 1000,
        }),
        poll: async () => ({
          kind: 'failed',
          confirmedNoDelivery: true,
          errorCode: 'upstream_render_failed',
          message: 'Upstream GPU rejected render',
        }),
      },
    });

    expect(await workerB.runOnce(clock)).toBe(true);
    clock += 2000;
    expect(await workerB.runOnce(clock)).toBe(true);

    expect(env.mediaRepo.getTaskById(subB.task.id)!.status).toBe('failed');
    expect(env.holdsRepo.countActiveHoldsForTerminalTasks()).toBe(0);
    const receiptB = env.holdsRepo.getReceiptByTaskId(subB.task.id)!;
    expect(receiptB.terminalKind).toBe('released');
    expect(receiptB.settledCreditsMicro).toBe(0);
    expect(receiptB.releasedCreditsMicro).toBe(700_000);

    // Zero request_logs & zero channel_cost_records for failed task B; wallet still 130cr!
    const logB = env.db.raw
      .prepare('SELECT COUNT(*) AS cnt FROM request_logs WHERE id = ?')
      .get(subB.task.requestId) as { cnt: number };
    expect(logB.cnt).toBe(0);
    expect(getWalletSpendableMicro(env.flashRepo.getMemberById(member.id)!)).toBe(1_300_000);
    expect(runLedgerReconciliationCheck({ db: env.db, now: clock }).walletMismatches).toHaveLength(0);
    expect(env.creditsRepo.verifyCreditLedgerZeroSum().ok).toBe(true);
  });

  it('Design §6 Example 3: bidirectional Chat <-> Media budget sharing, /v1/quota visibility, and withdrawal protection against active media holds', async () => {
    const env = createM3FileEnv('flash-media-m3-ex3-');
    const clock = Date.now();

    const llmUrl = await startMockHttpServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'chatcmpl-ex3',
          object: 'chat.completion',
          model: 'deepseek-chat',
          choices: [
            {
              index: 0,
              message: { role: 'assistant', content: 'ok' },
              finish_reason: 'stop',
            },
          ],
          // 10,000 in (10cr) + 2,000 out (20cr) = 30cr = ¥0.30
          usage: {
            prompt_tokens: 10_000,
            completion_tokens: 2_000,
            total_tokens: 12_000,
          },
        }),
      );
    });

    const chatCh = env.flashRepo.createChannel({
      name: 'Chat-Ex3',
      baseUrl: llmUrl,
      tier: 1,
      providerPreset: 'vllm',
      apiKey: 'local',
      protocols: ['openai-chat'],
      upstreamModel: 'deepseek-chat',
      modelPatterns: ['deepseek-chat'],
      channelGroup: 'standard_pool',
      ownerMerchantId: PLATFORM_MERCHANT_ID,
      sourceType: 'self_hosted',
      enabled: true,
      visibility: 'public',
      allowPrivateTarget: true,
      allowPaygAccess: true,
    });

    // Wallet with 100 credits (¥1.00 = 1,000,000 micro-CNY), with withdrawable earned = ¥0.60
    const member = env.flashRepo.createMember({
      name: 'SharedWalletUser',
      totalCostLimitCny: 1.0,
    });
    env.db.raw
      .prepare('UPDATE members SET withdrawable_earned_cny = 0.6 WHERE id = ?')
      .run(member.id);
    env.flashRepo.invalidateCaches();

    const user = await env.identity.createUser({
      username: 'shared_wallet_user',
      role: 'user',
      walletMemberId: member.id,
    });
    const key = env.flashRepo.createApiKey({
      name: 'Shared-Key',
      memberId: member.id,
      ownerUserId: user.id,
      allowedProtocols: ['openai-chat', 'openai-images', 'media-images'],
    });

    const imgProfile = makeFixedImageProfile({
      id: 'prof_ex3_80cr',
      channelId: chatCh.id,
      model: 'img-80',
      creditsPerImage: 80,
    });
    env.mediaRepo.upsertMediaProfile(imgProfile, clock);

    const service = new MediaTaskService({
      repo: env.mediaRepo,
      store: env.store,
      masterSecret: MASTER_SECRET,
      authMode: 'four_tier_hold',
      funding: env.funding,
      settlement: env.settlement,
      nowFn: () => clock,
    });

    // Direction A: Media freezes 80 credits (¥0.80) out of 100 credits (¥1.00)
    const mediaSub = await service.submitAsyncTask({
      principalScope: `key:${key.record.id}`,
      ownerUserId: user.id,
      apiKeyId: key.record.id,
      walletMemberId: member.id,
      caller: {
        scopes: ['openai-chat', 'openai-images'],
      },
      rawRequest: {
        operation: 'image_generate',
        delivery: 'async',
        model: 'img-80',
        prompt: 'Hold 80 credits',
        n: 1,
        size: '1024x1024',
        quality: 'standard',
        idempotencyKey: 'ex3-hold-80',
      },
      saleCreditsPerCny: 100,
      roundingMode: 'half_up',
      now: clock,
    });
    expect(mediaSub.ok).toBe(true);
    if (!mediaSub.ok) return;

    // 1) Chat request needing 30cr (max_tokens = 3000 => ¥0.30) MUST be blocked (only 20cr available)!
    const blockedChat = await env.app.request('/v1/chat/completions', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${key.plaintextKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'deepseek-chat',
        messages: [{ role: 'user', content: 'hello' }],
        max_tokens: 3_000,
      }),
    });
    expect([402, 429]).toContain(blockedChat.status);

    // 2) /v1/quota (buildKeyQuotaReport) MUST subtract the 80cr (¥0.80) active media hold!
    const quotaDuringHold = buildKeyQuotaReport({
      apiKey: key.record,
      member: env.flashRepo.getMemberById(member.id)!,
      repo: env.flashRepo,
      runtime: env.runtime,
      settings: env.db.getSystemSettings(),
      now: clock,
    });
    expect(quotaDuringHold.member?.spendableCny).toBeCloseTo(0.2, 6);

    // 3) WithdrawalService MUST block withdrawing ¥0.50 when ¥0.80 is frozen by media holds!
    const merchant = env.identity.createMerchant({
      name: 'SharedWalletMerchant',
      ownerUserId: user.id,
      commissionRate: 0.05,
      settlementDelayDays: 0,
    });
    const withdrawalService = new WithdrawalService({
      db: env.db,
      repo: env.flashRepo,
      masterSecret: MASTER_SECRET,
      identityRepo: env.identity,
    });
    const curPay = env.db.getSystemSettings().payments;
    env.db.updateSystemSettings({
      payments: {
        ...curPay,
        withdrawal: {
          ...curPay.withdrawal,
          mode: 'manual_review',
          minAmountCny: 0.1,
          fixedFeeCny: 0,
          feeRatePct: 0,
          requireKycNote: false,
        },
      },
    });
    const summaryDuringHold = withdrawalService.getMerchantSummary(merchant.id);
    expect(summaryDuringHold.walletSpendableCny).toBeCloseTo(0.2, 6);
    expect(summaryDuringHold.withdrawableEarnedCny).toBeCloseTo(0.2, 6);
    expect(() =>
      withdrawalService.createRequest({
        merchantId: merchant.id,
        userId: user.id,
        amountCny: 0.5,
        payoutMethod: 'alipay',
        payoutAccount: 'user@example.invalid',
        now: clock,
      }),
    ).toThrow(WithdrawalError);

    // Cancel queued media task -> releases 80cr immediately -> full 100cr available again!
    const cancelled = await service.cancelTask(
      mediaSub.task.id,
      `key:${key.record.id}`,
      clock + 100,
    );
    expect(cancelled.ok).toBe(true);
    if (cancelled.ok) {
      expect(cancelled.cancelledImmediately).toBe(true);
      expect(cancelled.task.status).toBe('cancelled');
    }
    expect(env.holdsRepo.countActiveHoldsForTerminalTasks()).toBe(0);

    // Chat request needing 30cr now succeeds!
    const allowedChat = await env.app.request('/v1/chat/completions', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${key.plaintextKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'deepseek-chat',
        messages: [{ role: 'user', content: 'hello again' }],
        max_tokens: 3_000,
      }),
    });
    expect(allowedChat.status).toBe(200);
    env.db.flushGroupCommit({ rethrow: true });

    // Direction B: Reset wallet to 100cr, reserve 30cr in-flight chat lease -> media 80cr MUST be rejected (402)!
    const member2 = env.flashRepo.createMember({
      name: 'ReverseShareUser',
      totalCostLimitCny: 1.0,
    });
    const user2 = await env.identity.createUser({
      username: 'reverse_share_user',
      role: 'user',
      walletMemberId: member2.id,
    });
    const key2 = env.flashRepo.createApiKey({
      name: 'Reverse-Key',
      memberId: member2.id,
      ownerUserId: user2.id,
      allowedProtocols: ['openai-chat', 'media-images'],
    });
    const chatLeaseId = env.runtime.reservePendingCost(
      key2.record.id,
      member2.id,
      0.3, // 30 credits held in-flight by chat
    );
    try {
      const rejectedMedia = await service.submitAsyncTask({
        principalScope: `key:${key2.record.id}`,
        ownerUserId: user2.id,
        apiKeyId: key2.record.id,
        walletMemberId: member2.id,
        caller: {
          kind: 'personal',
          allowedProtocols: ['openai-chat', 'media-images'],
        },
        rawRequest: {
          operation: 'image_generate',
          delivery: 'async',
          model: 'img-80',
          prompt: 'Should fail while chat holds 30cr',
          n: 1,
          size: '1024x1024',
          quality: 'standard',
          idempotencyKey: 'ex3-reverse-blocked',
        },
        saleCreditsPerCny: 100,
        roundingMode: 'half_up',
        now: clock + 500,
      });
      expect(rejectedMedia.ok).toBe(false);
      if (!rejectedMedia.ok) {
        expect(rejectedMedia.error.httpStatus).toBe(402);
        expect(rejectedMedia.error.code).toBe('insufficient_balance');
      }
      // Verify rollback left zero tasks/holds for key2
      const leftoverTasks = env.db.raw
        .prepare('SELECT COUNT(*) AS cnt FROM media_tasks WHERE api_key_id = ?')
        .get(key2.record.id) as { cnt: number };
      expect(leftoverTasks.cnt).toBe(0);
    } finally {
      env.runtime.releasePendingCost(chatLeaseId);
    }

    // After chat releases lease, media 80cr succeeds!
    const okAfterRelease = await service.submitAsyncTask({
      principalScope: `key:${key2.record.id}`,
      ownerUserId: user2.id,
      apiKeyId: key2.record.id,
      walletMemberId: member2.id,
      caller: {
        scopes: ['openai-chat', 'openai-images'],
      },
      rawRequest: {
        operation: 'image_generate',
        delivery: 'async',
        model: 'img-80',
        prompt: 'Succeeds after chat lease release',
        n: 1,
        size: '1024x1024',
        quality: 'standard',
        idempotencyKey: 'ex3-reverse-ok',
      },
      saleCreditsPerCny: 100,
      roundingMode: 'half_up',
      now: clock + 600,
    });
    expect(okAfterRelease.ok).toBe(true);
  });

  it('handles cross-expiry scoped promo, cross-day plan bucketing (authorizedAt), and permanent dedupe surviving DELETE FROM request_logs', async () => {
    const env = createM3FileEnv('flash-media-m3-edge-');
    // 2025-12-13 23:58:00 Beijing time (UTC+8) = 2025-12-13T15:58:00Z
    const day1Late = Date.UTC(2025, 11, 13, 15, 58, 0);
    // 2025-12-14 00:05:00 Beijing time (UTC+8) = 2025-12-13T16:05:00Z
    const day2Early = Date.UTC(2025, 11, 13, 16, 5, 0);
    let clock = day1Late;

    const ch = env.flashRepo.createChannel({
      name: 'Edge-Pool',
      baseUrl: 'https://edge.example.invalid/v1',
      tier: 1,
      providerPreset: 'new-api',
      apiKey: 'sk-edge',
      protocols: ['openai-images'],
      upstreamModel: 'img-20',
      modelPatterns: ['img-20'],
      channelGroup: 'media_pool',
      ownerMerchantId: PLATFORM_MERCHANT_ID,
      sourceType: 'official_payg',
      enabled: true,
      visibility: 'public',
      allowPaygAccess: true,
    });

    const member = env.flashRepo.createMember({
      name: 'EdgeUser',
      totalCostLimitCny: 0, // 0 wallet balance -> relies strictly on scoped promo + plan!
    });
    const user = await env.identity.createUser({
      username: 'edge_user',
      role: 'user',
      walletMemberId: member.id,
    });
    const key = env.flashRepo.createApiKey({
      name: 'Edge-Key',
      memberId: member.id,
      ownerUserId: user.id,
      allowedProtocols: ['media-images'],
    });

    const subRepo = getSubscriptionRepository(env.db);
    subRepo.upsertPlan({
      code: 'plan_edge_20',
      name: 'Edge Plan 20cr',
      priceMicroCny: 200_000,
      durationDays: 30,
      window5hMicroCny: 200_000,
      dailyLimitMicroCny: 200_000,
      monthlyLimitMicroCny: 1_000_000,
      allowedModels: ['*'],
      preferChannelGroup: 'media_pool',
      fallbackChannelGroup: 'media_pool',
    });
    const activeSub = activateUserSubscriptionFromOrder(env.db, {
      userId: user.id,
      walletMemberId: member.id,
      planCode: 'plan_edge_20',
      sourceOrderId: 'ord_edge_20',
      autoFallbackWallet: false,
      now: day1Late - 3_600_000,
    });

    // Scoped promo grant: 20cr expiring in 2 minutes (BEFORE day2Early!)
    const promoRepo = new ScopedPromoRepository(env.db);
    const grantExpiresAt = day1Late + 120_000;
    const grant = promoRepo.createGrant({
      userId: user.id,
      walletMemberId: member.id,
      label: 'Expiring Soon 20cr',
      totalMicroCny: 200_000,
      allowedModels: ['img-20'],
      allowedChannelGroups: ['media_pool'],
      expiresAt: grantExpiresAt,
      now: day1Late,
    });

    env.mediaRepo.upsertMediaProfile(
      makeFixedImageProfile({
        id: 'prof_edge_20',
        channelId: ch.id,
        model: 'img-20',
        creditsPerImage: 20,
      }),
      day1Late,
    );

    const service = new MediaTaskService({
      repo: env.mediaRepo,
      store: env.store,
      masterSecret: MASTER_SECRET,
      authMode: 'four_tier_hold',
      funding: env.funding,
      settlement: env.settlement,
      nowFn: () => clock,
    });

    // 2nd expiring grant (20cr) to test post-expiry release without extending expires_at
    const grantB = promoRepo.createGrant({
      userId: user.id,
      walletMemberId: member.id,
      label: 'Expiring Release 20cr',
      totalMicroCny: 200_000,
      allowedModels: ['img-20'],
      allowedChannelGroups: ['media_pool'],
      expiresAt: grantExpiresAt + 1_000,
      now: day1Late,
    });

    const taskA = await service.submitAsyncTask({
      principalScope: `key:${key.record.id}`,
      ownerUserId: user.id,
      apiKeyId: key.record.id,
      walletMemberId: member.id,
      caller: { scopes: ['openai-images'] },
      rawRequest: {
        operation: 'image_generate',
        delivery: 'async',
        model: 'img-20',
        prompt: 'Cross expiry settle',
        n: 2, // 40cr: locks 20cr grant + 20cr grantB? Wait - grantB expires later, so let's make n=3 (60cr) or create grantB after Task A!
        size: '1024x1024',
        quality: 'standard',
        idempotencyKey: 'edge-task-a',
      },
      saleCreditsPerCny: 100,
      roundingMode: 'half_up',
      now: day1Late,
    });
    expect(taskA.ok).toBe(true);
    if (!taskA.ok) return;

    // Task A locked grant (20cr) + grantB (20cr); now submit Task C (n=1 = 20cr) which locks 20cr from PLAN on Day 1!
    const taskPlan = await service.submitAsyncTask({
      principalScope: `key:${key.record.id}`,
      ownerUserId: user.id,
      apiKeyId: key.record.id,
      walletMemberId: member.id,
      caller: { scopes: ['openai-images'] },
      rawRequest: {
        operation: 'image_generate',
        delivery: 'async',
        model: 'img-20',
        prompt: 'Cross midnight plan bucket',
        n: 1, // 20cr from plan on Day 1!
        size: '1024x1024',
        quality: 'standard',
        idempotencyKey: 'edge-task-plan',
      },
      saleCreditsPerCny: 100,
      roundingMode: 'half_up',
      now: day1Late,
    });
    expect(taskPlan.ok).toBe(true);
    if (!taskPlan.ok) return;

    // Advance clock PAST grant expiry AND PAST Beijing midnight into Day 2!
    clock = day2Early;

    // Settle Task A (deliver 1 image = 20cr => consumes expired `grant`, releases expired `grantB`!)
    // AND settle Task Plan (deliver 1 image = 20cr => records into Day 1's 5m bucket!)
    const worker = new MediaTaskWorker({
      workerId: 'w_edge',
      repo: env.mediaRepo,
      store: env.store,
      settlement: env.settlement,
      nowFn: () => clock,
      executor: {
        resolveTarget: () => ({
          trustedInstance: 'https://edge.example.invalid',
          credentialRef: computeCredentialRef(ch.id, 'media_pool'),
        }),
        submit: async () => ({
          kind: 'completed',
          items: [{ index: 0, b64Json: TINY_VALID_PNG_BASE64, mimeType: 'image/png' }],
          usage: { deliveredUnits: 1 },
        }),
        poll: async () => ({ kind: 'uncertain', reason: 'unused' }),
      },
    });

    // Run enough ticks to complete both tasks
    for (let i = 0; i < 10; i += 1) {
      const didWork = await worker.runOnce(clock);
      if (!didWork) break;
      clock += 100;
    }

    expect(env.mediaRepo.getTaskById(taskA.task.id)!.status).toBe('succeeded');
    expect(env.mediaRepo.getTaskById(taskPlan.task.id)!.status).toBe('succeeded');

    // 1) Cross-expiry scoped promo: `grant` was settled even after expiry; `grantB` was released WITHOUT extending expires_at!
    expect(promoRepo.getById(grant.id)!.remainingMicroCny).toBe(0);
    const reloadedGrantB = promoRepo.getById(grantB.id)!;
    expect(reloadedGrantB.remainingMicroCny).toBe(200_000);
    expect(reloadedGrantB.expiresAt).toBe(grantExpiresAt + 1_000); // NOT extended!
    // Attempting a new task now MUST fail to use expired grantB (and Day 2 plan still has full 20cr daily limit!)
    const activeGrantsNow = promoRepo.listMatchingActiveGrants({
      userId: user.id,
      walletMemberId: member.id,
      channelMerchantId: PLATFORM_MERCHANT_ID,
      channelGroup: 'media_pool',
      model: 'img-20',
      now: clock,
    });
    expect(activeGrantsNow).toHaveLength(0);

    // 2) Cross-midnight plan bucketing: spend recorded in Day 1 bucket, so Day 2 daily spent === 0!
    const tracker = getSubscriptionBucketTracker(env.db);
    tracker.clearCache();
    const day2Usage = tracker.getWindowUsage(
      activeSub.subscription.id,
      activeSub.subscription.startedAt,
      day2Early + 60_000,
      30 * 86_400_000,
    );
    expect(day2Usage.dailySpentMicroCny).toBe(0); // Day 2 daily quota clean!
    expect(day2Usage.monthlySpentMicroCny).toBe(200_000); // Counted in monthly total!
    expect(day2Usage.window5hSpentMicroCny).toBe(200_000); // Still inside 5h rolling window!

    // 3) Permanent dedupe survives DELETE FROM request_logs!
    env.db.raw.exec('DELETE FROM request_logs');
    const logCountAfterPurge = (
      env.db.raw.prepare('SELECT COUNT(*) AS cnt FROM request_logs').get() as { cnt: number }
    ).cnt;
    expect(logCountAfterPurge).toBe(0);

    const replaySettle = env.mediaRepo.runImmediateTx(() =>
      env.settlement.settleMediaTaskInTx({
        task: env.mediaRepo.getTaskById(taskA.task.id)!,
        outputAssets: env.mediaRepo.listTaskAssets(taskA.task.id, 'output'),
        now: clock + 1000,
      }),
    );
    expect(replaySettle.alreadyFinalized).toBe(true);
    // Still 0 new request_logs written on replay!
    const logCountAfterReplay = (
      env.db.raw.prepare('SELECT COUNT(*) AS cnt FROM request_logs').get() as { cnt: number }
    ).cnt;
    expect(logCountAfterReplay).toBe(0);
    expect(runLedgerReconciliationCheck({ db: env.db, now: clock }).walletMismatches).toHaveLength(0);
  });

  it('rolls back cleanly on real file-DB COMMIT/settlement failure, invalidates caches, keeps outputs un-downloadable, and settles strictly ONCE on retry', async () => {
    const env = createM3FileEnv('flash-media-m3-commit-fail-');
    let clock = 1_765_620_000_000;

    const ch = env.flashRepo.createChannel({
      name: 'CommitFail-Pool',
      baseUrl: 'https://cf.example.invalid/v1',
      tier: 1,
      providerPreset: 'new-api',
      apiKey: 'sk-cf',
      protocols: ['openai-images'],
      upstreamModel: 'img-50',
      modelPatterns: ['img-50'],
      channelGroup: 'media_pool',
      ownerMerchantId: PLATFORM_MERCHANT_ID,
      sourceType: 'official_payg',
      enabled: true,
      visibility: 'public',
      allowPaygAccess: true,
    });

    const member = env.flashRepo.createMember({
      name: 'CommitFailUser',
      totalCostLimitCny: 1.0, // 100 credits (already initializes wallet_credit_accounts = 1_000_000)
    });
    const user = await env.identity.createUser({
      username: 'cf_user',
      role: 'user',
      walletMemberId: member.id,
    });
    const key = env.flashRepo.createApiKey({
      name: 'CF-Key',
      memberId: member.id,
      ownerUserId: user.id,
      allowedProtocols: ['media-images'],
    });

    env.mediaRepo.upsertMediaProfile(
      makeFixedImageProfile({
        id: 'prof_cf_50',
        channelId: ch.id,
        model: 'img-50',
        creditsPerImage: 50,
      }),
      clock,
    );

    const service = new MediaTaskService({
      repo: env.mediaRepo,
      store: env.store,
      masterSecret: MASTER_SECRET,
      authMode: 'four_tier_hold',
      funding: env.funding,
      settlement: env.settlement,
      nowFn: () => clock,
    });

    const submitted = await service.submitAsyncTask({
      principalScope: `key:${key.record.id}`,
      ownerUserId: user.id,
      apiKeyId: key.record.id,
      walletMemberId: member.id,
      caller: { scopes: ['openai-images'] },
      rawRequest: {
        operation: 'image_generate',
        delivery: 'async',
        model: 'img-50',
        prompt: 'Commit rollback drill',
        n: 1,
        size: '1024x1024',
        quality: 'standard',
        idempotencyKey: 'cf-drill-1',
      },
      saleCreditsPerCny: 100,
      roundingMode: 'half_up',
      now: clock,
    });
    expect(submitted.ok).toBe(true);
    if (!submitted.ok) return;

    const worker = new MediaTaskWorker({
      workerId: 'w_cf',
      repo: env.mediaRepo,
      store: env.store,
      settlement: env.settlement,
      nowFn: () => clock,
      executor: {
        resolveTarget: () => ({
          trustedInstance: 'https://cf.example.invalid',
          credentialRef: computeCredentialRef(ch.id, 'media_pool'),
        }),
        submit: async () => ({
          kind: 'completed',
          items: [{ index: 0, b64Json: TINY_VALID_PNG_BASE64, mimeType: 'image/png' }],
          usage: { deliveredUnits: 1 },
        }),
        poll: async () => ({ kind: 'uncertain', reason: 'unused' }),
      },
    });

    // Advance to settling (staged output on disk, holds active)
    expect(await worker.runOnce(clock)).toBe(true);
    clock += 100;
    expect(await worker.runOnce(clock)).toBe(true);
    expect(env.mediaRepo.getTaskById(submitted.task.id)!.status).toBe('settling');

    // Inject DB failure right at final UPDATE media_tasks SET status = 'succeeded' (AFTER holds/members/ledger/credits ran inside tx!)
    env.db.raw.exec(`
      CREATE TRIGGER trg_sim_commit_fail
      BEFORE UPDATE OF status ON media_tasks
      WHEN NEW.status = 'succeeded'
      BEGIN
        SELECT RAISE(ABORT, 'SIMULATED_COMMIT_IO_FAILURE');
      END;
    `);

    clock += 100;
    await expect(worker.runOnce(clock)).rejects.toThrow(/SIMULATED_COMMIT_IO_FAILURE/);

    // Verify COMPLETE atomic rollback on real file DB!
    expect(env.mediaRepo.getTaskById(submitted.task.id)!.status).toBe('settling');
    const outputsAfterFail = env.mediaRepo.listTaskAssets(submitted.task.id, 'output');
    expect(outputsAfterFail).toHaveLength(1);
    expect(outputsAfterFail[0]!.visibility).toBe('staging');
    // Staging output MUST NOT be downloadable!
    const dlFail = await service.openAuthorizedAssetDownload({
      assetId: outputsAfterFail[0]!.id,
      principalScope: `key:${key.record.id}`,
      now: clock,
    });
    expect(dlFail.ok).toBe(false);

    // Holds STILL active, receipt NOT created, wallet & credits 100% untouched!
    expect(env.holdsRepo.listHoldsForTask(submitted.task.id)[0]!.status).toBe('active');
    expect(env.holdsRepo.getReceiptByTaskId(submitted.task.id)).toBeNull();
    expect(getWalletSpendableMicro(env.flashRepo.getMemberById(member.id)!)).toBe(1_000_000);
    expect(env.creditsRepo.getWalletAccount(member.id)!.paidCreditsMicro).toBe(1_000_000);
    expect(runLedgerReconciliationCheck({ db: env.db, now: clock }).walletMismatches).toHaveLength(0);
    expect(env.creditsRepo.verifyCreditLedgerZeroSum().ok).toBe(true);

    // Clear fault, recover stale lease, retry -> succeeds & charges strictly ONCE (50cr)!
    env.db.raw.exec('DROP TRIGGER trg_sim_commit_fail;');
    worker.recoverOnStartup(clock + 100, { forceReleaseAllLeases: true });
    clock += 200;
    expect(await worker.runOnce(clock)).toBe(true);

    expect(env.mediaRepo.getTaskById(submitted.task.id)!.status).toBe('succeeded');
    expect(env.holdsRepo.countActiveHoldsForTerminalTasks()).toBe(0);
    expect(getWalletSpendableMicro(env.flashRepo.getMemberById(member.id)!)).toBe(500_000);
    expect(env.creditsRepo.getWalletAccount(member.id)!.paidCreditsMicro).toBe(500_000);

    // Published output IS now downloadable!
    const dlOk = await service.openAuthorizedAssetDownload({
      assetId: outputsAfterFail[0]!.id,
      principalScope: `key:${key.record.id}`,
      now: clock,
    });
    expect(dlOk.ok).toBe(true);
    if (dlOk.ok) {
      const chunks: Buffer[] = [];
      for await (const chBuf of dlOk.stream) {
        chunks.push(Buffer.from(chBuf));
      }
      expect(Buffer.concat(chunks).byteLength).toBeGreaterThan(0);
    }

    expect(runLedgerReconciliationCheck({ db: env.db, now: clock }).walletMismatches).toHaveLength(0);
    expect(env.creditsRepo.verifyCreditLedgerZeroSum().ok).toBe(true);
  });

  it('enforces reconciling hold expiry, excludes media tokens from LLM quota estimator, and rejects Org/BYOK callers on V1 media tasks', async () => {
    const env = createM3FileEnv('flash-media-m3-misc-');
    let clock = 1_765_630_000_000;

    const ch = env.flashRepo.createChannel({
      name: 'Misc-Pool',
      baseUrl: 'https://misc.example.invalid/v1',
      tier: 1,
      providerPreset: 'opencode-go',
      apiKey: 'sk-misc',
      protocols: ['openai-chat', 'openai-images'],
      upstreamModel: 'claude-sonnet-4',
      modelPatterns: ['*'],
      channelGroup: 'media_pool',
      ownerMerchantId: PLATFORM_MERCHANT_ID,
      sourceType: 'subscription_relay',
      enabled: true,
      visibility: 'public',
      allowPaygAccess: true,
    });

    const member = env.flashRepo.createMember({
      name: 'MiscUser',
      totalCostLimitCny: 2.0,
    });
    const user = await env.identity.createUser({
      username: 'misc_user',
      role: 'user',
      walletMemberId: member.id,
    });
    const key = env.flashRepo.createApiKey({
      name: 'Misc-Key',
      memberId: member.id,
      ownerUserId: user.id,
      allowedProtocols: ['openai-chat', 'openai-images', 'media-images'],
    });

    const tokenImgProfile: ChannelMediaProfile = {
      id: 'prof_misc_tok',
      version: 1,
      channelId: ch.id,
      channelName: 'Misc-Pool',
      channelTier: 1,
      entryModel: 'gpt-image-tok',
      upstreamModel: 'gpt-image-tok',
      operation: 'image_generate',
      adapterId: 'relay-images-sync',
      submitModes: ['sync'],
      supportsCancel: false,
      credentialGroup: 'media_pool',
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
      maxBatchN: 2,
      partialDeliveryPolicy: 'by_delivered_units',
      maxResponseBytesPerUnit: 15 * 1024 * 1024,
      maxTotalResponseBytes: 64 * 1024 * 1024,
      pricing: {
        pricingVersion: 1,
        priceSource: 'independent_sale',
        meteringMode: 'token',
        independentUnit: 'credits_micro',
        specRates: [{ size: '1024x1024', quality: 'standard', unitAmount: 0 }],
        tokenRates: {
          inputPerMillionAmount: 100_000,
          outputPerMillionAmount: 400_000,
          maxOutputTokensPerUnit: 50_000,
        },
      },
    };
    env.mediaRepo.upsertMediaProfile(tokenImgProfile, clock);

    const service = new MediaTaskService({
      repo: env.mediaRepo,
      store: env.store,
      masterSecret: MASTER_SECRET,
      authMode: 'four_tier_hold',
      funding: env.funding,
      settlement: env.settlement,
      nowFn: () => clock,
    });

    // 1) V1 Org & BYOK callers rejected with 403
    const orgRes = await service.submitAsyncTask({
      principalScope: 'org:org_1',
      caller: {
        orgId: 'org_1',
        scopes: ['openai-images'],
      },
      rawRequest: {
        operation: 'image_generate',
        delivery: 'async',
        model: 'gpt-image-tok',
        prompt: 'Org denied',
        idempotencyKey: 'org-deny-1',
      },
      saleCreditsPerCny: 100,
      roundingMode: 'half_up',
      now: clock,
    });
    expect(orgRes.ok).toBe(false);
    if (!orgRes.ok) {
      expect(orgRes.error.httpStatus).toBe(403);
      expect(orgRes.error.code).toBe('org_media_not_supported');
    }

    const byokRes = await service.submitAsyncTask({
      principalScope: 'key:byok_1',
      caller: {
        isByok: true,
        scopes: ['openai-images'],
      },
      rawRequest: {
        operation: 'image_generate',
        delivery: 'async',
        model: 'gpt-image-tok',
        prompt: 'BYOK denied',
        idempotencyKey: 'byok-deny-1',
      },
      saleCreditsPerCny: 100,
      roundingMode: 'half_up',
      now: clock,
    });
    expect(byokRes.ok).toBe(false);
    if (!byokRes.ok) {
      expect(byokRes.error.httpStatus).toBe(403);
      expect(byokRes.error.code).toBe('byok_media_not_supported');
    }

    // 2) Reconciling hold timeout expiry releases active holds cleanly
    const recSub = await service.submitAsyncTask({
      principalScope: `key:${key.record.id}`,
      ownerUserId: user.id,
      apiKeyId: key.record.id,
      walletMemberId: member.id,
      caller: { scopes: ['openai-images'] },
      rawRequest: {
        operation: 'image_generate',
        delivery: 'async',
        model: 'gpt-image-tok',
        prompt: 'Uncertain submit',
        idempotencyKey: 'reconcile-timeout-1',
      },
      saleCreditsPerCny: 100,
      roundingMode: 'half_up',
      now: clock,
    });
    expect(recSub.ok).toBe(true);
    if (!recSub.ok) return;

    const uncertainWorker = new MediaTaskWorker({
      workerId: 'w_uncertain',
      repo: env.mediaRepo,
      store: env.store,
      settlement: env.settlement,
      nowFn: () => clock,
      executor: {
        resolveTarget: () => ({
          trustedInstance: 'https://misc.example.invalid',
          credentialRef: computeCredentialRef(ch.id, 'media_pool'),
        }),
        submit: async () => ({
          kind: 'uncertain',
          reason: 'gateway_timeout_504',
        }),
        poll: async () => ({ kind: 'uncertain', reason: 'unused' }),
      },
    });
    expect(await uncertainWorker.runOnce(clock)).toBe(true);
    const recTask = env.mediaRepo.getTaskById(recSub.task.id)!;
    expect(recTask.status).toBe('reconciling');
    expect(env.holdsRepo.listHoldsForTask(recTask.id)[0]!.status).toBe('active');

    // Expire past holdExpiresAt -> task transitions to failed & holds 100% released
    const expiredList = env.settlement.expireTimedOutReconcilingTasks(
      recTask.holdExpiresAt + 1_000,
    );
    expect(expiredList).toHaveLength(1);
    expect(expiredList[0]!.status).toBe('failed');
    expect(env.holdsRepo.countActiveHoldsForTerminalTasks()).toBe(0);
    expect(env.holdsRepo.getReceiptByTaskId(recTask.id)!.terminalKind).toBe('released');

    // 3) Token-metered image settlement MUST NOT pollute LLM quota estimator!
    const t0 = clock + 10_000;
    const t1 = t0 + 10 * 60_000;
    recordRawQuotaObservation(env.db, {
      observedAt: t0,
      channelId: ch.id,
      source: 'opencode-go',
      windowType: 'weekly',
      rawUsedPct: 10,
      resetsAt: t0 + 5 * 86_400_000,
    });
    // Insert 1 real LLM openai-chat log (1,000,000 input + 500,000 output tokens)
    env.db.raw
      .prepare(
        `INSERT INTO request_logs (
          id, created_at, api_key_id, channel_id, served_channel_id,
          client_protocol, upstream_protocol, translated, request_model, upstream_model,
          stream, status_code, outcome, attempts, sticky_hit, ttft_ms, duration_ms,
          input_tokens, cache_read_tokens, cache_write_tokens, output_tokens,
          request_units, platform_input_tokens, platform_output_tokens, usage_audit_status,
          cost_cny, merchant_id, underlying_merchant_id, merchant_earning_cny,
          platform_commission_cny, billing_hops_json, error_summary, attempt_trace_json
        ) VALUES ('req_llm_1', ?, ?, ?, ?, 'openai-chat', 'openai-chat', 0, 'claude-sonnet-4', 'claude-sonnet-4', 0, 200, 'success', 1, 0, 10, 50, 1000000, 0, 0, 500000, 1, 0, 0, 'verified_ok', 0.1, 'mch_platform', 'mch_platform', 0, 0.1, '[]', '', '[]')`,
      )
      .run(t0 + 60_000, key.record.id, ch.id, ch.id);

    // Settle a token-metered media-images task with massive 50,000,000 tokens in the same window!
    clock = t0 + 120_000;
    const tokSub = await service.submitAsyncTask({
      principalScope: `key:${key.record.id}`,
      ownerUserId: user.id,
      apiKeyId: key.record.id,
      walletMemberId: member.id,
      caller: { scopes: ['openai-images'] },
      rawRequest: {
        operation: 'image_generate',
        delivery: 'async',
        model: 'gpt-image-tok',
        prompt: 'High token image',
        idempotencyKey: 'tok-estimator-isolation',
      },
      saleCreditsPerCny: 100,
      roundingMode: 'half_up',
      now: clock,
    });
    expect(tokSub.ok).toBe(true);
    if (!tokSub.ok) return;

    const tokWorker = new MediaTaskWorker({
      workerId: 'w_tok',
      repo: env.mediaRepo,
      store: env.store,
      settlement: env.settlement,
      nowFn: () => clock,
      executor: {
        resolveTarget: () => ({
          trustedInstance: 'https://misc.example.invalid',
          credentialRef: computeCredentialRef(ch.id, 'media_pool'),
        }),
        submit: async () => ({
          kind: 'completed',
          items: [{ index: 0, b64Json: TINY_VALID_PNG_BASE64, mimeType: 'image/png' }],
          usage: {
            deliveredUnits: 1,
            inputTokens: 10_000,
            outputTokens: 40_000,
          },
        }),
        poll: async () => ({ kind: 'uncertain', reason: 'unused' }),
      },
    });
    expect(await tokWorker.runOnce(clock)).toBe(true);
    clock += 100;
    expect(await tokWorker.runOnce(clock)).toBe(true);
    clock += 100;
    expect(await tokWorker.runOnce(clock)).toBe(true);

    // Record second quota observation at t1 (used jumped 10% -> 20% = +10% for the 1.5M LLM tokens)
    recordRawQuotaObservation(env.db, {
      observedAt: t1,
      channelId: ch.id,
      source: 'opencode-go',
      windowType: 'weekly',
      rawUsedPct: 20,
      resetsAt: t0 + 5 * 86_400_000,
    });

    const est = estimateChannelRemainingQuota(env.db, ch.id, { now: t1 + 30_000 });
    // 10% used = 1,500,000 LLM tokens (EXCLUDING the 50,000 media-images tokens!)
    // Remaining 80% => 8 * 1,500,000 = 12,000,000 tokens (would be 12,400,000 if media leaked!)
    expect(est.state).toBe('estimated');
    expect(est.combined.estimatedRemainingTokens).toBe(12_000_000);

    // 4) Sub-key daily & monthly hard cost caps account for active media holds (429 budget_limit_exceeded)
    const cappedKey = env.flashRepo.createApiKey({
      name: 'Capped-Media-Key',
      memberId: member.id,
      ownerUserId: user.id,
      dailyCostSoftLimitCny: 0.5, // 50 credits daily cap
      enforceDailyCostLimit: true,
      allowedProtocols: ['media-images'],
    });
    env.mediaRepo.upsertMediaProfile(
      makeFixedImageProfile({
        id: 'prof_misc_30cr',
        channelId: ch.id,
        model: 'img-cap-30',
        creditsPerImage: 30,
      }),
      clock,
    );
    const cap1 = await service.submitAsyncTask({
      principalScope: `key:${cappedKey.record.id}`,
      ownerUserId: user.id,
      apiKeyId: cappedKey.record.id,
      walletMemberId: member.id,
      caller: { scopes: ['openai-images'] },
      rawRequest: {
        operation: 'image_generate',
        delivery: 'async',
        model: 'img-cap-30',
        prompt: 'First 30cr within 50cr daily key cap',
        n: 1,
        size: '1024x1024',
        quality: 'standard',
        idempotencyKey: 'cap-daily-1',
      },
      saleCreditsPerCny: 100,
      roundingMode: 'half_up',
      now: clock,
    });
    expect(cap1.ok).toBe(true);
    const cap2 = await service.submitAsyncTask({
      principalScope: `key:${cappedKey.record.id}`,
      ownerUserId: user.id,
      apiKeyId: cappedKey.record.id,
      walletMemberId: member.id,
      caller: { scopes: ['openai-images'] },
      rawRequest: {
        operation: 'image_generate',
        delivery: 'async',
        model: 'img-cap-30',
        prompt: 'Second 30cr breaches 50cr daily key cap',
        n: 1,
        size: '1024x1024',
        quality: 'standard',
        idempotencyKey: 'cap-daily-2',
      },
      saleCreditsPerCny: 100,
      roundingMode: 'half_up',
      now: clock,
    });
    expect(cap2.ok).toBe(false);
    if (!cap2.ok) {
      expect(cap2.error.httpStatus).toBe(429);
      expect(cap2.error.code).toBe('budget_limit_exceeded');
    }
  });
});
