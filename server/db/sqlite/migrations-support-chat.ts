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

export const SUPPORT_CHAT_MIGRATION_ID = '0027_support_chat';
export const SUPPORT_CHAT_MIGRATION_DESCRIPTION =
  'login-page support chat conversations and messages';

export function createSupportChatMigrationStep(raw: DatabaseSync) {
  return {
    id: SUPPORT_CHAT_MIGRATION_ID,
    legacyVersion: 16,
    description: SUPPORT_CHAT_MIGRATION_DESCRIPTION,
    probeApplied: (r: DatabaseSync) =>
      hasTable(r, 'support_conversations') &&
      hasTable(r, 'support_messages'),
    run: () => {
      raw.exec(`
        CREATE TABLE IF NOT EXISTS support_conversations (
          id TEXT PRIMARY KEY,
          visitor_token_hash TEXT NOT NULL UNIQUE,
          visitor_name TEXT NOT NULL DEFAULT '',
          visitor_email TEXT NOT NULL DEFAULT '',
          context_json TEXT NOT NULL DEFAULT '{}',
          status TEXT NOT NULL DEFAULT 'open',
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          last_message_at INTEGER NOT NULL,
          last_message_preview TEXT NOT NULL DEFAULT '',
          unread_for_admin INTEGER NOT NULL DEFAULT 0,
          unread_for_visitor INTEGER NOT NULL DEFAULT 0
        );
        CREATE INDEX IF NOT EXISTS idx_support_conv_last_msg
          ON support_conversations(last_message_at DESC);
        CREATE INDEX IF NOT EXISTS idx_support_conv_status
          ON support_conversations(status, last_message_at DESC);

        CREATE TABLE IF NOT EXISTS support_messages (
          id TEXT PRIMARY KEY,
          conversation_id TEXT NOT NULL,
          sender_type TEXT NOT NULL,
          sender_name TEXT NOT NULL DEFAULT '',
          sender_user_id TEXT,
          content TEXT NOT NULL,
          meta_json TEXT NOT NULL DEFAULT '{}',
          created_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_support_msg_conv
          ON support_messages(conversation_id, created_at ASC);
      `);
    },
  };
}
