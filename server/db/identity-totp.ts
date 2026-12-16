import {
  buildTotpOtpauthUrl,
  generateBackupCodes,
  generateTotpCode,
  generateTotpSecret,
  matchTotpCounter,
  normalizeBackupCode,
  BACKUP_CODE_COUNT,
} from '../core/totp.js';
import { decryptSecret, encryptSecret, hashToken } from './crypto.js';
import { IdentityValidationError } from './identity-repo.js';
import { toPlainObject, type FlashDatabase } from './sqlite.js';

interface TotpUserRow extends Record<string, unknown> {
  id: string;
  username: string;
  totp_secret_enc: string;
  totp_enabled: number;
  totp_backup_codes_json: string | null;
  totp_last_used_counter: number | null;
}

function getTotpRow(db: FlashDatabase, userId: string): TotpUserRow | undefined {
  const row = toPlainObject(
    db.raw
      .prepare(
        `SELECT id, username, totp_secret_enc, totp_enabled,
                totp_backup_codes_json, totp_last_used_counter
         FROM users WHERE id = ? LIMIT 1`,
      )
      .get(userId) as TotpUserRow | undefined,
  );
  return row ?? undefined;
}

function parseBackupHashes(raw: string | null | undefined): string[] {
  if (!raw || typeof raw !== 'string') return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (item): item is string => typeof item === 'string' && item.length === 64,
    );
  } catch {
    return [];
  }
}

function decryptUserSecret(
  db: FlashDatabase,
  masterSecret: string,
  row: TotpUserRow,
): string | null {
  if (!row.totp_secret_enc) return null;
  try {
    const secret = decryptSecret(row.totp_secret_enc, masterSecret);
    return secret || null;
  } catch {
    return null;
  }
}

export function isTotpEnabled(db: FlashDatabase, userId: string): boolean {
  const row = getTotpRow(db, userId);
  if (!row) return false;
  return Number(row.totp_enabled) === 1 && Boolean(row.totp_secret_enc);
}

export function getTotpStatus(
  db: FlashDatabase,
  userId: string,
): { enabled: boolean; backupCodesRemaining: number } | undefined {
  const row = getTotpRow(db, userId);
  if (!row) return undefined;
  const enabled =
    Number(row.totp_enabled) === 1 && Boolean(row.totp_secret_enc);
  return {
    enabled,
    backupCodesRemaining: enabled
      ? parseBackupHashes(row.totp_backup_codes_json).length
      : 0,
  };
}

export function generateCurrentTotpCodeForTest(
  secretBase32: string,
  nowMs?: number,
): string {
  return generateTotpCode(secretBase32, nowMs);
}

export function beginTotpSetup(
  db: FlashDatabase,
  masterSecret: string,
  userId: string,
  accountName: string,
): { secret: string; otpauthUrl: string } {
  const row = getTotpRow(db, userId);
  if (!row) throw new IdentityValidationError('User not found');
  if (Number(row.totp_enabled) === 1 && row.totp_secret_enc) {
    throw new IdentityValidationError('TOTP is already enabled for this user');
  }
  const secret = generateTotpSecret();
  const now = Date.now();
  db.raw
    .prepare(
      'UPDATE users SET totp_secret_enc = ?, updated_at = ? WHERE id = ?',
    )
    .run(encryptSecret(secret, masterSecret), now, userId);
  return {
    secret,
    otpauthUrl: buildTotpOtpauthUrl({ secretBase32: secret, accountName }),
  };
}

export function confirmTotpSetup(
  db: FlashDatabase,
  userId: string,
  code: string,
  masterSecretForDecrypt: string,
): { backupCodes: string[] } | null {
  const row = getTotpRow(db, userId);
  if (!row || !row.totp_secret_enc) return null;
  if (Number(row.totp_enabled) === 1) {
    throw new IdentityValidationError('TOTP is already enabled for this user');
  }
  let secret: string;
  try {
    secret = decryptSecret(row.totp_secret_enc, masterSecretForDecrypt);
  } catch {
    return null;
  }
  if (!secret) return null;
  const counter = matchTotpCounter(secret, code);
  if (counter === null) return null;
  const backupCodes = generateBackupCodes(BACKUP_CODE_COUNT);
  const now = Date.now();
  // Record the confirm step as used: the code that enabled 2FA must not be
  // immediately replayable on the login endpoint inside the same 30s window.
  db.raw
    .prepare(
      `UPDATE users SET totp_enabled = 1, totp_backup_codes_json = ?,
        totp_last_used_counter = ?, updated_at = ?
       WHERE id = ?`,
    )
    .run(
      JSON.stringify(backupCodes.map((c) => hashToken(normalizeBackupCode(c)))),
      counter,
      now,
      userId,
    );
  return { backupCodes };
}

export function verifyTotpForLogin(
  db: FlashDatabase,
  masterSecret: string,
  userId: string,
  code: string,
): boolean {
  const row = getTotpRow(db, userId);
  if (!row || Number(row.totp_enabled) !== 1) return false;
  const secret = decryptUserSecret(db, masterSecret, row);
  if (!secret) return false;
  const counter = matchTotpCounter(secret, code);
  if (counter === null) return false;
  // Replay protection: the same code (and every older step inside the ±90s
  // window) is rejected once a later step has been accepted for this user.
  const lastUsed = Number(row.totp_last_used_counter ?? -1);
  if (counter <= lastUsed) return false;
  db.raw
    .prepare(
      'UPDATE users SET totp_last_used_counter = ?, updated_at = ? WHERE id = ?',
    )
    .run(counter, Date.now(), userId);
  return true;
}

export function consumeBackupCode(
  db: FlashDatabase,
  userId: string,
  code: string,
): boolean {
  const normalized = normalizeBackupCode(code);
  if (!normalized) return false;
  const row = getTotpRow(db, userId);
  if (!row || Number(row.totp_enabled) !== 1) return false;
  const hashes = parseBackupHashes(row.totp_backup_codes_json);
  const target = hashToken(normalized);
  const index = hashes.indexOf(target);
  if (index < 0) return false;
  hashes.splice(index, 1);
  db.raw
    .prepare(
      'UPDATE users SET totp_backup_codes_json = ?, updated_at = ? WHERE id = ?',
    )
    .run(JSON.stringify(hashes), Date.now(), userId);
  return true;
}

export function disableTotp(db: FlashDatabase, userId: string): boolean {
  const row = getTotpRow(db, userId);
  if (!row) return false;
  const result = db.raw
    .prepare(
      `UPDATE users SET totp_secret_enc = '', totp_enabled = 0,
        totp_backup_codes_json = '[]', totp_last_used_counter = -1,
        updated_at = ? WHERE id = ?`,
    )
    .run(Date.now(), userId);
  return Number(result.changes) > 0;
}
