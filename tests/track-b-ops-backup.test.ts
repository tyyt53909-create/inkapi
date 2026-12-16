import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { LedgerRepository } from '../server/db/ledger-repo.js';
import { FlashRepository } from '../server/db/repositories.js';
import {
  FlashDatabase,
  LATEST_SCHEMA_VERSION,
  PLATFORM_MERCHANT_ID,
} from '../server/db/sqlite.js';

const REPO_ROOT = process.cwd();
const BACKUP_SCRIPT = path.join(REPO_ROOT, 'scripts', 'backup-db.mjs');
const RESTORE_SCRIPT = path.join(REPO_ROOT, 'scripts', 'restore-db.mjs');
const TEST_SECRET = '0123456789abcdef0123456789abcdef';

const tempDirs: string[] = [];
const openDbs: FlashDatabase[] = [];
const openServers: net.Server[] = [];

function createTempDir(prefix = 'flash-studio-track-b-backup-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function runNodeScript(
  scriptPath: string,
  args: string[],
  envOverrides: Record<string, string> = {},
): { status: number; stdout: string; stderr: string } {
  try {
    const stdout = execFileSync(process.execPath, [scriptPath, ...args], {
      cwd: REPO_ROOT,
      env: { ...process.env, ...envOverrides },
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { status: 0, stdout, stderr: '' };
  } catch (err) {
    const e = err as {
      status?: number;
      stdout?: Buffer | string;
      stderr?: Buffer | string;
    };
    return {
      status: typeof e.status === 'number' ? e.status : 1,
      stdout: String(e.stdout ?? ''),
      stderr: String(e.stderr ?? ''),
    };
  }
}

function seedWalDatabase(dbPath: string): {
  db: FlashDatabase;
  repo: FlashRepository;
  ledger: LedgerRepository;
  channelIds: string[];
} {
  const db = new FlashDatabase(dbPath);
  openDbs.push(db);
  // Ensure WAL mode is active
  const modeRow = db.raw.prepare('PRAGMA journal_mode').get() as {
    journal_mode: string;
  };
  expect(modeRow.journal_mode.toLowerCase()).toBe('wal');

  const repo = new FlashRepository(db, TEST_SECRET);
  const ledger = new LedgerRepository(db);

  const ch1 = repo.createChannel({
    name: 'HK Official Primary',
    providerPreset: 'deepseek-official',
    baseUrl: 'https://api.deepseek.com/v1',
    apiKey: 'sk-hk-primary-001',
    upstreamModel: 'deepseek-chat',
    protocols: ['openai-chat'],
    tier: 1,
    weight: 100,
    enabled: true,
  });

  const ch2 = repo.createChannel({
    name: 'HK Spot L4 Qwen',
    providerPreset: 'llamacpp',
    baseUrl: 'http://10.170.0.12:8000/v1',
    apiKey: '',
    authType: 'none',
    upstreamModel: 'qwen4-35b-a3b',
    protocols: ['openai-chat'],
    tier: 1,
    weight: 80,
    enabled: true,
    sourceType: 'self_hosted',
    engineType: 'llamacpp',
    concurrencyMode: 'auto',
  });

  // Zero-sum double-entry ledger batch: -1.250000 + 1.000000 + 0.250000 = 0
  ledger.insertEntries([
    {
      requestId: 'req_drill_001',
      accountType: 'wallet',
      accountId: 'mem_drill_user',
      kind: 'usage_charge',
      amountCny: -1.25,
      merchantId: PLATFORM_MERCHANT_ID,
      note: 'WAL backup drill charge',
    },
    {
      requestId: 'req_drill_001',
      accountType: 'merchant',
      accountId: PLATFORM_MERCHANT_ID,
      kind: 'merchant_earning',
      amountCny: 1.0,
      merchantId: PLATFORM_MERCHANT_ID,
      note: 'WAL backup drill earning',
    },
    {
      requestId: 'req_drill_001',
      accountType: 'platform',
      accountId: 'platform',
      kind: 'platform_commission',
      amountCny: 0.25,
      merchantId: PLATFORM_MERCHANT_ID,
      note: 'WAL backup drill commission',
    },
  ]);

  return { db, repo, ledger, channelIds: [ch1.id, ch2.id] };
}

function getLedgerMicroSum(dbPath: string): number {
  const raw = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const row = raw
      .prepare(
        'SELECT COALESCE(SUM(CAST(ROUND(amount_cny * 1000000.0) AS INTEGER)), 0) AS micro_sum FROM ledger_entries',
      )
      .get() as { micro_sum: number };
    return Number(row.micro_sum);
  } finally {
    raw.close();
  }
}

afterEach(async () => {
  while (openDbs.length > 0) {
    const db = openDbs.pop()!;
    try {
      db.close();
    } catch {
      // ignore if already closed
    }
  }
  while (openServers.length > 0) {
    const srv = openServers.pop()!;
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('Track B Ops: WAL-consistent SQLite backup & verified restore', () => {
  it('takes an online WAL-consistent snapshot while DB is open, then restores mutated DB with pre-restore safety copy', () => {
    const dir = createTempDir();
    const dbPath = path.join(dir, 'flash-studio.db');
    const outDir = path.join(dir, 'backups');

    const { db, repo, channelIds } = seedWalDatabase(dbPath);

    // Run online backup while FlashDatabase connection is STILL OPEN in WAL mode
    const backupRun = runNodeScript(BACKUP_SCRIPT, [
      '--db',
      dbPath,
      '--out-dir',
      outDir,
      '--json',
    ]);
    expect(backupRun.status, backupRun.stderr).toBe(0);

    const backupResult = JSON.parse(backupRun.stdout) as {
      ok: boolean;
      backupPath: string;
      sha256Path: string;
      metaPath: string;
      schemaVersion: number;
      sizeBytes: number;
      sha256: string;
      channelCount: number;
      ledgerEntriesCount: number;
      ledgerZeroSumOk: boolean;
    };

    expect(backupResult.ok).toBe(true);
    expect(fs.existsSync(backupResult.backupPath)).toBe(true);
    expect(fs.existsSync(backupResult.sha256Path)).toBe(true);
    expect(fs.existsSync(backupResult.metaPath)).toBe(true);
    expect(backupResult.schemaVersion).toBe(LATEST_SCHEMA_VERSION);
    expect(backupResult.channelCount).toBe(2);
    expect(backupResult.ledgerEntriesCount).toBe(3);
    expect(backupResult.ledgerZeroSumOk).toBe(true);
    expect(backupResult.sizeBytes).toBeGreaterThan(0);
    expect(backupResult.sha256).toMatch(/^[a-f0-9]{64}$/);

    // Verify metadata file matches stdout
    const metaOnDisk = JSON.parse(fs.readFileSync(backupResult.metaPath, 'utf8'));
    expect(metaOnDisk.schemaVersion).toBe(LATEST_SCHEMA_VERSION);
    expect(metaOnDisk.channelCount).toBe(2);
    expect(metaOnDisk.ledgerZeroSumOk).toBe(true);

    // Mutate/delete rows in the live DB to simulate accidental disaster
    repo.deleteChannel(channelIds[0]);
    db.raw.prepare('DELETE FROM ledger_entries').run();
    expect(repo.listChannels()).toHaveLength(1);
    db.close();

    // Restore from snapshot
    const restoreRun = runNodeScript(RESTORE_SCRIPT, [
      '--from',
      backupResult.backupPath,
      '--db',
      dbPath,
      '--json',
    ]);
    expect(restoreRun.status, restoreRun.stderr).toBe(0);

    const restoreResult = JSON.parse(restoreRun.stdout) as {
      ok: boolean;
      preRestoreBackupPath: string | null;
      sha256Verified: boolean;
      schemaVersion: number;
      channelCount: number;
      ledgerEntriesCount: number;
      ledgerZeroSumOk: boolean;
    };

    expect(restoreResult.ok).toBe(true);
    expect(restoreResult.sha256Verified).toBe(true);
    expect(restoreResult.schemaVersion).toBe(LATEST_SCHEMA_VERSION);
    expect(restoreResult.channelCount).toBe(2);
    expect(restoreResult.ledgerEntriesCount).toBe(3);
    expect(restoreResult.ledgerZeroSumOk).toBe(true);
    expect(restoreResult.preRestoreBackupPath).toBeTruthy();
    expect(fs.existsSync(restoreResult.preRestoreBackupPath!)).toBe(true);
    expect(path.basename(restoreResult.preRestoreBackupPath!)).toMatch(
      /^flash-studio\.db\.pre-restore-\d{8}-\d{6}.*\.bak$/,
    );

    // Re-open with FlashDatabase & FlashRepository to verify exact data restoration
    const restoredDb = new FlashDatabase(dbPath);
    openDbs.push(restoredDb);
    const restoredRepo = new FlashRepository(restoredDb, TEST_SECRET);
    const channels = restoredRepo.listChannels();
    expect(channels).toHaveLength(2);
    expect(channels.map((c) => c.name).sort()).toEqual([
      'HK Official Primary',
      'HK Spot L4 Qwen',
    ]);
    expect(getLedgerMicroSum(dbPath)).toBe(0);
  });

  it('rejects corrupted backup and mismatched .sha256 without harming target DB', () => {
    const dir = createTempDir();
    const dbPath = path.join(dir, 'flash-studio.db');
    const outDir = path.join(dir, 'backups');

    const { db } = seedWalDatabase(dbPath);
    const backupRun = runNodeScript(BACKUP_SCRIPT, [
      '--db',
      dbPath,
      '--out-dir',
      outDir,
      '--json',
    ]);
    expect(backupRun.status, backupRun.stderr).toBe(0);
    const backupResult = JSON.parse(backupRun.stdout) as {
      backupPath: string;
      sha256Path: string;
    };
    db.close();

    const originalDbBytes = fs.readFileSync(dbPath);

    // Case 1: Mismatched .sha256 sidecar
    const tamperedShaBackup = path.join(outDir, 'tampered-sha.db');
    fs.copyFileSync(backupResult.backupPath, tamperedShaBackup);
    fs.writeFileSync(
      `${tamperedShaBackup}.sha256`,
      `${'0'.repeat(64)}  tampered-sha.db\n`,
      'utf8',
    );

    const shaFail = runNodeScript(RESTORE_SCRIPT, [
      '--from',
      tamperedShaBackup,
      '--db',
      dbPath,
    ]);
    expect(shaFail.status).not.toBe(0);
    expect(shaFail.stderr).toContain('SHA-256 checksum mismatch');
    expect(fs.readFileSync(dbPath).equals(originalDbBytes)).toBe(true);

    // Case 2: Corrupted SQLite file (no .sha256 sidecar, must fail integrity check)
    const corruptBackup = path.join(outDir, 'corrupt.db');
    fs.writeFileSync(corruptBackup, 'NOT_A_VALID_SQLITE_DATABASE_HEADER_!!!');

    const corruptFail = runNodeScript(RESTORE_SCRIPT, [
      '--from',
      corruptBackup,
      '--db',
      dbPath,
    ]);
    expect(corruptFail.status).not.toBe(0);
    expect(fs.readFileSync(dbPath).equals(originalDbBytes)).toBe(true);

    // Case 3: Valid SQLite DB with broken ledger zero-sum invariant must be rejected
    const badLedgerBackup = path.join(outDir, 'bad-ledger.db');
    fs.copyFileSync(backupResult.backupPath, badLedgerBackup);
    const rawBad = new DatabaseSync(badLedgerBackup);
    try {
      rawBad
        .prepare(
          `INSERT INTO ledger_entries (id, created_at, request_id, account_type, account_id, kind, amount_cny, merchant_id, hop, note)
           VALUES ('led_broken', 1700000000000, 'req_bad', 'wallet', 'w1', 'usage_charge', -9.99, 'mch_platform', 0, 'broken')`,
        )
        .run();
    } finally {
      rawBad.close();
    }

    const ledgerFail = runNodeScript(RESTORE_SCRIPT, [
      '--from',
      badLedgerBackup,
      '--db',
      dbPath,
    ]);
    expect(ledgerFail.status).not.toBe(0);
    expect(ledgerFail.stderr).toContain('Ledger zero-sum check failed');
    expect(fs.readFileSync(dbPath).equals(originalDbBytes)).toBe(true);
  });

  it('retains committed WAL rows in the safety copy and rejects corrupt or misdirected media', () => {
    const dir = createTempDir();
    const dbPath = path.join(dir, 'flash-studio.db');
    const { db } = seedWalDatabase(dbPath);
    const objects = path.join(dir, 'media', 'objects');
    fs.mkdirSync(objects, { recursive: true });
    fs.writeFileSync(path.join(objects, 'fixture'), 'original');
    const backup = runNodeScript(BACKUP_SCRIPT, [
      '--db', dbPath, '--out-dir', path.join(dir, 'backups'), '--include-media', '--json',
    ]);
    expect(backup.status, backup.stderr).toBe(0);
    const { backupPath } = JSON.parse(backup.stdout);
    const restore = (target: string) => runNodeScript(RESTORE_SCRIPT, [
      '--from', backupPath, '--db', target, '--verify-sha256', '--json',
    ]);
    db.flushGroupCommit({ rethrow: true });
    db.raw.exec('CREATE TABLE safety(id INTEGER); PRAGMA wal_checkpoint(TRUNCATE); INSERT INTO safety VALUES(7)');
    const copy = path.join(dir, 'recovery', 'flash-studio.db');
    fs.mkdirSync(path.dirname(copy));
    for (const suffix of ['', '-wal']) fs.copyFileSync(dbPath + suffix, copy + suffix);
    db.close();
    const restored = restore(copy);
    expect(restored.status, restored.stderr).toBe(0);
    const safety = new DatabaseSync(JSON.parse(restored.stdout).preRestoreBackupPath);
    expect(safety.prepare('SELECT id FROM safety').get()?.id).toBe(7);
    safety.close();
    expect(restore(path.join(dir, 'other.db')).status).not.toBe(0);
    fs.writeFileSync(path.join(backupPath + '.media', 'fixture'), 'modified');
    expect(restore(dbPath).stderr).toMatch(/SHA-256 mismatch/);
    expect(fs.readFileSync(path.join(objects, 'fixture'), 'utf8')).toBe('original');
  });

  it('supports --gzip round-trip backup & restore and --keep-days retention pruning', () => {
    const dir = createTempDir();
    const dbPath = path.join(dir, 'flash-studio.db');
    const restoreTarget = path.join(dir, 'restored-from-gz.db');
    const outDir = path.join(dir, 'backups');
    fs.mkdirSync(outDir, { recursive: true });

    // Create an expired dummy backup (10 days old) + sidecars to test --keep-days 7 pruning
    const oldBackup = path.join(outDir, 'flash-studio-20250101-000000-old1.db.gz');
    const oldSha = `${oldBackup}.sha256`;
    const oldMeta = `${oldBackup}.meta.json`;
    fs.writeFileSync(oldBackup, 'old-dummy');
    fs.writeFileSync(oldSha, `${'a'.repeat(64)}  flash-studio-20250101-000000-old1.db.gz\n`);
    fs.writeFileSync(oldMeta, '{}');
    const tenDaysAgo = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000);
    fs.utimesSync(oldBackup, tenDaysAgo, tenDaysAgo);
    fs.utimesSync(oldSha, tenDaysAgo, tenDaysAgo);
    fs.utimesSync(oldMeta, tenDaysAgo, tenDaysAgo);

    const { db } = seedWalDatabase(dbPath);

    const gzBackupRun = runNodeScript(BACKUP_SCRIPT, [
      '--db',
      dbPath,
      '--out-dir',
      outDir,
      '--gzip',
      '--keep-days',
      '7',
      '--json',
    ]);
    expect(gzBackupRun.status, gzBackupRun.stderr).toBe(0);

    const gzResult = JSON.parse(gzBackupRun.stdout) as {
      ok: boolean;
      backupPath: string;
      gzip: boolean;
      prunedCount: number;
      channelCount: number;
    };
    expect(gzResult.ok).toBe(true);
    expect(gzResult.gzip).toBe(true);
    expect(gzResult.backupPath.endsWith('.db.gz')).toBe(true);
    expect(fs.existsSync(gzResult.backupPath)).toBe(true);
    expect(fs.existsSync(`${gzResult.backupPath}.sha256`)).toBe(true);
    expect(fs.existsSync(`${gzResult.backupPath}.meta.json`)).toBe(true);

    // Expired files must be pruned
    expect(gzResult.prunedCount).toBe(3);
    expect(fs.existsSync(oldBackup)).toBe(false);
    expect(fs.existsSync(oldSha)).toBe(false);
    expect(fs.existsSync(oldMeta)).toBe(false);

    db.close();

    // Restore from .db.gz to a fresh target path
    const gzRestoreRun = runNodeScript(RESTORE_SCRIPT, [
      '--from',
      gzResult.backupPath,
      '--db',
      restoreTarget,
      '--json',
    ]);
    expect(gzRestoreRun.status, gzRestoreRun.stderr).toBe(0);

    const gzRestore = JSON.parse(gzRestoreRun.stdout) as {
      ok: boolean;
      sha256Verified: boolean;
      channelCount: number;
      ledgerZeroSumOk: boolean;
      preRestoreBackupPath: string | null;
    };
    expect(gzRestore.ok).toBe(true);
    expect(gzRestore.sha256Verified).toBe(true);
    expect(gzRestore.channelCount).toBe(2);
    expect(gzRestore.ledgerZeroSumOk).toBe(true);
    expect(gzRestore.preRestoreBackupPath).toBeNull();
    expect(getLedgerMicroSum(restoreTarget)).toBe(0);
  });

  it('refuses to overwrite default live DB while PORT is listening unless --allow-live is passed', async () => {
    const dir = createTempDir();
    const dataDir = path.join(dir, 'data');
    fs.mkdirSync(dataDir, { recursive: true });
    const defaultDb = path.join(dataDir, 'flash-studio.db');
    const outDir = path.join(dir, 'backups');

    const { db } = seedWalDatabase(defaultDb);
    const backupRun = runNodeScript(BACKUP_SCRIPT, [
      '--db',
      defaultDb,
      '--out-dir',
      outDir,
      '--json',
    ]);
    expect(backupRun.status, backupRun.stderr).toBe(0);
    const backupResult = JSON.parse(backupRun.stdout) as { backupPath: string };
    db.close();

    // Start a dummy TCP listener on an ephemeral port to simulate live Flash Studio
    const server = net.createServer();
    openServers.push(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address();
    if (!addr || typeof addr === 'string') {
      throw new Error('Failed to bind ephemeral TCP listener');
    }

    const blocked = runNodeScript(
      RESTORE_SCRIPT,
      ['--from', backupResult.backupPath],
      { DATA_DIR: dataDir, PORT: String(addr.port) },
    );
    expect(blocked.status).not.toBe(0);
    expect(blocked.stderr).toContain('Refusing to overwrite live database');

    const allowed = runNodeScript(
      RESTORE_SCRIPT,
      ['--from', backupResult.backupPath, '--allow-live', '--json'],
      { DATA_DIR: dataDir, PORT: String(addr.port) },
    );
    expect(allowed.status, allowed.stderr).toBe(0);
    expect(JSON.parse(allowed.stdout).ok).toBe(true);
  });

  it('safely escapes single quotes in VACUUM INTO paths and removes stale -wal/-shm sidecars on restore', () => {
    const dir = createTempDir();
    const quotedDir = path.join(dir, "it's-a-quoted'dir");
    const outDir = path.join(quotedDir, "snap'shots");
    fs.mkdirSync(quotedDir, { recursive: true });
    const dbPath = path.join(quotedDir, "flash's-studio.db");

    const { db, repo, channelIds } = seedWalDatabase(dbPath);
    const backupRun = runNodeScript(BACKUP_SCRIPT, [
      '--db',
      dbPath,
      '--out-dir',
      outDir,
      '--json',
    ]);
    expect(backupRun.status, backupRun.stderr).toBe(0);
    const backupResult = JSON.parse(backupRun.stdout) as {
      ok: boolean;
      backupPath: string;
      channelCount: number;
    };
    expect(backupResult.ok).toBe(true);
    expect(backupResult.channelCount).toBe(2);

    // Mutate DB, close, and leave stale -wal / -shm sidecars on disk
    repo.deleteChannel(channelIds[0]);
    db.close();
    const walPath = `${dbPath}-wal`;
    const shmPath = `${dbPath}-shm`;
    fs.writeFileSync(walPath, 'stale-wal-bytes');
    fs.writeFileSync(shmPath, 'stale-shm-bytes');

    const restoreRun = runNodeScript(RESTORE_SCRIPT, [
      '--from',
      backupResult.backupPath,
      '--db',
      dbPath,
      '--json',
    ]);
    expect(restoreRun.status, restoreRun.stderr).toBe(0);
    expect(fs.existsSync(walPath)).toBe(false);
    expect(fs.existsSync(shmPath)).toBe(false);

    const restoredDb = new FlashDatabase(dbPath);
    openDbs.push(restoredDb);
    const restoredRepo = new FlashRepository(restoredDb, TEST_SECRET);
    expect(restoredRepo.listChannels()).toHaveLength(2);
    expect(getLedgerMicroSum(dbPath)).toBe(0);
  });
});
