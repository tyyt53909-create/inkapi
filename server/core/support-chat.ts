import crypto from 'node:crypto';
import { hashToken } from '../db/crypto.js';
import type { FlashDatabase } from '../db/sqlite.js';

export type SupportSenderType = 'visitor' | 'admin' | 'ai' | 'system';
export type SupportConversationStatus = 'open' | 'closed';

export interface SupportConversationView {
  id: string;
  visitorName: string;
  visitorEmail: string;
  context: Record<string, unknown>;
  status: SupportConversationStatus;
  createdAt: number;
  updatedAt: number;
  lastMessageAt: number;
  lastMessagePreview: string;
  unreadForAdmin: number;
  unreadForVisitor: number;
}

export interface SupportMessageView {
  id: string;
  conversationId: string;
  senderType: SupportSenderType;
  senderName: string;
  senderUserId: string | null;
  content: string;
  meta: Record<string, unknown>;
  createdAt: number;
}

export interface SupportAutoReplyInput {
  conversation: SupportConversationView;
  message: SupportMessageView;
  history: SupportMessageView[];
}

/**
 * Pluggable hook for future AI auto-reply integrations. Set an implementation
 * via AppContext.supportAutoResponder (or SupportChatService.setAutoResponder)
 * and every visitor message will be offered to it; a non-empty reply is stored
 * as an `ai` message and delivered to both visitor and admin inbox.
 */
export interface SupportAutoResponder {
  name?: string;
  generateReply(input: SupportAutoReplyInput): Promise<string | null>;
}

export class SupportRateLimitError extends Error {
  constructor(message = '请求过于频繁，请稍后再试') {
    super(message);
    this.name = 'SupportRateLimitError';
  }
}

export class SupportValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SupportValidationError';
  }
}

interface SupportConversationRow extends Record<string, unknown> {
  id: string;
  visitor_token_hash: string;
  visitor_name: string;
  visitor_email: string;
  context_json: string;
  status: string;
  created_at: number;
  updated_at: number;
  last_message_at: number;
  last_message_preview: string;
  unread_for_admin: number;
  unread_for_visitor: number;
}

interface SupportMessageRow extends Record<string, unknown> {
  id: string;
  conversation_id: string;
  sender_type: string;
  sender_name: string;
  sender_user_id: string | null;
  content: string;
  meta_json: string;
  created_at: number;
}

function parseJsonObject(raw: unknown): Record<string, unknown> {
  try {
    const parsed = JSON.parse(String(raw ?? '{}')) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // ignore invalid persisted JSON
  }
  return {};
}

function hashesEqual(a: string, b: string): boolean {
  const left = Buffer.from(a, 'hex');
  const right = Buffer.from(b, 'hex');
  if (left.length === 0 || left.length !== right.length) return false;
  return crypto.timingSafeEqual(left, right);
}

function mapConversationRow(
  row: SupportConversationRow,
): SupportConversationView {
  const status: SupportConversationStatus =
    row.status === 'closed' ? 'closed' : 'open';
  return {
    id: String(row.id),
    visitorName: String(row.visitor_name ?? ''),
    visitorEmail: String(row.visitor_email ?? ''),
    context: parseJsonObject(row.context_json),
    status,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    lastMessageAt: Number(row.last_message_at),
    lastMessagePreview: String(row.last_message_preview ?? ''),
    unreadForAdmin: Number(row.unread_for_admin ?? 0),
    unreadForVisitor: Number(row.unread_for_visitor ?? 0),
  };
}

function mapMessageRow(row: SupportMessageRow): SupportMessageView {
  const senderType = (
    ['visitor', 'admin', 'ai', 'system'].includes(String(row.sender_type))
      ? String(row.sender_type)
      : 'system'
  ) as SupportSenderType;
  return {
    id: String(row.id),
    conversationId: String(row.conversation_id),
    senderType,
    senderName: String(row.sender_name ?? ''),
    senderUserId: row.sender_user_id ? String(row.sender_user_id) : null,
    content: String(row.content),
    meta: parseJsonObject(row.meta_json),
    createdAt: Number(row.created_at),
  };
}

const WELCOME_MESSAGE =
  '你好！这里是管理员支持通道，请描述你遇到的登录或注册问题，我们会尽快回复。';

