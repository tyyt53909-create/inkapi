import crypto from 'node:crypto';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { DatabaseSync } from 'node:sqlite';
import { Worker } from 'node:worker_threads';
import {
  creditsPerCnyToMicro,
  normalizeCreditRoundingMode,
  sanitizePositiveRate,
} from '../core/credits/units.js';
import { metricsCollector } from '../core/metrics-collector.js';
import {
  redactDeadLetterText,
  resolveDeadLetterPath,
} from '../core/proxy/dead-letter-logs.js';
import {
  ADMIN_PASSWORD_SETTING_KEY,
  DEFAULT_SYSTEM_SETTINGS,
  cloneSystemSettings,
  resolveSystemSettings,
  sanitizeAnnouncementHistory,
  sanitizeAnnouncementSettings,
  upsertAnnouncementHistory,
  type ActiveHealthProbeSettings,
  type AnnouncementHistoryItem,
  type CreditsSettings,
  type FeatureFlagsSettings,
  type MediaGatewaySettings,
  type ModerationSettings,
  type ObservabilitySettings,
  type PrivacyRedactionSettings,
  type SecurityAuditLogItem,
  type SystemAnnouncementSettings,
  type SystemSettings,
} from './sqlite/settings-types.js';
import { normalizeModerationConfig } from '../core/moderation.js';
import { normalizePrivacyRedactionConfig } from '../core/privacy-redaction.js';
import { normalizeRoutingGroups } from '../core/routing-groups.js';
import { SCHEMA_SQL } from './sqlite/schema-sql.js';
import {
  listSchemaMigrations,
  runLegacyMigrations,
  runVersionedMigrations,
  type SchemaMigrationRecord,
} from './sqlite/migrations.js';

export * from './sqlite/settings-types.js';

export type CacheInvalidationScope =
  | 'merchant'
  | 'settings'
  | 'channel_access'
  | 'members';

export type CacheInvalidationListener = (scope: CacheInvalidationScope) => void;
export type GroupCommitRollbackHandler = (error: unknown) => void;

export interface GroupCommitSavepointOptions {
  onRollback?: (error: unknown) => void;
}

export interface FlushGroupCommitOptions {
  rethrow?: boolean;
}

export class DatabaseCommitError extends Error {
  constructor(message = 'Database transaction commit failed') {
    super(message);
    this.name = 'DatabaseCommitError';
  }
}

export interface FlashDatabaseOptions {
  singleMerchant?: boolean;
  walWorkerSpawnWrites?: number;
  walCheckpointIntervalMs?: number;
  walWorkerCloseTimeoutMs?: number;
  deadLetterPath?: string;
}

const SAVEPOINT_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const WAL_SIGNAL_RUNNING = 0;
const WAL_SIGNAL_STOP = 1;
const WAL_SIGNAL_CLOSED = 2;

export class FlashDatabase {
  // The studio entry point always opts in. Standalone tooling can still inspect legacy data.
  public readonly singleMerchant: boolean;
  public readonly raw: DatabaseSync;
  private readonly dbPath: string;
  private readonly isMemoryDb: boolean;
  private readonly walWorkerSpawnWrites: number;
  private readonly walCheckpointIntervalMs: number;
  private readonly walWorkerCloseTimeoutMs: number;
  private deadLetterPath: string;
  private closed = false;
  private cachedSettings: SystemSettings | null = null;
  private settingsVersion = 1;
  private membersVersion = 1;
  private merchantCacheVersion = 1;
  private channelAccessCacheVersion = 1;
  private cachedAdminPasswordHash: string | undefined = undefined;
  private adminPasswordHashLoaded = false;
  private readonly cacheInvalidationListeners =
    new Set<CacheInvalidationListener>();
  private readonly groupCommitRollbackHandlers =
    new Set<GroupCommitRollbackHandler>();
  private groupCommitActive = false;
  private groupCommitCount = 0;
  private groupCommitTotalWrites = 0;
  private groupCommitTimer: ReturnType<typeof setTimeout> | null = null;
  private groupCommitBatchRollbackHooks: Array<(error: unknown) => void> = [];
  private walCheckpointWorker: Worker | null = null;
  private walWorkerSignal: Int32Array | null = null;
  private walWorkerSpawnCount = 0;
  private walWorkerLastClosedCleanly = true;
  private readonly savepointStmts = new Map<
    string,
    {
      begin: ReturnType<DatabaseSync['prepare']>;
      release: ReturnType<DatabaseSync['prepare']>;
      rollback: ReturnType<DatabaseSync['prepare']>;
    }
  >();
  private static readonly GROUP_COMMIT_MAX_BATCH = 32;
  private static readonly GROUP_COMMIT_WINDOW_MS = 20;
  private static readonly WAL_WORKER_SPAWN_WRITES = 250;
  private static readonly WAL_CHECKPOINT_INTERVAL_MS = 15_000;
  private static readonly WAL_WORKER_CLOSE_TIMEOUT_MS = 2_000;

