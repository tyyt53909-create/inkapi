import crypto from 'node:crypto';
import { z } from 'zod';
import { IdentityRepository } from '../db/identity-repo.js';
import { MerchantPortalRepository } from '../db/merchant-portal-repo.js';
import {
  normalizeSubscriptionProtectionPolicy,
  type ChannelRecord,
  type FlashRepository,
} from '../db/repositories.js';
import type { FlashDatabase } from '../db/sqlite.js';

export class SettingsMigrationError extends Error {
  public readonly code: string;
  public readonly statusCode: 400 | 409;

  constructor(code: string, message: string, statusCode: 400 | 409 = 400) {
    super(message);
    this.name = 'SettingsMigrationError';
    this.code = code;
    this.statusCode = statusCode;
  }
}

export const importedTeamGrantSchema = z.object({
  channelId: z.string().trim().max(80).optional(),
  channelName: z.string().trim().min(1).max(80),
  targetType: z.enum(['user', 'wallet', 'wallet_member']),
  targetId: z.string().trim().min(1).max(80),
  targetUsername: z.string().trim().max(80).optional(),
  targetWalletName: z.string().trim().max(80).optional(),
  grantedByUserId: z.string().trim().max(80).optional().default('operator'),
  note: z.string().max(300).optional().default(''),
  createdAt: z.number().int().nonnegative().optional(),
});

export const importedChannelInviteSchema = z.object({
  id: z.string().trim().max(80).optional(),
  channelId: z.string().trim().max(80).optional(),
  channelName: z.string().trim().min(1).max(80),
  merchantId: z.string().trim().max(80).optional(),
  code: z.string().trim().max(64).optional().default(''),
  hasCode: z.boolean().optional(),
  maxUses: z.number().int().min(1).max(100_000).default(10),
  usedCount: z.number().int().min(0).max(100_000).default(0),
  expiresAt: z.number().int().positive().nullable().optional(),
  enabled: z.boolean().default(true),
  note: z.string().max(300).optional().default(''),
  createdAt: z.number().int().nonnegative().optional(),
});

export const importedChannelInviteGrantSchema = z.object({
  channelId: z.string().trim().max(80).optional(),
  channelName: z.string().trim().min(1).max(80),
  inviteCode: z.string().trim().max(64).optional().default(''),
  userId: z.string().trim().min(1).max(80),
  username: z.string().trim().max(80).optional(),
  walletMemberId: z.string().trim().max(80).nullable().optional(),
  createdAt: z.number().int().nonnegative().optional(),
});

export type ImportedTeamGrant = z.infer<typeof importedTeamGrantSchema>;
export type ImportedChannelInvite = z.infer<typeof importedChannelInviteSchema>;
export type ImportedChannelInviteGrant = z.infer<typeof importedChannelInviteGrantSchema>;

export interface ExportedV012ChannelRelations {
  channelNameById: Map<string, string>;
  channelTeamGrants: ImportedTeamGrant[];
  channelInvites: ImportedChannelInvite[];
  channelInviteGrants: ImportedChannelInviteGrant[];
}

