import crypto from 'node:crypto';
import { roundMicroCny } from '../core/billing-chain.js';
import {
  cnyMicroToCreditsMicroWithTail,
  creditsMicroToCredits,
  creditsPerCnyToMicro,
  creditsToCreditsMicro,
} from '../core/credits/units.js';
import {
  InvalidUsageAdjustmentError,
  toMicroCnyInt,
  type FlashRepository,
  type MemberRecord,
} from './repositories.js';
import { toPlainArray, toPlainObject, type FlashDatabase } from './sqlite.js';

export type RedeemCodeKind = 'credits' | 'invite';
export type RedeemFundingBucket = 'promo' | 'paid';

export const VALID_REDEEM_CODE_KINDS = new Set<RedeemCodeKind>([
  'credits',
  'invite',
]);

export const VALID_REDEEM_FUNDING_BUCKETS = new Set<RedeemFundingBucket>([
  'promo',
  'paid',
]);

// 32-char unambiguous alphabet (256 % 32 === 0 -> zero modulo bias)
const CODE_ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
const HIGH_ENTROPY_GROUP_COUNT = 7;
const HIGH_ENTROPY_GROUP_LEN = 4;
// 7 * 4 = 28 Base32 chars * 5 bits/char = 140 bits of CSPRNG entropy (>= 128-bit)
export const GENERATED_REDEEM_CODE_ENTROPY_BITS =
  HIGH_ENTROPY_GROUP_COUNT * HIGH_ENTROPY_GROUP_LEN * 5;
const HASHED_CODE_SENTINEL_PREFIX = 'hashed:';

export class RedeemValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RedeemValidationError';
  }
}

export class RedeemNotFoundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RedeemNotFoundError';
  }
}

export class RedeemConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RedeemConflictError';
  }
}

export class RedeemGoneError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RedeemGoneError';
  }
}

export interface RedeemCodeRecord {
  id: string;
  code: string;
  codePrefix: string;
  isHashed: boolean;
  kind: RedeemCodeKind;
  fundingBucket: RedeemFundingBucket;
  creditCny: number;
  creditsMicro: number;
  credits: number;
  rateVersion: number;
  creditsPerCnyMicro: number;
  maxUses: number;
  usedCount: number;
  expiresAt: number | null;
  enabled: boolean;
  note: string;
  createdByUserId: string | null;
  createdAt: number;
}

export interface RedeemCodeUsageView {
  id: string;
  codeId: string;
  codeSnapshot: string;
  userId: string;
  username: string | null;
  displayName: string | null;
  walletMemberId: string;
  creditCny: number;
  createdAt: number;
}

export interface CreateRedeemCodesInput {
  kind?: RedeemCodeKind;
  fundingBucket?: RedeemFundingBucket;
  code?: string;
  count?: number;
  prefix?: string;
  creditCny: number;
  credits?: number;
  maxUses?: number;
  expiresAt?: number | null;
  enabled?: boolean;
  note?: string;
  createdByUserId?: string | null;
  now?: number;
}

export interface UpdateRedeemCodeInput {
  enabled?: boolean;
  maxUses?: number;
  expiresAt?: number | null;
  note?: string;
}

export interface ListRedeemCodesFilter {
  kind?: RedeemCodeKind;
  enabled?: boolean;
  q?: string;
  limit?: number;
  offset?: number;
}

interface RedeemCodeRow extends Record<string, unknown> {
  id: string;
  code: string;
  code_hash?: string | null;
  code_prefix?: string | null;
  kind: string;
  funding_bucket?: string | null;
  credit_cny: number;
  credits_micro?: number | null;
  rate_version?: number | null;
  credits_per_cny_micro?: number | null;
  max_uses: number;
  used_count: number;
  expires_at: number | null;
  enabled: number;
  note: string;
  created_by_user_id: string | null;
  created_at: number;
}

