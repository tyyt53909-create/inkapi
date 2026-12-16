import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../server/app.js';
import { loadConfig, type ConfigOverrides } from '../server/config.js';
import { inspectImageBuffer } from '../server/core/media/assets/image-validator.js';
import { issueMediaDownloadTicket } from '../server/core/media/assets/tickets.js';
import { MediaGatewayRuntime } from '../server/core/media/runtime.js';
import { RuntimeState } from '../server/core/runtime-state.js';
import { validateUpstreamBaseUrl } from '../server/core/ssrf.js';
import { IdentityRepository } from '../server/db/identity-repo.js';
import { FlashRepository } from '../server/db/repositories.js';
import { FlashDatabase } from '../server/db/sqlite.js';
import { TINY_VALID_PNG_BASE64 } from './fixtures/media/mock-relay-pools.js';

const BASE_URL = 'http://127.0.0.1:3456';
const TEST_SECRET = 'security-suite-master-secret';

const tempDirs: string[] = [];
const openDbs: FlashDatabase[] = [];
const openMediaRuntimes: Array<{
  mediaRuntime: MediaGatewayRuntime;
  runtime: RuntimeState;
}> = [];

function createEnv(
  overrides: ConfigOverrides = {},
  opts?: { singleMerchant?: boolean; mediaRuntime?: boolean },
) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flash-sec-v1-'));
  tempDirs.push(dir);
  const dbPath = path.join(dir, 'sec.db');
  const config = loadConfig({
    dataDir: dir,
    dbPath,
    secret: TEST_SECRET,
    host: '127.0.0.1',
    nodeEnv: 'test',
    envAdminPassword: null,
    allowInProcessLoopback: true,
    ...overrides,
  });
  const db = new FlashDatabase(dbPath, {
    singleMerchant: opts?.singleMerchant ?? true,
  });
  openDbs.push(db);
  const repo = new FlashRepository(db, config.secret);
  const identity = new IdentityRepository(db);
  const runtime = new RuntimeState(db);
  const mediaRuntime = opts?.mediaRuntime
    ? new MediaGatewayRuntime({ config, db, repo, runtime })
    : undefined;
  if (mediaRuntime) {
    openMediaRuntimes.push({ mediaRuntime, runtime });
  }
  const app = createApp({
    config,
    db,
    repo,
    identity,
    runtime,
    mediaRuntime,
    startedAt: Date.now(),
  });
  return { dir, config, db, repo, identity, runtime, mediaRuntime, app };
}

function sessionCookie(identity: IdentityRepository, userId: string): string {
  const { rawToken } = identity.createSession({ userId });
  return `flash_studio_session=${rawToken}`;
}

function sameOriginHeaders(cookie?: string): Record<string, string> {
  return {
    host: '127.0.0.1:3456',
    origin: BASE_URL,
    'content-type': 'application/json',
    ...(cookie ? { cookie } : {}),
  };
}

async function createUser(
  identity: IdentityRepository,
  username: string,
): Promise<{ id: string; cookie: string }> {
  const user = await identity.createUser({
    username,
    password: 'Password123!',
    role: 'user',
    displayName: username,
  });
  return { id: user.id, cookie: sessionCookie(identity, user.id) };
}

function adminCookie(identity: IdentityRepository): string {
  const admin = identity.getUserByUsername('admin')!;
  return sessionCookie(identity, admin.id);
}

afterEach(async () => {
  for (const item of openMediaRuntimes.splice(0)) {
    await item.mediaRuntime.stop(1_000).catch(() => {});
    try {
      item.runtime.close();
    } catch {
      // ignore
    }
  }
  for (const db of openDbs.splice(0)) {
    try {
      db.close();
    } catch {
      // ignore
    }
  }
  for (const dir of tempDirs.splice(0)) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
});

