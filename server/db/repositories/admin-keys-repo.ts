import crypto from 'node:crypto';
import { cleanAdminScopeList, type AdminScope } from '../../core/admin-scopes.js';
import { generateAdminApiKey, hashToken } from '../crypto.js';
import { toPlainArray, toPlainObject, type FlashDatabase } from '../sqlite.js';
import {
  type AdminKeyRecord,
  type AdminKeyRow,
  type CreateAdminKeyInput,
  type PublicAdminKeyView,
} from './types.js';

function mapAdminKeyRow(row: AdminKeyRow): AdminKeyRecord {
  let scopes: AdminScope[] = [];
  try {
    const parsed = JSON.parse(row.scopes_json || '[]') as unknown;
    scopes = cleanAdminScopeList(
      Array.isArray(parsed) ? (parsed as string[]) : [],
    );
  } catch {
    scopes = [];
  }
  return {
    id: row.id,
    name: row.name,
    keyHash: row.key_hash,
    keyPrefix: row.key_prefix,
    scopes,
    expiresAt:
      row.expires_at !== null && row.expires_at !== undefined
        ? Number(row.expires_at)
        : null,
    lastUsedAt:
      row.last_used_at !== null && row.last_used_at !== undefined
        ? Number(row.last_used_at)
        : null,
    createdAt: Number(row.created_at),
    createdByUserId: row.created_by_user_id
      ? String(row.created_by_user_id)
      : null,
    enabled: Number(row.enabled ?? 1) === 1,
  };
}

export function toPublicAdminKeyView(
  record: AdminKeyRecord,
): PublicAdminKeyView {
  return {
    id: record.id,
    name: record.name,
    keyPrefix: record.keyPrefix,
    scopes: [...record.scopes],
    expiresAt: record.expiresAt,
    lastUsedAt: record.lastUsedAt,
    createdAt: record.createdAt,
    createdByUserId: record.createdByUserId,
    enabled: record.enabled,
  };
}

export class AdminKeysRepo {
  constructor(private readonly db: FlashDatabase) {}

  public createAdminKey(input: CreateAdminKeyInput): {
    record: AdminKeyRecord;
    plaintextKey: string;
  } {
    const id = `adm_${crypto.randomBytes(6).toString('hex')}`;
    const generated = generateAdminApiKey();
    const now = Date.now();
    const scopes = cleanAdminScopeList(input.scopes);
    const createdByUserId = input.createdByUserId?.trim() || null;

    this.db.raw
      .prepare(
        `INSERT INTO admin_api_keys (
          id, name, key_hash, key_prefix, scopes_json,
          expires_at, last_used_at, created_at, created_by_user_id, enabled
        ) VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?, 1)`,
      )
      .run(
        id,
        input.name.trim(),
        generated.keyHash,
        generated.keyPrefix,
        JSON.stringify(scopes),
        input.expiresAt ?? null,
        now,
        createdByUserId,
      );

    const record = this.getAdminKeyById(id);
    if (!record) throw new Error('Failed to create admin API key');
    return { record, plaintextKey: generated.plaintext };
  }

  public getAdminKeyById(id: string): AdminKeyRecord | undefined {
    const row = toPlainObject(
      this.db.raw
        .prepare('SELECT * FROM admin_api_keys WHERE id = ?')
        .get(id) as AdminKeyRow | undefined,
    );
    return row ? mapAdminKeyRow(row) : undefined;
  }

  public listAdminKeys(): PublicAdminKeyView[] {
    const rows = toPlainArray(
      this.db.raw
        .prepare('SELECT * FROM admin_api_keys ORDER BY created_at DESC')
        .all() as AdminKeyRow[],
    );
    return rows.map((r) => toPublicAdminKeyView(mapAdminKeyRow(r)));
  }

  public verifyAdminKey(rawToken: string): AdminKeyRecord | undefined {
    const trimmed = rawToken.trim();
    if (!trimmed || !trimmed.startsWith('fs-admin-')) return undefined;
    const keyHash = hashToken(trimmed);
    const row = toPlainObject(
      this.db.raw
        .prepare('SELECT * FROM admin_api_keys WHERE key_hash = ?')
        .get(keyHash) as AdminKeyRow | undefined,
    );
    if (!row) return undefined;
    const record = mapAdminKeyRow(row);
    if (!record.enabled) return undefined;
    const stored = Buffer.from(record.keyHash, 'utf8');
    const computed = Buffer.from(keyHash, 'utf8');
    if (stored.length !== computed.length) return undefined;
    if (!crypto.timingSafeEqual(stored, computed)) return undefined;
    if (record.expiresAt !== null && Date.now() >= record.expiresAt) {
      return undefined;
    }
    return record;
  }

  public touchLastUsed(id: string, now = Date.now()): void {
    this.db.raw
      .prepare('UPDATE admin_api_keys SET last_used_at = ? WHERE id = ?')
      .run(now, id);
  }

  public revokeAdminKey(id: string): boolean {
    const result = this.db.raw
      .prepare('UPDATE admin_api_keys SET enabled = 0 WHERE id = ?')
      .run(id);
    return Number(result.changes) > 0;
  }

  public rotateAdminKeySecret(id: string): {
    record: AdminKeyRecord;
    plaintextKey: string;
  } | undefined {
    const existing = this.getAdminKeyById(id);
    if (!existing || !existing.enabled) return undefined;
    const generated = generateAdminApiKey();
    this.db.withSavepoint('sp_rotate_admin_key_secret', () => {
      this.db.raw
        .prepare(
          'UPDATE admin_api_keys SET key_hash = ?, key_prefix = ? WHERE id = ?',
        )
        .run(generated.keyHash, generated.keyPrefix, id);
    });
    const updated = this.getAdminKeyById(id);
    if (!updated) return undefined;
    return { record: updated, plaintextKey: generated.plaintext };
  }
}