function isUniqueConstraintError(err: unknown): boolean {
  return (
    err instanceof Error &&
    err.message.toLowerCase().includes('unique constraint failed')
  );
}

function normalizeZero(val: number): number {
  return Object.is(val, -0) ? 0 : val;
}

export function maskRedeemCodeForNote(code: string): string {
  const clean = code.trim();
  if (clean.length <= 6) {
    return `${clean.slice(0, 2)}***`;
  }
  if (clean.length <= 14) {
    return `${clean.slice(0, 4)}***${clean.slice(-4)}`;
  }
  return `${clean.slice(0, 7)}***${clean.slice(-4)}`;
}

export function hashRedeemCode(rawCode: string): string {
  return crypto
    .createHash('sha256')
    .update(rawCode.trim().toUpperCase(), 'utf8')
    .digest('hex');
}

export function normalizeCodeString(raw: string): string {
  const cleaned = raw.trim().toUpperCase();
  if (cleaned.length < 4 || cleaned.length > 64) {
    throw new RedeemValidationError('卡密长度需为 4–64 位');
  }
  if (!/^[A-Z0-9_-]+$/.test(cleaned)) {
    throw new RedeemValidationError(
      '卡密仅支持大写字母、数字、连字符（-）与下划线（_）',
    );
  }
  return cleaned;
}

export function generateRandomCode(prefix = 'FS'): string {
  const cleanPrefix = prefix
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '')
    .slice(0, 8);
  const totalChars = HIGH_ENTROPY_GROUP_COUNT * HIGH_ENTROPY_GROUP_LEN;
  const bytes = crypto.randomBytes(totalChars);
  const groups: string[] = [];
  for (let g = 0; g < HIGH_ENTROPY_GROUP_COUNT; g += 1) {
    let segment = '';
    const offset = g * HIGH_ENTROPY_GROUP_LEN;
    for (let i = 0; i < HIGH_ENTROPY_GROUP_LEN; i += 1) {
      segment += CODE_ALPHABET[bytes[offset + i]! & 31];
    }
    groups.push(segment);
  }
  const body = groups.join('-');
  return cleanPrefix ? `${cleanPrefix}-${body}` : body;
}

export class RedeemRepository {
  constructor(private readonly db: FlashDatabase) {}

  private mapRow(row: RedeemCodeRow): RedeemCodeRecord {
    const codeHash =
      typeof row.code_hash === 'string' && row.code_hash.trim().length > 0
        ? row.code_hash.trim()
        : null;
    const isHashed = codeHash !== null;
    const rawCodeCol = String(row.code ?? '');
    const storedPrefix =
      typeof row.code_prefix === 'string' && row.code_prefix.trim().length > 0
        ? row.code_prefix.trim()
        : isHashed
          ? `${HASHED_CODE_SENTINEL_PREFIX}${String(row.id).slice(-6)}`
          : maskRedeemCodeForNote(rawCodeCol);

    return {
      id: String(row.id),
      code: isHashed ? storedPrefix : rawCodeCol,
      codePrefix: storedPrefix,
      isHashed,
      kind: row.kind === 'invite' ? 'invite' : 'credits',
      fundingBucket: row.funding_bucket === 'paid' ? 'paid' : 'promo',
      creditCny: normalizeZero(roundMicroCny(Number(row.credit_cny ?? 0))),
      creditsMicro: (() => {
        const stored = Math.max(0, Math.trunc(Number(row.credits_micro ?? 0)));
        if (stored > 0) return stored;
        const rateMicro = Math.max(
          1,
          Math.trunc(Number(row.credits_per_cny_micro ?? 1_000_000)),
        );
        return cnyMicroToCreditsMicroWithTail(
          toMicroCnyInt(Number(row.credit_cny ?? 0)),
          rateMicro,
        ).creditsMicro;
      })(),
      credits: (() => {
        const stored = Math.max(0, Math.trunc(Number(row.credits_micro ?? 0)));
        const rateMicro = Math.max(
          1,
          Math.trunc(Number(row.credits_per_cny_micro ?? 1_000_000)),
        );
        const micro =
          stored > 0
            ? stored
            : cnyMicroToCreditsMicroWithTail(
                toMicroCnyInt(Number(row.credit_cny ?? 0)),
                rateMicro,
              ).creditsMicro;
        return creditsMicroToCredits(micro);
      })(),
      rateVersion: Math.max(1, Math.trunc(Number(row.rate_version ?? 1))),
      creditsPerCnyMicro: Math.max(
        1,
        Math.trunc(Number(row.credits_per_cny_micro ?? 1_000_000)),
      ),
      maxUses: Math.max(1, Number(row.max_uses ?? 1)),
      usedCount: Math.max(0, Number(row.used_count ?? 0)),
      expiresAt:
        row.expires_at !== null && row.expires_at !== undefined
          ? Number(row.expires_at)
          : null,
      enabled: Number(row.enabled ?? 1) === 1,
      note: String(row.note ?? ''),
      createdByUserId: row.created_by_user_id
        ? String(row.created_by_user_id)
        : null,
      createdAt: Number(row.created_at),
    };
  }

