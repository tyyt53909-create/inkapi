import {
  OrgNotFoundError,
  getBeijingMonthKey,
  getBeijingMonthRangeMs,
  type OrgBillingOverview,
  type OrgBucketScopeType,
  type OrgBudgetAlertRecord,
  type OrgMemberBillingItem,
  type OrgModelBillingItem,
  type OrgProjectBillingItem,
  type OrgRole,
  type OrgUsageBucketRecord,
} from '../core/orgs/types.js';
import { computeSampleCost } from '../core/pricing.js';
import { randomHex } from './crypto.js';
import { getOrgRepository } from './org-repo.js';
import { toMicroCnyInt } from './repositories/helpers.js';
import { toPlainArray, toPlainObject, type FlashDatabase } from './sqlite.js';

interface BucketRow extends Record<string, unknown> {
  org_id: string;
  month_key: string;
  scope_type: string;
  scope_id: string;
  spent_micro_cny: number;
  byok_spent_micro_cny: number;
  request_count: number;
}

interface AlertRow extends Record<string, unknown> {
  id: string;
  org_id: string;
  month_key: string;
  scope_type: string;
  scope_id: string;
  threshold_pct: number;
  spent_micro_cny: number;
  budget_micro_cny: number;
  created_at: number;
}

export interface CachedBucketTotals {
  spentMicroCny: number;
  byokSpentMicroCny: number;
  requestCount: number;
}

const billingRepoByDb = new WeakMap<FlashDatabase, OrgBillingRepository>();

export function getOrgBillingRepository(
  db: FlashDatabase,
): OrgBillingRepository {
  let repo = billingRepoByDb.get(db);
  if (!repo) {
    repo = new OrgBillingRepository(db);
    billingRepoByDb.set(db, repo);
  }
  return repo;
}

export class OrgBillingRepository {
  private readonly bucketHotCache = new Map<string, CachedBucketTotals>();
  private stmtSelectBucket: ReturnType<FlashDatabase['raw']['prepare']> | null =
    null;
  private stmtUpsertBucket: ReturnType<FlashDatabase['raw']['prepare']> | null =
    null;
  private stmtInsertAlert: ReturnType<FlashDatabase['raw']['prepare']> | null =
    null;

  constructor(private readonly db: FlashDatabase) {
    this.db.registerGroupCommitRollbackHandler(() => {
      this.bucketHotCache.clear();
    });
  }

  private cacheKey(
    orgId: string,
    monthKey: string,
    scopeType: OrgBucketScopeType,
    scopeId: string,
  ): string {
    return `${orgId}|${monthKey}|${scopeType}|${scopeId}`;
  }

  public invalidateCacheForOrg(orgId?: string): void {
    if (!orgId) {
      this.bucketHotCache.clear();
      return;
    }
    const prefix = `${orgId}|`;
    for (const k of this.bucketHotCache.keys()) {
      if (k.startsWith(prefix)) {
        this.bucketHotCache.delete(k);
      }
    }
  }

  /**
   * O(1) hot-cache / primary-key lookup for a monthly bucket.
   * NEVER scans `request_logs`.
   */
  public getMonthlyBucket(
    orgId: string,
    monthKey: string,
    scopeType: OrgBucketScopeType,
    scopeId: string,
  ): CachedBucketTotals {
    const key = this.cacheKey(orgId, monthKey, scopeType, scopeId);
    const cached = this.bucketHotCache.get(key);
    if (cached) return cached;

    if (!this.stmtSelectBucket) {
      this.stmtSelectBucket = this.db.raw.prepare(
        `SELECT spent_micro_cny, byok_spent_micro_cny, request_count
         FROM org_usage_buckets
         WHERE org_id = ? AND month_key = ? AND scope_type = ? AND scope_id = ?
         LIMIT 1`,
      );
    }
    const row = toPlainObject(
      this.stmtSelectBucket.get(orgId, monthKey, scopeType, scopeId) as
        | {
            spent_micro_cny: number;
            byok_spent_micro_cny: number;
            request_count: number;
          }
        | undefined,
    );
    const entry: CachedBucketTotals = {
      spentMicroCny: Math.trunc(Number(row?.spent_micro_cny ?? 0)),
      byokSpentMicroCny: Math.trunc(Number(row?.byok_spent_micro_cny ?? 0)),
      requestCount: Math.trunc(Number(row?.request_count ?? 0)),
    };
    if (this.bucketHotCache.size >= 4096) {
      const oldest = this.bucketHotCache.keys().next().value;
      if (oldest !== undefined) this.bucketHotCache.delete(oldest);
    }
    this.bucketHotCache.set(key, entry);
    return entry;
  }

