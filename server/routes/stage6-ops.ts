import { Hono, type Context, type MiddlewareHandler } from 'hono';
import { getCookie } from 'hono/cookie';
import {
  BatchParseError,
  executeBatchChannelImport,
  executeBatchChannelTests,
  parseBatchChannelInput,
  type BatchChannelActor,
  type BatchChannelDefaults,
  type BatchChannelFormat,
  type BatchChannelProbeFn,
  type DuplicateNamePolicy,
} from '../core/batch-channels.js';
import type { AlertNotifier } from '../core/notifier.js';
import {
  buildMerchantReconciliationStatement,
  buildOperatorReconciliationStatement,
  formatMerchantReconciliationCsv,
  formatOperatorReconciliationCsv,
} from '../core/reconciliation-export.js';
import type { OutboundDnsLookup } from '../core/ssrf.js';
import { getBeijingDateKey } from '../core/time.js';
import type { IdentityRepository, MerchantRecord } from '../db/identity-repo.js';
import type { MerchantPortalRepository } from '../db/merchant-portal-repo.js';
import type { FlashRepository } from '../db/repositories.js';
import type { FlashDatabase } from '../db/sqlite.js';
import {
  SESSION_COOKIE_NAME,
  buildAuthenticatedUser,
  type AuthenticatedUser,
} from './auth.js';

export interface Stage6OpsRouteDeps {
  db: FlashDatabase;
  repo: FlashRepository;
  identity: IdentityRepository;
  merchantPortal?: MerchantPortalRepository;
  notifier?: AlertNotifier;
  requireOperatorMiddleware?: MiddlewareHandler;
  probeFn?: BatchChannelProbeFn;
  dnsLookup?: OutboundDnsLookup;
}

const VALID_FORMATS = new Set<BatchChannelFormat>(['json', 'csv', 'lines']);
const VALID_DUP_POLICIES = new Set<DuplicateNamePolicy>(['skip', 'suffix', 'error']);
const MAX_BATCH_BODY_BYTES = 512 * 1024;
const EXPORT_SECURITY_HEADERS = {
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
};

function isMerchantSelfServiceDisabled(db: FlashDatabase): boolean {
  return !db.getSystemSettings().featureFlags.merchantSelfService;
}

async function readJsonBodyLimited(
  c: Context,
  maxBytes = MAX_BATCH_BODY_BYTES,
): Promise<{ ok: true; data: unknown } | { ok: false; status: 400 | 413; error: string; message: string }> {
  const rawLen = Number(c.req.header('content-length'));
  if (Number.isFinite(rawLen) && rawLen > maxBytes) {
    return { ok: false, status: 413, error: 'payload_too_large', message: '请求体大小不能超过 512 KB' };
  }
  let text = '';
  const bodyStream = c.req.raw.body;
  if (bodyStream) {
    const reader = bodyStream.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          total += value.byteLength;
          if (total > maxBytes) {
            await reader.cancel().catch(() => {});
            return { ok: false, status: 413, error: 'payload_too_large', message: '请求体大小不能超过 512 KB' };
          }
          chunks.push(value);
        }
      }
    } catch {
      return { ok: false, status: 400, error: 'invalid_request', message: '读取请求体失败' };
    }
    text = Buffer.concat(chunks).toString('utf8');
  } else {
    text = await c.req.text().catch(() => '');
    if (Buffer.byteLength(text, 'utf8') > maxBytes) {
      return { ok: false, status: 413, error: 'payload_too_large', message: '请求体大小不能超过 512 KB' };
    }
  }
  try {
    return { ok: true, data: JSON.parse(text) };
  } catch {
    return { ok: false, status: 400, error: 'invalid_request', message: '请求体必须为合法 JSON 对象' };
  }
}

