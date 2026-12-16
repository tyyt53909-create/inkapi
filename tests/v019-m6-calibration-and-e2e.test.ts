import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../server/app.js';
import { loadConfig } from '../server/config.js';
import { getRequestBillingSnapshot } from '../server/core/billing-v019/settlement-engine.js';
import {
  applyUpstreamBillResult,
  listChannelCostRecords,
  saveChannelCostConfig,
} from '../server/core/cost-billing/recorder.js';
import { runLedgerReconciliationCheck } from '../server/core/payments/reconciliation-sentinel.js';
import { PaymentService } from '../server/core/payments/service.js';
import { PaymentRepository } from '../server/db/payment-repo.js';
import {
  cancelCalibrationJob,
  getCalibrationJob,
  previewCalibrationPlan,
  reconcilePendingCalibrationJobs,
  resolveReconciledCalibrationJob,
  runControlledCalibration,
} from '../server/core/quota-estimator/calibration.js';
import {
  estimateChannelRemainingQuota,
  recordRawQuotaObservation,
  setChannelQuotaPoolBinding,
} from '../server/core/quota-estimator/estimator.js';
import { RuntimeState } from '../server/core/runtime-state.js';
import { registerTestLoopbackOrigin } from '../server/core/ssrf.js';
import { activateUserSubscriptionFromOrder } from '../server/core/subscriptions/dual-track-billing.js';
import { IdentityRepository } from '../server/db/identity-repo.js';
import { FlashRepository } from '../server/db/repositories.js';
import { ScopedPromoRepository } from '../server/db/scoped-promo-repo.js';
import { FlashDatabase, PLATFORM_MERCHANT_ID } from '../server/db/sqlite.js';

const cleanups: Array<() => void | Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

