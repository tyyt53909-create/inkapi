import {
  clearTestLoopbackOrigins,
  registerTestLoopbackOrigin,
} from '../server/core/ssrf.js';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../server/app.js';
import { loadConfig } from '../server/config.js';
import { RuntimeState } from '../server/core/runtime-state.js';
import { IdentityRepository } from '../server/db/identity-repo.js';
import { MerchantPortalRepository } from '../server/db/merchant-portal-repo.js';
import { RedeemRepository } from '../server/db/redeem-repo.js';
import { FlashRepository } from '../server/db/repositories.js';
import {
  FlashDatabase,
  PLATFORM_MERCHANT_ID,
  sanitizeAnnouncementSettings,
} from '../server/db/sqlite.js';

const tempDirs: string[] = [];
const openServers: http.Server[] = [];
const openDbs: FlashDatabase[] = [];

function createTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flash-v015-m3-'));
  tempDirs.push(dir);
  return dir;
}

async function startMockServer(
  handler: (
    req: http.IncomingMessage,
    res: http.ServerResponse,
    bodyText: string,
  ) => void | Promise<void>,
  registerOrigin = true,
): Promise<{ baseUrl: string; server: http.Server }> {
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      void handler(req, res, Buffer.concat(chunks).toString('utf8'));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  openServers.push(server);
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('Bind failed');
  const origin = `http://127.0.0.1:${addr.port}`;
  if (registerOrigin) {
    registerTestLoopbackOrigin(origin);
  }
  return { baseUrl: origin, server };
}