function resolveSessionUser(c: Context, identity: IdentityRepository): AuthenticatedUser | null {
  const existing = c.get('user');
  if (existing) return existing;
  const rawToken = getCookie(c, SESSION_COOKIE_NAME);
  if (!rawToken) return null;
  const session = identity.getSessionByToken(rawToken, Date.now());
  if (!session) return null;
  const user = identity.getUserById(session.userId);
  if (!user || user.status !== 'active') return null;
  return buildAuthenticatedUser(identity, user);
}

function resolveOwnedMerchant(
  c: Context,
  user: AuthenticatedUser,
  identity: IdentityRepository,
): { ok: true; merchant: MerchantRecord } | { ok: false; status: 403; error: string; message: string } {
  const owned = identity.listMerchantsByOwner(user.id);
  if (owned.length === 0) {
    return { ok: false, status: 403, error: 'merchant_required', message: '当前账号尚未开通商家权限' };
  }
  const queryId = c.req.query('merchantId')?.trim() || '';
  const headerId = c.req.header('x-merchant-id')?.trim() || '';
  if (queryId && headerId && queryId !== headerId) {
    return { ok: false, status: 403, error: 'forbidden', message: '无权访问其他商家工作台' };
  }
  const requestedId = queryId || headerId;
  if (requestedId) {
    const matched = owned.find((m) => m.id === requestedId);
    if (!matched) {
      return { ok: false, status: 403, error: 'forbidden', message: '无权访问其他商家工作台' };
    }
    return { ok: true, merchant: matched };
  }
  return { ok: true, merchant: owned[0]! };
}

function parseOptionalEpochMs(raw: string | undefined): number | undefined {
  if (!raw || !raw.trim()) return undefined;
  const trimmed = raw.trim();
  if (/^\d+$/.test(trimmed)) {
    const n = Number(trimmed);
    return Number.isFinite(n) ? n : undefined;
  }
  const parsed = Date.parse(trimmed);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function parseBatchImportBody(body: unknown) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { ok: false as const, message: '请求体必须为 JSON 对象' };
  }
  const obj = body as Record<string, unknown>;
  const items = Array.isArray(obj.items)
    ? obj.items
    : Array.isArray(obj.channels)
      ? obj.channels
      : undefined;
  const rawText = typeof obj.rawText === 'string' ? obj.rawText : '';
  const formatRaw = (
    typeof obj.format === 'string' && obj.format.trim()
      ? obj.format.trim().toLowerCase()
      : items
        ? 'json'
        : 'lines'
  ) as BatchChannelFormat;
  if (!VALID_FORMATS.has(formatRaw)) {
    return { ok: false as const, message: `不支持的导入格式: ${String(obj.format)}` };
  }
  const dupRaw = (
    typeof obj.onDuplicateName === 'string' && obj.onDuplicateName.trim()
      ? obj.onDuplicateName.trim().toLowerCase()
      : 'skip'
  ) as DuplicateNamePolicy;
  if (!VALID_DUP_POLICIES.has(dupRaw)) {
    return { ok: false as const, message: `不支持的重名策略: ${String(obj.onDuplicateName)}` };
  }
  const defaults =
    obj.defaults && typeof obj.defaults === 'object' && !Array.isArray(obj.defaults)
      ? (obj.defaults as BatchChannelDefaults)
      : undefined;
  return {
    ok: true as const,
    format: formatRaw,
    rawText,
    items,
    defaults,
    dryRun: obj.dryRun === true,
    onDuplicateName: dupRaw,
  };
}

function parseBatchTestBody(body: unknown) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { ok: false as const, error: 'invalid_request', message: '请求体必须为 JSON 对象' };
  }
  const obj = body as Record<string, unknown>;
  if (!Array.isArray(obj.channelIds)) {
    return { ok: false as const, error: 'invalid_request', message: '请提供 channelIds 数组' };
  }
  if (obj.channelIds.length > 50) {
    return { ok: false as const, error: 'batch_limit_exceeded', message: '单次批量测活渠道数不能超过 50 个' };
  }
  return {
    ok: true as const,
    channelIds: obj.channelIds.map((v) => String(v ?? '').trim()).filter(Boolean),
    concurrency: typeof obj.concurrency === 'number' && Number.isFinite(obj.concurrency) ? obj.concurrency : undefined,
    timeoutMs: typeof obj.timeoutMs === 'number' && Number.isFinite(obj.timeoutMs) ? obj.timeoutMs : undefined,
  };
}