export function exportV012ChannelRelations(
  db: FlashDatabase,
  channels: ChannelRecord[],
  includeSecrets: boolean,
): ExportedV012ChannelRelations {
  const channelNameById = new Map<string, string>(
    channels.map((ch) => [ch.id, ch.name]),
  );

  const userRows = db.raw
    .prepare('SELECT id, username FROM users')
    .all() as Array<{ id: string; username: string }>;
  const usernameById = new Map(userRows.map((u) => [u.id, u.username]));

  const memberRows = db.raw
    .prepare('SELECT id, name FROM members')
    .all() as Array<{ id: string; name: string }>;
  const walletNameById = new Map(memberRows.map((m) => [m.id, m.name]));

  const rawTeamGrants = db.raw
    .prepare(
      `SELECT id, channel_id, target_type, target_id, granted_by_user_id, note, created_at
       FROM channel_team_grants
       ORDER BY created_at ASC, id ASC`,
    )
    .all() as Array<{
    id: string;
    channel_id: string;
    target_type: 'user' | 'wallet' | 'wallet_member';
    target_id: string;
    granted_by_user_id: string;
    note: string;
    created_at: number;
  }>;

  const channelTeamGrants: ImportedTeamGrant[] = [];
  for (const row of rawTeamGrants) {
    const channelName = channelNameById.get(row.channel_id);
    if (!channelName) continue;
    const isWallet =
      row.target_type === 'wallet' || row.target_type === 'wallet_member';
    channelTeamGrants.push({
      channelId: row.channel_id,
      channelName,
      targetType: isWallet ? 'wallet' : 'user',
      targetId: row.target_id,
      targetUsername: !isWallet ? usernameById.get(row.target_id) : undefined,
      targetWalletName: isWallet ? walletNameById.get(row.target_id) : undefined,
      grantedByUserId: row.granted_by_user_id,
      note: row.note,
      createdAt: Number(row.created_at),
    });
  }

  const rawInvites = db.raw
    .prepare(
      `SELECT id, channel_id, merchant_id, code, max_uses, used_count, expires_at, enabled, note, created_at
       FROM channel_invites
       ORDER BY created_at ASC, id ASC`,
    )
    .all() as Array<{
    id: string;
    channel_id: string;
    merchant_id: string;
    code: string;
    max_uses: number;
    used_count: number;
    expires_at: number | null;
    enabled: number;
    note: string;
    created_at: number;
  }>;

  const inviteCodeById = new Map<string, string>();
  const channelInvites: ImportedChannelInvite[] = [];
  for (const row of rawInvites) {
    const channelName = channelNameById.get(row.channel_id);
    if (!channelName) continue;
    inviteCodeById.set(row.id, row.code);
    channelInvites.push({
      id: row.id,
      channelId: row.channel_id,
      channelName,
      merchantId: row.merchant_id,
      code: includeSecrets ? row.code : '',
      hasCode: Boolean(row.code),
      maxUses: Number(row.max_uses),
      usedCount: Number(row.used_count),
      expiresAt: row.expires_at !== null ? Number(row.expires_at) : null,
      enabled: Number(row.enabled) === 1,
      note: row.note,
      createdAt: Number(row.created_at),
    });
  }

  const channelInviteGrants: ImportedChannelInviteGrant[] = [];
  if (includeSecrets) {
    const rawInviteGrants = db.raw
      .prepare(
        `SELECT channel_id, invite_id, user_id, wallet_member_id, created_at
         FROM channel_invite_grants
         ORDER BY created_at ASC, id ASC`,
      )
      .all() as Array<{
      channel_id: string;
      invite_id: string;
      user_id: string;
      wallet_member_id: string | null;
      created_at: number;
    }>;
    for (const row of rawInviteGrants) {
      const channelName = channelNameById.get(row.channel_id);
      const inviteCode = inviteCodeById.get(row.invite_id);
      if (!channelName || !inviteCode) continue;
      channelInviteGrants.push({
        channelId: row.channel_id,
        channelName,
        inviteCode,
        userId: row.user_id,
        username: usernameById.get(row.user_id),
        walletMemberId: row.wallet_member_id,
        createdAt: Number(row.created_at),
      });
    }
  }

  return {
    channelNameById,
    channelTeamGrants,
    channelInvites,
    channelInviteGrants,
  };
}

export interface ImportedChannelWithResaleRef {
  id?: string;
  name: string;
  baseUrl: string;
  upstreamChannelId?: string | null;
  upstreamChannelName?: string | null;
  merchantMultiplier?: number;
  allowPrivateTarget?: boolean;
}

export function isImportedResaleChannel(item: ImportedChannelWithResaleRef): boolean {
  return Boolean(
    (typeof item.upstreamChannelId === 'string' && item.upstreamChannelId.trim()) ||
      (typeof item.upstreamChannelName === 'string' && item.upstreamChannelName.trim()),
  );
}

