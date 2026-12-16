import { Hono } from 'hono';
import { deleteCookie } from 'hono/cookie';
import type { AppConfig } from '../config.js';
import { formatBeijingDateTime } from '../core/time.js';
import type { IdentityRepository } from '../db/identity-repo.js';
import { escapeSqlLike } from '../db/repositories.js';
import { toPlainArray, type FlashDatabase } from '../db/sqlite.js';
import {
  SESSION_COOKIE_NAME,
  isHttpsRequest,
  requireAuth,
  requireOperator,
} from './auth.js';

export interface UserSessionView {
  id: string;
  createdAt: number;
  lastSeenAt: number;
  expiresAt: number;
  ip: string;
  userAgent: string;
  deviceLabel: string;
  isCurrent: boolean;
}

export interface SecurityAuditItemView {
  id: string;
  createdAt: number;
  actorUserId: string | null;
  actorUsername: string | null;
  action: string;
  targetType: string;
  targetId: string;
  details: Record<string, unknown>;
}

export function summarizeUserAgent(rawUa: string): string {
  const ua = rawUa.trim();
  if (!ua) return '未知设备';
  if (/curl|httpie|python-requests|node|go-http-client/i.test(ua)) {
    return 'CLI / 脚本客户端';
  }
  const browser = /Edg\//i.test(ua)
    ? 'Edge'
    : /Chrome\//i.test(ua) && !/Chromium/i.test(ua)
      ? 'Chrome'
      : /Firefox\//i.test(ua)
        ? 'Firefox'
        : /Safari\//i.test(ua) && !/Chrome\//i.test(ua)
          ? 'Safari'
          : '浏览器';
  const os = /iPhone|iPad|iOS/i.test(ua)
    ? 'iOS'
    : /Android/i.test(ua)
      ? 'Android'
      : /Mac OS X|Macintosh/i.test(ua)
        ? 'macOS'
        : /Windows/i.test(ua)
          ? 'Windows'
          : /Linux/i.test(ua)
            ? 'Linux'
            : '';
  return os ? `${browser} · ${os}` : browser;
}

const FORMULA_INJECTION_RE = /^[=+\-@\t\r\n]/;

function csvEscapeSafe(val: unknown): string {
  let str = val === null || val === undefined ? '' : String(val);
  if (
    FORMULA_INJECTION_RE.test(str) ||
    FORMULA_INJECTION_RE.test(str.trimStart())
  ) {
    str = `'${str}`;
  }
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

export interface QuerySecurityAuditFilter {
  action?: string;
  targetType?: string;
  actorUserId?: string;
  q?: string;
  sinceMs?: number;
  limit?: number;
  offset?: number;
}

export function querySecurityAuditLogs(
  db: FlashDatabase,
  filter: QuerySecurityAuditFilter = {},
): { items: SecurityAuditItemView[]; total: number; limit: number; offset: number } {
  const whereClauses: string[] = [];
  const params: Array<string | number> = [];

  if (filter.action && filter.action.trim()) {
    whereClauses.push('s.action = ?');
    params.push(filter.action.trim());
  }
  if (filter.targetType && filter.targetType.trim()) {
    const types = filter.targetType
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
      .slice(0, 10);
    if (types.length === 1) {
      whereClauses.push('s.target_type = ?');
      params.push(types[0]!);
    } else if (types.length > 1) {
      whereClauses.push(
        `s.target_type IN (${types.map(() => '?').join(', ')})`,
      );
      params.push(...types);
    }
  }
  if (filter.actorUserId && filter.actorUserId.trim()) {
    whereClauses.push('s.actor_user_id = ?');
    params.push(filter.actorUserId.trim());
  }
  if (
    typeof filter.sinceMs === 'number' &&
    Number.isFinite(filter.sinceMs) &&
    filter.sinceMs > 0
  ) {
    whereClauses.push('s.created_at >= ?');
    params.push(Math.floor(filter.sinceMs));
  }
  if (filter.q && filter.q.trim()) {
    const escaped = `%${escapeSqlLike(filter.q.trim().slice(0, 120))}%`;
    whereClauses.push(
      `(s.action LIKE ? ESCAPE '\\' OR s.target_id LIKE ? ESCAPE '\\' OR COALESCE(u.username, '') LIKE ? ESCAPE '\\' OR s.details_json LIKE ? ESCAPE '\\')`,
    );
    params.push(escaped, escaped, escaped, escaped);
  }

  const whereSql =
    whereClauses.length > 0 ? `WHERE ${whereClauses.join(' AND ')}` : '';
  const maxAllowed = 5000;
  const limit = Math.min(
    maxAllowed,
    Math.max(1, Math.floor(filter.limit ?? 50)),
  );
  const offset = Math.max(0, Math.floor(filter.offset ?? 0));

  const countRow = db.raw
    .prepare(
      `SELECT COUNT(*) AS cnt
       FROM security_audit_logs s
       LEFT JOIN users u ON u.id = s.actor_user_id
       ${whereSql}`,
    )
    .get(...params) as { cnt?: number } | undefined;

  const rows = toPlainArray(
    db.raw
      .prepare(
        `SELECT
          s.id,
          s.created_at,
          s.actor_user_id,
          u.username AS actor_username,
          s.action,
          s.target_type,
          s.target_id,
          s.details_json
         FROM security_audit_logs s
         LEFT JOIN users u ON u.id = s.actor_user_id
         ${whereSql}
         ORDER BY s.created_at DESC, s.id DESC
         LIMIT ? OFFSET ?`,
      )
      .all(...params, limit, offset) as Array<Record<string, unknown>>,
  );

  const items: SecurityAuditItemView[] = rows.map((r) => {
    let details: Record<string, unknown> = {};
    try {
      const parsed = JSON.parse(String(r.details_json || '{}')) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        details = parsed as Record<string, unknown>;
      }
    } catch {
      details = {};
    }
    return {
      id: String(r.id),
      createdAt: Number(r.created_at),
      actorUserId: r.actor_user_id ? String(r.actor_user_id) : null,
      actorUsername: r.actor_username ? String(r.actor_username) : null,
      action: String(r.action),
      targetType: String(r.target_type),
      targetId: String(r.target_id),
      details,
    };
  });

  return {
    items,
    total: Number(countRow?.cnt ?? 0),
    limit,
    offset,
  };
}