  constructor(dbPath: string, options?: FlashDatabaseOptions) {
    this.singleMerchant = options?.singleMerchant === true;
    this.dbPath = dbPath;
    this.isMemoryDb = dbPath === ':memory:';
    this.walWorkerSpawnWrites = Math.max(
      1,
      Math.floor(
        options?.walWorkerSpawnWrites ?? FlashDatabase.WAL_WORKER_SPAWN_WRITES,
      ),
    );
    this.walCheckpointIntervalMs = Math.max(
      50,
      Math.floor(
        options?.walCheckpointIntervalMs ??
          FlashDatabase.WAL_CHECKPOINT_INTERVAL_MS,
      ),
    );
    this.walWorkerCloseTimeoutMs = Math.max(
      100,
      Math.floor(
        options?.walWorkerCloseTimeoutMs ??
          FlashDatabase.WAL_WORKER_CLOSE_TIMEOUT_MS,
      ),
    );
    this.deadLetterPath =
      options?.deadLetterPath ??
      (this.isMemoryDb
        ? resolveDeadLetterPath()
        : resolveDeadLetterPath(path.dirname(dbPath)));
    this.raw = new DatabaseSync(dbPath);
    if (!this.isMemoryDb) {
      this.raw.exec('PRAGMA journal_mode = WAL;');
      this.raw.exec('PRAGMA synchronous = NORMAL;');
      this.raw.exec('PRAGMA cache_size = -16000;');
      this.raw.exec('PRAGMA temp_store = MEMORY;');
      this.raw.exec('PRAGMA mmap_size = 67108864;');
      this.raw.exec('PRAGMA journal_size_limit = 67108864;');
      this.raw.exec('PRAGMA wal_autocheckpoint = 0;');
    }
    this.raw.exec('PRAGMA foreign_keys = ON;');
    this.raw.exec('PRAGMA busy_timeout = 5000;');
    this.raw.exec(SCHEMA_SQL);
    if (this.getSchemaVersion() === 0) {
      runLegacyMigrations(this);
    }
    runVersionedMigrations(this);
    this.seedDefaults();
  }

  public withSavepoint<T>(name: string, fn: () => T): T {
    if (!SAVEPOINT_NAME_RE.test(name)) {
      throw new Error(`Invalid SQLite savepoint name: ${name}`);
    }
    let stmts = this.savepointStmts.get(name);
    if (!stmts) {
      stmts = {
        begin: this.raw.prepare(`SAVEPOINT ${name}`),
        release: this.raw.prepare(`RELEASE SAVEPOINT ${name}`),
        rollback: this.raw.prepare(`ROLLBACK TO SAVEPOINT ${name}`),
      };
      this.savepointStmts.set(name, stmts);
    }
    const startMs = performance.now();
    stmts.begin.run();
    try {
      const result = fn();
      stmts.release.run();
      metricsCollector.recordSqliteWriteDuration(
        Math.max(0, performance.now() - startMs),
      );
      return result;
    } catch (err) {
      try {
        stmts.rollback.run();
        stmts.release.run();
      } catch {
        // Ignore rollback errors so the original error propagates
      }
      metricsCollector.recordSqliteWriteDuration(
        Math.max(0, performance.now() - startMs),
      );
      throw err;
    }
  }

  public getDeadLetterPath(): string {
    return this.deadLetterPath;
  }

  public setDeadLetterPath(filePath: string): void {
    this.deadLetterPath = filePath;
  }

  public getWalCheckpointWorkerStats(): {
    spawnCount: number;
    active: boolean;
    lastClosedCleanly: boolean;
  } {
    return {
      spawnCount: this.walWorkerSpawnCount,
      active: this.walCheckpointWorker !== null,
      lastClosedCleanly: this.walWorkerLastClosedCleanly,
    };
  }

  public registerGroupCommitRollbackHandler(
    handler: GroupCommitRollbackHandler,
  ): () => void {
    this.groupCommitRollbackHandlers.add(handler);
    return () => {
      this.groupCommitRollbackHandlers.delete(handler);
    };
  }

  public invalidateAllCaches(): void {
    this.cachedSettings = null;
    this.settingsVersion += 1;
    this.adminPasswordHashLoaded = false;
    this.cachedAdminPasswordHash = undefined;
    this.membersVersion += 1;
    this.merchantCacheVersion += 1;
    this.channelAccessCacheVersion += 1;
    this.emitCacheInvalidation('settings');
    this.emitCacheInvalidation('members');
    this.emitCacheInvalidation('merchant');
    this.emitCacheInvalidation('channel_access');
  }

