import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { FlashRepository } from '../../db/repositories.js';
import { metricsCollector } from '../metrics-collector.js';

export const DEFAULT_DEAD_LETTER_FILENAME = 'dead-letter-logs.ndjson';
const TRANSIENT_RETRY_DELAYS_MS = [10, 25, 50];
const sleepSignal = new Int32Array(new SharedArrayBuffer(4));

function sleepSyncMs(ms: number): void {
  if (ms <= 0) return;
  try {
    Atomics.wait(sleepSignal, 0, 0, ms);
  } catch {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      // Fallback busy wait if Atomics.wait unavailable
    }
  }
}

export function isTransientSqliteBusyError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { code?: unknown; errstr?: unknown; message?: unknown };
  const text = `${String(e.code ?? '')} ${String(e.errstr ?? '')} ${String(e.message ?? '')}`.toUpperCase();
  return (
    text.includes('SQLITE_BUSY') ||
    text.includes('SQLITE_LOCKED') ||
    text.includes('DATABASE IS LOCKED') ||
    text.includes('DATABASE TABLE IS LOCKED')
  );
}

export function resolveDeadLetterPath(dataDir?: string): string {
  const dir = dataDir?.trim() || process.env.DATA_DIR?.trim() || './data';
  return path.resolve(dir, DEFAULT_DEAD_LETTER_FILENAME);
}

export interface SafeInsertLogOptions {
  dataDir?: string;
  deadLetterPath?: string;
  retryDelaysMs?: readonly number[];
}

export interface DeadLetterRecord {
  savedAt: number;
  error: string;
  entry: Parameters<FlashRepository['insertRequestLog']>[0];
}

export function redactDeadLetterText(raw: string): string {
  if (!raw) return raw;
  return raw
    .replace(/\b(Bearer)\s+[A-Za-z0-9._~+/=-]+/gi, '$1 [REDACTED]')
    .replace(
      /([?&](?:api_key|key|token|secret)=)[^&\s"'<>#]+/gi,
      '$1[REDACTED]',
    )
    .replace(/\bfs-admin-[A-Za-z0-9._~-]+/gi, 'fs-admin-[REDACTED]')
    .replace(/\bfs-sk-[A-Za-z0-9._~-]+/gi, 'fs-sk-[REDACTED]')
    .replace(/(?<![A-Za-z0-9_-])sk-[A-Za-z0-9._~-]+/g, 'sk-[REDACTED]')
    .replace(/\bAIza[0-9A-Za-z_-]{6,}/g, 'AIza[REDACTED]');
}

function sanitizeDeadLetterValue<T>(value: T): T {
  if (typeof value === 'string') {
    return redactDeadLetterText(value) as T;
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeDeadLetterValue(item)) as T;
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = sanitizeDeadLetterValue(v);
    }
    return out as T;
  }
  return value;
}

function sanitizeDeadLetterRecord(record: DeadLetterRecord): DeadLetterRecord {
  const entry = record.entry;
  const sanitizedEntry: DeadLetterRecord['entry'] = {
    ...entry,
    ...(typeof entry.errorSummary === 'string'
      ? { errorSummary: redactDeadLetterText(entry.errorSummary) }
      : {}),
    ...(Array.isArray(entry.attemptTrace)
      ? { attemptTrace: sanitizeDeadLetterValue(entry.attemptTrace) }
      : {}),
  };
  return {
    savedAt: record.savedAt,
    error: redactDeadLetterText(record.error),
    entry: sanitizedEntry,
  };
}

function appendDeadLetterRecord(
  filePath: string,
  record: DeadLetterRecord,
): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const sanitized = sanitizeDeadLetterRecord(record);
  const line = `${JSON.stringify(sanitized)}\n`;
  fs.appendFileSync(filePath, line, { encoding: 'utf8', mode: 0o600 });
  try {
    fs.chmodSync(filePath, 0o600);
  } catch {
    // Best-effort chmod on non-POSIX filesystems
  }
}

