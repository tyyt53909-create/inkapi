import crypto from 'node:crypto';
import {
  buildChannelAccessContext,
  collectExposedModelsFromEntries,
  resolveEligibleChannelEntries,
} from '../core/router.js';
import {
  TOTP_CHALLENGE_TTL_MS,
  createTotpChallengeStore,
  type TotpChallengeStore,
} from '../core/totp.js';
import {
  getMerchantPortalRepository,
  type MerchantPortalRepository,
} from './merchant-portal-repo.js';
import type { FlashRepository } from './repositories.js';
import type { FlashDatabase } from './sqlite.js';

export const OAUTH_NONCE_COOKIE_NAME = 'fs_oauth_nonce';
export const OAUTH_NONCE_COOKIE_PATH = '/api/auth/oauth';
export const OAUTH_NONCE_MAX_AGE_SEC = 600;

export function generateOAuthNonce(): string {
  return crypto.randomBytes(32).toString('base64url');
}

export function hashOAuthNonce(rawNonce: string): string {
  return crypto.createHash('sha256').update(rawNonce, 'utf8').digest('hex');
}

/**
 * Constant-time verification of the OAuth Login-CSRF binding cookie against
 * the SHA-256 hex digest persisted on `oauth_auth_states.nonce_hash`.
 */
export function verifyOAuthNonceHash(
  rawNonce: string | undefined | null,
  expectedNonceHash: string | null | undefined,
): boolean {
  if (!rawNonce || !expectedNonceHash) return false;
  const trimmedNonce = rawNonce.trim();
  const trimmedExpected = expectedNonceHash.trim().toLowerCase();
  if (!trimmedNonce || trimmedExpected.length !== 64) return false;
  const actualBuf = Buffer.from(hashOAuthNonce(trimmedNonce), 'hex');
  const expectedBuf = Buffer.from(trimmedExpected, 'hex');
  if (actualBuf.length !== 32 || expectedBuf.length !== 32) return false;
  return crypto.timingSafeEqual(actualBuf, expectedBuf);
}

const totpChallengeStoreByDb = new WeakMap<FlashDatabase, TotpChallengeStore>();

/**
 * Returns a single per-database TOTP login challenge store shared between
 * password login (`routes/auth.ts`) and OAuth login (`routes/oauth.ts`).
 */
export function getOrCreateTotpChallengeStore(
  db: FlashDatabase,
): TotpChallengeStore {
  let store = totpChallengeStoreByDb.get(db);
  if (!store) {
    store = createTotpChallengeStore(TOTP_CHALLENGE_TTL_MS);
    totpChallengeStoreByDb.set(db, store);
  }
  return store;
}

/**
 * Checks whether a referee already has any paid/refunded/disputed payment order
 * OR prior referral reward so retroactive inviter binding cannot be abused.
 */
export function hasPriorPaidOrderOrReward(
  db: FlashDatabase,
  refereeUserId: string,
): boolean {
  const priorOrder = db.raw
    .prepare(
      `SELECT 1 FROM payment_orders
       WHERE user_id = ? AND status IN ('paid', 'refunded', 'disputed')
       LIMIT 1`,
    )
    .get(refereeUserId);
  if (priorOrder) return true;

  const priorReward = db.raw
    .prepare(
      'SELECT 1 FROM referral_rewards WHERE referee_user_id = ? LIMIT 1',
    )
    .get(refereeUserId);
  return Boolean(priorReward);
}

/**
 * Resolves the sanitized anonymous public model list using the platform's
 * full channel visibility & governance pipeline (excludes private/team/invite
 * channels, disabled/quarantined channels, banned merchants, and merchants
 * ineligible for public market deposit).
 */
export function resolvePublicExposedModels(
  db: FlashDatabase,
  repo: FlashRepository,
  merchantPortal?: MerchantPortalRepository,
): string[] {
  const settings = db.getSystemSettings();
  const allChannels = repo.listChannels();
  const portalRepo = getMerchantPortalRepository(db, merchantPortal);

  const { caller, resaleResolver } = buildChannelAccessContext({
    repo,
    portalRepo,
    allChannels,
    ownerUserId: null,
    walletMemberId: null,
  });

  const resolved = resolveEligibleChannelEntries({
    allChannels,
    caller,
    resaleResolver,
  });

  const publicEntries = resolved.eligibleEntries.filter(
    (entry) =>
      entry.entryChannel.enabled &&
      entry.entryChannel.healthStatus !== 'quarantined' &&
      entry.entryChannel.visibility === 'public' &&
      entry.physicalChannel.enabled &&
      entry.physicalChannel.healthStatus !== 'quarantined',
  );

  return collectExposedModelsFromEntries(settings, publicEntries).sort();
}
