import type { DatabaseSync } from 'node:sqlite';

export interface SchemaMigrationRecord {
  id: string;
  appliedAt: number;
  description: string;
}

export function getTableColumns(raw: DatabaseSync, table: string): Set<string> {
  const rows = raw.prepare(`PRAGMA table_info(${table})`).all() as Array<{
    name: string;
  }>;
  return new Set(rows.map((r) => r.name));
}

export function hasTable(raw: DatabaseSync, table: string): boolean {
  const row = raw
    .prepare(
      "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1",
    )
    .get(table);
  return Boolean(row);
}

export function listSchemaMigrations(
  raw: DatabaseSync,
): SchemaMigrationRecord[] {
  if (!hasTable(raw, 'schema_migrations')) return [];
  const rows = raw
    .prepare(
      'SELECT id, applied_at, description FROM schema_migrations ORDER BY id ASC',
    )
    .all() as Array<{
    id: string;
    applied_at: number;
    description: string;
  }>;
  return rows.map((r) => ({
    id: String(r.id),
    appliedAt: Number(r.applied_at),
    description: String(r.description ?? ''),
  }));
}
