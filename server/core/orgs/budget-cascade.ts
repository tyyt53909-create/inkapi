import { getOrgBillingRepository } from '../../db/org-billing-repo.js';
import { getOrgRepository } from '../../db/org-repo.js';
import type { ApiKeyRecord } from '../../db/repositories/types.js';
import type { FlashDatabase } from '../../db/sqlite.js';
import type { RuntimeState } from '../runtime-state.js';
import {
  getBeijingMonthKey,
  type OrgByokStrategy,
  type OrgSettlementContext,
} from './types.js';

interface OrgCascadeLeaseEntry {
  id: string;
  orgId: string;
  projectId: string | null;
  userId: string | null;
  costMicro: number;
  timer: ReturnType<typeof setTimeout>;
}

const DEFAULT_ORG_LEASE_TTL_MS = 11 * 60_000;

/**
 * In-memory atomic reservation store for the 3-layer org budget hierarchy:
 *   Org -> Project (optional) -> Member
 * Uses a fixed parent -> child acquisition order so concurrent requests
 * never deadlock or overdraw any layer.
 */
export class OrgCascadeLeaseManager {
  private seq = 0;
  private readonly leases = new Map<string, OrgCascadeLeaseEntry>();
  private readonly pendingByOrg = new Map<string, number>();
  private readonly pendingByProject = new Map<string, number>();
  private readonly pendingByMember = new Map<string, number>();

  private memberKey(orgId: string, userId: string): string {
    return `${orgId}|${userId}`;
  }

  private projectKey(orgId: string, projectId: string): string {
    return `${orgId}|${projectId}`;
  }

  public getOrgPendingMicro(orgId: string): number {
    return this.pendingByOrg.get(orgId) ?? 0;
  }

  public getProjectPendingMicro(orgId: string, projectId: string): number {
    return this.pendingByProject.get(this.projectKey(orgId, projectId)) ?? 0;
  }

  public getMemberPendingMicro(orgId: string, userId: string): number {
    return this.pendingByMember.get(this.memberKey(orgId, userId)) ?? 0;
  }

  public getActiveLeaseCount(): number {
    return this.leases.size;
  }

  private addPending(
    map: Map<string, number>,
    key: string,
    deltaMicro: number,
  ): void {
    const next = (map.get(key) ?? 0) + deltaMicro;
    if (next <= 0) {
      map.delete(key);
    } else {
      map.set(key, next);
    }
  }

  private armTimer(leaseId: string, ttlMs: number): ReturnType<typeof setTimeout> {
    const timer = setTimeout(() => {
      this.release(leaseId);
    }, Math.max(5_000, Math.round(ttlMs)));
    timer.unref?.();
    return timer;
  }

  public reserve(params: {
    orgId: string;
    projectId: string | null;
    userId: string | null;
    costMicro: number;
    ttlMs?: number;
  }): string {
    const safeMicro = Math.round(params.costMicro);
    if (!params.orgId || !Number.isFinite(safeMicro) || safeMicro <= 0) {
      return '';
    }
    this.seq += 1;
    const id = `orgres_${Date.now()}_${this.seq}`;
    // Fixed parent -> child reservation order: Org -> Project -> Member
    this.addPending(this.pendingByOrg, params.orgId, safeMicro);
    if (params.projectId) {
      this.addPending(
        this.pendingByProject,
        this.projectKey(params.orgId, params.projectId),
        safeMicro,
      );
    }
    if (params.userId) {
      this.addPending(
        this.pendingByMember,
        this.memberKey(params.orgId, params.userId),
        safeMicro,
      );
    }
    const timer = this.armTimer(id, params.ttlMs ?? DEFAULT_ORG_LEASE_TTL_MS);
    this.leases.set(id, {
      id,
      orgId: params.orgId,
      projectId: params.projectId,
      userId: params.userId,
      costMicro: safeMicro,
      timer,
    });
    return id;
  }

  public extend(
    leaseId: string,
    deltaMicro: number,
    ttlMs = DEFAULT_ORG_LEASE_TTL_MS,
  ): boolean {
    if (!leaseId) return false;
    const entry = this.leases.get(leaseId);
    if (!entry) return false;
    const safeDelta = Math.round(deltaMicro);
    if (!Number.isFinite(safeDelta) || safeDelta <= 0) return true;

    entry.costMicro += safeDelta;
    this.addPending(this.pendingByOrg, entry.orgId, safeDelta);
    if (entry.projectId) {
      this.addPending(
        this.pendingByProject,
        this.projectKey(entry.orgId, entry.projectId),
        safeDelta,
      );
    }
    if (entry.userId) {
      this.addPending(
        this.pendingByMember,
        this.memberKey(entry.orgId, entry.userId),
        safeDelta,
      );
    }
    clearTimeout(entry.timer);
    entry.timer = this.armTimer(leaseId, ttlMs);
    return true;
  }