  public getById(id: string): RedeemCodeRecord | undefined {
    const row = toPlainObject(
      this.db.raw
        .prepare('SELECT * FROM redeem_codes WHERE id = ?')
        .get(id.trim()) as RedeemCodeRow | undefined,
    );
    return row ? this.mapRow(row) : undefined;
  }

  public getByCode(code: string): RedeemCodeRecord | undefined {
    const trimmed = code.trim();
    if (!trimmed) return undefined;
    const normalized = trimmed.toUpperCase();
    const digest = hashRedeemCode(normalized);

    // 1. Primary lookup: SHA-256 hash of normalized code (new high-entropy hashed codes)
    const hashedRow = toPlainObject(
      this.db.raw
        .prepare('SELECT * FROM redeem_codes WHERE code_hash = ? LIMIT 1')
        .get(digest) as RedeemCodeRow | undefined,
    );
    if (hashedRow) {
      return this.mapRow(hashedRow);
    }

    // 2. Legacy compatibility fallback: historical plaintext rows (code_hash IS NULL/empty)
    const legacyRow = toPlainObject(
      this.db.raw
        .prepare(
          `SELECT * FROM redeem_codes
           WHERE (code_hash IS NULL OR code_hash = '')
             AND code = ? COLLATE NOCASE
           LIMIT 1`,
        )
        .get(normalized) as RedeemCodeRow | undefined,
    );
    return legacyRow ? this.mapRow(legacyRow) : undefined;
  }