afterEach(async () => {
  clearTestLoopbackOrigins();
  for (const srv of openServers.splice(0)) {
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
  for (const db of openDbs.splice(0)) {
    db.close();
  }
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('v0.15.0 M3 — System Announcements & Buyer Low-Balance Webhook Alerts', () => {
  it('exposes active announcements, hides expired ones, and blocks javascript: link XSS', async () => {
    const sanitizedXss = sanitizeAnnouncementSettings({
      enabled: true,
      level: 'warning',
      title: 'Test',
      content: 'Body',
      linkUrl: 'javascript:alert(1)',
    });
    expect(sanitizedXss.linkUrl).toBe('');

    const dataDir = createTempDir();
    const config = loadConfig({
      dataDir,
      secret: 'test-v015-m3-secret-0123456789abcdef',
      allowInProcessLoopback: true,
    });
    const db = new FlashDatabase(config.dbPath);
    openDbs.push(db);
    const repo = new FlashRepository(db, config.secret);
    const identity = new IdentityRepository(db);
    const app = createApp({
      config,
      db,
      repo,
      identity,
      startedAt: Date.now(),
    });

    // Reject javascript: link via PUT /api/settings
    const badPut = await app.request('http://localhost/api/settings', {
      method: 'PUT',
      headers: {
        'content-type': 'application/json',
        origin: 'http://localhost',
      },
      body: JSON.stringify({
        announcement: {
          enabled: true,
          level: 'info',
          title: 'Bad',
          content: 'XSS',
          linkUrl: 'javascript:alert(1)',
        },
      }),
    });
    expect(badPut.status).toBe(400);

    // Save active announcement
    const okPut = await app.request('http://localhost/api/settings', {
      method: 'PUT',
      headers: {
        'content-type': 'application/json',
        origin: 'http://localhost',
      },
      body: JSON.stringify({
        announcement: {
          enabled: true,
          level: 'highlight',
          title: 'Gemini 2.5 与 Rerank 已上线',
          content: '前往模型与试玩即可同屏对比测试。',
          linkUrl: 'https://example.com/changelog',
          linkLabel: '查看详情',
          expiresAt: Date.now() + 60_000,
        },
      }),
    });
    expect(okPut.status).toBe(200);

    const meActive = await app.request('http://localhost/api/me');
    expect(meActive.status).toBe(200);
    const meJson1 = (await meActive.json()) as {
      announcement: { id: string; title: string; level: string } | null;
    };
    expect(meJson1.announcement?.title).toBe('Gemini 2.5 与 Rerank 已上线');
    expect(meJson1.announcement?.level).toBe('highlight');
    const firstId = meJson1.announcement?.id;

    // Expired announcement auto-hides
    db.updateSystemSettings({
      announcement: {
        ...db.getSystemSettings().announcement,
        title: 'Updated Title',
        expiresAt: Date.now() - 1_000,
      },
    });
    expect(db.getSystemSettings().announcement.id).not.toBe(firstId);
    const meExpired = await app.request('http://localhost/api/me');
    const meJson2 = (await meExpired.json()) as { announcement: unknown };
    expect(meJson2.announcement).toBeNull();
  });

  it('enforces buyer webhook SSRF protection, masks secrets, fires on low balance with 24h cooldown, and resets after redeem', async () => {
    const receivedWebhooks: Array<Record<string, unknown>> = [];
    const hookServer = await startMockServer((_req, res, bodyText) => {
      receivedWebhooks.push(JSON.parse(bodyText || '{}') as Record<string, unknown>);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"ok":true}');
    }, true);

    const upstreamServer = await startMockServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          created: 1733000000,
          data: [{ url: 'https://cdn.example.com/1.png' }],
        }),
      );
    }, true);

    const dataDir = createTempDir();
    const config = loadConfig({
      dataDir,
      secret: 'test-v015-m3-buyer-0123456789abcdef',
      allowInProcessLoopback: false,
    });
    const db = new FlashDatabase(config.dbPath);
    openDbs.push(db);
    const repo = new FlashRepository(db, config.secret);
    const identity = new IdentityRepository(db);
    const redeem = new RedeemRepository(db);
    const merchantPortal = new MerchantPortalRepository(db, identity);
    const runtime = new RuntimeState(db);
    const app = createApp({
      config,
      db,
      repo,
      identity,
      redeem,
      merchantPortal,
      runtime,
      startedAt: Date.now(),
    });

    db.updateSystemSettings({
      modelPricing: [
        {
          pattern: '*flux*',
          label: 'FLUX',
          inputPerM: 0,
          cacheReadPerM: 0,
          outputPerM: 0,
          perRequestCny: 0.50,
          offPeakDiscount: false,
        },
        ...db.getSystemSettings().modelPricing,
      ],
    });

    repo.createChannel({
      name: 'Flux Channel',
      providerPreset: 'siliconflow',
      baseUrl: `${upstreamServer.baseUrl}/v1`,
      apiKey: 'sk-flux',
      upstreamModel: '*',
      protocols: ['openai-images'],
      ownerMerchantId: PLATFORM_MERCHANT_ID,
      sourceType: 'official_payg',
      visibility: 'public',
    });

    const wallet = repo.createMember({
      name: 'Bob Wallet',
      totalCostLimitCny: 1.50, // 150 credits
      enforceTotalCostLimit: true,
    });
    const bob = await identity.createUser({
      username: 'bob_buyer',
      password: 'Password123!',
      role: 'user',
      walletMemberId: wallet.id,
    });
    const session = identity.createSession({ userId: bob.id });
    const cookieHeader = `flash_studio_session=${session.rawToken}`;

    // 1. SSRF checks: private / metadata / unregistered loopback URLs MUST be blocked with 400
    for (const forbiddenUrl of [
      'http://169.254.169.254/latest/meta-data/',
      'http://10.0.0.8:8080/hook',
      'http://127.0.0.1:65531/unregistered',
    ]) {
      const ssrfResp = await app.request('http://localhost/api/me/alerts', {
        method: 'PATCH',
        headers: {
          cookie: cookieHeader,
          'content-type': 'application/json',
          origin: 'http://localhost',
        },
        body: JSON.stringify({
          lowBalanceEnabled: true,
          lowBalanceThresholdCredits: 120,
          webhookEnabled: true,
          webhookProvider: 'feishu',
          webhookUrl: forbiddenUrl,
        }),
      });
      expect(ssrfResp.status).toBe(400);
    }

    // 2. Valid webhook saves & masks secret token in API response
    const secretUrl = `${hookServer.baseUrl}/open-apis/bot/v2/hook/super-secret-token-9876?sign=hidden`;
    const saveResp = await app.request('http://localhost/api/me/alerts', {
      method: 'PATCH',
      headers: {
        cookie: cookieHeader,
        'content-type': 'application/json',
        origin: 'http://localhost',
      },
      body: JSON.stringify({
        lowBalanceEnabled: true,
        lowBalanceThresholdCredits: 120,
        webhookEnabled: true,
        webhookProvider: 'feishu',
        webhookUrl: secretUrl,
      }),
    });
    expect(saveResp.status).toBe(200);
    const savedJson = (await saveResp.json()) as {
      alerts: {
        hasWebhookUrl: boolean;
        maskedWebhookUrl: string;
        isCurrentlyLowBalance: boolean;
      };
    };
    expect(savedJson.alerts.hasWebhookUrl).toBe(true);
    expect(savedJson.alerts.maskedWebhookUrl).toContain('...9876');
    expect(savedJson.alerts.maskedWebhookUrl).not.toContain('super-secret');
    expect(savedJson.alerts.maskedWebhookUrl).not.toContain('hidden');
    expect(savedJson.alerts.isCurrentlyLowBalance).toBe(false);

    const { plaintextKey } = repo.createApiKey({
      name: 'Bob Key',
      memberId: wallet.id,
      ownerUserId: bob.id,
    });

    // 3. First charge (0.50 CNY = 50 credits -> remaining 100 <= 120) triggers webhook #1
    const img1 = await app.request('http://localhost/v1/images/generations', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${plaintextKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ model: 'flux-schnell', prompt: 'mountain', n: 1 }),
    });
    expect(img1.status).toBe(200);
    await new Promise((r) => setTimeout(r, 80));
    expect(receivedWebhooks).toHaveLength(1);

    // 4. Second charge within 24h (remaining 50 <= 120) is suppressed by 24h cooldown
    const img2 = await app.request('http://localhost/v1/images/generations', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${plaintextKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ model: 'flux-schnell', prompt: 'river', n: 1 }),
    });
    expect(img2.status).toBe(200);
    await new Promise((r) => setTimeout(r, 80));
    expect(receivedWebhooks).toHaveLength(1);

    // 5. Buyer redeems 1.00 CNY (100 credits -> remaining 150 > 120), resetting cooldown; next charge drops to 100 <= 120 and fires webhook #2!
    const createdCodes = redeem.createCodes({
      kind: 'credits',
      creditCny: 1.0,
      count: 1,
      maxUses: 1,
      note: 'reload',
    });
    const redeemResp = await app.request('http://localhost/api/me/redeem', {
      method: 'POST',
      headers: {
        cookie: cookieHeader,
        'content-type': 'application/json',
        origin: 'http://localhost',
      },
      body: JSON.stringify({ code: createdCodes[0]!.code }),
    });
    expect(redeemResp.status).toBe(200);

    const img3 = await app.request('http://localhost/v1/images/generations', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${plaintextKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ model: 'flux-schnell', prompt: 'forest', n: 1 }),
    });
    expect(img3.status).toBe(200);
    await new Promise((r) => setTimeout(r, 80));
    expect(receivedWebhooks).toHaveLength(2);

    // 6. POST /api/me/alerts/test rate-limits after 3 calls/min
    for (let i = 0; i < 3; i += 1) {
      const tResp = await app.request('http://localhost/api/me/alerts/test', {
        method: 'POST',
        headers: {
          cookie: cookieHeader,
          'content-type': 'application/json',
          origin: 'http://localhost',
        },
        body: '{}',
      });
      expect(tResp.status).toBe(200);
    }
    const fourthResp = await app.request('http://localhost/api/me/alerts/test', {
      method: 'POST',
      headers: {
        cookie: cookieHeader,
        'content-type': 'application/json',
        origin: 'http://localhost',
      },
      body: '{}',
    });
    expect(fourthResp.status).toBe(429);
  });
});
