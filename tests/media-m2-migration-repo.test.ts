import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { LocalMediaAssetStore } from '../server/core/media/assets/asset-store.js';
import { MediaTaskService } from '../server/core/media/service.js';
import {
  MediaRepository,
  decryptTaskPayload,
} from '../server/db/media/media-repo.js';
import { FlashRepository } from '../server/db/repositories.js';
import { FlashDatabase, PLATFORM_MERCHANT_ID } from '../server/db/sqlite.js';
import { LATEST_LEGACY_SCHEMA_VERSION } from '../server/db/sqlite/migrations.js';
import { MEDIA_M2_MIGRATION_ID } from '../server/db/sqlite/migrations-media-m2.js';
import { makeSub2ApiAsyncGenerateProfile } from './fixtures/media/pool-profiles.js';

const tempDirs: string[] = [];
const openDbs: FlashDatabase[] = [];
const SECRET = 'media-m2-migration-repo-secret-0123456789';

afterEach(() => {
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

function mkTempDir(prefix = 'flash-media-m2-repo-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

describe('Media M2.1 — Migration 0027, Idempotency, Concurrency & Payload Binding', () => {
  it('applies migration 0027 cleanly on cold DB and synthetic pre-0027 DB while leaving legacy ledger & assets row-for-row untouched', () => {
    const dir = mkTempDir();
    const dbPath = path.join(dir, 'upgrade.sqlite');

    // 1. Cold start creates 0027 and keeps PRAGMA user_version === 16
    const db1 = new FlashDatabase(dbPath, { singleMerchant: true });
    openDbs.push(db1);
    expect(db1.getSchemaVersion()).toBe(LATEST_LEGACY_SCHEMA_VERSION);
    expect(db1.listAppliedMigrations().map((m) => m.id)).toContain(
      MEDIA_M2_MIGRATION_ID,
    );

    // Seed legacy channels, member wallet, API key, and balanced ledger entries
    const legacyRepo = new FlashRepository(db1, SECRET);
    const ch = legacyRepo.createChannel({
      name: 'Legacy Chat Channel',
      providerPreset: 'custom',
      baseUrl: 'https://chat.example.invalid/v1',
      apiKey: 'sk-legacy-chat',
      upstreamModel: 'deepseek-flash',
      protocols: ['openai-chat'],
      ownerMerchantId: PLATFORM_MERCHANT_ID,
      visibility: 'public',
    });
    const member = legacyRepo.createMember({
      name: 'Legacy Wallet Owner',
      totalCostLimitCny: 50,
      enforceTotalCostLimit: true,
    });
    legacyRepo.createApiKey({
      name: 'Legacy Key',
      memberId: member.id,
    });
    db1.raw
      .prepare(
        `INSERT INTO ledger_entries (id, created_at, request_id, account_type, account_id, kind, amount_cny, merchant_id, hop, note)
         VALUES ('led_old_1', 1765500000000, 'req_old_1', 'wallet', ?, 'topup', 10.0, 'platform', 0, 'seed'),
                ('led_old_2', 1765500000000, 'req_old_1', 'platform_liability', 'platform', 'topup', -10.0, 'platform', 0, 'seed')`,
      )
      .run(member.id);

    const snapshotChannels = db1.raw
      .prepare('SELECT * FROM channels ORDER BY id ASC')
      .all();
    const snapshotMembers = db1.raw
      .prepare('SELECT * FROM members ORDER BY id ASC')
      .all();
    const snapshotLedger = db1.raw
      .prepare('SELECT * FROM ledger_entries ORDER BY id ASC')
      .all();

    // 2. Simulate pre-0027 (0026) database by dropping 0027 tables + schema_migrations row
    db1.raw.exec(`
      DROP TABLE IF EXISTS media_events;
      DROP TABLE IF EXISTS media_assets;
      DROP TABLE IF EXISTS media_attempts;
      DROP TABLE IF EXISTS media_tasks;
      DROP TABLE IF EXISTS media_profiles;
      DELETE FROM schema_migrations WHERE id = '${MEDIA_M2_MIGRATION_ID}';
    `);
    db1.close();
    openDbs.pop();

    // 3. Reopen -> upgrades from 0026 -> 0027 cleanly; reopen again -> strictly idempotent
    const db2 = new FlashDatabase(dbPath, { singleMerchant: true });
    openDbs.push(db2);
    expect(db2.getSchemaVersion()).toBe(LATEST_LEGACY_SCHEMA_VERSION);
    const migsAfterUpgrade = db2.listAppliedMigrations();
    expect(migsAfterUpgrade.map((m) => m.id)).toContain(MEDIA_M2_MIGRATION_ID);

    // Row-by-row comparison of legacy tables
    expect(db2.raw.prepare('SELECT * FROM channels ORDER BY id ASC').all()).toEqual(
      snapshotChannels,
    );
    expect(db2.raw.prepare('SELECT * FROM members ORDER BY id ASC').all()).toEqual(
      snapshotMembers,
    );
    expect(
      db2.raw.prepare('SELECT * FROM ledger_entries ORDER BY id ASC').all(),
    ).toEqual(snapshotLedger);
    expect(ch.id).toBeTruthy();

    db2.close();
    openDbs.pop();

    const db3 = new FlashDatabase(dbPath, { singleMerchant: true });
    openDbs.push(db3);
    expect(db3.listAppliedMigrations()).toEqual(migsAfterUpgrade);
  });

  it('deduplicates 20 concurrent identical submissions into 1 local task, rejects conflicting content with 409, enforces principal isolation & test-stub guard', async () => {
    const dir = mkTempDir();
    const db = new FlashDatabase(path.join(dir, 'idem.sqlite'), {
      singleMerchant: true,
    });
    openDbs.push(db);
    const repo = new MediaRepository(db, SECRET);
    const store = new LocalMediaAssetStore(path.join(dir, 'media'));
    const profile = makeSub2ApiAsyncGenerateProfile();
    repo.upsertMediaProfile(profile);

    // Production guard: test_stub MUST fail when allowTestStubAuth is false (default)
    const prodGuardService = new MediaTaskService({
      repo,
      store,
      masterSecret: SECRET,
      authMode: 'test_stub',
    });
    const blockedStub = await prodGuardService.submitAsyncTask({
      principalScope: 'key:k_alice',
      caller: {},
      rawRequest: {
        operation: 'image_generate',
        delivery: 'async',
        model: 'studio-image',
        prompt: 'freebie attempt',
        size: '1024x1024',
        quality: 'standard',
        idempotencyKey: 'stub-block-1',
      },
      saleCreditsPerCny: 100,
      roundingMode: 'half_up',
    });
    expect(blockedStub.ok).toBe(false);

    // Test-stub explicitly enabled for M2 local testing
    const service = new MediaTaskService({
      repo,
      store,
      masterSecret: SECRET,
      authMode: 'test_stub',
      allowTestStubAuth: true,
      publicBaseUrl: 'https://gateway.example.invalid',
    });

    // 20 concurrent identical submissions -> strictly 1 local task created!
    const concurrentResults = await Promise.all(
      Array.from({ length: 20 }, () =>
        service.submitAsyncTask({
          principalScope: 'key:k_alice',
          ownerUserId: 'u_alice',
          apiKeyId: 'k_alice',
          caller: {},
          rawRequest: {
            operation: 'image_generate',
            delivery: 'async',
            model: 'studio-image',
            prompt: 'snow night lighthouse',
            size: '1024x1024',
            quality: 'standard',
            n: 1,
            idempotencyKey: 'order-concurrent-20',
          },
          saleCreditsPerCny: 100,
          roundingMode: 'half_up',
        }),
      ),
    );

    const taskIds = new Set<string>();
    let createdCount = 0;
    let replayedCount = 0;
    for (const r of concurrentResults) {
      expect(r.ok).toBe(true);
      if (r.ok) {
        taskIds.add(r.task.id);
        if (r.replayed) replayedCount += 1;
        else createdCount += 1;
      }
    }
    expect(taskIds.size).toBe(1);
    expect(createdCount).toBe(1);
    expect(replayedCount).toBe(19);
    const onlyTaskId = Array.from(taskIds)[0]!;

    const dbCount = db.raw
      .prepare('SELECT COUNT(*) AS cnt FROM media_tasks')
      .get() as { cnt: number };
    expect(dbCount.cnt).toBe(1);

    // Same Idempotency-Key with modified prompt -> 409 idempotency_conflict
    const conflictRes = await service.submitAsyncTask({
      principalScope: 'key:k_alice',
      ownerUserId: 'u_alice',
      apiKeyId: 'k_alice',
      caller: {},
      rawRequest: {
        operation: 'image_generate',
        delivery: 'async',
        model: 'studio-image',
        prompt: 'DIFFERENT prompt with same key',
        size: '1024x1024',
        quality: 'standard',
        n: 1,
        idempotencyKey: 'order-concurrent-20',
      },
      saleCreditsPerCny: 100,
      roundingMode: 'half_up',
    });
    expect(conflictRes.ok).toBe(false);
    if (!conflictRes.ok) {
      expect(conflictRes.error.code).toBe('idempotency_conflict');
      expect(conflictRes.error.httpStatus).toBe(409);
    }

    // Cross-principal lookup -> 404 media_not_found
    const crossRead = service.getTaskView(onlyTaskId, 'key:k_bob');
    expect(crossRead.ok).toBe(false);
    if (!crossRead.ok) {
      expect(crossRead.error.code).toBe('media_not_found');
      expect(crossRead.error.httpStatus).toBe(404);
    }

    // Encrypted payload is bound to taskId via AAD (cannot decrypt under another taskId)
    const savedTask = repo.getTaskById(onlyTaskId)!;
    expect(savedTask.encryptedPayload).toContain('mpay:v1:');
    expect(savedTask.encryptedPayload).not.toContain('snow night lighthouse');
    expect(JSON.parse(repo.decryptPayloadForTask(savedTask)).prompt).toBe(
      'snow night lighthouse',
    );
    expect(() =>
      decryptTaskPayload('mt_different_task_id', savedTask.encryptedPayload, SECRET),
    ).toThrow();
  });
});