  public createCodes(input: CreateRedeemCodesInput): RedeemCodeRecord[] {
    const kind: RedeemCodeKind = input.kind ?? 'credits';
    if (!VALID_REDEEM_CODE_KINDS.has(kind)) {
      throw new RedeemValidationError(`无效的卡密类型: ${String(input.kind)}`);
    }

    if (typeof input.creditCny !== 'number' || !Number.isFinite(input.creditCny)) {
      throw new RedeemValidationError('面额必须为有效数字');
    }
    const creditCny = normalizeZero(roundMicroCny(input.creditCny));
    if (kind === 'credits' && creditCny <= 0) {
      throw new RedeemValidationError('积分兑换码面额必须大于 0');
    }
    if (creditCny < 0 || creditCny > 1_000_000) {
      throw new RedeemValidationError('面额需在 0 – 1,000,000 元之间');
    }

    const maxUses = input.maxUses ?? 1;
    if (!Number.isInteger(maxUses) || maxUses < 1 || maxUses > 10_000) {
      throw new RedeemValidationError('最大可用次数需为 1–10,000 的整数');
    }

    const expiresAt =
      input.expiresAt !== undefined && input.expiresAt !== null
        ? Math.floor(input.expiresAt)
        : null;
    if (expiresAt !== null && (!Number.isFinite(expiresAt) || expiresAt <= 0)) {
      throw new RedeemValidationError('过期时间格式无效');
    }

    const customCode =
      typeof input.code === 'string' && input.code.trim().length > 0
        ? normalizeCodeString(input.code)
        : null;
    const count = customCode ? 1 : Math.floor(input.count ?? 1);
    if (!Number.isInteger(count) || count < 1 || count > 50) {
      throw new RedeemValidationError('单次生成数量需在 1–50 张之间');
    }

    const enabled = input.enabled === false ? 0 : 1;
    const note = (input.note ?? '').trim().slice(0, 200);
    const createdByUserId = input.createdByUserId?.trim() || null;
    const now =
      typeof input.now === 'number' && Number.isFinite(input.now)
        ? Math.floor(input.now)
        : Date.now();
    const fundingBucket: RedeemFundingBucket =
      input.fundingBucket === 'paid' && kind === 'credits' ? 'paid' : 'promo';
    const defaultPrefix =
      input.prefix?.trim() || (kind === 'invite' ? 'INV' : 'FS');

    const creditCfg = this.db.getSystemSettings().credits;
    const rateVersion = creditCfg.rateVersion;
    const creditsPerCnyMicro = creditsPerCnyToMicro(
      creditCfg.rechargeCreditsPerCny,
    );
    const lockedCreditsMicro =
      typeof input.credits === 'number' &&
      Number.isFinite(input.credits) &&
      input.credits >= 0
        ? creditsToCreditsMicro(input.credits)
        : cnyMicroToCreditsMicroWithTail(
            toMicroCnyInt(creditCny),
            creditsPerCnyMicro,
            creditCfg.roundingMode,
          ).creditsMicro;

    const insertStmt = this.db.raw.prepare(
      `INSERT INTO redeem_codes (
        id, code, code_hash, code_prefix, kind, funding_bucket, credit_cny,
        credits_micro, rate_version, credits_per_cny_micro,
        max_uses, used_count, expires_at, enabled, note, created_by_user_id, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?)`,
    );
    const legacyExistsStmt = this.db.raw.prepare(
      `SELECT 1 FROM redeem_codes
       WHERE (code_hash IS NULL OR code_hash = '') AND code = ? COLLATE NOCASE
       LIMIT 1`,
    );

    const createdPlaintexts: Array<{ id: string; plaintext: string }> = [];
    this.db.withSavepoint('sp_create_redeem_codes', () => {
      for (let i = 0; i < count; i += 1) {
        const id = `rdm_${crypto.randomBytes(6).toString('hex')}`;
        const sentinelCode = `${HASHED_CODE_SENTINEL_PREFIX}${id}`;
        let inserted = false;
        let issuedPlaintext = '';
        if (customCode) {
          if (legacyExistsStmt.get(customCode)) {
            throw new RedeemConflictError(`卡密「${customCode}」已存在`);
          }
          const codeHash = hashRedeemCode(customCode);
          const codePrefix = maskRedeemCodeForNote(customCode);
          try {
            insertStmt.run(
              id,
              sentinelCode,
              codeHash,
              codePrefix,
              kind,
              fundingBucket,
              creditCny,
              lockedCreditsMicro,
              rateVersion,
              creditsPerCnyMicro,
              maxUses,
              expiresAt,
              enabled,
              note,
              createdByUserId,
              now,
            );
            inserted = true;
            issuedPlaintext = customCode;
          } catch (err) {
            if (isUniqueConstraintError(err)) {
              throw new RedeemConflictError(`卡密「${customCode}」已存在`);
            }
            throw err;
          }
        } else {
          for (let attempt = 0; attempt < 8; attempt += 1) {
            const candidate = generateRandomCode(defaultPrefix);
            const codeHash = hashRedeemCode(candidate);
            const codePrefix = maskRedeemCodeForNote(candidate);
            try {
              insertStmt.run(
                id,
                sentinelCode,
                codeHash,
                codePrefix,
                kind,
                fundingBucket,
                creditCny,
                lockedCreditsMicro,
                rateVersion,
                creditsPerCnyMicro,
                maxUses,
                expiresAt,
                enabled,
                note,
                createdByUserId,
                now,
              );
              inserted = true;
              issuedPlaintext = candidate;
              break;
            } catch (err) {
              if (isUniqueConstraintError(err)) continue;
              throw err;
            }
          }
        }
        if (!inserted) {
          throw new RedeemConflictError('随机卡密生成冲突，请重试');
        }
        createdPlaintexts.push({ id, plaintext: issuedPlaintext });
      }
    });

    const results: RedeemCodeRecord[] = [];
    for (const item of createdPlaintexts) {
      const stored = this.getById(item.id);
      if (stored) {
        // Return one-time plaintext to issuer while DB stores only SHA-256 hash + masked prefix
        results.push({
          ...stored,
          code: item.plaintext,
        });
      }
    }
    return results;
  }

