import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../server/app.js';
import { loadConfig } from '../server/config.js';
import { AlertNotifier } from '../server/core/notifier.js';
import { wirePhase2aPaymentHooks } from '../server/core/payments/hooks-wiring.js';
import { runLedgerReconciliationCheck } from '../server/core/payments/reconciliation-sentinel.js';
import { PaymentService } from '../server/core/payments/service.js';
import { buildStripeSignatureHeader } from '../server/core/payments/stripe.js';
import { prepareBodyAndOutputReservation } from '../server/core/proxy/budget-capping.js';
import { createStreamLeaseExtender } from '../server/core/proxy/budget-estimator.js';
import {
  applyReasoningSuffixToUpstreamBody,
  resolveReasoningSuffix,
} from '../server/core/proxy/reasoning-suffix.js';
import { RuntimeState } from '../server/core/runtime-state.js';
import {
  clearTestLoopbackOrigins,
  registerTestLoopbackOrigin,
} from '../server/core/ssrf.js';
import {
  SUBSCRIPTION_POOL_ACCOUNT_ID,
  resolveProxyDualTrackPreFlight,
  settleProxyDualTrackInSavepoint,
} from '../server/core/subscriptions/dual-track-billing.js';
import { getSubscriptionBucketTracker } from '../server/core/subscriptions/bucket-tracker.js';
import { DAY_MS } from '../server/core/time.js';
import { encryptSecret } from '../server/db/crypto.js';
import { IdentityRepository } from '../server/db/identity-repo.js';
import { LedgerRepository } from '../server/db/ledger-repo.js';
import { OAuthReferralRepository } from '../server/db/oauth-referral-repo.js';
import { RedeemRepository } from '../server/db/redeem-repo.js';
import {
  FlashRepository,
  getWalletSpendableMicro,
  toMicroCnyInt,
} from '../server/db/repositories.js';
import { FlashDatabase, PLATFORM_MERCHANT_ID } from '../server/db/sqlite.js';
import {
  activateUserSubscriptionFromOrder,
  getSubscriptionRepository,
} from '../server/db/subscription-repo.js';

const tempDirs: string[] = [];
const openServers: http.Server[] = [];
const openDbs: FlashDatabase[] = [];

afterEach(async () => {
  clearTestLoopbackOrigins();
  while (openServers.length > 0) {
    const srv = openServers.pop()!;
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
  while (openDbs.length > 0) {
    try {
      openDbs.pop()!.close();
    } catch {
      /* ignore */
    }
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

async function startCaptureServer(
  handler: (
    req: http.IncomingMessage,
    rawBody: Buffer,
    res: http.ServerResponse,
  ) => void | Promise<void>,
): Promise<{
  baseUrl: string;
  requests: Array<{
    url: string;
    method: string;
    body: Record<string, unknown>;
    rawBody: Buffer;
  }>;
}> {
  const requests: Array<{
    url: string;
    method: string;
    body: Record<string, unknown>;
    rawBody: Buffer;
  }> = [];
  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    const rawBody = Buffer.concat(chunks);
    let parsed: Record<string, unknown> = {};
    try {
      parsed = JSON.parse(rawBody.toString('utf8')) as Record<string, unknown>;
    } catch {
      parsed = {};
    }
    requests.push({
      url: req.url ?? '',
      method: req.method ?? 'POST',
      body: parsed,
      rawBody,
    });
    await handler(req, rawBody, res);
  });
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
  openServers.push(server);
  const addr = server.address();
  if (!addr || typeof addr === 'string') {
    throw new Error('Failed to bind capture server');
  }
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  registerTestLoopbackOrigin(baseUrl);
  return { baseUrl, requests };
}

function sendJsonOk(
  res: http.ServerResponse,
  body: Record<string, unknown>,
): void {
  res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body));
}

function setupCloseoutEnv() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flash-p2a-r2-'));
  tempDirs.push(dataDir);
  const dbPath = path.join(dataDir, 'flash.db');
  const db = new FlashDatabase(dbPath);
  openDbs.push(db);
  const config = loadConfig({
    PORT: '0',
    HOST: '127.0.0.1',
    DATA_DIR: dataDir,
    DB_PATH: dbPath,
    FLASH_SECRET: 'p2a-r2-closeout-master-secret-0123456789',
    FLASH_STUDIO_ADMIN_PASSWORD: 'AdminPassword!23',
  });
  const repo = new FlashRepository(db, config.secret);
  const identity = new IdentityRepository(db);
  const redeem = new RedeemRepository(db);
  const ledger = new LedgerRepository(db);
  const runtime = new RuntimeState(db);
  const notifier = new AlertNotifier(db);
  const paymentService = new PaymentService({
    db,
    repo,
    masterSecret: config.secret,
  });
  wirePhase2aPaymentHooks({ db, repo, paymentService });
  const app = createApp({
    config,
    db,
    repo,
    identity,
    redeem,
    runtime,
    notifier,
    paymentService,
    startedAt: Date.now(),
  });
  return {
    dataDir,
    config,
    db,
    repo,
    identity,
    redeem,
    ledger,
    runtime,
    paymentService,
    app,
  };
}

function configureStripeWebhook(
  db: FlashDatabase,
  masterSecret: string,
  webhookSecret = 'whsec_p2a_r2_closeout_test',
): string {
  const settings = db.getSystemSettings();
  db.updateSystemSettings({
    payments: {
      ...settings.payments,
      stripe: {
        ...settings.payments.stripe,
        enabled: true,
        secretKeyEnc: encryptSecret('sk_test_p2a_r2', masterSecret),
        webhookSecretEnc: encryptSecret(webhookSecret, masterSecret),
        defaultCurrency: 'USD',
        fxRateMicro: 7_200_000,
      },
    },
  });
  return webhookSecret;
}

