import { Hono, type Context, type MiddlewareHandler } from 'hono';
import {
  adminScopesCover,
  cleanAdminScopeList,
  hasAdminScope,
  type AdminScope,
} from '../core/admin-scopes.js';
import {
  AdminKeysRepo,
  toPublicAdminKeyView,
} from '../db/repositories/admin-keys-repo.js';
import type { FlashDatabase } from '../db/sqlite.js';
import { createAdminKeySchema } from './admin-keys-validators.js';
import { requireOperator } from './auth.js';

export interface AdminKeysRouteDeps {
  db: FlashDatabase;
}

export interface AdminKeyGuardDeps {
  db: FlashDatabase;
}

export const ADMIN_API_KEY_PREFIX = 'fs-admin-';

export function extractAdminApiKeyToken(c: Context): string | null {
  const header = c.req.header('authorization');
  if (!header) return null;
  const match = header.match(/^Bearer\s+(.+)$/i);
  if (!match) return null;
  const token = (match[1] ?? '').trim();
  if (!token.startsWith(ADMIN_API_KEY_PREFIX)) return null;
  return token;
}

/**
 * Map an operator API surface to the admin scope it requires.
 * Returns null when Admin Key credentials are never accepted there.
 * NOTE: `/v1/*` and `/v1beta/*` never reach this guard and are
 * therefore never accessible to Admin Keys.
 */
export function resolveAdminKeyRequiredScope(
  method: string,
  path: string,
): AdminScope | null {
  const upperMethod = method.toUpperCase();
  if (upperMethod === 'GET' && path.startsWith('/api/stats/')) {
    return 'stats:read';
  }
  if (
    upperMethod === 'GET' &&
    (path === '/api/logs' || path.startsWith('/api/logs/'))
  ) {
    return 'logs:read';
  }
  if (
    upperMethod === 'POST' &&
    (/^\/api\/channels\/[^/]+\/probe-now$/.test(path) ||
      /^\/api\/verification\/channels\/[^/]+\/probe-now$/.test(path))
  ) {
    return 'channels:probe';
  }
  if (path === '/api/admin-keys' || path.startsWith('/api/admin-keys/')) {
    return 'keys:write';
  }
  // Narrow whitelist: `keys:write` may create sub-keys (default 1x price) and
  // create member wallets — but never touch balance/usage-adjust endpoints
  // (`/adjust-usage`), and rotating an existing sub-key across members requires
  // `super` scope (minimum privilege P1-3).
  if (upperMethod === 'POST' && /^\/api\/keys\/[^/]+\/rotate$/.test(path)) {
    return 'super';
  }
  if (
    upperMethod === 'POST' &&
    (path === '/api/keys' || path === '/api/members')
  ) {
    return 'keys:write';
  }
  return null;
}

async function verifyAdminKeyForRequest(
  c: Context,
  deps: AdminKeyGuardDeps,
): Promise<
  | { ok: true; keyId: string; scopes: string[] }
  | { ok: false; status: 401 | 403; error: string; message: string }
