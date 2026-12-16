import { roundMicroCny } from '../core/billing-chain.js';
import {
  BUILT_IN_ORG_ROLE_TEMPLATES,
  DEFAULT_ORG_ALERT_THRESHOLDS,
  OrgConflictError,
  OrgInsufficientFundsError,
  OrgNotFoundError,
  OrgValidationError,
  VALID_ORG_BYOK_STRATEGIES,
  VALID_ORG_ROLES,
  VALID_ORG_STATUSES,
  deriveBaseOrgRoleFromPermissions,
  getBeijingMonthKey,
  getDefaultPermissionsForOrgRole,
  sanitizeOrgPermissions,
  type OrgByokStrategy,
  type OrgCustomRoleRecord,
  type OrgMemberView,
  type OrgMembershipRecord,
  type OrgPermission,
  type OrgProjectRecord,
  type OrgProjectStatus,
  type OrgProjectView,
  type OrgRole,
  type OrgStatus,
  type OrgSummaryListItem,
  type OrganizationRecord,
} from '../core/orgs/types.js';
import { randomHex } from './crypto.js';
import { LedgerRepository } from './ledger-repo.js';
import {
  getWalletSpendableMicro,
  type FlashRepository,
} from './repositories.js';
import { toPlainArray, toPlainObject, type FlashDatabase } from './sqlite.js';

interface OrgRow extends Record<string, unknown> {
  id: string;
  name: string;
  slug: string;
  owner_user_id: string;
  wallet_balance_micro_cny: number;
  used_micro_cny: number;
  monthly_budget_micro_cny: number | null;
  byok_strategy: string;
  alert_thresholds_json: string;
  status: string;
  created_at: number;
  updated_at: number;
}

interface OrgMembershipRow extends Record<string, unknown> {
  org_id: string;
  user_id: string;
  role: string;
  custom_role_id?: string | null;
  custom_role_name?: string | null;
  custom_role_badge?: string | null;
  permissions_json?: string | null;
  monthly_budget_micro_cny: number | null;
  status: string;
  invited_by: string | null;
  created_at: number;
  updated_at: number;
}

interface OrgCustomRoleRow extends Record<string, unknown> {
  id: string;
  org_id: string;
  name: string;
  badge: string;
  description: string;
  permissions_json: string;
  created_by: string | null;
  created_at: number;
  updated_at: number;
}

interface OrgProjectRow extends Record<string, unknown> {
  id: string;
  org_id: string;
  name: string;
  monthly_budget_micro_cny: number | null;
  status: string;
  created_at: number;
  updated_at: number;
}

const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,46}[a-z0-9]$/;

function parseAlertThresholds(raw: string | null | undefined): number[] {
  if (!raw) return [...DEFAULT_ORG_ALERT_THRESHOLDS];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [...DEFAULT_ORG_ALERT_THRESHOLDS];
    return sanitizeAlertThresholds(parsed);
  } catch {
    return [...DEFAULT_ORG_ALERT_THRESHOLDS];
  }
}

export function sanitizeAlertThresholds(
  input: readonly number[] | undefined,
): number[] {
  if (!input) return [...DEFAULT_ORG_ALERT_THRESHOLDS];
  return Array.from(
    new Set(
      input
        .map((v) => Math.round(Number(v)))
        .filter((n) => Number.isFinite(n) && n >= 1 && n <= 99),
    ),
  ).sort((a, b) => a - b);
}

function normalizeNullableMicroBudget(
  val: number | null | undefined,
  label: string,
): number | null {
  if (val === undefined || val === null) return null;
  if (!Number.isFinite(val) || !Number.isInteger(val) || val < 0) {
    throw new OrgValidationError(`${label} 必须为非负整数微元`);
  }
  return val;
}

function normalizeSlug(rawSlug: string | undefined, fallbackName: string): string {
  const candidate = (rawSlug ?? '').trim().toLowerCase();
  if (candidate) {
    if (!SLUG_RE.test(candidate)) {
      throw new OrgValidationError(
        '团队标识仅支持 2–48 位小写字母、数字和连字符，且不能以连字符开头或结尾',
      );
    }
    return candidate;
  }
  const base = fallbackName
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 28);
  const suffix = randomHex(3);
  return base.length >= 2 ? `${base}-${suffix}` : `org-${suffix}`;
}

function mapOrgRow(row: OrgRow): OrganizationRecord {
  const strategy = VALID_ORG_BYOK_STRATEGIES.has(
    row.byok_strategy as OrgByokStrategy,
  )
    ? (row.byok_strategy as OrgByokStrategy)
    : 'platform_fallback';
  const status = VALID_ORG_STATUSES.has(row.status as OrgStatus)
    ? (row.status as OrgStatus)
    : 'active';
  return {
    id: String(row.id),
    name: String(row.name),
    slug: String(row.slug),
    ownerUserId: String(row.owner_user_id),
    walletBalanceMicroCny: Math.trunc(Number(row.wallet_balance_micro_cny ?? 0)),
    usedMicroCny: Math.trunc(Number(row.used_micro_cny ?? 0)),
    monthlyBudgetMicroCny:
      row.monthly_budget_micro_cny !== null &&
      row.monthly_budget_micro_cny !== undefined
        ? Math.trunc(Number(row.monthly_budget_micro_cny))
        : null,
    byokStrategy: strategy,
    alertThresholds: parseAlertThresholds(row.alert_thresholds_json),
    status,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

function parsePermissionsJson(
  raw: string | null | undefined,
  fallbackRole: OrgRole,
): OrgPermission[] {
  if (!raw || typeof raw !== 'string') {
    return getDefaultPermissionsForOrgRole(fallbackRole);
  }
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) {
      return getDefaultPermissionsForOrgRole(fallbackRole);
    }
    return sanitizeOrgPermissions(parsed.filter((x): x is string => typeof x === 'string'));
  } catch {
    return getDefaultPermissionsForOrgRole(fallbackRole);
  }
}

