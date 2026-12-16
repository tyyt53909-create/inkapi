import crypto from 'node:crypto';
import { roundMicroCny } from '../core/billing-chain.js';
import {
  cnyMicroToCreditsMicroWithTail,
  creditsMicroToCredits,
  creditsPerCnyToMicro,
  scaleCreditsMicroByRatio,
} from '../core/credits/units.js';
import { getCreditsRepository } from './credits-repo.js';
import {
  OAUTH_MAX_GRANTS_PER_IP_24H,
  type OAuthProviderId,
  type OAuthWelcomeGrantEvaluation,
} from '../core/oauth/anti-abuse.js';
import {
  OAUTH_STATE_TTL_MS,
  hashOAuthState,
  sanitizeRedirectPath,
} from '../core/oauth/pkce.js';
import type { NormalizedOAuthProfile } from '../core/oauth/providers.js';
import { DAY_MS } from '../core/time.js';
import type { IdentityRepository } from './identity-repo.js';
import { LedgerRepository } from './ledger-repo.js';
import { hasPriorPaidOrderOrReward } from './oauth-state-helpers.js';
import type { FlashRepository } from './repositories.js';
import { incrementMemberPromoCredit } from './repositories/three-bucket-helper.js';
import { toPlainArray, toPlainObject, type FlashDatabase } from './sqlite.js';

import {
  DEFAULT_REFERRAL_REWARD_RATE_BPS,
  ELIGIBLE_REFERRAL_PROVIDERS,
  EPAY_REFERRAL_HOLD_DAYS,
  OAuthLastAuthMethodError,
  OAuthStateError,
  OAuthSubjectConflictError,
  ReferralConflictError,
  ReferralValidationError,
  STRIPE_REFERRAL_HOLD_DAYS_DEFAULT,
  STRIPE_REFERRAL_HOLD_DAYS_MAX,
  STRIPE_REFERRAL_HOLD_DAYS_MIN,
  type OAuthAuthStateRecord,
  type OAuthIdentityRecord,
  type OAuthStateMode,
  type OAuthWelcomeGrantResult,
  type RecordReferralRewardInput,
  type RecordReferralRewardResult,
  type ReferralRewardRecord,
  type ReferralRewardStatus,
  type ReverseReferralRewardInput,
  type ReverseReferralRewardResult,
  type SettleDueReferralRewardsResult,
  type UserReferralDashboardSummary,
  type UserReferralRecord,
} from './oauth-referral-types.js';

export * from './oauth-referral-types.js';

const REFERRAL_CODE_ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';

interface OAuthIdentityRow extends Record<string, unknown> {
  id: string;
  user_id: string;
  provider: string;
  provider_subject_id: string;
  provider_username: string;
  provider_email: string;
  trust_level: number | null;
  account_created_at: number | null;
  created_at: number;
}

interface OAuthStateRow extends Record<string, unknown> {
  state_hash: string;
  provider: string;
  code_verifier: string;
  mode: string;
  user_id: string | null;
  redirect_to: string;
  referral_code: string | null;
  nonce_hash?: string | null;
  invite_code?: string | null;
  expires_at: number;
  consumed_at: number | null;
  created_at: number;
}

interface UserReferralRow extends Record<string, unknown> {
  user_id: string;
  referral_code: string;
  referrer_user_id: string | null;
  bound_at: number | null;
  created_at: number;
}

interface ReferralRewardRow extends Record<string, unknown> {
  id: string;
  referrer_user_id: string;
  referee_user_id: string;
  source_order_id: string;
  provider: string;
  paid_micro_cny: number;
  reward_rate_bps: number;
  reward_micro_cny: number;
  reward_credits_micro?: number | null;
  rate_version?: number | null;
  credits_per_cny_micro?: number | null;
  status: string;
  unlock_at: number;
  withdrawable: number;
  note: string;
  created_at: number;
  settled_at: number | null;
  reversed_at: number | null;
}

function isUniqueConstraintError(err: unknown): boolean {
  return (
    err instanceof Error &&
    err.message.toLowerCase().includes('unique constraint failed')
  );
}

function generateReferralCode(): string {
  const bytes = crypto.randomBytes(8);
  let out = '';
  for (let i = 0; i < 8; i += 1) {
    out += REFERRAL_CODE_ALPHABET[bytes[i]! & 31];
  }
  return `FS${out}`;
}

function mapIdentityRow(row: OAuthIdentityRow): OAuthIdentityRecord {
  return {
    id: String(row.id),
    userId: String(row.user_id),
    provider: row.provider as OAuthProviderId,
    providerSubjectId: String(row.provider_subject_id),
    providerUsername: String(row.provider_username ?? ''),
    providerEmail: String(row.provider_email ?? ''),
    trustLevel:
      row.trust_level !== null && row.trust_level !== undefined
        ? Number(row.trust_level)
        : null,
    accountCreatedAt:
      row.account_created_at !== null && row.account_created_at !== undefined
        ? Number(row.account_created_at)
        : null,
    createdAt: Number(row.created_at),
  };
}

function mapStateRow(row: OAuthStateRow): OAuthAuthStateRecord {
  return {
    stateHash: String(row.state_hash),
    provider: row.provider as OAuthProviderId,
    codeVerifier: String(row.code_verifier),
    mode: row.mode === 'bind' ? 'bind' : 'login',
    userId: row.user_id ? String(row.user_id) : null,
    redirectTo: String(row.redirect_to || '/app/overview'),
    referralCode: row.referral_code ? String(row.referral_code) : null,
    nonceHash: row.nonce_hash ? String(row.nonce_hash) : null,
    inviteCode: row.invite_code ? String(row.invite_code) : null,
    expiresAt: Number(row.expires_at),
    consumedAt:
      row.consumed_at !== null && row.consumed_at !== undefined
        ? Number(row.consumed_at)
        : null,
    createdAt: Number(row.created_at),
  };
}

