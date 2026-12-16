import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../server/app.js';
import { loadConfig } from '../server/config.js';
import {
  SupportChatService,
  type SupportAutoResponder,
} from '../server/core/support-chat.js';
import { FlashDatabase } from '../server/db/sqlite.js';

const tempDirs: string[] = [];
const openDbs: FlashDatabase[] = [];
const ADMIN_PASSWORD = 'admin-pass-support';

function createTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flash-support-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (openDbs.length > 0) {
    try {
      openDbs.pop()!.close();
    } catch {
      // ignore
    }
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function setup(options?: { autoResponder?: SupportAutoResponder }) {
  const dataDir = createTempDir();
  const config = loadConfig({
    dataDir,
    allowInProcessLoopback: false,
    envAdminPassword: ADMIN_PASSWORD,
  });
  const db = new FlashDatabase(config.dbPath);
  openDbs.push(db);
  const app = createApp({
    config,
    db,
    startedAt: Date.now(),
    supportAutoResponder: options?.autoResponder,
  });
  return { app, db, config };
}

async function loginAdmin(app: ReturnType<typeof createApp>) {
  const res = await app.request('http://127.0.0.1:3456/api/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'admin', password: ADMIN_PASSWORD }),
  });
  const setCookie = res.headers.get('set-cookie') ?? '';
  return setCookie.split(';')[0] ?? '';
}

