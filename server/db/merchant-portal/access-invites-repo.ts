import crypto from 'node:crypto';
import type { IdentityRepository } from '../identity-repo.js';
import type { ChannelRecord, FlashRepository } from '../repositories.js';
import { toPlainArray, toPlainObject, type FlashDatabase } from '../sqlite.js';
import {
  MerchantPortalConflictError,
  MerchantPortalGoneError,
  MerchantPortalNotFoundError,
  MerchantPortalValidationError,
  deriveChannelDisplayModels,
  generateChannelInviteCode,
  isUniqueConstraintError,
  maskIdentifier,
  type ChannelInviteView,
  type ChannelTeamGrantView,
  type UnlockedChannelAccessView,
} from './types.js';

interface ChannelAccessBuckets {
  teamUsers: Set<string>;
  teamWallets: Set<string>;
  inviteUsers: Set<string>;
  inviteWallets: Set<string>;
}

export class ChannelAccessInvitesRepo {
  private accessCacheVersion = 0;
  private accessByChannel = new Map<string, ChannelAccessBuckets>();

  constructor(
    private readonly db: FlashDatabase,
    private readonly identity: IdentityRepository,
  ) {}

  private ensureAccessCache(): Map<string, ChannelAccessBuckets> {
    const dbVer = this.db.getChannelAccessCacheVersion();
    if (this.accessCacheVersion === dbVer) {
      return this.accessByChannel;
    }

    const nextMap = new Map<string, ChannelAccessBuckets>();
    const getOrCreate = (channelId: string): ChannelAccessBuckets => {
      let bucket = nextMap.get(channelId);
      if (!bucket) {
        bucket = {
          teamUsers: new Set<string>(),
          teamWallets: new Set<string>(),
          inviteUsers: new Set<string>(),
          inviteWallets: new Set<string>(),
        };
        nextMap.set(channelId, bucket);
      }
      return bucket;
    };

    const teamRows = toPlainArray(
      this.db.raw
        .prepare(
          'SELECT channel_id, target_type, target_id FROM channel_team_grants',
        )
        .all() as Array<{
        channel_id: string;
        target_type: string;
        target_id: string;
      }>,
    );
    for (const r of teamRows) {
      const bucket = getOrCreate(String(r.channel_id));
      if (r.target_type === 'wallet') {
        bucket.teamWallets.add(String(r.target_id));
      } else {
        bucket.teamUsers.add(String(r.target_id));
      }
    }

    const inviteRows = toPlainArray(
      this.db.raw
        .prepare(
          'SELECT channel_id, user_id, wallet_member_id FROM channel_invite_grants',
        )
        .all() as Array<{
        channel_id: string;
        user_id: string;
        wallet_member_id: string | null;
      }>,
    );
    for (const r of inviteRows) {
      const bucket = getOrCreate(String(r.channel_id));
      bucket.inviteUsers.add(String(r.user_id));
      if (r.wallet_member_id) {
        bucket.inviteWallets.add(String(r.wallet_member_id));
      }
    }

    this.accessByChannel = nextMap;
    this.accessCacheVersion = dbVer;
    return this.accessByChannel;
  }

  public hasChannelTeamAccess(
    channelId: string,
    userId: string | null | undefined,
    walletMemberId: string | null | undefined,
  ): boolean {
    const bucket = this.ensureAccessCache().get(channelId);
    if (!bucket) return false;
    if (userId && bucket.teamUsers.has(userId)) return true;
    if (walletMemberId && bucket.teamWallets.has(walletMemberId)) return true;
    return false;
  }

  public hasChannelInviteAccess(
    channelId: string,
    userId: string | null | undefined,
    _walletMemberId: string | null | undefined,
  ): boolean {
    const bucket = this.ensureAccessCache().get(channelId);
    if (!bucket) return false;
    return Boolean(userId && bucket.inviteUsers.has(userId));
  }

  public hasChannelTeamOrInviteAccess(
    channelId: string,
    userId: string | null | undefined,
    walletMemberId: string | null | undefined,
  ): boolean {
    return (
      this.hasChannelTeamAccess(channelId, userId, walletMemberId) ||
      this.hasChannelInviteAccess(channelId, userId, walletMemberId)
    );
  }

