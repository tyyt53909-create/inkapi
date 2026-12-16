import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../server/app.js';
import { loadConfig } from '../server/config.js';
import { IdentityRepository } from '../server/db/identity-repo.js';
import { FlashRepository } from '../server/db/repositories.js';
import {
  BOOTSTRAP_ADMIN_USERNAME,
  FlashDatabase,
  PLATFORM_MERCHANT_ID,
} from '../server/db/sqlite.js';

const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flash-studio-v080-m2-'));
  tempDirs.push(dir);
  return dir;
}

function extractCookiePair(res: Response): string {
  const setCookie = res.headers.get('set-cookie');
  if (!setCookie) return '';
  return setCookie.split(';')[0] ?? '';
}

function setupApp(options?: {
  envAdminPassword?: string | null;
  allowInProcessLoopback?: boolean;
  trustProxy?: boolean;
}) {
  const dir = createTempDir();
  const config = loadConfig({
    dataDir: dir,
    envAdminPassword: options?.envAdminPassword ?? null,
    allowInProcessLoopback: options?.allowInProcessLoopback ?? true,
    trustProxy: options?.trustProxy ?? false,
  });
  const db = new FlashDatabase(config.dbPath);
  const repo = new FlashRepository(db, config.secret);
  const identity = new IdentityRepository(db);
  const app = createApp({
    config,
    db,
    repo,
    identity,
    startedAt: Date.now(),
  });
  return { dir, config, db, repo, identity, app };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('v0.8.0 M2: identity, server-side sessions, RBAC, users & merchants', () => {
  it('supports legacy password-only and admin username login with server-side sessions, sliding renewal, HTTPS Secure flag, and rejects old HMAC cookies', async () => {
    const { db, identity, app } = setupApp({
      envAdminPassword: 'env-admin-secret',
      trustProxy: true,
    });

    try {
      // Unauthenticated status has user: null and keeps existing fields
      const statusUnauth = await app.request('/api/auth/status');
      expect(statusUnauth.status).toBe(200);
      const statusUnauthJson = (await statusUnauth.json()) as {
        authenticated: boolean;
        passwordConfigured: boolean;
        passwordSource: string;
        loopbackBypass: boolean;
        isLoopback: boolean;
        publicQuotaPageEnabled: boolean;
        user: unknown;
      };
      expect(statusUnauthJson.authenticated).toBe(false);
      expect(statusUnauthJson.passwordConfigured).toBe(true);
      expect(statusUnauthJson.passwordSource).toBe('env');
      expect(statusUnauthJson.loopbackBypass).toBe(false);
      expect(statusUnauthJson.user).toBeNull();

      // Old v0.7.2 HMAC-style cookie is rejected
      const fakeOldCookie = `flash_studio_session=admin:v0:${Date.now() + 60_000}:fakehmacsig`;
      const oldCookieRes = await app.request('/api/presets', {
        headers: { cookie: fakeOldCookie },
      });
      expect(oldCookieRes.status).toBe(401);

      // Legacy login (no username) logs in as 'admin' with server-side session
      const legacyLogin = await app.request('/api/auth/login', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-forwarded-proto': 'https',
          'user-agent': 'vitest-browser/1.0',
        },
        body: JSON.stringify({ password: 'env-admin-secret' }),
      });
      expect(legacyLogin.status).toBe(200);
      const setCookieHeader = legacyLogin.headers.get('set-cookie') ?? '';
      expect(setCookieHeader).toContain('flash_studio_session=');
      expect(setCookieHeader).toContain('HttpOnly');
      expect(setCookieHeader).toContain('SameSite=Lax');
      expect(setCookieHeader).toContain('Secure');
      expect(setCookieHeader).not.toContain('admin:');

      const adminCookie = extractCookiePair(legacyLogin);
      const admin = identity.getUserByUsername(BOOTSTRAP_ADMIN_USERNAME)!;
      expect(admin.lastLoginAt).toBeTypeOf('number');

      const sessionsBefore = identity.listSessionsByUser(admin.id, {
        activeOnly: true,
      });
      expect(sessionsBefore).toHaveLength(1);
      expect(sessionsBefore[0].userAgent).toBe('vitest-browser/1.0');

      // Slide expiry check: backdate expires_at slightly and make an authenticated request
      const origExpiresAt = sessionsBefore[0].expiresAt;
      db.raw
        .prepare('UPDATE sessions SET expires_at = ?, last_seen_at = ? WHERE id = ?')
        .run(
          origExpiresAt - 60_000,
          sessionsBefore[0].lastSeenAt - 2 * 60 * 60 * 1000,
          sessionsBefore[0].id,
        );

      const statusAuth = await app.request('/api/auth/status', {
        headers: { cookie: adminCookie },
      });
      expect(statusAuth.status).toBe(200);
      const statusAuthJson = (await statusAuth.json()) as {
        authenticated: boolean;
        passwordSource: string;
        user: {
          id: string;
          username: string;
          displayName: string;
          role: string;
          walletMemberId: string | null;
          merchantIds: string[];
          mustChangePassword: boolean;
        };
      };
      expect(statusAuthJson.authenticated).toBe(true);
      expect(statusAuthJson.user).toEqual({
        id: admin.id,
        username: 'admin',
        displayName: '平台运营',
        role: 'operator',
        walletMemberId: admin.walletMemberId,
        merchantIds: [PLATFORM_MERCHANT_ID],
        mustChangePassword: false,
        hasPassword: true,
        allowedSourceTypes: [],
        email: null,
        emailVerified: false,
      });
      // Sliding renewal extended expires_at back up
      const touched = identity.getSessionById(sessionsBefore[0].id)!;
      expect(touched.expiresAt).toBeGreaterThanOrEqual(origExpiresAt);

      // Case-insensitive username 'ADMIN' login also works via admin password source
      const adminUserLogin = await app.request('/api/auth/login', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          username: 'ADMIN',
          password: 'env-admin-secret',
        }),
      });
      expect(adminUserLogin.status).toBe(200);
      const adminCookie2 = extractCookiePair(adminUserLogin);

      // Logout revokes the server-side session so replaying cookie fails
      const logoutRes = await app.request('/api/auth/logout', {
        method: 'POST',
        headers: { cookie: adminCookie },
      });
      expect(logoutRes.status).toBe(200);

      const afterLogout = await app.request('/api/presets', {
        headers: { cookie: adminCookie },
      });
      expect(afterLogout.status).toBe(401);

      // Second session remains valid
      const otherSessionStillOk = await app.request('/api/presets', {
        headers: { cookie: adminCookie2 },
      });
      expect(otherSessionStillOk.status).toBe(200);
    } finally {
      db.close();
    }
  });

  it('preserves loopback bypass as operator admin and enforces role 403 for user sessions across all management routes while allowing /api/me', async () => {
    const { db, identity, app } = setupApp({
      envAdminPassword: null,
      allowInProcessLoopback: true,
    });

    try {
      // Loopback bypass without password configured -> treated as admin operator
      const statusLoopback = await app.request('/api/auth/status');
      expect(statusLoopback.status).toBe(200);
      const statusLoopbackJson = (await statusLoopback.json()) as {
        authenticated: boolean;
        loopbackBypass: boolean;
        user: { username: string; role: string; merchantIds: string[] };
      };
      expect(statusLoopbackJson.authenticated).toBe(true);
      expect(statusLoopbackJson.loopbackBypass).toBe(true);
      expect(statusLoopbackJson.user.username).toBe('admin');
      expect(statusLoopbackJson.user.role).toBe('operator');
      expect(statusLoopbackJson.user.merchantIds).toContain(PLATFORM_MERCHANT_ID);

      // Non-loopback without password still gets 403 admin_password_required
      const remoteBlocked = await app.request('/api/users', {
        headers: { 'x-forwarded-for': '203.0.113.55' },
      });
      expect(remoteBlocked.status).toBe(403);
      expect(((await remoteBlocked.json()) as { error: string }).error).toBe(
        'admin_password_required',
      );

      // Create a normal 'user' via loopback admin with a limited new wallet
      const createUserRes = await app.request('/api/users', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          username: 'alice',
          displayName: 'Alice Wang',
          password: 'alice-password-1',
          role: 'user',
          wallet: {
            mode: 'new',
            name: 'Alice Wallet',
            totalCostLimitCny: 100,
          },
        }),
      });
      expect(createUserRes.status).toBe(201);
      const createdJson = (await createUserRes.json()) as {
        user: {
          id: string;
          username: string;
          displayName: string;
          role: string;
          status: string;
          walletMemberId: string | null;
          walletName: string | null;
          mustChangePassword: boolean;
          createdAt: number;
          lastLoginAt: number | null;
        };
      };
      expect(createdJson.user.username).toBe('alice');
      expect(createdJson.user.displayName).toBe('Alice Wang');
      expect(createdJson.user.role).toBe('user');
      expect(createdJson.user.status).toBe('active');
      expect(createdJson.user.walletMemberId).toBeTruthy();
      expect(createdJson.user.walletName).toBe('Alice Wallet');
      expect(createdJson.user.mustChangePassword).toBe(false);
      // Never leak passwordHash
      expect(JSON.stringify(createdJson)).not.toContain('passwordHash');
      expect(JSON.stringify(createdJson)).not.toContain('password_hash');

      // Seed some earned_cny and used_cost_cny on Alice's wallet to test spendableCny
      db.raw
        .prepare(
          'UPDATE members SET earned_cny = 25.5, used_cost_cny = 10.25 WHERE id = ?',
        )
        .run(createdJson.user.walletMemberId);

      // Create a merchant for Alice so /api/me returns it
      const createMerchRes = await app.request('/api/merchants', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          ownerUserId: createdJson.user.id,
          name: 'Alice Cloud',
          commissionRate: 0.1,
          notes: 'partner shop',
        }),
      });
      expect(createMerchRes.status).toBe(201);

      // Alice logs in with username (case-insensitive)
      const aliceLogin = await app.request('/api/auth/login', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          username: 'Alice',
          password: 'alice-password-1',
        }),
      });
      expect(aliceLogin.status).toBe(200);
      const aliceCookie = extractCookiePair(aliceLogin);
      expect(aliceCookie).toContain('flash_studio_session=');

      // Role 'user' gets 403 on ALL management routes (even on loopback!)
      const forbiddenPaths = [
        '/api/channels',
        '/api/keys',
        '/api/members',
        '/api/settings',
        '/api/logs',
        '/api/stats/overview',
        '/api/users',
        '/api/merchants',
        '/api/playground/models',
      ];
      for (const routePath of forbiddenPaths) {
        const res = await app.request(routePath, {
          headers: { cookie: aliceCookie },
        });
        expect(res.status, `Expected 403 on ${routePath}`).toBe(403);
        const body = (await res.json()) as { error: string };
        expect(body.error).toBe('forbidden');
      }

      // QA-010: Read-only channel presets are open to authenticated user/merchant sessions
      const presetsForUser = await app.request('/api/presets', {
        headers: { cookie: aliceCookie },
      });
      expect(presetsForUser.status).toBe(200);

      const playgroundRunForbidden = await app.request('/api/playground/run', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          cookie: aliceCookie,
        },
        body: JSON.stringify({
          model: 'deepseek-v4.1-flash',
          protocol: 'openai-chat',
        }),
      });
      expect(playgroundRunForbidden.status).toBe(403);

      // Role 'user' also cannot call legacy admin /api/auth/password
      const legacyPwdRes = await app.request('/api/auth/password', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          cookie: aliceCookie,
        },
        body: JSON.stringify({ newPassword: 'hijack-password' }),
      });
      expect(legacyPwdRes.status).toBe(403);

      // Role 'user' gets 200 on /api/me with exact wallet + merchants shapes
      const meRes = await app.request('/api/me', {
        headers: { cookie: aliceCookie },
      });
      expect(meRes.status).toBe(200);
      const meJson = (await meRes.json()) as {
        user: {
          id: string;
          username: string;
          displayName: string;
          role: string;
          walletMemberId: string;
          merchantIds: string[];
          mustChangePassword: boolean;
        };
        wallet: {
          id: string;
          name: string;
          totalCostLimitCny: number | null;
          usedCostCny: number;
          earnedCny: number;
          spendableCny: number | null;
        } | null;
        merchants: Array<{
          id: string;
          ownerUserId: string;
          ownerUsername: string;
          name: string;
          status: string;
          commissionRate: number | null;
          earnedTotalCny: number;
          notes: string;
          createdAt: number;
        }>;
      };

      expect(meJson.user.id).toBe(createdJson.user.id);
      expect(meJson.user.username).toBe('alice');
      expect(meJson.user.role).toBe('user');
      expect(meJson.user.merchantIds).toHaveLength(1);
      expect(meJson.wallet).toMatchObject({
        id: createdJson.user.walletMemberId,
        name: 'Alice Wallet',
        totalCostLimitCny: 100,
        usedCostCny: 10.25,
        earnedCny: 25.5,
        spendableCny: 115.25,
      });
      expect(meJson.merchants).toHaveLength(1);
      expect(meJson.merchants[0].ownerUsername).toBe('alice');
      expect(meJson.merchants[0].name).toBe('Alice Cloud');
      expect(meJson.merchants[0].commissionRate).toBe(0.1);
      expect(JSON.stringify(meJson)).not.toContain('passwordHash');
      expect(JSON.stringify(meJson)).not.toContain('tokenHash');

      // Check unlimited wallet -> spendableCny is null on /api/me for admin
      const adminMeRes = await app.request('/api/me');
      expect(adminMeRes.status).toBe(200);
      const adminMe = (await adminMeRes.json()) as {
        wallet: { totalCostLimitCny: number | null; spendableCny: number | null };
        merchants: Array<{ id: string }>;
      };
      expect(adminMe.wallet.totalCostLimitCny).toBeNull();
      expect(adminMe.wallet.spendableCny).toBeNull();
      expect(adminMe.merchants.map((m) => m.id)).toContain(PLATFORM_MERCHANT_ID);

      // Verify identity repo has Alice's lastLoginAt updated
      expect(identity.getUserById(createdJson.user.id)?.lastLoginAt).toBeTypeOf(
        'number',
      );
    } finally {
      db.close();
    }
  });

  it('immediately invalidates existing cookies on reset-password, revoke-sessions, and disable', async () => {
    const { db, app } = setupApp({
      envAdminPassword: 'admin-password-1',
    });

    try {
      const adminLogin = await app.request('/api/auth/login', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ password: 'admin-password-1' }),
      });
      const adminCookie = extractCookiePair(adminLogin);

      // Create user bob
      const createBob = await app.request('/api/users', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          cookie: adminCookie,
        },
        body: JSON.stringify({
          username: 'bob',
          displayName: 'Bob',
          password: 'bob-password-1',
          role: 'user',
          wallet: { mode: 'new' },
        }),
      });
      expect(createBob.status).toBe(201);
      const bobId = (
        (await createBob.json()) as { user: { id: string } }
      ).user.id;

      // 1. revoke-sessions immediately invalidates bob's cookie
      const login1 = await app.request('/api/auth/login', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ username: 'bob', password: 'bob-password-1' }),
      });
      const bobCookie1 = extractCookiePair(login1);
      expect(
        (await app.request('/api/me', { headers: { cookie: bobCookie1 } })).status,
      ).toBe(200);

      const revokeRes = await app.request(`/api/users/${bobId}/revoke-sessions`, {
        method: 'POST',
        headers: { cookie: adminCookie },
      });
      expect(revokeRes.status).toBe(200);
      expect(((await revokeRes.json()) as { revokedCount: number }).revokedCount).toBe(1);
      expect(
        (await app.request('/api/me', { headers: { cookie: bobCookie1 } })).status,
      ).toBe(401);

      // 2. reset-password sets mustChangePassword and immediately invalidates existing cookie
      const login2 = await app.request('/api/auth/login', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ username: 'bob', password: 'bob-password-1' }),
      });
      const bobCookie2 = extractCookiePair(login2);
      expect(
        (await app.request('/api/me', { headers: { cookie: bobCookie2 } })).status,
      ).toBe(200);

      const resetRes = await app.request(`/api/users/${bobId}/reset-password`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          cookie: adminCookie,
        },
        body: JSON.stringify({ newPassword: 'bob-temp-password-2' }),
      });
      expect(resetRes.status).toBe(200);
      const resetJson = (await resetRes.json()) as {
        ok: boolean;
        user: { mustChangePassword: boolean };
      };
      expect(resetJson.ok).toBe(true);
      expect(resetJson.user.mustChangePassword).toBe(true);

      // Old cookie immediately invalid
      expect(
        (await app.request('/api/me', { headers: { cookie: bobCookie2 } })).status,
      ).toBe(401);

      // Old password rejected, new password works and reflects mustChangePassword: true
      const oldPwdLogin = await app.request('/api/auth/login', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ username: 'bob', password: 'bob-password-1' }),
      });
      expect(oldPwdLogin.status).toBe(401);

      const login3 = await app.request('/api/auth/login', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          username: 'bob',
          password: 'bob-temp-password-2',
        }),
      });
      expect(login3.status).toBe(200);
      const bobCookie3 = extractCookiePair(login3);
      // Phase 0 P0-4: /api/me is blocked with 403 password_change_required while mustChangePassword is true;
      // /api/auth/me remains accessible so the UI can prompt password change.
      const blockedMe = await app.request('/api/me', {
        headers: { cookie: bobCookie3 },
      });
      expect(blockedMe.status).toBe(403);
      expect(((await blockedMe.json()) as { error: string }).error).toBe(
        'password_change_required',
      );
      const authMe3 = (await (
        await app.request('/api/auth/me', { headers: { cookie: bobCookie3 } })
      ).json()) as { user: { mustChangePassword: boolean } };
      expect(authMe3.user.mustChangePassword).toBe(true);

      // 3. disable user immediately invalidates cookie and blocks login
      const disableRes = await app.request(`/api/users/${bobId}`, {
        method: 'PATCH',
        headers: {
          'content-type': 'application/json',
          cookie: adminCookie,
        },
        body: JSON.stringify({ status: 'disabled' }),
      });
      expect(disableRes.status).toBe(200);

      expect(
        (await app.request('/api/me', { headers: { cookie: bobCookie3 } })).status,
      ).toBe(401);

      const disabledLogin = await app.request('/api/auth/login', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          username: 'bob',
          password: 'bob-temp-password-2',
        }),
      });
      expect(disabledLogin.status).toBe(403);
      expect(((await disabledLogin.json()) as { error: string }).error).toBe(
        'account_disabled',
      );
    } finally {
      db.close();
    }
  });

  it('enforces last-operator protections and protects bootstrap admin from deletion', async () => {
    const { db, identity, app } = setupApp();

    try {
      const admin = identity.getUserByUsername(BOOTSTRAP_ADMIN_USERNAME)!;

      // Admin is the sole active operator -> cannot disable, demote, or delete
      const disableLast = await app.request(`/api/users/${admin.id}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ status: 'disabled' }),
      });
      expect(disableLast.status).toBe(400);
      expect(((await disableLast.json()) as { error: string }).error).toBe(
        'last_operator',
      );

      const demoteLast = await app.request(`/api/users/${admin.id}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ role: 'user' }),
      });
      expect(demoteLast.status).toBe(400);
      expect(((await demoteLast.json()) as { error: string }).error).toBe(
        'last_operator',
      );

      const deleteAdmin = await app.request(`/api/users/${admin.id}`, {
        method: 'DELETE',
      });
      expect(deleteAdmin.status).toBe(400);
      expect(((await deleteAdmin.json()) as { error: string }).error).toBe(
        'protected_resource',
      );

      // Create second operator op2
      const createOp2 = await app.request('/api/users', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          username: 'op2',
          displayName: 'Operator Two',
          password: 'op2-password-1',
          role: 'operator',
          wallet: { mode: 'existing', memberId: admin.walletMemberId! },
        }),
      });
      expect(createOp2.status).toBe(201);
      const op2Id = (
        (await createOp2.json()) as { user: { id: string } }
      ).user.id;

      // Even with op2 active, 'admin' STILL cannot be deleted
      const deleteAdminWithOp2 = await app.request(`/api/users/${admin.id}`, {
        method: 'DELETE',
      });
      expect(deleteAdminWithOp2.status).toBe(400);
      expect(
        ((await deleteAdminWithOp2.json()) as { error: string }).error,
      ).toBe('protected_resource');

      // op2 CAN be demoted, then re-promoted, then disabled, then re-enabled
      const demoteOp2 = await app.request(`/api/users/${op2Id}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ role: 'user' }),
      });
      expect(demoteOp2.status).toBe(200);

      // Now admin is again the last active operator -> demote admin blocked
      const demoteAdminAgain = await app.request(`/api/users/${admin.id}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ role: 'user' }),
      });
      expect(demoteAdminAgain.status).toBe(400);

      // Promote op2 back -> bootstrap 'admin' STILL cannot be disabled or demoted
      expect(
        (
          await app.request(`/api/users/${op2Id}`, {
            method: 'PATCH',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ role: 'operator' }),
          })
        ).status,
      ).toBe(200);

      const op2Login = await app.request('/api/auth/login', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ username: 'op2', password: 'op2-password-1' }),
      });
      const op2Cookie = extractCookiePair(op2Login);

      const disableAdminWithOp2 = await app.request(`/api/users/${admin.id}`, {
        method: 'PATCH',
        headers: {
          'content-type': 'application/json',
          cookie: op2Cookie,
        },
        body: JSON.stringify({ status: 'disabled' }),
      });
      expect(disableAdminWithOp2.status).toBe(400);
      expect(
        ((await disableAdminWithOp2.json()) as { error: string }).error,
      ).toBe('protected_resource');

      const demoteAdminWithOp2 = await app.request(`/api/users/${admin.id}`, {
        method: 'PATCH',
        headers: {
          'content-type': 'application/json',
          cookie: op2Cookie,
        },
        body: JSON.stringify({ role: 'user' }),
      });
      expect(demoteAdminWithOp2.status).toBe(400);
      expect(
        ((await demoteAdminWithOp2.json()) as { error: string }).error,
      ).toBe('protected_resource');

      // op2 can be deleted since admin remains active
      const deleteOp2Ok = await app.request(`/api/users/${op2Id}`, {
        method: 'DELETE',
      });
      expect(deleteOp2Ok.status).toBe(200);
    } finally {
      db.close();
    }
  });

  it('handles change-password flows for settings-source admin, env-locked admin, and normal users (revoking other sessions and clearing mustChangePassword)', async () => {
    // Part 1: env-locked admin
    {
      const { db, identity, app } = setupApp({
        envAdminPassword: 'env-locked-pass',
      });
      try {
        const login = await app.request('/api/auth/login', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ password: 'env-locked-pass' }),
        });
        const cookie = extractCookiePair(login);

        const changeRes = await app.request('/api/auth/change-password', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            cookie,
          },
          body: JSON.stringify({
            currentPassword: 'env-locked-pass',
            newPassword: 'new-password-123',
          }),
        });
        expect(changeRes.status).toBe(400);
        expect(((await changeRes.json()) as { error: string }).error).toBe(
          'env_locked',
        );

        const admin = identity.getUserByUsername(BOOTSTRAP_ADMIN_USERNAME)!;
        const resetRes = await app.request(
          `/api/users/${admin.id}/reset-password`,
          {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              cookie,
            },
            body: JSON.stringify({ newPassword: 'reset-blocked-123' }),
          },
        );
        expect(resetRes.status).toBe(400);
        expect(((await resetRes.json()) as { error: string }).error).toBe(
          'env_locked',
        );
      } finally {
        db.close();
      }
    }

    // Part 2: settings-source admin + regular user
    {
      const { db, app } = setupApp({ envAdminPassword: null });
      try {
        // Set initial settings password via legacy /api/auth/password
        const setInit = await app.request('/api/auth/password', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ newPassword: 'admin-db-pass-1' }),
        });
        expect(setInit.status).toBe(200);
        const adminSessionA = extractCookiePair(setInit);

        // Log in on device B as admin
        const loginB = await app.request('/api/auth/login', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ password: 'admin-db-pass-1' }),
        });
        const adminSessionB = extractCookiePair(loginB);

        // Wrong currentPassword rejected
        const wrongCurrent = await app.request('/api/auth/change-password', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            cookie: adminSessionB,
          },
          body: JSON.stringify({
            currentPassword: 'wrong-password',
            newPassword: 'admin-db-pass-2',
          }),
        });
        expect(wrongCurrent.status).toBe(401);

        // Correct change-password on session B updates settings hash & revokes session A, keeps session B
        const changeAdmin = await app.request('/api/auth/change-password', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            cookie: adminSessionB,
          },
          body: JSON.stringify({
            currentPassword: 'admin-db-pass-1',
            newPassword: 'admin-db-pass-2',
          }),
        });
        expect(changeAdmin.status).toBe(200);

        expect(
          (await app.request('/api/me', { headers: { cookie: adminSessionA } }))
            .status,
        ).toBe(401);
        expect(
          (await app.request('/api/me', { headers: { cookie: adminSessionB } }))
            .status,
        ).toBe(200);

        // New login requires admin-db-pass-2
        expect(
          (
            await app.request('/api/auth/login', {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ password: 'admin-db-pass-1' }),
            })
          ).status,
        ).toBe(401);
        expect(
          (
            await app.request('/api/auth/login', {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ password: 'admin-db-pass-2' }),
            })
          ).status,
        ).toBe(200);

        // Regular user change-password clears mustChangePassword and revokes other sessions
        const createCarol = await app.request('/api/users', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            cookie: adminSessionB,
          },
          body: JSON.stringify({
            username: 'carol',
            password: 'carol-pass-1',
            role: 'user',
            wallet: { mode: 'new' },
          }),
        });
        const carolId = (
          (await createCarol.json()) as { user: { id: string } }
        ).user.id;

        // Reset password -> sets mustChangePassword = true
        await app.request(`/api/users/${carolId}/reset-password`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            cookie: adminSessionB,
          },
          body: JSON.stringify({ newPassword: 'carol-temp-2' }),
        });

        const carolLoginA = await app.request('/api/auth/login', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            username: 'carol',
            password: 'carol-temp-2',
          }),
        });
        const carolCookieA = extractCookiePair(carolLoginA);

        const carolLoginB = await app.request('/api/auth/login', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            username: 'carol',
            password: 'carol-temp-2',
          }),
        });
        const carolCookieB = extractCookiePair(carolLoginB);

        const changeCarol = await app.request('/api/auth/change-password', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            cookie: carolCookieB,
          },
          body: JSON.stringify({
            currentPassword: 'carol-temp-2',
            newPassword: 'carol-final-3',
          }),
        });
        expect(changeCarol.status).toBe(200);

        // Session A revoked, Session B stays active with mustChangePassword: false
        expect(
          (await app.request('/api/me', { headers: { cookie: carolCookieA } }))
            .status,
        ).toBe(401);

        const carolMeRes = await app.request('/api/me', {
          headers: { cookie: carolCookieB },
        });
        expect(carolMeRes.status).toBe(200);
        const carolMe = (await carolMeRes.json()) as {
          user: { mustChangePassword: boolean };
        };
        expect(carolMe.user.mustChangePassword).toBe(false);
      } finally {
        db.close();
      }
    }
  });

  it('manages merchants, invalidates shared member cache after wallet creation, protects mch_platform, and records actor_user_id on quota adjustments', async () => {
    const { db, identity, app } = setupApp();

    try {
      // Warm FlashRepository members cache first
      const initialMembersRes = await app.request('/api/members');
      expect(initialMembersRes.status).toBe(200);
      const initialMembers = (
        (await initialMembersRes.json()) as { members: Array<{ id: string }> }
      ).members;
      expect(initialMembers).toHaveLength(1);

      // Create a user without a wallet directly via IdentityRepository
      const ownerWithoutWallet = await identity.createUser({
        username: 'merchant_owner',
        displayName: 'Merchant Owner',
        password: 'owner-password-1',
        role: 'user',
        walletMemberId: null,
      });
      expect(ownerWithoutWallet.walletMemberId).toBeNull();

      // Creating a merchant ensures the owner has a wallet AND invalidates FlashRepository caches
      const createMerch = await app.request('/api/merchants', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          ownerUserId: ownerWithoutWallet.id,
          name: 'Owner Shop',
          commissionRate: 0.12,
          notes: 'tier-1 supplier',
        }),
      });
      expect(createMerch.status).toBe(201);
      const merchJson = (await createMerch.json()) as {
        merchant: {
          id: string;
          ownerUserId: string;
          ownerUsername: string;
          name: string;
          status: string;
          commissionRate: number | null;
          earnedTotalCny: number;
          notes: string;
          createdAt: number;
        };
      };
      expect(merchJson.merchant.ownerUsername).toBe('merchant_owner');
      expect(merchJson.merchant.commissionRate).toBe(0.12);
      expect(merchJson.merchant.status).toBe('active');

      // Shared FlashRepository cache must immediately see the newly created wallet
      const afterMembersRes = await app.request('/api/members');
      const afterMembers = (
        (await afterMembersRes.json()) as {
          members: Array<{ id: string; name: string }>;
        }
      ).members;
      expect(afterMembers).toHaveLength(2);
      const refreshedOwner = identity.getUserById(ownerWithoutWallet.id)!;
      expect(refreshedOwner.walletMemberId).toBeTruthy();
      expect(afterMembers.some((m) => m.id === refreshedOwner.walletMemberId)).toBe(
        true,
      );

      // Update merchant commission & suspend
      const patchMerch = await app.request(
        `/api/merchants/${merchJson.merchant.id}`,
        {
          method: 'PATCH',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ status: 'suspended', commissionRate: 0.2 }),
        },
      );
      expect(patchMerch.status).toBe(200);
      const patchedMerch = (
        (await patchMerch.json()) as {
          merchant: { status: string; commissionRate: number };
        }
      ).merchant;
      expect(patchedMerch.status).toBe('suspended');
      expect(patchedMerch.commissionRate).toBe(0.2);

      // Deleting a user who owns any merchant must be refused (409) until reassigned
      const deleteMerchantOwnerBlocked = await app.request(
        `/api/users/${ownerWithoutWallet.id}`,
        { method: 'DELETE' },
      );
      expect(deleteMerchantOwnerBlocked.status).toBe(409);
      expect(
        ((await deleteMerchantOwnerBlocked.json()) as { error: string }).error,
      ).toBe('conflict');

      // Reassign merchant to admin -> deleting original owner now succeeds (200)
      const admin = identity.getUserByUsername(BOOTSTRAP_ADMIN_USERNAME)!;
      const reassignRes = await app.request(
        `/api/merchants/${merchJson.merchant.id}`,
        {
          method: 'PATCH',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ ownerUserId: admin.id }),
        },
      );
      expect(reassignRes.status).toBe(200);

      const deleteAfterReassign = await app.request(
        `/api/users/${ownerWithoutWallet.id}`,
        { method: 'DELETE' },
      );
      expect(deleteAfterReassign.status).toBe(200);

      // mch_platform cannot be suspended or deleted
      const suspendPlatform = await app.request(
        `/api/merchants/${PLATFORM_MERCHANT_ID}`,
        {
          method: 'PATCH',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ status: 'suspended' }),
        },
      );
      expect(suspendPlatform.status).toBe(400);
      expect(((await suspendPlatform.json()) as { error: string }).error).toBe(
        'protected_resource',
      );

      const deletePlatform = await app.request(
        `/api/merchants/${PLATFORM_MERCHANT_ID}`,
        { method: 'DELETE' },
      );
      expect(deletePlatform.status).toBe(400);
      expect(((await deletePlatform.json()) as { error: string }).error).toBe(
        'protected_resource',
      );

      // Create an operator account to verify actor_user_id on quota adjustments
      const createOp = await app.request('/api/users', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          username: 'ops_actor',
          password: 'ops-actor-pass',
          role: 'operator',
          wallet: { mode: 'new', name: 'Ops Wallet' },
        }),
      });
      const opsUserId = (
        (await createOp.json()) as { user: { id: string } }
      ).user.id;
      const opsLogin = await app.request('/api/auth/login', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          username: 'ops_actor',
          password: 'ops-actor-pass',
        }),
      });
      const opsCookie = extractCookiePair(opsLogin);

      // Member quota adjustment stores actorUserId
      const memberAdjRes = await app.request(
        `/api/members/${refreshedOwner.walletMemberId}/adjust-usage`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            cookie: opsCookie,
          },
          body: JSON.stringify({ addTotalLimitCny: 50, note: 'top up' }),
        },
      );
      expect(memberAdjRes.status).toBe(200);
      const memberAdjJson = (await memberAdjRes.json()) as {
        adjustment: { actorUserId: string | null };
      };
      expect(memberAdjJson.adjustment.actorUserId).toBe(opsUserId);

      // Key quota adjustment stores actorUserId
      const createKeyRes = await app.request('/api/keys', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          cookie: opsCookie,
        },
        body: JSON.stringify({
          name: 'Actor Test Key',
          memberId: refreshedOwner.walletMemberId,
        }),
      });
      expect(createKeyRes.status).toBe(201);
      const keyId = (
        (await createKeyRes.json()) as { key: { id: string } }
      ).key.id;

      const keyAdjRes = await app.request(`/api/keys/${keyId}/adjust-usage`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          cookie: opsCookie,
        },
        body: JSON.stringify({ addTotalLimitCny: 20, note: 'grant' }),
      });
      expect(keyAdjRes.status).toBe(200);
      const keyAdjJson = (await keyAdjRes.json()) as {
        adjustment: { actorUserId: string | null };
      };
      expect(keyAdjJson.adjustment.actorUserId).toBe(opsUserId);
    } finally {
      db.close();
    }
  });

  it('enforces CSRF protection on new routes and brute-force rate limiting with trustProxy=false on username logins', async () => {
    const { db, app } = setupApp({
      envAdminPassword: 'admin-password-csrf',
      trustProxy: false,
    });

    try {
      const adminLogin = await app.request('/api/auth/login', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ password: 'admin-password-csrf' }),
      });
      const adminCookie = extractCookiePair(adminLogin);

      // CSRF blocks cross-site origin on /api/users, /api/merchants, /api/auth/change-password
      for (const pathTarget of [
        '/api/users',
        '/api/merchants',
        '/api/auth/change-password',
      ]) {
        const res = await app.request(pathTarget, {
          method: 'POST',
          headers: {
            host: '127.0.0.1:3456',
            origin: 'https://evil.example',
            'content-type': 'application/json',
            cookie: adminCookie,
          },
          body: JSON.stringify({}),
        });
        expect(res.status).toBe(403);
        expect(((await res.json()) as { error: string }).error).toBe(
          'csrf_blocked',
        );
      }

      // Create user dave
      await app.request('/api/users', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          cookie: adminCookie,
        },
        body: JSON.stringify({
          username: 'dave',
          password: 'dave-secret-pass',
          role: 'user',
          wallet: { mode: 'new' },
        }),
      });

      const remoteSocketEnv = {
        incoming: { socket: { remoteAddress: '198.51.100.88' } },
      } as never;

      // 8 failed username logins rotating X-Forwarded-For share real socket IP bucket
      for (let i = 0; i < 8; i++) {
        const bad = await app.request(
          '/api/auth/login',
          {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              'x-forwarded-for': `203.0.113.${i + 10}`,
            },
            body: JSON.stringify({
              username: 'dave',
              password: 'wrong-password',
            }),
          },
          remoteSocketEnv,
        );
        expect(bad.status).toBe(401);
      }

      // 9th attempt with correct password is still throttled (429)
      const throttled = await app.request(
        '/api/auth/login',
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-forwarded-for': '203.0.113.222',
          },
          body: JSON.stringify({
            username: 'dave',
            password: 'dave-secret-pass',
          }),
        },
        remoteSocketEnv,
      );
      expect(throttled.status).toBe(429);
      expect(((await throttled.json()) as { error: string }).error).toBe(
        'too_many_attempts',
      );
    } finally {
      db.close();
    }
  });

  it('keeps admin password source unified, disables loopback bypass when admin users.password_hash is set, enforces trusted X-Forwarded-Proto, rate-limits password changes, and validates wallet bindings', async () => {
    // 1. Unified admin password source & loopback bypass disabled when admin.passwordHash is set
    {
      const { db, identity, app } = setupApp({
        envAdminPassword: null,
        allowInProcessLoopback: true,
      });
      try {
        const admin = identity.getUserByUsername(BOOTSTRAP_ADMIN_USERNAME)!;
        await identity.setUserPassword(admin.id, 'users-table-pass');

        // Loopback bypass must be disabled once admin users.password_hash is set
        const statusRes = await app.request('/api/auth/status');
        const statusJson = (await statusRes.json()) as {
          authenticated: boolean;
          passwordConfigured: boolean;
          loopbackBypass: boolean;
        };
        expect(statusJson.authenticated).toBe(false);
        expect(statusJson.passwordConfigured).toBe(true);
        expect(statusJson.loopbackBypass).toBe(false);

        expect((await app.request('/api/me')).status).toBe(401);
        expect((await app.request('/api/users')).status).toBe(401);

        // Both password-only and username='admin' accept users-table-pass
        const loginLegacy = await app.request('/api/auth/login', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ password: 'users-table-pass' }),
        });
        expect(loginLegacy.status).toBe(200);

        // If settings.admin_password_hash is set, it takes precedence for BOTH empty username and username='admin' (no split-brain)
        const adminCookie = extractCookiePair(loginLegacy);
        const setSettingsPwd = await app.request('/api/auth/password', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            cookie: adminCookie,
          },
          body: JSON.stringify({
            currentPassword: 'users-table-pass',
            newPassword: 'settings-table-pass',
          }),
        });
        expect(setSettingsPwd.status).toBe(200);

        // Simulate stale users.password_hash still existing alongside settings hash
        await identity.setUserPassword(admin.id, 'stale-users-pass');
        const splitBrainAttempt = await app.request('/api/auth/login', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            username: 'admin',
            password: 'stale-users-pass',
          }),
        });
        expect(splitBrainAttempt.status).toBe(401);

        const unifiedLogin = await app.request('/api/auth/login', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            username: 'ADMIN',
            password: 'settings-table-pass',
          }),
        });
        expect(unifiedLogin.status).toBe(200);
      } finally {
        db.close();
      }
    }

    // 2. Cookie Secure flag ignores untrusted X-Forwarded-Proto when trustProxy=false, and password-change endpoints enforce rate limiting
    {
      const { db, app } = setupApp({
        envAdminPassword: 'admin-secure-pass',
        trustProxy: false,
      });
      try {
        const remoteSocketEnv = {
          incoming: { socket: { remoteAddress: '198.51.100.99' } },
        } as never;

        // Spoofed x-forwarded-proto: https over HTTP from untrusted remote socket -> must NOT mark Secure
        const untrustedHttpLogin = await app.request(
          'http://studio.example/api/auth/login',
          {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              'x-forwarded-proto': 'https',
            },
            body: JSON.stringify({ password: 'admin-secure-pass' }),
          },
          remoteSocketEnv,
        );
        expect(untrustedHttpLogin.status).toBe(200);
        expect(untrustedHttpLogin.headers.get('set-cookie') ?? '').not.toContain(
          'Secure',
        );

        // Spoofed x-forwarded-proto: http over direct HTTPS -> MUST keep Secure
        const directHttpsLogin = await app.request(
          'https://studio.example/api/auth/login',
          {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              'x-forwarded-proto': 'http',
            },
            body: JSON.stringify({ password: 'admin-secure-pass' }),
          },
          remoteSocketEnv,
        );
        expect(directHttpsLogin.status).toBe(200);
        expect(directHttpsLogin.headers.get('set-cookie') ?? '').toContain(
          'Secure',
        );
      } finally {
        db.close();
      }
    }

    // 3. Brute-force throttling on /api/auth/change-password with trustProxy=false + wallet binding validation
    {
      const { db, repo, app } = setupApp({
        envAdminPassword: null,
        trustProxy: false,
      });
      try {
        // Missing existing memberId returns 400 and never creates dangling user
        const badWalletUser = await app.request('/api/users', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            username: 'bad_wallet_user',
            password: 'valid-password-1',
            role: 'user',
            wallet: { mode: 'existing', memberId: 'mem_nonexistent' },
          }),
        });
        expect(badWalletUser.status).toBe(400);

        // New wallet with totalCostLimitCny=0 preserves 0 and updates shared cache
        repo.listMembers();
        const zeroLimitUser = await app.request('/api/users', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            username: 'erin',
            password: 'erin-correct-pass',
            role: 'user',
            wallet: { mode: 'new', name: 'Erin Zero', totalCostLimitCny: 0 },
          }),
        });
        expect(zeroLimitUser.status).toBe(201);
        const erinWalletId = (
          (await zeroLimitUser.json()) as { user: { walletMemberId: string } }
        ).user.walletMemberId;
        expect(repo.getMemberById(erinWalletId)?.totalCostLimitCny).toBe(0);

        const erinLogin = await app.request('/api/auth/login', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            username: 'erin',
            password: 'erin-correct-pass',
          }),
        });
        const erinCookie = extractCookiePair(erinLogin);

        const remoteSocketEnv = {
          incoming: { socket: { remoteAddress: '198.51.100.44' } },
        } as never;

        for (let i = 0; i < 8; i++) {
          const wrongRes = await app.request(
            '/api/auth/change-password',
            {
              method: 'POST',
              headers: {
                'content-type': 'application/json',
                'x-forwarded-for': `203.0.113.${i + 20}`,
                cookie: erinCookie,
              },
              body: JSON.stringify({
                currentPassword: 'wrong-current-password',
                newPassword: 'erin-new-password',
              }),
            },
            remoteSocketEnv,
          );
          expect(wrongRes.status).toBe(401);
        }

        const blockedChange = await app.request(
          '/api/auth/change-password',
          {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              'x-forwarded-for': '203.0.113.250',
              cookie: erinCookie,
            },
            body: JSON.stringify({
              currentPassword: 'erin-correct-pass',
              newPassword: 'erin-new-password',
            }),
          },
          remoteSocketEnv,
        );
        expect(blockedChange.status).toBe(429);
        expect(((await blockedChange.json()) as { error: string }).error).toBe(
          'too_many_attempts',
        );
      } finally {
        db.close();
      }
    }
  });
});