export class SupportChatService {
  private autoResponder: SupportAutoResponder | null;
  private readonly rateBuckets = new Map<string, number[]>();
  private readonly autoReplyInFlight = new Set<string>();

  constructor(
    private readonly db: FlashDatabase,
    autoResponder?: SupportAutoResponder | null,
  ) {
    this.autoResponder = autoResponder ?? null;
  }

  public setAutoResponder(responder: SupportAutoResponder | null): void {
    this.autoResponder = responder;
  }

  private allowRate(
    key: string,
    max: number,
    windowMs: number,
    now = Date.now(),
  ): boolean {
    const cutoff = now - windowMs;
    const kept = (this.rateBuckets.get(key) ?? []).filter((t) => t > cutoff);
    if (kept.length >= max) {
      this.rateBuckets.set(key, kept);
      return false;
    }
    kept.push(now);
    this.rateBuckets.set(key, kept);
    if (this.rateBuckets.size > 4000) {
      for (const [bucketKey, timestamps] of this.rateBuckets) {
        if (!timestamps.some((t) => t > cutoff)) {
          this.rateBuckets.delete(bucketKey);
        }
      }
    }
    return true;
  }

  public createConversation(input: {
    name?: string;
    email?: string;
    context?: Record<string, unknown>;
    ip?: string;
  }): {
    conversation: SupportConversationView;
    token: string;
    messages: SupportMessageView[];
  } {
    const now = Date.now();
    const ipKey = (input.ip ?? 'unknown').slice(0, 128);
    if (!this.allowRate(`create:${ipKey}`, 10, 10 * 60 * 1000, now)) {
      throw new SupportRateLimitError('创建会话过于频繁，请稍后再试');
    }

    const id = `sup_${crypto.randomBytes(6).toString('hex')}`;
    const token = crypto.randomBytes(32).toString('base64url');
    const tokenHash = hashToken(token);
    const name = (input.name ?? '').trim().slice(0, 60);
    const email = (input.email ?? '').trim().toLowerCase().slice(0, 254);
    const contextJson = JSON.stringify(input.context ?? {}).slice(0, 4000);

    this.db.withSavepoint('sp_support_create_conversation', () => {
      this.db.raw
        .prepare(
          `INSERT INTO support_conversations (
            id, visitor_token_hash, visitor_name, visitor_email, context_json,
            status, created_at, updated_at, last_message_at,
            last_message_preview, unread_for_admin, unread_for_visitor
          ) VALUES (?, ?, ?, ?, ?, 'open', ?, ?, ?, '', 0, 0)`,
        )
        .run(id, tokenHash, name, email, contextJson, now, now, now);

      const welcomeId = `smsg_${crypto.randomBytes(6).toString('hex')}`;
      this.db.raw
        .prepare(
          `INSERT INTO support_messages (
            id, conversation_id, sender_type, sender_name, sender_user_id,
            content, meta_json, created_at
          ) VALUES (?, ?, 'system', '', NULL, ?, ?, ?)`,
        )
        .run(
          welcomeId,
          id,
          WELCOME_MESSAGE,
          JSON.stringify({ kind: 'welcome' }),
          now,
        );
    });

    const conversation = this.getConversationById(id)!;
    return {
      conversation,
      token,
      messages: this.getMessages(id),
    };
  }

  public getConversationById(id: string): SupportConversationView | undefined {
    const row = this.db.raw
      .prepare('SELECT * FROM support_conversations WHERE id = ? LIMIT 1')
      .get(id) as SupportConversationRow | undefined;
    return row ? mapConversationRow({ ...row }) : undefined;
  }

  public authenticateVisitor(
    id: string,
    token: string | null | undefined,
  ): SupportConversationView | undefined {
    const cleanId = id.trim();
    const cleanToken = (token ?? '').trim();
    if (!cleanId || !cleanToken || cleanToken.length > 256) return undefined;
    const row = this.db.raw
      .prepare('SELECT * FROM support_conversations WHERE id = ? LIMIT 1')
      .get(cleanId) as SupportConversationRow | undefined;
    if (!row) return undefined;
    const expected = String(row.visitor_token_hash);
    const actual = hashToken(cleanToken);
    if (!hashesEqual(expected, actual)) return undefined;
    return mapConversationRow({ ...row });
  }

