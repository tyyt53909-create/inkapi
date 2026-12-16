import { toPlainArray, type FlashDatabase } from '../../db/sqlite.js';
import {
  getActiveKeyMediaHoldMicroCny,
  getActiveScopedPromoMediaHoldMicroCny,
  getActiveSubscriptionMediaHoldMicroCny,
  getActiveWalletMediaHoldMicroCny,
} from '../../db/media/media-holds-repo.js';
import type { PendingCostReservation } from './types-windows.js';

export const DEFAULT_LEASE_FLUSH_INTERVAL_MS = 75;
// Leases >= ¥1.00 persist immediately so large reservations survive abrupt crash < flush window.
export const DEFAULT_IMMEDIATE_PERSIST_THRESHOLD_MICRO = 1_000_000;

export interface InFlightLeaseStoreOptions {
  flushIntervalMs?: number;
  immediatePersistThresholdMicro?: number;
}

export interface LeaseWriteStats {
  totalReserves: number;
  totalExtends: number;
  totalReleases: number;
  coalescedShortLivedCount: number;
  sqliteFlushBatches: number;
  sqliteRowsUpserted: number;
  sqliteRowsDeleted: number;
  immediateLargePersists: number;
  pendingDirtyUpserts: number;
  pendingDirtyDeletes: number;
  activeLeases: number;
  persistedLeases: number;
}

interface DirtyLeaseRow {
  id: string;
  apiKeyId: string;
  memberId: string | null;
  costMicro: number;
  createdAt: number;
  expiresAt: number;
}

interface PendingPlanReservation {
  id: string;
  subscriptionId: string;
  costMicro: number;
}

export interface ScopedPromoAllocation {
  grantId: string;
  amountMicro: number;
}

interface PendingScopedPromoReservation {
  id: string;
  allocations: ScopedPromoAllocation[];
}

type PreparedStmt = ReturnType<FlashDatabase['raw']['prepare']>;

let leaseStoreInstanceSeq = 0;
const activePlanLeaseOwners = new Map<string, InFlightLeaseStore>();

export function extendPlanPendingMicroByReservationId(
  planReservationId: string | null | undefined,
  deltaMicro: number,
  maxAllowedMicro: number,
  leaseTtlMs = 11 * 60_000,
): boolean {
  if (!planReservationId) return false;
  const owner = activePlanLeaseOwners.get(planReservationId);
  if (!owner) return false;
  return owner.extendPlanPendingMicro(
    planReservationId,
    deltaMicro,
    maxAllowedMicro,
    leaseTtlMs,
  );
}

export class InFlightLeaseStore {
  private readonly storeSeq = ++leaseStoreInstanceSeq;
  private pendingSeq = 0;
  private planPendingSeq = 0;
  private readonly flushIntervalMs: number;
  private readonly immediatePersistThresholdMicro: number;

  private readonly pendingReservations = new Map<
    string,
    PendingCostReservation
  >();
  private readonly pendingMicroByKey = new Map<string, number>();
  private readonly pendingMicroByMember = new Map<string, number>();
  private readonly activeMerchantCounts = new Map<string, number>();
  private readonly pendingMicroByMerchant = new Map<string, number>();
  private readonly reservationTimers = new Map<
    string,
    ReturnType<typeof setTimeout>
  >();

  // Subscription plan in-flight micro-CNY reservations (in-memory hot guard)
  private readonly pendingPlanReservations = new Map<
    string,
    PendingPlanReservation
  >();
  private readonly pendingPlanMicroBySub = new Map<string, number>();
  private readonly planReservationTimers = new Map<
    string,
    ReturnType<typeof setTimeout>
  >();

  // v0.19 M4: Scoped promo grant in-flight micro-CNY reservations (prevents concurrent overspend)
  private scopedPromoSeq = 0;
  private readonly pendingScopedPromoReservations = new Map<
    string,
    PendingScopedPromoReservation
  >();
  private readonly pendingScopedPromoMicroByGrant = new Map<string, number>();
  private readonly scopedPromoTimers = new Map<
    string,
    ReturnType<typeof setTimeout>
  >();

