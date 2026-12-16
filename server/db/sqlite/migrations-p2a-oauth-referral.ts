import type { DatabaseSync } from 'node:sqlite';

export const P2A_OAUTH_REFERRAL_MIGRATION_ID =
  '0015_p2a_oauth_and_referral_rewards';

export const P2A_OAUTH_REFERRAL_MIGRATION_DESC =
  'p2a-l3-oauth-identities-states-and-referral-rewards';

export const P2A_AUDIT_R1_OAUTH_MIGRATION_ID =
  '0017_p2a_audit_r1_oauth_nonce_and_indexes';

export const P2A_AUDIT_R1_OAUTH_MIGRATION_DESC =
  'p2a-audit-r1-oauth-nonce-invite-and-bpe-index';

function hasTable(raw: DatabaseSync, table: string): boolean {
  const row = raw
    .prepare(
      "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1",
    )
    .get(table);
  return Boolean(row);
}

function hasIndex(raw: DatabaseSync, indexName: string): boolean {
  const row = raw
    .prepare(
      "SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = ? LIMIT 1",
    )
    .get(indexName);
  return Boolean(row);
}

function getTableColumns(raw: DatabaseSync, table: string): Set<string> {
  if (!hasTable(raw, table)) return new Set();
  const rows = raw.prepare(`PRAGMA table_info(${table})`).all() as Array<{
    name: string;
  }>;
  return new Set(rows.map((r) => String(r.name)));
}

export function probeP2aOauthReferralMigrationApplied(
  raw: DatabaseSync,
): boolean {
  return (
    hasTable(raw, 'user_oauth_identities') &&
    hasTable(raw, 'oauth_auth_states') &&
    hasTable(raw, 'oauth_welcome_grants') &&
    hasTable(raw, 'user_referrals') &&
    hasTable(raw, 'referral_rewards')
  );
}

export function migrateP2aOauthAndReferralRewards(raw: DatabaseSync): void {
  raw.exec(`
    CREATE TABLE IF NOT EXISTS user_oauth_identities (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      provider TEXT NOT NULL,
      provider_subject_id TEXT NOT NULL,
      provider_username TEXT NOT NULL DEFAULT '',
      provider_email TEXT NOT NULL DEFAULT '',
      trust_level INTEGER,
      account_created_at INTEGER,
      created_at INTEGER NOT NULL,
      UNIQUE(provider, provider_subject_id)
    );
    CREATE INDEX IF NOT EXISTS idx_oauth_identities_user
      ON user_oauth_identities(user_id, created_at DESC);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_oauth_identities_user_provider
      ON user_oauth_identities(user_id, provider);

    CREATE TABLE IF NOT EXISTS oauth_auth_states (
      state_hash TEXT PRIMARY KEY,
      provider TEXT NOT NULL,
      code_verifier TEXT NOT NULL,
      mode TEXT NOT NULL DEFAULT 'login',
      user_id TEXT,
      redirect_to TEXT NOT NULL DEFAULT '/app/overview',
      referral_code TEXT,
      expires_at INTEGER NOT NULL,
      consumed_at INTEGER,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_oauth_states_expires
      ON oauth_auth_states(expires_at);

    CREATE TABLE IF NOT EXISTS oauth_welcome_grants (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL UNIQUE,
      provider TEXT NOT NULL,
      provider_subject_id TEXT NOT NULL,
      tier_label TEXT NOT NULL DEFAULT '',
      grant_micro_cny INTEGER NOT NULL DEFAULT 0,
      client_ip TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL,
      UNIQUE(provider, provider_subject_id)
    );
    CREATE INDEX IF NOT EXISTS idx_oauth_grants_ip_created
      ON oauth_welcome_grants(client_ip, created_at DESC);

    CREATE TABLE IF NOT EXISTS user_referrals (
      user_id TEXT PRIMARY KEY,
      referral_code TEXT NOT NULL UNIQUE COLLATE NOCASE,
      referrer_user_id TEXT,
      bound_at INTEGER,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_user_referrals_referrer
      ON user_referrals(referrer_user_id, bound_at DESC);

    CREATE TABLE IF NOT EXISTS referral_rewards (
      id TEXT PRIMARY KEY,
      referrer_user_id TEXT NOT NULL,
      referee_user_id TEXT NOT NULL,
      source_order_id TEXT NOT NULL UNIQUE,
      provider TEXT NOT NULL,
      paid_micro_cny INTEGER NOT NULL,
      reward_rate_bps INTEGER NOT NULL DEFAULT 800,
      reward_micro_cny INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending_hold',
      unlock_at INTEGER NOT NULL,
      withdrawable INTEGER NOT NULL DEFAULT 0,
      note TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL,
      settled_at INTEGER,
      reversed_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_referral_rewards_referrer
      ON referral_rewards(referrer_user_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_referral_rewards_due
      ON referral_rewards(status, unlock_at);
    CREATE INDEX IF NOT EXISTS idx_referral_rewards_referee
      ON referral_rewards(referee_user_id, created_at DESC);
  `);
}

export function probeP2aAuditR1OauthMigrationApplied(
  raw: DatabaseSync,
): boolean {
  const stateCols = getTableColumns(raw, 'oauth_auth_states');
  const hasStateCols =
    stateCols.has('nonce_hash') && stateCols.has('invite_code');
  const hasBpeIdx =
    !hasTable(raw, 'request_logs') ||
    hasIndex(raw, 'idx_request_logs_bpe_created');
  const hasOrdersIdx =
    !hasTable(raw, 'payment_orders') ||
    hasIndex(raw, 'idx_payment_orders_user_status');
  return hasStateCols && hasBpeIdx && hasOrdersIdx;
}

export function migrateP2aAuditR1OauthNonceAndIndexes(raw: DatabaseSync): void {
  if (hasTable(raw, 'oauth_auth_states')) {
    const stateCols = getTableColumns(raw, 'oauth_auth_states');
    if (!stateCols.has('nonce_hash')) {
      raw.exec('ALTER TABLE oauth_auth_states ADD COLUMN nonce_hash TEXT;');
    }
    if (!stateCols.has('invite_code')) {
      raw.exec('ALTER TABLE oauth_auth_states ADD COLUMN invite_code TEXT;');
    }
  }

  if (hasTable(raw, 'request_logs')) {
    raw.exec(`
      CREATE INDEX IF NOT EXISTS idx_request_logs_bpe_created
        ON request_logs(
          created_at DESC,
          usage_audit_status,
          channel_id,
          input_tokens,
          output_tokens,
          platform_input_tokens,
          platform_output_tokens
        )
        WHERE usage_audit_status IN ('clamped_drift', 'inflation_flagged');
    `);
  }

  if (hasTable(raw, 'payment_orders')) {
    raw.exec(`
      CREATE INDEX IF NOT EXISTS idx_payment_orders_user_status
        ON payment_orders(user_id, status);
    `);
  }
}

export function createP2aAuditR1OauthMigrationStep(raw: DatabaseSync) {
  return {
    id: P2A_AUDIT_R1_OAUTH_MIGRATION_ID,
    legacyVersion: 16,
    description: P2A_AUDIT_R1_OAUTH_MIGRATION_DESC,
    probeApplied: probeP2aAuditR1OauthMigrationApplied,
    run: () => migrateP2aAuditR1OauthNonceAndIndexes(raw),
  };
}
