import crypto from 'node:crypto';

// RFC 6238 TOTP (SHA-1, 30s step, 6 digits) with zero third-party deps.
// Backup codes + login challenge store live here as well; persistence
// (encrypted secret, hashed backup codes) lives in server/db/identity-totp.ts.

export const TOTP_PERIOD_SEC = 30;
export const TOTP_DIGITS = 6;
export const TOTP_WINDOW_STEPS = 1;
export const TOTP_SECRET_BYTE_LENGTH = 20;
export const TOTP_CHALLENGE_TTL_MS = 5 * 60 * 1000;
export const TOTP_CHALLENGE_MAX_ATTEMPTS = 5;
export const TOTP_CHALLENGE_MAX_PENDING = 2_000;
export const BACKUP_CODE_COUNT = 10;

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export function encodeBase32(data: Buffer): string {
  let bits = 0;
  let value = 0;
  let output = '';
  for (const byte of data) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      output += BASE32_ALPHABET[(value >>> (bits - 5)) & 31]!;
      bits -= 5;
    }
  }
  if (bits > 0) {
    output += BASE32_ALPHABET[(value << (5 - bits)) & 31]!;
  }
  return output;
}

export function decodeBase32ToBytes(input: string): Buffer {
  const clean = input.trim().replace(/=+$/u, '').replace(/[\s-]+/gu, '').toUpperCase();
  if (!clean) throw new Error('Empty base32 secret');
  if (!/^[A-Z2-7]+$/u.test(clean)) throw new Error('Invalid base32 secret');
  let bits = 0;
  let value = 0;
  const bytes: number[] = [];
  for (const char of clean) {
    value = (value << 5) | BASE32_ALPHABET.indexOf(char);
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(bytes);
}

export function generateTotpSecret(
  byteLength: number = TOTP_SECRET_BYTE_LENGTH,
): string {
  if (!Number.isInteger(byteLength) || byteLength < 10 || byteLength > 64) {
    throw new Error('TOTP secret length must be 10..64 bytes');
  }
  return encodeBase32(crypto.randomBytes(byteLength));
}

function hotpCounter(secretBytes: Buffer, counter: bigint): string {
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(counter);
  const digest = crypto.createHmac('sha1', secretBytes).update(msg).digest();
  const offset = digest[digest.length - 1]! & 0x0f;
  const binary =
    ((digest[offset]! & 0x7f) << 24) |
    (digest[offset + 1]! << 16) |
    (digest[offset + 2]! << 8) |
    digest[offset + 3]!;
  return String(binary % 10 ** TOTP_DIGITS).padStart(TOTP_DIGITS, '0');
}

export function generateTotpCode(
  secretBase32: string,
  nowMs: number = Date.now(),
): string {
  const secretBytes = decodeBase32ToBytes(secretBase32);
  const counter = BigInt(Math.floor(Math.floor(nowMs / 1000) / TOTP_PERIOD_SEC));
  return hotpCounter(secretBytes, counter);
}

/**
 * Return the matched HOTP time-step counter, or `null` when the code is
 * invalid. Callers that enforce replay protection must persist the returned
 * counter and reject any future match whose counter is not strictly greater.
 */
export function matchTotpCounter(
  secretBase32: string,
  code: string,
  options?: { nowMs?: number; windowSteps?: number },
): number | null {
  const normalized = code.trim();
  if (!new RegExp(`^\\d{${TOTP_DIGITS}}$`, 'u').test(normalized)) return null;
  let secretBytes: Buffer;
  try {
    secretBytes = decodeBase32ToBytes(secretBase32);
  } catch {
    return null;
  }
  const nowMs = options?.nowMs ?? Date.now();
  const windowSteps = options?.windowSteps ?? TOTP_WINDOW_STEPS;
  const baseCounter = BigInt(
    Math.floor(Math.floor(nowMs / 1000) / TOTP_PERIOD_SEC),
  );
  const candidate = Buffer.from(normalized, 'utf8');
  for (let step = -windowSteps; step <= windowSteps; step += 1) {
    const counter = baseCounter + BigInt(step);
    const expected = Buffer.from(hotpCounter(secretBytes, counter), 'utf8');
    if (
      expected.length === candidate.length &&
      crypto.timingSafeEqual(expected, candidate)
    ) {
      return Number(counter);
    }
  }
  return null;
}

export function verifyTotpCode(
  secretBase32: string,
  code: string,
  options?: { nowMs?: number; windowSteps?: number },
): boolean {
  return matchTotpCounter(secretBase32, code, options) !== null;
}

export function normalizeBackupCode(input: string): string {
  return input.trim().toUpperCase().replace(/[^A-Z0-9]/gu, '');
}

export function generateBackupCodes(
  count: number = BACKUP_CODE_COUNT,
): string[] {
  if (!Number.isInteger(count) || count < 1 || count > 32) {
    throw new Error('Backup code count must be 1..32');
  }
  const codes: string[] = [];
  for (let i = 0; i < count; i += 1) {
    const raw = crypto.randomBytes(5).toString('hex').toUpperCase();
    codes.push(`${raw.slice(0, 5)}-${raw.slice(5)}`);
  }
  return codes;
}

export function buildTotpOtpauthUrl(options: {
  secretBase32: string;
  accountName: string;
  issuer?: string;
}): string {
  const issuer = (options.issuer ?? 'Flash Studio').trim() || 'Flash Studio';
  const account = options.accountName.trim() || 'user';
  const label = `${issuer}:${account}`;
  const params = new URLSearchParams({
    secret: options.secretBase32,
    issuer,
    algorithm: 'SHA1',
    digits: String(TOTP_DIGITS),
    period: String(TOTP_PERIOD_SEC),
  });
  return `otpauth://totp/${encodeURIComponent(label)}?${params.toString()}`;
}

export interface TotpChallenge {
  id: string;
  userId: string;
  createdAt: number;
  expiresAt: number;
  attempts: number;
}

export interface TotpChallengeStore {
  issue(userId: string, nowMs?: number): TotpChallenge;
  /** Read a challenge without consuming it (wrong-code retries keep it). */
  peek(challengeId: string, nowMs?: number): TotpChallenge | null;
  /** Delete and return the user id (success path / explicit invalidation). */
  consume(challengeId: string, nowMs?: number): string | null;
  /**
   * Register a wrong 2FA code. Returns remaining attempts; 0 means the
   * challenge was invalidated and the user must log in again.
   */
  recordFailure(
    challengeId: string,
    maxAttempts?: number,
    nowMs?: number,
  ): number;
  size(nowMs?: number): number;
  clear(): void;
}

interface PendingTotpChallenge {
  userId: string;
  expiresAt: number;
  createdAt: number;
  attempts: number;
}

export function createTotpChallengeStore(
  ttlMs: number = TOTP_CHALLENGE_TTL_MS,
  maxAttempts: number = TOTP_CHALLENGE_MAX_ATTEMPTS,
  maxPending: number = TOTP_CHALLENGE_MAX_PENDING,
): TotpChallengeStore {
  const pending = new Map<string, PendingTotpChallenge>();

  const prune = (nowMs: number): void => {
    for (const [id, entry] of pending) {
      if (entry.expiresAt <= nowMs) pending.delete(id);
    }
  };

  const toChallenge = (
    id: string,
    entry: PendingTotpChallenge,
  ): TotpChallenge => ({
    id,
    userId: entry.userId,
    createdAt: entry.createdAt,
    expiresAt: entry.expiresAt,
    attempts: entry.attempts,
  });

  const read = (
    challengeId: string,
    nowMs: number,
  ): { id: string; entry: PendingTotpChallenge } | null => {
    const id = challengeId.trim();
    const entry = pending.get(id);
    if (!entry) return null;
    if (entry.expiresAt <= nowMs) {
      pending.delete(id);
      return null;
    }
    return { id, entry };
  };

  return {
    issue(userId: string, nowMs: number = Date.now()): TotpChallenge {
      const now = Math.floor(nowMs);
      if (pending.size % 32 === 0) prune(now);
      // Bound memory: valid credentials can mint challenges without limit.
      while (pending.size >= maxPending) {
        const oldest = pending.keys().next().value;
        if (!oldest) break;
        pending.delete(oldest);
      }
      const id = `totp_${crypto.randomBytes(16).toString('base64url')}`;
      const expiresAt = now + ttlMs;
      pending.set(id, { userId, expiresAt, createdAt: now, attempts: 0 });
      return { id, userId, createdAt: now, expiresAt, attempts: 0 };
    },
    peek(challengeId: string, nowMs: number = Date.now()): TotpChallenge | null {
      const found = read(challengeId, Math.floor(nowMs));
      return found ? toChallenge(found.id, found.entry) : null;
    },
    consume(challengeId: string, nowMs: number = Date.now()): string | null {
      const now = Math.floor(nowMs);
      const found = read(challengeId, now);
      if (!found) {
        if (pending.size > 0 && Math.random() < 0.05) prune(now);
        return null;
      }
      pending.delete(found.id);
      return found.entry.userId;
    },
    recordFailure(
      challengeId: string,
      attemptsLimit: number = maxAttempts,
      nowMs: number = Date.now(),
    ): number {
      const found = read(challengeId, Math.floor(nowMs));
      if (!found) return 0;
      found.entry.attempts += 1;
      const remaining = Math.max(0, attemptsLimit - found.entry.attempts);
      if (remaining <= 0) pending.delete(found.id);
      return remaining;
    },
    size(nowMs: number = Date.now()): number {
      prune(Math.floor(nowMs));
      return pending.size;
    },
    clear(): void {
      pending.clear();
    },
  };
}