async function sendSignedStripeEvent(
  app: ReturnType<typeof createApp>,
  webhookSecret: string,
  event: Record<string, unknown>,
  nowMs = Date.now(),
): Promise<Response> {
  const rawBody = JSON.stringify(event);
  const sig = buildStripeSignatureHeader(
    rawBody,
    webhookSecret,
    Math.floor(nowMs / 1000),
  );
  return app.request('http://127.0.0.1/api/webhooks/payments/stripe', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'stripe-signature': sig,
    },
    body: rawBody,
  });
}

async function createPaidStripeOrder(
  env: ReturnType<typeof setupCloseoutEnv>,
  opts: {
    username: string;
    amountMicroCny: number;
    originalAmountMinor: number;
    bonusMicroCny?: number;
    externalTxnId: string;
  },
) {
  const wallet = env.repo.createMember({
    name: `${opts.username}-wallet`,
    totalCostLimitCny: 0,
    enforceTotalCostLimit: true,
  });
  const user = await env.identity.createUser({
    username: opts.username,
    displayName: opts.username,
    passwordHash: 'hash_placeholder',
    role: 'user',
    walletMemberId: wallet.id,
  });
  const order = env.paymentService.paymentRepo.createOrder({
    userId: user.id,
    walletMemberId: wallet.id,
    provider: 'stripe',
    channelMethod: 'card',
    orderKind: 'topup',
    planCode: 'topup_100',
    amountMicroCny: opts.amountMicroCny,
    bonusMicroCny: opts.bonusMicroCny ?? 0,
    currency: 'USD',
    originalAmountMinor: opts.originalAmountMinor,
    fxRateMicro: 7_200_000,
  });
  env.paymentService.settleOrderPaid({
    orderId: order.id,
    provider: 'stripe',
    externalTxnId: opts.externalTxnId,
    currency: 'USD',
    originalAmountMinor: opts.originalAmountMinor,
    source: 'webhook',
  });
  return { wallet, user, order: env.paymentService.paymentRepo.getOrderById(order.id)! };
}