> {
  const repo = new AdminKeysRepo(deps.db);
  const token = extractAdminApiKeyToken(c);
  if (!token) {
    return {
      ok: false,
      status: 401,
      error: 'unauthorized',
      message: '缺少 Admin API Key 凭证',
    };
  }
  const deny = (
    status: 401 | 403,
    error: string,
    message: string,
    detailsExtra?: Record<string, unknown>,
  ): { ok: false; status: 401 | 403; error: string; message: string } => {
    deps.db.recordSecurityAudit({
      actorUserId: null,
      action: 'admin_key_denied',
      targetType: 'admin_api_key',
      targetId: 'unknown',
      details: {
        path: c.req.path,
        method: c.req.method,
        reason: error,
        ...detailsExtra,
      },
    });
    return { ok: false, status, error, message };
  };

  const record = repo.verifyAdminKey(token);
  if (!record) {
    return deny(401, 'invalid_admin_key', 'Admin API Key 无效、已吊销或已过期');
  }
  const required = resolveAdminKeyRequiredScope(c.req.method, c.req.path);
  if (!required) {
    return deny(403, 'admin_key_path_forbidden', '该接口不接受 Admin Key 凭证', {
      keyId: record.id,
    });
  }
  if (!hasAdminScope(record.scopes, required)) {
    return deny(403, 'admin_key_scope_insufficient', `该 Admin Key 缺少 ${required} 权限`, {
      keyId: record.id,
      required,
    });
  }
  repo.touchLastUsed(record.id);
  c.set('adminKeyId', record.id);
  c.set('adminKeyScopes', [...record.scopes]);
  deps.db.recordSecurityAudit({
    actorUserId: record.createdByUserId,
    action: 'admin_key_used',
    targetType: 'admin_api_key',
    targetId: record.id,
    details: { path: c.req.path, method: c.req.method, requiredScope: required },
  });
  return { ok: true, keyId: record.id, scopes: [...record.scopes] };
}

export function requireAdminApiKey(deps: AdminKeyGuardDeps): MiddlewareHandler {
  return async (c, next) => {
    if (c.get('user')) {
      await next();
      return;
    }
    const verified = await verifyAdminKeyForRequest(c, deps);
    if (!verified.ok) {
      return c.json(
        { error: verified.error, message: verified.message },
        verified.status,
      );
    }
    await next();
  };
}

/**
 * app.ts operator guard: Cookie operator session wins; otherwise accept
 * Admin Key credentials subject to path whitelist + scope checks.
 */
export function createOperatorOrAdminKeyGuard(
  deps: AdminKeyGuardDeps,
): MiddlewareHandler {
  const operatorOnly = requireOperator();
  return async (c, next) => {
    if (c.get('user')) {
      return operatorOnly(c, next);
    }
    if (!extractAdminApiKeyToken(c)) {
      return operatorOnly(c, next);
    }
    const verified = await verifyAdminKeyForRequest(c, deps);
    if (!verified.ok) {
      return c.json(
        { error: verified.error, message: verified.message },
        verified.status,
      );
    }
    await next();
  };
}

function resolveActorId(c: Context): string | null {
  const user = c.get('user') as { id?: string } | null | undefined;
  if (user?.id) return user.id;
  return (c.get('adminKeyId') as string | null | undefined) ?? null;
}

/**
 * Scopes of the Admin Key that authenticated this request, or `null` when the
 * caller is an operator cookie session (which has full trust).
 */
function resolveCallerAdminScopes(c: Context): string[] | null {
  if (c.get('user')) return null;
  const scopes = c.get('adminKeyScopes') as string[] | undefined;
  return Array.isArray(scopes) ? scopes : [];
}

function denyScopeEscalation(
  c: Context,
  deps: AdminKeysRouteDeps,
  action: string,
  targetId: string | null,
  details: Record<string, unknown>,
): Response {
  const actorUserId = resolveActorId(c);
  deps.db.recordSecurityAudit({
    actorUserId,
    action: 'admin_key_scope_escalation_denied',
    targetType: 'admin_api_key',
    targetId: targetId ?? 'unknown',
    details: {
      attemptedAction: action,
      callerKeyId: c.get('adminKeyId') ?? null,
      ...details,
    },
  });
  return c.json(
    {
      error: 'admin_key_scope_escalation',
      message:
        '当前 Admin Key 无权创建、轮换或吊销超出自身 scope 的 Admin Key',
    },
    403,
  );
}

