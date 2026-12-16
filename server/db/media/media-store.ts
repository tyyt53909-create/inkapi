import crypto from 'node:crypto';
import type { ChannelMediaProfile } from '../../core/media/capabilities.js';
import {
  canTransitionMediaTaskStatus,
  type MediaAdapterId,
  type MediaExecutionStrategy,
  type MediaOperation,
  type MediaRequestDelivery,
  type MediaTaskInternalStatus,
} from '../../core/media/contracts.js';
import { randomHex } from '../crypto.js';
import { toPlainArray, toPlainObject, type FlashDatabase } from '../sqlite.js';

const TASK_PAYLOAD_PREFIX = 'mpay:v1:';

function deriveTaskPayloadKey(masterSecret: string): Buffer {
  return crypto
    .createHash('sha256')
    .update(`media-task-payload-aes-key:${masterSecret}`, 'utf8')
    .digest();
}

export function encryptTaskPayload(
  taskId: string,
  boundVersion: number,
  plaintext: string,
  masterSecret: string,
): string {
  if (!plaintext) return '';
  const key = deriveTaskPayloadKey(masterSecret);
  const iv = crypto.randomBytes(12);
  const aad = Buffer.from(`${taskId}:v${boundVersion}`, 'utf8');
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(aad);
  const encrypted = Buffer.concat([
    cipher.update(plaintext, 'utf8'),
    cipher.final(),
  ]);
  const tag = cipher.getAuthTag();
  return `${TASK_PAYLOAD_PREFIX}${boundVersion}:${iv.toString('hex')}:${tag.toString('hex')}:${encrypted.toString('hex')}`;
}

export function decryptTaskPayload(
  taskId: string,
  encoded: string,
  masterSecret: string,
): string {
  if (!encoded) return '';
  if (!encoded.startsWith(TASK_PAYLOAD_PREFIX)) {
    throw new Error('Invalid encrypted media task payload format');
  }
  const parts = encoded.slice(TASK_PAYLOAD_PREFIX.length).split(':');
  if (parts.length !== 4) {
    throw new Error('Malformed encrypted media task payload');
  }
  const [verStr, ivHex, tagHex, dataHex] = parts as [
    string,
    string,
    string,
    string,
  ];
  const boundVersion = Number(verStr);
  if (!Number.isInteger(boundVersion) || boundVersion < 1) {
    throw new Error('Invalid media task payload bound version');
  }
  const key = deriveTaskPayloadKey(masterSecret);
  const iv = Buffer.from(ivHex, 'hex');
  const tag = Buffer.from(tagHex, 'hex');
  const aad = Buffer.from(`${taskId}:v${boundVersion}`, 'utf8');
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv, {
    authTagLength: 16,
  });
  decipher.setAAD(aad);
  decipher.setAuthTag(tag);
  const decrypted = Buffer.concat([
    decipher.update(Buffer.from(dataHex, 'hex')),
    decipher.final(),
  ]);
  return decrypted.toString('utf8');
}

export type MediaAssetRole = 'input' | 'mask' | 'output';
export type MediaAssetVisibility = 'staging' | 'published' | 'expired' | 'deleted';
export type MediaAttemptState =
  | 'sending'
  | 'accepted'
  | 'completed'
  | 'failed'
  | 'uncertain';
export type MediaTaskAuthMode = 'test_stub' | 'four_tier_hold';

export interface MediaTaskRecord {
  id: string;
  requestId: string;
  principalScope: string;
  idempotencyHash: string;
  requestDigest: string;
  ownerUserId: string | null;
  apiKeyId: string | null;
  walletMemberId: string | null;
  channelId: string;
  profileId: string;
  operation: MediaOperation;
  deliveryMode: MediaRequestDelivery;
  executionStrategy: MediaExecutionStrategy;
  rawRequestedModel: string;
  resolvedModel: string;
  status: MediaTaskInternalStatus;
  version: number;
  leaseOwner: string | null;
  leaseToken: number;
  leaseUntil: number | null;
  nextRunAt: number;
  deadlineAt: number;
  holdExpiresAt: number;
  cancelRequestedAt: number | null;
  attemptCount: number;
  pollCount: number;
  collectRetryCount: number;
  progressPct: number | null;
  profileSnapshotJson: string;
  encryptedPayload: string;
  parentTaskId: string | null;
  errorCode: string;
  errorMessage: string;
  authMode: MediaTaskAuthMode;
  createdAt: number;
  updatedAt: number;
  completedAt: number | null;
}

