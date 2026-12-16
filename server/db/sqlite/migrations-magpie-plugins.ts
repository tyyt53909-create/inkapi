import type { DatabaseSync } from 'node:sqlite';

function hasTable(raw: DatabaseSync, table: string): boolean {
  return Boolean(
    raw
      .prepare(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1",
      )
      .get(table),
  );
}

function hasIndex(raw: DatabaseSync, index: string): boolean {
  return Boolean(
    raw
      .prepare(
        "SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = ? LIMIT 1",
      )
      .get(index),
  );
}

export const MAGPIE_PLUGINS_MIGRATION_ID = '0027_magpie_subscription_plugins';

export function createMagpiePluginsMigrationStep(raw: DatabaseSync) {
  return {
    id: MAGPIE_PLUGINS_MIGRATION_ID,
    legacyVersion: 16,
    description:
      'Dual-mode Magpie / OpenCode subscription plugin registry and encrypted account store',
    probeApplied: (r: DatabaseSync) =>
      hasTable(r, 'magpie_plugins') &&
      hasTable(r, 'magpie_plugin_accounts') &&
      hasIndex(r, 'idx_magpie_plugin_accounts_channel') &&
      hasIndex(r, 'idx_magpie_plugin_accounts_provider'),
    run: () => {
      raw.exec(`
        CREATE TABLE IF NOT EXISTS magpie_plugins (
          id TEXT PRIMARY KEY,
          package_name TEXT NOT NULL UNIQUE,
          display_name TEXT NOT NULL DEFAULT '',
          providers_json TEXT NOT NULL DEFAULT '[]',
          install_dir TEXT NOT NULL DEFAULT '',
          entry_file TEXT NOT NULL DEFAULT '',
          version TEXT NOT NULL DEFAULT '',
          enabled INTEGER NOT NULL DEFAULT 1,
          options_json TEXT NOT NULL DEFAULT '{}',
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );

        CREATE TABLE IF NOT EXISTS magpie_plugin_accounts (
          id TEXT PRIMARY KEY,
          mode TEXT NOT NULL DEFAULT 'native',
          plugin_id TEXT NOT NULL,
          provider_id TEXT NOT NULL,
          account_label TEXT NOT NULL DEFAULT '',
          auth_type TEXT NOT NULL DEFAULT 'oauth',
          auth_enc TEXT NOT NULL DEFAULT '',
          extra_json TEXT NOT NULL DEFAULT '{}',
          channel_id TEXT,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_magpie_plugin_accounts_channel
          ON magpie_plugin_accounts(channel_id);
        CREATE INDEX IF NOT EXISTS idx_magpie_plugin_accounts_provider
          ON magpie_plugin_accounts(mode, provider_id);
      `);
    },
  };
}