  // Dirty-lease coalescing state (eliminates 2-3 sync SQLite writes per short-lived request)
  private readonly persistedIds = new Set<string>();
  private readonly dirtyUpserts = new Map<string, DirtyLeaseRow>();
  private readonly dirtyDeletes = new Set<string>();
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private stmtUpsertLease: PreparedStmt | null = null;
  private stmtDeleteLease: PreparedStmt | null = null;

  // Write amplification observability counters
  private totalReserves = 0;
  private totalExtends = 0;
  private totalReleases = 0;
  private coalescedShortLivedCount = 0;
  private sqliteFlushBatches = 0;
  private sqliteRowsUpserted = 0;
  private sqliteRowsDeleted = 0;
  private immediateLargePersists = 0;

  constructor(
    private readonly db?: FlashDatabase,
    options?: InFlightLeaseStoreOptions,
  ) {
    this.flushIntervalMs = Math.max(
      10,
      Math.round(options?.flushIntervalMs ?? DEFAULT_LEASE_FLUSH_INTERVAL_MS),
    );
    this.immediatePersistThresholdMicro = Math.max(
      0,
      Math.round(
        options?.immediatePersistThresholdMicro ??
          DEFAULT_IMMEDIATE_PERSIST_THRESHOLD_MICRO,
      ),
    );
    if (this.db) {
      this.rehydrateInFlightReservations(Date.now());
    }
  }

  private getUpsertStmt(): PreparedStmt {
    if (!this.stmtUpsertLease) {
      this.stmtUpsertLease = this.db!.raw.prepare(
        `INSERT OR REPLACE INTO inflight_reservations (
          id, kind, api_key_id, member_id, channel_id, cost_micro, created_at, expires_at
        ) VALUES (?, 'proxy_cost', ?, ?, NULL, ?, ?, ?)`,
      );
    }
    return this.stmtUpsertLease;
  }

  private getDeleteStmt(): PreparedStmt {
    if (!this.stmtDeleteLease) {
      this.stmtDeleteLease = this.db!.raw.prepare(
        'DELETE FROM inflight_reservations WHERE id = ?',
      );
    }
    return this.stmtDeleteLease;
  }