  public hasChannelVisibilityAccessForResale(
    channel: Pick<ChannelRecord, 'id' | 'visibility'>,
    userId: string | null | undefined,
    walletMemberId: string | null | undefined,
  ): boolean {
    if (channel.visibility === 'public') return true;
    if (channel.visibility === 'team') {
      return (
        this.hasChannelTeamAccess(channel.id, userId, walletMemberId) ||
        this.hasChannelInviteAccess(channel.id, userId, walletMemberId)
      );
    }
    if (channel.visibility === 'invite') {
      return this.hasChannelInviteAccess(channel.id, userId, walletMemberId);
    }
    return false;
  }

  public listChannelAccess(channelId: string): {
    teamGrants: ChannelTeamGrantView[];
    invites: ChannelInviteView[];
  } {
    const teamRows = toPlainArray(
      this.db.raw
        .prepare(
          `SELECT g.id, g.channel_id, g.target_type, g.target_id, g.note, g.created_at,
                  u.username AS target_username
           FROM channel_team_grants g
           LEFT JOIN users u ON g.target_type = 'user' AND u.id = g.target_id
           WHERE g.channel_id = ?
           ORDER BY g.created_at DESC, g.rowid DESC`,
        )
        .all(channelId) as Array<Record<string, unknown>>,
    );

    const teamGrants: ChannelTeamGrantView[] = teamRows.map((r) => {
      const targetType: 'user' | 'wallet' =
        r.target_type === 'wallet' ? 'wallet' : 'user';
      return {
        id: String(r.id),
        channelId: String(r.channel_id),
        targetType,
        targetMasked: maskIdentifier(
          targetType,
          String(r.target_id),
          r.target_username ? String(r.target_username) : null,
        ),
        note: String(r.note ?? ''),
        createdAt: Number(r.created_at),
      };
    });

    const inviteRows = toPlainArray(
      this.db.raw
        .prepare(
          `SELECT * FROM channel_invites
           WHERE channel_id = ?
           ORDER BY created_at DESC, rowid DESC`,
        )
        .all(channelId) as Array<Record<string, unknown>>,
    );

    const invites: ChannelInviteView[] = inviteRows.map((r) =>
      this.mapChannelInviteRow(r),
    );

    return { teamGrants, invites };
  }

  private mapChannelInviteRow(row: Record<string, unknown>): ChannelInviteView {
    return {
      id: String(row.id),
      channelId: String(row.channel_id),
      code: String(row.code),
      maxUses: Math.max(1, Number(row.max_uses ?? 10)),
      usedCount: Math.max(0, Number(row.used_count ?? 0)),
      expiresAt:
        row.expires_at !== null && row.expires_at !== undefined
          ? Number(row.expires_at)
          : null,
      enabled: Number(row.enabled ?? 1) === 1,
      note: String(row.note ?? ''),
      createdAt: Number(row.created_at),
    };
  }