function mapUserReferralRow(row: UserReferralRow): UserReferralRecord {
  return {
    userId: String(row.user_id),
    referralCode: String(row.referral_code),
    referrerUserId: row.referrer_user_id ? String(row.referrer_user_id) : null,
    boundAt:
      row.bound_at !== null && row.bound_at !== undefined
        ? Number(row.bound_at)
        : null,
    createdAt: Number(row.created_at),
  };
}

function mapReferralRewardRow(row: ReferralRewardRow): ReferralRewardRecord {
  return {
    id: String(row.id),
    referrerUserId: String(row.referrer_user_id),
    refereeUserId: String(row.referee_user_id),
    sourceOrderId: String(row.source_order_id),
    provider: row.provider === 'stripe' ? 'stripe' : 'epay',
    paidMicroCny: Math.trunc(Number(row.paid_micro_cny ?? 0)),
    rewardRateBps: Math.trunc(Number(row.reward_rate_bps ?? 800)),
    rewardMicroCny: Math.trunc(Number(row.reward_micro_cny ?? 0)),
    rewardCreditsMicro: (() => {
      const stored = Math.max(0, Math.trunc(Number(row.reward_credits_micro ?? 0)));
      if (stored > 0) return stored;
      const rateMicro = Math.max(
        1,
        Math.trunc(Number(row.credits_per_cny_micro ?? 1_000_000)),
      );
      return cnyMicroToCreditsMicroWithTail(
        Math.trunc(Number(row.reward_micro_cny ?? 0)),
        rateMicro,
      ).creditsMicro;
    })(),
    rewardCredits: (() => {
      const stored = Math.max(0, Math.trunc(Number(row.reward_credits_micro ?? 0)));
      const rateMicro = Math.max(
        1,
        Math.trunc(Number(row.credits_per_cny_micro ?? 1_000_000)),
      );
      const micro =
        stored > 0
          ? stored
          : cnyMicroToCreditsMicroWithTail(
              Math.trunc(Number(row.reward_micro_cny ?? 0)),
              rateMicro,
            ).creditsMicro;
      return creditsMicroToCredits(micro);
    })(),
    rateVersion: Math.max(1, Math.trunc(Number(row.rate_version ?? 1))),
    creditsPerCnyMicro: Math.max(
      1,
      Math.trunc(Number(row.credits_per_cny_micro ?? 1_000_000)),
    ),
    status: row.status as ReferralRewardStatus,
    unlockAt: Number(row.unlock_at),
    withdrawable: Number(row.withdrawable ?? 0) === 1,
    note: String(row.note ?? ''),
    createdAt: Number(row.created_at),
    settledAt:
      row.settled_at !== null && row.settled_at !== undefined
        ? Number(row.settled_at)
        : null,
    reversedAt:
      row.reversed_at !== null && row.reversed_at !== undefined
        ? Number(row.reversed_at)
        : null,
  };
}

export class OAuthReferralRepository {
  private readonly ledgerRepo: LedgerRepository;

  constructor(private readonly db: FlashDatabase) {
    this.ledgerRepo = new LedgerRepository(db);
  }

  // --- OAuth Auth States (state + PKCE S256) ---

  public createAuthState(input: {
    rawState: string;
    provider: OAuthProviderId;
    codeVerifier: string;
    mode: OAuthStateMode;
    userId?: string | null;
    redirectTo?: string;
    referralCode?: string | null;
    nonceHash?: string | null;
    inviteCode?: string | null;
    ttlMs?: number;
    now?: number;
  }): OAuthAuthStateRecord {
    const now =
      typeof input.now === 'number' && Number.isFinite(input.now)
        ? Math.floor(input.now)
        : Date.now();
    const ttlMs = Math.max(
      30_000,
      Math.min(30 * 60 * 1000, Math.floor(input.ttlMs ?? OAUTH_STATE_TTL_MS)),
    );
    const stateHash = hashOAuthState(input.rawState);
    const expiresAt = now + ttlMs;
    const redirectTo = sanitizeRedirectPath(input.redirectTo, '/app/overview');
    const referralCode = input.referralCode?.trim().toUpperCase() || null;
    const nonceHash = input.nonceHash?.trim().toLowerCase() || null;
    const inviteCode = input.inviteCode?.trim() || null;
    const userId = input.userId?.trim() || null;

    this.db.withSavepoint('sp_create_oauth_state', () => {
      // Prune stale states older than 1 hour past expiry
      this.db.raw
        .prepare('DELETE FROM oauth_auth_states WHERE expires_at < ?')
        .run(now - 60 * 60 * 1000);

      this.db.raw
        .prepare(
          `INSERT INTO oauth_auth_states (
            state_hash, provider, code_verifier, mode, user_id,
            redirect_to, referral_code, nonce_hash, invite_code, expires_at, consumed_at, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)`,
        )
        .run(
          stateHash,
          input.provider,
          input.codeVerifier,
          input.mode,
          userId,
          redirectTo,
          referralCode,
          nonceHash,
          inviteCode,
          expiresAt,
          now,
        );
    });

    return {
      stateHash,
      provider: input.provider,
      codeVerifier: input.codeVerifier,
      mode: input.mode,
      userId,
      redirectTo,
      referralCode,
      nonceHash,
      inviteCode,
      expiresAt,
      consumedAt: null,
      createdAt: now,
    };
  }

  /**
   * Atomically consumes an OAuth state token (single-use CAS). Returns null if
   * forged, already consumed (replayed), expired, or bound to a different provider.
   */
  public consumeAuthState(
    rawState: string,
    expectedProvider: OAuthProviderId,
    now = Date.now(),
  ): OAuthAuthStateRecord | null {
    const trimmed = rawState.trim();
    if (!trimmed) return null;
    const stateHash = hashOAuthState(trimmed);
    const ts = Math.floor(now);

    let consumed: OAuthAuthStateRecord | null = null;
    this.db.withSavepoint('sp_consume_oauth_state', () => {
      const upd = this.db.raw
        .prepare(
          `UPDATE oauth_auth_states
           SET consumed_at = ?
           WHERE state_hash = ?
             AND provider = ?
             AND consumed_at IS NULL
             AND expires_at > ?`,
        )
        .run(ts, stateHash, expectedProvider, ts);
      if (Number(upd.changes) !== 1) {
        return;
      }
      const row = toPlainObject(
        this.db.raw
          .prepare('SELECT * FROM oauth_auth_states WHERE state_hash = ?')
          .get(stateHash) as OAuthStateRow | undefined,
      );
      if (row) {
        consumed = mapStateRow(row);
      }
    });
    return consumed;
  }