  public release(leaseId: string | null | undefined): void {
    if (!leaseId) return;
    const entry = this.leases.get(leaseId);
    if (!entry) return;
    this.leases.delete(leaseId);
    clearTimeout(entry.timer);
    this.addPending(this.pendingByOrg, entry.orgId, -entry.costMicro);
    if (entry.projectId) {
      this.addPending(
        this.pendingByProject,
        this.projectKey(entry.orgId, entry.projectId),
        -entry.costMicro,
      );
    }
    if (entry.userId) {
      this.addPending(
        this.pendingByMember,
        this.memberKey(entry.orgId, entry.userId),
        -entry.costMicro,
      );
    }
  }

  public close(): void {
    for (const entry of this.leases.values()) {
      clearTimeout(entry.timer);
    }
    this.leases.clear();
    this.pendingByOrg.clear();
    this.pendingByProject.clear();
    this.pendingByMember.clear();
  }
}

const leaseManagersByRuntime = new WeakMap<
  RuntimeState,
  OrgCascadeLeaseManager
>();

export function getOrgCascadeLeaseManager(
  runtime: RuntimeState,
): OrgCascadeLeaseManager {
  let mgr = leaseManagersByRuntime.get(runtime);
  if (!mgr) {
    mgr = new OrgCascadeLeaseManager();
    leaseManagersByRuntime.set(runtime, mgr);
  }
  return mgr;
}

export function closeOrgCascadeLeaseManager(runtime: RuntimeState): void {
  const mgr = leaseManagersByRuntime.get(runtime);
  if (mgr) {
    mgr.close();
    leaseManagersByRuntime.delete(runtime);
  }
}

// Per-request settlement context map (mirrors dual-track-billing.ts pattern)
const orgSettlementContexts = new Map<string, OrgSettlementContext>();
const orgLeaseIdByRequest = new Map<string, { runtime: RuntimeState; leaseId: string }>();

export function registerOrgSettlementContext(
  requestId: string,
  ctx: OrgSettlementContext,
): void {
  if (!requestId) return;
  orgSettlementContexts.set(requestId, ctx);
}

export function consumeOrgSettlementContext(
  requestId: string,
): OrgSettlementContext | null {
  if (!requestId) return null;
  const ctx = orgSettlementContexts.get(requestId) ?? null;
  if (ctx) {
    orgSettlementContexts.delete(requestId);
  }
  return ctx;
}

export function clearOrgSettlementContext(requestId: string): void {
  if (!requestId) return;
  orgSettlementContexts.delete(requestId);
  const leaseBinding = orgLeaseIdByRequest.get(requestId);
  if (leaseBinding) {
    orgLeaseIdByRequest.delete(requestId);
    getOrgCascadeLeaseManager(leaseBinding.runtime).release(
      leaseBinding.leaseId,
    );
  }
}

export function attachOrgLeaseToRequest(
  requestId: string,
  runtime: RuntimeState,
  leaseId: string,
): void {
  if (!requestId || !leaseId) return;
  const existing = orgLeaseIdByRequest.get(requestId);
  if (existing && existing.leaseId !== leaseId) {
    getOrgCascadeLeaseManager(existing.runtime).release(existing.leaseId);
  }
  orgLeaseIdByRequest.set(requestId, { runtime, leaseId });
}

export interface OrgCascadeSnapshot {
  orgId: string;
  orgName: string;
  byokStrategy: OrgByokStrategy;
  alertThresholds: number[];
  orgWalletBalanceMicroCny: number;
  orgMonthlyBudgetMicroCny: number | null;
  orgProjectId: string | null;
  projectName: string | null;
  projectMonthlyBudgetMicroCny: number | null;
  ownerUserId: string | null;
  memberMonthlyBudgetMicroCny: number | null;
  orgPendingMicro: number;
  projectPendingMicro: number;
  memberPendingMicro: number;
  orgMonthSpentMicro: number;
  projectMonthSpentMicro: number;
  memberMonthSpentMicro: number;
  enforceWalletBalance: boolean;
  minRemainingMicro: number;
}

export type OrgCascadeResolveResult =
  | { ok: true; snapshot: OrgCascadeSnapshot }
  | { ok: false; status: 402 | 403 | 429; errorCode: string; message: string };