export function createMeSessionsRoutes(deps: {
  config: AppConfig;
  db: FlashDatabase;
  identity: IdentityRepository;
}): Hono {
  const router = new Hono();
  router.use('*', requireAuth());

  router.get('/', (c) => {
    const user = c.get('user')!;
    const currentSessionId = c.get('sessionId') ?? null;
    const loopbackBypass = Boolean(c.get('authLoopbackBypass'));
    const active = deps.identity.listSessionsByUser(user.id, {
      activeOnly: true,
    });
    const sessions: UserSessionView[] = active.map((s) => ({
      id: s.id,
      createdAt: s.createdAt,
      lastSeenAt: s.lastSeenAt,
      expiresAt: s.expiresAt,
      ip: s.ip || '未知 IP',
      userAgent: s.userAgent,
      deviceLabel: summarizeUserAgent(s.userAgent),
      isCurrent: Boolean(currentSessionId && s.id === currentSessionId),
    }));
    return c.json({ sessions, loopbackBypass });
  });

  router.post('/revoke-others', (c) => {
    const user = c.get('user')!;
    const currentSessionId = c.get('sessionId') ?? null;
    const loopbackBypass = Boolean(c.get('authLoopbackBypass'));
    if (!currentSessionId && !loopbackBypass) {
      return c.json(
        {
          error: 'loopback_bypass_no_session',
          message: '当前未建立独立登录会话',
        },
        400,
      );
    }
    const revokedCount = deps.identity.revokeAllUserSessions(
      user.id,
      Date.now(),
      currentSessionId ?? undefined,
    );
    if (revokedCount > 0) {
      deps.db.recordSecurityAudit({
        actorUserId: user.id,
        action: 'user_other_sessions_revoked',
        targetType: 'user',
        targetId: user.id,
        details: { revokedCount },
      });
    }
    return c.json({ ok: true, revokedCount });
  });

  router.delete('/:id', (c) => {
    const user = c.get('user')!;
    const id = c.req.param('id').trim();
    const currentSessionId = c.get('sessionId') ?? null;
    const existing = deps.identity.getSessionById(id);
    if (!existing || existing.userId !== user.id || existing.revokedAt !== null) {
      return c.json({ error: 'not_found', message: '会话不存在或已下线' }, 404);
    }
    const revoked = deps.identity.revokeSession(id);
    if (!revoked) {
      return c.json({ error: 'not_found', message: '会话不存在或已下线' }, 404);
    }
    const isCurrent = Boolean(currentSessionId && currentSessionId === id);
    if (isCurrent) {
      deleteCookie(c, SESSION_COOKIE_NAME, {
        path: '/',
        httpOnly: true,
        sameSite: 'Lax',
        secure: isHttpsRequest(c, deps.config),
      });
    }
    deps.db.recordSecurityAudit({
      actorUserId: user.id,
      action: 'user_session_revoked',
      targetType: 'session',
      targetId: id,
      details: { selfRevoked: true, isCurrent },
    });
    return c.json({ ok: true, revokedCurrent: isCurrent });
  });

  return router;
}

