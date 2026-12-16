import type { DatabaseSync } from 'node:sqlite';
import {
  DEFAULT_RECHARGE_CREDITS_PER_CNY,
  DEFAULT_SALE_CREDITS_PER_CNY,
  DEFAULT_UPSTREAM_USD_TO_CNY_RATE,
  creditsPerCnyToMicro,
} from '../../core/credits/units.js';

export const V019_M2_MIGRATION_ID =
  '0022_v019_m2_unified_credits_plans_permissions';
export const V019_M2_LEGACY_VERSION = 16;
export const V019_M2_MIGRATION_DESCRIPTION =
  'v0.19-m2-unified-credits-plan-snapshots-and-rate-versions';

function getCols(raw: DatabaseSync, table: string): Set<string> {
  const rows = raw
    .prepare(`PRAGMA table_info(${table})`)
    .all() as Array<{ name?: string }>;
  return new Set(rows.map((r) => String(r.name ?? '')));
}

function hasTable(raw: DatabaseSync, table: string): boolean {
  const row = raw
    .prepare(
      "SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1",
    )
    .get(table) as { ok?: number } | undefined;
  return Boolean(row?.ok);
}

function inferResourceTier(planCode: string): string {
  const lower = planCode.trim().toLowerCase();
  if (lower.includes('max')) return 'max';
  if (lower.includes('pro')) return 'pro';
  return 'standard';
}

export function probeV019M2MigrationApplied(raw: DatabaseSync): boolean {
  if (
    !hasTable(raw, 'credit_rate_versions') ||
    !hasTable(raw, 'wallet_credit_accounts') ||
    !hasTable(raw, 'credit_ledger_entries')
  ) {
    return false;
  }
  const orderCols = getCols(raw, 'payment_orders');
  const refundCols = getCols(raw, 'payment_refunds');
  const redeemCols = getCols(raw, 'redeem_codes');
  const rewardCols = getCols(raw, 'referral_rewards');
  const planCols = getCols(raw, 'subscription_plans');
  const subCols = getCols(raw, 'user_subscriptions');

  return (
    orderCols.has('rate_version') &&
    orderCols.has('base_credits_micro') &&
    refundCols.has('refund_credits_micro') &&
    redeemCols.has('credits_micro') &&
    rewardCols.has('reward_credits_micro') &&
    planCols.has('version') &&
    planCols.has('monthly_limit_credits_micro') &&
    subCols.has('plan_version') &&
    subCols.has('plan_snapshot_json')
  );
}