/**
 * Fixed parent -> child inspection of `Org -> Project -> Member` constraints.
 * Uses O(1) hot-cached `org_usage_buckets` (zero `request_logs` scans).
 */
export function inspectOrgCascadeSnapshot(params: {
  db: FlashDatabase;
  runtime: RuntimeState;
  apiKeyRecord: ApiKeyRecord;
  now?: number;
  waiveWalletBalance?: boolean;
}): OrgCascadeResolveResult {
  const orgId = params.apiKeyRecord.orgId?.trim();
  if (!orgId) {
    return {
      ok: false,
      status: 403,
      errorCode: 'permission_error',
      message: '未绑定团队空间',
    };
  }
  const now = params.now ?? Date.now();
  const monthKey = getBeijingMonthKey(now);
  const orgRepo = getOrgRepository(params.db);
  const billingRepo = getOrgBillingRepository(params.db);
  const leaseMgr = getOrgCascadeLeaseManager(params.runtime);

  // Layer 1 (Parent): Org status & wallet/monthly budget
  const org = orgRepo.getOrgById(orgId);
  if (!org || org.status !== 'active') {
    return {
      ok: false,
      status: 403,
      errorCode: 'org_suspended',
      message: '所属团队空间不存在或已停用，已暂停计费调用。',
    };
  }

  // Layer 2: Project (if bound to API key)
  let projectName: string | null = null;
  let projectMonthlyBudgetMicroCny: number | null = null;
  const orgProjectId = params.apiKeyRecord.orgProjectId?.trim() || null;
  if (orgProjectId) {
    const project = orgRepo.getProjectById(orgId, orgProjectId);
    if (!project || project.status !== 'active') {
      return {
        ok: false,
        status: 403,
        errorCode: 'org_project_inactive',
        message: '该子 Key 绑定的团队项目不存在或已归档。',
      };
    }
    projectName = project.name;
    projectMonthlyBudgetMicroCny = project.monthlyBudgetMicroCny;
  }

  // Layer 3: Member (if ownerUserId set on key)
  let memberMonthlyBudgetMicroCny: number | null = null;
  const ownerUserId = params.apiKeyRecord.ownerUserId?.trim() || null;
  if (ownerUserId) {
    const membership = orgRepo.getMembership(orgId, ownerUserId);
    if (!membership || membership.status !== 'active') {
      return {
        ok: false,
        status: 403,
        errorCode: 'org_membership_revoked',
        message: '该子 Key 所属成员已不再是当前团队有效成员。',
      };
    }
    if (membership.role === 'viewer') {
      return {
        ok: false,
        status: 403,
        errorCode: 'org_viewer_readonly',
        message: '只读财务（Viewer）角色无权发起模型代理调用。',
      };
    }
    memberMonthlyBudgetMicroCny = membership.monthlyBudgetMicroCny;
  }

  const orgPendingMicro = leaseMgr.getOrgPendingMicro(orgId);
  const projectPendingMicro = orgProjectId
    ? leaseMgr.getProjectPendingMicro(orgId, orgProjectId)
    : 0;
  const memberPendingMicro = ownerUserId
    ? leaseMgr.getMemberPendingMicro(orgId, ownerUserId)
    : 0;

  const orgBucket = billingRepo.getMonthlyBucket(orgId, monthKey, 'org', orgId);
  const orgMonthSpentMicro =
    orgBucket.spentMicroCny + orgBucket.byokSpentMicroCny;

  const projBucket = orgProjectId
    ? billingRepo.getMonthlyBucket(orgId, monthKey, 'project', orgProjectId)
    : null;
  const projectMonthSpentMicro = projBucket
    ? projBucket.spentMicroCny + projBucket.byokSpentMicroCny
    : 0;

  const memberBucket = ownerUserId
    ? billingRepo.getMonthlyBucket(orgId, monthKey, 'member', ownerUserId)
    : null;
  const memberMonthSpentMicro = memberBucket
    ? memberBucket.spentMicroCny + memberBucket.byokSpentMicroCny
    : 0;

  const enforceWalletBalance =
    org.byokStrategy !== 'byok_only' && params.waiveWalletBalance !== true;
  let minRemainingMicro = Number.POSITIVE_INFINITY;

  if (enforceWalletBalance) {
    minRemainingMicro = Math.min(
      minRemainingMicro,
      org.walletBalanceMicroCny - orgPendingMicro,
    );
  }
  if (org.monthlyBudgetMicroCny !== null) {
    minRemainingMicro = Math.min(
      minRemainingMicro,
      org.monthlyBudgetMicroCny - orgMonthSpentMicro - orgPendingMicro,
    );
  }
  if (projectMonthlyBudgetMicroCny !== null) {
    minRemainingMicro = Math.min(
      minRemainingMicro,
      projectMonthlyBudgetMicroCny - projectMonthSpentMicro - projectPendingMicro,
    );
  }
  if (memberMonthlyBudgetMicroCny !== null) {
    minRemainingMicro = Math.min(
      minRemainingMicro,
      memberMonthlyBudgetMicroCny - memberMonthSpentMicro - memberPendingMicro,
    );
  }

  return {
    ok: true,
    snapshot: {
      orgId,
      orgName: org.name,
      byokStrategy: org.byokStrategy,
      alertThresholds: org.alertThresholds,
      orgWalletBalanceMicroCny: org.walletBalanceMicroCny,
      orgMonthlyBudgetMicroCny: org.monthlyBudgetMicroCny,
      orgProjectId,
      projectName,
      projectMonthlyBudgetMicroCny,
      ownerUserId,
      memberMonthlyBudgetMicroCny,
      orgPendingMicro,
      projectPendingMicro,
      memberPendingMicro,
      orgMonthSpentMicro,
      projectMonthSpentMicro,
      memberMonthSpentMicro,
      enforceWalletBalance,
      minRemainingMicro,
    },
  };
}