  /**
   * Atomically increments `org_usage_buckets` (org + member + optional project)
   * inside the caller's active SQLite savepoint, and records 80%/90% threshold alerts.
   */
  public recordUsageInSavepoint(params: {
    orgId: string;
    monthKey: string;
    userId: string | null;
    projectId: string | null;
    platformCostMicro: number;
    byokCostMicro: number;
    requestCountDelta?: number;
    alertThresholds: readonly number[];
    orgMonthlyBudgetMicroCny: number | null;
    memberMonthlyBudgetMicroCny: number | null;
    projectMonthlyBudgetMicroCny: number | null;
    now: number;
  }): OrgBudgetAlertRecord[] {
    const safePlatform = Math.max(0, Math.trunc(params.platformCostMicro));
    const safeByok = Math.max(0, Math.trunc(params.byokCostMicro));
    const reqDelta = Math.max(0, Math.trunc(params.requestCountDelta ?? 1));

    if (!this.stmtUpsertBucket) {
      this.stmtUpsertBucket = this.db.raw.prepare(
        `INSERT INTO org_usage_buckets (
          org_id, month_key, scope_type, scope_id,
          spent_micro_cny, byok_spent_micro_cny, request_count
        ) VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(org_id, month_key, scope_type, scope_id) DO UPDATE SET
          spent_micro_cny = spent_micro_cny + excluded.spent_micro_cny,
          byok_spent_micro_cny = byok_spent_micro_cny + excluded.byok_spent_micro_cny,
          request_count = request_count + excluded.request_count`,
      );
    }
    if (!this.stmtInsertAlert) {
      this.stmtInsertAlert = this.db.raw.prepare(
        `INSERT OR IGNORE INTO org_budget_alerts (
          id, org_id, month_key, scope_type, scope_id,
          threshold_pct, spent_micro_cny, budget_micro_cny, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
    }

    const triggeredAlerts: OrgBudgetAlertRecord[] = [];
    const scopes: Array<{
      scopeType: OrgBucketScopeType;
      scopeId: string;
      budgetMicro: number | null;
    }> = [
      {
        scopeType: 'org',
        scopeId: params.orgId,
        budgetMicro: params.orgMonthlyBudgetMicroCny,
      },
    ];
    if (params.userId) {
      scopes.push({
        scopeType: 'member',
        scopeId: params.userId,
        budgetMicro: params.memberMonthlyBudgetMicroCny,
      });
    }
    if (params.projectId) {
      scopes.push({
        scopeType: 'project',
        scopeId: params.projectId,
        budgetMicro: params.projectMonthlyBudgetMicroCny,
      });
    }

    for (const scope of scopes) {
      const prev = this.getMonthlyBucket(
        params.orgId,
        params.monthKey,
        scope.scopeType,
        scope.scopeId,
      );
      this.stmtUpsertBucket.run(
        params.orgId,
        params.monthKey,
        scope.scopeType,
        scope.scopeId,
        safePlatform,
        safeByok,
        reqDelta,
      );
      const nextTotals: CachedBucketTotals = {
        spentMicroCny: prev.spentMicroCny + safePlatform,
        byokSpentMicroCny: prev.byokSpentMicroCny + safeByok,
        requestCount: prev.requestCount + reqDelta,
      };
      this.bucketHotCache.set(
        this.cacheKey(
          params.orgId,
          params.monthKey,
          scope.scopeType,
          scope.scopeId,
        ),
        nextTotals,
      );

      if (
        scope.budgetMicro !== null &&
        scope.budgetMicro > 0 &&
        params.alertThresholds.length > 0
      ) {
        const trackedSpent =
          nextTotals.spentMicroCny + nextTotals.byokSpentMicroCny;
        const pct = (trackedSpent * 100) / scope.budgetMicro;
        for (const threshold of params.alertThresholds) {
          if (pct >= threshold) {
            const alertId = `oal_${randomHex(6)}`;
            const res = this.stmtInsertAlert.run(
              alertId,
              params.orgId,
              params.monthKey,
              scope.scopeType,
              scope.scopeId,
              threshold,
              trackedSpent,
              scope.budgetMicro,
              params.now,
            );
            if (Number(res.changes) > 0) {
              triggeredAlerts.push({
                id: alertId,
                orgId: params.orgId,
                monthKey: params.monthKey,
                scopeType: scope.scopeType,
                scopeId: scope.scopeId,
                thresholdPct: threshold,
                spentMicroCny: trackedSpent,
                budgetMicroCny: scope.budgetMicro,
                createdAt: params.now,
              });
            }
          }
        }
      }
    }

    return triggeredAlerts;
  }

  /**
   * Atomically refunds an org-wallet charge inside the caller's active SQLite savepoint:
   * credits `organizations.wallet_balance_micro_cny`, decrements `used_micro_cny`,
   * reverses `org_usage_buckets` across org / member / project (>= 0), and invalidates hot cache.
   */
  public refundOrgComplaintChargeInSavepoint(params: {
    orgId: string;
    monthKey: string;
    userId: string | null;
    projectId: string | null;
    refundMicroCny: number;
    now: number;
  }): void {
    const safeRefund = Math.max(0, Math.trunc(params.refundMicroCny));
    if (!params.orgId || safeRefund <= 0) return;

    this.db.raw
      .prepare(
        `UPDATE organizations
         SET wallet_balance_micro_cny = wallet_balance_micro_cny + ?,
             used_micro_cny = MAX(0, used_micro_cny - ?),
             updated_at = ?
         WHERE id = ?`,
      )
      .run(safeRefund, safeRefund, params.now, params.orgId);

    if (!params.monthKey) {
      this.invalidateCacheForOrg(params.orgId);
      return;
    }

    const scopes: Array<{ scopeType: OrgBucketScopeType; scopeId: string }> = [
      { scopeType: 'org', scopeId: params.orgId },
    ];
    if (params.userId) {
      scopes.push({ scopeType: 'member', scopeId: params.userId });
    }
    if (params.projectId) {
      scopes.push({ scopeType: 'project', scopeId: params.projectId });
    }

    const stmt = this.db.raw.prepare(
      `UPDATE org_usage_buckets
       SET spent_micro_cny = MAX(0, spent_micro_cny - ?)
       WHERE org_id = ? AND month_key = ? AND scope_type = ? AND scope_id = ?`,
    );
    for (const scope of scopes) {
      stmt.run(
        safeRefund,
        params.orgId,
        params.monthKey,
        scope.scopeType,
        scope.scopeId,
      );
    }
    this.invalidateCacheForOrg(params.orgId);
  }

  public creditOrgCompensationInSavepoint(
    orgId: string,
    compensationMicroCny: number,
    now: number,
  ): void {
    const safeMicro = Math.max(0, Math.trunc(compensationMicroCny));
    if (!orgId || safeMicro <= 0) return;
    this.db.raw
      .prepare(
        `UPDATE organizations
         SET wallet_balance_micro_cny = wallet_balance_micro_cny + ?,
             updated_at = ?
         WHERE id = ?`,
      )
      .run(safeMicro, now, orgId);
  }

  public listMonthBuckets(
    orgId: string,
    monthKey: string,
  ): OrgUsageBucketRecord[] {
    const rows = toPlainArray(
      this.db.raw
        .prepare(
          `SELECT * FROM org_usage_buckets
           WHERE org_id = ? AND month_key = ?`,
        )
        .all(orgId, monthKey) as BucketRow[],
    );
    return rows.map((r) => ({
      orgId: String(r.org_id),
      monthKey: String(r.month_key),
      scopeType: r.scope_type as OrgBucketScopeType,
      scopeId: String(r.scope_id),
      spentMicroCny: Math.trunc(Number(r.spent_micro_cny ?? 0)),
      byokSpentMicroCny: Math.trunc(Number(r.byok_spent_micro_cny ?? 0)),
      requestCount: Math.trunc(Number(r.request_count ?? 0)),
    }));
  }

  public listMonthAlerts(
    orgId: string,
    monthKey: string,
    restrictToUserId?: string | null,
  ): OrgBudgetAlertRecord[] {
    const rows = restrictToUserId
      ? toPlainArray(
          this.db.raw
            .prepare(
              `SELECT * FROM org_budget_alerts
               WHERE org_id = ? AND month_key = ?
                 AND scope_type = 'member' AND scope_id = ?
               ORDER BY created_at DESC`,
            )
            .all(orgId, monthKey, restrictToUserId) as AlertRow[],
        )
      : toPlainArray(
          this.db.raw
            .prepare(
              `SELECT * FROM org_budget_alerts
               WHERE org_id = ? AND month_key = ?
               ORDER BY created_at DESC`,
            )
            .all(orgId, monthKey) as AlertRow[],
        );
    return rows.map((r) => ({
      id: String(r.id),
      orgId: String(r.org_id),
      monthKey: String(r.month_key),
      scopeType: r.scope_type as OrgBucketScopeType,
      scopeId: String(r.scope_id),
      thresholdPct: Math.trunc(Number(r.threshold_pct ?? 0)),
      spentMicroCny: Math.trunc(Number(r.spent_micro_cny ?? 0)),
      budgetMicroCny: Math.trunc(Number(r.budget_micro_cny ?? 0)),
      createdAt: Number(r.created_at),
    }));
  }

  public getOrgBillingOverview(params: {
    orgId: string;
    monthKey?: string;
    viewerRole: OrgRole;
    viewerUserId: string;
    canViewAllBilling?: boolean;
    now?: number;
  }): OrgBillingOverview {
    const now = params.now ?? Date.now();
    const monthKey = params.monthKey?.trim() || getBeijingMonthKey(now);
    const { startMs, endMs } = getBeijingMonthRangeMs(monthKey);
    const orgRepo = getOrgRepository(this.db);
    const org = orgRepo.getOrgById(params.orgId);
    if (!org) throw new OrgNotFoundError('团队空间不存在');

    const scopedToSelf =
      params.canViewAllBilling !== undefined
        ? !params.canViewAllBilling
        : params.viewerRole === 'member';
    const restrictUserId = scopedToSelf ? params.viewerUserId : null;

    const buckets = this.listMonthBuckets(org.id, monthKey);
    const orgBucket = buckets.find(
      (b) => b.scopeType === 'org' && b.scopeId === org.id,
    );
    const memberBuckets = new Map<string, OrgUsageBucketRecord>();
    const projectBuckets = new Map<string, OrgUsageBucketRecord>();
    for (const b of buckets) {
      if (b.scopeType === 'member') memberBuckets.set(b.scopeId, b);
      if (b.scopeType === 'project') projectBuckets.set(b.scopeId, b);
    }

    const members = orgRepo.listMembers(org.id, {
      restrictToUserId: restrictUserId,
      now,
    });
    const byMember: OrgMemberBillingItem[] = members.map((m) => {
      const b = memberBuckets.get(m.userId);
      const spent = b?.spentMicroCny ?? 0;
      const byokSpent = b?.byokSpentMicroCny ?? 0;
      const tracked = spent + byokSpent;
      return {
        userId: m.userId,
        username: m.username,
        displayName: m.displayName,
        role: m.role,
        customRoleName: m.customRoleName,
        monthlyBudgetMicroCny: m.monthlyBudgetMicroCny,
        spentMicroCny: spent,
        byokSpentMicroCny: byokSpent,
        requestCount: b?.requestCount ?? 0,
        budgetUtilizationPct:
          m.monthlyBudgetMicroCny && m.monthlyBudgetMicroCny > 0
            ? Math.round((tracked / m.monthlyBudgetMicroCny) * 1000) / 10
            : null,
      };
    });

    const projects = scopedToSelf ? [] : orgRepo.listProjects(org.id, now);
    const byProject: OrgProjectBillingItem[] = projects.map((p) => {
      const b = projectBuckets.get(p.id);
      const spent = b?.spentMicroCny ?? 0;
      const byokSpent = b?.byokSpentMicroCny ?? 0;
      const tracked = spent + byokSpent;
      return {
        projectId: p.id,
        projectName: p.name,
        status: p.status,
        monthlyBudgetMicroCny: p.monthlyBudgetMicroCny,
        spentMicroCny: spent,
        byokSpentMicroCny: byokSpent,
        requestCount: b?.requestCount ?? 0,
        budgetUtilizationPct:
          p.monthlyBudgetMicroCny && p.monthlyBudgetMicroCny > 0
            ? Math.round((tracked / p.monthlyBudgetMicroCny) * 1000) / 10
            : null,
      };
    });

    // Aggregate model/channel breakdown + cache savings + BPE savings for the requested month
    const modelRows = toPlainArray(
      (restrictUserId
        ? this.db.raw
            .prepare(
              `SELECT
                 l.request_model,
                 l.byok_channel_id,
                 bc.name AS byok_channel_name,
                 COUNT(*) AS request_count,
                 COALESCE(SUM(l.input_tokens), 0) AS input_tokens,
                 COALESCE(SUM(l.cache_read_tokens), 0) AS cache_read_tokens,
                 COALESCE(SUM(l.output_tokens), 0) AS output_tokens,
                 COALESCE(SUM(l.cost_cny), 0) AS cost_cny,
                 COALESCE(SUM(CASE
                   WHEN l.usage_audit_status IN ('clamped_drift', 'inflation_flagged')
                     AND l.platform_output_tokens > 0
                     AND l.output_tokens > l.platform_output_tokens
                   THEN l.output_tokens - l.platform_output_tokens
                   ELSE 0
                 END), 0) AS bpe_clamped_tokens
               FROM request_logs l
               LEFT JOIN api_keys k ON k.id = l.api_key_id
               LEFT JOIN org_byok_channels bc ON bc.id = l.byok_channel_id AND bc.org_id = l.org_id
               WHERE l.org_id = ?
                 AND l.created_at >= ? AND l.created_at < ?
                 AND k.owner_user_id = ?
                 AND l.outcome IN ('success', 'failover_success', 'client_aborted', 'stream_interrupted')
               GROUP BY l.request_model, l.byok_channel_id`,
            )
            .all(org.id, startMs, endMs, restrictUserId)
        : this.db.raw
            .prepare(
              `SELECT
                 l.request_model,
                 l.byok_channel_id,
                 bc.name AS byok_channel_name,
                 COUNT(*) AS request_count,
                 COALESCE(SUM(l.input_tokens), 0) AS input_tokens,
                 COALESCE(SUM(l.cache_read_tokens), 0) AS cache_read_tokens,
                 COALESCE(SUM(l.output_tokens), 0) AS output_tokens,
                 COALESCE(SUM(l.cost_cny), 0) AS cost_cny,
                 COALESCE(SUM(CASE
                   WHEN l.usage_audit_status IN ('clamped_drift', 'inflation_flagged')
                     AND l.platform_output_tokens > 0
                     AND l.output_tokens > l.platform_output_tokens
                   THEN l.output_tokens - l.platform_output_tokens
                   ELSE 0
                 END), 0) AS bpe_clamped_tokens
               FROM request_logs l
               LEFT JOIN org_byok_channels bc ON bc.id = l.byok_channel_id AND bc.org_id = l.org_id
               WHERE l.org_id = ?
                 AND l.created_at >= ? AND l.created_at < ?
                 AND l.outcome IN ('success', 'failover_success', 'client_aborted', 'stream_interrupted')
               GROUP BY l.request_model, l.byok_channel_id`,
            )
            .all(org.id, startMs, endMs)) as Array<{
        request_model: string;
        byok_channel_id: string | null;
        byok_channel_name: string | null;
        request_count: number;
        input_tokens: number;
        cache_read_tokens: number;
        output_tokens: number;
        cost_cny: number;
        bpe_clamped_tokens: number;
      }>,
    );

    const modelPricing = this.db.getSystemSettingsReadonly().modelPricing;
    let totalCacheReadTokens = 0;
    let estimatedCacheSavedMicroCny = 0;
    let totalBpeClampedTokens = 0;
    let byokRequestCount = 0;
    let totalLogRequests = 0;

    const byModel: OrgModelBillingItem[] = modelRows.map((r) => {
      const reqCount = Math.trunc(Number(r.request_count ?? 0));
      const cacheRead = Math.trunc(Number(r.cache_read_tokens ?? 0));
      const isByok = Boolean(r.byok_channel_id);
      totalLogRequests += reqCount;
      if (isByok) byokRequestCount += reqCount;
      totalCacheReadTokens += cacheRead;
      totalBpeClampedTokens += Math.trunc(Number(r.bpe_clamped_tokens ?? 0));

      if (cacheRead > 0) {
        const noCacheCost = computeSampleCost(
          {
            createdAt: startMs,
            inputTokens: cacheRead,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
            outputTokens: 0,
            tier: 2,
            sourceType: 'official_payg',
            requestModel: r.request_model,
            upstreamModel: r.request_model,
          },
          modelPricing,
        );
        const withCacheCost = computeSampleCost(
          {
            createdAt: startMs,
            inputTokens: cacheRead,
            cacheReadTokens: cacheRead,
            cacheWriteTokens: 0,
            outputTokens: 0,
            tier: 2,
            sourceType: 'official_payg',
            requestModel: r.request_model,
            upstreamModel: r.request_model,
          },
          modelPricing,
        );
        const savedMicro = Math.max(
          0,
          toMicroCnyInt(noCacheCost.estimatedPaygCostCny) -
            toMicroCnyInt(withCacheCost.estimatedPaygCostCny),
        );
        estimatedCacheSavedMicroCny += savedMicro;
      }

      return {
        model: String(r.request_model),
        channelType: isByok ? 'byok' : 'platform',
        byokChannelId: r.byok_channel_id ? String(r.byok_channel_id) : null,
        byokChannelName: r.byok_channel_name
          ? String(r.byok_channel_name)
          : null,
        requestCount: reqCount,
        inputTokens: Math.trunc(Number(r.input_tokens ?? 0)),
        cacheReadTokens: cacheRead,
        outputTokens: Math.trunc(Number(r.output_tokens ?? 0)),
        platformSpentMicroCny: toMicroCnyInt(Number(r.cost_cny ?? 0)),
      };
    });

    const selfBucket = scopedToSelf
      ? memberBuckets.get(params.viewerUserId)
      : orgBucket;
    const summarySpent = selfBucket?.spentMicroCny ?? 0;
    const summaryByokSpent = selfBucket?.byokSpentMicroCny ?? 0;
    const summaryReqCount = selfBucket?.requestCount ?? totalLogRequests;
    const summaryBudget = scopedToSelf
      ? (byMember[0]?.monthlyBudgetMicroCny ?? null)
      : org.monthlyBudgetMicroCny;
    const remainingMicro =
      summaryBudget !== null
        ? Math.max(0, summaryBudget - summarySpent - summaryByokSpent)
        : null;

    const activeMembersCount = byMember.filter(
      (m) => m.requestCount > 0 || m.spentMicroCny > 0 || m.byokSpentMicroCny > 0,
    ).length;

    return {
      orgId: org.id,
      orgName: org.name,
      orgSlug: org.slug,
      monthKey,
      viewerRole: params.viewerRole,
      scopedToSelf,
      walletBalanceMicroCny: scopedToSelf
        ? (null as unknown as number)
        : org.walletBalanceMicroCny,
      orgMonthlyBudgetMicroCny: summaryBudget,
      orgMonthSpentMicroCny: summarySpent,
      orgMonthByokSpentMicroCny: summaryByokSpent,
      orgMonthRemainingMicroCny: remainingMicro,
      orgMonthRequestCount: summaryReqCount,
      byokRequestCount,
      byokRequestSharePct:
        totalLogRequests > 0
          ? Math.round((byokRequestCount / totalLogRequests) * 1000) / 10
          : 0,
      activeMembersCount,
      cacheReadTokens: totalCacheReadTokens,
      estimatedCacheSavedMicroCny,
      bpeClampedTokens: totalBpeClampedTokens,
      alerts: this.listMonthAlerts(org.id, monthKey, restrictUserId),
      byMember,
      byProject,
      byModel,
    };
  }
}
