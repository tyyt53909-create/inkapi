import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../server/config.js';
import {
  activateUserSubscriptionFromOrder,
  SUBSCRIPTION_POOL_ACCOUNT_ID,
} from '../server/core/subscriptions/dual-track-billing.js';
import { getBeijingDayStartMs } from '../server/core/time.js';
import { IdentityRepository } from '../server/db/identity-repo.js';
import { FlashRepository } from '../server/db/repositories.js';
import { FlashDatabase } from '../server/db/sqlite.js';
import { getSubscriptionRepository } from '../server/db/subscription-repo.js';

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) {
    cleanups.pop()!();
  }
});

function createEnv() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flash-breakdown-'));
  cleanups.push(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const config = loadConfig({
    dataDir,
    secret: 'flash-breakdown-test-secret-key-0123456789',
  });
  const db = new FlashDatabase(config.dbPath);
  cleanups.push(() => db.close());
  const repo = new FlashRepository(db, config.secretKey);
  const identity = new IdentityRepository(db);
  return { db, repo, identity };
}

describe('User consumption breakdown (plan vs PAYG vs coupon)', () => {
  it('separates today and total spend across plan, payg (paid + promo), and coupon snapshots plus legacy ledger fallback without double-counting', async () => {
    const { db, repo, identity } = createEnv();

    const member = repo.createMember({
      name: 'alice-wallet',
      totalCostLimitCny: 100,
    });
    const user = await identity.createUser({
      username: 'alice',
      password: 'Password123!',
      role: 'user',
      walletMemberId: member.id,
    });

    const now = Date.now();
    const dayStart = getBeijingDayStartMs(now);
    const todayTs = dayStart + 60_000;
    const yesterdayTs = dayStart - 3_600_000;

    // Seed an active subscription so legacy subscription ledger notes can resolve to this user
    const subRepo = getSubscriptionRepository(db);
    const plan = subRepo.listPlans()[0]!;
    const sub = activateUserSubscriptionFromOrder(db, {
      userId: user.id,
      walletMemberId: member.id,
      planCode: plan.code,
      sourceOrderId: 'ord_test_1',
      now: yesterdayTs,
    });

    const insertSnap = db.raw.prepare(
      `INSERT INTO request_billing_snapshots (
        request_id, created_at, updated_at, user_id, wallet_member_id, api_key_id,
        request_model, routable_model, billing_source, price_version, sale_credits_per_cny,
        scoped_promo_deducted_micro_cny, plan_deducted_micro_cny,
        general_promo_deducted_micro_cny, paid_deducted_micro_cny,
        total_settled_micro_cny, total_settled_credits_micro, subscription_id, status
      ) VALUES (?, ?, ?, ?, ?, NULL, 'gpt-5', 'gpt-5', 'model_pricing', 1, 100, ?, ?, ?, ?, ?, ?, ?, 'settled')`,
    );

    // 1) Yesterday settled snapshot: ¥2.00 plan + ¥0.50 paid
    insertSnap.run(
      'req_yday_snap',
      yesterdayTs,
      yesterdayTs,
      user.id,
      member.id,
      0,
      2_000_000,
      0,
      500_000,
      2_500_000,
      2_500_000,
      sub.subscription.id,
    );

    // 2) Today settled snapshot: ¥0.10 coupon + ¥0.80 plan + ¥0.20 general promo + ¥0.30 paid
    insertSnap.run(
      'req_today_snap',
      todayTs,
      todayTs,
      user.id,
      member.id,
      100_000,
      800_000,
      200_000,
      300_000,
      1_400_000,
      1_400_000,
      sub.subscription.id,
    );

    // Matching ledger entry for req_today_snap (MUST NOT be double-counted!)
    db.raw
      .prepare(
        `INSERT INTO ledger_entries (id, created_at, request_id, account_type, account_id, kind, amount_cny, merchant_id, hop, note)
         VALUES ('led_dup_wallet', ?, 'req_today_snap', 'wallet', ?, 'usage_charge', -0.5, NULL, 0, '')`,
      )
      .run(todayTs, member.id);

    // 3) Legacy un-snapshotted wallet + plan ledger entries from yesterday
    db.raw
      .prepare(
        `INSERT INTO ledger_entries (id, created_at, request_id, account_type, account_id, kind, amount_cny, merchant_id, hop, note)
         VALUES
           ('led_legacy_wallet', ?, 'req_legacy_1', 'wallet', ?, 'usage_charge', -1.25, NULL, 0, ''),
           ('led_legacy_plan', ?, 'req_legacy_2', 'platform', ?, 'usage_charge', -3.0, NULL, 0, ?)`,
      )
      .run(
        yesterdayTs,
        member.id,
        yesterdayTs,
        SUBSCRIPTION_POOL_ACCOUNT_ID,
        `plan:${plan.code}:${sub.subscription.id}`,
      );

    const summary = repo.getUserUsageSummary(user.id, now, member.id);
    expect(summary.breakdown).toBeDefined();
    const b = summary.breakdown!;

    // Today: coupon 0.10, plan 0.80, payg 0.50 (paid 0.30 + promo 0.20), total 1.40
    expect(b.today.couponCostCny).toBeCloseTo(0.1, 6);
    expect(b.today.planCostCny).toBeCloseTo(0.8, 6);
    expect(b.today.paidCostCny).toBeCloseTo(0.3, 6);
    expect(b.today.generalPromoCostCny).toBeCloseTo(0.2, 6);
    expect(b.today.paygCostCny).toBeCloseTo(0.5, 6);
    expect(b.today.totalCostCny).toBeCloseTo(1.4, 6);

    // Total:
    //   coupon = 0.10
    //   plan   = 2.00 + 0.80 + 3.00 (legacy) = 5.80
    //   paid   = 0.50 + 0.30 + 1.25 (legacy) = 2.05
    //   promo  = 0.20
    //   payg   = 2.25
    //   total  = 8.15
    expect(b.total.couponCostCny).toBeCloseTo(0.1, 6);
    expect(b.total.planCostCny).toBeCloseTo(5.8, 6);
    expect(b.total.paidCostCny).toBeCloseTo(2.05, 6);
    expect(b.total.generalPromoCostCny).toBeCloseTo(0.2, 6);
    expect(b.total.paygCostCny).toBeCloseTo(2.25, 6);
    expect(b.total.totalCostCny).toBeCloseTo(8.15, 6);
  });

  it('retains reconciled snapshots across all buckets without falling back to double-counted legacy ledger rows', async () => {
    const { db, repo, identity } = createEnv();

    const member = repo.createMember({
      name: 'bob-wallet',
      totalCostLimitCny: 50,
    });
    const user = await identity.createUser({
      username: 'bob',
      password: 'Password123!',
      role: 'user',
      walletMemberId: member.id,
    });

    const now = Date.now();
    const todayTs = getBeijingDayStartMs(now) + 120_000;

    db.raw
      .prepare(
        `INSERT INTO request_billing_snapshots (
          request_id, created_at, updated_at, user_id, wallet_member_id, api_key_id,
          request_model, routable_model, billing_source, price_version, sale_credits_per_cny,
          scoped_promo_deducted_micro_cny, plan_deducted_micro_cny,
          general_promo_deducted_micro_cny, paid_deducted_micro_cny,
          total_settled_micro_cny, total_settled_credits_micro, subscription_id, status
        ) VALUES ('req_reconciled_1', ?, ?, ?, ?, NULL, 'gpt-5', 'gpt-5', 'model_pricing', 1, 100, 250000, 500000, 150000, 100000, 1000000, 1000000, NULL, 'reconciled')`,
      )
      .run(todayTs, todayTs, user.id, member.id);

    // Matching wallet ledger row for the reconciled request MUST NOT double-count
    db.raw
      .prepare(
        `INSERT INTO ledger_entries (id, created_at, request_id, account_type, account_id, kind, amount_cny, merchant_id, hop, note)
         VALUES ('led_reconciled_dup', ?, 'req_reconciled_1', 'wallet', ?, 'usage_charge', -0.25, NULL, 0, '')`,
      )
      .run(todayTs, member.id);

    const summary = repo.getUserUsageSummary(user.id, now, member.id);
    const b = summary.breakdown!;
    expect(b.today.couponCostCny).toBeCloseTo(0.25, 6);
    expect(b.today.planCostCny).toBeCloseTo(0.5, 6);
    expect(b.today.generalPromoCostCny).toBeCloseTo(0.15, 6);
    expect(b.today.paidCostCny).toBeCloseTo(0.1, 6);
    expect(b.today.paygCostCny).toBeCloseTo(0.25, 6);
    expect(b.today.totalCostCny).toBeCloseTo(1.0, 6);
    expect(b.total.totalCostCny).toBeCloseTo(1.0, 6);
  });
});