  public flushGroupCommit(options?: FlushGroupCommitOptions): void {
    if (this.groupCommitTimer) {
      clearTimeout(this.groupCommitTimer);
      this.groupCommitTimer = null;
    }
    if (!this.groupCommitActive || this.closed) {
      this.groupCommitActive = false;
      this.groupCommitCount = 0;
      this.groupCommitBatchRollbackHooks = [];
      return;
    }
    const batchRollbackHooks = this.groupCommitBatchRollbackHooks;
    this.groupCommitActive = false;
    this.groupCommitCount = 0;
    this.groupCommitBatchRollbackHooks = [];
    const startMs = performance.now();
    try {
      this.raw.exec('COMMIT');
    } catch (commitErr) {
      const redactedErr = redactDeadLetterText(
        commitErr instanceof Error ? commitErr.message : String(commitErr),
      );
      console.error(
        `[Flash Studio][DB] WAL group-commit COMMIT failed; rolling back batch (${batchRollbackHooks.length} hook(s)) and invalidating caches: ${redactedErr}`,
      );
      try {
        this.raw.exec('ROLLBACK');
      } catch {
        // Ignore if no active transaction
      }
      for (const hook of batchRollbackHooks) {
        try {
          hook(commitErr);
        } catch (hookErr) {
          console.error(
            '[Flash Studio][DB] Group-commit rollback hook failed:',
            redactDeadLetterText(
              hookErr instanceof Error ? hookErr.message : String(hookErr),
            ),
          );
        }
      }
      this.invalidateAllCaches();
      for (const handler of this.groupCommitRollbackHandlers) {
        try {
          handler(commitErr);
        } catch {
          // Isolate rollback cache invalidation handler failures
        }
      }
      if (options?.rethrow) {
        throw new DatabaseCommitError('Database transaction commit failed');
      }
    } finally {
      metricsCollector.recordSqliteWriteDuration(
        Math.max(0, performance.now() - startMs),
      );
    }
  }

  /**
   * Executes a per-request savepoint inside a short-lived WAL group-commit
   * transaction (<=20ms or <=32 writes) so high-concurrency request logging
   * amortizes OS WAL commits while preserving synchronous read-your-own-writes
   * and per-request savepoint atomicity.
   */
  private ensureWalCheckpointWorker(): void {
    if (this.isMemoryDb || this.closed || this.walCheckpointWorker) return;
    try {
      const signalBuffer = new SharedArrayBuffer(4);
      const signal = new Int32Array(signalBuffer);
      Atomics.store(signal, 0, WAL_SIGNAL_RUNNING);
      const workerCode = `
        const { workerData } = require('node:worker_threads');
        const { DatabaseSync } = require('node:sqlite');
        const signal = new Int32Array(workerData.signalBuffer);
        const intervalMs = Math.max(50, Number(workerData.intervalMs) || 15000);
        let db = null;
        try {
          if (Atomics.load(signal, 0) === 0) {
            db = new DatabaseSync(workerData.dbPath);
            db.exec('PRAGMA busy_timeout = 1000;');
          }
          while (Atomics.load(signal, 0) === 0) {
            Atomics.wait(signal, 0, 0, intervalMs);
            if (Atomics.load(signal, 0) !== 0) break;
            try {
              db.exec('PRAGMA wal_checkpoint(PASSIVE);');
            } catch {}
          }
        } catch {
          // Ignore startup/checkpoint errors during shutdown
        } finally {
          if (db) {
            try { db.close(); } catch {}
            db = null;
          }
          Atomics.store(signal, 0, 2);
          Atomics.notify(signal, 0);
        }
      `;
      const worker = new Worker(workerCode, {
        eval: true,
        workerData: {
          dbPath: this.dbPath,
          signalBuffer,
          intervalMs: this.walCheckpointIntervalMs,
        },
      });
      worker.unref();
      worker.on('error', () => {
        if (this.walCheckpointWorker === worker) {
          this.walCheckpointWorker = null;
          this.walWorkerSignal = null;
        }
      });
      worker.on('exit', () => {
        if (this.walCheckpointWorker === worker) {
          this.walCheckpointWorker = null;
          this.walWorkerSignal = null;
        }
      });
      this.walCheckpointWorker = worker;
      this.walWorkerSignal = signal;
      this.walWorkerSpawnCount += 1;
    } catch {
      // Fallback gracefully if worker_threads is unavailable
      try {
        this.raw.exec('PRAGMA wal_autocheckpoint = 1000;');
      } catch {
        // Ignore
      }
    }
  }

