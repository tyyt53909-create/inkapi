#!/usr/bin/env node
/**
 * WAL-consistent online SQLite backup for Flash Studio.
 * Uses Node's built-in `node:sqlite` (`VACUUM INTO`), `node:crypto`, and `node:zlib`
 * with zero external dependencies.
 */

import { copyMediaSnapshot, mediaReferences } from './media-snapshot.mjs';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pipeline } from 'node:stream/promises';
import { parseArgs } from 'node:util';
import zlib from 'node:zlib';

function printUsage() {
  console.error(
    [
      'Usage: node scripts/backup-db.mjs [options]',
      '',
      'Options:',
      '  --db <path>        Source SQLite DB (default: $DATA_DIR/flash-studio.db or ./data/flash-studio.db)',
      '  --out-dir <dir>    Output directory for backups (default: ./backups)',
      '  --keep-days <N>    Prune backups older than N days (default: 30)',
      '  --gzip             Compress snapshot as .db.gz (removes uncompressed .db)',
      '  --include-media    Include media files even without active DB references',
      '  --json             Emit structured JSON result to stdout',
      '  -h, --help         Show this help message',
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

function sqlQuoteString(value) {
  const str = String(value);
  if (str.includes('\0')) {
    throw new Error('SQLite file path must not contain NUL bytes');
  }
  return `'${str.replace(/'/g, "''")}'`;
}

async function computeFileSha256(filePath) {
  const hash = crypto.createHash('sha256');
  const stream = fs.createReadStream(filePath);
  for await (const chunk of stream) {
    hash.update(chunk);
  }
  return hash.digest('hex');
}

async function gzipFile(srcPath, dstPath) {
  await pipeline(
    fs.createReadStream(srcPath),
    zlib.createGzip({ level: 6 }),
    fs.createWriteStream(dstPath),
  );
}

function tableExists(db, tableName) {
  const row = db
    .prepare(
      `SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1`,
    )
    .get(tableName);
  return Boolean(row && row.ok === 1);
}

function verifySnapshotDb(snapshotPath) {
  const db = new DatabaseSync(snapshotPath, { readOnly: true });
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
    let ledgerMicroSum = 0;
    if (tableExists(db, 'ledger_entries')) {
      const ledgerRow = db
        .prepare(
          'SELECT COALESCE(SUM(CAST(ROUND(amount_cny * 1000000.0) AS INTEGER)), 0) AS micro_sum, COUNT(*) AS cnt FROM ledger_entries',
        )
        .get();
      ledgerEntriesCount = Number(ledgerRow?.cnt ?? 0);
      ledgerMicroSum = Number(ledgerRow?.micro_sum ?? 0);
      ledgerZeroSumOk = Math.abs(ledgerMicroSum) === 0;
      if (!ledgerZeroSumOk) {
        throw new Error(
          `Ledger zero-sum check failed: micro_sum=${ledgerMicroSum} (entries=${ledgerEntriesCount})`,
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

function pruneOldBackups(outDir, keepDays, protectedBasenames) {
  const cutoffMs = Date.now() - keepDays * 24 * 60 * 60 * 1000;
  const pruned = [];
  const entries = fs.readdirSync(outDir, { withFileTypes: true });
  const backupRe = /^flash-studio-.*\.db(?:\.gz)?$/;

  for (const entry of entries) {
    if (!entry.isFile()) continue;
    if (!backupRe.test(entry.name)) continue;
    if (protectedBasenames.has(entry.name)) continue;

    const fullPath = path.join(outDir, entry.name);
    const stat = fs.statSync(fullPath);
    if (stat.mtimeMs < cutoffMs) {
      for (const candidate of [
        fullPath,
        `${fullPath}.sha256`,
        `${fullPath}.meta.json`,
        `${fullPath}.media`,
      ]) {
        if (fs.existsSync(candidate)) {
          fs.rmSync(candidate, { recursive: true, force: true });
          pruned.push(candidate);
        }
      }
    }
  }
  return pruned;
}

async function main() {
  const { values } = parseArgs({
    options: {
      db: { type: 'string' },
      'out-dir': { type: 'string', default: './backups' },
      'keep-days': { type: 'string', default: '30' },
      gzip: { type: 'boolean', default: false },
      'include-media': { type: 'boolean', default: false },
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

  const dbPath = values.db
    ? path.resolve(process.cwd(), values.db)
    : getDefaultDbPath();
  const outDir = path.resolve(process.cwd(), values['out-dir']);
  const keepDays = Number(values['keep-days']);
  const useGzip = Boolean(values.gzip);
  const includeMedia = Boolean(values['include-media']);
  const jsonOutput = Boolean(values.json);

  if (!Number.isFinite(keepDays) || keepDays < 0) {
    throw new Error(`Invalid --keep-days value: ${values['keep-days']}`);
  }

  if (!fs.existsSync(dbPath)) {
    throw new Error(`Source database not found: ${dbPath}`);
  }

  fs.mkdirSync(outDir, { recursive: true });

  const now = new Date();
  const stamp = formatUtcTimestamp(now);
  const suffix = crypto.randomBytes(3).toString('hex');
  const baseName = `flash-studio-${stamp}-${suffix}.db`;
  const tempDbPath = path.join(outDir, `.tmp-${baseName}`);
  const tempGzPath = path.join(outDir, `.tmp-${baseName}.gz`);
  const finalName = useGzip ? `${baseName}.gz` : baseName;
  const finalPath = path.join(outDir, finalName);
  const shaPath = `${finalPath}.sha256`;
  const metaPath = `${finalPath}.meta.json`;

  const cleanupTemps = () => {
    for (const p of [tempDbPath, tempGzPath]) {
      if (fs.existsSync(p)) {
        fs.rmSync(p, { force: true });
      }
    }
  };

  try {
    cleanupTemps();

    const srcDb = new DatabaseSync(dbPath);
    try {
      srcDb.exec('PRAGMA busy_timeout = 10000;');
      srcDb.exec(`VACUUM INTO ${sqlQuoteString(tempDbPath)};`);
    } finally {
      srcDb.close();
    }

    const verification = verifySnapshotDb(tempDbPath);

    let mediaBackupDir = null;
    let mediaManifest = [];
    // Never ship a snapshot that cannot restore its live assets.
    const references = mediaReferences(tempDbPath);
    if (includeMedia || references.length) {
      const src = path.join(path.dirname(dbPath), 'media', 'objects');
      if (fs.existsSync(src)) {
        const relative = path.relative(fs.realpathSync(src), fs.realpathSync(outDir));
        if (!relative || (!relative.startsWith('..' + path.sep) && relative !== '..')) {
          throw new Error('Backup destination must be outside the media objects directory');
        }
        mediaBackupDir = `${finalPath}.media`;
        mediaManifest = await copyMediaSnapshot(src, mediaBackupDir, references);
      } else if (references.length) {
        throw new Error('Missing media objects directory');
      }
    }

    if (useGzip) {
      await gzipFile(tempDbPath, tempGzPath);
      fs.renameSync(tempGzPath, finalPath);
      fs.rmSync(tempDbPath, { force: true });
    } else {
      fs.renameSync(tempDbPath, finalPath);
    }

    const stat = fs.statSync(finalPath);
    const sha256 = await computeFileSha256(finalPath);

    fs.writeFileSync(shaPath, `${sha256}  ${path.basename(finalPath)}\n`, 'utf8');
    fs.chmodSync(finalPath, 0o600);
    fs.chmodSync(shaPath, 0o600);

    const meta = {
      createdAt: now.toISOString(),
      sourceDb: dbPath,
      backupFile: path.basename(finalPath),
      gzip: useGzip,
      schemaVersion: verification.schemaVersion,
      sizeBytes: stat.size,
      sha256,
      channelCount: verification.channelCount,
      ledgerEntriesCount: verification.ledgerEntriesCount,
      ledgerZeroSumOk: verification.ledgerZeroSumOk,
      mediaTasksCount: verification.mediaTasksCount,
      mediaActiveHoldsCount: verification.mediaActiveHoldsCount,
      ...(mediaBackupDir
        ? {
            mediaBackupDir: path.basename(mediaBackupDir),
            mediaManifest,
            mediaFilesCount: mediaManifest.length,
            mediaBytes: mediaManifest.reduce((n, f) => n + f.bytes, 0),
          }
        : {}),
    };
    fs.writeFileSync(metaPath, `${JSON.stringify(meta, null, 2)}\n`, 'utf8');
    fs.chmodSync(metaPath, 0o600);

    const prunedFiles = pruneOldBackups(
      outDir,
      keepDays,
      new Set([path.basename(finalPath)]),
    );

    const result = {
      ok: true,
      backupPath: finalPath,
      sha256Path: shaPath,
      metaPath,
      prunedCount: prunedFiles.length,
      prunedFiles,
      ...meta,
      mediaManifest: undefined,
    };

    if (jsonOutput) {
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    } else {
      console.log(
        `[backup-db] Backup created: ${finalPath} (${stat.size} bytes, schema v${verification.schemaVersion}, channels=${verification.channelCount}, ledgerZeroSumOk=${verification.ledgerZeroSumOk})`,
      );
      console.log(`[backup-db] SHA-256: ${sha256}`);
      if (prunedFiles.length > 0) {
        console.log(
          `[backup-db] Pruned ${prunedFiles.length} expired file(s) older than ${keepDays} day(s).`,
        );
      }
    }
  } catch (err) {
    cleanupTemps();
    if (!fs.existsSync(finalPath)) {
      fs.rmSync(`${finalPath}.media`, { recursive: true, force: true });
    }
    throw err;
  }
}

main().catch((err) => {
  const message = err instanceof Error ? err.message : String(err);
  console.error(`[backup-db] ERROR: ${message}`);
  process.exit(1);
});