export interface MediaAttemptRecord {
  id: string;
  taskId: string;
  attemptNo: number;
  channelId: string;
  upstreamModel: string;
  adapterId: MediaAdapterId;
  trustedInstance: string;
  credentialRef: string;
  state: MediaAttemptState;
  sendStartedAt: number;
  acceptedAt: number | null;
  upstreamTaskId: string | null;
  upstreamRequestId: string | null;
  acceptanceEvidenceJson: string;
  costEvidenceJson: string;
  errorCode: string;
  errorSummary: string;
  createdAt: number;
  updatedAt: number;
}

export interface MediaAssetRecord {
  id: string;
  taskId: string;
  ownerUserId: string | null;
  apiKeyId: string | null;
  principalScope: string;
  role: MediaAssetRole;
  seq: number;
  objectKey: string;
  mimeType: string;
  bytes: number;
  width: number | null;
  height: number | null;
  sha256: string;
  visibility: MediaAssetVisibility;
  expiresAt: number;
  createdAt: number;
  updatedAt: number;
}

export interface MediaEventRecord {
  id: string;
  taskId: string;
  eventKey: string;
  eventType: string;
  source: string;
  taskVersion: number;
  fromStatus: string | null;
  toStatus: string | null;
  reason: string;
  metaJson: string;
  createdAt: number;
}

export interface CreateMediaTaskInput {
  id?: string;
  requestId?: string;
  principalScope: string;
  idempotencyHash: string;
  requestDigest: string;
  ownerUserId?: string | null;
  apiKeyId?: string | null;
  walletMemberId?: string | null;
  channelId: string;
  profileId: string;
  operation: MediaOperation;
  deliveryMode: MediaRequestDelivery;
  executionStrategy: MediaExecutionStrategy;
  rawRequestedModel: string;
  resolvedModel: string;
  nextRunAt: number;
  deadlineAt: number;
  holdExpiresAt: number;
  profileSnapshotJson: string;
  plaintextPayload?: string;
  parentTaskId?: string | null;
  authMode: MediaTaskAuthMode;
  now?: number;
}

export type CreateOrReplayTaskResult =
  | { kind: 'created'; task: MediaTaskRecord }
  | { kind: 'replayed'; task: MediaTaskRecord }
  | { kind: 'conflict'; existingTaskId: string };

export interface MediaLeaseHandle {
  taskId: string;
  workerId: string;
  leaseToken: number;
  version: number;
}

export interface StartupRecoverySummary {
  requeuedBeforeSubmit: number;
  resumedRunningWithRemoteId: number;
  movedToReconcilingUncertain: number;
  releasedExpiredLeases: number;
}

export function isUniqueConstraintError(err: unknown): boolean {
  return (
    err instanceof Error &&
    err.message.toLowerCase().includes('unique constraint failed')
  );
}

export function mapTaskRow(raw: Record<string, unknown>): MediaTaskRecord {
  return {
    id: String(raw.id),
    requestId: String(raw.request_id),
    principalScope: String(raw.principal_scope),
    idempotencyHash: String(raw.idempotency_hash),
    requestDigest: String(raw.request_digest),
    ownerUserId: raw.owner_user_id ? String(raw.owner_user_id) : null,
    apiKeyId: raw.api_key_id ? String(raw.api_key_id) : null,
    walletMemberId: raw.wallet_member_id ? String(raw.wallet_member_id) : null,
    channelId: String(raw.channel_id),
    profileId: String(raw.profile_id),
    operation: String(raw.operation) as MediaOperation,
    deliveryMode: String(raw.delivery_mode) as MediaRequestDelivery,
    executionStrategy: String(raw.execution_strategy) as MediaExecutionStrategy,
    rawRequestedModel: String(raw.raw_requested_model),
    resolvedModel: String(raw.resolved_model),
    status: String(raw.status) as MediaTaskInternalStatus,
    version: Math.trunc(Number(raw.version ?? 1)),
    leaseOwner: raw.lease_owner ? String(raw.lease_owner) : null,
    leaseToken: Math.trunc(Number(raw.lease_token ?? 0)),
    leaseUntil:
      raw.lease_until !== null && raw.lease_until !== undefined
        ? Math.trunc(Number(raw.lease_until))
        : null,
    nextRunAt: Math.trunc(Number(raw.next_run_at ?? 0)),
    deadlineAt: Math.trunc(Number(raw.deadline_at ?? 0)),
    holdExpiresAt: Math.trunc(Number(raw.hold_expires_at ?? 0)),
    cancelRequestedAt:
      raw.cancel_requested_at !== null && raw.cancel_requested_at !== undefined
        ? Math.trunc(Number(raw.cancel_requested_at))
        : null,
    attemptCount: Math.trunc(Number(raw.attempt_count ?? 0)),
    pollCount: Math.trunc(Number(raw.poll_count ?? 0)),
    collectRetryCount: Math.trunc(Number(raw.collect_retry_count ?? 0)),
    progressPct:
      raw.progress_pct !== null && raw.progress_pct !== undefined
        ? Math.trunc(Number(raw.progress_pct))
        : null,
    profileSnapshotJson: String(raw.profile_snapshot_json ?? '{}'),
    encryptedPayload: String(raw.encrypted_payload ?? ''),
    parentTaskId: raw.parent_task_id ? String(raw.parent_task_id) : null,
    errorCode: String(raw.error_code ?? ''),
    errorMessage: String(raw.error_message ?? ''),
    authMode:
      raw.auth_mode === 'four_tier_hold' ? 'four_tier_hold' : 'test_stub',
    createdAt: Math.trunc(Number(raw.created_at ?? 0)),
    updatedAt: Math.trunc(Number(raw.updated_at ?? 0)),
    completedAt:
      raw.completed_at !== null && raw.completed_at !== undefined
        ? Math.trunc(Number(raw.completed_at))
        : null,
  };
}