export function createAdminKeysRoutes(deps: AdminKeysRouteDeps): Hono {
  const router = new Hono();
  const repo = new AdminKeysRepo(deps.db);

  router.get('/', (c) => {
    return c.json({ keys: repo.listAdminKeys() });
  });

  router.post('/', async (c) => {
    const body = await c.req.json().catch(() => null);
    const parsed = createAdminKeySchema.safeParse(body);
    if (!parsed.success) {
      return c.json(
        {
          error: 'invalid_request',
          message: parsed.error.issues[0]?.message ?? '参数无效',
        },
        400,
      );
    }

    const requestedScopes = cleanAdminScopeList(parsed.data.scopes ?? []);
    const callerScopes = resolveCallerAdminScopes(c);
    if (!adminScopesCover(callerScopes, requestedScopes)) {
      return denyScopeEscalation(c, deps, 'create', null, {
        callerScopes,
        requestedScopes,
      });
    }

    const actorUserId = resolveActorId(c);
    const { record, plaintextKey } = repo.createAdminKey({
      name: parsed.data.name,
      scopes: requestedScopes,
      expiresAt: parsed.data.expiresAt ?? null,
      createdByUserId: actorUserId,
    });

    deps.db.recordSecurityAudit({
      actorUserId,
      action: 'admin_key_created',
      targetType: 'admin_api_key',
      targetId: record.id,
      details: {
        keyName: record.name,
        keyPrefix: record.keyPrefix,
        scopes: record.scopes,
        viaAdminKey: c.get('adminKeyId') != null,
      },
    });

    // 明文仅返回一次：列表与详情接口永不返回明文与 key_hash
    return c.json({ key: toPublicAdminKeyView(record), plaintextKey }, 201);
  });

  router.post('/:id/revoke', (c) => {
    const id = c.req.param('id');
    const existing = repo.getAdminKeyById(id);
    if (!existing) {
      return c.json({ error: 'not_found', message: 'Admin Key 不存在' }, 404);
    }
    const callerScopes = resolveCallerAdminScopes(c);
    if (!adminScopesCover(callerScopes, existing.scopes)) {
      return denyScopeEscalation(c, deps, 'revoke', id, {
        callerScopes,
        targetScopes: existing.scopes,
      });
    }
    const actorUserId = resolveActorId(c);
    repo.revokeAdminKey(id);

    deps.db.recordSecurityAudit({
      actorUserId,
      action: 'admin_key_revoked',
      targetType: 'admin_api_key',
      targetId: id,
      details: {
        keyName: existing.name,
        keyPrefix: existing.keyPrefix,
        viaAdminKey: c.get('adminKeyId') != null,
      },
    });

    const updated = repo.getAdminKeyById(id);
    return c.json({
      key: updated ? toPublicAdminKeyView(updated) : undefined,
    });
  });

  router.post('/:id/rotate', (c) => {
    const id = c.req.param('id');
    const existing = repo.getAdminKeyById(id);
    if (!existing) {
      return c.json({ error: 'not_found', message: 'Admin Key 不存在' }, 404);
    }
    const callerScopes = resolveCallerAdminScopes(c);
    if (!adminScopesCover(callerScopes, existing.scopes)) {
      return denyScopeEscalation(c, deps, 'rotate', id, {
        callerScopes,
        targetScopes: existing.scopes,
      });
    }
    const actorUserId = resolveActorId(c);
    const rotated = repo.rotateAdminKeySecret(id);
    if (!rotated) {
      return c.json(
        { error: 'invalid_request', message: '该 Admin Key 已停用，无法轮换' },
        400,
      );
    }

    deps.db.recordSecurityAudit({
      actorUserId,
      action: 'admin_key_rotated',
      targetType: 'admin_api_key',
      targetId: id,
      details: {
        keyName: rotated.record.name,
        previousKeyPrefix: existing.keyPrefix,
        newKeyPrefix: rotated.record.keyPrefix,
        viaAdminKey: c.get('adminKeyId') != null,
      },
    });

    // 明文仅返回一次
    return c.json({
      key: toPublicAdminKeyView(rotated.record),
      plaintextKey: rotated.plaintextKey,
    });
  });

  return router;
}
