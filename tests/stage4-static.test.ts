import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../server/app.js';
import { loadConfig } from '../server/config.js';
import { FlashDatabase } from '../server/db/sqlite.js';

const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flash-studio-stage4-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('Stage 4/5: static website + SPA hosting and path traversal protection', () => {
  it('serves landing site on /, SPA on /app, /app/*, /status, /quota, and blocks path traversal attempts', async () => {
    const dir = createTempDir();
    const webDir = path.join(dir, 'web-dist');
    const siteDir = path.join(dir, 'site');
    fs.mkdirSync(path.join(webDir, 'assets'), { recursive: true });
    fs.mkdirSync(siteDir, { recursive: true });
    fs.writeFileSync(
      path.join(webDir, 'index.html'),
      '<!doctype html><title>Flash Studio Console SPA</title><div id="root"></div>',
    );
    fs.writeFileSync(
      path.join(webDir, 'assets', 'app-AbCd1234.js'),
      'console.log("ok");',
    );
    fs.writeFileSync(
      path.join(webDir, 'assets', 'theme-init.js'),
      'window.__theme = "light";',
    );
    fs.writeFileSync(
      path.join(siteDir, 'index.html'),
      '<!doctype html><title>Flash Studio Warm Site</title><main>Landing</main>',
    );
    fs.writeFileSync(
      path.join(siteDir, 'theme.css'),
      ':root { --paper: #faf8f4; }',
    );
    fs.writeFileSync(
      path.join(siteDir, 'app.js'),
      'console.log("site");',
    );
    fs.writeFileSync(path.join(dir, 'secret.txt'), 'TOP_SECRET');

    const config = loadConfig({
      dataDir: path.join(dir, 'data'),
      webDistDir: webDir,
      siteDir,
      allowInProcessLoopback: true,
    });
    const db = new FlashDatabase(config.dbPath);
    const app = createApp({ config, db, startedAt: Date.now() });

    try {
      // Landing site on / and direct site assets
      const siteIndexRes = await app.request('/');
      expect(siteIndexRes.status).toBe(200);
      expect(await siteIndexRes.text()).toContain('Flash Studio Warm Site');

      const siteCssRes = await app.request('/theme.css');
      expect(siteCssRes.status).toBe(200);
      expect(await siteCssRes.text()).toContain('--paper');

      const sitePrefixedRes = await app.request('/site/app.js');
      expect(sitePrefixedRes.status).toBe(200);
      expect(await sitePrefixedRes.text()).toContain('console.log("site")');

      // Console & public SPA routes
      for (const spaPath of ['/app', '/app/overview', '/status', '/quota']) {
        const spaRes = await app.request(spaPath);
        expect(spaRes.status).toBe(200);
        expect(await spaRes.text()).toContain('Flash Studio Console SPA');
      }

      const assetRes = await app.request('/assets/app-AbCd1234.js');
      expect(assetRes.status).toBe(200);
      expect(assetRes.headers.get('cache-control')).toContain('immutable');

      const unhashedAssetRes = await app.request('/assets/theme-init.js');
      expect(unhashedAssetRes.status).toBe(200);
      expect(unhashedAssetRes.headers.get('cache-control')).toBe('no-cache');

      // Path traversal must never leak sibling secret.txt on root or /site/
      for (const badPath of ['/..%2Fsecret.txt', '/site/..%2Fsecret.txt']) {
        const traversalRes = await app.request(badPath);
        expect(traversalRes.status).toBe(403);
        expect(await traversalRes.text()).not.toContain('TOP_SECRET');
      }
    } finally {
      db.close();
    }
  });
});