export function sortAndValidateImportedChannels<T extends ImportedChannelWithResaleRef>(
  items: T[],
  existingChannels: ChannelRecord[],
  mode: 'merge' | 'replace',
): { ok: true; ordered: T[] } | { ok: false; message: string } {
  const bySourceId = new Map<string, number>();
  const byNameLower = new Map<string, number>();

  for (let i = 0; i < items.length; i++) {
    const it = items[i]!;
    const keyName = it.name.trim().toLowerCase();
    if (byNameLower.has(keyName)) {
      return { ok: false, message: `导入失败：导入包内存在重名渠道 "${it.name}"` };
    }
    byNameLower.set(keyName, i);
    if (it.id && it.id.trim()) {
      bySourceId.set(it.id.trim(), i);
    }
    if (isImportedResaleChannel(it)) {
      if (it.allowPrivateTarget) {
        return {
          ok: false,
          message: `导入失败：转卖渠道 "${it.name}" 不允许开启 allowPrivateTarget`,
        };
      }
      if ((it.merchantMultiplier ?? 1.0) < 1.0) {
        return {
          ok: false,
          message: `导入失败：转卖渠道 "${it.name}" 的商家倍率不得低于 1.0`,
        };
      }
    } else {
      try {
        const u = new URL(it.baseUrl);
        if (u.protocol !== 'http:' && u.protocol !== 'https:') {
          return { ok: false, message: `导入失败：渠道 "${it.name}" Base URL 仅支持 http/https` };
        }
      } catch {
        return { ok: false, message: `导入失败：直连渠道 "${it.name}" 必须提供合法的 http/https Base URL` };
      }
    }
  }

  const existingById = new Map(existingChannels.map((c) => [c.id, c]));
  const existingByName = new Map(existingChannels.map((c) => [c.name.trim().toLowerCase(), c]));

  const state = new Array<0 | 1 | 2>(items.length).fill(0);
  const chainLength = new Array<number>(items.length).fill(0);
  const ordered: T[] = [];

  const getExistingChainLength = (ch: ChannelRecord): number => {
    let len = 1;
    let cur: ChannelRecord | undefined = ch;
    const seen = new Set<string>([ch.id]);
    while (cur?.upstreamChannelId) {
      if (seen.has(cur.upstreamChannelId)) return 99;
      seen.add(cur.upstreamChannelId);
      cur = existingById.get(cur.upstreamChannelId);
      len += 1;
      if (len > 4) break;
    }
    return len;
  };

  const visit = (idx: number): string | null => {
    if (state[idx] === 1) {
      return `导入失败：渠道 "${items[idx]!.name}" 存在循环转卖引用`;
    }
    if (state[idx] === 2) return null;
    state[idx] = 1;

    const item = items[idx]!;
    let computedLen = 1;
    if (isImportedResaleChannel(item)) {
      const refName = item.upstreamChannelName?.trim().toLowerCase() || '';
      const refId = item.upstreamChannelId?.trim() || '';
      const parentIdx =
        (refName && byNameLower.has(refName) ? byNameLower.get(refName) : undefined) ??
        (refId && bySourceId.has(refId) ? bySourceId.get(refId) : undefined);

      if (parentIdx !== undefined) {
        if (parentIdx === idx) {
          return `导入失败：渠道 "${item.name}" 不能将自身设为上游渠道`;
        }
        const err = visit(parentIdx);
        if (err) return err;
        computedLen = chainLength[parentIdx]! + 1;
      } else if (mode === 'replace') {
        return `导入失败：转卖渠道 "${item.name}" 引用的上游渠道在导入包中不存在`;
      } else {
        const ext =
          (refName ? existingByName.get(refName) : undefined) ??
          (refId ? existingById.get(refId) : undefined);
        if (!ext) {
          return `导入失败：转卖渠道 "${item.name}" 引用的上游渠道不存在`;
        }
        computedLen = getExistingChainLength(ext) + 1;
      }
      if (computedLen > 3) {
        return `导入失败：渠道 "${item.name}" 转卖链路层级超过上限（最多 2 层转售）`;
      }
    }

    chainLength[idx] = computedLen;
    state[idx] = 2;
    ordered.push(item);
    return null;
  };

  for (let i = 0; i < items.length; i++) {
    const err = visit(i);
    if (err) return { ok: false, message: err };
  }

  return { ok: true, ordered };
}

export function validateAndResolveImportedResale(params: {
  db: FlashDatabase;
  repo: FlashRepository;
  candidate: ChannelRecord;
}):
  | { ok: true; rootSourceType: ChannelRecord['sourceType'] }
  | { ok: false; message: string } {
  const identity = new IdentityRepository(params.db);
  const portalRepo = new MerchantPortalRepository(params.db, identity);
  params.repo.invalidateCaches();
  const check = portalRepo.validateChannelResaleMutation({
    candidateChannel: params.candidate,
    repo: params.repo,
  });
  if (!check.ok) {
    return {
      ok: false,
      message: `导入失败（渠道 "${params.candidate.name}"）：${check.message}`,
    };
  }
  return { ok: true, rootSourceType: check.root.sourceType };
}

