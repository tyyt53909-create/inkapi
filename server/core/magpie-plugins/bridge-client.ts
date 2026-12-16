import { execFile, spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type {
  MagpiePluginAccountRecord,
  MagpiePluginsRepository,
} from '../../db/magpie-plugins-repo.js';
import type { ChannelQuotaSnapshot } from '../runtime-state.js';
import { normalizeHostnameLiteral } from '../ssrf.js';
import { readResponseTextStrict, upstreamRequest } from '../upstream-fetch.js';
import { normalizePluginUsageToQuotaSnapshot } from './native-host.js';

const execFileAsync = promisify(execFile);

export interface BridgeInstalledPlugin {
  name: string;
  packageName: string;
  providers: string[];
  enabled: boolean;
  version?: string;
}

export interface BridgeAccountQuotaWindow {
  name: string;
  used: number;
  remaining: number;
  resetsAt?: string;
}

export interface BridgeSignedInAccount {
  provider: string;
  name?: string;
  user: string;
  plan?: string;
  kind?: string;
  active?: boolean;
  on?: boolean;
  windows: BridgeAccountQuotaWindow[];
  models: string[];
}

export interface BridgeStatusSnapshot {
  cliAvailable: boolean;
  cliPath: string | null;
  cliVersion: string | null;
  gatewayReachable: boolean;
  gatewayUrl: string;
  installedPlugins: BridgeInstalledPlugin[];
  accounts: BridgeSignedInAccount[];
  modelsByProvider: Record<string, string[]>;
  error?: string;
}

export interface BridgeLoginSession {
  id: string;
  mode: 'bridge';
  bridgeKind: 'plugin' | 'account';
  providerId: string;
  methodLabel: string;
  accountLabel: string;
  status: 'pending' | 'awaiting_code' | 'success' | 'failed' | 'cancelled';
  url?: string;
  instructions?: string;
  deviceCode?: string;
  logs: string[];
  error?: string;
  accountId?: string;
  models?: string[];
  baseUrl: string;
  createdAt: number;
  updatedAt: number;
  _child?: ChildProcess;
}

const DEFAULT_MAGPIE_GATEWAY_URL = 'http://127.0.0.1:3425';
const SAFE_BRIDGE_ARG_RE = /^[@a-z0-9._:/-]+$/i;
const SESSION_TTL_MS = 15 * 60 * 1000;
const MAX_BRIDGE_RESPONSE_BYTES = 2 * 1024 * 1024;

function resolveConfiguredMagpieGatewayUrl(explicitUrl?: string): string {
  return (
    explicitUrl ||
    process.env.MAGPIE_GATEWAY_URL ||
    DEFAULT_MAGPIE_GATEWAY_URL
  )
    .trim()
    .replace(/\/+$/, '');
}

function isStrictLoopbackHost(rawHostname: string): boolean {
  const host = normalizeHostnameLiteral(rawHostname);
  return host === '127.0.0.1' || host === 'localhost' || host === '::1';
}

function defaultPortForProtocol(protocol: string): string {
  if (protocol === 'https:') return '443';
  if (protocol === 'http:') return '80';
  return '';
}

/**
 * Least-privilege loopback allowlist for the local Magpie Bridge daemon.
 * Permits loopback access ONLY when both target and trusted bridge origin use
 * http/https without userinfo, point strictly to `127.0.0.1`/`localhost`/`[::1]`,
 * and match protocol + port. Never opens RFC1918, link-local, CGNAT, or metadata IPs.
 */
function isAllowedLoopbackBridgeTarget(
  targetRawUrl: string,
  trustedBridgeOrigin?: string,
): boolean {
  if (!trustedBridgeOrigin) return false;
  let target: URL;
  let trusted: URL;
  try {
    target = new URL(targetRawUrl);
    trusted = new URL(trustedBridgeOrigin);
  } catch {
    return false;
  }
  if (
    (target.protocol !== 'http:' && target.protocol !== 'https:') ||
    target.protocol !== trusted.protocol
  ) {
    return false;
  }
  if (
    target.username ||
    target.password ||
    trusted.username ||
    trusted.password
  ) {
    return false;
  }
  if (
    !isStrictLoopbackHost(target.hostname) ||
    !isStrictLoopbackHost(trusted.hostname)
  ) {
    return false;
  }
  const targetPort = target.port || defaultPortForProtocol(target.protocol);
  const trustedPort = trusted.port || defaultPortForProtocol(trusted.protocol);
  return Boolean(targetPort) && targetPort === trustedPort;
}

async function readBridgeJson<T>(res: Response): Promise<T | null> {
  try {
    const text = await readResponseTextStrict(res, MAX_BRIDGE_RESPONSE_BYTES);
    return JSON.parse(text) as T;
  } catch {
    return null;
  }
}

function extractUrl(text: string): string | undefined {
  const m = /https?:\/\/[^\s"'<>)\]]+/i.exec(text);
  return m?.[0];
}

function extractDeviceCode(text: string): string | undefined {
  const patterns = [
    /(?:code(?:\s+is)?|enter\s+code)\s*[:：\-—]?\s*([A-Z0-9]{4}-[A-Z0-9]{4,6})/i,
    /\b([A-Z0-9]{4}-[A-Z0-9]{4})\b/,
  ];
  for (const re of patterns) {
    const m = re.exec(text);
    if (m?.[1]) return m[1].trim();
  }
  return undefined;
}

function stripAnsi(raw: string): string {
  return raw.replace(/\x1B\[[0-9;]*[a-zA-Z]/g, '');
}

export interface ProbeMagpieGatewayQuotaOptions {
  providerId?: string;
  accountUser?: string;
  /**
   * Explicit private-network decision from channel SSRF policy
   * (`shouldAllowPrivateNetworkForChannel`). When explicitly `false`,
   * fails closed even for loopback targets.
   */
  allowPrivateNetwork?: boolean;
  /**
   * Server-configured local Magpie Bridge origin (e.g. `http://127.0.0.1:3425`).
   * Used only when `allowPrivateNetwork` is omitted so operator bridge requests
   * can reach the configured loopback daemon without opening arbitrary private IPs.
   */
  trustedBridgeOrigin?: string;
}

export async function probeMagpieGatewayQuota(
  baseUrl: string,
  options?: ProbeMagpieGatewayQuotaOptions,
): Promise<ChannelQuotaSnapshot | null> {
  const cleanBase = baseUrl.trim().replace(/\/+$/, '');
  if (!cleanBase) return null;
  const quotaUrl = `${cleanBase}/v1/magpie/quotas`;
  const allowPrivateNetwork =
    options?.allowPrivateNetwork === true
      ? true
      : options?.allowPrivateNetwork === false
        ? false
        : isAllowedLoopbackBridgeTarget(
            quotaUrl,
            options?.trustedBridgeOrigin ?? resolveConfiguredMagpieGatewayUrl(),
          );
  try {
    const res = await upstreamRequest(quotaUrl, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(5_000),
      allowPrivateNetwork,
      redirectMode: 'manual',
    });
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      return null;
    }
    const json = await readBridgeJson<{
      data?: Array<Record<string, unknown>>;
    }>(res);
    const items = Array.isArray(json?.data) ? json.data : [];
    if (items.length === 0) return null;

    let match = items[0];
    if (options?.providerId) {
      const targetProv = options.providerId.trim().toLowerCase();
      const byProv = items.filter(
        (it) => String(it.provider ?? '').trim().toLowerCase() === targetProv,
      );
      if (byProv.length > 0) {
        if (options.accountUser) {
          const targetUser = options.accountUser.trim().toLowerCase();
          match =
            byProv.find(
              (it) => String(it.user ?? '').trim().toLowerCase() === targetUser,
            ) ?? byProv[0];
        } else {
          match = byProv[0];
        }
      }
    }
    return normalizePluginUsageToQuotaSnapshot(match);
  } catch {
    return null;
  }
}

export class MagpieBridgeClient {
  private readonly gatewayUrl: string;
  private readonly loginSessions = new Map<string, BridgeLoginSession>();

  constructor(
    private readonly repo: MagpiePluginsRepository,
    gatewayUrl?: string,
  ) {
    this.gatewayUrl = resolveConfiguredMagpieGatewayUrl(gatewayUrl);
  }

  public getGatewayUrl(): string {
    return this.gatewayUrl;
  }

  private pruneExpiredSessions(): void {
    const now = Date.now();
    for (const [id, s] of this.loginSessions) {
      if (now - s.updatedAt > SESSION_TTL_MS && !s._child) {
        this.loginSessions.delete(id);
      }
    }
  }

  public resolveMagpieBinary(): string | null {
    const candidates: string[] = [];
    if (process.env.MAGPIE_BIN?.trim()) {
      candidates.push(process.env.MAGPIE_BIN.trim());
    }
    candidates.push(
      path.join(os.homedir(), '.local', 'bin', 'magpie'),
      '/usr/local/bin/magpie',
      '/usr/bin/magpie',
    );
    for (const p of candidates) {
      try {
        if (fs.existsSync(p) && fs.statSync(p).isFile()) {
          return p;
        }
      } catch {
        // ignore
      }
    }
    // Check PATH segments
    const envPath = process.env.PATH || '';
    for (const dir of envPath.split(path.delimiter)) {
      if (!dir) continue;
      const full = path.join(dir, 'magpie');
      try {
        if (fs.existsSync(full) && fs.statSync(full).isFile()) {
          return full;
        }
      } catch {
        // ignore
      }
    }
    return null;
  }

  private async runCli(
    args: string[],
    timeoutMs = 30_000,
  ): Promise<{ stdout: string; stderr: string }> {
    const bin = this.resolveMagpieBinary();
    if (!bin) {
      throw new Error('本机未检测到 magpie CLI，请先安装 Magpie 或切换到「原生插件模式」');
    }
    return execFileAsync(bin, args, {
      timeout: timeoutMs,
      maxBuffer: 4 * 1024 * 1024,
      env: { ...process.env },
    });
  }

  public async getStatus(): Promise<BridgeStatusSnapshot> {
    const cliPath = this.resolveMagpieBinary();
    let cliVersion: string | null = null;
    let installedPlugins: BridgeInstalledPlugin[] = [];
    const accountsMap = new Map<string, BridgeSignedInAccount>();
    const modelsByProvider: Record<string, string[]> = {};
    let gatewayReachable = false;

    // 1. Check CLI status, plugins, and accounts
    if (cliPath) {
      try {
        const { stdout } = await this.runCli(['status'], 5_000);
        const m = /magpie\s+([0-9]+\.[0-9]+\.[0-9]+)/i.exec(stdout);
        cliVersion = m?.[1] ?? 'installed';
      } catch {
        cliVersion = 'installed';
      }

      try {
        const { stdout } = await this.runCli(['plugin', 'list', '--json'], 8_000);
        const parsed = JSON.parse(stdout || '[]') as unknown;
        if (Array.isArray(parsed)) {
          installedPlugins = parsed.map((raw) => {
            const p = (raw ?? {}) as Record<string, unknown>;
            const providers = Array.isArray(p.providers)
              ? p.providers.map((x) => String(x).trim()).filter(Boolean)
              : typeof p.provider === 'string' && p.provider.trim()
                ? [p.provider.trim()]
                : [];
            return {
              name: String(p.name ?? p.package ?? p.id ?? ''),
              packageName: String(p.package ?? p.name ?? p.id ?? ''),
              providers,
              enabled: p.enabled !== false && p.on !== false && p.disabled !== true,
              version: typeof p.version === 'string' ? p.version : undefined,
            };
          });
        }
      } catch {
        // ignore if empty or unavailable
      }

      try {
        const { stdout } = await this.runCli(['accounts', '--json'], 8_000);
        const parsed = JSON.parse(stdout || '[]') as unknown;
        if (Array.isArray(parsed)) {
          for (const raw of parsed) {
            const a = (raw ?? {}) as Record<string, unknown>;
            const provider = String(a.agent ?? a.provider ?? '').trim();
            const user = String(a.user ?? a.email ?? a.name ?? '').trim();
            if (!provider) continue;
            const key = `${provider}::${user}`;
            const windows: BridgeAccountQuotaWindow[] = Array.isArray(a.windows)
              ? a.windows.map((w) => {
                  const wo = (w ?? {}) as Record<string, unknown>;
                  return {
                    name: String(wo.name ?? ''),
                    used: Number(wo.used ?? 0),
                    remaining: Number(wo.remaining ?? 0),
                    resetsAt: typeof wo.resetsAt === 'string' ? wo.resetsAt : undefined,
                  };
                })
              : [];
            accountsMap.set(key, {
              provider,
              user: user || provider,
              plan: typeof a.plan === 'string' ? a.plan : undefined,
              kind: 'subscription',
              active: a.active !== false,
              on: a.on !== false,
              windows,
              models: [],
            });
          }
        }
      } catch {
        // ignore
      }
    }

    // 2. Check Magpie local gateway HTTP endpoints (/v1/models + /v1/magpie/quotas)
    const allowBridgeLoopback = isAllowedLoopbackBridgeTarget(
      this.gatewayUrl,
      this.gatewayUrl,
    );
    try {
      const [modelsRes, quotasRes] = await Promise.all([
        upstreamRequest(`${this.gatewayUrl}/v1/models`, {
          method: 'GET',
          headers: { Accept: 'application/json' },
          signal: AbortSignal.timeout(4_000),
          allowPrivateNetwork: allowBridgeLoopback,
          redirectMode: 'manual',
        }).catch(() => null),
        upstreamRequest(`${this.gatewayUrl}/v1/magpie/quotas`, {
          method: 'GET',
          headers: { Accept: 'application/json' },
          signal: AbortSignal.timeout(4_000),
          allowPrivateNetwork: allowBridgeLoopback,
          redirectMode: 'manual',
        }).catch(() => null),
      ]);

      if (modelsRes?.ok) {
        gatewayReachable = true;
        const mj = await readBridgeJson<{
          data?: Array<{ id?: string; owned_by?: string }>;
        }>(modelsRes);
        for (const item of mj?.data ?? []) {
          const id = String(item?.id ?? '').trim();
          if (!id) continue;
          const owner =
            String(item?.owned_by ?? '').trim() ||
            (id.includes('/') ? id.split('/')[0]! : 'default');
          if (!modelsByProvider[owner]) modelsByProvider[owner] = [];
          modelsByProvider[owner]!.push(id);
        }
      } else if (modelsRes) {
        await modelsRes.body?.cancel().catch(() => {});
      }

      if (quotasRes?.ok) {
        gatewayReachable = true;
        const qj = await readBridgeJson<{
          data?: Array<Record<string, unknown>>;
        }>(quotasRes);
        for (const raw of qj?.data ?? []) {
          const provider = String(raw.provider ?? '').trim();
          if (!provider) continue;
          const user = String(raw.user ?? raw.name ?? provider).trim();
          const key = `${provider}::${user}`;
          const windows: BridgeAccountQuotaWindow[] = Array.isArray(raw.windows)
            ? raw.windows.map((w) => {
                const wo = (w ?? {}) as Record<string, unknown>;
                return {
                  name: String(wo.name ?? ''),
                  used: Number(wo.used ?? 0),
                  remaining: Number(wo.remaining ?? 0),
                  resetsAt: typeof wo.resetsAt === 'string' ? wo.resetsAt : undefined,
                };
              })
            : [];
          const existing = accountsMap.get(key);
          accountsMap.set(key, {
            provider,
            name: typeof raw.name === 'string' ? raw.name : existing?.name,
            user: user || existing?.user || provider,
            plan: typeof raw.plan === 'string' ? raw.plan : existing?.plan,
            kind: typeof raw.kind === 'string' ? raw.kind : existing?.kind,
            active: existing?.active ?? true,
            on: existing?.on ?? true,
            windows: windows.length > 0 ? windows : (existing?.windows ?? []),
            models: modelsByProvider[provider] ?? [],
          });
        }
      } else if (quotasRes) {
        await quotasRes.body?.cancel().catch(() => {});
      }
    } catch {
      // gateway not running
    }

    // Attach models to all accounts
    const accounts = Array.from(accountsMap.values()).map((acc) => ({
      ...acc,
      models: modelsByProvider[acc.provider] ?? acc.models ?? [],
    }));

    return {
      cliAvailable: Boolean(cliPath),
      cliPath,
      cliVersion,
      gatewayReachable,
      gatewayUrl: this.gatewayUrl,
      installedPlugins,
      accounts,
      modelsByProvider,
    };
  }

  public async installPlugin(spec: string): Promise<{ output: string }> {
    const clean = spec.trim();
    if (!clean || !SAFE_BRIDGE_ARG_RE.test(clean)) {
      throw new Error(`无效的 Magpie 插件名: ${spec}`);
    }
    const { stdout, stderr } = await this.runCli(['plugin', 'add', clean], 120_000);
    return { output: stripAnsi(`${stdout}\n${stderr}`).trim() };
  }

  public async removePlugin(name: string): Promise<{ output: string }> {
    const clean = name.trim();
    if (!clean || !SAFE_BRIDGE_ARG_RE.test(clean)) {
      throw new Error(`无效的插件名: ${name}`);
    }
    const { stdout, stderr } = await this.runCli(['plugin', 'rm', clean], 30_000);
    return { output: stripAnsi(`${stdout}\n${stderr}`).trim() };
  }

  public async togglePlugin(
    name: string,
    enabled: boolean,
  ): Promise<{ output: string }> {
    const clean = name.trim();
    if (!clean || !SAFE_BRIDGE_ARG_RE.test(clean)) {
      throw new Error(`无效的插件名: ${name}`);
    }
    const { stdout, stderr } = await this.runCli(
      ['plugin', enabled ? 'on' : 'off', clean],
      15_000,
    );
    return { output: stripAnsi(`${stdout}\n${stderr}`).trim() };
  }

  public async startLogin(params: {
    bridgeKind: 'plugin' | 'account';
    providerId: string;
    method?: string;
    accountLabel?: string;
  }): Promise<BridgeLoginSession> {
    this.pruneExpiredSessions();
    const bin = this.resolveMagpieBinary();
    if (!bin) {
      throw new Error('本机未检测到 magpie CLI，请先安装 Magpie 或使用「原生插件模式」');
    }
    const provider = params.providerId.trim();
    if (!provider || !SAFE_BRIDGE_ARG_RE.test(provider)) {
      throw new Error(`无效的提供商标识: ${params.providerId}`);
    }

    const args =
      params.bridgeKind === 'account'
        ? ['accounts', 'add', provider]
        : [
            'plugin',
            'login',
            provider,
            ...(params.method && SAFE_BRIDGE_ARG_RE.test(params.method)
              ? [params.method]
              : []),
            '--no-open',
          ];

    const sessionId = `mbs_${crypto.randomBytes(8).toString('hex')}`;
    const now = Date.now();
    const session: BridgeLoginSession = {
      id: sessionId,
      mode: 'bridge',
      bridgeKind: params.bridgeKind,
      providerId: provider,
      methodLabel:
        params.bridgeKind === 'account'
          ? `Magpie 内置订阅 (${provider})`
          : `Magpie 插件登录 (${provider})`,
      accountLabel: params.accountLabel?.trim() || `${provider} (Magpie)`,
      status: 'pending',
      logs: [],
      baseUrl: this.gatewayUrl,
      createdAt: now,
      updatedAt: now,
    };

    const child = spawn(bin, args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: {
        ...process.env,
        BROWSER: 'echo',
        NO_COLOR: '1',
      },
    });
    session._child = child;
    this.loginSessions.set(sessionId, session);

    const handleChunk = (buf: Buffer) => {
      const text = stripAnsi(buf.toString('utf8'));
      const lines = text
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean);
      for (const line of lines) {
        session.logs.push(line);
        if (session.logs.length > 60) session.logs.shift();
        const foundUrl = extractUrl(line);
        if (foundUrl && !session.url) {
          session.url = foundUrl;
        }
        const foundCode = extractDeviceCode(line);
        if (foundCode && !session.deviceCode) {
          session.deviceCode = foundCode;
        }
        if (
          /paste|enter\s+(?:the\s+)?(?:code|token|key|redirect)|callback\s+url/i.test(
            line,
          )
        ) {
          session.status = 'awaiting_code';
        }
      }
      if (!session.instructions && session.logs.length > 0) {
        session.instructions = session.logs.slice(-3).join(' · ');
      }
      session.updatedAt = Date.now();
    };

    child.stdout?.on('data', handleChunk);
    child.stderr?.on('data', handleChunk);

    const timeoutTimer = setTimeout(() => {
      if (session._child) {
        session._child.kill('SIGTERM');
        session.status = 'failed';
        session.error = '登录超时（10 分钟内未完成）';
        session.updatedAt = Date.now();
      }
    }, 10 * 60 * 1000);

    child.on('error', (err) => {
      clearTimeout(timeoutTimer);
      session._child = undefined;
      if (session.status !== 'cancelled') {
        session.status = 'failed';
        session.error = err.message;
        session.updatedAt = Date.now();
      }
    });

    child.on('close', (code) => {
      clearTimeout(timeoutTimer);
      session._child = undefined;
      if (session.status === 'cancelled') return;
      if (code === 0) {
        void this.finalizeBridgeLogin(session);
      } else {
        session.status = 'failed';
        session.error =
          session.logs.slice(-2).join(' | ') || `magpie 登录进程退出 (code=${code})`;
        session.updatedAt = Date.now();
      }
    });

    // Wait briefly (up to 1.5s) so initial OAuth URL / device code is already captured in the first response
    await new Promise<void>((resolve) => {
      const checkInterval = setInterval(() => {
        if (
          session.url ||
          session.deviceCode ||
          session.status === 'success' ||
          session.status === 'failed' ||
          session.status === 'awaiting_code'
        ) {
          clearInterval(checkInterval);
          clearTimeout(waitCap);
          resolve();
        }
      }, 150);
      const waitCap = setTimeout(() => {
        clearInterval(checkInterval);
        resolve();
      }, 1500);
    });

    return session;
  }

  private async finalizeBridgeLogin(session: BridgeLoginSession): Promise<void> {
    try {
      const status = await this.getStatus();
      const matchingAccount = status.accounts.find(
        (a) => a.provider.toLowerCase() === session.providerId.toLowerCase(),
      );
      const models =
        status.modelsByProvider[session.providerId] ??
        matchingAccount?.models ??
        [];
      const label =
        matchingAccount?.user && matchingAccount.user !== session.providerId
          ? `${matchingAccount.name || session.providerId} (${matchingAccount.user})`
          : session.accountLabel;

      const saved = this.saveBridgeAccount({
        providerId: session.providerId,
        accountLabel: label,
        user: matchingAccount?.user,
        plan: matchingAccount?.plan,
        providerName: matchingAccount?.name || session.providerId,
        models,
      });

      session.status = 'success';
      session.accountId = saved.id;
      session.accountLabel = saved.accountLabel;
      session.models = models;
      session.updatedAt = Date.now();
    } catch (err) {
      session.status = 'failed';
      session.error = err instanceof Error ? err.message : String(err);
      session.updatedAt = Date.now();
    }
  }

  public saveBridgeAccount(params: {
    providerId: string;
    accountLabel: string;
    user?: string;
    plan?: string;
    providerName?: string;
    models?: string[];
  }): MagpiePluginAccountRecord {
    const existing = this.repo
      .listAccounts({ mode: 'bridge', providerId: params.providerId })
      .find(
        (a) =>
          (params.user && a.extra.magpieAccountUser === params.user) ||
          a.accountLabel === params.accountLabel,
      );
    return this.repo.upsertAccount({
      id: existing?.id,
      mode: 'bridge',
      pluginId: `magpie-bridge:${params.providerId}`,
      providerId: params.providerId,
      accountLabel: params.accountLabel,
      authType: 'bridge',
      auth: null,
      extra: {
        baseUrl: this.gatewayUrl,
        magpieGatewayUrl: this.gatewayUrl,
        magpieAccountUser: params.user,
        plan: params.plan,
        providerName: params.providerName || params.providerId,
        models: (params.models ?? []).slice(0, 200),
      },
      channelId: existing?.channelId ?? null,
    });
  }

  public getLoginSession(sessionId: string): BridgeLoginSession | undefined {
    this.pruneExpiredSessions();
    return this.loginSessions.get(sessionId);
  }

  public submitLoginCode(sessionId: string, code: string): BridgeLoginSession {
    const session = this.loginSessions.get(sessionId);
    if (!session) {
      throw new Error('登录会话不存在或已过期');
    }
    if (!session._child || !session._child.stdin || session._child.killed) {
      throw new Error('登录进程已结束，无法提交授权码');
    }
    session._child.stdin.write(`${code.trim()}\n`);
    session.status = 'pending';
    session.updatedAt = Date.now();
    return session;
  }

  public cancelLoginSession(sessionId: string): boolean {
    const session = this.loginSessions.get(sessionId);
    if (!session) return false;
    session.status = 'cancelled';
    if (session._child && !session._child.killed) {
      session._child.kill('SIGTERM');
    }
    session._child = undefined;
    session.updatedAt = Date.now();
    return true;
  }
}