  public addTeamGrant(
    channelId: string,
    targetIdentifier: string,
    grantedByUserId: string,
    note = '',
    now = Date.now(),
  ): ChannelTeamGrantView {
    const cleanTarget = targetIdentifier.trim();
    if (!cleanTarget) {
      throw new MerchantPortalValidationError(
        '请输入目标用户名、用户 ID 或钱包 ID',
      );
    }

    let targetType: 'user' | 'wallet';
    let targetId: string;
    let targetUsername: string | null = null;

    const userById = this.identity.getUserById(cleanTarget);
    if (userById) {
      targetType = 'user';
      targetId = userById.id;
      targetUsername = null;
    } else {
      const userByName = this.identity.getUserByUsername(cleanTarget);
      if (userByName) {
        targetType = 'user';
        targetId = userByName.id;
        targetUsername = userByName.username;
      } else {
        const memberRow = this.db.raw
          .prepare('SELECT id FROM members WHERE id = ? LIMIT 1')
          .get(cleanTarget) as { id?: string } | undefined;
        if (memberRow?.id) {
          targetType = 'wallet';
          targetId = String(memberRow.id);
        } else {
          throw new MerchantPortalNotFoundError('未找到匹配的用户或钱包标识');
        }
      }
    }

    const grantId = `ctg_${crypto.randomBytes(6).toString('hex')}`;
    const cleanNote = note.trim().slice(0, 200);

    try {
      this.db.raw
        .prepare(
          `INSERT INTO channel_team_grants (
            id, channel_id, target_type, target_id, granted_by_user_id, note, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          grantId,
          channelId,
          targetType,
          targetId,
          grantedByUserId,
          cleanNote,
          now,
        );
    } catch (err) {
      if (isUniqueConstraintError(err)) {
        throw new MerchantPortalConflictError('该用户或钱包已在团队白名单中');
      }
      throw err;
    }

    this.db.invalidateChannelAccessCache();
    return {
      id: grantId,
      channelId,
      targetType,
      targetMasked: maskIdentifier(targetType, targetId, targetUsername),
      note: cleanNote,
      createdAt: now,
    };
  }

  public removeTeamGrant(channelId: string, grantId: string): boolean {
    const res = this.db.raw
      .prepare(
        'DELETE FROM channel_team_grants WHERE id = ? AND channel_id = ?',
      )
      .run(grantId.trim(), channelId);
    const deleted = Number(res.changes) > 0;
    if (deleted) {
      this.db.invalidateChannelAccessCache();
    }
    return deleted;
  }

  public createChannelInvites(
    channelId: string,
    merchantId: string,
    opts?: {
      count?: number;
      maxUses?: number;
      expiresInDays?: number | null;
      expiresAt?: number | null;
      note?: string;
      now?: number;
    },
  ): ChannelInviteView[] {
    const now =
      typeof opts?.now === 'number' && Number.isFinite(opts.now)
        ? Math.floor(opts.now)
        : Date.now();
    const count = Math.floor(opts?.count ?? 1);
    if (!Number.isInteger(count) || count < 1 || count > 50) {
      throw new MerchantPortalValidationError('单次生成数量需为 1–50 个');
    }
    const maxUses = Math.floor(opts?.maxUses ?? 10);
    if (!Number.isInteger(maxUses) || maxUses < 1 || maxUses > 10_000) {
      throw new MerchantPortalValidationError(
        '最大可用人数需为 1–10,000 的整数',
      );
    }

    let expiresAt: number | null = null;
    if (opts?.expiresAt !== undefined && opts.expiresAt !== null) {
      if (!Number.isFinite(opts.expiresAt) || opts.expiresAt <= 0) {
        throw new MerchantPortalValidationError('过期时间无效');
      }
      expiresAt = Math.floor(opts.expiresAt);
    } else if (
      opts?.expiresInDays !== undefined &&
      opts.expiresInDays !== null
    ) {
      if (
        !Number.isFinite(opts.expiresInDays) ||
        opts.expiresInDays < 1 ||
        opts.expiresInDays > 3650
      ) {
        throw new MerchantPortalValidationError('有效天数需为 1–3650 天');
      }
      expiresAt = now + Math.round(opts.expiresInDays) * 24 * 60 * 60 * 1000;
    }

    const note = (opts?.note ?? '').trim().slice(0, 200);
    const insertStmt = this.db.raw.prepare(
      `INSERT INTO channel_invites (
        id, channel_id, merchant_id, code, max_uses, used_count,
        expires_at, enabled, note, created_at
      ) VALUES (?, ?, ?, ?, ?, 0, ?, 1, ?, ?)`,
    );

    const created: ChannelInviteView[] = [];
    this.db.withSavepoint('sp_create_channel_invites', () => {
      for (let i = 0; i < count; i += 1) {
        const id = `cinv_${crypto.randomBytes(6).toString('hex')}`;
        let insertedCode: string | null = null;
        for (let attempt = 0; attempt < 8; attempt += 1) {
          const code = generateChannelInviteCode();
          try {
            insertStmt.run(
              id,
              channelId,
              merchantId,
              code,
              maxUses,
              expiresAt,
              note,
              now,
            );
            insertedCode = code;
            break;
          } catch (err) {
            if (isUniqueConstraintError(err)) continue;
            throw err;
          }
        }
        if (!insertedCode) {
          throw new MerchantPortalConflictError('渠道邀请码生成冲突，请重试');
        }
        created.push({
          id,
          channelId,
          code: insertedCode,
          maxUses,
          usedCount: 0,
          expiresAt,
          enabled: true,
          note,
          createdAt: now,
        });
      }
    });

    return created;
  }

  public updateChannelInvite(
    channelId: string,
    inviteId: string,
    opts: { enabled: boolean },
  ): ChannelInviteView | undefined {
    const res = this.db.raw
      .prepare(
        'UPDATE channel_invites SET enabled = ? WHERE id = ? AND channel_id = ?',
      )
      .run(opts.enabled ? 1 : 0, inviteId.trim(), channelId);
    if (Number(res.changes) === 0) return undefined;
    const row = toPlainObject(
      this.db.raw
        .prepare(
          'SELECT * FROM channel_invites WHERE id = ? AND channel_id = ?',
        )
        .get(inviteId.trim(), channelId) as Record<string, unknown> | undefined,
    );
    return row ? this.mapChannelInviteRow(row) : undefined;
  }

  public deleteChannelInvite(channelId: string, inviteId: string): boolean {
    const cleanInviteId = inviteId.trim();
    const deleted = this.db.withSavepoint('sp_delete_channel_invite', () => {
      this.db.raw
        .prepare(
          'DELETE FROM channel_invite_grants WHERE channel_id = ? AND invite_id = ?',
        )
        .run(channelId, cleanInviteId);
      const res = this.db.raw
        .prepare('DELETE FROM channel_invites WHERE id = ? AND channel_id = ?')
        .run(cleanInviteId, channelId);
      return Number(res.changes) > 0;
    });
    if (deleted) {
      this.db.invalidateChannelAccessCache();
    }
    return deleted;
  }

  public redeemChannelInvite(
    rawCode: string,
    userId: string,
    walletMemberId: string | null,
    repo: FlashRepository,
    now = Date.now(),
  ): UnlockedChannelAccessView {
    const trimmedCode = rawCode.trim();
    if (!trimmedCode) {
      throw new MerchantPortalValidationError('请输入渠道邀请码');
    }

    const grantedChannelId = this.db.withSavepoint(
      'sp_redeem_channel_invite',
      () => {
        const inviteRow = toPlainObject(
          this.db.raw
            .prepare(
              'SELECT * FROM channel_invites WHERE code = ? COLLATE NOCASE LIMIT 1',
            )
            .get(trimmedCode) as Record<string, unknown> | undefined,
        );
        if (!inviteRow) {
          throw new MerchantPortalNotFoundError('渠道邀请码无效或不存在');
        }

        const invite = this.mapChannelInviteRow(inviteRow);
        if (!invite.enabled) {
          throw new MerchantPortalGoneError('该渠道邀请码已停用');
        }
        if (invite.expiresAt !== null && now >= invite.expiresAt) {
          throw new MerchantPortalGoneError('该渠道邀请码已过期');
        }
        if (invite.usedCount >= invite.maxUses) {
          throw new MerchantPortalGoneError('该渠道邀请码名额已用完');
        }

        const channel = repo.getChannelById(invite.channelId);
        if (!channel) {
          throw new MerchantPortalGoneError('该邀请码对应的渠道已下架');
        }

        const existingGrant = this.db.raw
          .prepare(
            'SELECT id FROM channel_invite_grants WHERE channel_id = ? AND user_id = ? LIMIT 1',
          )
          .get(invite.channelId, userId) as { id?: string } | undefined;
        if (existingGrant) {
          throw new MerchantPortalConflictError(
            '您已解锁该专属渠道，请勿重复兑换',
          );
        }

        const upd = this.db.raw
          .prepare(
            `UPDATE channel_invites
             SET used_count = used_count + 1
             WHERE id = ?
               AND enabled = 1
               AND used_count < max_uses
               AND (expires_at IS NULL OR expires_at > ?)`,
          )
          .run(invite.id, now);
        if (Number(upd.changes) !== 1) {
          throw new MerchantPortalGoneError('该渠道邀请码名额已用完或已失效');
        }

        const grantId = `cig_${crypto.randomBytes(6).toString('hex')}`;
        try {
          this.db.raw
            .prepare(
              `INSERT INTO channel_invite_grants (
                id, channel_id, invite_id, user_id, wallet_member_id, created_at
              ) VALUES (?, ?, ?, ?, ?, ?)`,
            )
            .run(
              grantId,
              invite.channelId,
              invite.id,
              userId,
              walletMemberId,
              now,
            );
        } catch (err) {
          if (isUniqueConstraintError(err)) {
            throw new MerchantPortalConflictError(
              '您已解锁该专属渠道，请勿重复兑换',
            );
          }
          throw err;
        }

        return invite.channelId;
      },
    );

    this.db.invalidateChannelAccessCache();

    const ch = repo.getChannelById(grantedChannelId)!;
    const merchant = repo.getMerchantLookupById(ch.ownerMerchantId);
    const settings = this.db.getSystemSettings();
    const rootCh = this.findRootChannelBestEffort(ch, repo);

    return {
      channelId: ch.id,
      channelName: ch.name,
      merchantName: merchant?.name ?? '',
      sourceType: rootCh.sourceType,
      visibility: ch.visibility === 'team' ? 'team' : 'invite',
      isResale: Boolean(ch.upstreamChannelId),
      grantType: 'invite',
      grantedAt: now,
      models: deriveChannelDisplayModels(
        ch.modelPatterns.length > 0 || Object.keys(ch.modelMap).length > 0
          ? ch
          : rootCh,
        settings.publicModelId,
      ),
    };
  }

  private findRootChannelBestEffort(
    ch: ChannelRecord,
    repo: FlashRepository,
  ): ChannelRecord {
    const visited = new Set<string>([ch.id]);
    let cur = ch;
    while (cur.upstreamChannelId) {
      if (visited.has(cur.upstreamChannelId)) break;
      const next = repo.getChannelById(cur.upstreamChannelId);
      if (!next) break;
      visited.add(next.id);
      cur = next;
    }
    return cur;
  }

  public listUserUnlockedChannels(
    userId: string,
    walletMemberId: string | null,
    repo: FlashRepository,
  ): UnlockedChannelAccessView[] {
    const cleanUserId = userId.trim();
    if (!cleanUserId) return [];

    const teamRows = walletMemberId
      ? toPlainArray(
          this.db.raw
            .prepare(
              `SELECT channel_id, MAX(created_at) AS granted_at
               FROM channel_team_grants
               WHERE (target_type = 'user' AND target_id = ?)
                  OR (target_type = 'wallet' AND target_id = ?)
               GROUP BY channel_id`,
            )
            .all(cleanUserId, walletMemberId) as Array<{
            channel_id: string;
            granted_at: number;
          }>,
        )
      : toPlainArray(
          this.db.raw
            .prepare(
              `SELECT channel_id, MAX(created_at) AS granted_at
               FROM channel_team_grants
               WHERE target_type = 'user' AND target_id = ?
               GROUP BY channel_id`,
            )
            .all(cleanUserId) as Array<{
            channel_id: string;
            granted_at: number;
          }>,
        );

    const inviteRows = toPlainArray(
      this.db.raw
        .prepare(
          `SELECT channel_id, MAX(created_at) AS granted_at
           FROM channel_invite_grants
           WHERE user_id = ?
           GROUP BY channel_id`,
        )
        .all(cleanUserId) as Array<{
        channel_id: string;
        granted_at: number;
      }>,
    );

    const settings = this.db.getSystemSettings();
    const out: UnlockedChannelAccessView[] = [];
    const seen = new Set<string>();

    const pushIfValid = (
      channelId: string,
      grantType: 'team' | 'invite',
      grantedAt: number,
    ) => {
      const dedupeKey = `${channelId}:${grantType}`;
      if (seen.has(dedupeKey)) return;
      const ch = repo.getChannelById(channelId);
      if (!ch) return;
      if (
        grantType === 'team'
          ? ch.visibility !== 'team'
          : ch.visibility !== 'invite' && ch.visibility !== 'team'
      ) {
        return;
      }
      if (!repo.isMerchantActive(ch.ownerMerchantId)) return;
      const merchant = repo.getMerchantLookupById(ch.ownerMerchantId);
      const rootCh = this.findRootChannelBestEffort(ch, repo);
      seen.add(dedupeKey);
      out.push({
        channelId: ch.id,
        channelName: ch.name,
        merchantName: merchant?.name ?? '',
        sourceType: rootCh.sourceType,
        visibility: grantType,
        isResale: Boolean(ch.upstreamChannelId),
        grantType,
        grantedAt,
        models: deriveChannelDisplayModels(
          ch.modelPatterns.length > 0 || Object.keys(ch.modelMap).length > 0
            ? ch
            : rootCh,
          settings.publicModelId,
        ),
      });
    };

    for (const r of teamRows) {
      pushIfValid(String(r.channel_id), 'team', Number(r.granted_at));
    }
    for (const r of inviteRows) {
      pushIfValid(String(r.channel_id), 'invite', Number(r.granted_at));
    }

    out.sort((a, b) => b.grantedAt - a.grantedAt);
    return out;
  }
}