export function runV019M2Migration(raw: DatabaseSync): void {
  const now = Date.now();

  // 1. Versioned rate history & fixed-precision integer credit accounts/ledger
  raw.exec(`
    CREATE TABLE IF NOT EXISTS credit_rate_versions (
      version INTEGER PRIMARY KEY AUTOINCREMENT,
      recharge_credits_per_cny_micro INTEGER NOT NULL,
      sale_credits_per_cny_micro INTEGER NOT NULL,
      upstream_usd_to_cny_micro INTEGER NOT NULL,
      rounding_mode TEXT NOT NULL DEFAULT 'half_up',
      effective_at INTEGER NOT NULL,
      actor_user_id TEXT,
      note TEXT NOT NULL DEFAULT ''
    );

    CREATE TABLE IF NOT EXISTS wallet_credit_accounts (
      member_id TEXT PRIMARY KEY,
      paid_credits_micro INTEGER NOT NULL DEFAULT 0,
      promo_credits_micro INTEGER NOT NULL DEFAULT 0,
      locked_credits_micro INTEGER NOT NULL DEFAULT 0,
      debt_credits_micro INTEGER NOT NULL DEFAULT 0,
      migration_status TEXT NOT NULL DEFAULT 'migrated',
      migration_baseline_credits_micro INTEGER,
      migration_diff_credits_micro INTEGER NOT NULL DEFAULT 0,
      migration_note TEXT NOT NULL DEFAULT '',
      migrated_at INTEGER,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_wallet_credit_accounts_status
      ON wallet_credit_accounts(migration_status);

    CREATE TABLE IF NOT EXISTS credit_ledger_entries (
      id TEXT PRIMARY KEY,
      created_at INTEGER NOT NULL,
      idempotency_key TEXT UNIQUE,
      ref_type TEXT NOT NULL,
      ref_id TEXT NOT NULL,
      account_type TEXT NOT NULL,
      account_id TEXT NOT NULL,
      amount_credits_micro INTEGER NOT NULL,
      cash_currency TEXT,
      cash_amount_minor INTEGER,
      cash_amount_micro_cny INTEGER,
      rate_version INTEGER,
      credits_per_cny_micro INTEGER,
      note TEXT NOT NULL DEFAULT ''
    );
    CREATE INDEX IF NOT EXISTS idx_credit_ledger_account
      ON credit_ledger_entries(account_type, account_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_credit_ledger_ref
      ON credit_ledger_entries(ref_type, ref_id);
  `);

  // Seed initial credit_rate_versions row from existing settings if empty
  const existingRateCount = (
    raw
      .prepare('SELECT COUNT(*) AS cnt FROM credit_rate_versions')
      .get() as { cnt?: number } | undefined
  )?.cnt ?? 0;

  let baselinePerCny = DEFAULT_RECHARGE_CREDITS_PER_CNY;
  let baselineSalePerCny = DEFAULT_SALE_CREDITS_PER_CNY;
  let baselineUsdRate = DEFAULT_UPSTREAM_USD_TO_CNY_RATE;
  try {
    const creditsSettingRow = raw
      .prepare("SELECT value_json FROM settings WHERE key = 'credits' LIMIT 1")
      .get() as { value_json?: string } | undefined;
    if (creditsSettingRow?.value_json) {
      const parsed = JSON.parse(creditsSettingRow.value_json) as Record<string, unknown>;
      if (
        typeof parsed.rechargeCreditsPerCny === 'number' &&
        Number.isFinite(parsed.rechargeCreditsPerCny) &&
        parsed.rechargeCreditsPerCny > 0
      ) {
        baselinePerCny = parsed.rechargeCreditsPerCny;
      } else if (
        typeof parsed.perCny === 'number' &&
        Number.isFinite(parsed.perCny) &&
        parsed.perCny > 0
      ) {
        baselinePerCny = parsed.perCny;
      }
      if (
        typeof parsed.saleCreditsPerCny === 'number' &&
        Number.isFinite(parsed.saleCreditsPerCny) &&
        parsed.saleCreditsPerCny > 0
      ) {
        baselineSalePerCny = parsed.saleCreditsPerCny;
      }
    }
    const relayRow = raw
      .prepare("SELECT value_json FROM settings WHERE key = 'relayQuota' LIMIT 1")
      .get() as { value_json?: string } | undefined;
    if (relayRow?.value_json) {
      const parsed = JSON.parse(relayRow.value_json) as Record<string, unknown>;
      if (
        typeof parsed.usdToCnyRate === 'number' &&
        Number.isFinite(parsed.usdToCnyRate) &&
        parsed.usdToCnyRate > 0
      ) {
        baselineUsdRate = parsed.usdToCnyRate;
      }
    }
  } catch {
    // Use defaults if settings table cannot be read
  }

  const baselinePerCnyMicro = creditsPerCnyToMicro(baselinePerCny);
  const baselineSalePerCnyMicro = creditsPerCnyToMicro(baselineSalePerCny);
  const baselineUsdMicro = Math.max(1, Math.round(baselineUsdRate * 1_000_000));

  if (existingRateCount === 0) {
    raw
      .prepare(
        `INSERT INTO credit_rate_versions (
          recharge_credits_per_cny_micro, sale_credits_per_cny_micro,
          upstream_usd_to_cny_micro, rounding_mode, effective_at, actor_user_id, note
        ) VALUES (?, ?, ?, 'half_up', ?, NULL, 'v0.19 M2 初始兑换比例基线')`,
      )
      .run(baselinePerCnyMicro, baselineSalePerCnyMicro, baselineUsdMicro, now);
  }

  // 2. payment_orders: lock conversion rate version & credit amounts at order creation
  if (hasTable(raw, 'payment_orders')) {
    const cols = getCols(raw, 'payment_orders');
    if (!cols.has('rate_version')) {
      raw.exec(
        'ALTER TABLE payment_orders ADD COLUMN rate_version INTEGER NOT NULL DEFAULT 1;',
      );
    }
    if (!cols.has('credits_per_cny_micro')) {
      raw.exec(
        `ALTER TABLE payment_orders ADD COLUMN credits_per_cny_micro INTEGER NOT NULL DEFAULT ${baselinePerCnyMicro};`,
      );
    }
    if (!cols.has('base_credits_micro')) {
      raw.exec(
        'ALTER TABLE payment_orders ADD COLUMN base_credits_micro INTEGER NOT NULL DEFAULT 0;',
      );
    }
    if (!cols.has('bonus_credits_micro')) {
      raw.exec(
        'ALTER TABLE payment_orders ADD COLUMN bonus_credits_micro INTEGER NOT NULL DEFAULT 0;',
      );
    }
    if (!cols.has('rounding_tail_credits_micro')) {
      raw.exec(
        'ALTER TABLE payment_orders ADD COLUMN rounding_tail_credits_micro INTEGER NOT NULL DEFAULT 0;',
      );
    }
    // Backfill historical orders using baseline rate
    raw
      .prepare(
        `UPDATE payment_orders
         SET credits_per_cny_micro = CASE WHEN credits_per_cny_micro <= 0 THEN ? ELSE credits_per_cny_micro END,
             base_credits_micro = CASE WHEN base_credits_micro = 0 AND amount_micro_cny > 0
               THEN CAST(ROUND(amount_micro_cny * (CASE WHEN credits_per_cny_micro <= 0 THEN ? ELSE credits_per_cny_micro END) / 1000000.0) AS INTEGER)
               ELSE base_credits_micro END,
             bonus_credits_micro = CASE WHEN bonus_credits_micro = 0 AND bonus_micro_cny > 0
               THEN CAST(ROUND(bonus_micro_cny * (CASE WHEN credits_per_cny_micro <= 0 THEN ? ELSE credits_per_cny_micro END) / 1000000.0) AS INTEGER)
               ELSE bonus_credits_micro END`,
      )
      .run(baselinePerCnyMicro, baselinePerCnyMicro, baselinePerCnyMicro);
  }

  // 3. payment_refunds: lock credit clawbacks
  if (hasTable(raw, 'payment_refunds')) {
    const cols = getCols(raw, 'payment_refunds');
    if (!cols.has('refund_credits_micro')) {
      raw.exec(
        'ALTER TABLE payment_refunds ADD COLUMN refund_credits_micro INTEGER NOT NULL DEFAULT 0;',
      );
    }
    if (!cols.has('bonus_clawback_credits_micro')) {
      raw.exec(
        'ALTER TABLE payment_refunds ADD COLUMN bonus_clawback_credits_micro INTEGER NOT NULL DEFAULT 0;',
      );
    }
  }

  // 4. redeem_codes: lock issued credit amount & rate version
  if (hasTable(raw, 'redeem_codes')) {
    const cols = getCols(raw, 'redeem_codes');
    if (!cols.has('credits_micro')) {
      raw.exec(
        'ALTER TABLE redeem_codes ADD COLUMN credits_micro INTEGER NOT NULL DEFAULT 0;',
      );
    }
    if (!cols.has('rate_version')) {
      raw.exec(
        'ALTER TABLE redeem_codes ADD COLUMN rate_version INTEGER NOT NULL DEFAULT 1;',
      );
    }
    if (!cols.has('credits_per_cny_micro')) {
      raw.exec(
        `ALTER TABLE redeem_codes ADD COLUMN credits_per_cny_micro INTEGER NOT NULL DEFAULT ${baselinePerCnyMicro};`,
      );
    }
    raw
      .prepare(
        `UPDATE redeem_codes
         SET credits_micro = CAST(ROUND(credit_cny * ?) AS INTEGER)
         WHERE credits_micro = 0 AND credit_cny > 0`,
      )
      .run(baselinePerCnyMicro);
  }

  // 5. referral_rewards: lock credit reward amount & rate version
  if (hasTable(raw, 'referral_rewards')) {
    const cols = getCols(raw, 'referral_rewards');
    if (!cols.has('reward_credits_micro')) {
      raw.exec(
        'ALTER TABLE referral_rewards ADD COLUMN reward_credits_micro INTEGER NOT NULL DEFAULT 0;',
      );
    }
    if (!cols.has('rate_version')) {
      raw.exec(
        'ALTER TABLE referral_rewards ADD COLUMN rate_version INTEGER NOT NULL DEFAULT 1;',
      );
    }
    if (!cols.has('credits_per_cny_micro')) {
      raw.exec(
        `ALTER TABLE referral_rewards ADD COLUMN credits_per_cny_micro INTEGER NOT NULL DEFAULT ${baselinePerCnyMicro};`,
      );
    }
    raw
      .prepare(
        `UPDATE referral_rewards
         SET reward_credits_micro = CAST(ROUND(reward_micro_cny * ? / 1000000.0) AS INTEGER)
         WHERE reward_credits_micro = 0 AND reward_micro_cny > 0`,
      )
      .run(baselinePerCnyMicro);
  }

  // 6. subscription_plans: versioning, resource tier, direct credit limits, fallback policy
  if (hasTable(raw, 'subscription_plans')) {
    const cols = getCols(raw, 'subscription_plans');
    if (!cols.has('version')) {
      raw.exec(
        'ALTER TABLE subscription_plans ADD COLUMN version INTEGER NOT NULL DEFAULT 1;',
      );
    }
    if (!cols.has('resource_tier')) {
      raw.exec(
        "ALTER TABLE subscription_plans ADD COLUMN resource_tier TEXT NOT NULL DEFAULT 'standard';",
      );
    }
    if (!cols.has('window_5h_credits_micro')) {
      raw.exec(
        'ALTER TABLE subscription_plans ADD COLUMN window_5h_credits_micro INTEGER NOT NULL DEFAULT 0;',
      );
    }
    if (!cols.has('daily_limit_credits_micro')) {
      raw.exec(
        'ALTER TABLE subscription_plans ADD COLUMN daily_limit_credits_micro INTEGER NOT NULL DEFAULT 0;',
      );
    }
    if (!cols.has('monthly_limit_credits_micro')) {
      raw.exec(
        'ALTER TABLE subscription_plans ADD COLUMN monthly_limit_credits_micro INTEGER NOT NULL DEFAULT 0;',
      );
    }
    if (!cols.has('default_fallback_policy')) {
      raw.exec(
        "ALTER TABLE subscription_plans ADD COLUMN default_fallback_policy TEXT NOT NULL DEFAULT 'fallback_to_wallet';",
      );
    }

    const planRows = raw
      .prepare(
        `SELECT code, window_5h_micro_cny, daily_limit_micro_cny, monthly_limit_micro_cny,
                window_5h_credits_micro, daily_limit_credits_micro, monthly_limit_credits_micro,
                resource_tier
         FROM subscription_plans`,
      )
      .all() as Array<{
      code: string;
      window_5h_micro_cny: number;
      daily_limit_micro_cny: number;
      monthly_limit_micro_cny: number;
      window_5h_credits_micro: number;
      daily_limit_credits_micro: number;
      monthly_limit_credits_micro: number;
      resource_tier: string;
    }>;
    const updPlan = raw.prepare(
      `UPDATE subscription_plans
       SET resource_tier = ?,
           window_5h_credits_micro = ?,
           daily_limit_credits_micro = ?,
           monthly_limit_credits_micro = ?
       WHERE code = ?`,
    );
    for (const p of planRows) {
      const tier =
        p.resource_tier && p.resource_tier !== 'standard'
          ? p.resource_tier
          : inferResourceTier(String(p.code));
      const w5h =
        Number(p.window_5h_credits_micro) > 0
          ? Number(p.window_5h_credits_micro)
          : Math.max(0, Math.round(Number(p.window_5h_micro_cny ?? 0)));
      const daily =
        Number(p.daily_limit_credits_micro) > 0
          ? Number(p.daily_limit_credits_micro)
          : Math.max(0, Math.round(Number(p.daily_limit_micro_cny ?? 0)));
      const monthly =
        Number(p.monthly_limit_credits_micro) > 0
          ? Number(p.monthly_limit_credits_micro)
          : Math.max(0, Math.round(Number(p.monthly_limit_micro_cny ?? 0)));
      updPlan.run(tier, w5h, daily, monthly, String(p.code));
    }
  }

  // 7. user_subscriptions: snapshot purchased plan version & entitlements
  if (hasTable(raw, 'user_subscriptions')) {
    const cols = getCols(raw, 'user_subscriptions');
    if (!cols.has('plan_version')) {
      raw.exec(
        'ALTER TABLE user_subscriptions ADD COLUMN plan_version INTEGER NOT NULL DEFAULT 1;',
      );
    }
    if (!cols.has('plan_snapshot_json')) {
      raw.exec(
        "ALTER TABLE user_subscriptions ADD COLUMN plan_snapshot_json TEXT NOT NULL DEFAULT '{}';",
      );
    }

    // Backfill existing user subscriptions without a snapshot from their current plan row
    if (hasTable(raw, 'subscription_plans')) {
      const subs = raw
        .prepare(
          `SELECT s.id, s.plan_code, s.auto_fallback_wallet, s.plan_snapshot_json,
                  p.name, p.version, p.price_micro_cny, p.duration_days,
                  p.window_5h_micro_cny, p.daily_limit_micro_cny, p.monthly_limit_micro_cny,
                  p.window_5h_credits_micro, p.daily_limit_credits_micro, p.monthly_limit_credits_micro,
                  p.resource_tier, p.prefer_channel_group, p.fallback_channel_group,
                  p.allowed_models_json, p.default_fallback_policy
           FROM user_subscriptions s
           INNER JOIN subscription_plans p ON p.code = s.plan_code
           WHERE s.plan_snapshot_json IS NULL OR TRIM(s.plan_snapshot_json) IN ('', '{}')`,
        )
        .all() as Array<Record<string, unknown>>;

      const updSub = raw.prepare(
        `UPDATE user_subscriptions
         SET plan_version = ?, plan_snapshot_json = ?
         WHERE id = ?`,
      );
      for (const s of subs) {
        let allowedModels: string[] = [];
        try {
          const parsed = JSON.parse(String(s.allowed_models_json ?? '[]'));
          if (Array.isArray(parsed)) {
            allowedModels = parsed.filter((x): x is string => typeof x === 'string');
          }
        } catch {
          allowedModels = [];
        }
        const version = Math.max(1, Math.round(Number(s.version ?? 1)));
        const snapshot = {
          code: String(s.plan_code),
          version,
          name: String(s.name ?? s.plan_code),
          priceMicroCny: Math.max(0, Math.round(Number(s.price_micro_cny ?? 0))),
          durationDays: Math.max(1, Math.round(Number(s.duration_days ?? 30))),
          window5hMicroCny: Math.max(0, Math.round(Number(s.window_5h_micro_cny ?? 0))),
          dailyLimitMicroCny: Math.max(0, Math.round(Number(s.daily_limit_micro_cny ?? 0))),
          monthlyLimitMicroCny: Math.max(0, Math.round(Number(s.monthly_limit_micro_cny ?? 0))),
          window5hCreditsMicro: Math.max(0, Math.round(Number(s.window_5h_credits_micro ?? s.window_5h_micro_cny ?? 0))),
          dailyLimitCreditsMicro: Math.max(0, Math.round(Number(s.daily_limit_credits_micro ?? s.daily_limit_micro_cny ?? 0))),
          monthlyLimitCreditsMicro: Math.max(0, Math.round(Number(s.monthly_limit_credits_micro ?? s.monthly_limit_micro_cny ?? 0))),
          resourceTier: String(s.resource_tier || inferResourceTier(String(s.plan_code))),
          preferChannelGroup: String(s.prefer_channel_group || 'economy_pool'),
          fallbackChannelGroup: String(s.fallback_channel_group || 'official_pool'),
          allowedModels,
          fallbackPolicy:
            Number(s.auto_fallback_wallet ?? 1) === 0
              ? 'hard_stop'
              : String(s.default_fallback_policy || 'fallback_to_wallet'),
        };
        updSub.run(version, JSON.stringify(snapshot), String(s.id));
      }
    }
  }
}

export function createV019M2MigrationStep(raw: DatabaseSync) {
  return {
    id: V019_M2_MIGRATION_ID,
    legacyVersion: V019_M2_LEGACY_VERSION,
    description: V019_M2_MIGRATION_DESCRIPTION,
    probeApplied: probeV019M2MigrationApplied,
    run: () => runV019M2Migration(raw),
  };
}