async function startMockServer(
  handler: (req: http.IncomingMessage, res: http.ServerResponse) => void,
): Promise<string> {
  const server = http.createServer((req, res) => {
    req.resume();
    handler(req, res);
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  cleanups.push(
    () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  );
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('No port');
  const url = `http://127.0.0.1:${addr.port}`;
  cleanups.push(registerTestLoopbackOrigin(url));
  return url;
}

function createEnv() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flash-v019-m6-'));
  cleanups.push(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const config = loadConfig({
    dataDir,
    secret: 'flash-v019-m6-calibration-e2e-test-secret',
    allowInProcessLoopback: true,
  });
  const db = new FlashDatabase(config.dbPath, { singleMerchant: true });
  cleanups.push(() => db.close());
  db.updateSystemSettings({
    modelPricing: [
      {
        pattern: '*',
        label: 'M6 E2E Rate',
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
  const repo = new FlashRepository(db, config.secret);
  const identity = new IdentityRepository(db);
  const runtime = new RuntimeState(db);
  cleanups.push(() => runtime.close());
  const app = createApp({ config, db, repo, identity, runtime, startedAt: Date.now() });
  return { dataDir, config, db, repo, identity, runtime, app };
}

describe('v0.19 M6: controlled manual calibration & full single-merchant E2E verification', () => {
  it('enforces hard budget cap (100 units, bound 30 -> strictly 3 requests, NEVER 4th), rejects percentage cap & unconfirmed start, handles cancel/duplicate/stale/restart/non-operator 403', async () => {
    const { db, repo, identity, app } = createEnv();
    const admin = identity.getUserByUsername('admin')!;
    await identity.setUserPassword(admin.id, 'AdminPass123!');
    const opSession = identity.createSession({ userId: admin.id });

    const userWallet = repo.createMember({ name: 'M6NormalWallet', totalCostLimitCny: 20 });
    const normalUser = await identity.createUser({
      username: 'm6_normal',
      password: 'UserPass123!',
      role: 'user',
      walletMemberId: userWallet.id,
    });
    const userSession = identity.createSession({ userId: normalUser.id });

    const ch = repo.createChannel({
      name: 'Cal-Pool-Ch',
      baseUrl: 'https://relay.example.com/v1',
      tier: 1,
      providerPreset: 'opencode-go',
      apiKey: 'sk-cal-1',
      protocols: ['openai-chat'],
      upstreamModel: 'claude-sonnet-4',
      modelPatterns: ['claude-sonnet-4'],
      ownerMerchantId: PLATFORM_MERCHANT_ID,
      sourceType: 'subscription_relay',
      enabled: true,
    });
    setChannelQuotaPoolBinding(db, {
      channelId: ch.id,
      sharedPoolId: 'cal_shared_pool_1',
      keySharingMode: 'shared_account',
    });

    // 1. Non-operator MUST be denied with 403
    const deniedPreview = await app.request(`/api/channels/${ch.id}/calibration/preview`, {
      method: 'POST',
      headers: {
        cookie: `flash_studio_session=${userSession.rawToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'claude-sonnet-4',
        budgetUnit: 'units',
        budgetLimit: 100,
        perRequestUpperBound: 30,
        maxRequests: 5,
        maxTokensPerRequest: 256,
      }),
    });
    expect(deniedPreview.status).toBe(403);

    // 2. Unenforceable percentage hard-cap MUST be refused (keeps natural sampling)
    const pctPreview = previewCalibrationPlan(db, {
      channelId: ch.id,
      model: 'claude-sonnet-4',
      budgetUnit: 'pct',
      budgetLimit: 5,
      maxRequests: 5,
      maxTokensPerRequest: 256,
    });
    expect(pctPreview.canRunHardCapped).toBe(false);
    expect(pctPreview.reason).toContain('百分比');

    // 3. Missing confirmation MUST be refused
    const unconfirmed = await runControlledCalibration({
      db,
      channel: ch,
      model: 'claude-sonnet-4',
      confirmed: false,
      budgetUnit: 'units',
      budgetLimit: 100,
      perRequestUpperBound: 30,
      maxRequests: 10,
      maxTokensPerRequest: 256,
    });
    expect(unconfirmed.ok).toBe(false);

    // 4. Core M6 budget acceptance: budget=100, upperBound=30, first 3 spend 30 each -> MUST NOT send 4th!
    let probeCount = 0;
    const budgetRun = await runControlledCalibration({
      db,
      channel: ch,
      model: 'claude-sonnet-4',
      actorUserId: admin.id,
      confirmed: true,
      idempotencyKey: 'cal-idem-100-30',
      budgetUnit: 'units',
      budgetLimit: 100,
      perRequestUpperBound: 30,
      maxRequests: 10,
      maxTokensPerRequest: 256,
      targetDeltaPct: 10,
      initialUsedPct: 10,
      executeProbe: async ({ attemptNo }) => {
        probeCount += 1;
        return {
          ok: true,
          actualUnits: 30,
          inputTokens: 1_000,
          outputTokens: 200,
          operatorCostMicroCny: 50_000,
          observedUsedPct: 10 + attemptNo * 0.5,
        };
      },
    });
    expect(budgetRun.ok).toBe(true);
    expect(probeCount).toBe(3); // 3 * 30 = 90 spent; remaining 10 < 30 -> 4th NEVER sent!
    expect(budgetRun.job!.status).toBe('stopped_budget');
    expect(budgetRun.job!.budgetSpent).toBe(90);
    expect(budgetRun.job!.remainingBudget).toBe(10);
    expect(budgetRun.job!.operatorCostMicroCny).toBe(150_000);
    expect(budgetRun.attempts).toHaveLength(3);
    // User wallet & request_logs completely untouched!
    expect(repo.getMemberById(userWallet.id)!.usedCostCny).toBe(0);
    expect(repo.queryRequestLogs({ limit: 10 }).total).toBe(0);

    // 5. Duplicate submission with same idempotencyKey MUST NOT re-run probes!
    const dupRun = await runControlledCalibration({
      db,
      channel: ch,
      model: 'claude-sonnet-4',
      confirmed: true,
      idempotencyKey: 'cal-idem-100-30',
      budgetUnit: 'units',
      budgetLimit: 100,
      perRequestUpperBound: 30,
      maxRequests: 10,
      maxTokensPerRequest: 256,
      executeProbe: async () => {
        probeCount += 1;
        return { ok: true, actualUnits: 30, inputTokens: 100, outputTokens: 100, operatorCostMicroCny: 0 };
      },
    });
    expect(dupRun.ok).toBe(true);
    expect(dupRun.duplicate).toBe(true);
    expect(probeCount).toBe(3);

    // 6. Stale / unupdating reading stops automatically after maxStaleReadings=2
    let staleProbes = 0;
    const staleRun = await runControlledCalibration({
      db,
      channel: ch,
      model: 'claude-sonnet-4',
      confirmed: true,
      budgetUnit: 'units',
      budgetLimit: 200,
      perRequestUpperBound: 30,
      maxRequests: 6,
      maxTokensPerRequest: 256,
      maxStaleReadings: 2,
      initialUsedPct: 20,
      executeProbe: async () => {
        staleProbes += 1;
        return {
          ok: true,
          actualUnits: 30,
          inputTokens: 500,
          outputTokens: 100,
          operatorCostMicroCny: 10_000,
          observedUsedPct: 20, // reading never updates!
        };
      },
    });
    expect(staleRun.ok).toBe(true);
    expect(staleProbes).toBe(2);
    expect(staleRun.job!.status).toBe('stopped_stale_reading');

    // 7. Cancel mid-run stops before sending next request
    let cancelProbes = 0;
    const cancelRun = await runControlledCalibration({
      db,
      channel: ch,
      model: 'claude-sonnet-4',
      confirmed: true,
      budgetUnit: 'units',
      budgetLimit: 200,
      perRequestUpperBound: 30,
      maxRequests: 6,
      maxTokensPerRequest: 256,
      executeProbe: async ({ jobId }) => {
        cancelProbes += 1;
        if (cancelProbes === 1) {
          cancelCalibrationJob(db, jobId, 'operator clicked cancel');
        }
        return { ok: true, actualUnits: 30, inputTokens: 500, outputTokens: 100, operatorCostMicroCny: 10_000 };
      },
    });
    expect(cancelRun.ok).toBe(true);
    expect(cancelProbes).toBe(1);
    expect(cancelRun.job!.status).toBe('cancelled');

    // 8. Restart recovery: simulated crashed `running` job with pending attempt MUST reconcile before allowing new run
    const now = Date.now();
    db.raw
      .prepare(
        `INSERT INTO channel_calibration_jobs (
          id, created_at, updated_at, channel_id, pool_key, model, confirmed,
          budget_unit, budget_limit, per_request_upper_bound, budget_spent, budget_reserved,
          max_requests, max_tokens_per_request, completed_requests, stale_reading_count,
          status, stop_reason, operator_cost_micro_cny, total_tokens, meta_json
        ) VALUES ('cal_crash_1', ?, ?, ?, 'pool:cal_shared_pool_1', 'claude-sonnet-4', 1,
          'units', 100, 30, 30, 30, 5, 256, 1, 0, 'running', '', 0, 0, '{}')`,
      )
      .run(now, now, ch.id);
    db.raw
      .prepare(
        `INSERT INTO channel_calibration_attempts (
          id, job_id, attempt_no, created_at, updated_at, reserved_units, actual_units,
          input_tokens, output_tokens, operator_cost_micro_cny, reading_delta_pct, status, error_summary
        ) VALUES ('cala_crash_2', 'cal_crash_1', 2, ?, ?, 30, NULL, 0, 0, 0, NULL, 'pending', '')`,
      )
      .run(now, now);

    const rec = reconcilePendingCalibrationJobs(db, now + 5_000);
    expect(rec.jobIds).toContain('cal_crash_1');
    expect(getCalibrationJob(db, 'cal_crash_1')!.status).toBe('pending_reconcile');

    // Attempting to start a new job on the same shared pool MUST be blocked until reconciled!
    const blockedByReconcile = previewCalibrationPlan(db, {
      channelId: ch.id,
      model: 'claude-sonnet-4',
      budgetUnit: 'units',
      budgetLimit: 100,
      perRequestUpperBound: 30,
      maxRequests: 3,
      maxTokensPerRequest: 256,
    });
    expect(blockedByReconcile.canRunHardCapped).toBe(false);
    expect(blockedByReconcile.activePoolJobId).toBe('cal_crash_1');

    // Reconcile pending attempt via operator API -> completes cleanly
    const recResp = await app.request(
      `/api/channels/${ch.id}/calibration/cal_crash_1/reconcile`,
      {
        method: 'POST',
        headers: {
          cookie: `flash_studio_session=${opSession.rawToken}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ attemptActualUnits: 25 }),
      },
    );
    expect(recResp.status).toBe(200);
    const afterRec = getCalibrationJob(db, 'cal_crash_1')!;
    expect(afterRec.status).toBe('completed');
    expect(afterRec.budgetSpent).toBe(55);
    expect(afterRec.budgetReserved).toBe(0);
  });

  it('runs complete single-merchant E2E lifecycle: topup -> plan -> scoped promo -> failover -> 4-tier settle -> M3 reconcile -> M5 quota estimate -> refund -> pause channel without losing new transactions', async () => {
    const { config, db, repo, identity, runtime, app } = createEnv();
    const now = Date.now();
    const paymentRepo = new PaymentRepository(db);
    const paymentSvc = new PaymentService({
      db,
      repo,
      paymentRepo,
      masterSecret: config.secret,
    });

    // 1. User + Wallet + Key
    const member = repo.createMember({ name: 'E2E-Buyer', totalCostLimitCny: 0 });
    const user = await identity.createUser({
      username: 'e2e_buyer',
      password: 'BuyerPass123!',
      role: 'user',
      walletMemberId: member.id,
    });
    const key = repo.createApiKey({ name: 'E2E-Key', memberId: member.id, ownerUserId: user.id });

    // 2. Topup ¥10 (1,000 credits) via PaymentRepository + PaymentService
    const order = paymentRepo.createOrder({
      userId: user.id,
      walletMemberId: member.id,
      provider: 'epay',
      channelMethod: 'alipay',
      orderKind: 'topup',
      planCode: '',
      currency: 'CNY',
      amountMicroCny: 10_000_000,
      bonusMicroCny: 0,
      originalAmountMinor: 1000,
      fxRateMicro: 1_000_000,
      now,
    });
    const settledOrder = paymentSvc.settleOrderPaid({
      orderId: order.id,
      provider: 'epay',
      externalTxnId: 'trade_e2e_1',
      paidAmountMicroCny: 10_000_000,
      now: now + 1_000,
    });
    expect(settledOrder.settled).toBe(true);

    // 3. Activate Lite plan + issue 50-credit (500,000 micro-CNY) scoped promo
    activateUserSubscriptionFromOrder(db, {
      userId: user.id,
      walletMemberId: member.id,
      planCode: 'plan_coding_lite',
      sourceOrderId: 'ord_e2e_lite',
      autoFallbackWallet: true,
      now: now + 2_000,
    });
    const promoRepo = new ScopedPromoRepository(db);
    const promo = promoRepo.createGrant({
      userId: user.id,
      walletMemberId: member.id,
      label: 'E2E 50c Promo',
      totalMicroCny: 500_000,
      allowedModels: ['e2e-model'],
      allowedChannelGroups: ['e2e_pool'],
      now: now + 2_000,
    });

    // 4. Primary 502 -> Backup 200 (with M3 async generation header)
    const primaryUrl = await startMockServer((_req, res) => {
      res.writeHead(502, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Primary down' } }));
    });
    const backupUrl = await startMockServer((_req, res) => {
      res.writeHead(200, {
        'Content-Type': 'application/json',
        'x-generation-id': 'gen_e2e_backup_1',
      });
      res.end(
        JSON.stringify({
          id: 'chatcmpl-e2e-1',
          object: 'chat.completion',
          model: 'e2e-model',
          choices: [{ index: 0, message: { role: 'assistant', content: 'e2e ok' }, finish_reason: 'stop' }],
          // 10k input (¥0.10 = 10c) + 7k output (¥0.70 = 70c) => 80c (50c scoped promo + 30c Lite plan)
          usage: {
            prompt_tokens: 10_000,
            prompt_tokens_details: { cached_tokens: 5_000 },
            completion_tokens: 7_000,
            total_tokens: 17_000,
          },
        }),
      );
    });

    const primaryCh = repo.createChannel({
      name: 'E2E-Primary',
      baseUrl: primaryUrl,
      tier: 1,
      providerPreset: 'vllm',
      apiKey: 'local',
      protocols: ['openai-chat'],
      upstreamModel: 'e2e-model',
      modelPatterns: ['e2e-model'],
      channelGroup: 'e2e_pool',
      ownerMerchantId: PLATFORM_MERCHANT_ID,
      sourceType: 'self_hosted',
      maxActiveUsers: 4,
      enabled: true,
      visibility: 'public',
      allowPrivateTarget: true,
    });
    const backupCh = repo.createChannel({
      name: 'E2E-Backup',
      baseUrl: backupUrl,
      tier: 2,
      providerPreset: 'vllm',
      apiKey: 'local',
      protocols: ['openai-chat'],
      upstreamModel: 'e2e-model',
      modelPatterns: ['e2e-model'],
      channelGroup: 'e2e_pool',
      ownerMerchantId: PLATFORM_MERCHANT_ID,
      sourceType: 'self_hosted',
      maxActiveUsers: 4,
      enabled: true,
      visibility: 'public',
      allowPrivateTarget: true,
    });
    saveChannelCostConfig(db, backupCh.id, {
      preferredSource: 'async_generation_lookup',
      purchaseUnitName: 'USD',
      purchaseFxCnyPerUnit: 7.2,
      saleMultiplier: 1.5,
    });

    // Anchor M5 observation before call
    recordRawQuotaObservation(db, {
      observedAt: now - 5_000,
      channelId: backupCh.id,
      source: 'opencode-go',
      windowType: 'weekly',
      rawUsedPct: 10.0,
      precisionDecimals: 1,
    });

    const infResp = await app.request('/v1/chat/completions', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${key.plaintextKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'e2e-model',
        messages: [{ role: 'user', content: 'full e2e' }],
        max_tokens: 7_000,
      }),
    });
    expect(infResp.status).toBe(200);
    const reqId = infResp.headers.get('x-flash-studio-request-id')!;
    db.flushGroupCommit({ rethrow: true });

    // Verify GPU slots [0, 1] and 4-tier settlement (50c promo + remainder on Lite plan, 0 wallet paid)
    expect(runtime.activeUserSlots.getSnapshot(primaryCh.id, 4).activeUsers).toBe(0);
    expect(runtime.activeUserSlots.getSnapshot(backupCh.id, 4).activeUsers).toBe(1);
    const snap = getRequestBillingSnapshot(db, reqId)!;
    expect(snap.servedChannelId).toBe(backupCh.id);
    expect(snap.scopedPromoDeductedMicroCny).toBe(500_000);
    expect(snap.planDeductedMicroCny).toBeGreaterThan(0);
    expect(snap.paidDeductedMicroCny).toBe(0);
    expect(promoRepo.getById(promo.id)!.status).toBe('exhausted');

    // 5. M3 late-bill reconciliation on backupCh
    const costRecords = listChannelCostRecords(db, { channelId: backupCh.id });
    expect(costRecords.length).toBeGreaterThanOrEqual(1);
    const lateRec = applyUpstreamBillResult(db, {
      requestId: reqId,
      attemptNo: costRecords[0]!.attemptNo,
      upstreamRawCost: 0.05, // $0.05
      upstreamUnit: 'USD',
    });
    expect(lateRec.applied).toBe(true);

    // 6. M5 quota observation after call -> refresh estimate without any extra inference
    recordRawQuotaObservation(db, {
      observedAt: Date.now() + 1_000,
      channelId: backupCh.id,
      source: 'opencode-go',
      windowType: 'weekly',
      rawUsedPct: 12.0,
      precisionDecimals: 1,
    });
    const est = estimateChannelRemainingQuota(db, backupCh.id, {
      now: Date.now() + 2_000,
    });
    expect(est.state).toBe('estimated');
    expect(est.combined.estimatedRemainingTokens).toBeGreaterThan(0);

    // 7. Partial refund ¥2 on the topup order
    const refund = paymentSvc.reverseOrderRefundOrDispute({
      orderId: order.id,
      provider: 'epay',
      externalRefundId: 'refund_e2e_1',
      kind: 'refund',
      refundMicroCny: 2_000_000,
      reason: 'E2E partial refund',
      now: Date.now() + 3_000,
    });
    expect(refund.reversed).toBe(true);

    // 8. Pause backup channel (rollback/circuit-break) -> preserves existing cost records & snapshots without overwriting transactions
    repo.updateChannel(backupCh.id, { enabled: false });
    expect(getRequestBillingSnapshot(db, reqId)!.status).toBe('reconciled');
    expect(listChannelCostRecords(db, { channelId: backupCh.id }).length).toBeGreaterThanOrEqual(1);

    // 9. Double-entry ledger reconciliation sentinel strictly 0 diff across entire E2E lifecycle!
    const recon = runLedgerReconciliationCheck({ db });
    expect(recon.allOk).toBe(true);
    expect(recon.ledgerSumMicro).toBe(0);
    expect(recon.walletMismatches).toEqual([]);
    expect(recon.paymentLedgerDiffMicro).toBe(0);
  });
});