  // --- OAuth Identities (anchored strictly on (provider, provider_subject_id)) ---

  public findIdentityBySubject(
    provider: OAuthProviderId,
    providerSubjectId: string,
  ): OAuthIdentityRecord | undefined {
    const row = toPlainObject(
      this.db.raw
        .prepare(
          `SELECT * FROM user_oauth_identities
           WHERE provider = ? AND provider_subject_id = ?
           LIMIT 1`,
        )
        .get(provider, providerSubjectId.trim()) as
        | OAuthIdentityRow
        | undefined,
    );
    return row ? mapIdentityRow(row) : undefined;
  }

  public listUserIdentities(userId: string): OAuthIdentityRecord[] {
    const rows = toPlainArray(
      this.db.raw
        .prepare(
          `SELECT * FROM user_oauth_identities
           WHERE user_id = ?
           ORDER BY created_at ASC, id ASC`,
        )
        .all(userId.trim()) as OAuthIdentityRow[],
    );
    return rows.map(mapIdentityRow);
  }

  public bindIdentityInTransaction(params: {
    userId: string;
    profile: NormalizedOAuthProfile;
    now?: number;
  }): OAuthIdentityRecord {
    const now = Math.floor(params.now ?? Date.now());
    const userId = params.userId.trim();
    const { profile } = params;

    const existingSubject = this.findIdentityBySubject(
      profile.provider,
      profile.subjectId,
    );
    if (existingSubject) {
      if (existingSubject.userId !== userId) {
        throw new OAuthSubjectConflictError(
          `该 ${profile.provider} 账号已绑定至其他 Flash Studio 账户，请先登录原账户解绑后再试。`,
        );
      }
      this.db.raw
        .prepare(
          `UPDATE user_oauth_identities
           SET provider_username = ?, provider_email = ?, trust_level = ?, account_created_at = ?
           WHERE id = ?`,
        )
        .run(
          profile.username,
          profile.email ?? '',
          profile.trustLevel,
          profile.accountCreatedAt,
          existingSubject.id,
        );
      return this.findIdentityBySubject(profile.provider, profile.subjectId)!;
    }

    const existingForProvider = toPlainObject(
      this.db.raw
        .prepare(
          `SELECT * FROM user_oauth_identities
           WHERE user_id = ? AND provider = ?
           LIMIT 1`,
        )
        .get(userId, profile.provider) as OAuthIdentityRow | undefined,
    );
    if (existingForProvider) {
      throw new OAuthSubjectConflictError(
        `当前账户已绑定另一个 ${profile.provider} 账号，请先解除现有绑定后再重新绑定。`,
      );
    }

    const id = `oau_${crypto.randomBytes(6).toString('hex')}`;
    try {
      this.db.raw
        .prepare(
          `INSERT INTO user_oauth_identities (
            id, user_id, provider, provider_subject_id,
            provider_username, provider_email, trust_level, account_created_at, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          userId,
          profile.provider,
          profile.subjectId,
          profile.username,
          profile.email ?? '',
          profile.trustLevel,
          profile.accountCreatedAt,
          now,
        );
    } catch (err) {
      if (isUniqueConstraintError(err)) {
        throw new OAuthSubjectConflictError(
          `该 ${profile.provider} 账号已被绑定，无法重复关联。`,
        );
      }
      throw err;
    }

    return this.findIdentityBySubject(profile.provider, profile.subjectId)!;
  }

  public unbindIdentity(params: {
    userId: string;
    provider: OAuthProviderId;
    identityRepo: IdentityRepository;
  }): { unbound: boolean } {
    const userId = params.userId.trim();
    const user = params.identityRepo.getUserById(userId);
    if (!user) {
      return { unbound: false };
    }

    let unbound = false;
    this.db.withSavepoint('sp_unbind_oauth_identity', () => {
      const bindings = this.listUserIdentities(userId);
      const target = bindings.find((b) => b.provider === params.provider);
      if (!target) {
        unbound = false;
        return;
      }

      const hasPassword = Boolean(user.passwordHash && user.passwordHash.trim());
      const remainingBindings = bindings.length - 1;
      if (!hasPassword && remainingBindings <= 0) {
        throw new OAuthLastAuthMethodError(
          '请至少保留一种可用的登录方式（邮箱密码或任一已绑第三方账号），避免把自己锁在门外。',
        );
      }

      const res = this.db.raw
        .prepare(
          'DELETE FROM user_oauth_identities WHERE user_id = ? AND provider = ?',
        )
        .run(userId, params.provider);
      unbound = Number(res.changes) > 0;
    });

    return { unbound };
  }

  // --- OAuth Onboarding Anti-Abuse Welcome Grant ---

  public applyWelcomeGrantInTransaction(params: {
    userId: string;
    walletMemberId: string | null;
    profile: NormalizedOAuthProfile;
    evaluation: OAuthWelcomeGrantEvaluation;
    clientIp: string;
    repo: FlashRepository;
    now?: number;
  }): OAuthWelcomeGrantResult {
    const now = Math.floor(params.now ?? Date.now());
    const { evaluation, profile, userId, walletMemberId } = params;

    if (!evaluation.eligible || evaluation.grantMicroCny <= 0) {
      return {
        granted: false,
        grantMicroCny: 0,
        grantCredits: 0,
        tierLabel: evaluation.tierLabel,
        reason: evaluation.reason,
        blockedReason: 'zero_tier',
      };
    }

    if (!walletMemberId) {
      return {
        granted: false,
        grantMicroCny: 0,
        grantCredits: 0,
        tierLabel: evaluation.tierLabel,
        reason: '账户尚未绑定按量钱包，暂未发放体验金。',
        blockedReason: 'wallet_unavailable',
      };
    }

    const existingUserGrant = this.db.raw
      .prepare('SELECT id FROM oauth_welcome_grants WHERE user_id = ? LIMIT 1')
      .get(userId);
    if (existingUserGrant) {
      return {
        granted: false,
        grantMicroCny: 0,
        grantCredits: 0,
        tierLabel: evaluation.tierLabel,
        reason: '每个平台账号仅可领取一次新人体验金，不再重复发放。',
        blockedReason: 'already_claimed_user',
      };
    }

    const existingSubjectGrant = this.db.raw
      .prepare(
        `SELECT id FROM oauth_welcome_grants
         WHERE provider = ? AND provider_subject_id = ?
         LIMIT 1`,
      )
      .get(profile.provider, profile.subjectId);
    if (existingSubjectGrant) {
      return {
        granted: false,
        grantMicroCny: 0,
        grantCredits: 0,
        tierLabel: evaluation.tierLabel,
        reason: '该第三方账号已领取过新人体验金。',
        blockedReason: 'already_claimed_subject',
      };
    }

    const cleanIp = (params.clientIp ?? '').trim();
    if (cleanIp && cleanIp !== 'unknown') {
      const ipCountRow = this.db.raw
        .prepare(
          `SELECT COUNT(*) AS cnt FROM oauth_welcome_grants
           WHERE client_ip = ? AND grant_micro_cny > 0 AND created_at >= ?`,
        )
        .get(cleanIp, now - DAY_MS) as { cnt?: number } | undefined;
      if (Number(ipCountRow?.cnt ?? 0) >= OAUTH_MAX_GRANTS_PER_IP_24H) {
        return {
          granted: false,
          grantMicroCny: 0,
          grantCredits: 0,
          tierLabel: evaluation.tierLabel,
          reason: '当前网络环境 24 小时内领取体验金次数已达上限，请直接充值使用。',
          blockedReason: 'ip_rate_limited',
        };
      }
    }

    const wallet = params.repo.getMemberById(walletMemberId);
    if (!wallet || !wallet.enabled || wallet.totalCostLimitCny === null) {
      return {
        granted: false,
        grantMicroCny: 0,
        grantCredits: 0,
        tierLabel: evaluation.tierLabel,
        reason: '当前钱包状态不支持体验金入账。',
        blockedReason: 'wallet_unavailable',
      };
    }

    const grantId = `owg_${crypto.randomBytes(6).toString('hex')}`;
    this.db.raw
      .prepare(
        `INSERT INTO oauth_welcome_grants (
          id, user_id, provider, provider_subject_id,
          tier_label, grant_micro_cny, client_ip, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        grantId,
        userId,
        profile.provider,
        profile.subjectId,
        evaluation.tierLabel,
        evaluation.grantMicroCny,
        cleanIp,
        now,
      );

    // Note: Welcome grant credits wallet via zero-sum ledger and NEVER creates referral rewards.
    const grantCny = roundMicroCny(evaluation.grantMicroCny / 1_000_000);
    params.repo.creditWalletInTransaction({
      memberId: walletMemberId,
      creditCny: grantCny,
      actorUserId: userId,
      note: `OAuth 体验金（${profile.provider} · ${evaluation.tierLabel}，不可提现且不计返佣）`,
      now,
    });
    incrementMemberPromoCredit(this.db, walletMemberId, grantCny, now);
    params.repo.invalidateCaches();

    return {
      granted: true,
      grantMicroCny: evaluation.grantMicroCny,
      grantCredits: evaluation.grantCredits,
      tierLabel: evaluation.tierLabel,
      reason: evaluation.reason,
    };
  }

  // --- User Referral Codes & Inviter Binding ---

  public getOrCreateUserReferral(
    userId: string,
    now = Date.now(),
  ): UserReferralRecord {
    const cleanUserId = userId.trim();
    const existing = toPlainObject(
      this.db.raw
        .prepare('SELECT * FROM user_referrals WHERE user_id = ? LIMIT 1')
        .get(cleanUserId) as UserReferralRow | undefined,
    );
    if (existing) {
      return mapUserReferralRow(existing);
    }

    const ts = Math.floor(now);
    let created: UserReferralRecord | null = null;
    this.db.withSavepoint('sp_ensure_user_referral', () => {
      const again = toPlainObject(
        this.db.raw
          .prepare('SELECT * FROM user_referrals WHERE user_id = ? LIMIT 1')
          .get(cleanUserId) as UserReferralRow | undefined,
      );
      if (again) {
        created = mapUserReferralRow(again);
        return;
      }
      const insertStmt = this.db.raw.prepare(
        `INSERT INTO user_referrals (
          user_id, referral_code, referrer_user_id, bound_at, created_at
        ) VALUES (?, ?, NULL, NULL, ?)`,
      );
      for (let attempt = 0; attempt < 10; attempt += 1) {
        const candidate = generateReferralCode();
        try {
          insertStmt.run(cleanUserId, candidate, ts);
          created = {
            userId: cleanUserId,
            referralCode: candidate,
            referrerUserId: null,
            boundAt: null,
            createdAt: ts,
          };
          return;
        } catch (err) {
          if (isUniqueConstraintError(err)) continue;
          throw err;
        }
      }
      throw new ReferralConflictError('生成邀请码冲突，请稍后重试');
    });

    return created!;
  }

  public getUserReferralByCode(code: string): UserReferralRecord | undefined {
    const trimmed = code.trim();
    if (!trimmed) return undefined;
    const row = toPlainObject(
      this.db.raw
        .prepare(
          'SELECT * FROM user_referrals WHERE referral_code = ? COLLATE NOCASE LIMIT 1',
        )
        .get(trimmed) as UserReferralRow | undefined,
    );
    return row ? mapUserReferralRow(row) : undefined;
  }

  public bindReferrer(params: {
    refereeUserId: string;
    referralCode: string;
    now?: number;
  }): UserReferralRecord {
    const refereeUserId = params.refereeUserId.trim();
    const code = params.referralCode.trim();
    if (!code) {
      throw new ReferralValidationError('请输入有效的邀请码');
    }

    const ts = Math.floor(params.now ?? Date.now());
    let updated!: UserReferralRecord;

    this.db.withSavepoint('sp_bind_referrer', () => {
      const refereeRec = this.getOrCreateUserReferral(refereeUserId, ts);
      if (refereeRec.referrerUserId) {
        throw new ReferralConflictError('当前账号已绑定邀请人，不可更改或重复绑定');
      }

      const inviterRec = this.getUserReferralByCode(code);
      if (!inviterRec) {
        throw new ReferralValidationError('邀请码无效或不存在');
      }
      if (inviterRec.userId === refereeUserId) {
        throw new ReferralValidationError('禁止自邀自返：不能绑定自己的邀请码');
      }

      // Cycle detection: ensure refereeUserId is not already an ancestor of inviterRec.userId
      const visited = new Set<string>([refereeUserId]);
      let cursor: string | null = inviterRec.userId;
      for (let hop = 0; hop < 32 && cursor; hop += 1) {
        if (visited.has(cursor)) {
          throw new ReferralValidationError('检测到循环邀请链路，已拒绝绑定');
        }
        visited.add(cursor);
        const parentRow = this.db.raw
          .prepare(
            'SELECT referrer_user_id FROM user_referrals WHERE user_id = ? LIMIT 1',
          )
          .get(cursor) as { referrer_user_id?: string | null } | undefined;
        cursor = parentRow?.referrer_user_id
          ? String(parentRow.referrer_user_id)
          : null;
      }

      // Cannot retroactively bind after already paying/refunding/disputing an order or generating referral rewards
      if (hasPriorPaidOrderOrReward(this.db, refereeUserId)) {
        throw new ReferralConflictError(
          '仅限注册时或首笔付费前绑定邀请关系，当前账号已产生订单记录。',
        );
      }

      const upd = this.db.raw
        .prepare(
          `UPDATE user_referrals
           SET referrer_user_id = ?, bound_at = ?
           WHERE user_id = ? AND referrer_user_id IS NULL`,
        )
        .run(inviterRec.userId, ts, refereeUserId);
      if (Number(upd.changes) !== 1) {
        throw new ReferralConflictError('当前账号已绑定邀请人，不可更改');
      }

      updated = this.getOrCreateUserReferral(refereeUserId, ts);
    });

    return updated;
  }

  // --- Independent Referral Rewards (Zero pollution of merchants table!) ---

  public getRewardByOrderId(
    sourceOrderId: string,
  ): ReferralRewardRecord | undefined {
    const row = toPlainObject(
      this.db.raw
        .prepare(
          'SELECT * FROM referral_rewards WHERE source_order_id = ? LIMIT 1',
        )
        .get(sourceOrderId.trim()) as ReferralRewardRow | undefined,
    );
    return row ? mapReferralRewardRow(row) : undefined;
  }

  public recordReferralRewardForPaidOrder(
    input: RecordReferralRewardInput,
  ): RecordReferralRewardResult {
    const providerClean = (input.provider ?? '').trim().toLowerCase();
    if (!ELIGIBLE_REFERRAL_PROVIDERS.has(providerClean)) {
      return { created: false, reason: 'ineligible_source', reward: null };
    }
    const provider = providerClean as 'epay' | 'stripe';

    if (
      typeof input.paidMicroCny !== 'number' ||
      !Number.isInteger(input.paidMicroCny) ||
      input.paidMicroCny <= 0
    ) {
      return { created: false, reason: 'invalid_amount', reward: null };
    }

    const sourceOrderId = input.sourceOrderId?.trim();
    const refereeUserId = input.refereeUserId?.trim();
    if (!sourceOrderId || !refereeUserId) {
      return { created: false, reason: 'invalid_amount', reward: null };
    }

    const existing = this.getRewardByOrderId(sourceOrderId);
    if (existing) {
      return { created: false, reason: 'duplicate_order', reward: existing };
    }

    const referralRow = toPlainObject(
      this.db.raw
        .prepare(
          'SELECT * FROM user_referrals WHERE user_id = ? LIMIT 1',
        )
        .get(refereeUserId) as UserReferralRow | undefined,
    );
    const referrerUserId = referralRow?.referrer_user_id
      ? String(referralRow.referrer_user_id)
      : null;
    if (!referrerUserId) {
      return { created: false, reason: 'no_referrer', reward: null };
    }
    if (referrerUserId === refereeUserId) {
      return { created: false, reason: 'self_referral_blocked', reward: null };
    }

    const rateBps =
      typeof input.rewardRateBps === 'number' &&
      Number.isInteger(input.rewardRateBps) &&
      input.rewardRateBps >= 0 &&
      input.rewardRateBps <= 5_000
        ? input.rewardRateBps
        : DEFAULT_REFERRAL_REWARD_RATE_BPS;

    // Pure integer arithmetic: zero floating-point drift!
    const rewardMicroCny = Math.floor((input.paidMicroCny * rateBps) / 10_000);
    if (rewardMicroCny <= 0) {
      return { created: false, reason: 'zero_reward', reward: null };
    }

    const creditCfg = this.db.getSystemSettings().credits;
    const rateVersion = input.rateVersion ?? creditCfg.rateVersion;
    const creditsPerCnyMicro =
      input.creditsPerCnyMicro ??
      creditsPerCnyToMicro(creditCfg.rechargeCreditsPerCny);
    const rewardCreditsMicro =
      input.baseCreditsMicro !== undefined && input.baseCreditsMicro > 0
        ? scaleCreditsMicroByRatio(input.baseCreditsMicro, rateBps, 10_000, 'floor')
        : cnyMicroToCreditsMicroWithTail(
            rewardMicroCny,
            creditsPerCnyMicro,
            'floor',
          ).creditsMicro;

    const now = Math.floor(input.now ?? Date.now());
    let holdDays: number;
    let withdrawable = 0;
    if (provider === 'stripe') {
      const requested =
        typeof input.holdDays === 'number' && Number.isFinite(input.holdDays)
          ? Math.floor(input.holdDays)
          : STRIPE_REFERRAL_HOLD_DAYS_DEFAULT;
      holdDays = Math.max(
        STRIPE_REFERRAL_HOLD_DAYS_MIN,
        Math.min(STRIPE_REFERRAL_HOLD_DAYS_MAX, requested),
      );
      // Stripe referral rewards are strictly consumption-only (non-withdrawable)
      withdrawable = 0;
    } else {
      const requested =
        typeof input.holdDays === 'number' && Number.isFinite(input.holdDays)
          ? Math.floor(input.holdDays)
          : EPAY_REFERRAL_HOLD_DAYS;
      holdDays = Math.max(EPAY_REFERRAL_HOLD_DAYS, requested);
      withdrawable = input.withdrawable === true ? 1 : 0;
    }

    const unlockAt = now + holdDays * DAY_MS;
    const id = `rfr_${crypto.randomBytes(6).toString('hex')}`;
    const note = (
      input.note?.trim() ||
      `订单 ${sourceOrderId} 实付返佣（${provider.toUpperCase()} T+${holdDays} 冻结）`
    ).slice(0, 300);

    try {
      this.db.raw
        .prepare(
          `INSERT INTO referral_rewards (
            id, referrer_user_id, referee_user_id, source_order_id,
            provider, paid_micro_cny, reward_rate_bps, reward_micro_cny,
            reward_credits_micro, rate_version, credits_per_cny_micro,
            status, unlock_at, withdrawable, note,
            created_at, settled_at, reversed_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending_hold', ?, ?, ?, ?, NULL, NULL)`,
        )
        .run(
          id,
          referrerUserId,
          refereeUserId,
          sourceOrderId,
          provider,
          input.paidMicroCny,
          rateBps,
          rewardMicroCny,
          rewardCreditsMicro,
          rateVersion,
          creditsPerCnyMicro,
          unlockAt,
          withdrawable,
          note,
          now,
        );
    } catch (err) {
      if (isUniqueConstraintError(err)) {
        const dup = this.getRewardByOrderId(sourceOrderId) ?? null;
        return { created: false, reason: 'duplicate_order', reward: dup };
      }
      throw err;
    }

    return {
      created: true,
      reason: 'ok',
      reward: this.getRewardByOrderId(sourceOrderId)!,
    };
  }

  public settleDueReferralRewards(
    repo: FlashRepository,
    options?: { now?: number; limit?: number },
  ): SettleDueReferralRewardsResult {
    const now = Math.floor(options?.now ?? Date.now());
    const limit = Math.min(
      Math.max(Math.floor(options?.limit ?? 100), 1),
      500,
    );

    const dueRows = toPlainArray(
      this.db.raw
        .prepare(
          `SELECT * FROM referral_rewards
           WHERE status = 'pending_hold' AND unlock_at <= ?
           ORDER BY unlock_at ASC, created_at ASC
           LIMIT ?`,
        )
        .all(now, limit) as ReferralRewardRow[],
    );

    let settledCount = 0;
    let settledMicroCny = 0;
    let skippedCount = 0;
    const settledItems: ReferralRewardRecord[] = [];

    for (const row of dueRows) {
      const reward = mapReferralRewardRow(row);
      let didSettle = false;

      this.db.withSavepoint('sp_settle_referral_reward', () => {
        const userRow = this.db.raw
          .prepare('SELECT wallet_member_id, status FROM users WHERE id = ? LIMIT 1')
          .get(reward.referrerUserId) as
          | { wallet_member_id?: string | null; status?: string }
          | undefined;
        const walletId = userRow?.wallet_member_id
          ? String(userRow.wallet_member_id)
          : null;
        if (!walletId || userRow?.status === 'disabled') {
          return;
        }
        const wallet = repo.getMemberById(walletId);
        if (!wallet || !wallet.enabled || wallet.totalCostLimitCny === null) {
          return;
        }

        const upd = this.db.raw
          .prepare(
            `UPDATE referral_rewards
             SET status = 'settled', settled_at = ?
             WHERE id = ? AND status = 'pending_hold' AND unlock_at <= ?`,
          )
          .run(now, reward.id, now);
        if (Number(upd.changes) !== 1) {
          return;
        }

        const creditCny = roundMicroCny(reward.rewardMicroCny / 1_000_000);
        repo.creditWalletInTransaction({
          memberId: walletId,
          creditCny,
          actorUserId: null,
          note: `邀请返佣解冻入账（订单 ${reward.sourceOrderId}，仅限站内消费）`,
          now,
          creditsMicroOverride: reward.rewardCreditsMicro,
          creditBucket: 'promo',
          creditRefType: 'referral_reward',
          creditRefId: reward.id,
          creditIdempotencyKey: `ref_settle:${reward.id}`,
          rateVersion: reward.rateVersion,
          creditsPerCnyMicro: reward.creditsPerCnyMicro,
        });
        incrementMemberPromoCredit(this.db, walletId, creditCny, now);
        repo.invalidateCaches();
        didSettle = true;
      });

      if (didSettle) {
        const updated = this.getRewardByOrderId(reward.sourceOrderId);
        if (updated) {
          settledItems.push(updated);
        }
        settledCount += 1;
        settledMicroCny += reward.rewardMicroCny;
      } else {
        skippedCount += 1;
      }
    }

    return {
      settledCount,
      settledMicroCny,
      skippedCount,
      items: settledItems,
    };
  }

  /**
   * Atomically cancels a pending referral reward OR reverses a settled referral
   * reward via zero-sum double-entry ledger entries (wallet -, platform +) when
   * the underlying payment order is refunded or disputed/charged back.
   * Never touches the `merchants` table.
   */
  public reverseReferralRewardForOrder(
    repo: FlashRepository,
    input: ReverseReferralRewardInput,
  ): ReverseReferralRewardResult {
    const sourceOrderId = input.sourceOrderId?.trim();
    if (!sourceOrderId) {
      return {
        reversed: false,
        reason: 'not_found',
        action: 'none',
        clawedBackMicroCny: 0,
        reward: null,
      };
    }

    const now = Math.floor(input.now ?? Date.now());
    const reasonText = (input.reason ?? 'order_refund_or_dispute').trim().slice(0, 120);

    let result: ReverseReferralRewardResult = {
      reversed: false,
      reason: 'not_found',
      action: 'none',
      clawedBackMicroCny: 0,
      reward: null,
    };

    this.db.withSavepoint('sp_reverse_referral_reward', () => {
      const existing = this.getRewardByOrderId(sourceOrderId);
      if (!existing) {
        return;
      }
      if (existing.status === 'canceled' || existing.status === 'reversed') {
        result = {
          reversed: false,
          reason: 'already_reversed',
          action: 'none',
          clawedBackMicroCny: 0,
          reward: existing,
        };
        return;
      }

      if (existing.status === 'pending_hold') {
        const note = `${existing.note} | 主单退款/拒付作废(${reasonText})`.slice(0, 300);
        const upd = this.db.raw
          .prepare(
            `UPDATE referral_rewards
             SET status = 'canceled', reversed_at = ?, note = ?
             WHERE id = ? AND status = 'pending_hold'`,
          )
          .run(now, note, existing.id);
        if (Number(upd.changes) === 1) {
          result = {
            reversed: true,
            reason: 'ok',
            action: 'canceled_pending_hold',
            clawedBackMicroCny: 0,
            reward: this.getRewardByOrderId(sourceOrderId)!,
          };
        }
        return;
      }

      // Case: already settled -> atomically reverse from referrer wallet + zero-sum ledger
      const userRow = this.db.raw
        .prepare('SELECT wallet_member_id FROM users WHERE id = ? LIMIT 1')
        .get(existing.referrerUserId) as
        | { wallet_member_id?: string | null }
        | undefined;
      const walletId = userRow?.wallet_member_id
        ? String(userRow.wallet_member_id)
        : null;
      if (!walletId) {
        result = {
          reversed: false,
          reason: 'wallet_unavailable',
          action: 'none',
          clawedBackMicroCny: 0,
          reward: existing,
        };
        return;
      }

      const walletRow = toPlainObject(
        this.db.raw
          .prepare(
            'SELECT id, name, total_cost_limit_cny, earned_cny, used_cost_cny FROM members WHERE id = ? LIMIT 1',
          )
          .get(walletId) as
          | {
              id: string;
              name: string;
              total_cost_limit_cny: number | null;
              earned_cny: number;
              used_cost_cny: number;
            }
          | undefined,
      );
      if (!walletRow || walletRow.total_cost_limit_cny === null) {
        result = {
          reversed: false,
          reason: 'wallet_unavailable',
          action: 'none',
          clawedBackMicroCny: 0,
          reward: existing,
        };
        return;
      }

      const reverseNote = `${existing.note} | 主单退款/拒付冲正(${reasonText})`.slice(
        0,
        300,
      );
      const upd = this.db.raw
        .prepare(
          `UPDATE referral_rewards
           SET status = 'reversed', reversed_at = ?, note = ?
           WHERE id = ? AND status = 'settled'`,
        )
        .run(now, reverseNote, existing.id);
      if (Number(upd.changes) !== 1) {
        return;
      }

      const clawbackCny = roundMicroCny(existing.rewardMicroCny / 1_000_000);
      const beforeLimit = roundMicroCny(Number(walletRow.total_cost_limit_cny));
      // Keep total_cost_limit_cny >= 0 so bounded wallets never turn unlimited; overflow debt goes into earned_cny.
      const beforeLimitMicro = Math.round(beforeLimit * 1_000_000);
      const beforeEarnedMicro = Math.round(
        Number(walletRow.earned_cny ?? 0) * 1_000_000,
      );
      const fromLimitMicro = Math.min(
        Math.max(0, beforeLimitMicro),
        existing.rewardMicroCny,
      );
      const fromEarnedMicro = existing.rewardMicroCny - fromLimitMicro;
      const afterLimit = roundMicroCny((beforeLimitMicro - fromLimitMicro) / 1_000_000);
      const afterEarned = roundMicroCny((beforeEarnedMicro - fromEarnedMicro) / 1_000_000);
      const usedCost = roundMicroCny(Number(walletRow.used_cost_cny ?? 0));

      this.db.raw
        .prepare(
          'UPDATE members SET total_cost_limit_cny = ?, earned_cny = ?, updated_at = ? WHERE id = ?',
        )
        .run(afterLimit, afterEarned, now, walletId);

      const adjNote = `邀请返佣逆向冲正（订单 ${sourceOrderId}，原因：${reasonText}）`.slice(
        0,
        300,
      );
      this.db.raw
        .prepare(
          `INSERT INTO quota_adjustments (
            id, created_at, target_type, target_id, target_name, action,
            delta_total_limit_cny, delta_used_cost_cny,
            before_total_limit_cny, after_total_limit_cny,
            before_used_cost_cny, after_used_cost_cny, actor_user_id, note
          ) VALUES (?, ?, 'member', ?, ?, 'limit_change', ?, NULL, ?, ?, ?, ?, NULL, ?)`,
        )
        .run(
          `adj_${crypto.randomBytes(6).toString('hex')}`,
          now,
          walletRow.id,
          walletRow.name,
          roundMicroCny(-clawbackCny),
          beforeLimit,
          afterLimit,
          usedCost,
          usedCost,
          adjNote,
        );

      // Zero-sum double-entry ledger: wallet (-clawbackCny) + platform (+clawbackCny) = 0
      this.ledgerRepo.insertEntries(
        [
          {
            createdAt: now,
            requestId: null,
            accountType: 'wallet',
            accountId: walletRow.id,
            kind: 'adjust',
            amountCny: roundMicroCny(-clawbackCny),
            merchantId: null,
            hop: 0,
            note: adjNote,
          },
          {
            createdAt: now,
            requestId: null,
            accountType: 'platform',
            accountId: 'platform',
            kind: 'adjust',
            amountCny: clawbackCny,
            merchantId: null,
            hop: 0,
            note: adjNote,
          },
        ],
        { inTransaction: true, now },
      );

      if (existing.rewardCreditsMicro > 0) {
        const creditsRepo = getCreditsRepository(this.db);
        creditsRepo.creditWalletCreditsInTransaction({
          memberId: walletRow.id,
          bucket: 'promo',
          creditsMicro: -existing.rewardCreditsMicro,
          refType: 'referral_reversal',
          refId: existing.id,
          idempotencyKey: `ref_rev:${existing.id}`,
          cashCurrency: 'CNY',
          cashAmountMicroCny: -existing.rewardMicroCny,
          rateVersion: existing.rateVersion,
          creditsPerCnyMicro: existing.creditsPerCnyMicro,
          note: adjNote,
          now,
        });
      }

      this.db.bumpMembersVersion();
      repo.invalidateCaches();

      result = {
        reversed: true,
        reason: 'ok',
        action: 'reversed_settled_wallet',
        clawedBackMicroCny: existing.rewardMicroCny,
        reward: this.getRewardByOrderId(sourceOrderId)!,
      };
    });

    return result;
  }

  public getUserReferralDashboard(
    userId: string,
    options?: { limit?: number; now?: number },
  ): UserReferralDashboardSummary {
    const cleanUserId = userId.trim();
    const rec = this.getOrCreateUserReferral(cleanUserId, options?.now);
    const limit = Math.min(Math.max(Math.floor(options?.limit ?? 30), 1), 100);

    const refCountRow = this.db.raw
      .prepare(
        'SELECT COUNT(*) AS cnt FROM user_referrals WHERE referrer_user_id = ?',
      )
      .get(cleanUserId) as { cnt?: number } | undefined;

    const sumRows = toPlainArray(
      this.db.raw
        .prepare(
          `SELECT status, COALESCE(SUM(reward_micro_cny), 0) AS total_micro
           FROM referral_rewards
           WHERE referrer_user_id = ?
           GROUP BY status`,
        )
        .all(cleanUserId) as Array<{ status: string; total_micro: number }>,
    );

    let pendingMicroCny = 0;
    let settledMicroCny = 0;
    let reversedMicroCny = 0;
    let canceledMicroCny = 0;
    for (const r of sumRows) {
      const val = Math.trunc(Number(r.total_micro ?? 0));
      if (r.status === 'pending_hold') pendingMicroCny = val;
      else if (r.status === 'settled') settledMicroCny = val;
      else if (r.status === 'reversed') reversedMicroCny = val;
      else if (r.status === 'canceled') canceledMicroCny = val;
    }

    const rewardRows = toPlainArray(
      this.db.raw
        .prepare(
          `SELECT * FROM referral_rewards
           WHERE referrer_user_id = ?
           ORDER BY created_at DESC, rowid DESC
           LIMIT ?`,
        )
        .all(cleanUserId, limit) as ReferralRewardRow[],
    );

    return {
      referralCode: rec.referralCode,
      referrerUserId: rec.referrerUserId,
      boundAt: rec.boundAt,
      referredUserCount: Number(refCountRow?.cnt ?? 0),
      pendingMicroCny,
      settledMicroCny,
      reversedMicroCny,
      canceledMicroCny,
      totalEarnedMicroCny: pendingMicroCny + settledMicroCny,
      rewards: rewardRows.map(mapReferralRewardRow),
      policy: {
        rewardRateBps: DEFAULT_REFERRAL_REWARD_RATE_BPS,
        epayHoldDays: EPAY_REFERRAL_HOLD_DAYS,
        stripeHoldDaysMin: STRIPE_REFERRAL_HOLD_DAYS_MIN,
        stripeHoldDaysMax: STRIPE_REFERRAL_HOLD_DAYS_MAX,
        stripeHoldDaysDefault: STRIPE_REFERRAL_HOLD_DAYS_DEFAULT,
        withdrawable: false,
        excludedSources: [
          'card_key',
          'bonus_credits',
          'welcome_grant',
          'admin_adjustment',
        ],
      },
    };
  }

  public listRecentRewards(limit = 50): ReferralRewardRecord[] {
    const safeLimit = Math.min(Math.max(Math.floor(limit), 1), 200);
    const rows = toPlainArray(
      this.db.raw
        .prepare(
          `SELECT * FROM referral_rewards
           ORDER BY created_at DESC, rowid DESC
           LIMIT ?`,
        )
        .all(safeLimit) as ReferralRewardRow[],
    );
    return rows.map(mapReferralRewardRow);
  }
}

// --- Standalone exported integration helpers for payment & refund modules ---

export function recordReferralRewardForPaidOrder(
  db: FlashDatabase,
  input: RecordReferralRewardInput,
): RecordReferralRewardResult {
  return new OAuthReferralRepository(db).recordReferralRewardForPaidOrder(input);
}

export function settleDueReferralRewards(
  db: FlashDatabase,
  repo: FlashRepository,
  options?: { now?: number; limit?: number },
): SettleDueReferralRewardsResult {
  return new OAuthReferralRepository(db).settleDueReferralRewards(
    repo,
    options,
  );
}

export function reverseReferralRewardForOrder(
  db: FlashDatabase,
  repo: FlashRepository,
  input: ReverseReferralRewardInput,
): ReverseReferralRewardResult {
  return new OAuthReferralRepository(db).reverseReferralRewardForOrder(
    repo,
    input,
  );
}
