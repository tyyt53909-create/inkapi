import crypto from 'node:crypto';
import { toPlainObject, type FlashDatabase } from './sqlite.js';

export type EmailCodePurpose =
  | 'bind'
  | 'reset'
  | 'reset_ticket'
  | 'register';

export interface EmailCodeRecord {
  id: string;
  userId: string;
  email: string;
  purpose: EmailCodePurpose;
  codeHash: string;
  attempts: number;
  maxAttempts: number;
  expiresAt: number;
  consumedAt: number | null;
  createdAt: number;
  ip: string;
}

interface EmailCodeRow extends Record<string, unknown> {
  id: string;
  user_id: string;
  email: string;
  purpose: string;
  code_hash: string;
  attempts: number;
  max_attempts: number;
  expires_at: number;
  consumed_at: number | null;
  created_at: number;
  ip: string;
}

const VALID_PURPOSES = new Set<EmailCodePurpose>([
  'bind',
  'reset',
  'reset_ticket',
  'register',
]);

export interface CreateEmailCodeInput {
  userId?: string;
  email: string;
  purpose: Exclude<EmailCodePurpose, 'reset_ticket'>;
  codeHash: string;
  ttlMs: number;
  now?: number;
  ip?: string;
  maxAttempts?: number;
}

export interface CreateResetTicketInput {
  userId: string;
  email: string;
  tokenHash: string;
  ttlMs: number;
  now?: number;
  ip?: string;
}

export class EmailVerificationRepository {
  constructor(private readonly db: FlashDatabase) {}

  private mapRow(row: EmailCodeRow): EmailCodeRecord {
    const purpose = String(row.purpose) as EmailCodePurpose;
    return {
      id: String(row.id),
      userId: String(row.user_id ?? ''),
      email: String(row.email),
      purpose: VALID_PURPOSES.has(purpose) ? purpose : 'bind',
      codeHash: String(row.code_hash),
      attempts: Number(row.attempts ?? 0),
      maxAttempts: Number(row.max_attempts ?? 5),
      expiresAt: Number(row.expires_at),
      consumedAt:
        row.consumed_at !== null && row.consumed_at !== undefined
          ? Number(row.consumed_at)
          : null,
      createdAt: Number(row.created_at),
      ip: String(row.ip ?? ''),
    };
  }

  public invalidateActiveCodes(
    email: string,
    purpose: EmailCodePurpose,
    now = Date.now(),
  ): void {
    this.db.raw
      .prepare(
        `UPDATE email_verification_codes
           SET consumed_at = ?
         WHERE email = ? AND purpose = ? AND consumed_at IS NULL`,
      )
      .run(now, email, purpose);
  }

  public createCode(input: CreateEmailCodeInput): EmailCodeRecord {
    const now =
      typeof input.now === 'number' && Number.isFinite(input.now)
        ? Math.floor(input.now)
        : Date.now();
    const id = `evc_${crypto.randomBytes(8).toString('hex')}`;
    const expiresAt = now + Math.max(1, Math.floor(input.ttlMs));
    this.db.raw
      .prepare(
        `INSERT INTO email_verification_codes (
          id, user_id, email, purpose, code_hash, attempts, max_attempts,
          expires_at, consumed_at, created_at, ip
        ) VALUES (?, ?, ?, ?, ?, 0, ?, ?, NULL, ?, ?)`,
      )
      .run(
        id,
        input.userId ?? '',
        input.email,
        input.purpose,
        input.codeHash,
        Math.max(1, input.maxAttempts ?? 5),
        expiresAt,
        now,
        (input.ip ?? '').slice(0, 128),
      );
    return this.getById(id)!;
  }

  public createTicket(input: CreateResetTicketInput): EmailCodeRecord {
    const now =
      typeof input.now === 'number' && Number.isFinite(input.now)
        ? Math.floor(input.now)
        : Date.now();
    const id = `evt_${crypto.randomBytes(8).toString('hex')}`;
    const expiresAt = now + Math.max(1, Math.floor(input.ttlMs));
    this.db.raw
      .prepare(
        `INSERT INTO email_verification_codes (
          id, user_id, email, purpose, code_hash, attempts, max_attempts,
          expires_at, consumed_at, created_at, ip
        ) VALUES (?, ?, ?, 'reset_ticket', ?, 0, 1, ?, NULL, ?, ?)`,
      )
      .run(
        id,
        input.userId,
        input.email,
        input.tokenHash,
        expiresAt,
        now,
        (input.ip ?? '').slice(0, 128),
      );
    return this.getById(id)!;
  }

  public getById(id: string): EmailCodeRecord | undefined {
    const row = toPlainObject(
      this.db.raw
        .prepare('SELECT * FROM email_verification_codes WHERE id = ?')
        .get(id) as EmailCodeRow | undefined,
    );
    return row ? this.mapRow(row) : undefined;
  }

  public getLatestActiveCode(
    email: string,
    purpose: EmailCodePurpose,
    now = Date.now(),
  ): EmailCodeRecord | undefined {
    const row = toPlainObject(
      this.db.raw
        .prepare(
          `SELECT * FROM email_verification_codes
            WHERE email = ? AND purpose = ?
              AND consumed_at IS NULL AND expires_at > ?
            ORDER BY created_at DESC, id DESC
            LIMIT 1`,
        )
        .get(email, purpose, Math.floor(now)) as EmailCodeRow | undefined,
    );
    return row ? this.mapRow(row) : undefined;
  }

  public getLastCodeAt(
    email: string,
    purpose: EmailCodePurpose,
  ): number | null {
    const row = this.db.raw
      .prepare(
        `SELECT MAX(created_at) AS last_at FROM email_verification_codes
          WHERE email = ? AND purpose = ?`,
      )
      .get(email, purpose) as { last_at?: number | null } | undefined;
    const value = row?.last_at;
    return value === null || value === undefined ? null : Number(value);
  }

  public recordFailedAttempt(id: string): number {
    this.db.raw
      .prepare(
        'UPDATE email_verification_codes SET attempts = attempts + 1 WHERE id = ?',
      )
      .run(id);
    const row = this.db.raw
      .prepare(
        'SELECT attempts FROM email_verification_codes WHERE id = ?',
      )
      .get(id) as { attempts?: number } | undefined;
    return Number(row?.attempts ?? 0);
  }

  /** Atomically consumes a code/ticket; returns false when another request won. */
  public tryConsume(id: string, now = Date.now()): boolean {
    const result = this.db.raw
      .prepare(
        `UPDATE email_verification_codes
            SET consumed_at = ?
          WHERE id = ? AND consumed_at IS NULL AND expires_at > ?`,
      )
      .run(Math.floor(now), id, Math.floor(now));
    return Number(result.changes) > 0;
  }

  public findTicket(
    email: string,
    tokenHash: string,
    now = Date.now(),
  ): EmailCodeRecord | undefined {
    const row = toPlainObject(
      this.db.raw
        .prepare(
          `SELECT * FROM email_verification_codes
            WHERE email = ? AND purpose = 'reset_ticket' AND code_hash = ?
              AND consumed_at IS NULL AND expires_at > ?
            ORDER BY created_at DESC, id DESC
            LIMIT 1`,
        )
        .get(email, tokenHash, Math.floor(now)) as EmailCodeRow | undefined,
    );
    return row ? this.mapRow(row) : undefined;
  }

  public purgeExpired(now = Date.now()): number {
    const result = this.db.raw
      .prepare(
        'DELETE FROM email_verification_codes WHERE expires_at < ?',
      )
      .run(Math.floor(now) - 24 * 60 * 60 * 1000);
    return Number(result.changes);
  }
}
