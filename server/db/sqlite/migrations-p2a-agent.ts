import type { DatabaseSync } from 'node:sqlite';

export const P2A_CODING_AGENT_MIGRATION_ID = '0016_p2a_coding_agent_params';

function getChannelsColumns(raw: DatabaseSync): Set<string> {
  const rows = raw.prepare('PRAGMA table_info(channels)').all() as Array<{
    name: string;
  }>;
  return new Set(rows.map((r) => r.name));
}

export function probeP2aCodingAgentParamsApplied(raw: DatabaseSync): boolean {
  const cols = getChannelsColumns(raw);
  return (
    cols.has('remove_params_json') && cols.has('prompt_cache_inject_mode')
  );
}

export function migrateP2aCodingAgentParams(raw: DatabaseSync): void {
  const cols = getChannelsColumns(raw);
  if (!cols.has('remove_params_json')) {
    raw.exec(
      "ALTER TABLE channels ADD COLUMN remove_params_json TEXT NOT NULL DEFAULT '[]';",
    );
  }
  if (!cols.has('prompt_cache_inject_mode')) {
    raw.exec(
      "ALTER TABLE channels ADD COLUMN prompt_cache_inject_mode TEXT NOT NULL DEFAULT 'off';",
    );
  }
}