  private stopWalCheckpointWorkerSync(): void {
    const worker = this.walCheckpointWorker;
    const signal = this.walWorkerSignal;
    this.walCheckpointWorker = null;
    this.walWorkerSignal = null;
    if (!worker) return;

    let closedCleanly = false;
    if (signal) {
      const prev = Atomics.compareExchange(
        signal,
        0,
        WAL_SIGNAL_RUNNING,
        WAL_SIGNAL_STOP,
      );
      if (prev === WAL_SIGNAL_CLOSED) {
        closedCleanly = true;
      } else {
        if (prev === WAL_SIGNAL_RUNNING) {
          Atomics.notify(signal, 0);
        }
        const deadline = Date.now() + this.walWorkerCloseTimeoutMs;
        while (Atomics.load(signal, 0) !== WAL_SIGNAL_CLOSED) {
          const remaining = deadline - Date.now();
          if (remaining <= 0) break;
          Atomics.wait(signal, 0, WAL_SIGNAL_STOP, remaining);
        }
        closedCleanly = Atomics.load(signal, 0) === WAL_SIGNAL_CLOSED;
      }
    }
    this.walWorkerLastClosedCleanly = closedCleanly;
    if (!closedCleanly) {
      void worker.terminate().catch(() => {});
    }
  }

  public withGroupCommitSavepoint<T>(
    name: string,
    fn: () => T,
    options?: GroupCommitSavepointOptions,
  ): T {
    if (!this.isMemoryDb && !this.closed && !this.groupCommitActive) {
      try {
        this.raw.exec('BEGIN IMMEDIATE');
        this.groupCommitActive = true;
        this.groupCommitCount = 0;
        this.groupCommitBatchRollbackHooks = [];
        this.groupCommitTimer = setTimeout(() => {
          this.flushGroupCommit();
        }, FlashDatabase.GROUP_COMMIT_WINDOW_MS);
        this.groupCommitTimer.unref?.();
      } catch {
        // Already inside an external transaction; run plain savepoint
      }
    }
    const result = this.withSavepoint(name, fn);
    if (this.groupCommitActive) {
      if (options?.onRollback) {
        this.groupCommitBatchRollbackHooks.push(options.onRollback);
      }
      this.groupCommitCount += 1;
      this.groupCommitTotalWrites += 1;
      if (
        !this.walCheckpointWorker &&
        this.groupCommitTotalWrites >= this.walWorkerSpawnWrites
      ) {
        this.ensureWalCheckpointWorker();
      }
      if (this.groupCommitCount >= FlashDatabase.GROUP_COMMIT_MAX_BATCH) {
        this.flushGroupCommit();
      }
    }
    return result;
  }

  public onInvalidateCache(listener: CacheInvalidationListener): () => void {
    this.cacheInvalidationListeners.add(listener);
    return () => {
      this.cacheInvalidationListeners.delete(listener);
    };
  }

  private emitCacheInvalidation(scope: CacheInvalidationScope): void {
    for (const listener of this.cacheInvalidationListeners) {
      try {
        listener(scope);
      } catch {
        // Isolate cache invalidation listener failures
      }
    }
  }

  public getSchemaVersion(): number {
    const row = this.raw.prepare('PRAGMA user_version').get() as
      | { user_version?: number }
      | undefined;
    return Number(row?.user_version ?? 0);
  }

  public listAppliedMigrations(): SchemaMigrationRecord[] {
    return listSchemaMigrations(this.raw);
  }

  public getSettingsVersion(): number {
    return this.settingsVersion;
  }

  public getMembersVersion(): number {
    return this.membersVersion;
  }

  public bumpMembersVersion(): void {
    this.membersVersion += 1;
    this.emitCacheInvalidation('members');
  }

  public getMerchantCacheVersion(): number {
    return this.merchantCacheVersion;
  }

  public invalidateMerchantCache(): void {
    this.merchantCacheVersion += 1;
    this.emitCacheInvalidation('merchant');
  }

  public getChannelAccessCacheVersion(): number {
    return this.channelAccessCacheVersion;
  }

  public invalidateChannelAccessCache(): void {
    this.channelAccessCacheVersion += 1;
    this.emitCacheInvalidation('channel_access');
  }