export function waiveOrgWalletBalanceForByok(
  snap: OrgCascadeSnapshot,
): OrgCascadeSnapshot {
  if (!snap.enforceWalletBalance) return snap;
  let minRemainingMicro = Number.POSITIVE_INFINITY;
  if (snap.orgMonthlyBudgetMicroCny !== null) {
    minRemainingMicro = Math.min(
      minRemainingMicro,
      snap.orgMonthlyBudgetMicroCny -
        snap.orgMonthSpentMicro -
        snap.orgPendingMicro,
    );
  }
  if (snap.projectMonthlyBudgetMicroCny !== null && snap.orgProjectId) {
    minRemainingMicro = Math.min(
      minRemainingMicro,
      snap.projectMonthlyBudgetMicroCny -
        snap.projectMonthSpentMicro -
        snap.projectPendingMicro,
    );
  }
  if (snap.memberMonthlyBudgetMicroCny !== null && snap.ownerUserId) {
    minRemainingMicro = Math.min(
      minRemainingMicro,
      snap.memberMonthlyBudgetMicroCny -
        snap.memberMonthSpentMicro -
        snap.memberPendingMicro,
    );
  }
  return {
    ...snap,
    enforceWalletBalance: false,
    minRemainingMicro,
  };
}

/**
 * Checks `Org -> Project -> Member` in strict parent -> child order against `requiredMicro`.
 */
export function checkOrgCascadeAdmission(
  snap: OrgCascadeSnapshot,
  reserveCostMicro: number,
  minGuaranteedInputMicro: number,
): { ok: true } | { ok: false; status: 402 | 429; errorCode: string; message: string } {
  const needed = Math.max(reserveCostMicro, minGuaranteedInputMicro);

  // 1. Org wallet balance (when platform channels may be used)
  if (snap.enforceWalletBalance) {
    const walletAvail = snap.orgWalletBalanceMicroCny - snap.orgPendingMicro;
    if (walletAvail <= 0 || walletAvail < needed) {
      return {
        ok: false,
        status: 402,
        errorCode: 'org_wallet_insufficient',
        message: `团队「${snap.orgName}」账户余额不足（可用 ¥${(Math.max(0, walletAvail) / 1_000_000).toFixed(4)}），请管理员划转充值后再试。`,
      };
    }
  }

  // 2. Org monthly hard budget
  if (snap.orgMonthlyBudgetMicroCny !== null) {
    const orgMonthAvail =
      snap.orgMonthlyBudgetMicroCny -
      snap.orgMonthSpentMicro -
      snap.orgPendingMicro;
    if (orgMonthAvail <= 0 || orgMonthAvail < needed) {
      return {
        ok: false,
        status: 429,
        errorCode: 'org_monthly_budget_exceeded',
        message: `团队「${snap.orgName}」本月硬预算已触顶停流（¥${((snap.orgMonthSpentMicro + snap.orgPendingMicro) / 1_000_000).toFixed(2)}/¥${(snap.orgMonthlyBudgetMicroCny / 1_000_000).toFixed(2)}，每月 1 日 00:00 自动重置）。`,
      };
    }
  }

  // 3. Project monthly hard budget
  if (snap.projectMonthlyBudgetMicroCny !== null && snap.orgProjectId) {
    const projAvail =
      snap.projectMonthlyBudgetMicroCny -
      snap.projectMonthSpentMicro -
      snap.projectPendingMicro;
    if (projAvail <= 0 || projAvail < needed) {
      return {
        ok: false,
        status: 429,
        errorCode: 'org_project_budget_exceeded',
        message: `团队项目「${snap.projectName ?? snap.orgProjectId}」本月预算已用尽（¥${((snap.projectMonthSpentMicro + snap.projectPendingMicro) / 1_000_000).toFixed(2)}/¥${(snap.projectMonthlyBudgetMicroCny / 1_000_000).toFixed(2)}）。`,
      };
    }
  }

  // 4. Member monthly hard budget
  if (snap.memberMonthlyBudgetMicroCny !== null && snap.ownerUserId) {
    const memberAvail =
      snap.memberMonthlyBudgetMicroCny -
      snap.memberMonthSpentMicro -
      snap.memberPendingMicro;
    if (memberAvail <= 0 || memberAvail < needed) {
      return {
        ok: false,
        status: 429,
        errorCode: 'org_member_budget_exceeded',
        message: `你本月在团队「${snap.orgName}」的个人预算已用尽（¥${((snap.memberMonthSpentMicro + snap.memberPendingMicro) / 1_000_000).toFixed(2)}/¥${(snap.memberMonthlyBudgetMicroCny / 1_000_000).toFixed(2)}），可联系管理员临时提额。`,
      };
    }
  }

  return { ok: true };
}

