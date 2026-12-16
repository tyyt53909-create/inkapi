import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../server/app.js';
import { loadConfig } from '../server/config.js';
import { RuntimeState } from '../server/core/runtime-state.js';
import {
  clearTestLoopbackOrigins,
  registerTestLoopbackOrigin,
} from '../server/core/ssrf.js';
import { validateHealthProbePath } from '../server/core/upstream.js';
import { IdentityRepository } from '../server/db/identity-repo.js';
import { MerchantPortalRepository } from '../server/db/merchant-portal-repo.js';
import { FlashRepository } from '../server/db/repositories.js';
import { FlashDatabase, PLATFORM_MERCHANT_ID } from '../server/db/sqlite.js';
import { buildMagpieSnapshotPayload } from '../server/routes/stats/magpie-snapshot.js';
import {
  normalizeSafeExternalHttpUrl,
  resolveSafeGeneratedImageSrc,
} from '../web/src/api/v016-types';
import { validateHealthProbeFields } from '../web/src/components/channel-modal/channel-modal-submit';
import { isNonChatCatalogItem } from '../web/src/components/user-workspace/UserModelsAndPlaygroundTab';

const tempDirs: string[] = [];
const openDbs: FlashDatabase[] = [];
const openServers: http.Server[] = [];

afterEach(async () => {
  clearTestLoopbackOrigins();
  await Promise.all(
    openServers.splice(0).map(
      (srv) =>
        new Promise<void>((resolve) => {
          srv.close(() => resolve());
        }),
    ),
  );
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

function extractCookie(res: Response): string {
  const raw = res.headers.get('set-cookie') ?? '';
  return raw.split(';')[0] ?? '';
}

function assertLedgerZeroSum(db: FlashDatabase): void {
  const row = db.raw
    .prepare(
      'SELECT COALESCE(SUM(ROUND(amount_cny * 1000000)), 0) AS sum_micro FROM ledger_entries',
    )
    .get() as { sum_micro: number };
  expect(Number(row.sum_micro)).toBe(0);
}

describe('v0.16.0 Adversarial Security, Consistency & Boundary Hardening Suite', () => {
  it('1. enforces CSP https: img-src, blocks private/loopback image beacons, and preserves chat actions on multi-protocol catalog items', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flash-v016-aud1-'));
    tempDirs.push(dir);
    const dbPath = path.join(dir, 'aud1.sqlite');
    const db = new FlashDatabase(dbPath);
    openDbs.push(db);
    const config = loadConfig({
      dataDir: dir,
      dbPath,
      secret: 'v016-aud1-secret-0123456789abcdef',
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

    const healthRes = await app.request('http://localhost:3456/health');
    const csp = healthRes.headers.get('content-security-policy') ?? '';
    expect(csp).toContain("img-src 'self' data: blob: https:;");

    // Block plaintext http:// and private/loopback https:// beacons
    expect(
      resolveSafeGeneratedImageSrc({ url: 'http://127.0.0.1:8080/beacon.png' }),
    ).toBeNull();
    expect(
      resolveSafeGeneratedImageSrc({ url: 'https://127.0.0.1/beacon.png' }),
    ).toBeNull();
    expect(
      resolveSafeGeneratedImageSrc({ url: 'https://192.168.1.50/beacon.png' }),
    ).toBeNull();
    expect(
      resolveSafeGeneratedImageSrc({ url: 'https://localhost/beacon.png' }),
    ).toBeNull();
    expect(
      resolveSafeGeneratedImageSrc({ url: 'https://[::1]/beacon.png' }),
    ).toBeNull();
    expect(
      normalizeSafeExternalHttpUrl('  https://cdn.example.com/ok.png  '),
    ).toBe('https://cdn.example.com/ok.png');

    // Multi-protocol channel item (chat + images + rerank) is NOT treated as pure non-chat
    expect(
      isNonChatCatalogItem({
        protocols: ['openai-chat', 'openai-images', 'openai-rerank'],
      }),
    ).toBe(false);
    expect(
      isNonChatCatalogItem({
        protocols: ['openai-images'],
      }),
    ).toBe(true);
    expect(
      isNonChatCatalogItem({
        protocols: ['openai-rerank'],
      }),
    ).toBe(true);
  });

  it('2. aligns multi-image request_units (n=4) cost across Overview, Trends, Hourly, Magpie Snapshot, and CSV Log Export', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flash-v016-aud2-'));
    tempDirs.push(dir);
    const dbPath = path.join(dir, 'aud2.sqlite');
    const db = new FlashDatabase(dbPath);
    openDbs.push(db);
    const config = loadConfig({
      dataDir: dir,
      dbPath,
      secret: 'v016-aud2-secret-0123456789abcdef',
      envAdminPassword: 'AdminPassword123!',
    });
    const repo = new FlashRepository(db, config.secret);
    const identity = new IdentityRepository(db);
    const runtime = new RuntimeState(db);

    db.updateSystemSettings({
      modelPricing: [
        {
          pattern: 'dall-e-3',
          label: 'DALL-E 3',
          inputPerM: 0,
          cacheReadPerM: 0,
          outputPerM: 0,
          perRequestCny: 0.28,
          offPeakDiscount: false,
        },
      ],
    });

    const ch = repo.createChannel({
      name: 'Image-Payg',
      providerPreset: 'custom',
      baseUrl: 'https://images.example.com/v1',
      apiKey: 'sk-img',
      upstreamModel: 'dall-e-3',
      protocols: ['openai-images'],
      sourceType: 'official_payg',
      ownerMerchantId: PLATFORM_MERCHANT_ID,
      enabled: true,
    });

    // Peak timestamp (Beijing 10:00 today, guaranteed peak 08:30–00:30)
    const nowMs = Date.now();
    const bjNowDayStart =
      Math.floor((nowMs + 8 * 3_600_000) / 86_400_000) * 86_400_000 -
      8 * 3_600_000;
    const peakTodayMs = bjNowDayStart + 10 * 3_600_000;

    repo.insertRequestLog({
      createdAt: peakTodayMs,
      apiKeyId: null,
      channelId: ch.id,
      clientProtocol: 'openai-images',
      upstreamProtocol: 'openai-images',
      translated: false,
      requestModel: 'dall-e-3',
      upstreamModel: 'dall-e-3',
      stream: false,
      statusCode: 200,
      outcome: 'success',
      attempts: 1,
      stickyHit: false,
      ttftMs: 500,
      durationMs: 1200,
      inputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 0,
      requestUnits: 4,
      costCny: 1.12,
      errorSummary: '',
    });

    const app = createApp({
      config,
      db,
      repo,
      identity,
      runtime,
      startedAt: peakTodayMs,
    });
    const loginRes = await app.request('http://localhost:3456/api/auth/login', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        host: 'localhost:3456',
        origin: 'http://localhost:3456',
      },
      body: JSON.stringify({ username: 'admin', password: 'AdminPassword123!' }),
    });
    const opHeaders = {
      Cookie: extractCookie(loginRes),
      host: 'localhost:3456',
      origin: 'http://localhost:3456',
    };

    const overviewRes = await app.request(
      'http://localhost:3456/api/stats/overview',
      { headers: opHeaders },
    );
    const overviewJson = (await overviewRes.json()) as {
      savings: { today: { baselineCostCny: number } };
    };
    expect(overviewJson.savings.today.baselineCostCny).toBeCloseTo(1.12, 4);

    const trendsRes = await app.request(
      'http://localhost:3456/api/stats/trends?days=7',
      { headers: opHeaders },
    );
    const trendsJson = (await trendsRes.json()) as {
      totals: { baselineCostCny: number };
      byChannel: Array<{ channelId: string; requests: number }>;
    };
    expect(trendsJson.totals.baselineCostCny).toBeCloseTo(1.12, 4);
    expect(trendsJson.byChannel[0]?.channelId).toBe(ch.id);
    expect(trendsJson.byChannel[0]?.requests).toBe(1);

    const hourlyRes = await app.request(
      'http://localhost:3456/api/stats/hourly?hours=24',
      { headers: opHeaders },
    );
    const hourlyJson = (await hourlyRes.json()) as {
      hours: number;
      points: Array<{ requests: number; baselineCostCny: number }>;
    };
    expect(hourlyJson.hours).toBe(24);
    const nonZeroHour = hourlyJson.points.find((p) => p.requests > 0);
    expect(nonZeroHour?.baselineCostCny).toBeCloseTo(1.12, 4);

    const snap = buildMagpieSnapshotPayload(db, repo, runtime, peakTodayMs + 1000);
    expect(snap.savings.today.baselineCostCny).toBeCloseTo(1.12, 4);

    const exportCsv = await (
      await app.request('http://localhost:3456/api/logs/export.csv', {
        headers: opHeaders,
      })
    ).text();
    expect(exportCsv).toContain('1.12');
  });

  it('3. enforces custom probe on single-channel /test while preventing quarantined self-unban, blocks /%2e%2e traversal & dryRun bad imports, and hardens audit CSV + loopback sessions', async () => {
    let pingHits = 0;
    let chatHits = 0;
    const srv = http.createServer((req, res) => {
      if (req.url === '/custom-ping' && req.method === 'GET') {
        pingHits += 1;
        res.writeHead(204);
        res.end();
        return;
      }
      if (req.url === '/v1/chat/completions' && req.method === 'POST') {
        chatHits += 1;
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'model broken' } }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
    openServers.push(srv);
    const port = (srv.address() as AddressInfo).port;
    const baseUrl = `http://127.0.0.1:${port}/v1`;
    registerTestLoopbackOrigin(baseUrl);

    // Percent-encoded .. and @/# rejected on both backend and frontend
    expect(validateHealthProbePath('/%2e%2e/admin').ok).toBe(false);
    expect(validateHealthProbePath('/%ZZ').ok).toBe(false);
    expect(validateHealthProbeFields('/%2e%2e/admin', '200')).toContain(
      '同源相对路径',
    );
    expect(validateHealthProbeFields('/health#frag', '200')).toContain(
      '同源相对路径',
    );
    expect(validateHealthProbeFields('/health@evil', '200')).toContain(
      '同源相对路径',
    );

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flash-v016-aud3-'));
    tempDirs.push(dir);
    const dbPath = path.join(dir, 'aud3.sqlite');
    const db = new FlashDatabase(dbPath);
    openDbs.push(db);
    const config = loadConfig({
      dataDir: dir,
      dbPath,
      secret: 'v016-aud3-secret-0123456789abcdef',
      allowInProcessLoopback: true,
    });
    const repo = new FlashRepository(db, config.secret);
    const identity = new IdentityRepository(db);
    const portalRepo = new MerchantPortalRepository(db, identity);
    const runtime = new RuntimeState(db);
    const app = createApp({
      config,
      db,
      repo,
      identity,
      merchantPortal: portalRepo,
      runtime,
      startedAt: Date.now(),
    });

    const ch = repo.createChannel({
      name: 'Custom-Probe-Test',
      providerPreset: 'custom',
      baseUrl,
      apiKey: 'sk-test',
      upstreamModel: 'qwen-test',
      protocols: ['openai-chat'],
      sourceType: 'official_payg',
      ownerMerchantId: PLATFORM_MERCHANT_ID,
      healthProbePath: '/custom-ping',
      healthProbeExpectedStatus: '204',
      enabled: true,
    });

    // Healthy channel manual /test hits /custom-ping (204 -> ok: true) without hitting /v1/chat/completions
    const testHealthy = await app.request(
      `http://localhost:3456/api/channels/${ch.id}/test`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          host: 'localhost:3456',
          origin: 'http://localhost:3456',
        },
        body: '{}',
      },
    );
    expect(testHealthy.status).toBe(200);
    expect(((await testHealthy.json()) as { ok: boolean }).ok).toBe(true);
    expect(pingHits).toBe(1);
    expect(chatHits).toBe(0);

    // Quarantined channel MUST run real inference (cannot bypass quarantine via /custom-ping!)
    repo.quarantineChannel(ch.id, 'suspected fake model');
    const testQuarantined = await app.request(
      `http://localhost:3456/api/channels/${ch.id}/test`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          host: 'localhost:3456',
          origin: 'http://localhost:3456',
        },
        body: '{}',
      },
    );
    expect(((await testQuarantined.json()) as { ok: boolean }).ok).toBe(false);
    expect(chatHits).toBe(1);
    expect(repo.getChannelById(ch.id)?.healthStatus).toBe('quarantined');

    // dryRun import rejects invalid healthProbePath with 400 immediately
    const badDryRun = await app.request(
      'http://localhost:3456/api/settings/import',
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          host: 'localhost:3456',
          origin: 'http://localhost:3456',
        },
        body: JSON.stringify({
          mode: 'merge',
          dryRun: true,
          bundle: {
            schemaVersion: 4,
            channels: [
              {
                name: 'BadProbeImport',
                baseUrl: 'https://api.example.com/v1',
                upstreamModel: 'gpt-4o-mini',
                protocols: ['openai-chat'],
                healthProbePath: 'http://169.254.169.254/latest/meta-data',
              },
            ],
          },
        }),
      },
    );
    expect(badDryRun.status).toBe(400);

    // Loopback bypass mode can revoke other active sessions on admin without 400!
    const adminUser = identity.getUserByUsername('admin')!;
    const otherSess = identity.createSession({
      userId: adminUser.id,
      ip: '198.51.100.88',
      userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Safari/605.1',
    });
    const revLoopback = await app.request(
      'http://localhost:3456/api/me/sessions/revoke-others',
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          host: 'localhost:3456',
          origin: 'http://localhost:3456',
        },
        body: '{}',
      },
    );
    expect(revLoopback.status).toBe(200);
    expect(
      ((await revLoopback.json()) as { revokedCount: number }).revokedCount,
    ).toBe(1);
    expect(identity.getSessionByToken(otherSess.rawToken)).toBeUndefined();

    // Merchant application approval writes merchant_application_approved & CSV escapes leading-space/newline formulas
    db.updateSystemSettings({
      merchantOnboarding: 'approval',
      featureFlags: {
        ...db.getSystemSettings().featureFlags,
        merchantSelfService: true,
      },
    });
    const applicant = await identity.createUser({
      username: 'mch_applicant',
      password: 'Password123!',
      role: 'user',
    });
    const appRec = portalRepo.submitApplication({
      userId: applicant.id,
      proposedName: '极光算力铺',
      contactInfo: 'aurora@example.com',
      pitch: '提供稳定推理节点',
    });
    const approveRes = await app.request(
      `http://localhost:3456/api/merchant-applications/${appRec.application.id}/approve`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          host: 'localhost:3456',
          origin: 'http://localhost:3456',
        },
        body: JSON.stringify({ requiredDepositCny: 0 }),
      },
    );
    expect(approveRes.status).toBe(200);

    db.recordSecurityAudit({
      actorUserId: adminUser.id,
      action: '  =2+2',
      targetType: 'session',
      targetId: '\n=HYPERLINK("http://evil")',
      details: {},
    });

    const filteredAudit = await (
      await app.request(
        'http://localhost:3456/api/security-audit?targetType=merchant,merchant_application',
        { headers: { host: 'localhost:3456' } },
      )
    ).json();
    expect(JSON.stringify(filteredAudit)).toContain(
      'merchant_application_approved',
    );

    const csvText = await (
      await app.request(
        'http://localhost:3456/api/security-audit/export?format=csv',
        { headers: { host: 'localhost:3456' } },
      )
    ).text();
    expect(csvText).toContain("'  =2+2");
    expect(csvText).toContain('"\'\n=HYPERLINK(""http://evil"")"');

    assertLedgerZeroSum(db);
  });
});
