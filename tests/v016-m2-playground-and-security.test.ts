import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../server/app.js';
import { loadConfig } from '../server/config.js';
import {
  DEFAULT_MODEL_PRICING,
  MAINSTREAM_RELAY_PRICING_PRESETS,
} from '../server/core/pricing.js';
import { RuntimeState } from '../server/core/runtime-state.js';
import {
  clearTestLoopbackOrigins,
  registerTestLoopbackOrigin,
} from '../server/core/ssrf.js';
import { IdentityRepository } from '../server/db/identity-repo.js';
import { MerchantPortalRepository } from '../server/db/merchant-portal-repo.js';
import { FlashRepository } from '../server/db/repositories.js';
import { FlashDatabase, PLATFORM_MERCHANT_ID } from '../server/db/sqlite.js';

const tempDirs: string[] = [];
const openDbs: FlashDatabase[] = [];
const openServers: http.Server[] = [];

afterEach(async () => {
  clearTestLoopbackOrigins();
  for (const srv of openServers.splice(0)) {
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
  for (const db of openDbs.splice(0)) {
    try {
      db.close();
    } catch {
      // ignore
    }
  }
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

async function startMockUpstream(
  handler: (
    req: http.IncomingMessage,
    res: http.ServerResponse,
    bodyText: string,
  ) => void,
): Promise<{ baseUrl: string }> {
  const srv = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () =>
      handler(req, res, Buffer.concat(chunks).toString('utf8')),
    );
  });
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
  openServers.push(srv);
  const addr = srv.address();
  if (!addr || typeof addr === 'string') throw new Error('bind failed');
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  registerTestLoopbackOrigin(baseUrl);
  return { baseUrl };
}

function extractCookie(resp: Response): string {
  const raw = resp.headers.get('set-cookie') ?? '';
  const match = raw.match(/flash_studio_session=[^;]+/);
  return match ? match[0] : '';
}

function assertLedgerZeroSum(db: FlashDatabase) {
  const row = db.raw
    .prepare(
      'SELECT COALESCE(SUM(ROUND(amount_cny * 1000000)), 0) AS sum_micro FROM ledger_entries',
    )
    .get() as { sum_micro: number };
  expect(Object.is(row.sum_micro, -0) ? 0 : row.sum_micro).toBe(0);
}