describe('Login support chat', () => {
  it('lets a visitor chat with an admin using an unguessable conversation token', async () => {
    const { app, db } = setup();

    const createdRes = await app.request(
      'http://127.0.0.1:3456/api/public/support/conversations',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          name: '小李',
          email: 'li@example.com',
          context: { source: 'register', lastError: '验证码无效' },
        }),
      },
    );
    expect(createdRes.status).toBe(201);
    const created = (await createdRes.json()) as {
      token: string;
      conversation: { id: string; visitorName: string; unreadForAdmin: number };
      messages: Array<{ senderType: string; meta: { kind?: string } }>;
    };
    expect(created.token.length).toBeGreaterThan(20);
    expect(created.messages[0]?.senderType).toBe('system');
    expect(created.messages[0]?.meta.kind).toBe('welcome');
    const conversationId = created.conversation.id;

    // Wrong token never reveals or writes the conversation.
    const badTokenRead = await app.request(
      `http://127.0.0.1:3456/api/public/support/conversations/${conversationId}/messages`,
      { headers: { 'x-support-token': 'not-the-right-token' } },
    );
    expect(badTokenRead.status).toBe(404);
    const badTokenSend = await app.request(
      `http://127.0.0.1:3456/api/public/support/conversations/${conversationId}/messages`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-support-token': 'not-the-right-token',
        },
        body: JSON.stringify({ content: 'hack' }),
      },
    );
    expect(badTokenSend.status).toBe(404);

    const sendRes = await app.request(
      `http://127.0.0.1:3456/api/public/support/conversations/${conversationId}/messages`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-support-token': created.token,
        },
        body: JSON.stringify({ content: '注册验证码一直收不到' }),
      },
    );
    expect(sendRes.status).toBe(201);
    const sent = (await sendRes.json()) as {
      message: { senderType: string; content: string };
    };
    expect(sent.message.senderType).toBe('visitor');
    expect(sent.message.content).toBe('注册验证码一直收不到');

    // Admin routes require operator authentication.
    const unauthList = await app.request(
      'http://127.0.0.1:3456/api/support/conversations',
    );
    expect(unauthList.status).toBe(401);

    const cookie = await loginAdmin(app);
    expect(cookie).toContain('flash_studio_session=');

    const listRes = await app.request(
      'http://127.0.0.1:3456/api/support/conversations',
      { headers: { cookie } },
    );
    expect(listRes.status).toBe(200);
    const listed = (await listRes.json()) as {
      conversations: Array<{
        id: string;
        visitorName: string;
        unreadForAdmin: number;
        lastMessagePreview: string;
      }>;
    };
    const conv = listed.conversations.find((c) => c.id === conversationId);
    expect(conv).toBeDefined();
    expect(conv!.visitorName).toBe('小李');
    expect(conv!.unreadForAdmin).toBe(1);
    expect(conv!.lastMessagePreview).toContain('注册验证码');

    const adminReadRes = await app.request(
      `http://127.0.0.1:3456/api/support/conversations/${conversationId}`,
      { headers: { cookie } },
    );
    expect(adminReadRes.status).toBe(200);
    const adminRead = (await adminReadRes.json()) as {
      conversation: { unreadForAdmin: number };
      messages: Array<{ senderType: string; content: string }>;
    };
    expect(adminRead.conversation.unreadForAdmin).toBe(0);
    expect(adminRead.messages.some((m) => m.content === '注册验证码一直收不到')).toBe(
      true,
    );

    const replyRes = await app.request(
      `http://127.0.0.1:3456/api/support/conversations/${conversationId}/messages`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie },
        body: JSON.stringify({ content: '请检查垃圾邮件，我已经帮你重发验证码。' }),
      },
    );
    expect(replyRes.status).toBe(201);

    const visitorReadRes = await app.request(
      `http://127.0.0.1:3456/api/public/support/conversations/${conversationId}/messages`,
      { headers: { 'x-support-token': created.token } },
    );
    expect(visitorReadRes.status).toBe(200);
    const visitorRead = (await visitorReadRes.json()) as {
      conversation: { unreadForVisitor: number };
      messages: Array<{ senderType: string; content: string; senderName: string }>;
    };
    expect(visitorRead.conversation.unreadForVisitor).toBe(0);
    const reply = visitorRead.messages.find((m) => m.senderType === 'admin');
    expect(reply?.content).toContain('重发验证码');
    expect(reply?.senderName).toBe('平台运营');

    // Token hash only is persisted in SQLite.
    const rawRow = db.raw
      .prepare('SELECT visitor_token_hash FROM support_conversations WHERE id = ?')
      .get(conversationId) as { visitor_token_hash: string };
    expect(rawRow.visitor_token_hash).not.toBe(created.token);
    expect(rawRow.visitor_token_hash.length).toBe(64);
  });

  it('invokes the pluggable AI auto-responder hook asynchronously', async () => {
    const responder: SupportAutoResponder = {
      name: '测试 AI 助手',
      async generateReply(input) {
        return `收到：${input.message.content}`;
      },
    };
    const { app } = setup({ autoResponder: responder });
    const createdRes = await app.request(
      'http://127.0.0.1:3456/api/public/support/conversations',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: '访客' }),
      },
    );
    const created = (await createdRes.json()) as {
      token: string;
      conversation: { id: string };
    };
    const sendRes = await app.request(
      `http://127.0.0.1:3456/api/public/support/conversations/${created.conversation.id}/messages`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-support-token': created.token,
        },
        body: JSON.stringify({ content: '怎么登录？' }),
      },
    );
    expect(sendRes.status).toBe(201);
    await new Promise((resolve) => setTimeout(resolve, 20));

    const readRes = await app.request(
      `http://127.0.0.1:3456/api/public/support/conversations/${created.conversation.id}/messages`,
      { headers: { 'x-support-token': created.token } },
    );
    const read = (await readRes.json()) as {
      messages: Array<{ senderType: string; senderName: string; content: string }>;
    };
    const aiMessage = read.messages.find((m) => m.senderType === 'ai');
    expect(aiMessage?.senderName).toBe('测试 AI 助手');
    expect(aiMessage?.content).toBe('收到：怎么登录？');
  });

  it('can be used directly through SupportChatService for future integrations', () => {
    const dataDir = createTempDir();
    const config = loadConfig({ dataDir });
    const db = new FlashDatabase(config.dbPath);
    openDbs.push(db);
    const service = new SupportChatService(db);
    const { conversation, token, messages } = service.createConversation({
      name: 'direct',
      context: { source: 'login' },
    });
    expect(messages).toHaveLength(1);
    expect(conversation.status).toBe('open');
    expect(
      service.authenticateVisitor(conversation.id, token)?.id,
    ).toBe(conversation.id);
    expect(service.authenticateVisitor(conversation.id, 'wrong')).toBeUndefined();
  });
});
