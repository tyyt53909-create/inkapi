import { Hono } from 'hono';
import { z } from 'zod';
import type { AppConfig } from '../config.js';
import {
  SupportChatService,
  SupportRateLimitError,
  SupportValidationError,
} from '../core/support-chat.js';
import { getClientIp, requireOperator } from './auth.js';

const supportContextSchema = z
  .object({
    source: z.enum(['login', 'register', 'other']).optional(),
    lastError: z.string().trim().max(500).optional(),
    page: z.string().trim().max(200).optional(),
  })
  .optional();

const createConversationSchema = z.object({
  name: z.string().trim().max(60).optional(),
  email: z
    .string()
    .trim()
    .max(254)
    .refine((v) => !v || /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v), {
      message: '请输入有效的邮箱地址',
    })
    .optional(),
  context: supportContextSchema,
});

const messageBodySchema = z.object({
  content: z
    .string()
    .trim()
    .min(1, '消息不能为空')
    .max(2000, '单条消息最多 2000 字'),
});

const updateConversationSchema = z.object({
  status: z.enum(['open', 'closed']),
});

export function createPublicSupportRoutes(deps: {
  config: AppConfig;
  support: SupportChatService;
}): Hono {
  const router = new Hono();

  router.post('/conversations', async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const parsed = createConversationSchema.safeParse(body ?? {});
    if (!parsed.success) {
      return c.json(
        {
          error: 'invalid_request',
          message: parsed.error.issues[0]?.message ?? '参数无效',
        },
        400,
      );
    }
    try {
      const created = deps.support.createConversation({
        name: parsed.data.name,
        email: parsed.data.email,
        context: parsed.data.context,
        ip: getClientIp(c, deps.config),
      });
      return c.json(
        {
          ok: true,
          conversation: created.conversation,
          token: created.token,
          messages: created.messages,
        },
        201,
      );
    } catch (err) {
      if (err instanceof SupportRateLimitError) {
        return c.json({ error: 'too_many_requests', message: err.message }, 429);
      }
      if (err instanceof SupportValidationError) {
        return c.json({ error: 'invalid_request', message: err.message }, 400);
      }
      throw err;
    }
  });

  router.get('/conversations/:id/messages', (c) => {
    const result = deps.support.getVisitorMessages(
      c.req.param('id'),
      c.req.header('x-support-token'),
    );
    if (!result) {
      return c.json(
        {
          error: 'conversation_not_found',
          message: '会话不存在或凭证已失效',
        },
        404,
      );
    }
    return c.json({ ok: true, ...result });
  });

  router.post('/conversations/:id/messages', async (c) => {
    const body = await c.req.json().catch(() => null);
    const parsed = messageBodySchema.safeParse(body);
    if (!parsed.success) {
      return c.json(
        {
          error: 'invalid_request',
          message: parsed.error.issues[0]?.message ?? '消息格式无效',
        },
        400,
      );
    }
    try {
      const message = deps.support.sendVisitorMessage({
        conversationId: c.req.param('id'),
        token: c.req.header('x-support-token'),
        content: parsed.data.content,
        ip: getClientIp(c, deps.config),
      });
      if (!message) {
        return c.json(
          {
            error: 'conversation_not_found',
            message: '会话不存在或凭证已失效',
          },
          404,
        );
      }
      return c.json({ ok: true, message }, 201);
    } catch (err) {
      if (err instanceof SupportRateLimitError) {
        return c.json({ error: 'too_many_requests', message: err.message }, 429);
      }
      if (err instanceof SupportValidationError) {
        return c.json({ error: 'invalid_request', message: err.message }, 400);
      }
      throw err;
    }
  });

  return router;
}

export function createAdminSupportRoutes(deps: {
  support: SupportChatService;
}): Hono {
  const router = new Hono();
  router.use('*', requireOperator());

  router.get('/conversations', (c) => {
    const rawLimit = Number(c.req.query('limit'));
    const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? rawLimit : 100;
    return c.json({
      ok: true,
      conversations: deps.support.listAdminConversations(limit),
    });
  });

  router.get('/conversations/:id', (c) => {
    const result = deps.support.getAdminConversation(c.req.param('id'));
    if (!result) {
      return c.json(
        { error: 'conversation_not_found', message: '会话不存在' },
        404,
      );
    }
    return c.json({ ok: true, ...result });
  });

  router.post('/conversations/:id/messages', async (c) => {
    const body = await c.req.json().catch(() => null);
    const parsed = messageBodySchema.safeParse(body);
    if (!parsed.success) {
      return c.json(
        {
          error: 'invalid_request',
          message: parsed.error.issues[0]?.message ?? '消息格式无效',
        },
        400,
      );
    }
    const user = c.get('user')!;
    try {
      const result = deps.support.sendAdminMessage({
        conversationId: c.req.param('id'),
        content: parsed.data.content,
        adminUserId: user.id,
        adminName: user.displayName || user.username,
      });
      if (!result) {
        return c.json(
          { error: 'conversation_not_found', message: '会话不存在' },
          404,
        );
      }
      return c.json({ ok: true, ...result }, 201);
    } catch (err) {
      if (err instanceof SupportValidationError) {
        return c.json({ error: 'invalid_request', message: err.message }, 400);
      }
      throw err;
    }
  });

  router.patch('/conversations/:id', async (c) => {
    const body = await c.req.json().catch(() => null);
    const parsed = updateConversationSchema.safeParse(body);
    if (!parsed.success) {
      return c.json(
        {
          error: 'invalid_request',
          message: parsed.error.issues[0]?.message ?? '参数无效',
        },
        400,
      );
    }
    const conversation = deps.support.setConversationStatus(
      c.req.param('id'),
      parsed.data.status,
    );
    if (!conversation) {
      return c.json(
        { error: 'conversation_not_found', message: '会话不存在' },
        404,
      );
    }
    return c.json({ ok: true, conversation });
  });

  return router;
}
