import type { DatabaseSync } from 'node:sqlite';
import type { MigrationStep } from './migrations.js';

export const MEDIA_M4_MIGRATION_ID = '0029_media_m4_channel_retiring_keys';

function getTableColumns(raw: DatabaseSync, tableName: string): Set<string> {
  const rows = raw
    .prepare(`PRAGMA table_info(${tableName})`)
    .all() as Array<{ name: string }>;
  return new Set(rows.map((r) => String(r.name)));
}

export function probeMediaM4Applied(raw: DatabaseSync): boolean {
  return getTableColumns(raw, 'channels').has('retiring_api_keys_enc_json');
}

export function migrateMediaM4RetiringKeys(raw: DatabaseSync): void {
  const cols = getTableColumns(raw, 'channels');
  if (!cols.has('retiring_api_keys_enc_json')) {
    raw.exec(
      "ALTER TABLE channels ADD COLUMN retiring_api_keys_enc_json TEXT NOT NULL DEFAULT '[]';",
    );
  }
}

export function createMediaM4MigrationStep(raw: DatabaseSync): MigrationStep {
  return {
    id: MEDIA_M4_MIGRATION_ID,
    legacyVersion: 16,
    description: 'media-m4-channel-retiring-keys-for-in-flight-async-polling',
    probeApplied: probeMediaM4Applied,
    run: () => migrateMediaM4RetiringKeys(raw),
  };
}