/**
 * Reserves the Org cascade lease synchronously and binds both lease and settlement
 * metadata to `requestId` so `releasePendingReservation` always frees it.
 */
export function reserveAndBindOrgCascade(params: {
  requestId: string;
  runtime: RuntimeState;
  snapshot: OrgCascadeSnapshot;
  reserveCostMicro: number;
}): string {
  const leaseMgr = getOrgCascadeLeaseManager(params.runtime);
  const leaseId = leaseMgr.reserve({
    orgId: params.snapshot.orgId,
    projectId: params.snapshot.orgProjectId,
    userId: params.snapshot.ownerUserId,
    costMicro: params.reserveCostMicro,
  });
  if (leaseId) {
    attachOrgLeaseToRequest(params.requestId, params.runtime, leaseId);
  }
  registerOrgSettlementContext(params.requestId, {
    orgId: params.snapshot.orgId,
    orgProjectId: params.snapshot.orgProjectId,
    ownerUserId: params.snapshot.ownerUserId,
    byokStrategy: params.snapshot.byokStrategy,
    alertThresholds: [...params.snapshot.alertThresholds],
    orgMonthlyBudgetMicroCny: params.snapshot.orgMonthlyBudgetMicroCny,
    memberMonthlyBudgetMicroCny: params.snapshot.memberMonthlyBudgetMicroCny,
    projectMonthlyBudgetMicroCny: params.snapshot.projectMonthlyBudgetMicroCny,
  });
  return leaseId;
}

/**
 * Mid-stream incremental lease extension across `Org -> Project -> Member`.
 * Re-reads live DB + hot bucket + pending leases so concurrent streams never overdraw.
 */
export function tryExtendOrgCascadeStreamLease(params: {
  db: FlashDatabase;
  runtime: RuntimeState;
  apiKeyRecord: ApiKeyRecord;
  orgLeaseId: string;
  deltaMicro: number;
  now?: number;
  isByokChannel?: boolean;
}): { ok: true } | { ok: false; reason: string } {
  const safeDelta = Math.round(params.deltaMicro);
  if (safeDelta <= 0) return { ok: true };
  const snapRes = inspectOrgCascadeSnapshot({
    db: params.db,
    runtime: params.runtime,
    apiKeyRecord: params.apiKeyRecord,
    now: params.now ?? Date.now(),
    waiveWalletBalance: params.isByokChannel === true,
  });
  if (!snapRes.ok) {
    return { ok: false, reason: snapRes.message };
  }
  const adm = checkOrgCascadeAdmission(snapRes.snapshot, safeDelta, safeDelta);
  if (!adm.ok) {
    return { ok: false, reason: adm.message };
  }
  const leaseMgr = getOrgCascadeLeaseManager(params.runtime);
  if (params.orgLeaseId) {
    const extended = leaseMgr.extend(params.orgLeaseId, safeDelta);
    if (!extended) {
      return { ok: false, reason: 'Org budget lease expired during streaming' };
    }
  }
  return { ok: true };
}
