#!/usr/bin/env node
/**
 * Verified SQLite restore for Flash Studio.
 * Verifies SHA-256, SQLite integrity_check, PRAGMA user_version, and ledger zero-sum
 * BEFORE modifying the target database, and saves a `.pre-restore-*.bak` safety copy.
 */

import { copyMediaSnapshot, mediaReferences } from './media-snapshot.mjs';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pipeline } from 'node:stream/promises';
import { parseArgs } from 'node:util';
import zlib from 'node:zlib';

function printUsage() {
  console.error(
    [
      'Usage: node scripts/restore-db.mjs --from <backup.db|.db.gz> [options]',
      '',
      'Options:',
      '  --from <path>       Backup file to restore (.db or .db.gz) [required]',
      '  --db <path>         Target SQLite DB path (default: $DATA_DIR/flash-studio.db or ./data/flash-studio.db)',
      '  --verify-sha256     Require and verify <from>.sha256 (default: auto if .sha256 exists)',
      '  --no-verify-sha256  Skip SHA-256 checksum verification even if .sha256 exists',
      '  --allow-live        Skip active port check when overwriting the default live DB path',
      '  --json              Emit structured JSON result to stdout',
      '  -h, --help          Show this help message',
    ].join('\n'),
  );
}

function getDefaultDbPath() {
  const dataDir = process.env.DATA_DIR?.trim() || './data';
  return path.resolve(process.cwd(), dataDir, 'flash-studio.db');
}

function formatUtcTimestamp(date = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return [
    date.getUTCFullYear(),
    pad(date.getUTCMonth() + 1),
    pad(date.getUTCDate()),
    '-',
    pad(date.getUTCHours()),
    pad(date.getUTCMinutes()),
    pad(date.getUTCSeconds()),
  ].join('');
}

async function computeFileSha256(filePath) {
  const hash = crypto.createHash('sha256');
  const stream = fs.createReadStream(filePath);
  for await (const chunk of stream) {
    hash.update(chunk);
  }
  return hash.digest('hex');
}

async function gunzipFile(srcPath, dstPath) {
  await pipeline(
    fs.createReadStream(srcPath),
    zlib.createGunzip(),
    fs.createWriteStream(dstPath),
  );
}

function resolveCanonicalPath(filePath) {
  const resolved = path.resolve(filePath);
  if (fs.existsSync(resolved)) {
    return fs.realpathSync(resolved);
  }
  const parent = path.dirname(resolved);
  if (fs.existsSync(parent)) {
    return path.join(fs.realpathSync(parent), path.basename(resolved));
  }
  return resolved;
}

function isLocalPortListening(port, host = '127.0.0.1', timeoutMs = 500) {
  return new Promise((resolve) => {
    const socket = net.createConnection({ port, host });
    let settled = false;
    const finish = (listening) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(listening);
    };
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => finish(true));
    socket.once('timeout', () => finish(false));
    socket.once('error', () => finish(false));
  });
}

function tableExists(db, tableName) {
  const row = db
    .prepare(
      `SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1`,
    )
    .get(tableName);
  return Boolean(row && row.ok === 1);
}

function verifyDbFile(dbPath) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const integrityRows = db.prepare('PRAGMA integrity_check').all();
    const integrityOk =
      integrityRows.length > 0 &&
      integrityRows.every(
        (row) => String(row.integrity_check ?? '').toLowerCase() === 'ok',
      );
    if (!integrityOk) {
      const details = integrityRows
        .map((r) => String(r.integrity_check ?? 'unknown'))
        .join('; ');
      throw new Error(`SQLite integrity_check failed: ${details}`);
    }

    const versionRow = db.prepare('PRAGMA user_version').get();
    const schemaVersion = Number(versionRow?.user_version ?? 0);
    if (!Number.isInteger(schemaVersion) || schemaVersion < 1) {
      throw new Error(
        `Invalid SQLite PRAGMA user_version: expected >= 1, got ${schemaVersion}`,
      );
    }

    let channelCount = 0;
    if (tableExists(db, 'channels')) {
      const countRow = db.prepare('SELECT COUNT(*) AS cnt FROM channels').get();
      channelCount = Number(countRow?.cnt ?? 0);
    }

    let ledgerEntriesCount = 0;
    let ledgerZeroSumOk = true;
    if (tableExists(db, 'ledger_entries')) {
      const ledgerRow = db
        .prepare(
          'SELECT COALESCE(SUM(CAST(ROUND(amount_cny * 1000000.0) AS INTEGER)), 0) AS micro_sum, COUNT(*) AS cnt FROM ledger_entries',
        )
        .get();
      ledgerEntriesCount = Number(ledgerRow?.cnt ?? 0);
      const microSum = Number(ledgerRow?.micro_sum ?? 0);
      ledgerZeroSumOk = Math.abs(microSum) === 0;
      if (!ledgerZeroSumOk) {
        throw new Error(
          `Ledger zero-sum check failed: micro_sum=${microSum} (entries=${ledgerEntriesCount})`,
        );
      }
    }

    let mediaTasksCount = 0;
    if (tableExists(db, 'media_tasks')) {
      const mtRow = db.prepare('SELECT COUNT(*) AS cnt FROM media_tasks').get();
      mediaTasksCount = Number(mtRow?.cnt ?? 0);
    }

    let mediaActiveHoldsCount = 0;
    if (tableExists(db, 'media_holds')) {
      const mhRow = db
        .prepare("SELECT COUNT(*) AS cnt FROM media_holds WHERE status = 'active'")
        .get();
      mediaActiveHoldsCount = Number(mhRow?.cnt ?? 0);
    }

    return {
      schemaVersion,
      channelCount,
      ledgerEntriesCount,
      ledgerZeroSumOk,
      mediaTasksCount,
      mediaActiveHoldsCount,
    };
  } finally {
    db.close();
  }
}