  public getMessages(conversationId: string): SupportMessageView[] {
    const rows = this.db.raw
      .prepare(
        `SELECT * FROM support_messages
          WHERE conversation_id = ?
          ORDER BY created_at ASC, rowid ASC
          LIMIT 300`,
      )
      .all(conversationId) as SupportMessageRow[];
    return rows.map((row) => mapMessageRow({ ...row }));
  }

  private markVisitorRead(conversationId: string): void {
    this.db.raw
      .prepare(
        `UPDATE support_conversations
            SET unread_for_visitor = 0
          WHERE id = ? AND unread_for_visitor <> 0`,
      )
      .run(conversationId);
  }

  private markAdminRead(conversationId: string): void {
    this.db.raw
      .prepare(
        `UPDATE support_conversations
            SET unread_for_admin = 0
          WHERE id = ? AND unread_for_admin <> 0`,
      )
      .run(conversationId);
  }

  public getVisitorMessages(
    id: string,
    token: string | null | undefined,
  ): {
    conversation: SupportConversationView;
    messages: SupportMessageView[];
  } | null {
    const conversation = this.authenticateVisitor(id, token);
    if (!conversation) return null;
    this.markVisitorRead(conversation.id);
    const updated = this.getConversationById(conversation.id) ?? conversation;
    return { conversation: updated, messages: this.getMessages(conversation.id) };
  }

  public sendVisitorMessage(input: {
    conversationId: string;
    token: string | null | undefined;
    content: string;
    ip?: string;
  }): SupportMessageView | null {
    const conversation = this.authenticateVisitor(
      input.conversationId,
      input.token,
    );
    if (!conversation) return null;
    const content = input.content.trim();
    if (!content) throw new SupportValidationError('消息不能为空');
    if (content.length > 2000) {
      throw new SupportValidationError('单条消息最多 2000 字');
    }
    const now = Date.now();
    if (
      !this.allowRate(`${conversation.id}:send`, 30, 60 * 1000, now) ||
      !this.allowRate(`ip-send:${(input.ip ?? 'unknown').slice(0, 128)}`, 60, 60 * 1000, now)
    ) {
      throw new SupportRateLimitError('发送过于频繁，请稍后再试');
    }

    const messageId = `smsg_${crypto.randomBytes(6).toString('hex')}`;
    const preview = content.replace(/\s+/g, ' ').slice(0, 120);
    this.db.withSavepoint('sp_support_visitor_message', () => {
      this.db.raw
        .prepare(
          `INSERT INTO support_messages (
            id, conversation_id, sender_type, sender_name, sender_user_id,
            content, meta_json, created_at
          ) VALUES (?, ?, 'visitor', ?, NULL, ?, '{}', ?)`,
        )
        .run(
          messageId,
          conversation.id,
          conversation.visitorName || '访客',
          content,
          now,
        );
      this.db.raw
        .prepare(
          `UPDATE support_conversations
              SET status = 'open',
                  updated_at = ?,
                  last_message_at = ?,
                  last_message_preview = ?,
                  unread_for_admin = unread_for_admin + 1
            WHERE id = ?`,
        )
        .run(now, now, preview, conversation.id);
    });

    const message = this.getMessageById(messageId)!;
    void this.maybeAutoReply(conversation.id);
    return message;
  }

  public getMessageById(id: string): SupportMessageView | undefined {
    const row = this.db.raw
      .prepare('SELECT * FROM support_messages WHERE id = ? LIMIT 1')
      .get(id) as SupportMessageRow | undefined;
    return row ? mapMessageRow({ ...row }) : undefined;
  }