describe('v0.16.0 M2: Multimodal Browser Playground, Security Audit & Self-Service Sessions', () => {
  it('1. POST /api/me/playground/images & /rerank enforce key ownership, strip private channel headers, and settle zero-sum micro-CNY', async () => {
    const upstream = await startMockUpstream((req, res, bodyText) => {
      const body = JSON.parse(bodyText || '{}') as { n?: number };
      if (req.url === '/v1/images/generations') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            created: 1733000000,
            data: Array.from({ length: body.n ?? 1 }, (_, idx) => ({
              url: `https://cdn.example.com/img-${idx}.png`,
            })),
          }),
        );
        return;
      }
      if (req.url === '/v1/rerank') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            id: 'rr_1',
            results: [
              { index: 1, relevance_score: 0.96 },
              { index: 0, relevance_score: 0.28 },
            ],
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flash-v016-m2-'));
    tempDirs.push(dir);
    const dbPath = path.join(dir, 'm2.sqlite');
    const db = new FlashDatabase(dbPath);
    openDbs.push(db);
    db.updateSystemSettings({
      modelPricing: [
        ...MAINSTREAM_RELAY_PRICING_PRESETS,
        ...DEFAULT_MODEL_PRICING,
      ],
    });

    const config = loadConfig({
      dataDir: dir,
      dbPath,
      secret: 'v016-m2-secret-0123456789abcdef',
      envAdminPassword: 'OperatorPassword123!',
    });
    const repo = new FlashRepository(db, config.secret);
    const identity = new IdentityRepository(db);
    const merchantPortal = new MerchantPortalRepository(db, identity);
    const runtime = new RuntimeState(db);
    const app = createApp({
      config,
      db,
      repo,
      identity,
      runtime,
      merchantPortal,
      startedAt: Date.now(),
    });

    repo.createChannel({
      name: 'SECRET_INTERNAL_MM_CHANNEL',
      providerPreset: 'siliconflow',
      baseUrl: `${upstream.baseUrl}/v1`,
      apiKey: 'sk-mm-secret',
      upstreamModel: '*',
      modelPatterns: ['dall-e-3', 'bge-reranker-v2-m3'],
      protocols: ['openai-images', 'openai-rerank'],
      ownerMerchantId: PLATFORM_MERCHANT_ID,
      visibility: 'public',
    });

    const aliceWallet = repo.createMember({
      name: 'Alice Wallet',
      totalCostLimitCny: 5,
      enforceTotalCostLimit: true,
    });
    const alice = await identity.createUser({
      username: 'alice_m2',
      password: 'BuyerPassword123!',
      role: 'user',
      walletMemberId: aliceWallet.id,
    });
    const bob = await identity.createUser({
      username: 'bob_m2',
      password: 'BuyerPassword123!',
      role: 'user',
    });

    const { record: aliceKey } = repo.createApiKey({
      name: 'Alice Key',
      memberId: aliceWallet.id,
      ownerUserId: alice.id,
    });
    const { record: bobKey } = repo.createApiKey({
      name: 'Bob Key',
      memberId: aliceWallet.id,
      ownerUserId: bob.id,
    });

    const { rawToken: aliceTok } = identity.createSession({ userId: alice.id });
    const aliceHeaders = {
      Cookie: `flash_studio_session=${aliceTok}`,
      'content-type': 'application/json',
      host: 'localhost:3456',
      origin: 'http://localhost:3456',
    };

    // Cross-user keyId rejected with 404
    const crossKeyRes = await app.request(
      'http://localhost:3456/api/me/playground/images',
      {
        method: 'POST',
        headers: aliceHeaders,
        body: JSON.stringify({
          keyId: bobKey.id,
          model: 'dall-e-3',
          prompt: 'minimal cube',
        }),
      },
    );
    expect(crossKeyRes.status).toBe(404);

    // Valid image playground call (n=2 -> 0.56 CNY)
    const imgRes = await app.request(
      'http://localhost:3456/api/me/playground/images',
      {
        method: 'POST',
        headers: aliceHeaders,
        body: JSON.stringify({
          keyId: aliceKey.id,
          model: 'dall-e-3',
          prompt: 'minimalist architectural light',
          n: 2,
          size: '1024x1024',
        }),
      },
    );
    expect(imgRes.status).toBe(200);
    expect(imgRes.headers.get('x-flash-studio-channel')).toBeNull();
    const imgJson = (await imgRes.json()) as {
      data: Array<{ url: string }>;
    };
    expect(imgJson.data).toHaveLength(2);
    expect(repo.getMemberById(aliceWallet.id)!.usedCostCny).toBe(0.56);

    // Valid rerank playground call
    const rrRes = await app.request(
      'http://localhost:3456/api/me/playground/rerank',
      {
        method: 'POST',
        headers: aliceHeaders,
        body: JSON.stringify({
          keyId: aliceKey.id,
          model: 'bge-reranker-v2-m3',
          query: '微元零和账本',
          documents: ['天气预报查询', '复式记账保证每一分扣款严格零和'],
          topN: 2,
        }),
      },
    );
    expect(rrRes.status).toBe(200);
    expect(rrRes.headers.get('x-flash-studio-channel')).toBeNull();
    const rrJson = (await rrRes.json()) as {
      results: Array<{ index: number; relevance_score: number }>;
      usage: { prompt_tokens: number };
    };
    expect(rrJson.results[0]?.index).toBe(1);
    expect(rrJson.usage.prompt_tokens).toBeGreaterThan(5);
    assertLedgerZeroSum(db);
  });

  it('2. records secret-free security audit events, exports BOM CSV safely, and enforces strict self-service session isolation', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flash-v016-sec-'));
    tempDirs.push(dir);
    const dbPath = path.join(dir, 'sec.sqlite');
    const db = new FlashDatabase(dbPath);
    openDbs.push(db);
    const config = loadConfig({
      dataDir: dir,
      dbPath,
      secret: 'v016-sec-secret-0123456789abcdef',
      envAdminPassword: 'OperatorPassword123!',
    });
    const repo = new FlashRepository(db, config.secret);
    const identity = new IdentityRepository(db);
    const runtime = new RuntimeState(db);
    const app = createApp({
      config,
      db,
      repo,
      identity,
      runtime,
      startedAt: Date.now(),
    });

    // Operator logs in via /api/auth/login -> records operator_login
    const opLoginRes = await app.request(
      'http://localhost:3456/api/auth/login',
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          host: 'localhost:3456',
          origin: 'http://localhost:3456',
          'user-agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) Chrome/130.0.0.0',
        },
        body: JSON.stringify({
          username: 'admin',
          password: 'OperatorPassword123!',
        }),
      },
    );
    expect(opLoginRes.status).toBe(200);
    const opCookie = extractCookie(opLoginRes);
    const opHeaders = {
      Cookie: opCookie,
      'content-type': 'application/json',
      host: 'localhost:3456',
      origin: 'http://localhost:3456',
    };

    // Create buyer with 2 active sessions on different devices
    const buyer = await identity.createUser({
      username: 'alice_sec',
      password: 'BuyerPassword123!',
      role: 'user',
    });
    const s1 = identity.createSession({
      userId: buyer.id,
      ip: '203.0.113.10',
      userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X) Safari/605.1.15',
    });
    const s2 = identity.createSession({
      userId: buyer.id,
      ip: '198.51.100.22',
      userAgent: 'Mozilla/5.0 (Windows NT 10.0) Firefox/132.0',
    });

    const buyerHeaders = {
      Cookie: `flash_studio_session=${s1.rawToken}`,
      'content-type': 'application/json',
      host: 'localhost:3456',
      origin: 'http://localhost:3456',
    };

    // Buyer CANNOT access /api/security-audit -> 403
    const forbiddenAudit = await app.request(
      'http://localhost:3456/api/security-audit',
      { headers: buyerHeaders },
    );
    expect(forbiddenAudit.status).toBe(403);

    // Buyer lists own active sessions -> sees 2 sessions, s1 isCurrent=true, zero tokenHash leaked
    const listSess = await app.request(
      'http://localhost:3456/api/me/sessions',
      { headers: buyerHeaders },
    );
    expect(listSess.status).toBe(200);
    const sessText = await listSess.text();
    expect(sessText).not.toContain('tokenHash');
    expect(sessText).not.toContain(s1.rawToken);
    const sessBody = JSON.parse(sessText) as {
      sessions: Array<{
        id: string;
        deviceLabel: string;
        isCurrent: boolean;
      }>;
    };
    expect(sessBody.sessions).toHaveLength(2);
    expect(
      sessBody.sessions.find((x) => x.id === s1.session.id)?.isCurrent,
    ).toBe(true);
    expect(
      sessBody.sessions.find((x) => x.id === s1.session.id)?.deviceLabel,
    ).toBe('Safari · macOS');

    // Buyer cannot delete admin's session (IDOR blocked -> 404)
    const adminUser = identity.getUserByUsername('admin')!;
    const adminSessions = identity.listSessionsByUser(adminUser.id, {
      activeOnly: true,
    });
    expect(adminSessions.length).toBeGreaterThan(0);
    const idorDel = await app.request(
      `http://localhost:3456/api/me/sessions/${adminSessions[0]!.id}`,
      { method: 'DELETE', headers: buyerHeaders },
    );
    expect(idorDel.status).toBe(404);

    // Buyer revokes other sessions -> s2 revoked, s1 stays active!
    const revOthers = await app.request(
      'http://localhost:3456/api/me/sessions/revoke-others',
      { method: 'POST', headers: buyerHeaders, body: '{}' },
    );
    expect(revOthers.status).toBe(200);
    expect(((await revOthers.json()) as { revokedCount: number }).revokedCount).toBe(1);
    expect(identity.getSessionByToken(s2.rawToken)).toBeUndefined();
    expect(identity.getSessionByToken(s1.rawToken)).toBeDefined();

    // Operator resets buyer password (must NOT leak SecretNewPass999! in audit log!) + formula injection test
    await app.request(
      `http://localhost:3456/api/users/${buyer.id}/reset-password`,
      {
        method: 'POST',
        headers: opHeaders,
        body: JSON.stringify({ newPassword: 'SecretNewPass999!' }),
      },
    );
    db.recordSecurityAudit({
      actorUserId: adminUser.id,
      action: '=CMD()',
      targetType: 'test',
      targetId: '+danger',
      details: { note: 'formula-check' },
    });

    const auditList = await app.request(
      'http://localhost:3456/api/security-audit?limit=20',
      { headers: opHeaders },
    );
    expect(auditList.status).toBe(200);
    const auditRawText = await auditList.text();
    expect(auditRawText).not.toContain('SecretNewPass999!');
    expect(auditRawText).not.toContain('OperatorPassword123!');
    expect(auditRawText).toContain('operator_login');
    expect(auditRawText).toContain('user_password_reset');
    expect(auditRawText).toContain('user_other_sessions_revoked');

    const csvRes = await app.request(
      'http://localhost:3456/api/security-audit/export?format=csv',
      { headers: opHeaders },
    );
    expect(csvRes.status).toBe(200);
    const csvBuf = Buffer.from(await csvRes.arrayBuffer());
    // UTF-8 BOM check (EF BB BF)
    expect(csvBuf[0]).toBe(0xef);
    expect(csvBuf[1]).toBe(0xbb);
    expect(csvBuf[2]).toBe(0xbf);
    const csvStr = csvBuf.toString('utf8');
    expect(csvStr).toContain("'=CMD()");
    expect(csvStr).toContain("'+danger");
  });
});