function mapCustomRoleRow(row: OrgCustomRoleRow): OrgCustomRoleRecord {
  const permissions = parsePermissionsJson(row.permissions_json, 'viewer');
  return {
    id: String(row.id),
    orgId: String(row.org_id),
    name: String(row.name),
    badge: String(row.badge ?? ''),
    description: String(row.description ?? ''),
    permissions,
    baseRole: deriveBaseOrgRoleFromPermissions(permissions),
    createdBy: row.created_by ? String(row.created_by) : null,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

function mapMembershipRow(row: OrgMembershipRow): OrgMembershipRecord {
  const role = VALID_ORG_ROLES.has(row.role as OrgRole)
    ? (row.role as OrgRole)
    : 'member';
  const permissions = parsePermissionsJson(row.permissions_json, role);
  return {
    orgId: String(row.org_id),
    userId: String(row.user_id),
    role,
    customRoleId: row.custom_role_id ? String(row.custom_role_id) : null,
    customRoleName: row.custom_role_name ? String(row.custom_role_name) : null,
    customRoleBadge: row.custom_role_badge ? String(row.custom_role_badge) : null,
    permissions,
    monthlyBudgetMicroCny:
      row.monthly_budget_micro_cny !== null &&
      row.monthly_budget_micro_cny !== undefined
        ? Math.trunc(Number(row.monthly_budget_micro_cny))
        : null,
    status: row.status === 'removed' ? 'removed' : 'active',
    invitedBy: row.invited_by ? String(row.invited_by) : null,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

function mapProjectRow(row: OrgProjectRow): OrgProjectRecord {
  return {
    id: String(row.id),
    orgId: String(row.org_id),
    name: String(row.name),
    monthlyBudgetMicroCny:
      row.monthly_budget_micro_cny !== null &&
      row.monthly_budget_micro_cny !== undefined
        ? Math.trunc(Number(row.monthly_budget_micro_cny))
        : null,
    status: row.status === 'archived' ? 'archived' : 'active',
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

const orgRepoByDb = new WeakMap<FlashDatabase, OrgRepository>();

export function getOrgRepository(db: FlashDatabase): OrgRepository {
  let repo = orgRepoByDb.get(db);
  if (!repo) {
    repo = new OrgRepository(db);
    orgRepoByDb.set(db, repo);
  }
  return repo;
}

export class OrgRepository {
  private readonly ledgerRepo: LedgerRepository;

  constructor(private readonly db: FlashDatabase) {
    this.ledgerRepo = new LedgerRepository(db);
  }

  public createOrg(input: {
    name: string;
    slug?: string;
    ownerUserId: string;
    monthlyBudgetMicroCny?: number | null;
    byokStrategy?: OrgByokStrategy;
    alertThresholds?: number[];
    now?: number;
  }): OrganizationRecord {
    const cleanName = input.name.trim();
    if (!cleanName || cleanName.length > 80) {
      throw new OrgValidationError('团队名称长度需在 1–80 个字符之间');
    }
    const ownerUserId = input.ownerUserId.trim();
    if (!ownerUserId) {
      throw new OrgValidationError('缺少创建者用户 ID');
    }
    const slug = normalizeSlug(input.slug, cleanName);
    const monthlyBudget = normalizeNullableMicroBudget(
      input.monthlyBudgetMicroCny,
      '团队月度预算',
    );
    const strategy: OrgByokStrategy =
      input.byokStrategy && VALID_ORG_BYOK_STRATEGIES.has(input.byokStrategy)
        ? input.byokStrategy
        : 'platform_fallback';
    const thresholds = sanitizeAlertThresholds(input.alertThresholds);
    const now = input.now ?? Date.now();
    const id = `org_${randomHex(6)}`;

    const existingSlug = this.db.raw
      .prepare('SELECT id FROM organizations WHERE slug = ? LIMIT 1')
      .get(slug);
    if (existingSlug) {
      throw new OrgConflictError(`团队标识 "${slug}" 已被占用`);
    }

    this.db.withSavepoint('sp_create_org', () => {
      this.db.raw
        .prepare(
          `INSERT INTO organizations (
            id, name, slug, owner_user_id,
            wallet_balance_micro_cny, used_micro_cny, monthly_budget_micro_cny,
            byok_strategy, alert_thresholds_json, status, created_at, updated_at
          ) VALUES (?, ?, ?, ?, 0, 0, ?, ?, ?, 'active', ?, ?)`,
        )
        .run(
          id,
          cleanName,
          slug,
          ownerUserId,
          monthlyBudget,
          strategy,
          JSON.stringify(thresholds),
          now,
          now,
        );

      this.db.raw
        .prepare(
          `INSERT INTO org_memberships (
            org_id, user_id, role, monthly_budget_micro_cny, status,
            invited_by, created_at, updated_at
          ) VALUES (?, ?, 'owner', NULL, 'active', ?, ?, ?)`,
        )
        .run(id, ownerUserId, ownerUserId, now, now);
    });

    return this.getOrgById(id)!;
  }

  public getOrgById(orgId: string): OrganizationRecord | null {
    const cleanId = orgId.trim();
    if (!cleanId) return null;
    const row = toPlainObject(
      this.db.raw
        .prepare('SELECT * FROM organizations WHERE id = ? LIMIT 1')
        .get(cleanId) as OrgRow | undefined,
    );
    return row ? mapOrgRow(row) : null;
  }

  public getMembership(
    orgId: string,
    userId: string,
  ): OrgMembershipRecord | null {
    const cleanOrgId = orgId.trim();
    const cleanUserId = userId.trim();
    if (!cleanOrgId || !cleanUserId) return null;
    const row = toPlainObject(
      this.db.raw
        .prepare(
          `SELECT * FROM org_memberships
           WHERE org_id = ? AND user_id = ? AND status = 'active'
           LIMIT 1`,
        )
        .get(cleanOrgId, cleanUserId) as OrgMembershipRow | undefined,
    );
    return row ? mapMembershipRow(row) : null;
  }

  public getOrgForMember(
    orgId: string,
    userId: string,
  ): { org: OrganizationRecord; membership: OrgMembershipRecord } | null {
    const membership = this.getMembership(orgId, userId);
    if (!membership) return null;
    const org = this.getOrgById(orgId);
    if (!org) return null;
    return { org, membership };
  }

  public listOrgsForUser(
    userId: string,
    now = Date.now(),
  ): OrgSummaryListItem[] {
    const cleanUserId = userId.trim();
    if (!cleanUserId) return [];
    const monthKey = getBeijingMonthKey(now);

    const rows = toPlainArray(
      this.db.raw
        .prepare(
          `SELECT
             o.*,
             m.role AS my_role,
             m.custom_role_name AS my_custom_role_name,
             m.custom_role_badge AS my_custom_role_badge,
             m.permissions_json AS my_permissions_json,
             m.monthly_budget_micro_cny AS my_monthly_budget_micro_cny,
             COALESCE(ob.spent_micro_cny, 0) AS org_month_spent_micro_cny,
             COALESCE(ob.byok_spent_micro_cny, 0) AS org_month_byok_spent_micro_cny,
             COALESCE(mb.spent_micro_cny, 0) AS member_month_spent_micro_cny,
             (SELECT COUNT(*) FROM org_memberships om WHERE om.org_id = o.id AND om.status = 'active') AS active_member_count,
             (SELECT COUNT(*) FROM org_byok_channels bc WHERE bc.org_id = o.id AND bc.enabled = 1) AS byok_channel_count
           FROM org_memberships m
           INNER JOIN organizations o ON o.id = m.org_id
           LEFT JOIN org_usage_buckets ob
             ON ob.org_id = o.id AND ob.month_key = ? AND ob.scope_type = 'org' AND ob.scope_id = o.id
           LEFT JOIN org_usage_buckets mb
             ON mb.org_id = o.id AND mb.month_key = ? AND mb.scope_type = 'member' AND mb.scope_id = m.user_id
           WHERE m.user_id = ? AND m.status = 'active'
           ORDER BY o.created_at DESC`,
        )
        .all(monthKey, monthKey, cleanUserId) as Array<
        OrgRow & {
          my_role: string;
          my_custom_role_name?: string | null;
          my_custom_role_badge?: string | null;
          my_permissions_json?: string | null;
          my_monthly_budget_micro_cny: number | null;
          org_month_spent_micro_cny: number;
          org_month_byok_spent_micro_cny: number;
          member_month_spent_micro_cny: number;
          active_member_count: number;
          byok_channel_count: number;
        }
      >,
    );

    return rows.map((row) => {
      const baseRole: OrgRole = VALID_ORG_ROLES.has(row.my_role as OrgRole)
        ? (row.my_role as OrgRole)
        : 'member';
      return {
        org: mapOrgRow(row),
        role: baseRole,
        customRoleName: row.my_custom_role_name ? String(row.my_custom_role_name) : null,
        customRoleBadge: row.my_custom_role_badge ? String(row.my_custom_role_badge) : null,
        permissions: parsePermissionsJson(row.my_permissions_json, baseRole),
        memberMonthlyBudgetMicroCny:
          row.my_monthly_budget_micro_cny !== null &&
          row.my_monthly_budget_micro_cny !== undefined
            ? Math.trunc(Number(row.my_monthly_budget_micro_cny))
            : null,
        monthKey,
        orgMonthSpentMicroCny: Math.trunc(
          Number(row.org_month_spent_micro_cny ?? 0),
        ),
        orgMonthByokSpentMicroCny: Math.trunc(
          Number(row.org_month_byok_spent_micro_cny ?? 0),
        ),
        memberMonthSpentMicroCny: Math.trunc(
          Number(row.member_month_spent_micro_cny ?? 0),
        ),
        activeMemberCount: Number(row.active_member_count ?? 0),
        byokChannelCount: Number(row.byok_channel_count ?? 0),
      };
    });
  }

  public updateOrg(
    orgId: string,
    patch: {
      name?: string;
      monthlyBudgetMicroCny?: number | null;
      byokStrategy?: OrgByokStrategy;
      alertThresholds?: number[];
      status?: OrgStatus;
      now?: number;
    },
  ): OrganizationRecord {
    const existing = this.getOrgById(orgId);
    if (!existing) throw new OrgNotFoundError('团队空间不存在');

    const nextName =
      patch.name !== undefined ? patch.name.trim() : existing.name;
    if (!nextName || nextName.length > 80) {
      throw new OrgValidationError('团队名称长度需在 1–80 个字符之间');
    }
    const nextBudget =
      patch.monthlyBudgetMicroCny !== undefined
        ? normalizeNullableMicroBudget(patch.monthlyBudgetMicroCny, '团队月度预算')
        : existing.monthlyBudgetMicroCny;
    const nextStrategy =
      patch.byokStrategy !== undefined
        ? (() => {
            if (!VALID_ORG_BYOK_STRATEGIES.has(patch.byokStrategy)) {
              throw new OrgValidationError('无效的 BYOK 路由策略');
            }
            return patch.byokStrategy;
          })()
        : existing.byokStrategy;
    const nextThresholds =
      patch.alertThresholds !== undefined
        ? sanitizeAlertThresholds(patch.alertThresholds)
        : existing.alertThresholds;
    const nextStatus =
      patch.status !== undefined
        ? (() => {
            if (!VALID_ORG_STATUSES.has(patch.status)) {
              throw new OrgValidationError('无效的团队状态');
            }
            return patch.status;
          })()
        : existing.status;
    const now = patch.now ?? Date.now();

    this.db.raw
      .prepare(
        `UPDATE organizations
         SET name = ?,
             monthly_budget_micro_cny = ?,
             byok_strategy = ?,
             alert_thresholds_json = ?,
             status = ?,
             updated_at = ?
         WHERE id = ?`,
      )
      .run(
        nextName,
        nextBudget,
        nextStrategy,
        JSON.stringify(nextThresholds),
        nextStatus,
        now,
        existing.id,
      );

    return this.getOrgById(existing.id)!;
  }

  /**
   * Atomically transfers integer micro-CNY from an owner's personal wallet (`wallet:<ownerWalletId>`)
   * into the team wallet (`org_wallet:<orgId>`) with strict zero-sum double-entry ledger entries.
   */
  public fundOrgFromPersonalWallet(params: {
    orgId: string;
    actorUserId: string;
    ownerWalletId: string;
    amountMicroCny: number;
    repo: FlashRepository;
    pendingCostCny?: number;
    note?: string;
    now?: number;
  }): { org: OrganizationRecord; transferredMicroCny: number } {
    const amountMicro = Math.trunc(Number(params.amountMicroCny));
    if (!Number.isSafeInteger(amountMicro) || amountMicro <= 0) {
      throw new OrgValidationError('划转金额必须为大于 0 的整数微元');
    }
    const now = params.now ?? Date.now();
    const amountCny = roundMicroCny(amountMicro / 1_000_000);
    const note =
      (params.note ?? '').trim().slice(0, 200) ||
      `团队统一充值划转（${params.orgId}）`;

    this.db.withSavepoint('sp_fund_org_from_wallet', () => {
      const org = this.getOrgById(params.orgId);
      if (!org || org.status !== 'active') {
        throw new OrgNotFoundError('团队空间不存在或已停用');
      }
      const member = params.repo.getMemberById(params.ownerWalletId);
      if (!member || !member.enabled) {
        throw new OrgValidationError('个人钱包账户不存在或已禁用');
      }
      if (member.totalCostLimitCny === null || !member.enforceTotalCostLimit) {
        throw new OrgValidationError(
          '仅启用了硬额度上限的有限额个人钱包可向团队划转资金',
        );
      }
      const pendingCostCny =
        typeof params.pendingCostCny === 'number' &&
        Number.isFinite(params.pendingCostCny) &&
        params.pendingCostCny > 0
          ? params.pendingCostCny
          : 0;
      const spendableMicro = getWalletSpendableMicro(member, pendingCostCny);
      if (spendableMicro === null) {
        throw new OrgValidationError(
          '仅启用了硬额度上限的有限额个人钱包可向团队划转资金',
        );
      }
      if (spendableMicro < amountMicro) {
        throw new OrgInsufficientFundsError(
          `个人钱包可用余额不足（可用 ¥${(Math.max(0, spendableMicro) / 1_000_000).toFixed(2)}，需划转 ¥${amountCny.toFixed(2)}）`,
        );
      }

      this.db.raw
        .prepare(
          `UPDATE members
           SET used_cost_cny = used_cost_cny + ?, updated_at = ?
           WHERE id = ?`,
        )
        .run(amountCny, now, member.id);

      this.db.raw
        .prepare(
          `UPDATE organizations
           SET wallet_balance_micro_cny = wallet_balance_micro_cny + ?, updated_at = ?
           WHERE id = ?`,
        )
        .run(amountMicro, now, org.id);

      this.ledgerRepo.insertEntries(
        [
          {
            createdAt: now,
            requestId: null,
            accountType: 'wallet',
            accountId: member.id,
            kind: 'org_fund',
            amountCny: -amountCny,
            merchantId: null,
            hop: 0,
            note,
          },
          {
            createdAt: now,
            requestId: null,
            accountType: 'org_wallet',
            accountId: org.id,
            kind: 'org_fund',
            amountCny,
            merchantId: null,
            hop: 0,
            note,
          },
        ],
        { inTransaction: true, now },
      );
    });

    params.repo.invalidateCaches();
    return {
      org: this.getOrgById(params.orgId)!,
      transferredMicroCny: amountMicro,
    };
  }

  /**
   * Operator direct top-up into a team wallet (`platform -X` <-> `org_wallet:<orgId> +X`).
   */
  public fundOrgFromPlatform(params: {
    orgId: string;
    actorUserId: string;
    amountMicroCny: number;
    note?: string;
    now?: number;
  }): { org: OrganizationRecord; transferredMicroCny: number } {
    const amountMicro = Math.trunc(Number(params.amountMicroCny));
    if (!Number.isSafeInteger(amountMicro) || amountMicro <= 0) {
      throw new OrgValidationError('直充金额必须为大于 0 的整数微元');
    }
    const now = params.now ?? Date.now();
    const amountCny = roundMicroCny(amountMicro / 1_000_000);
    const note =
      (params.note ?? '').trim().slice(0, 200) ||
      `运营直充团队资金池（${params.orgId}）`;

    this.db.withSavepoint('sp_fund_org_from_platform', () => {
      const org = this.getOrgById(params.orgId);
      if (!org || org.status !== 'active') {
        throw new OrgNotFoundError('团队空间不存在或已停用');
      }

      this.db.raw
        .prepare(
          `UPDATE organizations
           SET wallet_balance_micro_cny = wallet_balance_micro_cny + ?, updated_at = ?
           WHERE id = ?`,
        )
        .run(amountMicro, now, org.id);

      this.ledgerRepo.insertEntries(
        [
          {
            createdAt: now,
            requestId: null,
            accountType: 'platform',
            accountId: 'platform',
            kind: 'org_fund',
            amountCny: -amountCny,
            merchantId: null,
            hop: 0,
            note,
          },
          {
            createdAt: now,
            requestId: null,
            accountType: 'org_wallet',
            accountId: org.id,
            kind: 'org_fund',
            amountCny,
            merchantId: null,
            hop: 0,
            note,
          },
        ],
        { inTransaction: true, now },
      );
    });

    return {
      org: this.getOrgById(params.orgId)!,
      transferredMicroCny: amountMicro,
    };
  }

  public listMembers(
    orgId: string,
    opts?: { restrictToUserId?: string | null; now?: number },
  ): OrgMemberView[] {
    const monthKey = getBeijingMonthKey(opts?.now ?? Date.now());
    const restrictUser = opts?.restrictToUserId?.trim() || null;

    const sql = restrictUser
      ? `SELECT
           m.*,
           COALESCE(u.username, m.user_id) AS username,
           COALESCE(u.display_name, u.username, m.user_id) AS display_name,
           COALESCE(b.spent_micro_cny, 0) AS month_spent_micro_cny,
           COALESCE(b.byok_spent_micro_cny, 0) AS month_byok_spent_micro_cny,
           COALESCE(b.request_count, 0) AS month_request_count
         FROM org_memberships m
         LEFT JOIN users u ON u.id = m.user_id
         LEFT JOIN org_usage_buckets b
           ON b.org_id = m.org_id AND b.month_key = ? AND b.scope_type = 'member' AND b.scope_id = m.user_id
         WHERE m.org_id = ? AND m.status = 'active' AND m.user_id = ?
         ORDER BY m.created_at ASC`
      : `SELECT
           m.*,
           COALESCE(u.username, m.user_id) AS username,
           COALESCE(u.display_name, u.username, m.user_id) AS display_name,
           COALESCE(b.spent_micro_cny, 0) AS month_spent_micro_cny,
           COALESCE(b.byok_spent_micro_cny, 0) AS month_byok_spent_micro_cny,
           COALESCE(b.request_count, 0) AS month_request_count
         FROM org_memberships m
         LEFT JOIN users u ON u.id = m.user_id
         LEFT JOIN org_usage_buckets b
           ON b.org_id = m.org_id AND b.month_key = ? AND b.scope_type = 'member' AND b.scope_id = m.user_id
         WHERE m.org_id = ? AND m.status = 'active'
         ORDER BY CASE m.role WHEN 'owner' THEN 0 WHEN 'member' THEN 1 ELSE 2 END, m.created_at ASC`;

    const rows = toPlainArray(
      (restrictUser
        ? this.db.raw.prepare(sql).all(monthKey, orgId, restrictUser)
        : this.db.raw.prepare(sql).all(monthKey, orgId)) as Array<
        OrgMembershipRow & {
          username: string;
          display_name: string;
          month_spent_micro_cny: number;
          month_byok_spent_micro_cny: number;
          month_request_count: number;
        }
      >,
    );

    return rows.map((row) => ({
      ...mapMembershipRow(row),
      username: String(row.username),
      displayName: String(row.display_name),
      monthSpentMicroCny: Math.trunc(Number(row.month_spent_micro_cny ?? 0)),
      monthByokSpentMicroCny: Math.trunc(
        Number(row.month_byok_spent_micro_cny ?? 0),
      ),
      monthRequestCount: Math.trunc(Number(row.month_request_count ?? 0)),
    }));
  }

  private resolveMemberRoleAssignment(
    orgId: string,
    input: {
      role?: OrgRole;
      roleTemplateId?: string | null;
      customRoleId?: string | null;
      customRoleName?: string | null;
      customRoleBadge?: string | null;
      permissions?: readonly OrgPermission[] | null;
    },
  ): {
    role: OrgRole;
    customRoleId: string | null;
    customRoleName: string | null;
    customRoleBadge: string | null;
    permissionsJson: string | null;
  } {
    // 1. Saved custom role from org_custom_roles
    if (input.customRoleId && input.customRoleId.trim()) {
      const saved = this.getCustomRoleById(orgId, input.customRoleId.trim());
      if (!saved) {
        throw new OrgNotFoundError('所选自定义角色不存在');
      }
      const overridePerms =
        input.permissions !== undefined && input.permissions !== null
          ? sanitizeOrgPermissions(input.permissions)
          : saved.permissions;
      const derivedRole = deriveBaseOrgRoleFromPermissions(overridePerms);
      return {
        role: derivedRole,
        customRoleId: saved.id,
        customRoleName:
          input.customRoleName?.trim().slice(0, 40) || saved.name,
        customRoleBadge:
          input.customRoleBadge !== undefined
            ? input.customRoleBadge?.trim().slice(0, 60) || null
            : saved.badge || null,
        permissionsJson: JSON.stringify(overridePerms),
      };
    }

    // 2. Built-in extended role template (e.g. tech_lead, project_manager, byok_ops)
    if (input.roleTemplateId && input.roleTemplateId.trim()) {
      const tpl = BUILT_IN_ORG_ROLE_TEMPLATES.find(
        (t) => t.id === input.roleTemplateId!.trim(),
      );
      if (!tpl) {
        throw new OrgValidationError(`未知的角色模板: ${input.roleTemplateId}`);
      }
      const hasCustomOverride =
        Boolean(input.customRoleName && input.customRoleName.trim()) ||
        (input.permissions !== undefined && input.permissions !== null);
      const perms =
        input.permissions !== undefined && input.permissions !== null
          ? sanitizeOrgPermissions(input.permissions)
          : [...tpl.permissions];
      const derivedRole = deriveBaseOrgRoleFromPermissions(perms);
      const isPlainLegacy =
        !hasCustomOverride &&
        (tpl.id === 'owner' || tpl.id === 'member' || tpl.id === 'viewer');
      return {
        role: derivedRole,
        customRoleId: isPlainLegacy ? null : `tpl:${tpl.id}`,
        customRoleName: isPlainLegacy
          ? null
          : input.customRoleName?.trim().slice(0, 40) || tpl.name,
        customRoleBadge: isPlainLegacy
          ? null
          : input.customRoleBadge !== undefined
            ? input.customRoleBadge?.trim().slice(0, 60) || null
            : tpl.badge,
        permissionsJson: isPlainLegacy ? null : JSON.stringify(perms),
      };
    }

    // 3. Inline custom role content (custom name / permissions without saved template)
    if (
      (input.permissions !== undefined && input.permissions !== null) ||
      (input.customRoleName !== undefined &&
        input.customRoleName !== null &&
        input.customRoleName.trim() !== '')
    ) {
      const perms =
        input.permissions !== undefined && input.permissions !== null
          ? sanitizeOrgPermissions(input.permissions)
          : getDefaultPermissionsForOrgRole(input.role ?? 'member');
      const derivedRole = deriveBaseOrgRoleFromPermissions(perms);
      const cleanName = input.customRoleName?.trim().slice(0, 40) || null;
      const cleanBadge = input.customRoleBadge?.trim().slice(0, 60) || null;
      return {
        role: derivedRole,
        customRoleId: null,
        customRoleName: cleanName,
        customRoleBadge: cleanBadge,
        permissionsJson: JSON.stringify(perms),
      };
    }

    // 4. Plain legacy role ('owner' | 'member' | 'viewer')
    const role = input.role ?? 'member';
    if (!VALID_ORG_ROLES.has(role)) {
      throw new OrgValidationError('角色必须是 owner、member 或 viewer');
    }
    return {
      role,
      customRoleId: null,
      customRoleName: null,
      customRoleBadge: null,
      permissionsJson: null,
    };
  }

  public addOrInviteMember(input: {
    orgId: string;
    targetUserId: string;
    role: OrgRole;
    roleTemplateId?: string | null;
    customRoleId?: string | null;
    customRoleName?: string | null;
    customRoleBadge?: string | null;
    permissions?: readonly OrgPermission[] | null;
    monthlyBudgetMicroCny?: number | null;
    invitedBy: string;
    now?: number;
  }): OrgMembershipRecord {
    const resolved = this.resolveMemberRoleAssignment(input.orgId, input);
    const monthlyBudget = normalizeNullableMicroBudget(
      input.monthlyBudgetMicroCny,
      '成员月度预算',
    );
    const now = input.now ?? Date.now();
    const existing = toPlainObject(
      this.db.raw
        .prepare(
          'SELECT * FROM org_memberships WHERE org_id = ? AND user_id = ? LIMIT 1',
        )
        .get(input.orgId, input.targetUserId) as OrgMembershipRow | undefined,
    );

    if (existing && existing.status === 'active') {
      throw new OrgConflictError('该用户已是团队成员');
    }

    if (existing) {
      this.db.raw
        .prepare(
          `UPDATE org_memberships
           SET role = ?, custom_role_id = ?, custom_role_name = ?,
               custom_role_badge = ?, permissions_json = ?,
               monthly_budget_micro_cny = ?, status = 'active',
               invited_by = ?, updated_at = ?
           WHERE org_id = ? AND user_id = ?`,
        )
        .run(
          resolved.role,
          resolved.customRoleId,
          resolved.customRoleName,
          resolved.customRoleBadge,
          resolved.permissionsJson,
          monthlyBudget,
          input.invitedBy,
          now,
          input.orgId,
          input.targetUserId,
        );
    } else {
      this.db.raw
        .prepare(
          `INSERT INTO org_memberships (
            org_id, user_id, role, custom_role_id, custom_role_name,
            custom_role_badge, permissions_json, monthly_budget_micro_cny,
            status, invited_by, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?)`,
        )
        .run(
          input.orgId,
          input.targetUserId,
          resolved.role,
          resolved.customRoleId,
          resolved.customRoleName,
          resolved.customRoleBadge,
          resolved.permissionsJson,
          monthlyBudget,
          input.invitedBy,
          now,
          now,
        );
    }
    return this.getMembership(input.orgId, input.targetUserId)!;
  }

  private countActiveOwners(orgId: string, excludeUserId?: string): number {
    if (excludeUserId) {
      const row = this.db.raw
        .prepare(
          `SELECT COUNT(*) AS cnt
           FROM org_memberships m
           INNER JOIN users u ON u.id = m.user_id AND u.status = 'active'
           WHERE m.org_id = ? AND m.role = 'owner' AND m.status = 'active'
             AND m.user_id != ?`,
        )
        .get(orgId, excludeUserId) as { cnt?: number } | undefined;
      return Number(row?.cnt ?? 0);
    }
    const row = this.db.raw
      .prepare(
        `SELECT COUNT(*) AS cnt
         FROM org_memberships m
         INNER JOIN users u ON u.id = m.user_id AND u.status = 'active'
         WHERE m.org_id = ? AND m.role = 'owner' AND m.status = 'active'`,
      )
      .get(orgId) as { cnt?: number } | undefined;
    return Number(row?.cnt ?? 0);
  }

  public listActiveOrgsWhereSoleActiveOwner(
    userId: string,
  ): Array<{ id: string; name: string }> {
    const cleanUserId = userId.trim();
    if (!cleanUserId) return [];
    const rows = toPlainArray(
      this.db.raw
        .prepare(
          `SELECT o.id, o.name
           FROM org_memberships m
           INNER JOIN organizations o ON o.id = m.org_id AND o.status = 'active'
           INNER JOIN users u ON u.id = m.user_id AND u.status = 'active'
           WHERE m.user_id = ?
             AND m.role = 'owner'
             AND m.status = 'active'
             AND (
               SELECT COUNT(*)
               FROM org_memberships m2
               INNER JOIN users u2 ON u2.id = m2.user_id AND u2.status = 'active'
               WHERE m2.org_id = m.org_id
                 AND m2.role = 'owner'
                 AND m2.status = 'active'
             ) <= 1`,
        )
        .all(cleanUserId) as Array<{ id: string; name: string }>,
    );
    return rows.map((r) => ({ id: String(r.id), name: String(r.name) }));
  }

  public updateMember(input: {
    orgId: string;
    targetUserId: string;
    role?: OrgRole;
    roleTemplateId?: string | null;
    customRoleId?: string | null;
    customRoleName?: string | null;
    customRoleBadge?: string | null;
    permissions?: readonly OrgPermission[] | null;
    monthlyBudgetMicroCny?: number | null;
    repo: FlashRepository;
    now?: number;
  }): OrgMembershipRecord {
    const now = input.now ?? Date.now();
    let shouldInvalidateCaches = false;

    this.db.withSavepoint('sp_update_org_member', () => {
      const existing = this.getMembership(input.orgId, input.targetUserId);
      if (!existing) {
        throw new OrgNotFoundError('团队成员不存在');
      }

      const roleTouched =
        input.role !== undefined ||
        input.roleTemplateId !== undefined ||
        input.customRoleId !== undefined ||
        input.customRoleName !== undefined ||
        input.customRoleBadge !== undefined ||
        input.permissions !== undefined;

      const resolved = roleTouched
        ? this.resolveMemberRoleAssignment(input.orgId, input)
        : {
            role: existing.role,
            customRoleId: existing.customRoleId,
            customRoleName: existing.customRoleName,
            customRoleBadge: existing.customRoleBadge,
            permissionsJson: existing.permissions
              ? JSON.stringify(existing.permissions)
              : null,
          };

      const nextRole = resolved.role;

      // Hard guard: never allow demoting the last active owner (prevents org lockout)
      if (existing.role === 'owner' && nextRole !== 'owner') {
        if (this.countActiveOwners(input.orgId, input.targetUserId) < 1) {
          throw new OrgConflictError(
            '无法降级团队最后一位管理员，请先指定其他管理员后再操作',
          );
        }
      }

      const nextBudget =
        input.monthlyBudgetMicroCny !== undefined
          ? normalizeNullableMicroBudget(input.monthlyBudgetMicroCny, '成员月度预算')
          : existing.monthlyBudgetMicroCny;

      this.db.raw
        .prepare(
          `UPDATE org_memberships
           SET role = ?, custom_role_id = ?, custom_role_name = ?,
               custom_role_badge = ?, permissions_json = ?,
               monthly_budget_micro_cny = ?, updated_at = ?
           WHERE org_id = ? AND user_id = ? AND status = 'active'`,
        )
        .run(
          nextRole,
          resolved.customRoleId,
          resolved.customRoleName,
          resolved.customRoleBadge,
          resolved.permissionsJson,
          nextBudget,
          now,
          input.orgId,
          input.targetUserId,
        );

      // Roles without key permissions cannot hold active team API keys
      if (nextRole === 'viewer') {
        this.db.raw
          .prepare(
            `UPDATE api_keys
             SET enabled = 0
             WHERE org_id = ? AND owner_user_id = ?`,
          )
          .run(input.orgId, input.targetUserId);
        shouldInvalidateCaches = true;
      }
    });

    if (shouldInvalidateCaches) {
      input.repo.invalidateCaches();
    }
    return this.getMembership(input.orgId, input.targetUserId)!;
  }

  public removeMember(input: {
    orgId: string;
    targetUserId: string;
    repo: FlashRepository;
    now?: number;
  }): boolean {
    const now = input.now ?? Date.now();
    this.db.withSavepoint('sp_remove_org_member', () => {
      const existing = this.getMembership(input.orgId, input.targetUserId);
      if (!existing) {
        throw new OrgNotFoundError('团队成员不存在');
      }

      // Hard guard: never allow removing the last active owner
      if (
        existing.role === 'owner' &&
        this.countActiveOwners(input.orgId, input.targetUserId) < 1
      ) {
        throw new OrgConflictError(
          '无法移除团队最后一位管理员，请先移交管理员角色',
        );
      }

      this.db.raw
        .prepare(
          `UPDATE org_memberships
           SET status = 'removed', updated_at = ?
           WHERE org_id = ? AND user_id = ?`,
        )
        .run(now, input.orgId, input.targetUserId);

      // Immediately disable any API keys belonging to this member inside this org
      this.db.raw
        .prepare(
          `UPDATE api_keys
           SET enabled = 0
           WHERE org_id = ? AND owner_user_id = ?`,
        )
        .run(input.orgId, input.targetUserId);
    });
    input.repo.invalidateCaches();
    return true;
  }

  public listProjects(orgId: string, now = Date.now()): OrgProjectView[] {
    const monthKey = getBeijingMonthKey(now);
    const rows = toPlainArray(
      this.db.raw
        .prepare(
          `SELECT
             p.*,
             COALESCE(b.spent_micro_cny, 0) AS month_spent_micro_cny,
             COALESCE(b.byok_spent_micro_cny, 0) AS month_byok_spent_micro_cny,
             COALESCE(b.request_count, 0) AS month_request_count
           FROM org_projects p
           LEFT JOIN org_usage_buckets b
             ON b.org_id = p.org_id AND b.month_key = ? AND b.scope_type = 'project' AND b.scope_id = p.id
           WHERE p.org_id = ?
           ORDER BY CASE p.status WHEN 'active' THEN 0 ELSE 1 END, p.created_at DESC`,
        )
        .all(monthKey, orgId) as Array<
        OrgProjectRow & {
          month_spent_micro_cny: number;
          month_byok_spent_micro_cny: number;
          month_request_count: number;
        }
      >,
    );
    return rows.map((row) => ({
      ...mapProjectRow(row),
      monthSpentMicroCny: Math.trunc(Number(row.month_spent_micro_cny ?? 0)),
      monthByokSpentMicroCny: Math.trunc(
        Number(row.month_byok_spent_micro_cny ?? 0),
      ),
      monthRequestCount: Math.trunc(Number(row.month_request_count ?? 0)),
    }));
  }

  public getProjectById(orgId: string, projectId: string): OrgProjectRecord | null {
    const cleanOrgId = orgId.trim();
    const cleanProjId = projectId.trim();
    if (!cleanOrgId || !cleanProjId) return null;
    const row = toPlainObject(
      this.db.raw
        .prepare(
          'SELECT * FROM org_projects WHERE id = ? AND org_id = ? LIMIT 1',
        )
        .get(cleanProjId, cleanOrgId) as OrgProjectRow | undefined,
    );
    return row ? mapProjectRow(row) : null;
  }

  public createProject(input: {
    orgId: string;
    name: string;
    monthlyBudgetMicroCny?: number | null;
    now?: number;
  }): OrgProjectRecord {
    const cleanName = input.name.trim();
    if (!cleanName || cleanName.length > 80) {
      throw new OrgValidationError('项目名称长度需在 1–80 个字符之间');
    }
    const monthlyBudget = normalizeNullableMicroBudget(
      input.monthlyBudgetMicroCny,
      '项目月度预算',
    );
    const now = input.now ?? Date.now();
    const id = `proj_${randomHex(6)}`;

    this.db.raw
      .prepare(
        `INSERT INTO org_projects (
          id, org_id, name, monthly_budget_micro_cny, status, created_at, updated_at
        ) VALUES (?, ?, ?, ?, 'active', ?, ?)`,
      )
      .run(id, input.orgId, cleanName, monthlyBudget, now, now);

    return this.getProjectById(input.orgId, id)!;
  }

  public updateProject(
    orgId: string,
    projectId: string,
    patch: {
      name?: string;
      monthlyBudgetMicroCny?: number | null;
      status?: OrgProjectStatus;
      now?: number;
    },
  ): OrgProjectRecord {
    const existing = this.getProjectById(orgId, projectId);
    if (!existing) throw new OrgNotFoundError('团队项目不存在');
    const nextName =
      patch.name !== undefined ? patch.name.trim() : existing.name;
    if (!nextName || nextName.length > 80) {
      throw new OrgValidationError('项目名称长度需在 1–80 个字符之间');
    }
    const nextBudget =
      patch.monthlyBudgetMicroCny !== undefined
        ? normalizeNullableMicroBudget(patch.monthlyBudgetMicroCny, '项目月度预算')
        : existing.monthlyBudgetMicroCny;
    const nextStatus: OrgProjectStatus =
      patch.status === 'archived' || patch.status === 'active'
        ? patch.status
        : existing.status;
    const now = patch.now ?? Date.now();

    this.db.raw
      .prepare(
        `UPDATE org_projects
         SET name = ?, monthly_budget_micro_cny = ?, status = ?, updated_at = ?
         WHERE id = ? AND org_id = ?`,
      )
      .run(nextName, nextBudget, nextStatus, now, projectId, orgId);

    return this.getProjectById(orgId, projectId)!;
  }

  public deleteProject(
    orgId: string,
    projectId: string,
    repo: FlashRepository,
  ): boolean {
    let deleted = false;
    this.db.withSavepoint('sp_delete_org_project', () => {
      const result = this.db.raw
        .prepare('DELETE FROM org_projects WHERE id = ? AND org_id = ?')
        .run(projectId, orgId);
      if (Number(result.changes) > 0) {
        deleted = true;
        this.db.raw
          .prepare(
            'UPDATE api_keys SET org_project_id = NULL, enabled = 0 WHERE org_id = ? AND org_project_id = ?',
          )
          .run(orgId, projectId);
      }
    });
    if (deleted) {
      repo.invalidateCaches();
    }
    return deleted;
  }

  // --- Custom Roles ---

  public listCustomRoles(orgId: string): OrgCustomRoleRecord[] {
    const rows = toPlainArray(
      this.db.raw
        .prepare(
          `SELECT * FROM org_custom_roles
           WHERE org_id = ?
           ORDER BY created_at ASC`,
        )
        .all(orgId) as OrgCustomRoleRow[],
    );
    return rows.map(mapCustomRoleRow);
  }

  public getCustomRoleById(
    orgId: string,
    roleId: string,
  ): OrgCustomRoleRecord | null {
    const row = toPlainObject(
      this.db.raw
        .prepare(
          'SELECT * FROM org_custom_roles WHERE id = ? AND org_id = ? LIMIT 1',
        )
        .get(roleId, orgId) as OrgCustomRoleRow | undefined,
    );
    return row ? mapCustomRoleRow(row) : null;
  }

  public createCustomRole(input: {
    orgId: string;
    name: string;
    badge?: string;
    description?: string;
    permissions: readonly OrgPermission[];
    createdBy: string;
    now?: number;
  }): OrgCustomRoleRecord {
    const name = input.name.trim();
    if (!name || name.length > 40) {
      throw new OrgValidationError('角色名称长度需在 1–40 个字符之间');
    }
    const existingCount = this.db.raw
      .prepare('SELECT COUNT(*) AS cnt FROM org_custom_roles WHERE org_id = ?')
      .get(input.orgId) as { cnt?: number } | undefined;
    if (Number(existingCount?.cnt ?? 0) >= 30) {
      throw new OrgValidationError('单个团队最多创建 30 个自定义角色模板');
    }
    const perms = sanitizeOrgPermissions(input.permissions);
    const id = `orole_${randomHex(6)}`;
    const now = input.now ?? Date.now();
    this.db.raw
      .prepare(
        `INSERT INTO org_custom_roles (
          id, org_id, name, badge, description, permissions_json,
          created_by, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.orgId,
        name,
        (input.badge ?? '').trim().slice(0, 60),
        (input.description ?? '').trim().slice(0, 200),
        JSON.stringify(perms),
        input.createdBy,
        now,
        now,
      );
    return this.getCustomRoleById(input.orgId, id)!;
  }

  public updateCustomRole(input: {
    orgId: string;
    roleId: string;
    name?: string;
    badge?: string;
    description?: string;
    permissions?: readonly OrgPermission[];
    repo: FlashRepository;
    now?: number;
  }): OrgCustomRoleRecord {
    const existing = this.getCustomRoleById(input.orgId, input.roleId);
    if (!existing) {
      throw new OrgNotFoundError('自定义角色不存在');
    }
    const nextName =
      input.name !== undefined ? input.name.trim() : existing.name;
    if (!nextName || nextName.length > 40) {
      throw new OrgValidationError('角色名称长度需在 1–40 个字符之间');
    }
    const nextBadge =
      input.badge !== undefined
        ? input.badge.trim().slice(0, 60)
        : existing.badge;
    const nextDesc =
      input.description !== undefined
        ? input.description.trim().slice(0, 200)
        : existing.description;
    const nextPerms =
      input.permissions !== undefined
        ? sanitizeOrgPermissions(input.permissions)
        : existing.permissions;
    const nextBaseRole = deriveBaseOrgRoleFromPermissions(nextPerms);
    const now = input.now ?? Date.now();
    let shouldInvalidateKeys = false;

    this.db.withSavepoint('sp_update_org_custom_role', () => {
      // Prevent demoting the last active owner if they are bound to this custom role
      if (existing.baseRole === 'owner' && nextBaseRole !== 'owner') {
        const affectedOwners = toPlainArray(
          this.db.raw
            .prepare(
              `SELECT user_id FROM org_memberships
               WHERE org_id = ? AND custom_role_id = ? AND role = 'owner' AND status = 'active'`,
            )
            .all(input.orgId, input.roleId) as Array<{ user_id: string }>,
        );
        if (affectedOwners.length > 0) {
          const totalOwners = this.countActiveOwners(input.orgId);
          if (totalOwners <= affectedOwners.length) {
            throw new OrgConflictError(
              '该角色绑定了团队仅剩的管理员，修改权限会导致团队失去管理员',
            );
          }
        }
      }

      this.db.raw
        .prepare(
          `UPDATE org_custom_roles
           SET name = ?, badge = ?, description = ?, permissions_json = ?, updated_at = ?
           WHERE id = ? AND org_id = ?`,
        )
        .run(
          nextName,
          nextBadge,
          nextDesc,
          JSON.stringify(nextPerms),
          now,
          input.roleId,
          input.orgId,
        );

      // Sync active members currently linked to this custom role
      this.db.raw
        .prepare(
          `UPDATE org_memberships
           SET role = ?, custom_role_name = ?, custom_role_badge = ?,
               permissions_json = ?, updated_at = ?
           WHERE org_id = ? AND custom_role_id = ? AND status = 'active'`,
        )
        .run(
          nextBaseRole,
          nextName,
          nextBadge || null,
          JSON.stringify(nextPerms),
          now,
          input.orgId,
          input.roleId,
        );

      if (nextBaseRole === 'viewer') {
        this.db.raw
          .prepare(
            `UPDATE api_keys
             SET enabled = 0
             WHERE org_id = ? AND owner_user_id IN (
               SELECT user_id FROM org_memberships
               WHERE org_id = ? AND custom_role_id = ? AND status = 'active'
             )`,
          )
          .run(input.orgId, input.orgId, input.roleId);
        shouldInvalidateKeys = true;
      }
    });

    if (shouldInvalidateKeys) {
      input.repo.invalidateCaches();
    }
    return this.getCustomRoleById(input.orgId, input.roleId)!;
  }

  public deleteCustomRole(orgId: string, roleId: string): boolean {
    let deleted = false;
    this.db.withSavepoint('sp_delete_org_custom_role', () => {
      const result = this.db.raw
        .prepare('DELETE FROM org_custom_roles WHERE id = ? AND org_id = ?')
        .run(roleId, orgId);
      if (Number(result.changes) > 0) {
        deleted = true;
        // Detach custom_role_id from members while preserving their inline custom name & permissions
        this.db.raw
          .prepare(
            `UPDATE org_memberships
             SET custom_role_id = NULL
             WHERE org_id = ? AND custom_role_id = ?`,
          )
          .run(orgId, roleId);
      }
    });
    return deleted;
  }
}