export function mapAttemptRow(raw: Record<string, unknown>): MediaAttemptRecord {
  return {
    id: String(raw.id),
    taskId: String(raw.task_id),
    attemptNo: Math.trunc(Number(raw.attempt_no ?? 1)),
    channelId: String(raw.channel_id),
    upstreamModel: String(raw.upstream_model),
    adapterId: String(raw.adapter_id) as MediaAdapterId,
    trustedInstance: String(raw.trusted_instance ?? ''),
    credentialRef: String(raw.credential_ref ?? ''),
    state: String(raw.state) as MediaAttemptState,
    sendStartedAt: Math.trunc(Number(raw.send_started_at ?? 0)),
    acceptedAt:
      raw.accepted_at !== null && raw.accepted_at !== undefined
        ? Math.trunc(Number(raw.accepted_at))
        : null,
    upstreamTaskId: raw.upstream_task_id ? String(raw.upstream_task_id) : null,
    upstreamRequestId: raw.upstream_request_id
      ? String(raw.upstream_request_id)
      : null,
    acceptanceEvidenceJson: String(raw.acceptance_evidence_json ?? '{}'),
    costEvidenceJson: String(raw.cost_evidence_json ?? '{}'),
    errorCode: String(raw.error_code ?? ''),
    errorSummary: String(raw.error_summary ?? ''),
    createdAt: Math.trunc(Number(raw.created_at ?? 0)),
    updatedAt: Math.trunc(Number(raw.updated_at ?? 0)),
  };
}

export function mapAssetRow(raw: Record<string, unknown>): MediaAssetRecord {
  return {
    id: String(raw.id),
    taskId: String(raw.task_id),
    ownerUserId: raw.owner_user_id ? String(raw.owner_user_id) : null,
    apiKeyId: raw.api_key_id ? String(raw.api_key_id) : null,
    principalScope: String(raw.principal_scope),
    role: String(raw.role) as MediaAssetRole,
    seq: Math.trunc(Number(raw.seq ?? 0)),
    objectKey: String(raw.object_key),
    mimeType: String(raw.mime_type),
    bytes: Math.trunc(Number(raw.bytes ?? 0)),
    width:
      raw.width !== null && raw.width !== undefined
        ? Math.trunc(Number(raw.width))
        : null,
    height:
      raw.height !== null && raw.height !== undefined
        ? Math.trunc(Number(raw.height))
        : null,
    sha256: String(raw.sha256),
    visibility: String(raw.visibility) as MediaAssetVisibility,
    expiresAt: Math.trunc(Number(raw.expires_at ?? 0)),
    createdAt: Math.trunc(Number(raw.created_at ?? 0)),
    updatedAt: Math.trunc(Number(raw.updated_at ?? 0)),
  };
}

function mapEventRow(raw: Record<string, unknown>): MediaEventRecord {
  return {
    id: String(raw.id),
    taskId: String(raw.task_id),
    eventKey: String(raw.event_key),
    eventType: String(raw.event_type),
    source: String(raw.source),
    taskVersion: Math.trunc(Number(raw.task_version ?? 1)),
    fromStatus: raw.from_status ? String(raw.from_status) : null,
    toStatus: raw.to_status ? String(raw.to_status) : null,
    reason: String(raw.reason ?? ''),
    metaJson: String(raw.meta_json ?? '{}'),
    createdAt: Math.trunc(Number(raw.created_at ?? 0)),
  };
}