export function buildResaleValidationCandidate(params: {
  id: string;
  name: string;
  ownerMerchantId: string;
  upstreamChannel: ChannelRecord;
  merchantMultiplier: number;
  visibility?: ChannelRecord['visibility'];
  enabled?: boolean;
  allowResale?: boolean;
  protocols?: ChannelRecord['protocols'];
}): ChannelRecord {
  const now = Date.now();
  return {
    id: params.id,
    name: params.name,
    providerPreset: 'custom',
    providerLabel: '转售渠道',
    baseUrl: '',
    apiKey: '',
    authType: 'none',
    authHeaderName: '',
    upstreamModel: params.upstreamChannel.upstreamModel,
    modelPatterns: [],
    protocols: params.protocols ?? params.upstreamChannel.protocols,
    endpointOverrides: {},
    extraHeaders: {},
    channelGroup: 'default',
    modelMap: {},
    quotaProbeType: 'none',
    lowBalanceGuardCny: null,
    tier: 1,
    weight: 100,
    maxConcurrency: 6,
    rpmLimit: null,
    quotaGuardPercent: null,
    healthProbePath: '',
    healthProbeExpectedStatus: '',
    enabled: params.enabled ?? true,
    notes: '',
    ownerMerchantId: params.ownerMerchantId,
    visibility: params.visibility ?? 'public',
    sourceType: params.upstreamChannel.sourceType,
    merchantMultiplier: params.merchantMultiplier,
    reputationScore: 80,
    verificationStatus: 'unverified',
    lastProbedAt: null,
    engineType: 'auto',
    maxContextTokens: null,
    concurrencyMode: 'manual',
    minConcurrency: 1,
    keepWarm: false,
    protectionPolicy: normalizeSubscriptionProtectionPolicy(),
    healthStatus: 'healthy',
    quarantineReason: '',
    quarantinedAt: null,
    allowResale: params.allowResale ?? true,
    allowPrivateTarget: false,
    upstreamChannelId: params.upstreamChannel.id,
    riskAcknowledgedAt: null,
    createdAt: now,
    updatedAt: now,
  };
}

