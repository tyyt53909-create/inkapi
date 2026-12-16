import type { Hono } from 'hono';
import { z } from 'zod';
import type { ChannelsRouteDeps } from './schemas.js';

const installSchema = z.object({
  mode: z.enum(['native', 'bridge']).default('native'),
  packageName: z.string().trim().min(1).max(240),
});

const uninstallSchema = z.object({
  mode: z.enum(['native', 'bridge']).default('native'),
  pluginId: z.string().trim().min(1).max(240),
});

const toggleSchema = z.object({
  mode: z.enum(['native', 'bridge']).default('native'),
  pluginId: z.string().trim().min(1).max(240),
  enabled: z.boolean(),
});

const loginStartSchema = z.object({
  mode: z.enum(['native', 'bridge']).default('native'),
  pluginId: z.string().trim().max(240).optional(),
  providerId: z.string().trim().min(1).max(120),
  methodIndex: z.number().int().min(0).max(20).optional(),
  method: z.string().trim().max(80).optional(),
  bridgeKind: z.enum(['plugin', 'account']).optional(),
  inputs: z.record(z.string(), z.string()).optional(),
  accountLabel: z.string().trim().max(120).optional(),
});

const submitCodeSchema = z.object({
  code: z.string().trim().min(1).max(4096),
});

const bridgeImportAccountSchema = z.object({
  providerId: z.string().trim().min(1).max(120),
  user: z.string().trim().max(200).optional(),
  plan: z.string().trim().max(80).optional(),
  providerName: z.string().trim().max(120).optional(),
  accountLabel: z.string().trim().max(160).optional(),
  models: z.array(z.string().trim().min(1)).max(200).optional(),
});