export function createSecurityAuditRoutes(deps: { db: FlashDatabase }): Hono {
  const router = new Hono();
  router.use('*', requireOperator());

  router.get('/', (c) => {
    const action = c.req.query('action')?.trim() || undefined;
    const targetType = c.req.query('targetType')?.trim() || undefined;
    const actorUserId = c.req.query('actorUserId')?.trim() || undefined;
    const q = c.req.query('q')?.trim() || undefined;
    const rawSince = Number(c.req.query('sinceMs'));
    const sinceMs =
      Number.isFinite(rawSince) && rawSince > 0 ? rawSince : undefined;
    const rawLimit = Number(c.req.query('limit') ?? 50);
    const limit = Number.isFinite(rawLimit)
      ? Math.min(200, Math.max(1, Math.floor(rawLimit)))
      : 50;
    const rawOffset = Number(c.req.query('offset') ?? 0);
    const offset =
      Number.isFinite(rawOffset) && rawOffset >= 0 ? Math.floor(rawOffset) : 0;

    return c.json(
      querySecurityAuditLogs(deps.db, {
        action,
        targetType,
        actorUserId,
        q,
        sinceMs,
        limit,
        offset,
      }),
    );
  });

  router.get('/export', (c) => {
    const format = c.req.query('format')?.trim().toLowerCase() === 'json'
      ? 'json'
      : 'csv';
    const action = c.req.query('action')?.trim() || undefined;
    const targetType = c.req.query('targetType')?.trim() || undefined;
    const actorUserId = c.req.query('actorUserId')?.trim() || undefined;
    const q = c.req.query('q')?.trim() || undefined;
    const rawSince = Number(c.req.query('sinceMs'));
    const sinceMs =
      Number.isFinite(rawSince) && rawSince > 0 ? rawSince : undefined;

    const result = querySecurityAuditLogs(deps.db, {
      action,
      targetType,
      actorUserId,
      q,
      sinceMs,
      limit: 5000,
      offset: 0,
    });

    c.header('cache-control', 'no-store');
    const dateStamp = new Date().toISOString().slice(0, 10);

    if (format === 'json') {
      c.header('content-type', 'application/json; charset=utf-8');
      c.header(
        'content-disposition',
        `attachment; filename="flash-studio-security-audit-${dateStamp}.json"`,
      );
      return c.body(
        JSON.stringify(
          {
            exportedAt: new Date().toISOString(),
            total: result.total,
            items: result.items,
          },
          null,
          2,
        ),
      );
    }

    const header = [
      'id',
      'beijing_time',
      'actor_username',
      'actor_user_id',
      'action',
      'target_type',
      'target_id',
      'details_json',
    ].join(',');
    const lines = result.items.map((item) =>
      [
        csvEscapeSafe(item.id),
        csvEscapeSafe(formatBeijingDateTime(item.createdAt)),
        csvEscapeSafe(item.actorUsername ?? ''),
        csvEscapeSafe(item.actorUserId ?? ''),
        csvEscapeSafe(item.action),
        csvEscapeSafe(item.targetType),
        csvEscapeSafe(item.targetId),
        csvEscapeSafe(JSON.stringify(item.details)),
      ].join(','),
    );
    const csvContent = `\uFEFF${[header, ...lines].join('\r\n')}\r\n`;
    c.header('content-type', 'text/csv; charset=utf-8');
    c.header(
      'content-disposition',
      `attachment; filename="flash-studio-security-audit-${dateStamp}.csv"`,
    );
    return c.body(csvContent);
  });

  return router;
}
