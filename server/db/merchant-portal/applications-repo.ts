import crypto from 'node:crypto';
import {
  IdentityConflictError,
  IdentityValidationError,
  type IdentityRepository,
  type MerchantRecord,
} from '../identity-repo.js';
import {
  VALID_CHANNEL_SOURCE_TYPES,
  type ChannelSourceType,
} from '../repositories.js';
import { toPlainArray, toPlainObject, type FlashDatabase } from '../sqlite.js';
import {
  MerchantPortalConflictError,
  MerchantPortalForbiddenError,
  MerchantPortalNotFoundError,
  MerchantPortalValidationError,
  safeParseJson,
  toUserMerchantApplicationView,
  type AdminMerchantApplicationView,
  type MerchantApplicationStatus,
  type MerchantApplicationView,
} from './types.js';

export class MerchantApplicationsRepo {
  constructor(
    private readonly db: FlashDatabase,
    private readonly identity: IdentityRepository,
  ) {}

  private mapApplicationRow(
    row: Record<string, unknown>,
  ): AdminMerchantApplicationView {
    const rawTypes = safeParseJson<string[]>(
      typeof row.planned_source_types_json === 'string'
        ? row.planned_source_types_json
        : '[]',
      [],
    );
    const plannedSourceTypes = rawTypes.filter((t): t is ChannelSourceType =>
      VALID_CHANNEL_SOURCE_TYPES.has(t as ChannelSourceType),
    );
    const statusRaw = String(row.status ?? 'pending');
    const status: MerchantApplicationStatus =
      statusRaw === 'approved' || statusRaw === 'rejected'
        ? statusRaw
        : 'pending';

    return {
      id: String(row.id),
      userId: String(row.user_id),
      proposedName: String(row.proposed_name),
      intro: String(row.intro ?? ''),
      plannedSourceTypes,
      riskAcknowledged: Number(row.risk_acknowledged ?? 0) === 1,
      status,
      reviewNote: String(row.review_note ?? ''),
      createdMerchantId: row.created_merchant_id
        ? String(row.created_merchant_id)
        : null,
      createdAt: Number(row.created_at),
      reviewedAt:
        row.reviewed_at !== null && row.reviewed_at !== undefined
          ? Number(row.reviewed_at)
          : null,
      ...(row.applicant_username
        ? { applicantUsername: String(row.applicant_username) }
        : {}),
      reviewedByUsername: row.reviewed_by_username
        ? String(row.reviewed_by_username)
        : null,
    };
  }

  public getApplicationById(id: string): AdminMerchantApplicationView | null {
    const row = toPlainObject(
      this.db.raw
        .prepare(
          `SELECT a.*, u.username AS applicant_username, ru.username AS reviewed_by_username
           FROM merchant_applications a
           LEFT JOIN users u ON u.id = a.user_id
           LEFT JOIN users ru ON ru.id = a.reviewed_by_user_id
           WHERE a.id = ?
           LIMIT 1`,
        )
        .get(id.trim()) as Record<string, unknown> | undefined,
    );
    return row ? this.mapApplicationRow(row) : null;
  }

  public getLatestApplicationByUser(
    userId: string,
  ): MerchantApplicationView | null {
    const trimmed = userId.trim();
    if (!trimmed) return null;
    const row = toPlainObject(
      this.db.raw
        .prepare(
          `SELECT a.*
           FROM merchant_applications a
           WHERE a.user_id = ?
           ORDER BY a.created_at DESC, a.rowid DESC
           LIMIT 1`,
        )
        .get(trimmed) as Record<string, unknown> | undefined,
    );
    return row ? toUserMerchantApplicationView(this.mapApplicationRow(row)) : null;
  }

  public listApplications(filter?: {
    status?: MerchantApplicationStatus | 'all';
    limit?: number;
    offset?: number;
  }): { items: AdminMerchantApplicationView[]; pendingCount: number } {
    const whereClauses: string[] = [];
    const params: Array<string | number> = [];

    if (
      filter?.status &&
      filter.status !== 'all' &&
      (filter.status === 'pending' ||
        filter.status === 'approved' ||
        filter.status === 'rejected')
    ) {
      whereClauses.push('a.status = ?');
      params.push(filter.status);
    }

    const whereSql =
      whereClauses.length > 0 ? `WHERE ${whereClauses.join(' AND ')}` : '';
    const limit = Math.min(Math.max(Math.floor(filter?.limit ?? 100), 1), 200);
    const offset = Math.max(Math.floor(filter?.offset ?? 0), 0);

    const pendingRow = this.db.raw
      .prepare(
        "SELECT COUNT(*) AS cnt FROM merchant_applications WHERE status = 'pending'",
      )
      .get() as { cnt?: number } | undefined;

    const rows = toPlainArray(
      this.db.raw
        .prepare(
          `SELECT a.*, u.username AS applicant_username, ru.username AS reviewed_by_username
           FROM merchant_applications a
           LEFT JOIN users u ON u.id = a.user_id
           LEFT JOIN users ru ON ru.id = a.reviewed_by_user_id
           ${whereSql}
           ORDER BY CASE WHEN a.status = 'pending' THEN 0 ELSE 1 END, a.created_at DESC, a.rowid DESC
           LIMIT ? OFFSET ?`,
        )
        .all(...params, limit, offset) as Array<Record<string, unknown>>,
    );

    return {
      items: rows.map((r) => this.mapApplicationRow(r)),
      pendingCount: Number(pendingRow?.cnt ?? 0),
    };
  }