export function registerMagpiePluginRoutes(
  router: Hono,
  deps: ChannelsRouteDeps,
): void {
  const getManager = () => deps.magpiePlugins;

  router.get('/magpie-plugins/catalog', async (c) => {
    const manager = getManager();
    if (!manager) {
      return c.json({ error: 'Magpie 插件系统未初始化' }, 503);
    }
    const refresh =
      c.req.query('refresh') === '1' || c.req.query('refresh') === 'true';
    const catalog = await manager.getCatalog(refresh);
    return c.json(catalog);
  });

  router.get('/magpie-plugins/status', async (c) => {
    const manager = getManager();
    if (!manager) {
      return c.json({ error: 'Magpie 插件系统未初始化' }, 503);
    }
    const status = await manager.getStatus();
    return c.json(status);
  });

  router.post('/magpie-plugins/install', async (c) => {
    const manager = getManager();
    if (!manager) {
      return c.json({ error: 'Magpie 插件系统未初始化' }, 503);
    }
    const body = await c.req.json().catch(() => null);
    const parsed = installSchema.safeParse(body);
    if (!parsed.success) {
      return c.json(
        { error: '请求参数无效', details: parsed.error.flatten() },
        400,
      );
    }
    try {
      if (parsed.data.mode === 'native') {
        const res = await manager.nativeHost.installPlugin(
          parsed.data.packageName,
        );
        return c.json({
          ok: true,
          mode: 'native',
          plugin: res.plugin,
          providers: res.providers,
        });
      }
      const res = await manager.bridge.installPlugin(parsed.data.packageName);
      return c.json({
        ok: true,
        mode: 'bridge',
        output: res.output,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : '安装插件失败';
      return c.json({ ok: false, error: message, message }, 400);
    }
  });

  router.post('/magpie-plugins/uninstall', async (c) => {
    const manager = getManager();
    if (!manager) {
      return c.json({ error: 'Magpie 插件系统未初始化' }, 503);
    }
    const body = await c.req.json().catch(() => null);
    const parsed = uninstallSchema.safeParse(body);
    if (!parsed.success) {
      return c.json(
        { error: '请求参数无效', details: parsed.error.flatten() },
        400,
      );
    }
    try {
      if (parsed.data.mode === 'native') {
        const deleted = manager.nativeHost.uninstallPlugin(
          parsed.data.pluginId,
        );
        return c.json({ ok: deleted, mode: 'native' });
      }
      const res = await manager.bridge.removePlugin(parsed.data.pluginId);
      return c.json({ ok: true, mode: 'bridge', output: res.output });
    } catch (err) {
      const message = err instanceof Error ? err.message : '卸载插件失败';
      return c.json({ ok: false, error: message, message }, 400);
    }
  });

  router.post('/magpie-plugins/toggle', async (c) => {
    const manager = getManager();
    if (!manager) {
      return c.json({ error: 'Magpie 插件系统未初始化' }, 503);
    }
    const body = await c.req.json().catch(() => null);
    const parsed = toggleSchema.safeParse(body);
    if (!parsed.success) {
      return c.json(
        { error: '请求参数无效', details: parsed.error.flatten() },
        400,
      );
    }
    try {
      if (parsed.data.mode === 'native') {
        const updated = manager.repo.setPluginEnabled(
          parsed.data.pluginId,
          parsed.data.enabled,
        );
        if (!updated) {
          return c.json({ error: '插件不存在' }, 404);
        }
        return c.json({ ok: true, mode: 'native', plugin: updated });
      }
      const res = await manager.bridge.togglePlugin(
        parsed.data.pluginId,
        parsed.data.enabled,
      );
      return c.json({ ok: true, mode: 'bridge', output: res.output });
    } catch (err) {
      return c.json(
        {
          ok: false,
          error: err instanceof Error ? err.message : '切换插件状态失败',
        },
        400,
      );
    }
  });

  router.post('/magpie-plugins/login/start', async (c) => {
    const manager = getManager();
    if (!manager) {
      return c.json({ error: 'Magpie 插件系统未初始化' }, 503);
    }
    const body = await c.req.json().catch(() => null);
    const parsed = loginStartSchema.safeParse(body);
    if (!parsed.success) {
      return c.json(
        { error: '请求参数无效', details: parsed.error.flatten() },
        400,
      );
    }
    try {
      if (parsed.data.mode === 'native') {
        const session = await manager.nativeHost.startLogin({
          pluginId: parsed.data.pluginId,
          providerId: parsed.data.providerId,
          methodIndex: parsed.data.methodIndex,
          inputs: parsed.data.inputs,
          accountLabel: parsed.data.accountLabel,
        });
        return c.json({
          ok: true,
          session: manager.formatLoginSession(session),
        });
      }
      const session = await manager.bridge.startLogin({
        bridgeKind: parsed.data.bridgeKind ?? 'plugin',
        providerId: parsed.data.providerId,
        method: parsed.data.method,
        accountLabel: parsed.data.accountLabel,
      });
      return c.json({
        ok: true,
        session: manager.formatLoginSession(session),
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : '发起订阅登录失败';
      return c.json({ ok: false, error: message, message }, 400);
    }
  });

  router.get('/magpie-plugins/login/:sessionId', (c) => {
    const manager = getManager();
    if (!manager) {
      return c.json({ error: 'Magpie 插件系统未初始化' }, 503);
    }
    const session = manager.getLoginSession(c.req.param('sessionId'));
    if (!session) {
      return c.json({ error: '登录会话不存在或已过期' }, 404);
    }
    return c.json({ ok: true, session });
  });

  router.post('/magpie-plugins/login/:sessionId/code', async (c) => {
    const manager = getManager();
    if (!manager) {
      return c.json({ error: 'Magpie 插件系统未初始化' }, 503);
    }
    const body = await c.req.json().catch(() => null);
    const parsed = submitCodeSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: '请输入有效的授权码或回调链接' }, 400);
    }
    try {
      const session = await manager.submitLoginCode(
        c.req.param('sessionId'),
        parsed.data.code,
      );
      return c.json({ ok: true, session });
    } catch (err) {
      const message = err instanceof Error ? err.message : '提交授权码失败';
      return c.json({ ok: false, error: message, message }, 400);
    }
  });

  router.post('/magpie-plugins/login/:sessionId/cancel', (c) => {
    const manager = getManager();
    if (!manager) {
      return c.json({ error: 'Magpie 插件系统未初始化' }, 503);
    }
    const ok = manager.cancelLoginSession(c.req.param('sessionId'));
    return c.json({ ok });
  });

  router.post('/magpie-plugins/bridge/import-account', async (c) => {
    const manager = getManager();
    if (!manager) {
      return c.json({ error: 'Magpie 插件系统未初始化' }, 503);
    }
    const body = await c.req.json().catch(() => null);
    const parsed = bridgeImportAccountSchema.safeParse(body);
    if (!parsed.success) {
      return c.json(
        { error: '请求参数无效', details: parsed.error.flatten() },
        400,
      );
    }
    const { providerId, user, plan, providerName, accountLabel, models } =
      parsed.data;
    const label =
      accountLabel ||
      (user && user !== providerId
        ? `${providerName || providerId} (${user})`
        : `${providerName || providerId} (Magpie)`);
    const saved = manager.bridge.saveBridgeAccount({
      providerId,
      accountLabel: label,
      user,
      plan,
      providerName,
      models,
    });
    return c.json({
      ok: true,
      account: manager.repo.toPublicAccount(saved),
      gatewayUrl: manager.bridge.getGatewayUrl(),
    });
  });

  router.delete('/magpie-plugins/accounts/:accountId', (c) => {
    const manager = getManager();
    if (!manager) {
      return c.json({ error: 'Magpie 插件系统未初始化' }, 503);
    }
    const ok = manager.repo.deleteAccount(c.req.param('accountId'));
    return c.json({ ok });
  });

  router.post('/magpie-plugins/accounts/:accountId/models', async (c) => {
    const manager = getManager();
    if (!manager) {
      return c.json({ error: 'Magpie 插件系统未初始化' }, 503);
    }
    try {
      const models = await manager.listModelsForAccount(
        c.req.param('accountId'),
      );
      return c.json({ ok: true, models });
    } catch (err) {
      return c.json(
        {
          ok: false,
          error: err instanceof Error ? err.message : '拉取插件模型失败',
        },
        400,
      );
    }
  });

  router.post('/magpie-plugins/accounts/:accountId/quota', async (c) => {
    const manager = getManager();
    if (!manager) {
      return c.json({ error: 'Magpie 插件系统未初始化' }, 503);
    }
    try {
      const accountId = c.req.param('accountId');
      const acc = manager.repo.getAccount(accountId);
      if (!acc) {
        return c.json({ error: '订阅账号不存在' }, 404);
      }
      const quota = await manager.probeQuotaForAccount(acc.id);
      return c.json({ ok: Boolean(quota), quota });
    } catch (err) {
      return c.json(
        {
          ok: false,
          error: err instanceof Error ? err.message : '拉取订阅配额失败',
        },
        400,
      );
    }
  });
}
