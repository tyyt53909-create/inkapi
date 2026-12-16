import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../server/app.js';
import { loadConfig } from '../server/config.js';
import {
  decryptSecret,
  encryptSecret,
  generateClientApiKey,
  hashPassword,
  hashToken,
  maskApiKey,
  verifyPassword,
} from '../server/db/crypto.js';
import { DEFAULT_SYSTEM_SETTINGS, FlashDatabase } from '../server/db/sqlite.js';

const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flash-studio-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('Stage 1: crypto, SQLite schema, presets, and auth skeleton', () => {
  it('encrypts and decrypts secrets safely with AES-256-GCM', () => {
    const secret = 'test-master-secret-0123456789abcdef';
    const rawKey = 'sk-opencode-go-live-998877665544332211';
    const encrypted = encryptSecret(rawKey, secret);

    expect(encrypted).toMatch(/^enc:v1:/);
    expect(encrypted).not.toContain(rawKey);
    expect(decryptSecret(encrypted, secret)).toBe(rawKey);
    expect(encryptSecret('', secret)).toBe('');
    expect(decryptSecret('', secret)).toBe('');
    expect(() => decryptSecret(encrypted, 'wrong-master-secret-000000')).toThrow();
    expect(maskApiKey(rawKey)).toBe('sk-ope…2211');
  });

  it('hashes passwords, client keys, and session tokens', async () => {
    const stored = await hashPassword('super-secret-pass');
    expect(await verifyPassword('super-secret-pass', stored)).toBe(true);
    expect(await verifyPassword('wrong-pass', stored)).toBe(false);

    const key = generateClientApiKey();
    expect(key.plaintext.startsWith('fs-sk-')).toBe(true);
    expect(key.keyHash).toHaveLength(64);
    expect(key.keyPrefix).toContain('…');

    const digest = hashToken('random-session-token-value');
    expect(digest).toHaveLength(64);
    expect(digest).toBe(hashToken('random-session-token-value'));
    expect(digest).not.toBe(hashToken('other-session-token-value'));
  });

  it('initializes SQLite schema, WAL file, and default settings', () => {
    const dir = createTempDir();
    const config = loadConfig({ dataDir: dir, allowInProcessLoopback: true });
    const db = new FlashDatabase(config.dbPath);

    try {
      expect(db.ping()).toBe(true);
      expect(fs.existsSync(config.dbPath)).toBe(true);
      expect(fs.existsSync(path.join(dir, '.secret'))).toBe(true);

      const settings = db.getSystemSettings();
      expect(settings).toEqual(DEFAULT_SYSTEM_SETTINGS);

      const updated = db.updateSystemSettings({ stickyTtlSeconds: 900 });
      expect(updated.stickyTtlSeconds).toBe(900);
    } finally {
      db.close();
    }
  });

  it('serves /health, allows loopback bypass when password unset, and blocks non-loopback without password', async () => {
    const dir = createTempDir();
    const config = loadConfig({
      dataDir: dir,
      envAdminPassword: null,
      allowInProcessLoopback: true,
    });
    const db = new FlashDatabase(config.dbPath);
    const app = createApp({ config, db, startedAt: Date.now() });

    try {
      const healthRes = await app.request('/health');
      expect(healthRes.status).toBe(200);
      const healthJson = (await healthRes.json()) as {
        status: string;
        service: string;
        db: string;
      };
      expect(healthJson.status).toBe('ok');
      expect(healthJson.service).toBe('flash-studio');
      expect(healthJson.db).toBe('ok');

      // Loopback bypass works when no password configured
      const presetsRes = await app.request('/api/presets');
      expect(presetsRes.status).toBe(200);
      const presetsJson = (await presetsRes.json()) as {
        presets: Array<{ id: string }>;
      };
      expect(presetsJson.presets.map((p) => p.id)).toEqual([
        'opencode-go',
        'opendesign-go',
        'sub2api-relay',
        'new-api-relay',
        'deepseek-official',
        'gemini-official',
        'openrouter',
        'siliconflow',
        'openai-relay',
        'magpie-plugin',
        'magpie-local',
        'vllm',
        'sglang',
        'ollama',
        'llamacpp',
        'claude-sub-relay',
        'codex-sub-relay',
        'custom',
      ]);

      // Non-loopback forwarded request must be rejected with 403 when no password is set
      const remoteRes = await app.request('/api/presets', {
        headers: { 'x-forwarded-for': '203.0.113.10' },
      });
      expect(remoteRes.status).toBe(403);
    } finally {
      db.close();
    }
  });

  it('enforces password login and session cookie when admin password is set', async () => {
    const dir = createTempDir();
    const config = loadConfig({
      dataDir: dir,
      envAdminPassword: 'my-team-password',
      allowInProcessLoopback: true,
    });
    const db = new FlashDatabase(config.dbPath);
    const app = createApp({ config, db, startedAt: Date.now() });

    try {
      const unauthRes = await app.request('/api/presets');
      expect(unauthRes.status).toBe(401);

      const badLogin = await app.request('/api/auth/login', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ password: 'wrong' }),
      });
      expect(badLogin.status).toBe(401);

      const goodLogin = await app.request('/api/auth/login', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ password: 'my-team-password' }),
      });
      expect(goodLogin.status).toBe(200);
      const setCookieHeader = goodLogin.headers.get('set-cookie');
      expect(setCookieHeader).toContain('flash_studio_session=');

      const cookiePair = setCookieHeader!.split(';')[0];
      const authRes = await app.request('/api/presets', {
        headers: { cookie: cookiePair },
      });
      expect(authRes.status).toBe(200);
    } finally {
      db.close();
    }
  });
});