export function createStage6OpsRoutes(deps: Stage6OpsRouteDeps): Hono {
  const router = new Hono();

  const defaultOperatorGuard: MiddlewareHandler = async (c, next) => {
    const user = resolveSessionUser(c, deps.identity);
    if (!user) {
      if (c.get('authRemotePasswordRequired')) {
        return c.json({ error: 'admin_password_required', message: '请先设置管理员密码并登录' }, 403);
      }
      return c.json({ error: 'unauthorized', message: '请先登录管理控制台' }, 401);
    }
    if (user.mustChangePassword) {
      return c.json(
        {
          error: 'password_change_required',
          message: '当前账号需要先修改初始密码后才能访问管理接口',
        },
        403,
      );
    }
    if (user.role !== 'operator') {
      return c.json({ error: 'forbidden', message: '需要运营方权限才能访问此接口' }, 403);
    }
    c.set('user', user);
    await next();
  };

  const operatorGuard = deps.requireOperatorMiddleware ?? defaultOperatorGuard;

  const handleBatchImport = async (c: Context, actor: BatchChannelActor) => {
    const rawBody = await readJsonBodyLimited(c);
    if (!rawBody.ok) return c.json({ error: rawBody.error, message: rawBody.message }, rawBody.status);
    const parsed = parseBatchImportBody(rawBody.data);
    if (!parsed.ok) return c.json({ error: 'invalid_request', message: parsed.message }, 400);
    try {
      const items = parseBatchChannelInput({
        format: parsed.format,
        rawText: parsed.rawText,
        items: parsed.items,
        defaults: parsed.defaults,
      });
      const result = await executeBatchChannelImport({
        db: deps.db,
        repo: deps.repo,
        actor,
        items,
        defaults: parsed.defaults,
        dryRun: parsed.dryRun,
        onDuplicateName: parsed.onDuplicateName,
        dnsLookup: deps.dnsLookup,
      });
      return c.json(result, 200);
    } catch (err) {
      if (err instanceof BatchParseError) {
        return c.json({ error: err.code, message: err.message }, 400);
      }
      throw err;
    }
  };

  const handleBatchTest = async (c: Context, actor: BatchChannelActor) => {
    const rawBody = await readJsonBodyLimited(c);
    if (!rawBody.ok) return c.json({ error: rawBody.error, message: rawBody.message }, rawBody.status);
    const parsed = parseBatchTestBody(rawBody.data);
    if (!parsed.ok) return c.json({ error: parsed.error, message: parsed.message }, 400);
    try {
      const result = await executeBatchChannelTests({
        repo: deps.repo,
        actor,
        channelIds: parsed.channelIds,
        concurrency: parsed.concurrency,
        timeoutMs: parsed.timeoutMs,
        probeFn: deps.probeFn,
        dnsLookup: deps.dnsLookup,
      });
      return c.json(result, 200);
    } catch (err) {
      if (err instanceof BatchParseError) {
        return c.json({ error: err.code, message: err.message }, 400);
      }
      throw err;
    }
  };

  const resolveMerchantContext = (c: Context) => {
    const user = resolveSessionUser(c, deps.identity);
    if (!user) return { ok: false as const, status: 401 as const, error: 'unauthorized', message: '请先登录' };
    if (user.mustChangePassword) {
      return {
        ok: false as const,
        status: 403 as const,
        error: 'password_change_required',
        message: '当前账号需要先修改初始密码后才能访问商家接口',
      };
    }
    if (isMerchantSelfServiceDisabled(deps.db)) {
      return { ok: false as const, status: 403 as const, error: 'feature_disabled', message: '商家自助工作台当前已关闭' };
    }
    const resolved = resolveOwnedMerchant(c, user, deps.identity);
    if (!resolved.ok) return resolved;
    return { ok: true as const, user, merchant: resolved.merchant };
  };

  // Operator routes
  router.post('/api/channels/batch-import', operatorGuard, (c) =>
    handleBatchImport(c, { mode: 'operator' }),
  );

  router.post('/api/channels/batch-test', operatorGuard, (c) =>
    handleBatchTest(c, { mode: 'operator' }),
  );

  router.get('/api/reconciliation/export', operatorGuard, (c) => {
    const format = (c.req.query('format') || 'json').trim().toLowerCase();
    if (format !== 'json' && format !== 'csv') {
      return c.json({ error: 'invalid_request', message: 'format 仅支持 json 或 csv' }, 400);
    }
    const rawDays = Number(c.req.query('days') ?? 30);
    const statement = buildOperatorReconciliationStatement({
      db: deps.db,
      days: Number.isFinite(rawDays) ? rawDays : 30,
      startAt: parseOptionalEpochMs(c.req.query('startAt')),
      endAt: parseOptionalEpochMs(c.req.query('endAt')),
      merchantId: c.req.query('merchantId')?.trim() || undefined,
    });
    if (format === 'csv') {
      const ymd = getBeijingDateKey(Date.now()).replace(/-/g, '');
      return c.body(formatOperatorReconciliationCsv(statement), 200, {
        ...EXPORT_SECURITY_HEADERS,
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': `attachment; filename="flash-studio-reconciliation-${ymd}.csv"`,
      });
    }
    return c.json(statement, 200, EXPORT_SECURITY_HEADERS);
  });

  // Merchant self-service routes
  router.post('/api/merchant/channels/batch-import', (c) => {
    const ctx = resolveMerchantContext(c);
    if (!ctx.ok) return c.json({ error: ctx.error, message: ctx.message }, ctx.status);
    if (ctx.merchant.status !== 'active') {
      return c.json({ error: 'merchant_suspended', message: '商家账号已被停用，暂不可导入渠道' }, 403);
    }
    return handleBatchImport(c, { mode: 'merchant', merchantId: ctx.merchant.id, ownerUserId: ctx.user.id });
  });

  router.post('/api/merchant/channels/batch-test', (c) => {
    const ctx = resolveMerchantContext(c);
    if (!ctx.ok) return c.json({ error: ctx.error, message: ctx.message }, ctx.status);
    if (ctx.merchant.status !== 'active') {
      return c.json({ error: 'merchant_suspended', message: '商家账号已被停用，暂不可批量测活渠道' }, 403);
    }
    return handleBatchTest(c, { mode: 'merchant', merchantId: ctx.merchant.id, ownerUserId: ctx.user.id });
  });

  router.get('/api/merchant/reconciliation/export', (c) => {
    const ctx = resolveMerchantContext(c);
    if (!ctx.ok) return c.json({ error: ctx.error, message: ctx.message }, ctx.status);
    const format = (c.req.query('format') || 'json').trim().toLowerCase();
    if (format !== 'json' && format !== 'csv') {
      return c.json({ error: 'invalid_request', message: 'format 仅支持 json 或 csv' }, 400);
    }
    const rawDays = Number(c.req.query('days') ?? 30);
    const statement = buildMerchantReconciliationStatement({
      db: deps.db,
      merchantId: ctx.merchant.id,
      days: Number.isFinite(rawDays) ? rawDays : 30,
      startAt: parseOptionalEpochMs(c.req.query('startAt')),
      endAt: parseOptionalEpochMs(c.req.query('endAt')),
    });
    if (format === 'csv') {
      const ymd = getBeijingDateKey(Date.now()).replace(/-/g, '');
      return c.body(formatMerchantReconciliationCsv(statement), 200, {
        ...EXPORT_SECURITY_HEADERS,
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': `attachment; filename="flash-studio-merchant-reconciliation-${ymd}.csv"`,
      });
    }
    return c.json(statement, 200, EXPORT_SECURITY_HEADERS);
  });

  return router;
}