function parseSha256File(shaPath) {
  const raw = fs.readFileSync(shaPath, 'utf8').trim();
  const firstLine = raw.split(/\r?\n/)[0]?.trim() || '';
  const token = firstLine.split(/\s+/)[0]?.toLowerCase() || '';
  if (!/^[a-f0-9]{64}$/.test(token)) {
    throw new Error(`Invalid SHA-256 checksum file format: ${shaPath}`);
  }
  return token;
}

async function main() {
  const { values } = parseArgs({
    options: {
      from: { type: 'string' },
      db: { type: 'string' },
      'verify-sha256': { type: 'boolean' },
      'no-verify-sha256': { type: 'boolean', default: false },
      'allow-live': { type: 'boolean', default: false },
      json: { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h', default: false },
    },
    strict: true,
    allowPositionals: false,
  });

  if (values.help) {
    printUsage();
    process.exit(0);
  }

  if (!values.from) {
    printUsage();
    throw new Error('Missing required flag: --from <backup-file.db|.db.gz>');
  }

  if (values['verify-sha256'] && values['no-verify-sha256']) {
    throw new Error('Cannot combine --verify-sha256 and --no-verify-sha256');
  }

  const fromPath = path.resolve(process.cwd(), values.from);
  const defaultDbPath = getDefaultDbPath();
  const targetDbPath = values.db
    ? path.resolve(process.cwd(), values.db)
    : defaultDbPath;
  const allowLive = Boolean(values['allow-live']);
  const jsonOutput = Boolean(values.json);

  if (!fs.existsSync(fromPath)) {
    throw new Error(`Backup file not found: ${fromPath}`);
  }

  const isDefaultTarget =
    resolveCanonicalPath(targetDbPath) === resolveCanonicalPath(defaultDbPath);
  if (isDefaultTarget && !allowLive) {
    const port = Number(process.env.PORT) || 3456;
    const listening =
      (await isLocalPortListening(port, '127.0.0.1')) ||
      (await isLocalPortListening(port, '::1'));
    if (listening) {
      throw new Error(
        `Refusing to overwrite live database ${targetDbPath}: Flash Studio appears to be listening on port ${port}. Stop flash-studio first, restore to a different --db path, or pass --allow-live.`,
      );
    }
  }

  const shaPath = `${fromPath}.sha256`;
  const hasShaSidecar = fs.existsSync(shaPath);
  const shouldVerifySha = values['no-verify-sha256']
    ? false
    : values['verify-sha256'] === true
      ? true
      : hasShaSidecar;

  let verifiedSha256 = null;
  if (shouldVerifySha) {
    if (!hasShaSidecar) {
      throw new Error(
        `--verify-sha256 requested, but checksum file not found: ${shaPath}`,
      );
    }
    const expected = parseSha256File(shaPath);
    const actual = await computeFileSha256(fromPath);
    if (actual !== expected) {
      throw new Error(
        `SHA-256 checksum mismatch for ${fromPath}: expected ${expected}, got ${actual}`,
      );
    }
    verifiedSha256 = actual;
  }

  const targetDir = path.dirname(targetDbPath);
  fs.mkdirSync(targetDir, { recursive: true });

  const stagingPath = path.join(
    targetDir,
    `.flash-restore-staging-${process.pid}-${crypto.randomBytes(4).toString('hex')}.db`,
  );

  const stagedMedia = `${stagingPath}.media`;
  const cleanupStaging = () => {
    fs.rmSync(stagedMedia, { recursive: true, force: true });
    if (fs.existsSync(stagingPath)) {
      fs.rmSync(stagingPath, { force: true });
    }
  };

  try {
    if (fromPath.endsWith('.gz')) {
      await gunzipFile(fromPath, stagingPath);
    } else {
      fs.copyFileSync(fromPath, stagingPath);
    }

    verifyDbFile(stagingPath);

    fs.chmodSync(stagingPath, 0o600);
    const sourceMedia = `${fromPath}.media`;
    const metaPath = `${fromPath}.meta.json`;
    const meta = fs.existsSync(metaPath) ? JSON.parse(fs.readFileSync(metaPath, 'utf8')) : {};
    const mediaParent = path.join(targetDir, 'media');
    const objects = path.join(mediaParent, 'objects');
    const restoreMedia = fs.existsSync(sourceMedia);
    let mediaFilesRestored = 0;
    if (restoreMedia) {
      if (path.basename(targetDbPath) !== 'flash-studio.db') {
        throw new Error('Restore media into a dedicated directory with --db <dir>/flash-studio.db');
      }
      if (fs.existsSync(mediaParent) && !fs.lstatSync(mediaParent).isDirectory()) {
        throw new Error('Unsafe media destination');
      }
      const refs = mediaReferences(stagingPath);
      if (!meta.mediaManifest && !refs.length) throw new Error('Missing media manifest');
      const files = await copyMediaSnapshot(sourceMedia, stagedMedia, refs, meta.mediaManifest);
      mediaFilesRestored = files.length;
    } else if (meta.mediaBackupDir || mediaReferences(stagingPath).length) {
      throw new Error('Missing media snapshot. Restore the matching .media directory first.');
    }

    const stamp = formatUtcTimestamp() + '-' + crypto.randomBytes(4).toString('hex');
    let preRestoreBackupPath = null;
    if (fs.existsSync(targetDbPath)) {
      const safety = `${targetDbPath}.pre-restore-${stamp}.bak`;
      const current = new DatabaseSync(targetDbPath);
      try {
        const checkpoint = current.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get();
        if (checkpoint?.busy) throw new Error('Target database busy. Stop Flash Studio first.');
        current.exec("VACUUM INTO '" + safety.replaceAll("'", "''") + "'");
        fs.chmodSync(safety, 0o600);
        const check = new DatabaseSync(safety, { readOnly: true });
        try {
          if (check.prepare('PRAGMA integrity_check').get().integrity_check !== 'ok') {
            throw new Error('Pre-restore safety copy failed integrity check');
          }
        } finally { check.close(); }
        preRestoreBackupPath = safety;
      } finally { current.close(); }
    }
    // Never discard uncheckpointed writes.
    if (fs.existsSync(targetDbPath + '-wal') && fs.statSync(targetDbPath + '-wal').size) {
      throw new Error('Target WAL still active. Stop Flash Studio first.');
    }

    const oldMedia = `${objects}.pre-restore-${stamp}`;
    let movedOld = false;
    let movedNew = false;
    let installed = false;
    let postCheck;
    try {
      if (restoreMedia) {
        fs.mkdirSync(mediaParent, { recursive: true, mode: 0o700 });
        if (fs.existsSync(objects)) {
          fs.renameSync(objects, oldMedia);
          movedOld = true;
        }
        fs.renameSync(stagedMedia, objects);
        movedNew = true;
      }
      for (const suffix of ['-wal', '-shm']) {
        fs.rmSync(targetDbPath + suffix, { force: true });
      }
      fs.renameSync(stagingPath, targetDbPath);
      installed = true;
      postCheck = verifyDbFile(targetDbPath);
    } catch (err) {
      if (movedNew) fs.renameSync(objects, stagedMedia);
      if (movedOld) fs.renameSync(oldMedia, objects);
      if (installed) {
        fs.renameSync(targetDbPath, stagingPath);
        if (preRestoreBackupPath) fs.copyFileSync(preRestoreBackupPath, targetDbPath);
      }
      throw err;
    }

    const result = {
      ok: true,
      restoredFrom: fromPath,
      targetDb: targetDbPath,
      preRestoreBackupPath,
      sha256Verified: Boolean(verifiedSha256),
      sha256: verifiedSha256,
      schemaVersion: postCheck.schemaVersion,
      channelCount: postCheck.channelCount,
      ledgerEntriesCount: postCheck.ledgerEntriesCount,
      ledgerZeroSumOk: postCheck.ledgerZeroSumOk,
      mediaTasksCount: postCheck.mediaTasksCount,
      mediaActiveHoldsCount: postCheck.mediaActiveHoldsCount,
      mediaFilesRestored,
    };

    if (jsonOutput) {
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    } else {
      console.log(
        `[restore-db] Restored ${targetDbPath} from ${fromPath} (schema v${postCheck.schemaVersion}, channels=${postCheck.channelCount}, ledgerZeroSumOk=${postCheck.ledgerZeroSumOk})`,
      );
      if (preRestoreBackupPath) {
        console.log(`[restore-db] Pre-restore safety copy: ${preRestoreBackupPath}`);
      }
    }
  } catch (err) {
    cleanupStaging();
    throw err;
  }
}

main().catch((err) => {
  const message = err instanceof Error ? err.message : String(err);
  console.error(`[restore-db] ERROR: ${message}`);
  process.exit(1);
});