  private scheduleFlush(): void {
    if (!this.db || this.flushTimer) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      this.flush();
    }, this.flushIntervalMs);
    this.flushTimer.unref?.();
  }

  private persistSingleImmediate(row: DirtyLeaseRow): void {
    if (!this.db) return;
    const wasPersisted = this.persistedIds.has(row.id);
    let restored = false;
    const restoreOnFailure = (): void => {
      if (restored) return;
      restored = true;
      if (!wasPersisted) {
        this.persistedIds.delete(row.id);
      }
      if (this.pendingReservations.has(row.id)) {
        this.dirtyDeletes.delete(row.id);
        this.dirtyUpserts.set(row.id, row);
        if (this.db?.ping()) {
          this.scheduleFlush();
        }
      }
    };

    try {
      this.db.withGroupCommitSavepoint(
        'sp_inflight_lease_immediate',
        () => {
          this.getUpsertStmt().run(
            row.id,
            row.apiKeyId,
            row.memberId,
            row.costMicro,
            row.createdAt,
            row.expiresAt,
          );
        },
        { onRollback: restoreOnFailure },
      );
      this.db.flushGroupCommit({ rethrow: true });
      this.persistedIds.add(row.id);
      this.dirtyUpserts.delete(row.id);
      this.dirtyDeletes.delete(row.id);
      this.immediateLargePersists += 1;
      this.sqliteFlushBatches += 1;
      this.sqliteRowsUpserted += 1;
    } catch {
      restoreOnFailure();
    }
  }

  private deleteSingleImmediate(id: string): void {
    if (!this.db) return;
    const wasPersisted = this.persistedIds.has(id);
    let restored = false;
    const restoreOnFailure = (): void => {
      if (restored) return;
      restored = true;
      if (wasPersisted) {
        this.persistedIds.add(id);
      }
      if (!this.pendingReservations.has(id) && this.persistedIds.has(id)) {
        this.dirtyDeletes.add(id);
        if (this.db?.ping()) {
          this.scheduleFlush();
        }
      }
    };

    try {
      this.db.withGroupCommitSavepoint(
        'sp_inflight_lease_delete',
        () => {
          this.getDeleteStmt().run(id);
        },
        { onRollback: restoreOnFailure },
      );
      this.db.flushGroupCommit({ rethrow: true });
      this.persistedIds.delete(id);
      this.dirtyDeletes.delete(id);
      this.sqliteFlushBatches += 1;
      this.sqliteRowsDeleted += 1;
    } catch {
      restoreOnFailure();
    }
  }

  /**
   * Synchronously flushes all coalesced dirty lease upserts and deletes to SQLite
   * in a single micro-batched savepoint. Safe to call in shutdown hooks and tests.
   */
  public flush(options?: { commit?: boolean }): {
    upserted: number;
    deleted: number;
  } {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    if (!this.db) {
      return { upserted: 0, deleted: 0 };
    }
    if (this.dirtyUpserts.size === 0 && this.dirtyDeletes.size === 0) {
      if (options?.commit) {
        try {
          this.db.flushGroupCommit({ rethrow: false });
        } catch {
          // Ignore if DB already closed
        }
      }
      return { upserted: 0, deleted: 0 };
    }

    const upserts = Array.from(this.dirtyUpserts.values());
    const deletes = Array.from(this.dirtyDeletes.values());
    const newlyPersistedIds = upserts
      .filter((row) => !this.persistedIds.has(row.id))
      .map((row) => row.id);
    const previouslyPersistedDeleteIds = deletes.filter((id) =>
      this.persistedIds.has(id),
    );
    this.dirtyUpserts.clear();
    this.dirtyDeletes.clear();

    let restored = false;
    const restoreOnFailure = (): void => {
      if (restored) return;
      restored = true;
      for (const id of newlyPersistedIds) {
        this.persistedIds.delete(id);
      }
      for (const row of upserts) {
        if (
          this.pendingReservations.has(row.id) &&
          !this.dirtyUpserts.has(row.id)
        ) {
          this.dirtyUpserts.set(row.id, row);
        }
      }
      for (const id of previouslyPersistedDeleteIds) {
        this.persistedIds.add(id);
      }
      for (const id of deletes) {
        if (!this.pendingReservations.has(id) && this.persistedIds.has(id)) {
          this.dirtyDeletes.add(id);
        }
      }
    };

    try {
      this.db.withGroupCommitSavepoint(
        'sp_flush_inflight_leases',
        () => {
          if (upserts.length > 0) {
            const upsertStmt = this.getUpsertStmt();
            for (const row of upserts) {
              upsertStmt.run(
                row.id,
                row.apiKeyId,
                row.memberId,
                row.costMicro,
                row.createdAt,
                row.expiresAt,
              );
            }
          }
          if (deletes.length > 0) {
            const deleteStmt = this.getDeleteStmt();
            for (const id of deletes) {
              deleteStmt.run(id);
            }
          }
        },
        { onRollback: restoreOnFailure },
      );

      for (const row of upserts) {
        this.persistedIds.add(row.id);
      }
      for (const id of deletes) {
        this.persistedIds.delete(id);
      }

      if (options?.commit) {
        this.db.flushGroupCommit({ rethrow: true });
      }

      this.sqliteFlushBatches += 1;
      this.sqliteRowsUpserted += upserts.length;
      this.sqliteRowsDeleted += deletes.length;
      return { upserted: upserts.length, deleted: deletes.length };
    } catch {
      restoreOnFailure();
      return { upserted: 0, deleted: 0 };
    }
  }

  /**
   * Flushes all dirty leases synchronously and clears active TTL timers.
   */
  public close(): void {
    this.flush({ commit: true });
    for (const timer of this.reservationTimers.values()) {
      clearTimeout(timer);
    }
    this.reservationTimers.clear();
    for (const timer of this.planReservationTimers.values()) {
      clearTimeout(timer);
    }
    this.planReservationTimers.clear();
    for (const planId of this.pendingPlanReservations.keys()) {
      activePlanLeaseOwners.delete(planId);
    }
    for (const timer of this.scopedPromoTimers.values()) {
      clearTimeout(timer);
    }
    this.scopedPromoTimers.clear();
    this.pendingScopedPromoReservations.clear();
    this.pendingScopedPromoMicroByGrant.clear();
  }

  public getWriteStats(): LeaseWriteStats {
    return {
      totalReserves: this.totalReserves,
      totalExtends: this.totalExtends,
      totalReleases: this.totalReleases,
      coalescedShortLivedCount: this.coalescedShortLivedCount,
      sqliteFlushBatches: this.sqliteFlushBatches,
      sqliteRowsUpserted: this.sqliteRowsUpserted,
      sqliteRowsDeleted: this.sqliteRowsDeleted,
      immediateLargePersists: this.immediateLargePersists,
      pendingDirtyUpserts: this.dirtyUpserts.size,
      pendingDirtyDeletes: this.dirtyDeletes.size,
      activeLeases: this.pendingReservations.size,
      persistedLeases: this.persistedIds.size,
    };
  }

  public rehydrateInFlightReservations(now = Date.now()): void {
    if (!this.db) return;
    try {
      this.db.raw
        .prepare(
          "DELETE FROM inflight_reservations WHERE kind = 'proxy_cost' AND expires_at <= ?",
        )
        .run(now);
      const rows = toPlainArray(
        this.db.raw
          .prepare(
            "SELECT id, api_key_id, member_id, cost_micro, expires_at FROM inflight_reservations WHERE kind = 'proxy_cost' AND expires_at > ?",
          )
          .all(now) as Array<{
          id: string;
          api_key_id: string | null;
          member_id: string | null;
          cost_micro: number;
          expires_at: number;
        }>,
      );
      for (const r of rows) {
        const id = String(r.id);
        this.persistedIds.add(id);
        if (this.pendingReservations.has(id)) continue;
        const costMicro = Math.max(0, Math.round(Number(r.cost_micro ?? 0)));
        if (costMicro <= 0) continue;
        const apiKeyId = String(r.api_key_id ?? '');
        const memberId = r.member_id ? String(r.member_id) : null;
        this.pendingReservations.set(id, {
          id,
          apiKeyId,
          memberId,
          costCny: costMicro / 1_000_000,
          costMicro,
        });
        if (apiKeyId) {
          this.pendingMicroByKey.set(
            apiKeyId,
            (this.pendingMicroByKey.get(apiKeyId) ?? 0) + costMicro,
          );
        }
        if (memberId) {
          this.pendingMicroByMember.set(
            memberId,
            (this.pendingMicroByMember.get(memberId) ?? 0) + costMicro,
          );
        }
        const ttlMs = Math.max(1_000, Number(r.expires_at) - now);
        this.armReservationLeaseTimer(id, ttlMs);
      }
    } catch {
      // Ignore if table not yet available or DB closed
    }
  }

  private armReservationLeaseTimer(id: string, ttlMs: number): void {
    const existing = this.reservationTimers.get(id);
    if (existing) clearTimeout(existing);
    const timer = setTimeout(() => {
      this.reservationTimers.delete(id);
      this.releasePendingCost(id);
    }, ttlMs);
    timer.unref();
    this.reservationTimers.set(id, timer);
  }

  public reservePendingCost(
    apiKeyId: string,
    memberId: string | null,
    costCny: number,
    leaseTtlMs = 11 * 60_000,
  ): string {
    if (!Number.isFinite(costCny) || costCny <= 0) {
      return '';
    }
    const costMicro = Math.round(costCny * 1_000_000);
    if (costMicro <= 0) {
      return '';
    }
    const roundedCost = costMicro / 1_000_000;
    this.pendingSeq += 1;
    this.totalReserves += 1;
    const now = Date.now();
    const id = `res_${now}_${this.pendingSeq}`;
    this.pendingReservations.set(id, {
      id,
      apiKeyId,
      memberId,
      costCny: roundedCost,
      costMicro,
    });
    const prevKey = this.pendingMicroByKey.get(apiKeyId) ?? 0;
    this.pendingMicroByKey.set(apiKeyId, prevKey + costMicro);
    if (memberId) {
      const prevMember = this.pendingMicroByMember.get(memberId) ?? 0;
      this.pendingMicroByMember.set(memberId, prevMember + costMicro);
    }
    const safeTtlMs = Math.max(5_000, Math.round(leaseTtlMs));
    if (this.db) {
      const row: DirtyLeaseRow = {
        id,
        apiKeyId,
        memberId,
        costMicro,
        createdAt: now,
        expiresAt: now + safeTtlMs,
      };
      if (
        this.immediatePersistThresholdMicro > 0 &&
        costMicro >= this.immediatePersistThresholdMicro
      ) {
        this.persistSingleImmediate(row);
      } else {
        this.dirtyDeletes.delete(id);
        this.dirtyUpserts.set(id, row);
        this.scheduleFlush();
      }
    }
    this.armReservationLeaseTimer(id, safeTtlMs);
    return id;
  }

  public extendPendingCost(
    reservationId: string | null | undefined,
    additionalCostCny: number,
    leaseTtlMs = 11 * 60_000,
  ): boolean {
    if (!reservationId) return false;
    const entry = this.pendingReservations.get(reservationId);
    if (!entry) return false;
    if (!Number.isFinite(additionalCostCny) || additionalCostCny <= 0) {
      return true;
    }
    const deltaMicro = Math.round(additionalCostCny * 1_000_000);
    if (deltaMicro <= 0) return true;

    this.totalExtends += 1;
    entry.costMicro += deltaMicro;
    entry.costCny = entry.costMicro / 1_000_000;
    this.pendingMicroByKey.set(
      entry.apiKeyId,
      (this.pendingMicroByKey.get(entry.apiKeyId) ?? 0) + deltaMicro,
    );
    if (entry.memberId) {
      this.pendingMicroByMember.set(
        entry.memberId,
        (this.pendingMicroByMember.get(entry.memberId) ?? 0) + deltaMicro,
      );
    }

    const safeTtlMs = Math.max(5_000, Math.round(leaseTtlMs));
    const now = Date.now();
    if (this.db) {
      const prevDirty = this.dirtyUpserts.get(reservationId);
      const row: DirtyLeaseRow = {
        id: reservationId,
        apiKeyId: entry.apiKeyId,
        memberId: entry.memberId,
        costMicro: entry.costMicro,
        createdAt: prevDirty?.createdAt ?? now,
        expiresAt: now + safeTtlMs,
      };
      if (
        !this.persistedIds.has(reservationId) &&
        this.immediatePersistThresholdMicro > 0 &&
        entry.costMicro >= this.immediatePersistThresholdMicro
      ) {
        this.persistSingleImmediate(row);
      } else {
        this.dirtyDeletes.delete(reservationId);
        this.dirtyUpserts.set(reservationId, row);
        this.scheduleFlush();
      }
    }
    this.armReservationLeaseTimer(reservationId, safeTtlMs);
    return true;
  }

  public releasePendingCost(reservationId: string | null | undefined): void {
    if (!reservationId) return;
    const timer = this.reservationTimers.get(reservationId);
    if (timer) {
      clearTimeout(timer);
      this.reservationTimers.delete(reservationId);
    }

    const entry = this.pendingReservations.get(reservationId);
    if (entry) {
      this.totalReleases += 1;
      this.pendingReservations.delete(reservationId);

      const prevKey = this.pendingMicroByKey.get(entry.apiKeyId) ?? 0;
      const nextKey = prevKey - entry.costMicro;
      if (nextKey <= 0) {
        this.pendingMicroByKey.delete(entry.apiKeyId);
      } else {
        this.pendingMicroByKey.set(entry.apiKeyId, nextKey);
      }

      if (entry.memberId) {
        const prevMember = this.pendingMicroByMember.get(entry.memberId) ?? 0;
        const nextMember = prevMember - entry.costMicro;
        if (nextMember <= 0) {
          this.pendingMicroByMember.delete(entry.memberId);
        } else {
          this.pendingMicroByMember.set(entry.memberId, nextMember);
        }
      }
    }

    if (this.db) {
      const hadPendingInsert = this.dirtyUpserts.delete(reservationId);
      if (this.persistedIds.has(reservationId)) {
        if (
          entry &&
          this.immediatePersistThresholdMicro > 0 &&
          entry.costMicro >= this.immediatePersistThresholdMicro
        ) {
          this.deleteSingleImmediate(reservationId);
        } else {
          this.dirtyDeletes.add(reservationId);
          this.scheduleFlush();
        }
      } else if (hadPendingInsert) {
        // Short-lived request completed inside coalescing window -> 0 disk writes!
        this.coalescedShortLivedCount += 1;
      }
    }
  }

  // --- Subscription plan in-flight micro-CNY reservations ---

  private armPlanReservationTimer(id: string, ttlMs: number): void {
    const existing = this.planReservationTimers.get(id);
    if (existing) clearTimeout(existing);
    const timer = setTimeout(() => {
      this.planReservationTimers.delete(id);
      this.releasePlanPendingMicro(id);
    }, ttlMs);
    timer.unref?.();
    this.planReservationTimers.set(id, timer);
  }

  public reservePlanPendingMicro(
    subscriptionId: string,
    costMicro: number,
    leaseTtlMs = 11 * 60_000,
  ): string {
    const safeSubId = subscriptionId?.trim();
    const safeMicro = Math.round(costMicro);
    if (!safeSubId || !Number.isFinite(safeMicro) || safeMicro <= 0) {
      return '';
    }
    this.planPendingSeq += 1;
    const id = `pres_${this.storeSeq}_${Date.now()}_${this.planPendingSeq}`;
    this.pendingPlanReservations.set(id, {
      id,
      subscriptionId: safeSubId,
      costMicro: safeMicro,
    });
    activePlanLeaseOwners.set(id, this);
    this.pendingPlanMicroBySub.set(
      safeSubId,
      (this.pendingPlanMicroBySub.get(safeSubId) ?? 0) + safeMicro,
    );
    const safeTtlMs = Math.max(5_000, Math.round(leaseTtlMs));
    this.armPlanReservationTimer(id, safeTtlMs);
    return id;
  }

  public extendPlanPendingMicro(
    planReservationId: string | null | undefined,
    deltaMicro: number,
    maxAllowedMicro: number,
    leaseTtlMs = 11 * 60_000,
  ): boolean {
    if (!planReservationId) return false;
    const entry = this.pendingPlanReservations.get(planReservationId);
    if (!entry) return false;
    if (!Number.isFinite(deltaMicro) || deltaMicro <= 0) {
      return true;
    }
    const safeDelta = Math.round(deltaMicro);
    if (safeDelta <= 0) return true;
    const currentSubPending =
      this.pendingPlanMicroBySub.get(entry.subscriptionId) ?? 0;
    if (Number.isFinite(maxAllowedMicro)) {
      const safeMax = Math.floor(maxAllowedMicro);
      if (safeMax < 0 || currentSubPending + safeDelta > safeMax) {
        return false;
      }
    } else if (maxAllowedMicro !== Number.POSITIVE_INFINITY) {
      return false;
    }
    entry.costMicro += safeDelta;
    this.pendingPlanMicroBySub.set(
      entry.subscriptionId,
      currentSubPending + safeDelta,
    );
    const safeTtlMs = Math.max(5_000, Math.round(leaseTtlMs));
    this.armPlanReservationTimer(planReservationId, safeTtlMs);
    return true;
  }

  public releasePlanPendingMicro(
    reservationId: string | null | undefined,
  ): void {
    if (!reservationId) return;
    activePlanLeaseOwners.delete(reservationId);
    const timer = this.planReservationTimers.get(reservationId);
    if (timer) {
      clearTimeout(timer);
      this.planReservationTimers.delete(reservationId);
    }
    const entry = this.pendingPlanReservations.get(reservationId);
    if (!entry) return;
    this.pendingPlanReservations.delete(reservationId);
    const next =
      (this.pendingPlanMicroBySub.get(entry.subscriptionId) ?? 0) -
      entry.costMicro;
    if (next <= 0) {
      this.pendingPlanMicroBySub.delete(entry.subscriptionId);
    } else {
      this.pendingPlanMicroBySub.set(entry.subscriptionId, next);
    }
  }

  public getProxyOnlyPlanPendingMicro(subscriptionId: string): number {
    return this.pendingPlanMicroBySub.get(subscriptionId) ?? 0;
  }

  public getPlanPendingMicro(subscriptionId: string): number {
    return (
      (this.pendingPlanMicroBySub.get(subscriptionId) ?? 0) +
      getActiveSubscriptionMediaHoldMicroCny(this.db, subscriptionId)
    );
  }

  // --- v0.19 M4: Scoped promo grant in-flight micro-CNY reservations ---

  private armScopedPromoTimer(id: string, ttlMs: number): void {
    const existing = this.scopedPromoTimers.get(id);
    if (existing) clearTimeout(existing);
    const timer = setTimeout(() => {
      this.scopedPromoTimers.delete(id);
      this.releaseScopedPromoMicro(id);
    }, ttlMs);
    timer.unref?.();
    this.scopedPromoTimers.set(id, timer);
  }

  public reserveScopedPromoMicro(
    allocations: readonly ScopedPromoAllocation[],
    leaseTtlMs = 11 * 60_000,
  ): string {
    const clean = allocations
      .map((a) => ({
        grantId: a.grantId.trim(),
        amountMicro: Math.round(a.amountMicro),
      }))
      .filter((a) => a.grantId && Number.isFinite(a.amountMicro) && a.amountMicro > 0);
    if (clean.length === 0) return '';
    this.scopedPromoSeq += 1;
    const id = `spres_${this.storeSeq}_${Date.now()}_${this.scopedPromoSeq}`;
    this.pendingScopedPromoReservations.set(id, { id, allocations: clean });
    for (const alloc of clean) {
      this.pendingScopedPromoMicroByGrant.set(
        alloc.grantId,
        (this.pendingScopedPromoMicroByGrant.get(alloc.grantId) ?? 0) +
          alloc.amountMicro,
      );
    }
    const safeTtlMs = Math.max(5_000, Math.round(leaseTtlMs));
    this.armScopedPromoTimer(id, safeTtlMs);
    return id;
  }

  public releaseScopedPromoMicro(reservationId: string | null | undefined): void {
    if (!reservationId) return;
    const timer = this.scopedPromoTimers.get(reservationId);
    if (timer) {
      clearTimeout(timer);
      this.scopedPromoTimers.delete(reservationId);
    }
    const entry = this.pendingScopedPromoReservations.get(reservationId);
    if (!entry) return;
    this.pendingScopedPromoReservations.delete(reservationId);
    for (const alloc of entry.allocations) {
      const next =
        (this.pendingScopedPromoMicroByGrant.get(alloc.grantId) ?? 0) -
        alloc.amountMicro;
      if (next <= 0) {
        this.pendingScopedPromoMicroByGrant.delete(alloc.grantId);
      } else {
        this.pendingScopedPromoMicroByGrant.set(alloc.grantId, next);
      }
    }
  }

  public getProxyOnlyScopedPromoPendingMicro(grantId: string): number {
    return this.pendingScopedPromoMicroByGrant.get(grantId) ?? 0;
  }

  public getScopedPromoPendingMicro(grantId: string): number {
    return (
      (this.pendingScopedPromoMicroByGrant.get(grantId) ?? 0) +
      getActiveScopedPromoMediaHoldMicroCny(this.db, grantId)
    );
  }

  public getProxyOnlyKeyPendingMicro(apiKeyId: string): number {
    return this.pendingMicroByKey.get(apiKeyId) ?? 0;
  }

  public getKeyPendingMicro(apiKeyId: string): number {
    return (
      (this.pendingMicroByKey.get(apiKeyId) ?? 0) +
      getActiveKeyMediaHoldMicroCny(this.db, apiKeyId)
    );
  }

  public getProxyOnlyMemberPendingMicro(memberId: string): number {
    return this.pendingMicroByMember.get(memberId) ?? 0;
  }

  public getMemberPendingMicro(memberId: string): number {
    return (
      (this.pendingMicroByMember.get(memberId) ?? 0) +
      getActiveWalletMediaHoldMicroCny(this.db, memberId)
    );
  }

  public getKeyPendingCost(apiKeyId: string): number {
    const micro = this.getKeyPendingMicro(apiKeyId);
    return micro <= 0 ? 0 : micro / 1_000_000;
  }

  public getMemberPendingCost(memberId: string): number {
    const micro = this.getMemberPendingMicro(memberId);
    return micro <= 0 ? 0 : micro / 1_000_000;
  }

  public acquireMerchantInFlight(
    merchantIds: readonly string[],
    estimatedCostCny = 0,
  ): () => void {
    const uniqueIds = Array.from(
      new Set(merchantIds.filter((id) => Boolean(id && id !== 'mch_platform'))),
    );
    if (uniqueIds.length === 0) {
      return () => {};
    }
    const costMicro =
      Number.isFinite(estimatedCostCny) && estimatedCostCny > 0
        ? Math.round(estimatedCostCny * 1_000_000)
        : 0;
    for (const mId of uniqueIds) {
      this.activeMerchantCounts.set(
        mId,
        (this.activeMerchantCounts.get(mId) ?? 0) + 1,
      );
      if (costMicro > 0) {
        this.pendingMicroByMerchant.set(
          mId,
          (this.pendingMicroByMerchant.get(mId) ?? 0) + costMicro,
        );
      }
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      for (const mId of uniqueIds) {
        const nextCount = (this.activeMerchantCounts.get(mId) ?? 0) - 1;
        if (nextCount <= 0) {
          this.activeMerchantCounts.delete(mId);
        } else {
          this.activeMerchantCounts.set(mId, nextCount);
        }
        if (costMicro > 0) {
          const nextMicro =
            (this.pendingMicroByMerchant.get(mId) ?? 0) - costMicro;
          if (nextMicro <= 0) {
            this.pendingMicroByMerchant.delete(mId);
          } else {
            this.pendingMicroByMerchant.set(mId, nextMicro);
          }
        }
      }
    };
  }

  public getMerchantActiveRequests(merchantId: string): number {
    return this.activeMerchantCounts.get(merchantId) ?? 0;
  }

  public getMerchantPendingMicro(merchantId: string): number {
    return this.pendingMicroByMerchant.get(merchantId) ?? 0;
  }
}