  public submitApplication(params: {
    userId: string;
    proposedName: string;
    intro?: string;
    plannedSourceTypes?: ChannelSourceType[];
    riskAcknowledged?: boolean;
    now?: number;
  }): {
    application: MerchantApplicationView;
    merchant: MerchantRecord | null;
    autoApproved: boolean;
  } {
    const now =
      typeof params.now === 'number' && Number.isFinite(params.now)
        ? Math.floor(params.now)
        : Date.now();
    const userId = params.userId.trim();
    const proposedName = params.proposedName.trim();
    if (!proposedName || proposedName.length > 80) {
      throw new MerchantPortalValidationError('商家名称长度需为 1–80 个字符');
    }
    const intro = (params.intro ?? '').trim().slice(0, 500);
    const plannedRaw = Array.isArray(params.plannedSourceTypes)
      ? params.plannedSourceTypes
      : [];
    const seen = new Set<ChannelSourceType>();
    const plannedSourceTypes: ChannelSourceType[] = [];
    for (const item of plannedRaw) {
      if (!VALID_CHANNEL_SOURCE_TYPES.has(item)) {
        throw new MerchantPortalValidationError(
          `无效的计划供给类型: ${String(item)}`,
        );
      }
      if (!seen.has(item)) {
        seen.add(item);
        plannedSourceTypes.push(item);
      }
    }

    const riskAcknowledged = Boolean(params.riskAcknowledged);
    if (plannedSourceTypes.includes('subscription_relay') && !riskAcknowledged) {
      throw new MerchantPortalValidationError(
        '计划提供订阅转供渠道时，必须勾选并确认账号封禁风险告知',
        'risk_acknowledgement_required',
      );
    }

    const user = this.identity.getUserById(userId);
    if (!user || user.status !== 'active') {
      throw new MerchantPortalNotFoundError('申请账号不存在或已停用');
    }

    const ownedMerchants = this.identity.listMerchantsByOwner(userId);
    if (ownedMerchants.length > 0) {
      if (
        ownedMerchants.some(
          (m) => m.status !== 'active' || m.settlementFrozen,
        )
      ) {
        throw new MerchantPortalForbiddenError(
          '您的商家账号当前处于停用或风控冻结状态，禁止申请开通新商家',
          'merchant_sanctioned',
        );
      }
      throw new MerchantPortalConflictError(
        '每个账号仅支持开通 1 家自营商家',
        'merchant_already_exists',
      );
    }

    const existingPending = this.db.raw
      .prepare(
        "SELECT id FROM merchant_applications WHERE user_id = ? AND status = 'pending' LIMIT 1",
      )
      .get(userId) as { id?: string } | undefined;
    if (existingPending) {
      throw new MerchantPortalConflictError(
        '您已有一条待审核的商家入驻申请，请等待审核结果',
      );
    }

    if (this.identity.getMerchantByName(proposedName)) {
      throw new MerchantPortalConflictError('商家名称已被占用，请更换其他名称');
    }

    const sysSettings = this.db.getSystemSettings();
    const mode = sysSettings.merchantOnboarding;
    if (!sysSettings.featureFlags.merchantSelfService || mode === 'closed') {
      throw new MerchantPortalForbiddenError(
        '当前暂未开放商家自助入驻申请',
        'feature_disabled',
      );
    }
    const appId = `mapp_${crypto.randomBytes(6).toString('hex')}`;
    let createdMerchant: MerchantRecord | null = null;
    const autoApproved = mode === 'open';

    try {
      this.db.withSavepoint('sp_submit_merchant_app', () => {
        if (this.identity.listMerchantsByOwner(userId).length > 0) {
          throw new MerchantPortalConflictError(
            '每个账号仅支持开通 1 家自营商家',
            'merchant_already_exists',
          );
        }
        if (autoApproved) {
          createdMerchant = this.identity.createMerchant({
            ownerUserId: userId,
            name: proposedName,
            notes: intro,
          });
        }

        this.db.raw
          .prepare(
            `INSERT INTO merchant_applications (
              id, user_id, proposed_name, intro, planned_source_types_json,
              risk_acknowledged, status, reviewed_by_user_id, reviewed_at,
              review_note, created_merchant_id, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            appId,
            userId,
            proposedName,
            intro,
            JSON.stringify(plannedSourceTypes),
            riskAcknowledged ? 1 : 0,
            autoApproved ? 'approved' : 'pending',
            null,
            autoApproved ? now : null,
            autoApproved ? '开放入驻模式自动开通' : '',
            createdMerchant ? createdMerchant.id : null,
            now,
            now,
          );
      });
    } catch (err) {
      if (err instanceof IdentityConflictError) {
        throw new MerchantPortalConflictError('商家名称已被占用，请更换其他名称');
      }
      if (err instanceof IdentityValidationError) {
        throw new MerchantPortalValidationError(err.message);
      }
      throw err;
    }

    return {
      application: toUserMerchantApplicationView(this.getApplicationById(appId)!),
      merchant: createdMerchant,
      autoApproved,
    };
  }

  public approveApplication(params: {
    id: string;
    reviewedByUserId: string;
    commissionRate?: number | null;
    requiredDepositCny?: number;
    reviewNote?: string;
    now?: number;
  }): { application: AdminMerchantApplicationView; merchant: MerchantRecord } {
    const now =
      typeof params.now === 'number' && Number.isFinite(params.now)
        ? Math.floor(params.now)
        : Date.now();
    const id = params.id.trim();
    const reviewNote = (params.reviewNote ?? '').trim().slice(0, 500);

    let createdMerchant!: MerchantRecord;

    try {
      this.db.withSavepoint('sp_approve_merchant_app', () => {
        const app = this.getApplicationById(id);
        if (!app) {
          throw new MerchantPortalNotFoundError('商家入驻申请不存在');
        }
        if (app.status !== 'pending') {
          throw new MerchantPortalConflictError('该入驻申请已处理，请勿重复审核');
        }

        const applicant = this.identity.getUserById(app.userId);
        if (!applicant || applicant.status !== 'active') {
          throw new MerchantPortalValidationError('申请账号不存在或已被停用');
        }

        createdMerchant = this.identity.createMerchant({
          ownerUserId: app.userId,
          name: app.proposedName,
          commissionRate: params.commissionRate,
          requiredDepositCny: params.requiredDepositCny,
          notes: app.intro,
        });

        const upd = this.db.raw
          .prepare(
            `UPDATE merchant_applications
             SET status = 'approved',
                 reviewed_by_user_id = ?,
                 reviewed_at = ?,
                 review_note = ?,
                 created_merchant_id = ?,
                 updated_at = ?
             WHERE id = ? AND status = 'pending'`,
          )
          .run(
            params.reviewedByUserId.trim() || null,
            now,
            reviewNote,
            createdMerchant.id,
            now,
            id,
          );

        if (Number(upd.changes) !== 1) {
          throw new MerchantPortalConflictError('该入驻申请已被并发处理');
        }
      });
    } catch (err) {
      if (err instanceof IdentityConflictError) {
        throw new MerchantPortalConflictError('商家名称已存在，无法审核通过');
      }
      if (err instanceof IdentityValidationError) {
        throw new MerchantPortalValidationError(err.message);
      }
      throw err;
    }

    return {
      application: this.getApplicationById(id)!,
      merchant: createdMerchant,
    };
  }

  public rejectApplication(params: {
    id: string;
    reviewedByUserId: string;
    reviewNote?: string;
    now?: number;
  }): AdminMerchantApplicationView {
    const now =
      typeof params.now === 'number' && Number.isFinite(params.now)
        ? Math.floor(params.now)
        : Date.now();
    const id = params.id.trim();
    const reviewNote = (params.reviewNote ?? '').trim().slice(0, 500);

    const app = this.getApplicationById(id);
    if (!app) {
      throw new MerchantPortalNotFoundError('商家入驻申请不存在');
    }
    if (app.status !== 'pending') {
      throw new MerchantPortalConflictError('该入驻申请已处理，无法重复驳回');
    }

    const upd = this.db.raw
      .prepare(
        `UPDATE merchant_applications
         SET status = 'rejected',
             reviewed_by_user_id = ?,
             reviewed_at = ?,
             review_note = ?,
             updated_at = ?
         WHERE id = ? AND status = 'pending'`,
      )
      .run(params.reviewedByUserId.trim() || null, now, reviewNote, now, id);

    if (Number(upd.changes) !== 1) {
      throw new MerchantPortalConflictError('该入驻申请已被处理');
    }

    return this.getApplicationById(id)!;
  }
}