  public listCodes(filter: ListRedeemCodesFilter = {}): {
    items: RedeemCodeRecord[];
    total: number;
  } {
    const whereClauses: string[] = [];
    const params: Array<string | number> = [];

    if (filter.kind && VALID_REDEEM_CODE_KINDS.has(filter.kind)) {
      whereClauses.push('kind = ?');
      params.push(filter.kind);
    }
    if (filter.enabled !== undefined) {
      whereClauses.push('enabled = ?');
      params.push(filter.enabled ? 1 : 0);
    }
    if (filter.q && filter.q.trim()) {
      const trimmedQ = filter.q.trim();
      const pattern = `%${trimmedQ}%`;
      const exactHash = hashRedeemCode(trimmedQ);
      whereClauses.push(
        "(code_prefix LIKE ? OR note LIKE ? OR code_hash = ? OR ((code_hash IS NULL OR code_hash = '') AND code LIKE ?))",
      );
      params.push(pattern, pattern, exactHash, pattern);
    }

    const whereSql =
      whereClauses.length > 0 ? `WHERE ${whereClauses.join(' AND ')}` : '';
    const limit = Math.min(Math.max(Math.floor(filter.limit ?? 50), 1), 200);
    const offset = Math.max(Math.floor(filter.offset ?? 0), 0);

    const countRow = this.db.raw
      .prepare(`SELECT COUNT(*) AS cnt FROM redeem_codes ${whereSql}`)
      .get(...params) as { cnt?: number } | undefined;

    const rows = toPlainArray(
      this.db.raw
        .prepare(
          `SELECT * FROM redeem_codes
           ${whereSql}
           ORDER BY created_at DESC, rowid DESC
           LIMIT ? OFFSET ?`,
        )
        .all(...params, limit, offset) as RedeemCodeRow[],
    );

    return {
      items: rows.map((r) => this.mapRow(r)),
      total: Number(countRow?.cnt ?? 0),
    };
  }

  public listCodeUsages(codeId: string, limit = 50): RedeemCodeUsageView[] {
    const safeLimit = Math.min(Math.max(Math.floor(limit || 50), 1), 200);
    const rows = toPlainArray(
      this.db.raw
        .prepare(
          `SELECT
            u_log.id,
            u_log.code_id,
            u_log.code_snapshot,
            u_log.user_id,
            u.username,
            u.display_name,
            u_log.wallet_member_id,
            u_log.credit_cny,
            u_log.created_at
           FROM redeem_code_usages u_log
           LEFT JOIN users u ON u.id = u_log.user_id
           WHERE u_log.code_id = ?
           ORDER BY u_log.created_at DESC, u_log.rowid DESC
           LIMIT ?`,
        )
        .all(codeId.trim(), safeLimit) as Array<Record<string, unknown>>,
    );

    return rows.map((r) => ({
      id: String(r.id),
      codeId: String(r.code_id),
      codeSnapshot: String(r.code_snapshot),
      userId: String(r.user_id),
      username: r.username ? String(r.username) : null,
      displayName: r.display_name ? String(r.display_name) : null,
      walletMemberId: String(r.wallet_member_id),
      creditCny: normalizeZero(roundMicroCny(Number(r.credit_cny ?? 0))),
      createdAt: Number(r.created_at),
    }));
  }

