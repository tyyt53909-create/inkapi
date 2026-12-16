import type { DatabaseSync } from 'node:sqlite';
import { PAYG_TOPUP_TIERS } from '../../core/payments/types.js';
import { DEFAULT_CODING_MONTHLY_PLANS } from '../../core/subscriptions/plans-catalog.js';
import { getTableColumns, hasTable } from './migration-helpers.js';

export const CATALOG_AND_ORG_ROLES_MIGRATION_ID =
  '0028_catalog_plans_packs_and_org_roles';

function ensureColumn(
  raw: DatabaseSync,
  table: string,
  cols: Set<string>,
  colName: string,
  colDef: string,
): void {
  if (!cols.has(colName)) {
    raw.exec(`ALTER TABLE ${table} ADD COLUMN ${colName} ${colDef};`);
    cols.add(colName);
  }
}

export function createCatalogAndOrgRolesMigrationStep(raw: DatabaseSync) {
  return {
    id: CATALOG_AND_ORG_ROLES_MIGRATION_ID,
    legacyVersion: 16,
    description:
      'Customizable subscription plan toggles/metadata, persistent PAYG topup packs, and org custom roles/permissions',
    probeApplied: (r: DatabaseSync) => {
      if (!hasTable(r, 'topup_packs') || !hasTable(r, 'org_custom_roles')) {
        return false;
      }
      const planCols = getTableColumns(r, 'subscription_plans');
      const memberCols = getTableColumns(r, 'org_memberships');
      return (
        planCols.has('window_5h_enabled') &&
        planCols.has('daily_limit_enabled') &&
        planCols.has('monthly_limit_enabled') &&
        planCols.has('badge') &&
        planCols.has('value_leverage') &&
        planCols.has('max_concurrency') &&
        planCols.has('rpm_limit') &&
        planCols.has('target_users') &&
        planCols.has('billing_unit') &&
        memberCols.has('custom_role_id') &&
        memberCols.has('custom_role_name') &&
        memberCols.has('custom_role_badge') &&
        memberCols.has('permissions_json')
      );
    },
    run: () => {
      const now = Date.now();

      // 1. Extend subscription_plans with independent quota window toggles and editable metadata
      if (hasTable(raw, 'subscription_plans')) {
        const planCols = getTableColumns(raw, 'subscription_plans');
        const hadBadge = planCols.has('badge');
        ensureColumn(
          raw,
          'subscription_plans',
          planCols,
          'window_5h_enabled',
          'INTEGER NOT NULL DEFAULT 1',
        );
        ensureColumn(
          raw,
          'subscription_plans',
          planCols,
          'daily_limit_enabled',
          'INTEGER NOT NULL DEFAULT 1',
        );
        ensureColumn(
          raw,
          'subscription_plans',
          planCols,
          'monthly_limit_enabled',
          'INTEGER NOT NULL DEFAULT 1',
        );
        ensureColumn(
          raw,
          'subscription_plans',
          planCols,
          'badge',
          "TEXT NOT NULL DEFAULT ''",
        );
        ensureColumn(
          raw,
          'subscription_plans',
          planCols,
          'value_leverage',
          "TEXT NOT NULL DEFAULT ''",
        );
        ensureColumn(
          raw,
          'subscription_plans',
          planCols,
          'max_concurrency',
          'INTEGER NOT NULL DEFAULT 3',
        );
        ensureColumn(
          raw,
          'subscription_plans',
          planCols,
          'rpm_limit',
          'INTEGER NOT NULL DEFAULT 30',
        );
        ensureColumn(
          raw,
          'subscription_plans',
          planCols,
          'target_users',
          "TEXT NOT NULL DEFAULT ''",
        );
        ensureColumn(
          raw,
          'subscription_plans',
          planCols,
          'billing_unit',
          "TEXT NOT NULL DEFAULT 'credits'",
        );

        if (!hadBadge) {
          const backfillStmt = raw.prepare(`
            UPDATE subscription_plans
            SET badge = CASE WHEN badge = '' THEN ? ELSE badge END,
                value_leverage = CASE WHEN value_leverage = '' THEN ? ELSE value_leverage END,
                max_concurrency = ?,
                rpm_limit = ?,
                target_users = CASE WHEN target_users = '' THEN ? ELSE target_users END
            WHERE code = ?
          `);
          for (const item of DEFAULT_CODING_MONTHLY_PLANS) {
            backfillStmt.run(
              item.badge,
              item.valueLeverage,
              item.maxConcurrency,
              item.rpmLimit,
              item.targetUsers,
              item.code,
            );
          }
        }
      }

      // 2. Persistent PAYG topup packs table
      raw.exec(`
        CREATE TABLE IF NOT EXISTS topup_packs (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          badge TEXT,
          amount_micro_cny INTEGER NOT NULL,
          bonus_rate REAL NOT NULL DEFAULT 0,
          bonus_micro_cny INTEGER NOT NULL DEFAULT 0,
          limit_per_user INTEGER,
          first_online_only INTEGER NOT NULL DEFAULT 0,
          supported_providers_json TEXT NOT NULL DEFAULT '["epay","stripe","alipay_official","wechat_official"]',
          eligible_for_referral INTEGER NOT NULL DEFAULT 1,
          highlight_note TEXT NOT NULL DEFAULT '',
          display_unit TEXT NOT NULL DEFAULT 'credits',
          enabled INTEGER NOT NULL DEFAULT 1,
          sort_order INTEGER NOT NULL DEFAULT 0,
          updated_at INTEGER NOT NULL
        );
      `);

      const seedPackStmt = raw.prepare(`
        INSERT OR IGNORE INTO topup_packs (
          id, name, badge, amount_micro_cny, bonus_rate, bonus_micro_cny,
          limit_per_user, first_online_only, supported_providers_json,
          eligible_for_referral, highlight_note, display_unit, enabled,
          sort_order, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'credits', 1, ?, ?)
      `);

      PAYG_TOPUP_TIERS.forEach((tier, idx) => {
        seedPackStmt.run(
          tier.id,
          tier.name,
          tier.badge ?? null,
          tier.amountMicroCny,
          tier.bonusRate,
          tier.bonusMicroCny,
          tier.limitPerUser ?? null,
          tier.id === 'topup_newcomer_9_9' ? 1 : 0,
          JSON.stringify(tier.supportedProviders),
          tier.eligibleForReferral ? 1 : 0,
          tier.highlightNote,
          (idx + 1) * 10,
          now,
        );
      });

      // 3. Organization custom roles and member permission overrides
      raw.exec(`
        CREATE TABLE IF NOT EXISTS org_custom_roles (
          id TEXT PRIMARY KEY,
          org_id TEXT NOT NULL,
          name TEXT NOT NULL,
          badge TEXT NOT NULL DEFAULT '',
          description TEXT NOT NULL DEFAULT '',
          permissions_json TEXT NOT NULL DEFAULT '[]',
          created_by TEXT,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_org_custom_roles_org
          ON org_custom_roles(org_id, created_at ASC);
      `);

      if (hasTable(raw, 'org_memberships')) {
        const memberCols = getTableColumns(raw, 'org_memberships');
        ensureColumn(
          raw,
          'org_memberships',
          memberCols,
          'custom_role_id',
          'TEXT',
        );
        ensureColumn(
          raw,
          'org_memberships',
          memberCols,
          'custom_role_name',
          'TEXT',
        );
        ensureColumn(
          raw,
          'org_memberships',
          memberCols,
          'custom_role_badge',
          'TEXT',
        );
        ensureColumn(
          raw,
          'org_memberships',
          memberCols,
          'permissions_json',
          'TEXT',
        );
      }
    },
  };
}
