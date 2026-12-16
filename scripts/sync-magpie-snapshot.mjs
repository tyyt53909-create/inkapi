#!/usr/bin/env node
/**
 * Flash Studio -> Magpie redacted snapshot sync CLI (`npm run sync:magpie`).
 *
 * Fetches `/api/stats/magpie-snapshot` from a running Flash Studio gateway and
 * atomically writes the redacted JSON to `./data/magpie-snapshot.json` so the
 * Magpie Artifact dashboard can load it in one click via `claude.use("files")`.
 *
 * Options:
 *   --url <baseUrl>       Gateway URL (default: FLASH_STUDIO_URL or http://127.0.0.1:3456)
 *   --out <path>          Output JSON path (default: ./data/magpie-snapshot.json)
 *   --password <pwd>      Optional admin password (or FLASH_STUDIO_ADMIN_PASSWORD)
 *   --watch <minutes>     Optional continuous sync interval in minutes
 */

import fs from 'node:fs';
import path from 'node:path';

function parseArgs(argv) {
  const args = {
    url: process.env.FLASH_STUDIO_URL || 'http://127.0.0.1:3456',
    out: path.resolve(process.cwd(), 'data', 'magpie-snapshot.json'),
    password: process.env.FLASH_STUDIO_ADMIN_PASSWORD || '',
    watchMin: 0,
  };
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === '--url' && argv[i + 1]) {
      args.url = argv[++i];
    } else if (token === '--out' && argv[i + 1]) {
      args.out = path.resolve(process.cwd(), argv[++i]);
    } else if (token === '--password' && argv[i + 1]) {
      args.password = argv[++i];
    } else if (token === '--watch' && argv[i + 1]) {
      args.watchMin = Math.max(1, Math.round(Number(argv[++i]) || 0));
    } else if (token === '--help' || token === '-h') {
      console.log(
        [
          'Usage: npm run sync:magpie -- [options]',
          '  --url <baseUrl>    Flash Studio URL (default: http://127.0.0.1:3456)',
          '  --out <path>       Target snapshot file (default: ./data/magpie-snapshot.json)',
          '  --password <pwd>   Admin password if auth is enabled',
          '  --watch <minutes>  Keep syncing every N minutes',
        ].join('\n'),
      );
      process.exit(0);
    }
  }
  return args;
}

async function loginIfNeeded(baseUrl, password) {
  if (!password) return '';
  const res = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ password }),
  });
  if (!res.ok) {
    throw new Error(`Admin login failed (HTTP ${res.status})`);
  }
  const setCookie = res.headers.get('set-cookie') || '';
  return setCookie.split(';')[0] || '';
}

async function syncOnce(opts) {
  const baseUrl = opts.url.replace(/\/+$/, '');
  let cookie = '';
  const headers = {};
  if (opts.password) {
    cookie = await loginIfNeeded(baseUrl, opts.password);
    if (cookie) headers.cookie = cookie;
  }

  const resp = await fetch(`${baseUrl}/api/stats/magpie-snapshot`, {
    method: 'GET',
    headers,
  });
  if (!resp.ok) {
    const body = await resp.text().catch(() => '');
    throw new Error(
      `Failed to fetch snapshot (HTTP ${resp.status}): ${body.slice(0, 160)}`,
    );
  }
  const payload = await resp.json();
  if (!payload || payload.service !== 'flash-studio' || !payload.redacted) {
    throw new Error('Unexpected snapshot payload returned by server');
  }

  const serialized = `${JSON.stringify(payload, null, 2)}\n`;
  fs.mkdirSync(path.dirname(opts.out), { recursive: true });
  const tmp = `${opts.out}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, serialized, { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmp, opts.out);

  const today = payload.today || {};
  const latencyLabel =
    today.p50TtftMs != null
      ? `P50 ${today.p50TtftMs}ms / P95 ${today.p95TtftMs ?? '—'}ms`
      : today.avgTtftMs != null
        ? `avg ${today.avgTtftMs}ms`
        : '—';

  console.log(
    `[sync:magpie] OK v${payload.version} · ${payload.generatedAtBeijing} · today ${today.requests ?? 0} req (${latencyLabel}) -> ${opts.out} (${Buffer.byteLength(serialized)} B)`,
  );
}

const opts = parseArgs(process.argv.slice(2));

async function main() {
  await syncOnce(opts);
  if (opts.watchMin > 0) {
    console.log(
      `[sync:magpie] Watch mode enabled: syncing every ${opts.watchMin} min(s). Press Ctrl+C to stop.`,
    );
    setInterval(() => {
      void syncOnce(opts).catch((err) => {
        console.error(
          `[sync:magpie] Sync error: ${err instanceof Error ? err.message : String(err)}`,
        );
      });
    }, opts.watchMin * 60_000);
  }
}

main().catch((err) => {
  console.error(
    `[sync:magpie] Error: ${err instanceof Error ? err.message : String(err)}`,
  );
  process.exit(1);
});
