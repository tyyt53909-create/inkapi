import crypto from 'node:crypto';
import { promisify } from 'node:util';

const RANDOM_POOL_SIZE = 4096;
let randomPool: Buffer | null = null;
let randomPoolOffset = RANDOM_POOL_SIZE;

/**
 * Cryptographically secure hex string generator backed by a 4KB
 * crypto.randomFillSync pool to avoid per-request getentropy() syscall churn.
 */
export function randomHex(byteLength: number): string {
  if (byteLength <= 0) return '';
  if (byteLength > RANDOM_POOL_SIZE / 2) {
    return crypto.randomBytes(byteLength).toString('hex');
  }
  if (!randomPool || randomPoolOffset + byteLength > RANDOM_POOL_SIZE) {
    if (!randomPool) {
      randomPool = Buffer.allocUnsafe(RANDOM_POOL_SIZE);
    }
    crypto.randomFillSync(randomPool);
    randomPoolOffset = 0;
  }
  const start = randomPoolOffset;
  randomPoolOffset += byteLength;
  return randomPool.toString('hex', start, start + byteLength);
}

const ENC_PREFIX = 'enc:v1:';
const scryptAsync = promisify(crypto.scrypt) as (
  password: crypto.BinaryLike,
  salt: crypto.BinaryLike,
  keylen: number,
) => Promise<Buffer>;

function deriveAesKey(masterSecret: string, purpose: string): Buffer {
  return crypto
    .createHash('sha256')
    .update(`${purpose}:${masterSecret}`, 'utf8')
    .digest();
}

export function encryptSecret(plaintext: string, masterSecret: string): string {
  if (!plaintext) return '';
  const key = deriveAesKey(masterSecret, 'flash-studio-aes-key');
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([
    cipher.update(plaintext, 'utf8'),
    cipher.final(),
  ]);
  const tag = cipher.getAuthTag();
  return `${ENC_PREFIX}${iv.toString('hex')}:${tag.toString('hex')}:${encrypted.toString('hex')}`;
}

export function decryptSecret(payload: string, masterSecret: string): string {
  if (!payload) return '';
  if (!payload.startsWith(ENC_PREFIX)) {
    throw new Error('Invalid encrypted secret format');
  }
  const rest = payload.slice(ENC_PREFIX.length);
  const parts = rest.split(':');
  if (parts.length !== 3) {
    throw new Error('Malformed encrypted secret payload');
  }
  const [ivHex, tagHex, dataHex] = parts;
  if (
    ivHex.length % 2 !== 0 ||
    tagHex.length % 2 !== 0 ||
    dataHex.length % 2 !== 0 ||
    !/^[0-9a-f]+$/i.test(ivHex) ||
    !/^[0-9a-f]+$/i.test(tagHex) ||
    (dataHex.length > 0 && !/^[0-9a-f]+$/i.test(dataHex))
  ) {
    throw new Error('Malformed encrypted secret hex encoding');
  }
  if (ivHex.length !== 24 || tagHex.length !== 32) {
    throw new Error('Invalid AES-256-GCM IV or auth tag length');
  }
  const iv = Buffer.from(ivHex, 'hex');
  const tag = Buffer.from(tagHex, 'hex');
  if (iv.length !== 12 || tag.length !== 16) {
    throw new Error('Invalid AES-256-GCM IV or auth tag length');
  }
  const key = deriveAesKey(masterSecret, 'flash-studio-aes-key');
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv, {
    authTagLength: 16,
  });
  decipher.setAuthTag(tag);
  const decrypted = Buffer.concat([
    decipher.update(Buffer.from(dataHex, 'hex')),
    decipher.final(),
  ]);
  return decrypted.toString('utf8');
}

export function maskApiKey(apiKey: string): string {
  if (!apiKey) return '';
  if (apiKey.length <= 8) return '****';
  if (apiKey.length <= 14) {
    return `${apiKey.slice(0, 3)}…${apiKey.slice(-3)}`;
  }
  return `${apiKey.slice(0, 6)}…${apiKey.slice(-4)}`;
}

export function hashToken(token: string): string {
  return crypto.createHash('sha256').update(token, 'utf8').digest('hex');
}

export function generateClientApiKey(): {
  plaintext: string;
  keyHash: string;
  keyPrefix: string;
} {
  const randomPart = crypto.randomBytes(24).toString('base64url');
  const plaintext = `fs-sk-${randomPart}`;
  return {
    plaintext,
    keyHash: hashToken(plaintext),
    keyPrefix: `${plaintext.slice(0, 12)}…${plaintext.slice(-4)}`,
  };
}

export function generateAdminApiKey(): {
  plaintext: string;
  keyHash: string;
  keyPrefix: string;
} {
  const randomPart = crypto.randomBytes(24).toString('base64url');
  const plaintext = `fs-admin-${randomPart}`;
  return {
    plaintext,
    keyHash: hashToken(plaintext),
    keyPrefix: `${plaintext.slice(0, 12)}…${plaintext.slice(-4)}`,
  };
}

export async function hashPassword(password: string): Promise<string> {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = (await scryptAsync(password, salt, 64)).toString('hex');
  return `scrypt:v1:${salt}:${derived}`;
}

export async function verifyPassword(
  password: string,
  storedHash: string,
): Promise<boolean> {
  const parts = storedHash.split(':');
  if (parts.length !== 4 || parts[0] !== 'scrypt' || parts[1] !== 'v1') {
    return false;
  }
  const [, , salt, expectedHex] = parts;
  const derived = await scryptAsync(password, salt, 64);
  const expected = Buffer.from(expectedHex, 'hex');
  if (derived.length !== expected.length) return false;
  return crypto.timingSafeEqual(derived, expected);
}