export function writeDeadLetterRequestLog(
  entry: Parameters<FlashRepository['insertRequestLog']>[0],
  err: unknown,
  opts?: { dataDir?: string; deadLetterPath?: string },
): { deadLettered: boolean; targetPath: string; error: string } {
  const normalizedId = entry.id?.trim()
    ? entry.id.trim()
    : `req_${crypto.randomBytes(6).toString('hex')}`;
  const normalizedEntry: Parameters<FlashRepository['insertRequestLog']>[0] = {
    ...entry,
    id: normalizedId,
  };
  const errMsg = redactDeadLetterText(
    err instanceof Error ? err.message : String(err),
  );
  const targetPath = opts?.deadLetterPath ?? resolveDeadLetterPath(opts?.dataDir);
  try {
    appendDeadLetterRecord(targetPath, {
      savedAt: Date.now(),
      error: errMsg.slice(0, 500),
      entry: normalizedEntry,
    });
    console.error(
      `[Flash Studio][DEAD-LETTER] Failed to persist request log (${normalizedId}) to SQLite; appended to ${targetPath}: ${errMsg}`,
    );
    return { deadLettered: true, targetPath, error: errMsg };
  } catch (dlErr) {
    console.error(
      '[Flash Studio][DEAD-LETTER] Failed to persist request log AND dead-letter append failed:',
      errMsg,
      dlErr instanceof Error ? redactDeadLetterText(dlErr.message) : dlErr,
    );
    return { deadLettered: false, targetPath, error: errMsg };
  }
}

export function persistRequestLogWithRetryAndDeadLetter(
  repo: FlashRepository,
  entry: Parameters<FlashRepository['insertRequestLog']>[0],
  opts?: SafeInsertLogOptions,
): { persisted: boolean; deadLettered: boolean; attempts: number } {
  const normalizedId = entry.id?.trim()
    ? entry.id.trim()
    : `req_${crypto.randomBytes(6).toString('hex')}`;
  const normalizedEntry: Parameters<FlashRepository['insertRequestLog']>[0] = {
    ...entry,
    id: normalizedId,
  };
  const delays = opts?.retryDelaysMs ?? TRANSIENT_RETRY_DELAYS_MS;
  const maxAttempts = delays.length + 1;
  let lastError: unknown = null;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      repo.insertRequestLog(normalizedEntry);
      return { persisted: true, deadLettered: false, attempts: attempt };
    } catch (err) {
      lastError = err;
      if (attempt < maxAttempts && isTransientSqliteBusyError(err)) {
        metricsCollector.recordSqliteBusyRetry();
        sleepSyncMs(delays[attempt - 1] ?? 10);
        continue;
      }
      break;
    }
  }

  const dlRes = writeDeadLetterRequestLog(normalizedEntry, lastError, opts);
  return {
    persisted: false,
    deadLettered: dlRes.deadLettered,
    attempts: maxAttempts,
  };
}

export function replayDeadLetterRequestLogs(
  repo: FlashRepository,
  deadLetterPath: string,
): { replayed: number; skipped: number; failed: number } {
  if (!fs.existsSync(deadLetterPath)) {
    return { replayed: 0, skipped: 0, failed: 0 };
  }
  let raw: string;
  try {
    raw = fs.readFileSync(deadLetterPath, 'utf8');
  } catch {
    return { replayed: 0, skipped: 0, failed: 0 };
  }
  const lines = raw
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
  if (lines.length === 0) {
    try {
      fs.unlinkSync(deadLetterPath);
    } catch {
      // Ignore unlink race
    }
    return { replayed: 0, skipped: 0, failed: 0 };
  }

  const db = repo.getDatabase();
  const existsStmt = db.raw.prepare(
    'SELECT 1 FROM request_logs WHERE id = ? LIMIT 1',
  );
  let replayed = 0;
  let skipped = 0;
  let failed = 0;
  const remaining: string[] = [];

  for (const line of lines) {
    let parsed: DeadLetterRecord;
    try {
      parsed = JSON.parse(line) as DeadLetterRecord;
      if (!parsed || typeof parsed !== 'object' || !parsed.entry) {
        skipped += 1;
        continue;
      }
    } catch {
      skipped += 1;
      continue;
    }

    const entryId = parsed.entry.id?.trim();
    if (entryId && existsStmt.get(entryId)) {
      skipped += 1;
      continue;
    }

    try {
      repo.insertRequestLog(parsed.entry);
      replayed += 1;
    } catch {
      failed += 1;
      remaining.push(line);
    }
  }

  if (remaining.length === 0) {
    try {
      fs.unlinkSync(deadLetterPath);
    } catch {
      // Ignore unlink race
    }
  } else {
    const tmpPath = `${deadLetterPath}.tmp.${process.pid}`;
    fs.writeFileSync(tmpPath, `${remaining.join('\n')}\n`, {
      encoding: 'utf8',
      mode: 0o600,
    });
    fs.renameSync(tmpPath, deadLetterPath);
  }

  return { replayed, skipped, failed };
}