  private async maybeAutoReply(conversationId: string): Promise<void> {
    const responder = this.autoResponder;
    if (!responder || this.autoReplyInFlight.has(conversationId)) return;
    this.autoReplyInFlight.add(conversationId);
    try {
      const conversation = this.getConversationById(conversationId);
      if (!conversation || conversation.status !== 'open') return;
      const history = this.getMessages(conversationId);
      let lastVisitor: SupportMessageView | undefined;
      for (let i = history.length - 1; i >= 0; i -= 1) {
        if (history[i]!.senderType === 'visitor') {
          lastVisitor = history[i];
          break;
        }
      }
      if (!lastVisitor) return;
      const reply = await responder.generateReply({
        conversation,
        message: lastVisitor,
        history,
      });
      const cleaned = (reply ?? '').trim().slice(0, 4000);
      if (!cleaned) return;
      this.appendSupportMessage({
        conversationId,
        senderType: 'ai',
        senderName: responder.name || 'AI 助手',
        content: cleaned,
        meta: {},
      });
    } catch {
      // Auto-reply failures must never break the visitor conversation.
    } finally {
      this.autoReplyInFlight.delete(conversationId);
    }
  }

  private appendSupportMessage(input: {
    conversationId: string;
    senderType: SupportSenderType;
    senderName: string;
    senderUserId?: string | null;
    content: string;
    meta: Record<string, unknown>;
  }): SupportMessageView {
    const now = Date.now();
    const id = `smsg_${crypto.randomBytes(6).toString('hex')}`;
    const preview = input.content.replace(/\s+/g, ' ').slice(0, 120);
    this.db.withSavepoint('sp_support_append_message', () => {
      this.db.raw
        .prepare(
          `INSERT INTO support_messages (
            id, conversation_id, sender_type, sender_name, sender_user_id,
            content, meta_json, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          input.conversationId,
          input.senderType,
          input.senderName.slice(0, 80),
          input.senderUserId ?? null,
          input.content,
          JSON.stringify(input.meta ?? {}).slice(0, 2000),
          now,
        );
      const unreadColumn =
        input.senderType === 'visitor'
          ? 'unread_for_admin = unread_for_admin + 1'
          : 'unread_for_visitor = unread_for_visitor + 1';
      this.db.raw
        .prepare(
          `UPDATE support_conversations
              SET updated_at = ?,
                  last_message_at = ?,
                  last_message_preview = ?,
                  ${unreadColumn}
            WHERE id = ?`,
        )
        .run(now, now, preview, input.conversationId);
    });
    return this.getMessageById(id)!;
  }

  public listAdminConversations(limit = 100): SupportConversationView[] {
    const safeLimit = Math.max(1, Math.min(200, Math.floor(limit)));
    const rows = this.db.raw
      .prepare(
        `SELECT * FROM support_conversations
          ORDER BY last_message_at DESC, created_at DESC
          LIMIT ?`,
      )
      .all(safeLimit) as SupportConversationRow[];
    return rows.map((row) => mapConversationRow({ ...row }));
  }

  public getAdminConversation(id: string): {
    conversation: SupportConversationView;
    messages: SupportMessageView[];
  } | null {
    const conversation = this.getConversationById(id.trim());
    if (!conversation) return null;
    this.markAdminRead(conversation.id);
    const updated = this.getConversationById(conversation.id) ?? conversation;
    return { conversation: updated, messages: this.getMessages(conversation.id) };
  }

  public sendAdminMessage(input: {
    conversationId: string;
    content: string;
    adminUserId: string | null;
    adminName: string;
  }): { message: SupportMessageView; conversation: SupportConversationView } | null {
    const conversation = this.getConversationById(input.conversationId.trim());
    if (!conversation) return null;
    const content = input.content.trim();
    if (!content) throw new SupportValidationError('消息不能为空');
    if (content.length > 2000) {
      throw new SupportValidationError('单条消息最多 2000 字');
    }
    const message = this.appendSupportMessage({
      conversationId: conversation.id,
      senderType: 'admin',
      senderName: input.adminName || '管理员',
      senderUserId: input.adminUserId,
      content,
      meta: {},
    });
    this.markAdminRead(conversation.id);
    const updated = this.getConversationById(conversation.id)!;
    return { message, conversation: updated };
  }

  public setConversationStatus(
    id: string,
    status: SupportConversationStatus,
  ): SupportConversationView | null {
    const conversation = this.getConversationById(id.trim());
    if (!conversation) return null;
    this.db.raw
      .prepare(
        'UPDATE support_conversations SET status = ?, updated_at = ? WHERE id = ?',
      )
      .run(status, Date.now(), conversation.id);
    return this.getConversationById(conversation.id) ?? null;
  }
}