export class MediaStore {
  constructor(
    protected readonly db: FlashDatabase,
    protected readonly masterSecret: string,
  ) {}

  /**
   * Executes a short, synchronous explicit `BEGIN IMMEDIATE` transaction after
   * flushing any pending WAL group-commit batch. Never holds transactions across
   * network or file I/O.
   */
  public runImmediateTx<T>(fn: () => T): T {
    this.db.flushGroupCommit({ rethrow: true });
    let startedExplicit = false;
    try {
      this.db.raw.exec('BEGIN IMMEDIATE');
      startedExplicit = true;
    } catch {
      // Already nested inside an active transaction -> isolate via savepoint
      return this.db.withSavepoint(`sp_media_${randomHex(4)}`, fn);
    }
    try {
      const result = fn();
      this.db.raw.exec('COMMIT');
      return result;
    } catch (err) {
      if (startedExplicit) {
        try {
          this.db.raw.exec('ROLLBACK');
        } catch {
          // ignore rollback failure
        }
      }
      throw err;
    }
  }

  public decryptPayloadForTask(task: Pick<MediaTaskRecord, 'id' | 'encryptedPayload'>): string {
    return decryptTaskPayload(task.id, task.encryptedPayload, this.masterSecret);
  }

  // ==========================================================================
  // Channel Media Profiles
  // ==========================================================================

  public upsertMediaProfile(profile: ChannelMediaProfile, now = Date.now()): void {
    this.runImmediateTx(() => {
      this.db.raw
        .prepare(
          `INSERT INTO media_profiles (
            id, version, channel_id, entry_model, upstream_model, operation,
            adapter_id, credential_group, enabled, verified_at, config_json,
            created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(id) DO UPDATE SET
            version = excluded.version,
            channel_id = excluded.channel_id,
            entry_model = excluded.entry_model,
            upstream_model = excluded.upstream_model,
            operation = excluded.operation,
            adapter_id = excluded.adapter_id,
            credential_group = excluded.credential_group,
            enabled = excluded.enabled,
            verified_at = excluded.verified_at,
            config_json = excluded.config_json,
            updated_at = excluded.updated_at`,
        )
        .run(
          profile.id,
          profile.version,
          profile.channelId,
          profile.entryModel,
          profile.upstreamModel,
          profile.operation,
          profile.adapterId,
          profile.credentialGroup,
          profile.enabled ? 1 : 0,
          profile.verifiedAt,
          JSON.stringify(profile),
          now,
          now,
        );
    });
  }

  public getMediaProfile(id: string): ChannelMediaProfile | null {
    const row = toPlainObject(
      this.db.raw
        .prepare('SELECT config_json FROM media_profiles WHERE id = ? LIMIT 1')
        .get(id) as Record<string, unknown> | undefined,
    );
    if (!row?.config_json) return null;
    return JSON.parse(String(row.config_json)) as ChannelMediaProfile;
  }

  public listMediaProfiles(filter?: {
    channelId?: string;
    operation?: MediaOperation;
    onlyEnabled?: boolean;
  }): ChannelMediaProfile[] {
    const clauses: string[] = [];
    const params: Array<string | number> = [];
    if (filter?.channelId) {
      clauses.push('channel_id = ?');
      params.push(filter.channelId);
    }
    if (filter?.operation) {
      clauses.push('operation = ?');
      params.push(filter.operation);
    }
    if (filter?.onlyEnabled) {
      clauses.push('enabled = 1');
    }
    const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = toPlainArray(
      this.db.raw
        .prepare(
          `SELECT config_json FROM media_profiles ${whereSql} ORDER BY created_at ASC`,
        )
        .all(...params) as Array<Record<string, unknown>>,
    );
    return rows.map((r) => JSON.parse(String(r.config_json)) as ChannelMediaProfile);
  }

  public deleteMediaProfile(channelId: string, profileId: string): boolean {
    return this.runImmediateTx(() => {
      const info = this.db.raw
        .prepare('DELETE FROM media_profiles WHERE id = ? AND channel_id = ?')
        .run(profileId, channelId);
      return Number(info.changes ?? 0) > 0;
    });
  }

  public countActiveTasksForChannel(channelId: string): number {
    const row = toPlainObject(
      this.db.raw
        .prepare(
          `SELECT COUNT(*) AS cnt FROM media_tasks
           WHERE channel_id = ?
             AND status NOT IN ('succeeded', 'failed', 'cancelled')`,
        )
        .get(channelId) as Record<string, unknown> | undefined,
    );
    return Math.trunc(Number(row?.cnt ?? 0));
  }