describe('Phase 2A Audit Round 2 Closeout (2×P1 + 4×P2)', () => {
  it('P1-R1: prevents double-clawback on mixed refund events, clamps multi-partial rounding dust to 0, and supports dispute after partial or full refund', async () => {
    const env = setupCloseoutEnv();
    const whSecret = configureStripeWebhook(env.db, env.config.secret);

    // ① Mixed events: manual partial refund (500/1000) then charge.refunded with cumulative amount_refunded=500 & different externalRefundId -> MUST NOT double-clawback!
    const c1 = await createPaidStripeOrder(env, {
      username: 'stripe_mix_user',
      amountMicroCny: 100_000_000,
      originalAmountMinor: 1000,
      externalTxnId: 'pi_mix_001',
    });
    const manualRes = env.paymentService.reverseOrderRefundOrDispute({
      orderId: c1.order.id,
      provider: 'stripe',
      externalRefundId: 'manual_partial_001',
      kind: 'refund',
      originalRefundMinor: 500,
      currency: 'USD',
      source: 'manual',
      reason: 'manual_partial',
    });
    expect(manualRes.reversed).toBe(true);
    expect(manualRes.refund.refundMicroCny).toBe(50_000_000);

    const mixWebhookRes = await sendSignedStripeEvent(env.app, whSecret, {
      id: 'evt_chg_mix_001',
      type: 'charge.refunded',
      data: {
        object: {
          id: 'ch_mix_001',
          payment_intent: 'pi_mix_001',
          currency: 'usd',
          amount: 1000,
          amount_refunded: 500,
          metadata: { order_id: c1.order.id },
          refunds: {
            has_more: false,
            data: [
              { id: 're_stripe_different_id_001', amount: 500, status: 'succeeded' },
            ],
          },
        },
      },
    });
    expect(mixWebhookRes.status).toBe(200);
    const mixJson = (await mixWebhookRes.json()) as {
      received: boolean;
      reversed: boolean;
      alreadyProcessed: boolean;
    };
    expect(mixJson.received).toBe(true);
    expect(mixJson.reversed).toBe(false);
    expect(mixJson.alreadyProcessed).toBe(true);
    expect(
      env.paymentService.paymentRepo.sumSettledRefundsForOrder(c1.order.id)
        .refundMicroCny,
    ).toBe(50_000_000);
    expect(
      getWalletSpendableMicro(env.repo.getMemberById(c1.wallet.id)!, 0),
    ).toBe(50_000_000);

    // ② 5 consecutive partial refunds summing to originalAmountMinor (both round-up overflow & round-down dust cases) -> 0 residual, no 400!
    // Case 2a: round-up overflow (100_000_000 / 1391: 4*278 + 279 = 1391; naive sum = 100_000_001)
    const c2a = await createPaidStripeOrder(env, {
      username: 'stripe_5part_up',
      amountMicroCny: 100_000_000,
      originalAmountMinor: 1391,
      externalTxnId: 'pi_5part_up',
    });
    for (const [idx, minor] of [278, 278, 278, 278, 279].entries()) {
      const r = await sendSignedStripeEvent(env.app, whSecret, {
        id: `evt_up_${idx}`,
        type: 'refund.created',
        data: {
          object: {
            id: `re_up_${idx}`,
            payment_intent: 'pi_5part_up',
            currency: 'usd',
            amount: minor,
            status: 'succeeded',
            metadata: { order_id: c2a.order.id },
          },
        },
      });
      expect(r.status).toBe(200);
    }
    expect(
      env.paymentService.paymentRepo.sumSettledRefundsForOrder(c2a.order.id)
        .refundMicroCny,
    ).toBe(100_000_000);

    // Case 2b: round-down dust (100_000_000 / 1396: 4*279 + 280 = 1396; naive sum = 99_999_999)
    const c2b = await createPaidStripeOrder(env, {
      username: 'stripe_5part_down',
      amountMicroCny: 100_000_000,
      originalAmountMinor: 1396,
      externalTxnId: 'pi_5part_down',
    });
    for (const [idx, minor] of [279, 279, 279, 279, 280].entries()) {
      const r = await sendSignedStripeEvent(env.app, whSecret, {
        id: `evt_down_${idx}`,
        type: 'refund.created',
        data: {
          object: {
            id: `re_down_${idx}`,
            payment_intent: 'pi_5part_down',
            currency: 'usd',
            amount: minor,
            status: 'succeeded',
            metadata: { order_id: c2b.order.id },
          },
        },
      });
      expect(r.status).toBe(200);
    }
    expect(
      env.paymentService.paymentRepo.sumSettledRefundsForOrder(c2b.order.id)
        .refundMicroCny,
    ).toBe(100_000_000);

    // ③ Partial refund (400/1000) followed by full-amount dispute (1000) -> claws back ONLY remaining 60_000_000 & marks 'disputed'
    const c3 = await createPaidStripeOrder(env, {
      username: 'stripe_partial_dispute',
      amountMicroCny: 100_000_000,
      originalAmountMinor: 1000,
      externalTxnId: 'pi_pdisp_001',
    });
    const partRes = await sendSignedStripeEvent(env.app, whSecret, {
      id: 'evt_pdisp_ref',
      type: 'refund.created',
      data: {
        object: {
          id: 're_pdisp_400',
          payment_intent: 'pi_pdisp_001',
          currency: 'usd',
          amount: 400,
          status: 'succeeded',
          metadata: { order_id: c3.order.id },
        },
      },
    });
    expect(partRes.status).toBe(200);

    const dispAfterPart = await sendSignedStripeEvent(env.app, whSecret, {
      id: 'evt_pdisp_cb',
      type: 'charge.dispute.created',
      data: {
        object: {
          id: 'dp_pdisp_001',
          payment_intent: 'pi_pdisp_001',
          currency: 'usd',
          amount: 1000,
          reason: 'fraudulent',
          metadata: { order_id: c3.order.id },
        },
      },
    });
    expect(dispAfterPart.status).toBe(200);
    expect(env.paymentService.paymentRepo.getOrderById(c3.order.id)!.status).toBe(
      'disputed',
    );
    expect(
      env.paymentService.paymentRepo.sumSettledRefundsForOrder(c3.order.id)
        .refundMicroCny,
    ).toBe(100_000_000);
    expect(
      getWalletSpendableMicro(env.repo.getMemberById(c3.wallet.id)!, 0),
    ).toBe(0);

    // ④ 100% refunded order receives dispute -> idempotent HTTP 200, upgrades to 'disputed', records 0-micro payment_refunds + audit log, ledger zero-sum!
    const dispAfterFull = await sendSignedStripeEvent(env.app, whSecret, {
      id: 'evt_full_disp_001',
      type: 'charge.dispute.created',
      data: {
        object: {
          id: 'dp_after_full_001',
          payment_intent: 'pi_5part_up',
          currency: 'usd',
          amount: 1391,
          reason: 'general',
          metadata: { order_id: c2a.order.id },
        },
      },
    });
    expect(dispAfterFull.status).toBe(200);
    expect(
      env.paymentService.paymentRepo.getOrderById(c2a.order.id)!.status,
    ).toBe('disputed');
    const dpRow = env.paymentService.paymentRepo.getRefundByExternalId(
      'stripe',
      'dp_after_full_001',
    );
    expect(dpRow).toBeDefined();
    expect(dpRow!.kind).toBe('dispute');
    expect(dpRow!.refundMicroCny).toBe(0);

    // Replay same dispute -> idempotent 200
    const dispReplay = await sendSignedStripeEvent(env.app, whSecret, {
      id: 'evt_full_disp_001_replay',
      type: 'charge.dispute.created',
      data: {
        object: {
          id: 'dp_after_full_001',
          payment_intent: 'pi_5part_up',
          currency: 'usd',
          amount: 1391,
          reason: 'general',
          metadata: { order_id: c2a.order.id },
        },
      },
    });
    expect(dispReplay.status).toBe(200);

    const auditCount = env.db.raw
      .prepare(
        `SELECT COUNT(*) AS cnt FROM security_audit_logs
         WHERE action = 'payment_order_disputed' AND target_id = ?`,
      )
      .get(c2a.order.id) as { cnt: number };
    expect(auditCount.cnt).toBe(1);

    // Reconciliation sentinel confirms 100% zero-sum + wallet + payment ledger invariants
    const recon = runLedgerReconciliationCheck({ db: env.db, trigger: 'manual' });
    expect(recon.run.ledgerZeroSumOk).toBe(true);
    expect(recon.run.walletInvariantOk).toBe(true);
    expect(recon.run.paymentLedgerMatchOk).toBe(true);
    expect(recon.run.diffMicroCny).toBe(0);
  });

  it('P1-R2: migrates explicit/cross-protocol max_tokens to max_completion_tokens for OpenAI reasoning and enforces hardCap on openai-chat & openai-responses', async () => {
    const env = setupCloseoutEnv();

    // ① Unit assertions: explicit max_tokens on o3, gpt-5, reasoning_effort, and -high suffix
    const o3Migrated = applyReasoningSuffixToUpstreamBody(
      { model: 'o3', max_tokens: 4000, messages: [{ role: 'user', content: 'hi' }] },
      'openai-chat',
      resolveReasoningSuffix('o3'),
      { maxOutputTokensCap: 3000 },
    );
    expect(o3Migrated.max_tokens).toBeUndefined();
    expect(o3Migrated.max_completion_tokens).toBe(3000);

    const gpt5Stricter = applyReasoningSuffixToUpstreamBody(
      {
        model: 'gpt-5',
        max_tokens: 4000,
        max_completion_tokens: 1500,
        messages: [{ role: 'user', content: 'hi' }],
      },
      'openai-chat',
      resolveReasoningSuffix('gpt-5'),
      { maxOutputTokensCap: 5000 },
    );
    expect(gpt5Stricter.max_tokens).toBeUndefined();
    expect(gpt5Stricter.max_completion_tokens).toBe(1500);

    const effortMigrated = applyReasoningSuffixToUpstreamBody(
      {
        model: 'gpt-4.1',
        reasoning_effort: 'high',
        max_tokens: 9000,
        messages: [{ role: 'user', content: 'hi' }],
      },
      'openai-chat',
      resolveReasoningSuffix('gpt-4.1'),
      { maxOutputTokensCap: 6000 },
    );
    expect(effortMigrated.max_tokens).toBeUndefined();
    expect(effortMigrated.max_completion_tokens).toBe(6000);

    // ② openai-responses consumes hardCap and migrates any stray max_tokens
    const respCapped = applyReasoningSuffixToUpstreamBody(
      { model: 'o3', input: 'hi', max_output_tokens: 12_000 },
      'openai-responses',
      resolveReasoningSuffix('o3-high'),
      { maxOutputTokensCap: 5_000 },
    );
    expect(respCapped.max_output_tokens).toBe(5_000);
    expect((respCapped.reasoning as Record<string, unknown>).effort).toBe('high');

    // Non-OpenAI additive openai-chat (thinking.budget_tokens) clamps max_tokens <= max(1, hardCap - budgetTokens)
    const additiveCapped = applyReasoningSuffixToUpstreamBody(
      {
        model: 'deepseek-r1',
        max_tokens: 10_000,
        thinking: { type: 'enabled', budget_tokens: 4_000 },
        messages: [{ role: 'user', content: 'hi' }],
      },
      'openai-chat',
      resolveReasoningSuffix('deepseek-r1'),
      { maxOutputTokensCap: 7_500 },
    );
    expect(additiveCapped.max_completion_tokens).toBeUndefined();
    expect(additiveCapped.max_tokens).toBe(3_500);

    // prepareBodyAndOutputReservation also migrates explicit max_tokens on openai-chat reasoning models
    const prep = prepareBodyAndOutputReservation({
      body: {
        model: 'o3',
        max_tokens: 2048,
        messages: [{ role: 'user', content: 'hi' }],
      },
      clientProtocol: 'openai-chat',
      isStream: false,
      isNonStreamSingleShot: false,
      hasAnyCostHardLimit: true,
      minRemainingHardBudgetMicro: 5_000_000,
      ignoreOffPeakDiscount: false,
      startTime: Date.now(),
      fallbackInputTokens: 10,
      requestUnits: 1,
      effectiveModelForCheck: 'o3',
      reserveCandidateModels: ['o3'],
      settings: env.db.getSystemSettings(),
      priceMultiplier: 1,
      maxCompoundMult: 1,
      reasoningSuffix: resolveReasoningSuffix('o3'),
    });
    expect(prep.effectiveBody.max_tokens).toBeUndefined();
    expect(prep.effectiveBody.max_completion_tokens).toBe(2048);

    // ③ E2E cross-protocol anthropic -> openai-chat on o3-high with finite non-stream budget
    const oaiSrv = await startCaptureServer((_req, _raw, res) =>
      sendJsonOk(res, {
        id: 'chatcmpl_r2_o3',
        object: 'chat.completion',
        created: Math.floor(Date.now() / 1000),
        model: 'o3',
        choices: [
          {
            index: 0,
            message: { role: 'assistant', content: 'ok' },
            finish_reason: 'stop',
          },
        ],
        usage: { prompt_tokens: 10, completion_tokens: 50, total_tokens: 60 },
      }),
    );

    const curSettings = env.db.getSystemSettings();
    env.db.updateSystemSettings({
      modelPricing: [
        {
          pattern: 'o3*',
          label: 'OpenAI o3',
          inputPerM: 10,
          outputPerM: 100,
          cacheReadPerM: 2,
          cacheWritePerM: 12,
          offPeakDiscount: false,
        },
        ...curSettings.modelPricing,
      ],
    });
    env.repo.createChannel({
      name: 'O3OpenAiChat',
      providerPreset: 'custom',
      baseUrl: `${oaiSrv.baseUrl}/v1`,
      apiKey: 'sk-o3-r2',
      upstreamModel: 'o3',
      modelPatterns: ['o3'],
      protocols: ['openai-chat'],
      ownerMerchantId: PLATFORM_MERCHANT_ID,
      sourceType: 'official_payg',
    });

    // Wallet ¥1.80 -> at ¥100/1M output tokens, affordable output ≈ 17,999 tokens
    const wallet = env.repo.createMember({
      name: 'CrossProtoO3Wallet',
      totalCostLimitCny: 1.8,
      enforceTotalCostLimit: true,
    });
    const key = env.repo.createApiKey({
      name: 'cross-o3-key',
      memberId: wallet.id,
    });

    const anthToOaiRes = await env.app.request('http://127.0.0.1/v1/messages', {
      method: 'POST',
      headers: {
        'x-api-key': key.plaintextKey,
        'anthropic-version': '2023-06-01',
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'o3-high',
        max_tokens: 4096,
        messages: [{ role: 'user', content: 'solve' }],
      }),
    });
    expect(anthToOaiRes.status).toBe(200);
    expect(oaiSrv.requests.length).toBe(1);
    const forwarded = oaiSrv.requests[0]!.body;
    expect(forwarded.max_tokens).toBeUndefined();
    expect(forwarded.reasoning_effort).toBe('high');
    expect(Number(forwarded.max_completion_tokens)).toBeGreaterThan(0);
    expect(Number(forwarded.max_completion_tokens)).toBeLessThanOrEqual(18_000);
  });

  it('P2-R1: returns hasPassword=false for pure OAuth user, allows passwordless first-time set-password, and unlocks last OAuth unbind', async () => {
    const env = setupCloseoutEnv();
    const oauthRepo = new OAuthReferralRepository(env.db);

    const wallet = env.repo.createMember({
      name: 'oauth-only-wallet',
      totalCostLimitCny: 0,
      enforceTotalCostLimit: true,
    });
    const user = await env.identity.createUser({
      username: 'oauth_only_user',
      displayName: 'OAuth Only',
      passwordHash: '',
      role: 'user',
      walletMemberId: wallet.id,
    });
    oauthRepo.bindIdentityInTransaction({
      userId: user.id,
      profile: {
        provider: 'github',
        subjectId: 'gh_999001',
        username: 'oauth_only_gh',
        displayName: 'OAuth Only',
        email: 'oauth@example.com',
        avatarUrl: null,
        trustLevel: 0,
        accountCreatedAt: Date.now() - 10 * DAY_MS,
      },
    });

    const { rawToken } = env.identity.createSession({
      userId: user.id,
      ttlMs: 3600_000,
      ip: '127.0.0.1',
      userAgent: 'vitest',
    });
    const cookie = `flash_studio_session=${rawToken}`;

    const statusBefore = await env.app.request('http://127.0.0.1/api/auth/status', {
      headers: { cookie },
    });
    expect(statusBefore.status).toBe(200);
    const statusBeforeJson = (await statusBefore.json()) as {
      user: { hasPassword: boolean };
    };
    expect(statusBeforeJson.user.hasPassword).toBe(false);

    const meBefore = await env.app.request('http://127.0.0.1/api/me', {
      headers: { cookie },
    });
    expect(meBefore.status).toBe(200);
    const meBeforeJson = (await meBefore.json()) as {
      user: { hasPassword: boolean };
    };
    expect(meBeforeJson.user.hasPassword).toBe(false);

    // Unbind last OAuth before setting password -> rejected
    const unbindBlocked = await env.app.request(
      'http://127.0.0.1/api/me/oauth-bindings/github',
      { method: 'DELETE', headers: { cookie } },
    );
    expect(unbindBlocked.status).toBe(400);

    // Set initial password WITHOUT currentPassword
    const setPwdRes = await env.app.request(
      'http://127.0.0.1/api/auth/change-password',
      {
        method: 'POST',
        headers: { cookie, 'content-type': 'application/json' },
        body: JSON.stringify({ newPassword: 'FirstLocalPassword123!' }),
      },
    );
    expect(setPwdRes.status).toBe(200);

    const statusAfter = await env.app.request('http://127.0.0.1/api/auth/status', {
      headers: { cookie },
    });
    const statusAfterJson = (await statusAfter.json()) as {
      user: { hasPassword: boolean };
    };
    expect(statusAfterJson.user.hasPassword).toBe(true);

    const meAfter = await env.app.request('http://127.0.0.1/api/me', {
      headers: { cookie },
    });
    const meAfterJson = (await meAfter.json()) as {
      user: { hasPassword: boolean };
    };
    expect(meAfterJson.user.hasPassword).toBe(true);

    // Now unbinding the last OAuth provider succeeds
    const unbindOk = await env.app.request(
      'http://127.0.0.1/api/me/oauth-bindings/github',
      { method: 'DELETE', headers: { cookie } },
    );
    expect(unbindOk.status).toBe(200);
  });

  it('P2-R2: resets custom 14-day plan monthly cycle on day 15 across preflight, settlement, and stream lease extender', async () => {
    const env = setupCloseoutEnv();
    const subRepo = getSubscriptionRepository(env.db);
    const tracker = getSubscriptionBucketTracker(env.db);

    const wallet = env.repo.createMember({
      name: 'custom-14d-wallet',
      totalCostLimitCny: 0,
      enforceTotalCostLimit: true,
    });
    const user = await env.identity.createUser({
      username: 'custom_14d_user',
      displayName: '14d User',
      passwordHash: 'h',
      role: 'user',
      walletMemberId: wallet.id,
    });
    const key = env.repo.createApiKey({
      name: 'k-14d',
      ownerUserId: user.id,
      memberId: wallet.id,
    });

    subRepo.upsertPlan({
      code: 'plan_sprint_14d',
      name: 'Sprint 14D Plan',
      priceMicroCny: 29_000_000,
      durationDays: 14,
      window5hMicroCny: 50_000_000,
      dailyLimitMicroCny: 50_000_000,
      monthlyLimitMicroCny: 10_000_000, // ¥10 per 14-day cycle
      maxConcurrency: 5,
      rpmLimit: 60,
      allowedModels: ['gpt-4o'],
      enabled: true,
    });

    const startTs = Date.UTC(2026, 5, 1, 0, 0, 0);
    // Activate 2 consecutive 14-day periods (28 days total so sub is still active on day 15)
    const activated = activateUserSubscriptionFromOrder(env.db, {
      userId: user.id,
      planCode: 'plan_sprint_14d',
      sourceOrderId: 'ord_14d_1',
      durationDays: 28,
      now: startTs,
    });
    const sub = activated.subscription;

    // Exhaust the full ¥10 cycle quota on day 2
    tracker.recordUsage({
      subscriptionId: sub.id,
      spentMicroCny: 10_000_000,
      requestCount: 1,
      tokens: 1000,
      now: startTs + 1 * DAY_MS + 3600_000,
    });

    // Day 13: still in first 14-day cycle -> quota exhausted (0 remaining)
    const day13 = startTs + 13 * DAY_MS;
    const preDay13 = resolveProxyDualTrackPreFlight({
      db: env.db,
      getPlanPendingMicro: () => 0,
      ownerUserId: user.id,
      walletMemberId: wallet.id,
      requestModel: 'gpt-4o',
      estimatedCostMicroCny: 1_000_000,
      minGuaranteedInputMicroCny: 500_000,
      walletSpendableMicroCny: 0,
      walletSettledSpendableMicroCny: 0,
      walletHardLimitEnforced: true,
      now: day13,
    });
    expect(preDay13.allowed).toBe(false);

    // Day 15 (startTs + 14.5 days): second 14-day cycle -> monthly quota resets to full ¥10!
    const day15 = startTs + 14 * DAY_MS + 12 * 3600_000;
    const preDay15 = resolveProxyDualTrackPreFlight({
      db: env.db,
      getPlanPendingMicro: () => 0,
      ownerUserId: user.id,
      walletMemberId: wallet.id,
      requestModel: 'gpt-4o',
      estimatedCostMicroCny: 2_000_000,
      minGuaranteedInputMicroCny: 500_000,
      walletSpendableMicroCny: 0,
      walletSettledSpendableMicroCny: 0,
      walletHardLimitEnforced: true,
      now: day15,
    });
    expect(preDay15.allowed).toBe(true);
    expect(preDay15.track).toBe('plan_only');
    expect(preDay15.planRemainingMicroCny).toBe(10_000_000);

    // Settlement on day 15 also sees reset 14-day cycle quota
    const settleDay15 = settleProxyDualTrackInSavepoint({
      db: env.db,
      requestId: 'req_14d_day15',
      ownerUserId: user.id,
      walletMemberId: wallet.id,
      requestModel: 'gpt-4o',
      totalCostMicroCny: 2_000_000,
      totalTokens: 500,
      ledgerInputs: [
        {
          createdAt: day15,
          requestId: 'req_14d_day15',
          accountType: 'wallet',
          accountId: wallet.id,
          kind: 'usage_charge',
          amountCny: -2,
          merchantId: null,
          hop: 0,
          note: 'usage',
        },
        {
          createdAt: day15,
          requestId: 'req_14d_day15',
          accountType: 'platform',
          accountId: 'platform',
          kind: 'usage_charge',
          amountCny: 2,
          merchantId: null,
          hop: 0,
          note: 'usage',
        },
      ],
      payer: { accountType: 'wallet', accountId: wallet.id },
      now: day15,
    });
    expect(settleDay15.applied).toBe(true);
    expect(settleDay15.planDeductionMicroCny).toBe(2_000_000);
    expect(settleDay15.walletDeductionMicroCny).toBe(0);

    // Stream lease extender on day 15 also uses 14-day cycle duration (8M remaining)
    const extender = createStreamLeaseExtender({
      repo: env.repo,
      runtime: env.runtime,
      settings: env.db.getSystemSettings(),
      apiKeyRecord: key.record,
      member: wallet,
      effectiveModelForCheck: 'gpt-4o',
      reservationId: '',
      initialReservedOutputTokens: 1024,
      hasMemberTotalCostHardLimit: true,
      hasMemberDailyCostHardLimit: false,
      hasKeyTotalCostHardLimit: false,
      hasKeyDailyCostHardLimit: false,
      effectiveKeyDailyCostLimit: null,
      hasMonthlyCostHardLimit: false,
      dualTrack: {
        subscriptionId: sub.id,
        planReservationId: env.runtime.reservePlanPendingMicro(sub.id, 100_000),
        autoFallbackWallet: false,
      },
    });
    const origDateNow = Date.now;
    Date.now = () => day15;
    try {
      const extRes = extender({
        observedOutputTokens: 4096,
        actualUpstreamModel: 'gpt-4o',
        compoundMultiplier: 1,
      });
      expect(extRes.ok).toBe(true);
    } finally {
      Date.now = origDateNow;
    }
  });

  it('P2-R3: allows /v1/audio/transcriptions preflight for zero-wallet active monthly-plan user, while still blocking arrears wallet', async () => {
    const env = setupCloseoutEnv();
    const asrSrv = await startCaptureServer((_req, _raw, res) =>
      sendJsonOk(res, { text: 'hello monthly plan audio' }),
    );
    env.repo.createChannel({
      name: 'PlatWhisper',
      providerPreset: 'custom',
      baseUrl: `${asrSrv.baseUrl}/v1`,
      apiKey: 'sk-whisper',
      upstreamModel: 'whisper-1',
      modelPatterns: ['whisper-1'],
      protocols: ['openai-audio-transcriptions'],
      ownerMerchantId: PLATFORM_MERCHANT_ID,
      sourceType: 'official_payg',
    });

    const wallet = env.repo.createMember({
      name: 'pure-plan-audio-wallet',
      totalCostLimitCny: 0,
      enforceTotalCostLimit: true,
    });
    const user = await env.identity.createUser({
      username: 'audio_plan_user',
      displayName: 'Audio Plan',
      passwordHash: 'h',
      role: 'user',
      walletMemberId: wallet.id,
    });
    const key = env.repo.createApiKey({
      name: 'audio-plan-key',
      ownerUserId: user.id,
      memberId: wallet.id,
    });

    const subRepo = getSubscriptionRepository(env.db);
    subRepo.upsertPlan({
      code: 'plan_audio_pro',
      name: 'Audio Pro Plan',
      priceMicroCny: 59_000_000,
      durationDays: 30,
      window5hMicroCny: 20_000_000,
      dailyLimitMicroCny: 50_000_000,
      monthlyLimitMicroCny: 200_000_000,
      maxConcurrency: 5,
      rpmLimit: 60,
      allowedModels: ['*'],
      enabled: true,
    });
    activateUserSubscriptionFromOrder(env.db, {
      userId: user.id,
      planCode: 'plan_audio_pro',
      sourceOrderId: 'ord_audio_plan_1',
    });

    const makeUploadForm = () => {
      const form = new FormData();
      form.append('model', 'whisper-1');
      form.append(
        'file',
        new Blob([Buffer.from('ID3-dummy-mp3-audio-bytes')], {
          type: 'audio/mpeg',
        }),
        'clip.mp3',
      );
      return form;
    };

    // Zero wallet + active monthly plan -> passes upload preflight & returns 200!
    const okRes = await env.app.request(
      'http://127.0.0.1/v1/audio/transcriptions',
      {
        method: 'POST',
        headers: { authorization: `Bearer ${key.plaintextKey}` },
        body: makeUploadForm(),
      },
    );
    expect(okRes.status).toBe(200);
    const okJson = (await okRes.json()) as { text: string };
    expect(okJson.text).toBe('hello monthly plan audio');

    // Arrears wallet (< 0) -> blocked at preflight (429), upstream NOT called again
    env.db.raw
      .prepare('UPDATE members SET earned_cny = -1.5 WHERE id = ?')
      .run(wallet.id);
    env.repo.invalidateCaches();
    const blockedRes = await env.app.request(
      'http://127.0.0.1/v1/audio/transcriptions',
      {
        method: 'POST',
        headers: { authorization: `Bearer ${key.plaintextKey}` },
        body: makeUploadForm(),
      },
    );
    expect([402, 429]).toContain(blockedRes.status);
    expect(asrSrv.requests.length).toBe(1);
  });

  it('P2-R4: enforces bound personal wallet hard limit when apiKey.memberId is null, and decrements api_keys.used_cost_cny on pure-plan complaint refund', async () => {
    const env = setupCloseoutEnv();

    // ① apiKey.memberId === null with ownerUserId bound to a zero-balance personal wallet -> MUST enforce hard limit (429)!
    const upstream = await startCaptureServer((_req, _raw, res) =>
      sendJsonOk(res, {
        id: 'chatcmpl_p2r4',
        object: 'chat.completion',
        created: Math.floor(Date.now() / 1000),
        model: 'gpt-4o',
        choices: [
          {
            index: 0,
            message: { role: 'assistant', content: 'ok' },
            finish_reason: 'stop',
          },
        ],
        usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 },
      }),
    );
    env.repo.createChannel({
      name: 'PlatGpt4o',
      providerPreset: 'custom',
      baseUrl: `${upstream.baseUrl}/v1`,
      apiKey: 'sk-gpt4o',
      upstreamModel: 'gpt-4o',
      modelPatterns: ['gpt-4o'],
      protocols: ['openai-chat'],
      ownerMerchantId: PLATFORM_MERCHANT_ID,
      sourceType: 'official_payg',
    });

    const boundWallet = env.repo.createMember({
      name: 'null-memberid-wallet',
      totalCostLimitCny: 0,
      enforceTotalCostLimit: true,
    });
    const owner = await env.identity.createUser({
      username: 'null_memberid_owner',
      displayName: 'Null MemberId Owner',
      passwordHash: 'h',
      role: 'user',
      walletMemberId: boundWallet.id,
    });
    // Explicitly create API key with memberId: null while ownerUserId has personal wallet
    const detachedKey = env.repo.createApiKey({
      name: 'detached-owner-key',
      ownerUserId: owner.id,
      memberId: null,
    });
    expect(detachedKey.record.memberId).toBeNull();

    const blockedByBoundWallet = await env.app.request(
      'http://127.0.0.1/v1/chat/completions',
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${detachedKey.plaintextKey}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          model: 'gpt-4o',
          messages: [{ role: 'user', content: 'hello' }],
        }),
      },
    );
    expect(blockedByBoundWallet.status).toBe(429);
    expect(upstream.requests.length).toBe(0);

    // ② Pure monthly-plan complaint refund decrements BOTH subscription bucket AND api_keys.used_cost_cny (clamped >= 0)
    const planWallet = env.repo.createMember({
      name: 'plan-complaint-wallet',
      totalCostLimitCny: 0,
      enforceTotalCostLimit: true,
    });
    const complainant = await env.identity.createUser({
      username: 'plan_complainant',
      displayName: 'Plan Complainant',
      passwordHash: 'h',
      role: 'user',
      walletMemberId: planWallet.id,
    });
    const planKey = env.repo.createApiKey({
      name: 'plan-complaint-key',
      ownerUserId: complainant.id,
      memberId: planWallet.id,
      totalCostLimitCny: 10,
      enforceTotalCostLimit: true,
    });

    const subRepo = getSubscriptionRepository(env.db);
    const sub = activateUserSubscriptionFromOrder(env.db, {
      userId: complainant.id,
      planCode: 'plan_coding_lite',
      sourceOrderId: 'ord_plan_complaint_1',
    }).subscription;

    const now = Date.now();
    const reqId = 'req_pure_plan_complaint_001';
    const chargeCny = 3.5;
    const chargeMicro = toMicroCnyInt(chargeCny);

    // Seed pure-plan request log, api_keys.used_cost_cny, bucket usage, and subscription_pool ledger
    env.repo.insertRequestLog({
      id: reqId,
      createdAt: now,
      apiKeyId: planKey.record.id,
      memberId: planWallet.id,
      channelId: 'ch_plat',
      channelName: 'PlatGpt4o',
      clientProtocol: 'openai-chat',
      upstreamProtocol: 'openai-chat',
      requestModel: 'gpt-4o',
      upstreamModel: 'gpt-4o',
      stream: false,
      statusCode: 200,
      outcome: 'success',
      attempts: 1,
      stickyHit: false,
      ttftMs: 50,
      durationMs: 120,
      inputTokens: 100,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 200,
      costCny: chargeCny,
      errorSummary: '',
      attemptTrace: [],
    });
    env.db.flushGroupCommit({ rethrow: true });
    env.db.raw
      .prepare('UPDATE api_keys SET used_cost_cny = ? WHERE id = ?')
      .run(chargeCny, planKey.record.id);

    const tracker = getSubscriptionBucketTracker(env.db);
    tracker.recordUsage({
      subscriptionId: sub.id,
      spentMicroCny: chargeMicro,
      requestCount: 1,
      tokens: 300,
      now,
    });

    env.ledger.insertEntries(
      [
        {
          createdAt: now,
          requestId: reqId,
          accountType: 'platform',
          accountId: SUBSCRIPTION_POOL_ACCOUNT_ID,
          kind: 'usage_charge',
          amountCny: -chargeCny,
          merchantId: null,
          hop: 0,
          note: `plan:plan_coding_lite:${sub.id}`,
        },
        {
          createdAt: now,
          requestId: reqId,
          accountType: 'platform',
          accountId: 'platform',
          kind: 'usage_charge',
          amountCny: chargeCny,
          merchantId: null,
          hop: 0,
          note: `plan:plan_coding_lite:${sub.id}`,
        },
      ],
      { now },
    );

    // User files complaint
    const { rawToken: userToken } = env.identity.createSession({
      userId: complainant.id,
      ttlMs: 3600_000,
      ip: '127.0.0.1',
      userAgent: 'vitest',
    });
    const fileRes = await env.app.request('http://127.0.0.1/api/complaints', {
      method: 'POST',
      headers: {
        cookie: `flash_studio_session=${userToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        requestId: reqId,
        reasonCode: 'billing_dispute',
        userEvidence: '模型输出异常，申请纯月卡退单测试',
      }),
    });
    expect(fileRes.status).toBe(201);
    const filed = (await fileRes.json()) as { complaint: { id: string } };

    // Operator upholds refund
    const adminUser = env.identity.getUserByUsername('admin')!;
    const { rawToken: adminToken } = env.identity.createSession({
      userId: adminUser.id,
      ttlMs: 3600_000,
      ip: '127.0.0.1',
      userAgent: 'vitest',
    });
    const resolveRes = await env.app.request(
      `http://127.0.0.1/api/complaints/${filed.complaint.id}/resolve`,
      {
        method: 'POST',
        headers: {
          cookie: `flash_studio_session=${adminToken}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          decision: 'upheld_refund_1x',
          resolutionNote: '核实退单',
        }),
      },
    );
    expect(resolveRes.status).toBe(200);

    // Verify BOTH subscription bucket AND api_keys.used_cost_cny were cleanly decremented to 0!
    const usageAfter = tracker.getWindowUsage(
      sub.id,
      sub.startedAt,
      now + 1000,
      30 * DAY_MS,
    );
    expect(usageAfter.monthlySpentMicroCny).toBe(0);
    const keyRowAfter = env.db.raw
      .prepare('SELECT used_cost_cny FROM api_keys WHERE id = ?')
      .get(planKey.record.id) as { used_cost_cny: number };
    expect(keyRowAfter.used_cost_cny).toBe(0);

    const recon = runLedgerReconciliationCheck({ db: env.db, trigger: 'manual' });
    expect(recon.run.ledgerZeroSumOk).toBe(true);
  });
});
