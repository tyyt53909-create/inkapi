import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../server/app.js';
import { loadConfig } from '../server/config.js';
import { RuntimeState } from '../server/core/runtime-state.js';
import { clearTestLoopbackOrigins } from '../server/core/ssrf.js';
import { IdentityRepository } from '../server/db/identity-repo.js';
import { MerchantPortalRepository } from '../server/db/merchant-portal-repo.js';
import { FlashRepository } from '../server/db/repositories.js';
import { FlashDatabase, PLATFORM_MERCHANT_ID } from '../server/db/sqlite.js';
import {
  RELAY_POOL_WIRE_SAMPLES,
  startMockRelayPoolServer,
  type StartedMockRelayPool,
} from './fixtures/media/mock-relay-pools.js';

const tempDirs: string[] = [];
const openDbs: FlashDatabase[] = [];
const openPools: StartedMockRelayPool[] = [];

afterEach(async () => {
  clearTestLoopbackOrigins();
  for (const pool of openPools.splice(0)) {
    await pool.close();
  }
  for (const db of openDbs.splice(0)) {
    try {
      db.close();
    } catch {
      // ignore close errors during cleanup
    }
  }
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function createBaselineGateway() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flash-media-m1-base-'));
  tempDirs.push(dataDir);
  const config = loadConfig({
    dataDir,
    secret: 'media-m1-baseline-secret-0123456789abcdef',
    allowInProcessLoopback: true,
    trustProxy: true,
  });
  const db = new FlashDatabase(config.dbPath, { singleMerchant: true });
  openDbs.push(db);
  db.updateSystemSettings({
    modelPricing: [
      {
        pattern: '*dall-e-3*',
        label: 'DALL-E 3 Baseline',
        inputPerM: 0,
        cacheReadPerM: 0,
        outputPerM: 0,
        perRequestCny: 0.28,
        offPeakDiscount: false,
      },
      {
        pattern: '*flux*',
        label: 'FLUX Baseline',
        inputPerM: 0,
        cacheReadPerM: 0,
        outputPerM: 0,
        perRequestCny: 0.05,
        offPeakDiscount: false,
      },
      {
        pattern: '*',
        label: 'Fallback',
        inputPerM: 1,
        cacheReadPerM: 0.02,
        outputPerM: 4,
        offPeakDiscount: false,
      },
    ],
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
    merchantPortal,
    runtime,
  });
  return { db, repo, identity, runtime, app };
}

function assertLedgerZeroSum(db: FlashDatabase): void {
  const row = db.raw
    .prepare(
      'SELECT COALESCE(SUM(ROUND(amount_cny * 1000000)), 0) AS micro_sum FROM ledger_entries',
    )
    .get() as { micro_sum: number };
  expect(Object.is(row.micro_sum, -0) ? 0 : Number(row.micro_sum)).toBe(0);
}

describe('Media M1.1 — Baseline Lock-In & 3 Relay Pool Fixtures', () => {
  it('verifies the 3 synthetic relay pool fixtures (New-API sync, Sub2API sync-only, Sub2API async-enabled)', async () => {
    const newApi = await startMockRelayPoolServer({ kind: 'newapi-sync' });
    const sub2Sync = await startMockRelayPoolServer({ kind: 'sub2api-sync-only' });
    const sub2Async = await startMockRelayPoolServer({
      kind: 'sub2api-async-enabled',
      asyncTaskStates: ['processing', 'completed'],
    });
    openPools.push(newApi, sub2Sync, sub2Async);

    // New-API sync: generations + edits work, async returns 404
    const naGen = await fetch(`${newApi.baseUrl}/v1/images/generations`, {
      method: 'POST',
      headers: {
        authorization: 'Bearer sk-newapi-fixture',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ model: 'dall-e-3', prompt: 'lighthouse', n: 1 }),
    });
    expect(naGen.status).toBe(200);
    const naEdit = await fetch(`${newApi.baseUrl}/v1/images/edits`, {
      method: 'POST',
      headers: { authorization: 'Bearer sk-newapi-fixture' },
      body: 'synthetic-multipart',
    });
    expect(naEdit.status).toBe(200);
    const naAsync = await fetch(`${newApi.baseUrl}/v1/images/generations/async`, {
      method: 'POST',
      headers: {
        authorization: 'Bearer sk-newapi-fixture',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ model: 'dall-e-3', prompt: 'lighthouse' }),
    });
    expect(naAsync.status).toBe(404);

    // Sub2API sync-only: generations returns b64_json, edits & async return 404
    const s2Gen = await fetch(`${sub2Sync.baseUrl}/v1/images/generations`, {
      method: 'POST',
      headers: {
        authorization: 'Bearer sk-sub2-sync-fixture',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ model: 'gpt-image-1', prompt: 'snow night', n: 1 }),
    });
    expect(s2Gen.status).toBe(200);
    const s2GenJson = (await s2Gen.json()) as { data: Array<{ b64_json?: string }> };
    expect(s2GenJson.data[0]?.b64_json).toBeTruthy();

    const s2Edit = await fetch(`${sub2Sync.baseUrl}/v1/images/edits`, {
      method: 'POST',
      headers: { authorization: 'Bearer sk-sub2-sync-fixture' },
      body: 'synthetic-multipart',
    });
    expect(s2Edit.status).toBe(404);

    const s2Async = await fetch(`${sub2Sync.baseUrl}/v1/images/generations/async`, {
      method: 'POST',
      headers: {
        authorization: 'Bearer sk-sub2-sync-fixture',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ model: 'gpt-image-1', prompt: 'snow night' }),
    });
    expect(s2Async.status).toBe(404);

    // Sub2API async-enabled: 202 submit -> poll with same key -> completed; wrong key -> 404
    const submitResp = await fetch(
      `${sub2Async.baseUrl}/v1/images/generations/async`,
      {
        method: 'POST',
        headers: {
          authorization: 'Bearer sk-sub2-key-A',
          'content-type': 'application/json',
        },
        body: JSON.stringify({ model: 'studio-image', prompt: 'snow lighthouse', n: 2 }),
      },
    );
    expect(submitResp.status).toBe(202);
    expect(submitResp.headers.get('retry-after')).toBe('3');
    const submitJson = (await submitResp.json()) as {
      task_id: string;
      status: string;
      poll_url: string;
    };
    expect(submitJson.status).toBe('processing');

    // Polling with a different key MUST return 404 (matching Sub2API same-key contract)
    const wrongKeyPoll = await fetch(
      `${sub2Async.baseUrl}${submitJson.poll_url}`,
      {
        headers: { authorization: 'Bearer sk-sub2-key-B' },
      },
    );
    expect(wrongKeyPoll.status).toBe(404);

    // Polling with original key transitions processing -> completed
    const poll1 = await fetch(`${sub2Async.baseUrl}${submitJson.poll_url}`, {
      headers: { authorization: 'Bearer sk-sub2-key-A' },
    });
    expect(poll1.status).toBe(200);
    expect(((await poll1.json()) as { status: string }).status).toBe('processing');

    const poll2 = await fetch(`${sub2Async.baseUrl}${submitJson.poll_url}`, {
      headers: { authorization: 'Bearer sk-sub2-key-A' },
    });
    expect(poll2.status).toBe(200);
    const poll2Json = (await poll2.json()) as {
      status: string;
      result: { data: Array<{ url: string }> };
    };
    expect(poll2Json.status).toBe('completed');
    expect(poll2Json.result.data).toHaveLength(2);
    expect(RELAY_POOL_WIRE_SAMPLES.sub2ApiAsyncEnabled.supportedEndpoints).toContain(
      '/v1/images/tasks/{id}',
    );
  });

  it('locks down current /v1/images/generations behavior: success, partial return, empty array, 504 timeout, 20 MiB cap, validation & sub-key permissions', async () => {
    const pool = await startMockRelayPoolServer({
      kind: 'newapi-sync',
      generationBehavior: 'ok_url',
    });
    openPools.push(pool);

    const { db, repo, runtime, app } = createBaselineGateway();
    const ch = repo.createChannel({
      name: 'NewAPI Baseline Images',
      providerPreset: 'new-api-relay',
      baseUrl: `${pool.baseUrl}/v1`,
      apiKey: 'sk-fixture-newapi',
      upstreamModel: '*',
      modelPatterns: ['dall-e-3', 'flux-schnell'],
      protocols: ['openai-images'],
      ownerMerchantId: PLATFORM_MERCHANT_ID,
      visibility: 'public',
    });

    const wallet = repo.createMember({
      name: 'M1 Baseline User',
      totalCostLimitCny: 2.0,
      enforceTotalCostLimit: true,
    });
    const { plaintextKey: fullKey } = repo.createApiKey({
      name: 'Full Images Key',
      memberId: wallet.id,
      allowedModels: ['dall-e-3'],
      modelAliases: {
        'my-draw': 'dall-e-3',
        'blocked-alias': 'flux-schnell',
      },
    });
    const { plaintextKey: chatOnlyKey } = repo.createApiKey({
      name: 'Chat Only Key',
      memberId: wallet.id,
      scopes: ['openai-chat'],
    });

    // 1. Sub-key missing openai-images scope -> 403, zero upstream calls
    const scopeDenied = await app.request('http://localhost/v1/images/generations', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${chatOnlyKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ model: 'dall-e-3', prompt: 'cat' }),
    });
    expect(scopeDenied.status).toBe(403);
    expect(pool.requests).toHaveLength(0);

    // 2. Alias resolving to disallowed model -> 403, zero upstream calls
    const aliasEscalation = await app.request(
      'http://localhost/v1/images/generations',
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${fullKey}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ model: 'blocked-alias', prompt: 'cat' }),
      },
    );
    expect(aliasEscalation.status).toBe(403);
    expect(pool.requests).toHaveLength(0);

    // 3. Invalid inputs (n > 10, prompt > 32k, bad response_format) -> 400, zero upstream calls
    const badN = await app.request('http://localhost/v1/images/generations', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${fullKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ model: 'dall-e-3', prompt: 'cat', n: 11 }),
    });
    expect(badN.status).toBe(400);

    const badFormat = await app.request('http://localhost/v1/images/generations', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${fullKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'dall-e-3',
        prompt: 'cat',
        response_format: 'webp',
      }),
    });
    expect(badFormat.status).toBe(400);
    expect(pool.requests).toHaveLength(0);

    // 4. Success with alias my-draw -> dall-e-3 (n=2 => 2 * 0.28 = 0.56 CNY)
    const okResp = await app.request('http://localhost/v1/images/generations', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${fullKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ model: 'my-draw', prompt: 'snow lighthouse', n: 2 }),
    });
    expect(okResp.status).toBe(200);
    expect(okResp.headers.get('x-flash-studio-resolved-model')).toBe('dall-e-3');
    const okJson = (await okResp.json()) as { data: Array<{ url: string }> };
    expect(okJson.data).toHaveLength(2);
    expect(repo.getMemberById(wallet.id)!.usedCostCny).toBe(0.56);

    // 5. Partial valid return (requested n=3, upstream returns 2 valid + 1 blank -> settles 2 units = 0.56 CNY)
    pool.scenario.generationBehavior = 'partial_valid';
    pool.scenario.partialValidCount = 2;
    const partialResp = await app.request('http://localhost/v1/images/generations', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${fullKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ model: 'dall-e-3', prompt: 'partial test', n: 3 }),
    });
    expect(partialResp.status).toBe(200);
    const partialJson = (await partialResp.json()) as { data: Array<{ url: string }> };
    expect(partialJson.data).toHaveLength(2);
    expect(repo.getMemberById(wallet.id)!.usedCostCny).toBe(1.12);

    // 6. Empty data array -> rejected as 502, zero charge
    pool.scenario.generationBehavior = 'empty_data';
    const emptyResp = await app.request('http://localhost/v1/images/generations', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${fullKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ model: 'dall-e-3', prompt: 'empty test', n: 1 }),
    });
    expect(emptyResp.status).toBe(502);
    expect(repo.getMemberById(wallet.id)!.usedCostCny).toBe(1.12);

    // Clear cooldown from previous injected failure before testing 504 timeout
    runtime.markSuccess(ch.id);

    // 7. Upstream 504 timeout -> 504, zero charge
    pool.scenario.generationBehavior = 'http_504';
    const timeoutResp = await app.request('http://localhost/v1/images/generations', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${fullKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ model: 'dall-e-3', prompt: 'timeout test', n: 1 }),
    });
    expect(timeoutResp.status).toBe(504);
    expect(repo.getMemberById(wallet.id)!.usedCostCny).toBe(1.12);

    // Clear cooldown before testing 20 MiB response cap
    runtime.markSuccess(ch.id);

    // 8. Oversized response (> 20 MiB current baseline cap) -> 502 response_too_large, zero charge
    pool.scenario.generationBehavior = 'oversized_body';
    const oversizedResp = await app.request(
      'http://localhost/v1/images/generations',
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${fullKey}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ model: 'dall-e-3', prompt: 'huge response', n: 1 }),
      },
    );
    expect(oversizedResp.status).toBe(502);
    const oversizedJson = (await oversizedResp.json()) as {
      error?: { type?: string };
    };
    expect(oversizedJson.error?.type).toBe('response_too_large');
    expect(repo.getMemberById(wallet.id)!.usedCostCny).toBe(1.12);

    // Clear cooldown before testing client budget pre-flight block
    runtime.markSuccess(ch.id);

    // 9. Wallet budget exceeded (remaining 0.88 CNY, requesting n=4 => 1.12 CNY) -> blocked before outbound
    pool.scenario.generationBehavior = 'ok_url';
    const reqCountBeforeBudgetBlock = pool.requests.length;
    const budgetResp = await app.request('http://localhost/v1/images/generations', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${fullKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ model: 'dall-e-3', prompt: 'over budget', n: 4 }),
    });
    expect([402, 403, 429]).toContain(budgetResp.status);
    expect(pool.requests.length).toBe(reqCountBeforeBudgetBlock);

    // 10. Client abort during delayed upstream -> 499, zero charge
    pool.scenario.delayMs = 500;
    const abortCtrl = new AbortController();
    setTimeout(() => abortCtrl.abort('client_cancelled'), 40);
    const abortResp = await app.request('http://localhost/v1/images/generations', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${fullKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ model: 'dall-e-3', prompt: 'abort test', n: 1 }),
      signal: abortCtrl.signal,
    });
    expect(abortResp.status).toBe(499);
    expect(repo.getMemberById(wallet.id)!.usedCostCny).toBe(1.12);

    assertLedgerZeroSum(db);
  });
});