  public recordSecurityAudit(entry: {
    actorUserId?: string | null;
    action: string;
    targetType: string;
    targetId: string;
    details?: Record<string, unknown>;
    now?: number;
  }): SecurityAuditLogItem {
    const id = `saud_${crypto.randomBytes(8).toString('hex')}`;
    const createdAt = entry.now ?? Date.now();
    const actorUserId = entry.actorUserId?.trim() || null;
    const details = entry.details ?? {};
    this.raw
      .prepare(
        `INSERT INTO security_audit_logs (
          id, created_at, actor_user_id, action, target_type, target_id, details_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        createdAt,
        actorUserId,
        entry.action,
        entry.targetType,
        entry.targetId,
        JSON.stringify(details),
      );
    return {
      id,
      createdAt,
      actorUserId,
      action: entry.action,
      targetType: entry.targetType,
      targetId: entry.targetId,
      details,
    };
  }

  public listSecurityAuditLogs(limit = 50): SecurityAuditLogItem[] {
    const safeLimit = Math.max(1, Math.min(500, Math.floor(limit)));
    const rows = toPlainArray(
      this.raw
        .prepare(
          `SELECT id, created_at, actor_user_id, action, target_type, target_id, details_json
           FROM security_audit_logs
           ORDER BY created_at DESC, id DESC
           LIMIT ?`,
        )
        .all(safeLimit) as Array<{
        id: string;
        created_at: number;
        actor_user_id: string | null;
        action: string;
        target_type: string;
        target_id: string;
        details_json: string;
      }>,
    );
    return rows.map((r) => {
      let details: Record<string, unknown> = {};
      try {
        const parsed = JSON.parse(r.details_json || '{}') as unknown;
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          details = parsed as Record<string, unknown>;
        }
      } catch {
        details = {};
      }
      return {
        id: String(r.id),
        createdAt: Number(r.created_at) || 0,
        actorUserId: r.actor_user_id ? String(r.actor_user_id) : null,
        action: String(r.action),
        targetType: String(r.target_type),
        targetId: String(r.target_id),
        details,
      };
    });
  }

  private seedDefaults(): void {
    const now = Date.now();
    const stmt = this.raw.prepare(
      'INSERT OR IGNORE INTO settings (key, value_json, updated_at) VALUES (?, ?, ?)',
    );
    for (const [key, value] of Object.entries(DEFAULT_SYSTEM_SETTINGS)) {
      stmt.run(key, JSON.stringify(value), now);
    }
  }

  public ping(): boolean {
    if (this.closed) return false;
    try {
      const row = this.raw.prepare('SELECT 1 AS ok').get() as
        | { ok: number }
        | undefined;
      return row?.ok === 1;
    } catch {
      return false;
    }
  }

  public getSettingRaw<T>(key: string): T | undefined {
    if (key === ADMIN_PASSWORD_SETTING_KEY && this.adminPasswordHashLoaded) {
      return this.cachedAdminPasswordHash as T | undefined;
    }

    const row = this.raw
      .prepare('SELECT value_json FROM settings WHERE key = ?')
      .get(key) as { value_json: string } | undefined;
    let parsed: T | undefined;
    if (row) {
      try {
        parsed = JSON.parse(row.value_json) as T;
      } catch {
        parsed = undefined;
      }
    }

    if (key === ADMIN_PASSWORD_SETTING_KEY) {
      this.cachedAdminPasswordHash =
        typeof parsed === 'string' ? parsed : undefined;
      this.adminPasswordHashLoaded = true;
    }

    return parsed;
  }

  public setSettingRaw(key: string, value: unknown): void {
    const now = Date.now();
    this.raw
      .prepare(
        `INSERT INTO settings (key, value_json, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET
           value_json = excluded.value_json,
           updated_at = excluded.updated_at`,
      )
      .run(key, JSON.stringify(value), now);
    this.cachedSettings = null;
    this.settingsVersion += 1;
    if (key === ADMIN_PASSWORD_SETTING_KEY) {
      this.adminPasswordHashLoaded = false;
      this.cachedAdminPasswordHash = undefined;
    }
    this.emitCacheInvalidation('settings');
  }

  public deleteSetting(key: string): boolean {
    const result = this.raw
      .prepare('DELETE FROM settings WHERE key = ?')
      .run(key);
    this.cachedSettings = null;
    this.settingsVersion += 1;
    if (key === ADMIN_PASSWORD_SETTING_KEY) {
      this.adminPasswordHashLoaded = false;
      this.cachedAdminPasswordHash = undefined;
    }
    this.emitCacheInvalidation('settings');
    return Number(result.changes) > 0;
  }

  public getSystemSettingsReadonly(): SystemSettings {
    if (this.cachedSettings) {
      return this.cachedSettings;
    }

    const rows = this.raw
      .prepare('SELECT key, value_json FROM settings')
      .all() as Array<{ key: string; value_json: string }>;
    const map = new Map<string, unknown>();
    for (const row of rows) {
      try {
        map.set(row.key, JSON.parse(row.value_json));
      } catch {
        // Ignore malformed JSON row
      }
    }

    const resolved = resolveSystemSettings(map);
    if (this.singleMerchant) {
      resolved.merchantOnboarding = 'closed';
      resolved.featureFlags = { ...DEFAULT_SYSTEM_SETTINGS.featureFlags };
      resolved.payments = {
        ...resolved.payments,
        withdrawal: { ...resolved.payments.withdrawal, mode: 'disabled' },
      };
    }
    this.cachedSettings = resolved;
    return resolved;
  }

  public getSystemSettings(): SystemSettings {
    return cloneSystemSettings(this.getSystemSettingsReadonly());
  }

  public updateSystemSettings(
    partial: Omit<
      Partial<SystemSettings>,
      | 'credits'
      | 'featureFlags'
      | 'observability'
      | 'activeHealthProbe'
      | 'announcement'
      | 'privacyRedaction'
      | 'moderation'
    > & {
      credits?: Partial<CreditsSettings>;
      featureFlags?: Partial<FeatureFlagsSettings>;
      observability?: Partial<ObservabilitySettings>;
      activeHealthProbe?: Partial<ActiveHealthProbeSettings>;
      announcement?: Partial<SystemAnnouncementSettings>;
      privacyRedaction?: Partial<PrivacyRedactionSettings>;
      moderation?: Partial<ModerationSettings>;
    },
  ): SystemSettings {
    const current = this.getSystemSettings();
    for (const [key, value] of Object.entries(partial)) {
      if (value === undefined) continue;
      if (this.singleMerchant) {
        if (key === 'merchantOnboarding' || key === 'featureFlags') continue;
        if (key === 'payments') {
          const saved = this.getSettingRaw<SystemSettings['payments']>('payments');
          this.setSettingRaw('payments', {
            ...(value as SystemSettings['payments']),
            withdrawal: saved?.withdrawal ?? current.payments.withdrawal,
          });
          continue;
        }
      }
      if (key === 'featureFlags' && typeof value === 'object' && value !== null) {
        this.setSettingRaw('featureFlags', {
          ...current.featureFlags,
          ...(value as Partial<FeatureFlagsSettings>),
        });
      } else if (
        key === 'observability' &&
        typeof value === 'object' &&
        value !== null
      ) {
        this.setSettingRaw('observability', {
          ...current.observability,
          ...(value as Partial<ObservabilitySettings>),
        });
      } else if (
        key === 'activeHealthProbe' &&
        typeof value === 'object' &&
        value !== null
      ) {
        this.setSettingRaw('activeHealthProbe', {
          ...current.activeHealthProbe,
          ...(value as Partial<ActiveHealthProbeSettings>),
        });
      } else if (
        key === 'announcement' &&
        typeof value === 'object' &&
        value !== null
      ) {
        const now = Date.now();
        const nextAnnouncement = sanitizeAnnouncementSettings(
          {
            ...current.announcement,
            ...(value as Partial<SystemAnnouncementSettings>),
            updatedAt: now,
          },
          current.announcement,
        );
        this.setSettingRaw('announcement', nextAnnouncement);
        const nextHistory = upsertAnnouncementHistory(
          current.announcementHistory,
          nextAnnouncement,
          current.announcement,
          now,
        );
        this.setSettingRaw('announcementHistory', nextHistory);
      } else if (key === 'announcementHistory' && Array.isArray(value)) {
        this.setSettingRaw(
          'announcementHistory',
          sanitizeAnnouncementHistory(value as AnnouncementHistoryItem[]),
        );
      } else if (
        key === 'privacyRedaction' &&
        typeof value === 'object' &&
        value !== null
      ) {
        this.setSettingRaw(
          'privacyRedaction',
          normalizePrivacyRedactionConfig({
            ...current.privacyRedaction,
            ...(value as Partial<PrivacyRedactionSettings>),
          }),
        );
      } else if (
        key === 'moderation' &&
        typeof value === 'object' &&
        value !== null
      ) {
        this.setSettingRaw(
          'moderation',
          normalizeModerationConfig({
            ...current.moderation,
            ...(value as Partial<ModerationSettings>),
          }),
        );
      } else if (
        key === 'credits' &&
        typeof value === 'object' &&
        value !== null
      ) {
        const patch = value as Partial<CreditsSettings>;
        const oldCredits = current.credits;
        const nextRecharge = sanitizePositiveRate(
          patch.rechargeCreditsPerCny ?? patch.perCny,
          oldCredits.rechargeCreditsPerCny,
        );
        const nextSale = sanitizePositiveRate(
          patch.saleCreditsPerCny,
          oldCredits.saleCreditsPerCny,
        );
        const nextUsd = sanitizePositiveRate(
          patch.upstreamUsdToCnyRate,
          oldCredits.upstreamUsdToCnyRate,
          1,
          50,
        );
        const nextRounding = normalizeCreditRoundingMode(
          patch.roundingMode ?? oldCredits.roundingMode,
        );
        const nextUnitName =
          typeof patch.unitName === 'string' && patch.unitName.trim()
            ? patch.unitName.trim().slice(0, 20)
            : oldCredits.unitName;

        const rateChanged =
          nextRecharge !== oldCredits.rechargeCreditsPerCny ||
          nextSale !== oldCredits.saleCreditsPerCny ||
          nextUsd !== oldCredits.upstreamUsdToCnyRate ||
          nextRounding !== oldCredits.roundingMode;

        let nextVersion = oldCredits.rateVersion;
        if (rateChanged) {
          // Lock in existing unmigrated bounded members at the OLD recharge rate
          // before activating the new rate so old balances never inflate/deflate.
          this.snapshotUnmigratedMembersBeforeRateChange(
            oldCredits.rechargeCreditsPerCny,
            oldCredits.rateVersion,
          );
          try {
            const ins = this.raw
              .prepare(
                `INSERT INTO credit_rate_versions (
                  recharge_credits_per_cny_micro, sale_credits_per_cny_micro,
                  upstream_usd_to_cny_micro, rounding_mode, effective_at, actor_user_id, note
                ) VALUES (?, ?, ?, ?, ?, NULL, '系统设置更新积分兑换比例')`,
              )
              .run(
                creditsPerCnyToMicro(nextRecharge),
                creditsPerCnyToMicro(nextSale),
                Math.max(1, Math.round(nextUsd * 1_000_000)),
                nextRounding,
                Date.now(),
              );
            nextVersion = Math.max(
              oldCredits.rateVersion + 1,
              Number(ins.lastInsertRowid) || oldCredits.rateVersion + 1,
            );
          } catch {
            nextVersion = oldCredits.rateVersion + 1;
          }
        }

        this.setSettingRaw('credits', {
          unitName: nextUnitName,
          perCny: nextRecharge,
          rechargeCreditsPerCny: nextRecharge,
          saleCreditsPerCny: nextSale,
          upstreamUsdToCnyRate: nextUsd,
          rateVersion: nextVersion,
          roundingMode: nextRounding,
        } satisfies CreditsSettings);
      } else if (key === 'routingGroups' && Array.isArray(value)) {
        this.setSettingRaw('routingGroups', normalizeRoutingGroups(value));
      } else if (key === 'media' && typeof value === 'object' && value !== null) {
        this.setSettingRaw('media', {
          ...current.media,
          ...(value as Partial<MediaGatewaySettings>),
        });
      } else {
        this.setSettingRaw(key, value);
      }
    }
    return this.getSystemSettings();
  }

  private snapshotUnmigratedMembersBeforeRateChange(
    oldRechargeCreditsPerCny: number,
    oldRateVersion: number,
  ): void {
    try {
      const hasTableRow = this.raw
        .prepare(
          "SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'wallet_credit_accounts' LIMIT 1",
        )
        .get() as { ok?: number } | undefined;
      if (!hasTableRow?.ok) return;

      const unmigrated = this.raw
        .prepare(
          `SELECT m.id, m.total_cost_limit_cny, m.earned_cny, m.used_cost_cny,
                  m.locked_cny, m.withdrawal_locked_cny, m.promo_credit_cny, m.promo_used_cny
           FROM members m
           LEFT JOIN wallet_credit_accounts w ON w.member_id = m.id
           WHERE w.member_id IS NULL`,
        )
        .all() as Array<{
        id: string;
        total_cost_limit_cny: number | null;
        earned_cny: number;
        used_cost_cny: number;
        locked_cny: number;
        withdrawal_locked_cny?: number;
        promo_credit_cny?: number;
        promo_used_cny?: number;
      }>;
      if (unmigrated.length === 0) return;

      const now = Date.now();
      const rateMicro = creditsPerCnyToMicro(oldRechargeCreditsPerCny);
      const ledgerSumStmt = this.raw.prepare(
        `SELECT COALESCE(SUM(ROUND(amount_cny * 1000000)), 0) AS s
         FROM ledger_entries WHERE account_type = 'wallet' AND account_id = ?`,
      );
      const insertAcctStmt = this.raw.prepare(
        `INSERT OR IGNORE INTO wallet_credit_accounts (
          member_id, paid_credits_micro, promo_credits_micro, locked_credits_micro,
          debt_credits_micro, migration_status, migration_baseline_credits_micro,
          migration_diff_credits_micro, migration_note, migrated_at, updated_at
        ) VALUES (?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?)`,
      );
      const insertLedStmt = this.raw.prepare(
        `INSERT OR IGNORE INTO credit_ledger_entries (
          id, created_at, idempotency_key, ref_type, ref_id,
          account_type, account_id, amount_credits_micro,
          cash_currency, cash_amount_minor, cash_amount_micro_cny,
          rate_version, credits_per_cny_micro, note
        ) VALUES (?, ?, ?, 'migration_opening', ?, ?, ?, ?, 'CNY', NULL, ?, ?, ?, ?)`,
      );

      for (const m of unmigrated) {
        const id = String(m.id);
        if (m.total_cost_limit_cny === null || m.total_cost_limit_cny === undefined) {
          insertAcctStmt.run(id, 0, 0, 0, 'unlimited', null, 0, '不限额账户', now, now);
          continue;
        }
        const spendMicro =
          Math.round(Number(m.total_cost_limit_cny) * 1_000_000) +
          Math.round(Number(m.earned_cny ?? 0) * 1_000_000) -
          Math.round(Number(m.used_cost_cny ?? 0) * 1_000_000) -
          Math.round(Number(m.locked_cny ?? 0) * 1_000_000) -
          Math.round(Number(m.withdrawal_locked_cny ?? 0) * 1_000_000);
        const ledMicro = Math.round(
          Number((ledgerSumStmt.get(id) as { s?: number } | undefined)?.s ?? 0),
        );
        const diffMicro = spendMicro - ledMicro;
        if (diffMicro !== 0) {
          insertAcctStmt.run(
            id,
            0,
            0,
            0,
            'paused_conflict',
            null,
            Math.round((diffMicro * rateMicro) / 1_000_000),
            `汇率变更前检测到余额与历史账本差额 ${diffMicro} 微元，暂停切换`,
            null,
            now,
          );
          continue;
        }
        const promoRemMicro = Math.max(
          0,
          Math.round(Number(m.promo_credit_cny ?? 0) * 1_000_000) -
            Math.round(Number(m.promo_used_cny ?? 0) * 1_000_000),
        );
        const posMicro = Math.max(0, spendMicro);
        const promoCnyMicro = Math.min(posMicro, promoRemMicro);
        const paidCnyMicro = posMicro - promoCnyMicro;
        const debtCnyMicro = spendMicro < 0 ? -spendMicro : 0;

        const paidCr = Math.round((paidCnyMicro * rateMicro) / 1_000_000);
        const promoCr = Math.round((promoCnyMicro * rateMicro) / 1_000_000);
        const debtCr = Math.round((debtCnyMicro * rateMicro) / 1_000_000);
        const baseline = paidCr + promoCr - debtCr;

        insertAcctStmt.run(
          id,
          paidCr,
          promoCr,
          debtCr,
          'migrated',
          baseline,
          0,
          `汇率变更前按历史比例 ${oldRechargeCreditsPerCny}/元 锁定存量积分`,
          now,
          now,
        );
        if (paidCr > 0) {
          insertLedStmt.run(
            `cld_${crypto.randomBytes(6).toString('hex')}`,
            now,
            `mig_open:${id}:paid:w`,
            id,
            'wallet_paid',
            id,
            paidCr,
            paidCnyMicro,
            oldRateVersion,
            rateMicro,
            `存量资产锁定（实付积分，比例 ${oldRechargeCreditsPerCny}/元）`,
          );
          insertLedStmt.run(
            `cld_${crypto.randomBytes(6).toString('hex')}`,
            now,
            `mig_open:${id}:paid:p`,
            id,
            'platform_issuance',
            'platform',
            -paidCr,
            paidCnyMicro,
            oldRateVersion,
            rateMicro,
            `存量资产锁定（实付积分，比例 ${oldRechargeCreditsPerCny}/元）`,
          );
        }
        if (promoCr > 0) {
          insertLedStmt.run(
            `cld_${crypto.randomBytes(6).toString('hex')}`,
            now,
            `mig_open:${id}:promo:w`,
            id,
            'wallet_promo',
            id,
            promoCr,
            promoCnyMicro,
            oldRateVersion,
            rateMicro,
            `存量资产锁定（通用赠金积分，比例 ${oldRechargeCreditsPerCny}/元）`,
          );
          insertLedStmt.run(
            `cld_${crypto.randomBytes(6).toString('hex')}`,
            now,
            `mig_open:${id}:promo:p`,
            id,
            'platform_promo',
            'platform',
            -promoCr,
            promoCnyMicro,
            oldRateVersion,
            rateMicro,
            `存量资产锁定（通用赠金积分，比例 ${oldRechargeCreditsPerCny}/元）`,
          );
        }
      }
    } catch {
      // Ignore if migration tables do not exist yet
    }
  }

  public invalidateSettingsCache(): void {
    this.cachedSettings = null;
    this.settingsVersion += 1;
    this.adminPasswordHashLoaded = false;
    this.cachedAdminPasswordHash = undefined;
    this.emitCacheInvalidation('settings');
  }

  public close(): void {
    if (this.closed) return;
    if (this.groupCommitTimer) {
      clearTimeout(this.groupCommitTimer);
      this.groupCommitTimer = null;
    }
    // Synchronously wait for the background WAL worker to close its own
    // DatabaseSync handle before flushing and running TRUNCATE checkpoint.
    this.stopWalCheckpointWorkerSync();
    this.flushGroupCommit();
    this.closed = true;
    if (!this.isMemoryDb) {
      try {
        this.raw.exec('PRAGMA wal_checkpoint(TRUNCATE);');
      } catch {
        // Best-effort WAL checkpoint before closing
      }
    }
    try {
      this.raw.close();
    } catch {
      // Ignore if database handle is already closed
    }
  }
}

export function toPlainObject<T extends Record<string, unknown>>(
  row: T | undefined,
): T | undefined {
  if (!row) return undefined;
  return { ...row };
}

export function toPlainArray<T extends Record<string, unknown>>(
  rows: T[],
): T[] {
  return rows.map((row) => ({ ...row }));
}
