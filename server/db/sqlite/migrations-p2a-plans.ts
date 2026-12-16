import type { DatabaseSync } from 'node:sqlite';
import { DEFAULT_CODING_MONTHLY_PLANS } from '../../core/subscriptions/plans-catalog.js';

export const P2A_PLANS_MIGRATION_ID = '0014_p2a_subscription_plans_and_buckets';

function hasTable(raw: DatabaseSync, table: string): boolean {
  const row = raw
    .prepare(
      "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1",
    )
    .get(table);
  return Boolean(row);
}

export function hasP2aSubscriptionTables(raw: DatabaseSync): boolean {
  return (
    hasTable(raw, 'subscription_plans') &&
    hasTable(raw, 'user_subscriptions') &&
    hasTable(raw, 'subscription_usage_buckets')
  );
}

export function migrateP2aSubscriptionPlansAndBuckets(raw: DatabaseSync): void {
  const now = Date.now();

  raw.exec(`
    CREATE TABLE IF NOT EXISTS subscription_plans (
      code TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      price_micro_cny INTEGER NOT NULL,
      duration_days INTEGER NOT NULL DEFAULT 30,
      window_5h_micro_cny INTEGER NOT NULL,
      daily_limit_micro_cny INTEGER NOT NULL,
      monthly_limit_micro_cny INTEGER NOT NULL,
      prefer_channel_group TEXT NOT NULL DEFAULT 'economy_pool',
      fallback_channel_group TEXT NOT NULL DEFAULT 'official_pool',
      allowed_models_json TEXT NOT NULL DEFAULT '[]',
      enabled INTEGER NOT NULL DEFAULT 1,
      sort_order INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS user_subscriptions (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      wallet_member_id TEXT,
      plan_code TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'active',
      started_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      source_order_id TEXT,
      auto_fallback_wallet INTEGER NOT NULL DEFAULT 1,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_user_subs_user_status
      ON user_subscriptions(user_id, status, expires_at DESC);
    CREATE INDEX IF NOT EXISTS idx_user_subs_wallet_status
      ON user_subscriptions(wallet_member_id, status, expires_at DESC);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_user_subs_source_order
      ON user_subscriptions(source_order_id)
      WHERE source_order_id IS NOT NULL AND source_order_id <> '';

    CREATE TABLE IF NOT EXISTS subscription_usage_buckets (
      subscription_id TEXT NOT NULL,
      bucket_start_ms INTEGER NOT NULL,
      spent_micro_cny INTEGER NOT NULL DEFAULT 0,
      request_count INTEGER NOT NULL DEFAULT 0,
      tokens INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (subscription_id, bucket_start_ms)
    );
    CREATE INDEX IF NOT EXISTS idx_sub_usage_buckets_start
      ON subscription_usage_buckets(bucket_start_ms);
  `);

  const seedStmt = raw.prepare(`
    INSERT OR IGNORE INTO subscription_plans (
      code, name, price_micro_cny, duration_days,
      window_5h_micro_cny, daily_limit_micro_cny, monthly_limit_micro_cny,
      prefer_channel_group, fallback_channel_group, allowed_models_json,
      enabled, sort_order, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  for (const plan of DEFAULT_CODING_MONTHLY_PLANS) {
    seedStmt.run(
      plan.code,
      plan.name,
      plan.priceMicroCny,
      plan.durationDays,
      plan.window5hMicroCny,
      plan.dailyLimitMicroCny,
      plan.monthlyLimitMicroCny,
      plan.preferChannelGroup,
      plan.fallbackChannelGroup,
      JSON.stringify(plan.allowedModels),
      plan.enabled ? 1 : 0,
      plan.sortOrder,
      now,
    );
  }
}