  public updateCode(
    id: string,
    input: UpdateRedeemCodeInput,
  ): RedeemCodeRecord | undefined {
    const existing = this.getById(id);
    if (!existing) return undefined;

    const nextEnabled =
      input.enabled !== undefined ? input.enabled : existing.enabled;
    const nextMaxUses =
      input.maxUses !== undefined ? input.maxUses : existing.maxUses;
    if (!Number.isInteger(nextMaxUses) || nextMaxUses < 1 || nextMaxUses > 10_000) {
      throw new RedeemValidationError('最大可用次数需为 1–10,000 的整数');
    }
    if (nextMaxUses < existing.usedCount) {
      throw new RedeemValidationError(
        `最大可用次数不能小于已使用次数（${existing.usedCount}）`,
      );
    }

    const nextExpiresAt =
      input.expiresAt !== undefined
        ? input.expiresAt !== null
          ? Math.floor(input.expiresAt)
          : null
        : existing.expiresAt;
    if (
      nextExpiresAt !== null &&
      (!Number.isFinite(nextExpiresAt) || nextExpiresAt <= 0)
    ) {
      throw new RedeemValidationError('过期时间格式无效');
    }

    const nextNote =
      input.note !== undefined
        ? input.note.trim().slice(0, 200)
        : existing.note;

    this.db.raw
      .prepare(
        `UPDATE redeem_codes SET
          enabled = ?,
          max_uses = ?,
          expires_at = ?,
          note = ?
         WHERE id = ?`,
      )
      .run(nextEnabled ? 1 : 0, nextMaxUses, nextExpiresAt, nextNote, id.trim());

    return this.getById(id);
  }

  public deleteCode(id: string): boolean {
    const res = this.db.raw
      .prepare('DELETE FROM redeem_codes WHERE id = ?')
      .run(id.trim());
    return Number(res.changes) > 0;
  }

  /**
   * Lightweight read-only precheck for registration invite codes before running
   * expensive scrypt password hashing. Must still be followed by
   * `consumeInviteCodeInTransaction` inside the registration SAVEPOINT.
   */
  public validateInviteCodePrecheck(
    rawCode: string,
    now = Date.now(),
  ): RedeemCodeRecord {
    const trimmed = rawCode.trim();
    if (!trimmed) {
      throw new RedeemValidationError('请输入注册邀请码');
    }
    const found = this.getByCode(trimmed);
    if (!found) {
      throw new RedeemNotFoundError('邀请码无效或不存在');
    }
    if (found.kind !== 'invite') {
      throw new RedeemValidationError(
        '该卡密为积分充值码，请注册登录后在个人工作台兑换',
      );
    }
    if (!found.enabled) {
      throw new RedeemGoneError('该邀请码已停用');
    }
    if (found.expiresAt !== null && now >= found.expiresAt) {
      throw new RedeemGoneError('该邀请码已过期');
    }
    if (found.usedCount >= found.maxUses) {
      throw new RedeemGoneError('该邀请码名额已用完');
    }
    return found;
  }