  // ==========================================================================
  // Append-Only Events Helper
  // ==========================================================================

  protected appendEventInTx(params: {
    taskId: string;
    eventKey: string;
    eventType: string;
    source: string;
    taskVersion: number;
    fromStatus?: string | null;
    toStatus?: string | null;
    reason?: string;
    meta?: Record<string, unknown>;
    now: number;
    /** Optional in-transaction callback executed only when transitioning into a terminal state (`failed` / `cancelled`). */
    onTerminalInTx?: (task: MediaTaskRecord) => void;
  }): void {
    this.db.raw
      .prepare(
        `INSERT OR IGNORE INTO media_events (
          id, task_id, event_key, event_type, source, task_version,
          from_status, to_status, reason, meta_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        `mev_${randomHex(6)}`,
        params.taskId,
        params.eventKey,
        params.eventType,
        params.source,
        params.taskVersion,
        params.fromStatus ?? null,
        params.toStatus ?? null,
        (params.reason ?? '').slice(0, 400),
        JSON.stringify(params.meta ?? {}),
        params.now,
      );
  }

  public listTaskEvents(taskId: string): MediaEventRecord[] {
    const rows = toPlainArray(
      this.db.raw
        .prepare(
          'SELECT * FROM media_events WHERE task_id = ? ORDER BY created_at ASC, rowid ASC',
        )
        .all(taskId) as Array<Record<string, unknown>>,
    );
    return rows.map(mapEventRow);
  }

  // ==========================================================================
  // Tasks — Creation, Idempotent Replay, Conflict & Queries
  // ==========================================================================

  public getTaskById(taskId: string): MediaTaskRecord | null {
    const row = toPlainObject(
      this.db.raw
        .prepare('SELECT * FROM media_tasks WHERE id = ? LIMIT 1')
        .get(taskId) as Record<string, unknown> | undefined,
    );
    return row ? mapTaskRow(row) : null;
  }

  public getTaskForPrincipal(
    taskId: string,
    principalScope: string,
  ): MediaTaskRecord | null {
    const row = toPlainObject(
      this.db.raw
        .prepare(
          'SELECT * FROM media_tasks WHERE id = ? AND principal_scope = ? LIMIT 1',
        )
        .get(taskId, principalScope) as Record<string, unknown> | undefined,
    );
    return row ? mapTaskRow(row) : null;
  }

  public listTasksForPrincipal(
    principalScope: string,
    limit = 20,
  ): MediaTaskRecord[] {
    const safeLimit = Math.max(1, Math.min(100, Math.trunc(limit)));
    const rows = toPlainArray(
      this.db.raw
        .prepare(
          `SELECT * FROM media_tasks
           WHERE principal_scope = ?
           ORDER BY created_at DESC, rowid DESC
           LIMIT ?`,
        )
        .all(principalScope, safeLimit) as Array<Record<string, unknown>>,
    );
    return rows.map(mapTaskRow);
  }

  public getTaskForOwnerUser(
    taskId: string,
    ownerUserId: string,
  ): MediaTaskRecord | null {
    const row = toPlainObject(
      this.db.raw
        .prepare(
          'SELECT * FROM media_tasks WHERE id = ? AND owner_user_id = ? LIMIT 1',
        )
        .get(taskId, ownerUserId) as Record<string, unknown> | undefined,
    );
    return row ? mapTaskRow(row) : null;
  }

  public listTasksForOwnerUser(
    ownerUserId: string,
    opts?: {
      status?: string;
      operation?: string;
      limit?: number;
      offset?: number;
    },
  ): { items: MediaTaskRecord[]; total: number } {
    const safeLimit = Math.max(1, Math.min(100, Math.trunc(opts?.limit ?? 30)));
    const safeOffset = Math.max(0, Math.trunc(opts?.offset ?? 0));
    const clauses = ['owner_user_id = ?'];
    const params: Array<string | number> = [ownerUserId];
    if (opts?.status && opts.status !== 'all') {
      if (opts.status === 'processing') {
        clauses.push(
          "status IN ('queued', 'submitting', 'running', 'collecting', 'settling', 'reconciling')",
        );
      } else if (opts.status === 'completed') {
        clauses.push("status = 'succeeded'");
      } else {
        clauses.push('status = ?');
        params.push(opts.status);
      }
    }
    if (opts?.operation && opts.operation !== 'all') {
      clauses.push('operation = ?');
      params.push(opts.operation);
    }
    const whereSql = `WHERE ${clauses.join(' AND ')}`;
    const countRow = toPlainObject(
      this.db.raw
        .prepare(`SELECT COUNT(*) AS cnt FROM media_tasks ${whereSql}`)
        .get(...params) as Record<string, unknown> | undefined,
    );
    const rows = toPlainArray(
      this.db.raw
        .prepare(
          `SELECT * FROM media_tasks
           ${whereSql}
           ORDER BY created_at DESC, rowid DESC
           LIMIT ? OFFSET ?`,
        )
        .all(...params, safeLimit, safeOffset) as Array<Record<string, unknown>>,
    );
    return {
      items: rows.map(mapTaskRow),
      total: Math.trunc(Number(countRow?.cnt ?? 0)),
    };
  }

  public getAssetForOwnerUser(
    assetId: string,
    ownerUserId: string,
  ): MediaAssetRecord | null {
    const row = toPlainObject(
      this.db.raw
        .prepare(
          'SELECT * FROM media_assets WHERE id = ? AND owner_user_id = ? LIMIT 1',
        )
        .get(assetId, ownerUserId) as Record<string, unknown> | undefined,
    );
    return row ? mapAssetRow(row) : null;
  }

  public listTasksForAdmin(opts?: {
    status?: string;
    channelId?: string;
    onlyAbnormal?: boolean;
    limit?: number;
    offset?: number;
  }): { items: MediaTaskRecord[]; total: number } {
    const safeLimit = Math.max(1, Math.min(100, Math.trunc(opts?.limit ?? 50)));
    const safeOffset = Math.max(0, Math.trunc(opts?.offset ?? 0));
    const clauses: string[] = [];
    const params: Array<string | number> = [];
    if (opts?.channelId) {
      clauses.push('channel_id = ?');
      params.push(opts.channelId);
    }
    if (opts?.onlyAbnormal) {
      clauses.push("status IN ('reconciling', 'failed')");
    } else if (opts?.status && opts.status !== 'all') {
      if (opts.status === 'active') {
        clauses.push(
          "status IN ('queued', 'submitting', 'running', 'collecting', 'settling', 'reconciling')",
        );
      } else {
        clauses.push('status = ?');
        params.push(opts.status);
      }
    }
    const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const countRow = toPlainObject(
      this.db.raw
        .prepare(`SELECT COUNT(*) AS cnt FROM media_tasks ${whereSql}`)
        .get(...params) as Record<string, unknown> | undefined,
    );
    const rows = toPlainArray(
      this.db.raw
        .prepare(
          `SELECT * FROM media_tasks
           ${whereSql}
           ORDER BY
             CASE WHEN status = 'reconciling' THEN 0 WHEN status IN ('queued','submitting','running','collecting','settling') THEN 1 ELSE 2 END ASC,
             updated_at DESC
           LIMIT ? OFFSET ?`,
        )
        .all(...params, safeLimit, safeOffset) as Array<Record<string, unknown>>,
    );
    return {
      items: rows.map(mapTaskRow),
      total: Math.trunc(Number(countRow?.cnt ?? 0)),
    };
  }

  public adminRecoverReconcilingTask(params: {
    taskId: string;
    toStatus: 'collecting' | 'running' | 'failed';
    reason: string;
    actorId: string;
    now?: number;
    onTerminalInTx?: (task: MediaTaskRecord) => void;
  }):
    | { ok: true; task: MediaTaskRecord; inputObjectKeysToDelete: string[] }
    | { ok: false; reason: string } {
    const now = Math.trunc(params.now ?? Date.now());
    return this.runImmediateTx(() => {
      const task = this.getTaskById(params.taskId);
      if (!task) return { ok: false, reason: 'task_not_found' };
      if (task.status !== 'reconciling') {
        return {
          ok: false,
          reason: `invalid_status:${task.status}`,
        };
      }
      if (!canTransitionMediaTaskStatus(task.status, params.toStatus)) {
        return { ok: false, reason: 'transition_disallowed' };
      }

      if (params.toStatus === 'running') {
        const latest = this.getLatestTaskAttempt(task.id);
        if (!latest?.upstreamTaskId) {
          return { ok: false, reason: 'missing_upstream_task_id' };
        }
        const nextVersion = task.version + 1;
        const nextDeadline = Math.max(task.deadlineAt, now + 5 * 60_000);
        this.db.raw
          .prepare(
            `UPDATE media_tasks
             SET status = 'running',
                 version = ?,
                 lease_owner = NULL,
                 lease_until = NULL,
                 next_run_at = ?,
                 deadline_at = ?,
                 error_code = '',
                 error_message = '',
                 updated_at = ?
             WHERE id = ? AND version = ?`,
          )
          .run(nextVersion, now, nextDeadline, now, task.id, task.version);
        this.appendEventInTx({
          taskId: task.id,
          eventKey: `admin_repoll:${nextVersion}:${now}`,
          eventType: 'admin_repoll',
          source: `operator:${params.actorId}`,
          taskVersion: nextVersion,
          fromStatus: task.status,
          toStatus: 'running',
          reason: params.reason || 'operator triggered re-poll',
          now,
        });
        const updated = this.getTaskById(task.id)!;
        return { ok: true, task: updated, inputObjectKeysToDelete: [] };
      }

      if (params.toStatus === 'collecting') {
        const nextVersion = task.version + 1;
        this.db.raw
          .prepare(
            `UPDATE media_tasks
             SET status = 'collecting',
                 version = ?,
                 lease_owner = NULL,
                 lease_until = NULL,
                 collect_retry_count = 0,
                 next_run_at = ?,
                 error_code = '',
                 error_message = '',
                 updated_at = ?
             WHERE id = ? AND version = ?`,
          )
          .run(nextVersion, now, now, task.id, task.version);
        this.appendEventInTx({
          taskId: task.id,
          eventKey: `admin_retry_collect:${nextVersion}:${now}`,
          eventType: 'admin_retry_collect',
          source: `operator:${params.actorId}`,
          taskVersion: nextVersion,
          fromStatus: task.status,
          toStatus: 'collecting',
          reason: params.reason || 'operator triggered collect retry',
          now,
        });
        const updated = this.getTaskById(task.id)!;
        return { ok: true, task: updated, inputObjectKeysToDelete: [] };
      }

      // Manual release -> failed (releases holds atomically inside this tx!)
      const nextVersion = task.version + 1;
      const inputKeys = toPlainArray(
        this.db.raw
          .prepare(
            `SELECT object_key FROM media_assets
             WHERE task_id = ? AND role IN ('input', 'mask')`,
          )
          .all(task.id) as Array<Record<string, unknown>>,
      ).map((r) => String(r.object_key));

      this.db.raw
        .prepare(
          `UPDATE media_tasks
           SET status = 'failed',
               version = ?,
               lease_owner = NULL,
               lease_until = NULL,
               encrypted_payload = '',
               error_code = 'operator_released_hold',
               error_message = ?,
               completed_at = ?,
               updated_at = ?
           WHERE id = ? AND version = ?`,
        )
        .run(
          nextVersion,
          (params.reason || 'Operator confirmed non-delivery and released hold.').slice(0, 300),
          now,
          now,
          task.id,
          task.version,
        );
      this.db.raw
        .prepare(
          `DELETE FROM media_assets
           WHERE task_id = ? AND role IN ('input', 'mask')`,
        )
        .run(task.id);
      this.appendEventInTx({
        taskId: task.id,
        eventKey: `admin_release_hold:${nextVersion}`,
        eventType: 'admin_release_hold',
        source: `operator:${params.actorId}`,
        taskVersion: nextVersion,
        fromStatus: task.status,
        toStatus: 'failed',
        reason: params.reason || 'operator manually released reconciling hold',
        now,
      });
      const updated = this.getTaskById(task.id)!;
      params.onTerminalInTx?.(updated);
      return { ok: true, task: updated, inputObjectKeysToDelete: inputKeys };
    });
  }

  public getChannelMediaStats(): Array<{
    channelId: string;
    totalTasks: number;
    succeededTasks: number;
    failedTasks: number;
    cancelledTasks: number;
    reconcilingTasks: number;
    activeTasks: number;
    avgTotalDurationMs: number | null;
    avgQueueWaitMs: number | null;
    activeHoldMicroCny: number;
    reconcilingHoldMicroCny: number;
    assetBytes: number;
    assetCount: number;
  }> {
    const taskRows = toPlainArray(
      this.db.raw
        .prepare(
          `SELECT
            channel_id,
            COUNT(*) AS total_tasks,
            SUM(CASE WHEN status = 'succeeded' THEN 1 ELSE 0 END) AS succeeded_tasks,
            SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS failed_tasks,
            SUM(CASE WHEN status = 'cancelled' THEN 1 ELSE 0 END) AS cancelled_tasks,
            SUM(CASE WHEN status = 'reconciling' THEN 1 ELSE 0 END) AS reconciling_tasks,
            SUM(CASE WHEN status NOT IN ('succeeded', 'failed', 'cancelled') THEN 1 ELSE 0 END) AS active_tasks,
            AVG(CASE WHEN status = 'succeeded' AND completed_at IS NOT NULL THEN MAX(0, completed_at - created_at) ELSE NULL END) AS avg_total_ms
           FROM media_tasks
           GROUP BY channel_id`,
        )
        .all() as Array<Record<string, unknown>>,
    );

    const queueWaitRows = toPlainArray(
      this.db.raw
        .prepare(
          `SELECT t.channel_id, AVG(MAX(0, a.send_started_at - t.created_at)) AS avg_queue_ms
           FROM media_tasks t
           JOIN media_attempts a ON a.task_id = t.id AND a.attempt_no = 1
           GROUP BY t.channel_id`,
        )
        .all() as Array<Record<string, unknown>>,
    );
    const queueMap = new Map<string, number>();
    for (const r of queueWaitRows) {
      if (r.avg_queue_ms !== null && r.avg_queue_ms !== undefined) {
        queueMap.set(String(r.channel_id), Math.round(Number(r.avg_queue_ms)));
      }
    }

    const holdRows = toPlainArray(
      this.db.raw
        .prepare(
          `SELECT
            t.channel_id,
            COALESCE(SUM(h.reserved_micro_cny - h.settled_micro_cny - h.released_micro_cny), 0) AS active_hold_micro,
            COALESCE(SUM(CASE WHEN t.status = 'reconciling' THEN (h.reserved_micro_cny - h.settled_micro_cny - h.released_micro_cny) ELSE 0 END), 0) AS reconciling_hold_micro
           FROM media_holds h
           JOIN media_tasks t ON t.id = h.task_id
           WHERE h.status = 'active'
           GROUP BY t.channel_id`,
        )
        .all() as Array<Record<string, unknown>>,
    );
    const holdMap = new Map<
      string,
      { active: number; reconciling: number }
    >();
    for (const r of holdRows) {
      holdMap.set(String(r.channel_id), {
        active: Math.trunc(Number(r.active_hold_micro ?? 0)),
        reconciling: Math.trunc(Number(r.reconciling_hold_micro ?? 0)),
      });
    }

    const assetRows = toPlainArray(
      this.db.raw
        .prepare(
          `SELECT
            t.channel_id,
            COUNT(a.id) AS asset_count,
            COALESCE(SUM(a.bytes), 0) AS asset_bytes
           FROM media_assets a
           JOIN media_tasks t ON t.id = a.task_id
           WHERE a.visibility IN ('staging', 'published')
           GROUP BY t.channel_id`,
        )
        .all() as Array<Record<string, unknown>>,
    );
    const assetMap = new Map<string, { count: number; bytes: number }>();
    for (const r of assetRows) {
      assetMap.set(String(r.channel_id), {
        count: Math.trunc(Number(r.asset_count ?? 0)),
        bytes: Math.trunc(Number(r.asset_bytes ?? 0)),
      });
    }

    return taskRows.map((r) => {
      const chId = String(r.channel_id);
      const h = holdMap.get(chId);
      const a = assetMap.get(chId);
      return {
        channelId: chId,
        totalTasks: Math.trunc(Number(r.total_tasks ?? 0)),
        succeededTasks: Math.trunc(Number(r.succeeded_tasks ?? 0)),
        failedTasks: Math.trunc(Number(r.failed_tasks ?? 0)),
        cancelledTasks: Math.trunc(Number(r.cancelled_tasks ?? 0)),
        reconcilingTasks: Math.trunc(Number(r.reconciling_tasks ?? 0)),
        activeTasks: Math.trunc(Number(r.active_tasks ?? 0)),
        avgTotalDurationMs:
          r.avg_total_ms !== null && r.avg_total_ms !== undefined
            ? Math.round(Number(r.avg_total_ms))
            : null,
        avgQueueWaitMs: queueMap.get(chId) ?? null,
        activeHoldMicroCny: h?.active ?? 0,
        reconcilingHoldMicroCny: h?.reconciling ?? 0,
        assetBytes: a?.bytes ?? 0,
        assetCount: a?.count ?? 0,
      };
    });
  }

  public getLatestTaskAttempt(taskId: string): MediaAttemptRecord | null {
    const row = toPlainObject(
      this.db.raw
        .prepare(
          'SELECT * FROM media_attempts WHERE task_id = ? ORDER BY attempt_no DESC LIMIT 1',
        )
        .get(taskId) as Record<string, unknown> | undefined,
    );
    return row ? mapAttemptRow(row) : null;
  }
}