export function restoreV012ChannelGrantsAndInvites(params: {
  db: FlashDatabase;
  repo: FlashRepository;
  channelIdBySourceId: Map<string, string>;
  channelIdByNameLower: Map<string, string>;
  channelTeamGrants?: ImportedTeamGrant[];
  channelInvites?: ImportedChannelInvite[];
  channelInviteGrants?: ImportedChannelInviteGrant[];
}): {
  restoredTeamGrants: number;
  skippedTeamGrants: number;
  restoredInvites: number;
  skippedInvites: number;
  restoredInviteGrants: number;
} {
  const { db, repo, channelIdBySourceId, channelIdByNameLower } = params;
  const userRows = db.raw
    .prepare('SELECT id, username, wallet_member_id FROM users')
    .all() as Array<{ id: string; username: string; wallet_member_id: string | null }>;
  const userById = new Map(userRows.map((u) => [u.id, u]));
  const userByUsernameLower = new Map(userRows.map((u) => [u.username.toLowerCase(), u]));

  const walletRows = db.raw
    .prepare('SELECT id, name FROM members')
    .all() as Array<{ id: string; name: string }>;
  const walletIds = new Set(walletRows.map((w) => w.id));
  const walletIdByNameLower = new Map(walletRows.map((w) => [w.name.toLowerCase(), w.id]));

  const resolveChannelId = (sourceId?: string, channelName?: string): string | null => {
    if (channelName && channelIdByNameLower.has(channelName.trim().toLowerCase())) {
      return channelIdByNameLower.get(channelName.trim().toLowerCase())!;
    }
    if (sourceId && channelIdBySourceId.has(sourceId.trim())) {
      return channelIdBySourceId.get(sourceId.trim())!;
    }
    if (channelName) {
      const existing = repo
        .listChannels()
        .find((c) => c.name.trim().toLowerCase() === channelName.trim().toLowerCase());
      if (existing) return existing.id;
    }
    return null;
  };

  let restoredTeamGrants = 0;
  let skippedTeamGrants = 0;
  const upsertTeamGrantStmt = db.raw.prepare(
    `INSERT INTO channel_team_grants (id, channel_id, target_type, target_id, granted_by_user_id, note, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(channel_id, target_type, target_id) DO UPDATE SET
       note = excluded.note`,
  );

  for (const g of params.channelTeamGrants ?? []) {
    const channelId = resolveChannelId(g.channelId, g.channelName);
    if (!channelId) {
      skippedTeamGrants += 1;
      continue;
    }
    let resolvedTargetId: string | null = null;
    if (g.targetType === 'user') {
      if (userById.has(g.targetId)) {
        resolvedTargetId = g.targetId;
      } else if (g.targetUsername && userByUsernameLower.has(g.targetUsername.toLowerCase())) {
        resolvedTargetId = userByUsernameLower.get(g.targetUsername.toLowerCase())!.id;
      }
    } else if (walletIds.has(g.targetId)) {
      resolvedTargetId = g.targetId;
    } else if (g.targetWalletName && walletIdByNameLower.has(g.targetWalletName.toLowerCase())) {
      resolvedTargetId = walletIdByNameLower.get(g.targetWalletName.toLowerCase())!;
    }
    if (!resolvedTargetId) {
      skippedTeamGrants += 1;
      continue;
    }
    const normalizedTargetType = g.targetType === 'user' ? 'user' : 'wallet';
    upsertTeamGrantStmt.run(
      `ctg_${crypto.randomBytes(8).toString('hex')}`,
      channelId,
      normalizedTargetType,
      resolvedTargetId,
      g.grantedByUserId || 'operator',
      g.note ?? '',
      g.createdAt ?? Date.now(),
    );
    restoredTeamGrants += 1;
  }

  let restoredInvites = 0;
  let skippedInvites = 0;
  const inviteIdByCodeUpper = new Map<string, { id: string; channelId: string }>();
  const findExistingInviteStmt = db.raw.prepare(
    'SELECT id, channel_id, merchant_id FROM channel_invites WHERE code = ? COLLATE NOCASE LIMIT 1',
  );
  const upsertInviteStmt = db.raw.prepare(
    `INSERT INTO channel_invites (id, channel_id, merchant_id, code, max_uses, used_count, expires_at, enabled, note, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(code) DO UPDATE SET
       max_uses = excluded.max_uses,
       used_count = excluded.used_count,
       expires_at = excluded.expires_at,
       enabled = excluded.enabled,
       note = excluded.note`,
  );

  for (const inv of params.channelInvites ?? []) {
    const code = inv.code?.trim().toUpperCase() || '';
    if (!code) {
      skippedInvites += 1;
      continue;
    }
    const channelId = resolveChannelId(inv.channelId, inv.channelName);
    const channel = channelId ? repo.getChannelById(channelId) : undefined;
    if (!channel) {
      skippedInvites += 1;
      continue;
    }
    const existingInvite = findExistingInviteStmt.get(code) as
      | { id: string; channel_id: string; merchant_id: string }
      | undefined;
    if (
      existingInvite &&
      (existingInvite.channel_id !== channel.id ||
        existingInvite.merchant_id !== channel.ownerMerchantId)
    ) {
      throw new SettingsMigrationError(
        'invite_code_conflict',
        `导入失败：渠道邀请码 ${code} 已被其他渠道或商家占用，禁止跨渠道覆盖`,
        409,
      );
    }
    const inviteId = `chi_${crypto.randomBytes(8).toString('hex')}`;
    upsertInviteStmt.run(
      inviteId,
      channel.id,
      channel.ownerMerchantId,
      code,
      inv.maxUses,
      Math.min(inv.usedCount, inv.maxUses),
      inv.expiresAt ?? null,
      inv.enabled ? 1 : 0,
      inv.note ?? '',
      inv.createdAt ?? Date.now(),
    );
    const actualRow = db.raw
      .prepare('SELECT id FROM channel_invites WHERE code = ? COLLATE NOCASE')
      .get(code) as { id: string } | undefined;
    if (actualRow) {
      inviteIdByCodeUpper.set(code, { id: actualRow.id, channelId: channel.id });
    }
    restoredInvites += 1;
  }

  let restoredInviteGrants = 0;
  const upsertInviteGrantStmt = db.raw.prepare(
    `INSERT INTO channel_invite_grants (id, channel_id, invite_id, user_id, wallet_member_id, created_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(channel_id, user_id) DO UPDATE SET
       invite_id = excluded.invite_id,
       wallet_member_id = excluded.wallet_member_id`,
  );

  for (const ig of params.channelInviteGrants ?? []) {
    const code = ig.inviteCode?.trim().toUpperCase() || '';
    const invMeta = code ? inviteIdByCodeUpper.get(code) : undefined;
    const channelId = invMeta?.channelId ?? resolveChannelId(ig.channelId, ig.channelName);
    if (!channelId || !invMeta) continue;
    const matchedUser =
      userById.get(ig.userId) ??
      (ig.username ? userByUsernameLower.get(ig.username.toLowerCase()) : undefined);
    if (!matchedUser) continue;
    upsertInviteGrantStmt.run(
      `cig_${crypto.randomBytes(8).toString('hex')}`,
      channelId,
      invMeta.id,
      matchedUser.id,
      matchedUser.wallet_member_id ?? ig.walletMemberId ?? null,
      ig.createdAt ?? Date.now(),
    );
    restoredInviteGrants += 1;
  }

  db.invalidateChannelAccessCache();

  return {
    restoredTeamGrants,
    skippedTeamGrants,
    restoredInvites,
    skippedInvites,
    restoredInviteGrants,
  };
}