describe('v0.19/v1 安全验收：HTTP 基线、权限边界与资源隔离', () => {
  it('1. 安全响应头、HSTS 仅限可信 HTTPS 代理，CSRF 拦截跨站/弱 Content-Type 请求', async () => {
    const env = createEnv({ envAdminPassword: 'test-admin-password-v018-m1' });

    const health = await env.app.request(`${BASE_URL}/health`);
    expect(health.status).toBe(200);
    expect(health.headers.get('x-content-type-options')).toBe('nosniff');
    expect(health.headers.get('x-frame-options')).toBe('DENY');
    expect(health.headers.get('referrer-policy')).toBeTruthy();
    expect(health.headers.get('content-security-policy')).toContain(
      "default-src 'self'",
    );
    expect(health.headers.get('strict-transport-security')).toBeNull();

    const settingsBody = JSON.stringify({ stickyTtlSeconds: 999 });
    const crossOrigin = await env.app.request(`${BASE_URL}/api/settings`, {
      method: 'PATCH',
      headers: {
        ...sameOriginHeaders(),
        origin: 'https://evil.example',
      },
      body: settingsBody,
    });
    expect(crossOrigin.status).toBe(403);
    expect(((await crossOrigin.json()) as { error: string }).error).toBe(
      'csrf_blocked',
    );

    const nullOrigin = await env.app.request(`${BASE_URL}/api/settings`, {
      method: 'PATCH',
      headers: { ...sameOriginHeaders(), origin: 'null' },
      body: settingsBody,
    });
    expect(nullOrigin.status).toBe(403);

    const crossSiteFetch = await env.app.request(`${BASE_URL}/api/settings`, {
      method: 'PATCH',
      headers: {
        host: '127.0.0.1:3456',
        'sec-fetch-site': 'cross-site',
        'content-type': 'application/json',
      },
      body: settingsBody,
    });
    expect(crossSiteFetch.status).toBe(403);

    const textPlain = await env.app.request(`${BASE_URL}/api/settings`, {
      method: 'PATCH',
      headers: { ...sameOriginHeaders(), 'content-type': 'text/plain' },
      body: settingsBody,
    });
    expect(textPlain.status).toBe(415);
    expect(((await textPlain.json()) as { error: string }).error).toBe(
      'unsupported_media_type',
    );

    // 媒体 multipart 上传必须带自定义头（跨站表单无法携带），否则 CSRF 层拒绝 415
    const multipartBody = '--x\r\nContent-Disposition: form-data; name="a"\r\n\r\nb\r\n--x--\r\n';
    const multipartNoHeader = await env.app.request(
      `${BASE_URL}/api/me/media/tasks`,
      {
        method: 'POST',
        headers: {
          host: '127.0.0.1:3456',
          origin: BASE_URL,
          'content-type': 'multipart/form-data; boundary=x',
        },
        body: multipartBody,
      },
    );
    expect(multipartNoHeader.status).toBe(415);

    const multipartWithHeader = await env.app.request(
      `${BASE_URL}/api/me/media/tasks`,
      {
        method: 'POST',
        headers: {
          host: '127.0.0.1:3456',
          origin: BASE_URL,
          'x-requested-with': 'FlashStudio',
          'content-type': 'multipart/form-data; boundary=x',
        },
        body: multipartBody,
      },
    );
    expect(multipartWithHeader.status).toBe(401);

    // HSTS：trustProxy 开启且可信代理声明 https 才下发
    const trusted = createEnv({ trustProxy: true });
    const httpsHealth = await trusted.app.request(`${BASE_URL}/health`, {
      headers: { 'x-forwarded-proto': 'https' },
    });
    expect(httpsHealth.headers.get('strict-transport-security')).toContain(
      'max-age=',
    );

    const untrusted = createEnv({ trustProxy: false });
    const spoofedHttps = await untrusted.app.request(`${BASE_URL}/health`, {
      headers: { 'x-forwarded-proto': 'https' },
    });
    expect(spoofedHttps.headers.get('strict-transport-security')).toBeNull();
  });

  it('2. 普通用户无法访问运营后台/媒体管理/客服后台，非回环请求无法免密进入', async () => {
    const env = createEnv();
    const user = await createUser(env.identity, 'regular_sec_user');

    for (const [method, url] of [
      ['GET', '/api/settings'],
      ['GET', '/api/channels'],
      ['GET', '/api/admin-keys'],
      ['GET', '/api/media-admin/overview'],
      ['GET', '/api/support/conversations'],
    ] as const) {
      const res = await env.app.request(`${BASE_URL}${url}`, {
        method,
        headers: { cookie: user.cookie },
      });
      expect(res.status, `${method} ${url} should be forbidden`).toBe(403);
    }

    // 伪造 XFF 不能绕过免密回环判断
    const spoofed = await env.app.request(`${BASE_URL}/api/settings`, {
      headers: { 'x-forwarded-for': '203.0.113.5, 127.0.0.1' },
    });
    expect(spoofed.status).toBe(403);
    expect(((await spoofed.json()) as { error: string }).error).toBe(
      'admin_password_required',
    );

    const operator = await env.app.request(`${BASE_URL}/api/support/conversations`, {
      headers: { cookie: adminCookie(env.identity) },
    });
    expect(operator.status).toBe(200);
  });

  it('3. 组织自定义角色不能提权：成员管理员不得授予超出自身权限或自升 Owner', async () => {
    const env = createEnv();
    const owner = await createUser(env.identity, 'org_sec_owner');
    const attacker = await createUser(env.identity, 'org_sec_delegated');
    const victim = await createUser(env.identity, 'org_sec_victim');
    const peer = await createUser(env.identity, 'org_sec_peer');

    const orgRes = await env.app.request(`${BASE_URL}/api/orgs`, {
      method: 'POST',
      headers: sameOriginHeaders(owner.cookie),
      body: JSON.stringify({ name: 'Security Org' }),
    });
    expect(orgRes.status).toBe(201);
    const { org } = (await orgRes.json()) as { org: { id: string } };

    // Owner 建立一个仅含成员管理权限的受限自定义角色
    const roleRes = await env.app.request(`${BASE_URL}/api/orgs/${org.id}/roles`, {
      method: 'POST',
      headers: sameOriginHeaders(owner.cookie),
      body: JSON.stringify({
        name: 'Member Admin',
        permissions: ['members.manage', 'members.view_all'],
      }),
    });
    expect(roleRes.status).toBe(201);
    const { role: delegatedRole } = (await roleRes.json()) as {
      role: { id: string; permissions: string[] };
    };

    const addAttacker = await env.app.request(
      `${BASE_URL}/api/orgs/${org.id}/members`,
      {
        method: 'POST',
        headers: sameOriginHeaders(owner.cookie),
        body: JSON.stringify({
          userId: attacker.id,
          customRoleId: delegatedRole.id,
        }),
      },
    );
    expect(addAttacker.status).toBe(201);

    const before = await env.app.request(`${BASE_URL}/api/orgs/${org.id}`, {
      headers: { cookie: attacker.cookie },
    });
    expect(before.status).toBe(200);
    const beforeJson = (await before.json()) as {
      membership: { role: string; permissions?: string[] };
    };
    expect(beforeJson.membership.permissions).not.toContain('org.manage');

    const forbiddenAttempts: Array<{ url: string; method: string; body: unknown }> = [
      {
        url: `/api/orgs/${org.id}/members/${attacker.id}`,
        method: 'PATCH',
        body: { role: 'owner' },
      },
      {
        url: `/api/orgs/${org.id}/members/${attacker.id}`,
        method: 'PATCH',
        body: { permissions: ['org.manage', 'members.manage'] },
      },
      {
        url: `/api/orgs/${org.id}/roles`,
        method: 'POST',
        body: { name: 'Sneaky Owner', permissions: ['org.manage', 'members.manage'] },
      },
      {
        url: `/api/orgs/${org.id}/members`,
        method: 'POST',
        body: { userId: victim.id, role: 'owner' },
      },
      {
        url: `/api/orgs/${org.id}/members/${owner.id}`,
        method: 'PATCH',
        body: { role: 'viewer' },
      },
    ];
    for (const attempt of forbiddenAttempts) {
      const res = await env.app.request(`${BASE_URL}${attempt.url}`, {
        method: attempt.method,
        headers: sameOriginHeaders(attacker.cookie),
        body: JSON.stringify(attempt.body),
      });
      expect(
        res.status,
        `${attempt.method} ${attempt.url} ${JSON.stringify(attempt.body)} must be blocked`,
      ).toBe(403);
    }

    // 合法委托仍可用：给同权限角色的人分配同样的受限角色
    const validDelegation = await env.app.request(
      `${BASE_URL}/api/orgs/${org.id}/members`,
      {
        method: 'POST',
        headers: sameOriginHeaders(attacker.cookie),
        body: JSON.stringify({
          userId: peer.id,
          customRoleId: delegatedRole.id,
        }),
      },
    );
    expect(validDelegation.status).toBe(201);

    // Owner 仍可正常分配 Owner 角色
    const ownerAssign = await env.app.request(
      `${BASE_URL}/api/orgs/${org.id}/members`,
      {
        method: 'POST',
        headers: sameOriginHeaders(owner.cookie),
        body: JSON.stringify({ userId: victim.id, role: 'owner' }),
      },
    );
    expect(ownerAssign.status).toBe(201);

    const after = await env.app.request(`${BASE_URL}/api/orgs/${org.id}`, {
      headers: { cookie: attacker.cookie },
    });
    const afterJson = (await after.json()) as {
      membership: { role: string; permissions?: string[] };
    };
    expect(afterJson.membership.role).not.toBe('owner');
    expect(afterJson.membership.permissions ?? []).not.toContain('org.manage');
  });

  it('4. 组织资源按成员隔离，最后一位 Owner 不可被降级或移除', async () => {
    const env = createEnv();
    const owner = await createUser(env.identity, 'org_guard_owner');
    const outsider = await createUser(env.identity, 'org_guard_outsider');

    const orgRes = await env.app.request(`${BASE_URL}/api/orgs`, {
      method: 'POST',
      headers: sameOriginHeaders(owner.cookie),
      body: JSON.stringify({ name: 'Guarded Org' }),
    });
    const { org } = (await orgRes.json()) as { org: { id: string } };

    for (const url of [
      `/api/orgs/${org.id}`,
      `/api/orgs/${org.id}/roles`,
      `/api/orgs/${org.id}/members`,
      `/api/orgs/${org.id}/projects`,
    ]) {
      const res = await env.app.request(`${BASE_URL}${url}`, {
        headers: { cookie: outsider.cookie },
      });
      expect(res.status, `outsider GET ${url}`).toBe(403);
    }

    const demoteSoleOwner = await env.app.request(
      `${BASE_URL}/api/orgs/${org.id}/members/${owner.id}`,
      {
        method: 'PATCH',
        headers: sameOriginHeaders(owner.cookie),
        body: JSON.stringify({ role: 'member' }),
      },
    );
    expect(demoteSoleOwner.status).toBe(409);

    const removeSoleOwner = await env.app.request(
      `${BASE_URL}/api/orgs/${org.id}/members/${owner.id}`,
      {
        method: 'DELETE',
        headers: sameOriginHeaders(owner.cookie),
      },
    );
    expect(removeSoleOwner.status).toBe(409);
  });

  it('5. 客服会话 token 绑定访客、跨会话不可读、管理接口需运营权限且创建防刷', async () => {
    const env = createEnv();
    const user = await createUser(env.identity, 'support_sec_user');

    const create = await env.app.request(
      `${BASE_URL}/api/public/support/conversations`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'Visitor A', email: 'visitor@example.com' }),
      },
    );
    expect(create.status).toBe(201);
    const created = (await create.json()) as {
      conversation: Record<string, unknown>;
      token: string;
      messages: unknown[];
    };
    expect(created.token.length).toBeGreaterThanOrEqual(32);
    expect(created.conversation).not.toHaveProperty('visitor_token_hash');
    expect(created.conversation).not.toHaveProperty('tokenHash');
    const convId = String(created.conversation.id);

    const second = await env.app.request(
      `${BASE_URL}/api/public/support/conversations`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'Visitor B' }),
      },
    );
    const secondJson = (await second.json()) as { token: string; conversation: { id: string } };
    expect(secondJson.token).not.toBe(created.token);

    const noToken = await env.app.request(
      `${BASE_URL}/api/public/support/conversations/${convId}/messages`,
    );
    expect(noToken.status).toBe(404);

    const wrongToken = await env.app.request(
      `${BASE_URL}/api/public/support/conversations/${convId}/messages`,
      { headers: { 'x-support-token': secondJson.token } },
    );
    expect(wrongToken.status).toBe(404);

    const okRead = await env.app.request(
      `${BASE_URL}/api/public/support/conversations/${convId}/messages`,
      { headers: { 'x-support-token': created.token } },
    );
    expect(okRead.status).toBe(200);

    const crossPost = await env.app.request(
      `${BASE_URL}/api/public/support/conversations/${convId}/messages`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-support-token': secondJson.token,
        },
        body: JSON.stringify({ content: 'hijack' }),
      },
    );
    expect(crossPost.status).toBe(404);

    const tooLong = await env.app.request(
      `${BASE_URL}/api/public/support/conversations/${convId}/messages`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-support-token': created.token,
        },
        body: JSON.stringify({ content: 'x'.repeat(2001) }),
      },
    );
    expect(tooLong.status).toBe(400);

    const regularAdmin = await env.app.request(
      `${BASE_URL}/api/support/conversations/${convId}`,
      { headers: { cookie: user.cookie } },
    );
    expect(regularAdmin.status).toBe(403);

    const operatorView = await env.app.request(
      `${BASE_URL}/api/support/conversations/${convId}`,
      { headers: { cookie: adminCookie(env.identity) } },
    );
    expect(operatorView.status).toBe(200);
    const adminText = await operatorView.text();
    expect(adminText).not.toContain(created.token);
    expect(adminText).not.toContain('visitor_token_hash');

    // 同一 IP 10 分钟最多创建 10 个会话，第 11 个返回 429
    for (let i = 0; i < 8; i += 1) {
      const res = await env.app.request(
        `${BASE_URL}/api/public/support/conversations`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ name: `Spam ${i}` }),
        },
      );
      expect(res.status).toBe(201);
    }
    const eleventh = await env.app.request(
      `${BASE_URL}/api/public/support/conversations`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'Spam 11' }),
      },
    );
    expect(eleventh.status).toBe(429);
  });

  it('6. 媒体任务与资产严格按用户隔离，签名下载票据不可伪造且会过期', async () => {
    const env = createEnv(
      { envAdminPassword: 'test-admin-password-v018-m1' },
      { mediaRuntime: true },
    );
    const mediaRuntime = env.mediaRuntime!;
    const userA = await createUser(env.identity, 'media_sec_a');
    const userB = await createUser(env.identity, 'media_sec_b');

    const memberA = env.repo.createMember({
      name: 'Media Sec A Wallet',
      totalCostLimitCny: 50,
    });
    const keyA = env.repo.createApiKey({
      name: 'media-sec-a-key',
      memberId: memberA.id,
      ownerUserId: userA.id,
    });
    const channel = env.repo.createChannel({
      name: 'Media Sec Channel',
      providerPreset: 'new-api-relay',
      baseUrl: 'https://media-upstream.example.com',
      apiKey: 'upstream-secret',
      protocols: ['openai-images'],
      upstreamModel: 'flux-sec',
      modelPatterns: ['flux-sec'],
      enabled: true,
    });

    const png = Buffer.from(TINY_VALID_PNG_BASE64, 'base64');
    const stored = await mediaRuntime.store.putStream(Readable.from(png), {
      maxBytes: 1024 * 1024,
      keyPrefix: 'out',
    });

    const now = Date.now();
    const taskId = 'mtask_sec_a';
    const principalScope = `key:${keyA.id}`;
    env.db.raw
      .prepare(
        `INSERT INTO media_tasks (
          id, request_id, principal_scope, idempotency_hash, request_digest,
          owner_user_id, api_key_id, wallet_member_id, channel_id, profile_id,
          operation, delivery_mode, execution_strategy, raw_requested_model,
          resolved_model, status, profile_snapshot_json, auth_mode,
          created_at, updated_at, completed_at, next_run_at, deadline_at, hold_expires_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'image_generate', 'async',
          'async_over_sync', 'flux-sec', 'flux-sec', 'succeeded', '{}', 'four_tier_hold',
          ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        taskId,
        'req_sec_a',
        principalScope,
        'idem_sec_a',
        'digest_sec_a',
        userA.id,
        keyA.id,
        memberA.id,
        channel.id,
        'mp_sec',
        now,
        now,
        now,
        now,
        now + 3600_000,
        now + 3600_000,
      );

    const { asset } = mediaRuntime.mediaRepo.upsertAsset({
      id: 'masset_sec_a',
      taskId,
      ownerUserId: userA.id,
      apiKeyId: keyA.id,
      principalScope,
      role: 'output',
      seq: 0,
      objectKey: stored.objectKey,
      mimeType: 'image/png',
      bytes: stored.bytes,
      width: 1,
      height: 1,
      sha256: stored.sha256,
      visibility: 'published',
      expiresAt: now + 3600_000,
    });

    // 本人可通过会话下载，响应带安全头
    const ownDownload = await env.app.request(
      `${BASE_URL}/api/me/media/assets/${asset.id}`,
      { headers: { cookie: userA.cookie } },
    );
    expect(ownDownload.status).toBe(200);
    expect(ownDownload.headers.get('content-type')).toBe('image/png');
    expect(ownDownload.headers.get('x-content-type-options')).toBe('nosniff');
    expect(ownDownload.headers.get('referrer-policy')).toBe('no-referrer');
    expect(Buffer.from(await ownDownload.arrayBuffer()).equals(png)).toBe(true);

    // 其他登录用户与未登录用户均无法读取
    const otherDownload = await env.app.request(
      `${BASE_URL}/api/me/media/assets/${asset.id}`,
      { headers: { cookie: userB.cookie } },
    );
    expect(otherDownload.status).toBe(404);

    const anonymousDownload = await env.app.request(
      `${BASE_URL}/api/me/media/assets/${asset.id}`,
    );
    expect(anonymousDownload.status).toBe(401);

    // 任务详情同样按 owner 隔离
    const ownTask = await env.app.request(
      `${BASE_URL}/api/me/media/tasks/${taskId}`,
      { headers: { cookie: userA.cookie } },
    );
    expect(ownTask.status).toBe(200);
    const otherTask = await env.app.request(
      `${BASE_URL}/api/me/media/tasks/${taskId}`,
      { headers: { cookie: userB.cookie } },
    );
    expect(otherTask.status).toBe(404);

    // 签名票据：正确可用；改签名/改载荷、过期均拒绝
    const issued = issueMediaDownloadTicket({
      assetId: asset.id,
      taskId,
      principalScope,
      assetExpiresAt: now + 3600_000,
      secret: TEST_SECRET,
    });
    expect(issued.ok).toBe(true);
    if (!issued.ok) return;

    const ticketOk = await env.app.request(
      `${BASE_URL}${issued.ticket.relativePath}`,
    );
    expect(ticketOk.status).toBe(200);

    const [payload, sig] = issued.ticket.token.split('.') as [string, string];
    const flippedSig = `${sig.slice(0, -1)}${sig.endsWith('A') ? 'B' : 'A'}`;
    const tamperedSig = await env.app.request(
      `${BASE_URL}/media/t/${payload}.${flippedSig}`,
    );
    expect(tamperedSig.status).toBe(404);

    const forgedClaims = Buffer.from(
      JSON.stringify({
        v: 1,
        assetId: 'masset_other',
        taskId,
        principalScope,
        iat: now,
        exp: now + 60_000,
      }),
      'utf8',
    ).toString('base64url');
    const tamperedPayload = await env.app.request(
      `${BASE_URL}/media/t/${forgedClaims}.${sig}`,
    );
    expect(tamperedPayload.status).toBe(404);

    const expired = issueMediaDownloadTicket({
      assetId: asset.id,
      taskId,
      principalScope,
      assetExpiresAt: now + 3600_000,
      secret: TEST_SECRET,
      ttlMs: 1_000,
      now: now - 10_000,
    });
    expect(expired.ok).toBe(true);
    if (!expired.ok) return;
    const expiredRes = await env.app.request(
      `${BASE_URL}${expired.ticket.relativePath}`,
    );
    expect(expiredRes.status).toBe(410);
  });

  it('7. 渠道列表不回传上游 API Key 明文，数据库仅保存密文', async () => {
    const env = createEnv();
    const plaintextKey = 'sk-upstream-super-secret-value-123456';
    const ch = env.repo.createChannel({
      name: 'Masked Channel',
      providerPreset: 'openai-compatible',
      baseUrl: 'https://upstream.example.com/v1',
      apiKey: plaintextKey,
      protocols: ['openai-chat'],
      upstreamModel: 'gpt-4o-mini',
      modelPatterns: ['gpt-4o-mini'],
      enabled: true,
    });

    const list = await env.app.request(`${BASE_URL}/api/channels`, {
      headers: { cookie: adminCookie(env.identity) },
    });
    expect(list.status).toBe(200);
    const listText = await list.text();
    expect(listText).not.toContain(plaintextKey);
    const listJson = JSON.parse(listText) as {
      channels: Array<{ id: string; apiKey?: unknown; apiKeyMasked?: string }>;
    };
    const found = listJson.channels.find((c) => c.id === ch.id);
    expect(found).toBeDefined();
    expect(found?.apiKey).toBeUndefined();
    expect(found?.apiKeyMasked).toBeTruthy();
    expect(found?.apiKeyMasked).not.toBe(plaintextKey);

    const rawRow = env.db.raw
      .prepare('SELECT api_key_enc FROM channels WHERE id = ?')
      .get(ch.id) as { api_key_enc?: string };
    expect(rawRow.api_key_enc).toBeTruthy();
    expect(rawRow.api_key_enc).not.toContain(plaintextKey);
  });

  it('8. 出站 URL 基础防线：拒绝私网/元数据/凭据/非 HTTP 协议与绝对路径覆盖', () => {
    for (const bad of [
      'http://127.0.0.1:8080/v1',
      'http://localhost:8080/v1',
      'http://169.254.169.254/latest/meta-data',
      'http://[::1]:8080/v1',
      'http://[::ffff:127.0.0.1]/v1',
      'http://100.64.0.1/v1',
      'file:///etc/passwd',
      'gopher://example.com/',
      'https://user:pass@api.example.com/v1',
      'https://api.example.com/v1?redirect=http://127.0.0.1',
      'https://api.example.com/v1#frag',
    ]) {
      const res = validateUpstreamBaseUrl(bad, { allowPrivateNetwork: false });
      expect(res.ok, `expected reject: ${bad}`).toBe(false);
    }
    expect(
      validateUpstreamBaseUrl('https://api.example.com/v1', {
        allowPrivateNetwork: false,
      }).ok,
    ).toBe(true);
  });

  it('9. 图片校验拒绝 SVG/HTML 伪装、截断 PNG 与超限像素炸弹，只接受合法栅格图', () => {
    const svg = Buffer.from(
      '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>',
      'utf8',
    );
    expect(inspectImageBuffer(svg).ok).toBe(false);

    const fakePng = Buffer.from('<html><script>alert(1)</script></html>', 'utf8');
    expect(inspectImageBuffer(fakePng).ok).toBe(false);

    const validPng = Buffer.from(TINY_VALID_PNG_BASE64, 'base64');
    expect(inspectImageBuffer(validPng).ok).toBe(true);
    expect(inspectImageBuffer(validPng.subarray(0, validPng.byteLength - 8)).ok).toBe(
      false,
    );

    // 篡改 IHDR 宽高为 100000 x 100000（像素炸弹），应在解码前被尺寸上限拒绝
    const bomb = Buffer.from(validPng);
    bomb.writeUInt32BE(100_000, 16);
    bomb.writeUInt32BE(100_000, 20);
    expect(inspectImageBuffer(bomb).ok).toBe(false);
  });
});
