import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../server/app.js';
import { loadConfig } from '../server/config.js';
import {
  DEFAULT_SITE_BRAND,
  isSafeLogoUrl,
  sanitizeSiteBrand,
  validateSiteBrandPatch,
} from '../server/core/site-brand.js';
import { FlashDatabase } from '../server/db/sqlite.js';

const tempDirs: string[] = [];
const openDbs: FlashDatabase[] = [];

afterEach(() => {
  for (const db of openDbs.splice(0)) {
    try {
      db.close();
    } catch {
      // ignore
    }
  }
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fs-site-brand-'));
  tempDirs.push(dir);
  const config = loadConfig({ dataDir: path.join(dir, 'data'), allowInProcessLoopback: true });
  const db = new FlashDatabase(config.dbPath);
  openDbs.push(db);
  const app = createApp({ config, db, startedAt: Date.now() });
  return { app, db };
}

const JSON_HEADERS = { 'content-type': 'application/json', 'x-requested-with': 'FlashStudio' };

describe('site brand (white-label storefront)', () => {
  it('sanitizer drops unsafe logo URLs, bad colors and markup', () => {
    expect(isSafeLogoUrl('https://cdn.example.com/logo.svg')).toBe(true);
    expect(isSafeLogoUrl('/img/logo.svg')).toBe(true);
    expect(isSafeLogoUrl('javascript:alert(1)')).toBe(false);
    expect(isSafeLogoUrl('//evil.example/logo.svg')).toBe(false);
    expect(isSafeLogoUrl('http://insecure.example/logo.svg')).toBe(false);
    expect(isSafeLogoUrl('/img/../../etc/passwd')).toBe(false);

    const out = sanitizeSiteBrand({
      name: '  <b>墨站</b>  ',
      accent: 'red',
      logoUrl: 'data:image/svg+xml;base64,AAAA',
      contactEmail: 'not-an-email',
      poweredBy: false,
    });
    expect(out.name).toBe('b墨站/b');
    expect(out.accent).toBe(DEFAULT_SITE_BRAND.accent);
    expect(out.logoUrl).toBe('');
    expect(out.contactEmail).toBe('');
    expect(out.poweredBy).toBe(false);

    expect(validateSiteBrandPatch({ accent: '#12' })).toMatch(/主色/);
    expect(validateSiteBrandPatch({ logoUrl: 'ftp://x' })).toMatch(/Logo/);
    expect(validateSiteBrandPatch({ accent: '#8a682d', logoUrl: '/img/a.png' })).toBeNull();
  });

  it('public endpoint serves defaults, operator update round-trips, invalid input is rejected', async () => {
    const { app } = setup();

    const initial = await app.request('/api/public/brand');
    expect(initial.status).toBe(200);
    expect(initial.headers.get('cache-control')).toContain('max-age=30');
    const initialBody = (await initial.json()) as { brand: Record<string, unknown> };
    expect(initialBody.brand.name).toBe('');
    expect(initialBody.brand.poweredBy).toBe(true);
    expect(initialBody.brand).not.toHaveProperty('updatedAt');

    const put = await app.request('/api/site-brand', {
      method: 'PUT',
      headers: JSON_HEADERS,
      body: JSON.stringify({ name: '墨站 AI', accent: '#3a6b5c', contactTelegram: '@mozhan_ai', poweredBy: false }),
    });
    expect(put.status).toBe(200);
    const saved = (await put.json()) as { brand: Record<string, unknown> };
    expect(saved.brand.name).toBe('墨站 AI');
    expect(typeof saved.brand.updatedAt).toBe('number');

    const pub = (await (await app.request('/api/public/brand')).json()) as { brand: Record<string, unknown> };
    expect(pub.brand).toMatchObject({ name: '墨站 AI', accent: '#3a6b5c', contactTelegram: '@mozhan_ai', poweredBy: false });

    const badColor = await app.request('/api/site-brand', {
      method: 'PUT',
      headers: JSON_HEADERS,
      body: JSON.stringify({ accent: 'tomato' }),
    });
    expect(badColor.status).toBe(400);

    const badLogo = await app.request('/api/site-brand', {
      method: 'PUT',
      headers: JSON_HEADERS,
      body: JSON.stringify({ logoUrl: 'javascript:alert(1)' }),
    });
    expect(badLogo.status).toBe(400);

    const unknownField = await app.request('/api/site-brand', {
      method: 'PUT',
      headers: JSON_HEADERS,
      body: JSON.stringify({ name: 'x', scriptTag: '<script>' }),
    });
    expect(unknownField.status).toBe(400);

    const after = (await (await app.request('/api/site-brand')).json()) as { brand: Record<string, unknown> };
    expect(after.brand.name).toBe('墨站 AI');
    expect(after.brand.accent).toBe('#3a6b5c');
  });

  it('operator endpoint is guarded while the public brand stays readable', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fs-site-brand-guard-'));
    tempDirs.push(dir);
    const config = loadConfig({ dataDir: path.join(dir, 'data'), allowInProcessLoopback: false });
    const db = new FlashDatabase(config.dbPath);
    openDbs.push(db);
    const app = createApp({ config, db, startedAt: Date.now() });

    expect((await app.request('/api/public/brand')).status).toBe(200);
    const read = await app.request('/api/site-brand');
    expect([401, 403]).toContain(read.status);
    const write = await app.request('/api/site-brand', {
      method: 'PUT',
      headers: JSON_HEADERS,
      body: JSON.stringify({ name: 'hijack' }),
    });
    expect([401, 403]).toContain(write.status);
    const pub = (await (await app.request('/api/public/brand')).json()) as { brand: Record<string, unknown> };
    expect(pub.brand.name).toBe('');
  });
});