  /**
   * Consumes an invite code inside an active caller SAVEPOINT/transaction and
   * credits starter funds (if any) to the newly created user's wallet.
   */
  public consumeInviteCodeInTransaction(params: {
    code: string;
    userId: string;
    walletMemberId: string;
    repo: FlashRepository;
    now?: number;
  }): { code: RedeemCodeRecord; creditCny: number; wallet: MemberRecord } {
    const now =
      typeof params.now === 'number' && Number.isFinite(params.now)
        ? Math.floor(params.now)
        : Date.now();
    const record = this.validateInviteCodePrecheck(params.code, now);

    const upd = this.db.raw
      .prepare(
        `UPDATE redeem_codes
         SET used_count = used_count + 1
         WHERE id = ?
           AND kind = 'invite'
           AND enabled = 1
           AND used_count < max_uses
           AND (expires_at IS NULL OR expires_at > ?)`,
      )
      .run(record.id, now);

    if (Number(upd.changes) !== 1) {
      throw new RedeemGoneError('该邀请码名额已用完或已失效');
    }

    const usageId = `rdu_${crypto.randomBytes(6).toString('hex')}`;
    const maskedCode = record.codePrefix || maskRedeemCodeForNote(record.code);
    try {
      this.db.raw
        .prepare(
          `INSERT INTO redeem_code_usages (
            id, code_id, code_snapshot, user_id, wallet_member_id, credit_cny, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          usageId,
          record.id,
          maskedCode,
          params.userId,
          params.walletMemberId,
          record.creditCny,
          now,
        );
    } catch (err) {
      if (isUniqueConstraintError(err)) {
        throw new RedeemConflictError('该邀请码已被当前账号使用');
      }
      throw err;
    }

    let wallet =
      record.creditCny > 0
        ? params.repo.creditWalletInTransaction({
            memberId: params.walletMemberId,
            creditCny: record.creditCny,
            actorUserId: params.userId,
            note: `注册邀请码赠金 ${maskedCode}`,
            now,
            creditsMicroOverride: record.creditsMicro,
            creditBucket: record.fundingBucket === 'paid' ? 'paid' : 'promo',
            creditRefType: 'redeem_code',
            creditRefId: usageId,
            creditIdempotencyKey: `rdm:${usageId}`,
            rateVersion: record.rateVersion,
            creditsPerCnyMicro: record.creditsPerCnyMicro,
          })
        : params.repo.getMemberById(params.walletMemberId)!;

    if (record.creditCny > 0 && record.fundingBucket === 'promo') {
      this.db.raw
        .prepare(
          `UPDATE members
           SET promo_credit_cny = ROUND(promo_credit_cny + ?, 6),
               updated_at = ?
           WHERE id = ?`,
        )
        .run(record.creditCny, now, params.walletMemberId);
      params.repo.invalidateCaches();
      wallet = params.repo.getMemberById(params.walletMemberId) ?? wallet;
    }

    return {
      code: this.getById(record.id)!,
      creditCny: record.creditCny,
      wallet,
    };
  }

  /**
   * Atomically redeems a `credits` code for an authenticated user.
   */
  public redeemCreditsCode(params: {
    code: string;
    userId: string;
    walletMemberId: string | null | undefined;
    repo: FlashRepository;
    now?: number;
  }): {
    code: RedeemCodeRecord;
    creditCny: number;
    wallet: MemberRecord;
    usageId: string;
  } {
    const trimmedCode = params.code.trim();
    if (!trimmedCode) {
      throw new RedeemValidationError('请输入积分兑换码');
    }
    const walletId = params.walletMemberId?.trim() || null;
    if (!walletId) {
      throw new RedeemValidationError('当前账号尚未绑定钱包，请联系管理员开通');
    }

    const now =
      typeof params.now === 'number' && Number.isFinite(params.now)
        ? Math.floor(params.now)
        : Date.now();

    let usageId = '';
    let creditCny = 0;
    let updatedWallet!: MemberRecord;
    let codeId = '';

    this.db.withSavepoint('sp_redeem_credits', () => {
      const record = this.getByCode(trimmedCode);
      if (!record) {
        throw new RedeemNotFoundError('兑换码无效或不存在');
      }
      codeId = record.id;
      if (record.kind !== 'credits') {
        throw new RedeemValidationError(
          '该卡密为注册邀请码，仅限新账号注册时使用',
        );
      }
      if (!record.enabled) {
        throw new RedeemGoneError('该兑换码已停用');
      }
      if (record.expiresAt !== null && now >= record.expiresAt) {
        throw new RedeemGoneError('该兑换码已过期');
      }

      const alreadyUsed = this.db.raw
        .prepare(
          'SELECT user_id, wallet_member_id FROM redeem_code_usages WHERE code_id = ? AND (user_id = ? OR wallet_member_id = ?) LIMIT 1',
        )
        .get(record.id, params.userId, walletId) as
        | { user_id?: string; wallet_member_id?: string }
        | undefined;
      if (alreadyUsed) {
        if (alreadyUsed.user_id === params.userId) {
          throw new RedeemConflictError('您已兑换过该卡密，请勿重复使用');
        }
        throw new RedeemConflictError(
          '当前绑定钱包已核销过该卡密，请勿重复叠加兑换',
        );
      }

      if (record.usedCount >= record.maxUses) {
        throw new RedeemGoneError('该兑换码已被领完');
      }

      const walletCheck = params.repo.getMemberById(walletId);
      if (!walletCheck) {
        throw new RedeemValidationError('绑定的钱包不存在');
      }
      if (!walletCheck.enabled) {
        throw new RedeemValidationError('当前钱包已被停用，无法充值');
      }
      if (walletCheck.totalCostLimitCny === null) {
        throw new RedeemValidationError(
          '当前钱包为不限额账户，无需使用积分兑换码充值',
        );
      }

      const upd = this.db.raw
        .prepare(
          `UPDATE redeem_codes
           SET used_count = used_count + 1
           WHERE id = ?
             AND kind = 'credits'
             AND enabled = 1
             AND used_count < max_uses
             AND (expires_at IS NULL OR expires_at > ?)`,
        )
        .run(record.id, now);
      if (Number(upd.changes) !== 1) {
        throw new RedeemGoneError('该兑换码已被领完或已失效');
      }

      usageId = `rdu_${crypto.randomBytes(6).toString('hex')}`;
      creditCny = record.creditCny;
      const maskedCode =
        record.codePrefix || maskRedeemCodeForNote(record.code);
      try {
        this.db.raw
          .prepare(
            `INSERT INTO redeem_code_usages (
              id, code_id, code_snapshot, user_id, wallet_member_id, credit_cny, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            usageId,
            record.id,
            maskedCode,
            params.userId,
            walletId,
            creditCny,
            now,
          );
      } catch (err) {
        if (isUniqueConstraintError(err)) {
          throw new RedeemConflictError('您已兑换过该卡密，请勿重复使用');
        }
        throw err;
      }

      try {
        updatedWallet = params.repo.creditWalletInTransaction({
          memberId: walletId,
          creditCny,
          actorUserId: params.userId,
          note: `兑换码充值 ${maskedCode}`,
          now,
          creditsMicroOverride: record.creditsMicro,
          creditBucket: record.fundingBucket === 'paid' ? 'paid' : 'promo',
          creditRefType: 'redeem_code',
          creditRefId: usageId,
          creditIdempotencyKey: `rdm:${usageId}`,
          rateVersion: record.rateVersion,
          creditsPerCnyMicro: record.creditsPerCnyMicro,
        });
        if (creditCny > 0 && record.fundingBucket === 'promo') {
          this.db.raw
            .prepare(
              `UPDATE members
               SET promo_credit_cny = ROUND(promo_credit_cny + ?, 6),
                   updated_at = ?
               WHERE id = ?`,
            )
            .run(creditCny, now, walletId);
          params.repo.invalidateCaches();
          updatedWallet = params.repo.getMemberById(walletId) ?? updatedWallet;
        }
      } catch (err) {
        if (err instanceof InvalidUsageAdjustmentError) {
          throw new RedeemValidationError(err.message);
        }
        throw err;
      }
    });

    return {
      code: this.getById(codeId)!,
      creditCny,
      wallet: updatedWallet,
      usageId,
    };
  }
}
