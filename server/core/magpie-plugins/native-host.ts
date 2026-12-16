import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import type {
  MagpiePluginAccountRecord,
  MagpiePluginAuthPayload,
  MagpiePluginRecord,
  MagpiePluginsRepository,
} from '../../db/magpie-plugins-repo.js';
import type { ChannelProtocol } from '../presets.js';
import type { ChannelQuotaSnapshot, UsageWindowMeter } from '../runtime-state.js';
import { upstreamRequest } from '../upstream-fetch.js';
import { resolveCommunityPackageSpec } from './catalog.js';

const execFileAsync = promisify(execFile);

export interface PluginPromptOption {
  label: string;
  value: string;
  hint?: string;
}

export interface PluginPromptDef {
  type: 'text' | 'select';
  key: string;
  message: string;
  placeholder?: string;
  options?: PluginPromptOption[];
}

export interface PluginAuthMethodSummary {
  index: number;
  type: 'oauth' | 'api';
  label: string;
  prompts: PluginPromptDef[];
}

export interface LoadedPluginProviderInfo {
  pluginId: string;
  packageName: string;
  providerId: string;
  methods: PluginAuthMethodSummary[];
  hasLoader: boolean;
  hasUsage: boolean;
  hasModels: boolean;
}

export interface NativeLoginSession {
  id: string;
  mode: 'native';
  pluginId: string;
  providerId: string;
  methodIndex: number;
  methodLabel: string;
  accountLabel: string;
  status: 'pending' | 'awaiting_code' | 'success' | 'failed' | 'cancelled';
  oauthMethod?: 'auto' | 'code';
  url?: string;
  instructions?: string;
  deviceCode?: string;
  error?: string;
  accountId?: string;
  models?: string[];
  baseUrl?: string;
  createdAt: number;
  updatedAt: number;
  _callback?: (code?: string) => Promise<Record<string, unknown>>;
}

interface RawPluginMethod {
  type?: string;
  label?: string;
  prompts?: Array<{
    type?: string;
    key?: string;
    message?: string;
    placeholder?: string;
    options?: Array<{ label?: string; value?: string; hint?: string }>;
    condition?: (inputs: Record<string, string>) => boolean;
    validate?: (value: string) => string | undefined;
  }>;
  authorize?: (
    inputs?: Record<string, string>,
  ) => Promise<Record<string, unknown>>;
}

interface RawPluginHooks {
  auth?: {
    provider?: string;
    methods?: RawPluginMethod[];
    loader?: (
      getAuth: () => Promise<Record<string, unknown>>,
      provider?: Record<string, unknown>,
    ) => Promise<{
      baseURL?: string;
      baseUrl?: string;
      apiKey?: string;
      headers?: Record<string, string>;
      'fetch'?: (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
    }>;
    usage?: (
      getAuth: () => Promise<Record<string, unknown>>,
      provider?: Record<string, unknown>,
    ) => Promise<unknown>;
    refresh?: (
      getAuth: () => Promise<Record<string, unknown>>,
      provider?: Record<string, unknown>,
    ) => Promise<unknown>;
  };
  provider?: {
    id?: string;
    models?: (provider?: Record<string, unknown>) => Promise<unknown>;
  };
  'chat.headers'?: (
    input: Record<string, unknown>,
    output: { headers: Record<string, string> },
  ) => Promise<void> | void;
}

interface CachedProviderBinding {
  plugin: MagpiePluginRecord;
  providerId: string;
  hooks: RawPluginHooks;
  loadedAt: number;
}

const SAFE_NPM_PACKAGE_RE = /^(@[a-z0-9._-]+\/)?[a-z0-9._-]+(@[a-z0-9._^~>=<+-]+)?$/i;
const SESSION_TTL_MS = 15 * 60 * 1000;

function slugifyPackageName(pkg: string): string {
  const clean = pkg
    .replace(/^@/, '')
    .replace(/[^a-z0-9._-]+/gi, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 80);
  const hash = crypto.createHash('sha256').update(pkg).digest('hex').slice(0, 8);
  return `${clean || 'plugin'}_${hash}`;
}

function extractDeviceCode(text: string): string | undefined {
  if (!text) return undefined;
  const patterns = [
    /(?:code(?:\s+is)?|enter\s+code)\s*[:：\-—]?\s*([A-Z0-9]{4}-[A-Z0-9]{4,6})/i,
    /\b([A-Z0-9]{4}-[A-Z0-9]{4})\b/,
    /(?:code(?:\s+is)?|enter\s+code)\s*[:：\-—]?\s*([A-Z0-9-]{6,16})/i,
  ];
  for (const re of patterns) {
    const m = re.exec(text);
    if (m?.[1]) return m[1].trim();
  }
  return undefined;
}

function sanitizePrompts(raw: RawPluginMethod['prompts']): PluginPromptDef[] {
  if (!Array.isArray(raw)) return [];
  const out: PluginPromptDef[] = [];
  for (const p of raw) {
    if (!p || typeof p.key !== 'string' || !p.key.trim()) continue;
    const type = p.type === 'select' ? 'select' : 'text';
    const options: PluginPromptOption[] | undefined =
      type === 'select' && Array.isArray(p.options)
        ? p.options
            .filter((o) => o && typeof o.value === 'string')
            .map((o) => ({
              label: String(o.label || o.value),
              value: String(o.value),
              hint: typeof o.hint === 'string' ? o.hint : undefined,
            }))
        : undefined;
    out.push({
      type,
      key: p.key.trim(),
      message: String(p.message || p.key),
      placeholder: typeof p.placeholder === 'string' ? p.placeholder : undefined,
      options,
    });
  }
  return out;
}

function normalizeModelIds(raw: unknown): string[] {
  if (!raw) return [];
  if (Array.isArray(raw)) {
    return Array.from(
      new Set(
        raw
          .map((item) => {
            if (typeof item === 'string') return item.trim();
            if (item && typeof item === 'object') {
              const o = item as Record<string, unknown>;
              return String(o.id ?? o.model ?? o.name ?? '').trim();
            }
            return '';
          })
          .filter(Boolean),
      ),
    );
  }
  if (typeof raw === 'object') {
    return Array.from(
      new Set(
        Object.keys(raw as Record<string, unknown>)
          .map((k) => k.trim())
          .filter(Boolean),
      ),
    );
  }
  return [];
}

function parsePercentUsed(raw: unknown): number | null {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return Math.max(0, Math.min(100, raw));
  }
  if (typeof raw === 'string') {
    const n = Number(raw.replace('%', '').trim());
    if (Number.isFinite(n)) return Math.max(0, Math.min(100, n));
  }
  return null;
}

function normalizeIsoTimestamp(raw: unknown): string | null {
  if (typeof raw === 'string' && raw.trim()) {
    const ms = Date.parse(raw);
    return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
  }
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    const ms = raw > 1e12 ? raw : raw * 1000;
    return new Date(ms).toISOString();
  }
  return null;
}

function buildWindowMeter(win: Record<string, unknown>): UsageWindowMeter | null {
  let usedPct = parsePercentUsed(win.used ?? win.percent ?? win.usedPercent);
  const remPct = parsePercentUsed(win.remaining ?? win.remainingPercent);
  if (usedPct === null && remPct !== null) {
    usedPct = Math.max(0, Math.min(100, 100 - remPct));
  }
  if (usedPct === null) return null;
  const resetsAt = normalizeIsoTimestamp(
    win.resetsAt ?? win.resets_at ?? win.resetAt ?? win.reset_at,
  );
  const pct = Math.round(usedPct * 10) / 10;
  return {
    status: pct >= 100 ? 'exhausted' : pct >= 85 ? 'warning' : 'ok',
    percent: pct,
    resetsAt,
  };
}

export function normalizePluginUsageToQuotaSnapshot(
  raw: unknown,
  now = Date.now(),
): ChannelQuotaSnapshot | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  const windowsRaw = Array.isArray(obj.windows)
    ? obj.windows
    : Array.isArray((obj.data as Record<string, unknown> | undefined)?.windows)
      ? ((obj.data as Record<string, unknown>).windows as unknown[])
      : [];

  let rolling: UsageWindowMeter | null = null;
  let weekly: UsageWindowMeter | null = null;
  let monthly: UsageWindowMeter | null = null;

  for (const w of windowsRaw) {
    if (!w || typeof w !== 'object') continue;
    const rec = w as Record<string, unknown>;
    const name = String(rec.name ?? rec.label ?? rec.window ?? '').toLowerCase();
    const meter = buildWindowMeter(rec);
    if (!meter) continue;
    if (!rolling && (name.includes('5h') || name.includes('5 hour') || name.includes('hour') || name.includes('daily') || name.includes('day'))) {
      rolling = meter;
    } else if (!weekly && (name.includes('7d') || name.includes('7 day') || name.includes('week'))) {
      weekly = meter;
    } else if (!monthly && (name.includes('month') || name.includes('30d'))) {
      monthly = meter;
    } else if (!rolling) {
      rolling = meter;
    }
  }

  let balance: ChannelQuotaSnapshot['balance'] = null;
  const rawBal = obj.balance ?? obj.credits ?? obj.credit;
  if (typeof rawBal === 'number' && Number.isFinite(rawBal)) {
    balance = {
      currency: String(obj.currency || 'USD').toUpperCase() === 'CNY' ? 'CNY' : 'USD',
      remaining: rawBal,
      used: null,
      total: null,
      unlimited: false,
      expiresAt: null,
    };
  } else if (rawBal && typeof rawBal === 'object') {
    const b = rawBal as Record<string, unknown>;
    const rem = Number(b.remaining ?? b.balance ?? b.amount);
    if (Number.isFinite(rem)) {
      const used = Number(b.used);
      const total = Number(b.total ?? b.limit);
        const expIso = normalizeIsoTimestamp(b.expiresAt ?? b.expires_at);
        const expMs = expIso ? Date.parse(expIso) : null;
        balance = {
          currency: String(b.currency || 'USD').toUpperCase() === 'CNY' ? 'CNY' : 'USD',
          remaining: rem,
          used: Number.isFinite(used) ? used : null,
          total: Number.isFinite(total) ? total : null,
          unlimited: Boolean(b.unlimited),
          expiresAt: Number.isFinite(expMs ?? NaN) ? expMs : null,
        };
    }
  }

  if (!rolling && !weekly && !monthly && !balance) {
    return null;
  }

  return {
    source: 'sub2api',
    fetchedAt: now,
    rolling,
    weekly,
    monthly,
    balance,
    error: '',
  };
}

function protocolPathSuffix(protocol: ChannelProtocol | 'models'): string {
  switch (protocol) {
    case 'openai-chat':
      return '/chat/completions';
    case 'openai-responses':
      return '/responses';
    case 'anthropic':
      return '/messages';
    case 'openai-embeddings':
      return '/embeddings';
    case 'openai-rerank':
      return '/rerank';
    case 'openai-images':
      return '/images/generations';
    case 'openai-audio-speech':
      return '/audio/speech';
    case 'openai-audio-transcriptions':
      return '/audio/transcriptions';
    case 'models':
      return '/models';
    default:
      return '/chat/completions';
  }
}

export class NativeMagpiePluginHost {
  private readonly pluginsRootDir: string;
  private readonly loadedCache = new Map<string, CachedProviderBinding[]>();
  private readonly loginSessions = new Map<string, NativeLoginSession>();
  private readonly accountLocks = new Map<string, Promise<void>>();

  constructor(
    private readonly repo: MagpiePluginsRepository,
    dataDir: string,
  ) {
    this.pluginsRootDir = path.resolve(dataDir, 'magpie-plugins', 'packages');
  }

  private pruneExpiredSessions(): void {
    const now = Date.now();
    for (const [id, s] of this.loginSessions) {
      if (now - s.updatedAt > SESSION_TTL_MS) {
        this.loginSessions.delete(id);
      }
    }
  }

  private async runWithAccountLock<T>(
    accountId: string,
    fn: () => Promise<T>,
  ): Promise<T> {
    const prev = this.accountLocks.get(accountId) ?? Promise.resolve();
    let release!: () => void;
    const next = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chained = prev.then(() => next);
    this.accountLocks.set(accountId, chained);
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (this.accountLocks.get(accountId) === chained) {
        this.accountLocks.delete(accountId);
      }
    }
  }

  private createPluginInput(
    plugin: MagpiePluginRecord,
    activeAccountId?: string,
  ): Record<string, unknown> {
    const resolveTargetAccount = (providerOrId?: string): MagpiePluginAccountRecord | undefined => {
      if (activeAccountId) {
        return this.repo.getAccount(activeAccountId);
      }
      if (providerOrId) {
        return this.repo
          .listAccounts({ mode: 'native', providerId: providerOrId })
          .at(0);
      }
      return undefined;
    };

    const persistAuthBody = (
      accountId: string,
      body: Record<string, unknown>,
    ): void => {
      const normalized: MagpiePluginAuthPayload = {
        ...body,
        type: body.type === 'api' ? 'api' : 'oauth',
      };
      this.repo.updateAccountAuth(accountId, normalized);
    };

    return {
      client: {
        auth: {
          set: async (arg: {
            path?: { id?: string };
            body?: Record<string, unknown>;
          }) => {
            if (!arg?.body || typeof arg.body !== 'object') return;
            const target = resolveTargetAccount(arg.path?.id);
            if (!target) return;
            persistAuthBody(target.id, arg.body);
          },
          lock: async (
            arg: { path?: { id?: string } },
            fn: (stored?: Record<string, unknown>) => Promise<unknown>,
          ) => {
            const target = resolveTargetAccount(arg?.path?.id);
            if (!target) {
              return fn(undefined);
            }
            return this.runWithAccountLock(target.id, async () => {
              const fresh = this.repo.getAccount(target.id);
              return fn(fresh?.auth ? { ...fresh.auth } : undefined);
            });
          },
        },
      },
      directory: plugin.installDir || this.pluginsRootDir,
      worktree: plugin.installDir || this.pluginsRootDir,
      options: plugin.options ?? {},
    };
  }

  private resolvePackageEntryFile(installDir: string, packageName: string): {
    entryFile: string;
    version: string;
    displayName: string;
  } {
    // Local file plugin
    const directCandidate = path.join(installDir, 'plugin.mjs');
    if (fs.existsSync(directCandidate)) {
      return {
        entryFile: directCandidate,
        version: 'local',
        displayName: path.basename(packageName),
      };
    }

    const pkgDir = path.join(installDir, 'node_modules', ...packageName.split('/'));
    const pkgJsonPath = path.join(pkgDir, 'package.json');
    if (!fs.existsSync(pkgJsonPath)) {
      throw new Error(`安装完成但未找到插件 package.json: ${packageName}`);
    }
    const pkgJson = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf8')) as {
      name?: string;
      version?: string;
      main?: string;
      exports?: unknown;
    };

    const candidates: string[] = [];
    if (typeof pkgJson.main === 'string' && pkgJson.main.trim()) {
      candidates.push(pkgJson.main.trim());
    }
    candidates.push('./opencode.mjs', './index.mjs', './index.js', './dist/index.js');
    if (typeof pkgJson.exports === 'string') {
      candidates.push(pkgJson.exports);
    } else if (pkgJson.exports && typeof pkgJson.exports === 'object') {
      const dot = (pkgJson.exports as Record<string, unknown>)['.'];
      if (typeof dot === 'string') {
        candidates.push(dot);
      } else if (dot && typeof dot === 'object') {
        const d = dot as Record<string, unknown>;
        for (const k of ['import', 'default', 'node']) {
          if (typeof d[k] === 'string') candidates.push(d[k] as string);
        }
      }
    }

    for (const rel of candidates) {
      const resolved = path.resolve(pkgDir, rel);
      if (resolved.startsWith(pkgDir) && fs.existsSync(resolved)) {
        return {
          entryFile: resolved,
          version: String(pkgJson.version || ''),
          displayName: String(pkgJson.name || packageName),
        };
      }
    }

    throw new Error(`无法定位插件入口文件: ${packageName}`);
  }

  private async importPluginHooks(
    plugin: MagpiePluginRecord,
    activeAccountId?: string,
  ): Promise<CachedProviderBinding[]> {
    if (!plugin.entryFile || !fs.existsSync(plugin.entryFile)) {
      throw new Error(`插件入口文件不存在: ${plugin.packageName}`);
    }
    const url = `${pathToFileURL(plugin.entryFile).href}?m=${plugin.updatedAt}`;
    const mod = (await import(url)) as Record<string, unknown>;
    const pluginFns: Array<(...args: unknown[]) => Promise<unknown>> = [];

    const def = mod.default as Record<string, unknown> | ((...a: unknown[]) => Promise<unknown>) | undefined;
    if (def && typeof def === 'object' && typeof def.server === 'function') {
      pluginFns.push(def.server as (...args: unknown[]) => Promise<unknown>);
    } else if (typeof def === 'function') {
      pluginFns.push(def);
    }

    if (pluginFns.length === 0) {
      for (const [key, val] of Object.entries(mod)) {
        if (key === 'default' || key.startsWith('_')) continue;
        if (typeof val === 'function') {
          pluginFns.push(val as (...args: unknown[]) => Promise<unknown>);
        }
      }
    }

    if (pluginFns.length === 0) {
      throw new Error(`插件未导出任何可执行插件函数: ${plugin.packageName}`);
    }

    const input = this.createPluginInput(plugin, activeAccountId);
    const bindings: CachedProviderBinding[] = [];
    const seenProviders = new Set<string>();

    for (const fn of pluginFns) {
      try {
        const res = (await fn(input)) as RawPluginHooks | null | undefined;
        if (!res || typeof res !== 'object') continue;
        const providerId = String(
          res.auth?.provider ?? res.provider?.id ?? '',
        ).trim();
        if (!providerId || seenProviders.has(providerId)) continue;
        seenProviders.add(providerId);
        bindings.push({
          plugin,
          providerId,
          hooks: res,
          loadedAt: Date.now(),
        });
      } catch {
        // Skip non-plugin helper exports if multiple functions were exported
      }
    }

    if (bindings.length === 0) {
      throw new Error(
        `插件已加载但未声明 OpenCode/Magpie 认证提供商 (auth.provider): ${plugin.packageName}`,
      );
    }

    return bindings;
  }

  public async loadPluginBindings(
    plugin: MagpiePluginRecord,
    activeAccountId?: string,
    forceReload = false,
  ): Promise<CachedProviderBinding[]> {
    // When binding to a specific account for request dispatch, build fresh hooks bound to that accountId
    if (activeAccountId) {
      return this.importPluginHooks(plugin, activeAccountId);
    }
    if (!forceReload) {
      const cached = this.loadedCache.get(plugin.id);
      if (cached) return cached;
    }
    const loaded = await this.importPluginHooks(plugin);
    this.loadedCache.set(plugin.id, loaded);
    return loaded;
  }

  public async installPlugin(rawSpec: string): Promise<{
    plugin: MagpiePluginRecord;
    providers: LoadedPluginProviderInfo[];
  }> {
    const resolved = await resolveCommunityPackageSpec(rawSpec);
    const spec = resolved.packageName;
    fs.mkdirSync(this.pluginsRootDir, { recursive: true });

    let installDir = '';
    let entryFile = '';
    let version = '';
    let displayName = resolved.displayName || spec;
    let packageName = spec;

    const isLocalPath =
      spec.startsWith('./') ||
      spec.startsWith('../') ||
      spec.startsWith('/') ||
      spec.endsWith('.mjs') ||
      spec.endsWith('.js');

    if (isLocalPath) {
      const absPath = path.resolve(spec);
      if (!fs.existsSync(absPath)) {
        throw new Error(`本地插件文件不存在: ${absPath}`);
      }
      packageName = absPath;
      installDir = path.join(this.pluginsRootDir, slugifyPackageName(absPath));
      fs.mkdirSync(installDir, { recursive: true });
      const targetFile = path.join(installDir, 'plugin.mjs');
      fs.copyFileSync(absPath, targetFile);
      entryFile = targetFile;
      version = 'local';
      displayName = resolved.displayName || path.basename(absPath, path.extname(absPath));
    } else {
      // Strip optional version suffix for node_modules lookup after validation
      if (!SAFE_NPM_PACKAGE_RE.test(spec)) {
        throw new Error(`无效的 npm 插件包名: ${spec}`);
      }
      // Remove version tag (after last '@' if not leading scope '@')
      const atIdx = spec.lastIndexOf('@');
      const barePkgName = atIdx > 0 ? spec.slice(0, atIdx) : spec;
      packageName = barePkgName;
      installDir = path.join(this.pluginsRootDir, slugifyPackageName(barePkgName));
      fs.mkdirSync(installDir, { recursive: true });
      const pkgManifest = path.join(installDir, 'package.json');
      if (!fs.existsSync(pkgManifest)) {
        fs.writeFileSync(
          pkgManifest,
          JSON.stringify(
            { name: 'flash-studio-magpie-plugin-host', private: true, type: 'module' },
            null,
            2,
          ),
        );
      }

      try {
        await execFileAsync(
          'npm',
          ['install', '--no-audit', '--no-fund', '--omit=dev', '--ignore-scripts', spec],
          {
            cwd: installDir,
            timeout: 120_000,
            maxBuffer: 4 * 1024 * 1024,
            env: { ...process.env },
          },
        );
      } catch (err) {
        const msg =
          err instanceof Error
            ? (err as Error & { stderr?: string }).stderr || err.message
            : String(err);
        throw new Error(`npm 安装插件失败 (${spec}): ${msg.slice(0, 300)}`);
      }

      const info = this.resolvePackageEntryFile(installDir, barePkgName);
      entryFile = info.entryFile;
      version = info.version;
      if (!resolved.displayName) {
        displayName = info.displayName;
      }
    }

    const tempRec: MagpiePluginRecord = {
      id: packageName,
      packageName,
      displayName,
      providers: [],
      installDir,
      entryFile,
      version,
      enabled: true,
      options: {},
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };

    const bindings = await this.importPluginHooks(tempRec);
    const providerIds = bindings.map((b) => b.providerId);
    const saved = this.repo.upsertPlugin({
      id: packageName,
      packageName,
      displayName,
      providers: providerIds,
      installDir,
      entryFile,
      version,
      enabled: true,
    });

    this.loadedCache.set(saved.id, bindings.map((b) => ({ ...b, plugin: saved })));
    return {
      plugin: saved,
      providers: bindings.map((b) => this.describeBinding(saved, b)),
    };
  }

  public uninstallPlugin(pluginId: string): boolean {
    const existing = this.repo.getPlugin(pluginId);
    if (!existing) return false;
    this.loadedCache.delete(existing.id);
    const deleted = this.repo.deletePlugin(existing.id);
    if (
      existing.installDir &&
      existing.installDir.startsWith(this.pluginsRootDir) &&
      fs.existsSync(existing.installDir)
    ) {
      fs.rmSync(existing.installDir, { recursive: true, force: true });
    }
    return deleted;
  }

  private describeBinding(
    plugin: MagpiePluginRecord,
    b: CachedProviderBinding,
  ): LoadedPluginProviderInfo {
    const methods: PluginAuthMethodSummary[] = (b.hooks.auth?.methods ?? []).map(
      (m, index) => ({
        index,
        type: m.type === 'api' ? 'api' : 'oauth',
        label: String(m.label || (m.type === 'api' ? 'API Key' : 'OAuth 登录')),
        prompts: sanitizePrompts(m.prompts),
      }),
    );
    return {
      pluginId: plugin.id,
      packageName: plugin.packageName,
      providerId: b.providerId,
      methods,
      hasLoader: typeof b.hooks.auth?.loader === 'function',
      hasUsage: typeof b.hooks.auth?.usage === 'function',
      hasModels: typeof b.hooks.provider?.models === 'function',
    };
  }

  public async listInstalledWithDetails(): Promise<
    Array<{
      plugin: MagpiePluginRecord;
      providers: LoadedPluginProviderInfo[];
      loadError?: string;
    }>
  > {
    const plugins = this.repo.listPlugins();
    const out: Array<{
      plugin: MagpiePluginRecord;
      providers: LoadedPluginProviderInfo[];
      loadError?: string;
    }> = [];
    for (const plugin of plugins) {
      if (!plugin.enabled) {
        out.push({ plugin, providers: [] });
        continue;
      }
      try {
        const bindings = await this.loadPluginBindings(plugin);
        out.push({
          plugin,
          providers: bindings.map((b) => this.describeBinding(plugin, b)),
        });
      } catch (err) {
        out.push({
          plugin,
          providers: [],
          loadError: err instanceof Error ? err.message : String(err),
        });
      }
    }
    return out;
  }

  private async resolveProviderBinding(
    pluginId: string | undefined,
    providerId: string,
    activeAccountId?: string,
  ): Promise<CachedProviderBinding> {
    const plugin = pluginId
      ? this.repo.getPlugin(pluginId)
      : this.repo.getPluginByProvider(providerId);
    if (!plugin) {
      throw new Error(`未找到已安装的原生插件: ${pluginId || providerId}`);
    }
    if (!plugin.enabled) {
      throw new Error(`插件已停用: ${plugin.displayName}`);
    }
    const bindings = await this.loadPluginBindings(plugin, activeAccountId);
    const target = providerId.trim().toLowerCase();
    const found =
      bindings.find((b) => b.providerId.toLowerCase() === target) ??
      (bindings.length === 1 ? bindings[0] : undefined);
    if (!found) {
      throw new Error(`插件 ${plugin.displayName} 未提供 provider=${providerId}`);
    }
    return found;
  }

  private async finalizeSignedInAccount(params: {
    plugin: MagpiePluginRecord;
    providerId: string;
    methodLabel: string;
    accountLabel: string;
    authType: 'oauth' | 'api';
    authPayload: MagpiePluginAuthPayload;
    enterpriseUrl?: string;
  }): Promise<{
    account: MagpiePluginAccountRecord;
    models: string[];
    baseUrl: string;
  }> {
    const label =
      params.accountLabel.trim() ||
      String(
        params.authPayload.email ??
          params.authPayload.accountId ??
          params.authPayload.user ??
          `${params.providerId} 订阅`,
      );
    let saved = this.repo.upsertAccount({
      mode: 'native',
      pluginId: params.plugin.id,
      providerId: params.providerId,
      accountLabel: label,
      authType: params.authType,
      auth: params.authPayload,
      extra: {
        methodLabel: params.methodLabel,
        enterpriseUrl: params.enterpriseUrl,
        providerName: params.plugin.displayName,
      },
    });

    // Probe baseURL + live models from plugin loader/provider hooks
    let baseUrl = `https://magpie-plugin.local/${encodeURIComponent(params.providerId)}`;
    let models: string[] = [];
    try {
      const binding = await this.resolveProviderBinding(
        params.plugin.id,
        params.providerId,
        saved.id,
      );
      const getAuth = async () => ({ ...(this.repo.getAccount(saved.id)?.auth ?? {}) });
      if (typeof binding.hooks.auth?.loader === 'function') {
        const loaded = await binding.hooks.auth.loader(getAuth, {
          id: params.providerId,
          options: params.plugin.options ?? {},
        });
        const resolvedBase = loaded?.baseURL || loaded?.baseUrl;
        if (typeof resolvedBase === 'string' && /^https?:\/\//i.test(resolvedBase)) {
          baseUrl = resolvedBase.replace(/\/+$/, '');
        }
      }
      if (typeof binding.hooks.provider?.models === 'function') {
        const rawModels = await binding.hooks.provider.models({
          id: params.providerId,
          options: params.plugin.options ?? {},
        });
        models = normalizeModelIds(rawModels);
      }
    } catch {
      // Best-effort metadata discovery; account is already safely persisted
    }

    saved = this.repo.upsertAccount({
      id: saved.id,
      mode: 'native',
      pluginId: saved.pluginId,
      providerId: saved.providerId,
      accountLabel: saved.accountLabel,
      authType: saved.authType,
      auth: saved.auth,
      extra: {
        ...saved.extra,
        baseUrl,
        models: models.slice(0, 200),
      },
      channelId: saved.channelId,
    });

    return { account: saved, models, baseUrl };
  }

  public async startLogin(params: {
    pluginId?: string;
    providerId: string;
    methodIndex?: number;
    inputs?: Record<string, string>;
    accountLabel?: string;
  }): Promise<NativeLoginSession> {
    this.pruneExpiredSessions();
    const binding = await this.resolveProviderBinding(
      params.pluginId,
      params.providerId,
    );
    const methods = binding.hooks.auth?.methods ?? [];
    if (methods.length === 0) {
      throw new Error(`插件 ${binding.providerId} 未提供可用的登录方式`);
    }
    const methodIndex = Math.max(
      0,
      Math.min(methods.length - 1, params.methodIndex ?? 0),
    );
    const method = methods[methodIndex]!;
    const methodLabel = String(
      method.label || (method.type === 'api' ? 'API Key' : 'OAuth 登录'),
    );
    const inputs = params.inputs ?? {};
    const now = Date.now();
    const sessionId = `mls_${crypto.randomBytes(8).toString('hex')}`;

    // Validate prompts if plugin provides validate()
    if (Array.isArray(method.prompts)) {
      for (const p of method.prompts) {
        if (!p?.key) continue;
        if (typeof p.condition === 'function' && !p.condition(inputs)) continue;
        if (typeof p.validate === 'function') {
          const err = p.validate(String(inputs[p.key] ?? ''));
          if (typeof err === 'string' && err.trim()) {
            throw new Error(err.trim());
          }
        }
      }
    }

    // API key method (immediate completion)
    if (method.type === 'api') {
      let keyVal = String(inputs.apiKey ?? inputs.key ?? '').trim();
      let extraAuth: Record<string, unknown> = {};
      if (typeof method.authorize === 'function') {
        const res = await method.authorize(inputs);
        if (res?.type === 'failed') {
          throw new Error(String(res.error || '认证失败'));
        }
        if (typeof res?.key === 'string' && res.key.trim()) {
          keyVal = res.key.trim();
        }
        extraAuth = { ...res };
      }
      if (!keyVal) {
        throw new Error('请填写 API Key');
      }
      const authPayload: MagpiePluginAuthPayload = {
        ...extraAuth,
        type: 'api',
        key: keyVal,
      };
      const done = await this.finalizeSignedInAccount({
        plugin: binding.plugin,
        providerId: binding.providerId,
        methodLabel,
        accountLabel: params.accountLabel || `${binding.plugin.displayName} API Key`,
        authType: 'api',
        authPayload,
      });

      const session: NativeLoginSession = {
        id: sessionId,
        mode: 'native',
        pluginId: binding.plugin.id,
        providerId: binding.providerId,
        methodIndex,
        methodLabel,
        accountLabel: done.account.accountLabel,
        status: 'success',
        accountId: done.account.id,
        models: done.models,
        baseUrl: done.baseUrl,
        createdAt: now,
        updatedAt: Date.now(),
      };
      this.loginSessions.set(sessionId, session);
      return session;
    }

    // OAuth / Device-code / Browser flow
    if (typeof method.authorize !== 'function') {
      throw new Error(`登录方式 "${methodLabel}" 缺少 authorize 实现`);
    }

    const authStart = await method.authorize(inputs);
    if (!authStart || typeof authStart !== 'object') {
      throw new Error('插件 authorize() 返回空结果');
    }

    // Some plugins complete immediately on authorize() (e.g. local desktop credential reuse)
    if (authStart.type === 'success') {
      const authPayload: MagpiePluginAuthPayload = {
        ...authStart,
        type: 'oauth',
      };
      const done = await this.finalizeSignedInAccount({
        plugin: binding.plugin,
        providerId: binding.providerId,
        methodLabel,
        accountLabel: params.accountLabel || '',
        authType: 'oauth',
        authPayload,
        enterpriseUrl:
          typeof authStart.enterpriseUrl === 'string'
            ? authStart.enterpriseUrl
            : undefined,
      });
      const session: NativeLoginSession = {
        id: sessionId,
        mode: 'native',
        pluginId: binding.plugin.id,
        providerId: binding.providerId,
        methodIndex,
        methodLabel,
        accountLabel: done.account.accountLabel,
        status: 'success',
        accountId: done.account.id,
        models: done.models,
        baseUrl: done.baseUrl,
        createdAt: now,
        updatedAt: Date.now(),
      };
      this.loginSessions.set(sessionId, session);
      return session;
    }

    if (authStart.type === 'failed') {
      throw new Error(String(authStart.error || '发起 OAuth 登录失败'));
    }

    const oauthMethod: 'auto' | 'code' =
      authStart.method === 'code' ? 'code' : 'auto';
    const url = typeof authStart.url === 'string' ? authStart.url : undefined;
    const instructions =
      typeof authStart.instructions === 'string'
        ? authStart.instructions
        : undefined;
    const deviceCode = extractDeviceCode(instructions || '');
    const callback =
      typeof authStart.callback === 'function'
        ? (authStart.callback as (code?: string) => Promise<Record<string, unknown>>)
        : undefined;

    const session: NativeLoginSession = {
      id: sessionId,
      mode: 'native',
      pluginId: binding.plugin.id,
      providerId: binding.providerId,
      methodIndex,
      methodLabel,
      accountLabel: params.accountLabel || '',
      status: oauthMethod === 'code' ? 'awaiting_code' : 'pending',
      oauthMethod,
      url,
      instructions,
      deviceCode,
      createdAt: now,
      updatedAt: now,
      _callback: callback,
    };
    this.loginSessions.set(sessionId, session);

    if (oauthMethod === 'auto' && callback) {
      void this.runOAuthCallback(session, binding, callback);
    }

    return session;
  }

  private async runOAuthCallback(
    session: NativeLoginSession,
    binding: CachedProviderBinding,
    callback: (code?: string) => Promise<Record<string, unknown>>,
    code?: string,
  ): Promise<void> {
    try {
      const result = await callback(code);
      if (session.status === 'cancelled') return;
      if (!result || result.type !== 'success') {
        session.status = 'failed';
        session.error = String(result?.error || '登录未完成或被拒绝');
        session.updatedAt = Date.now();
        return;
      }
      const authPayload: MagpiePluginAuthPayload = {
        ...result,
        type: 'oauth',
      };
      const done = await this.finalizeSignedInAccount({
        plugin: binding.plugin,
        providerId: binding.providerId,
        methodLabel: session.methodLabel,
        accountLabel: session.accountLabel,
        authType: 'oauth',
        authPayload,
        enterpriseUrl:
          typeof result.enterpriseUrl === 'string'
            ? result.enterpriseUrl
            : undefined,
      });
      if ((session.status as NativeLoginSession['status']) === 'cancelled') return;
      session.status = 'success';
      session.accountId = done.account.id;
      session.accountLabel = done.account.accountLabel;
      session.models = done.models;
      session.baseUrl = done.baseUrl;
      session.updatedAt = Date.now();
    } catch (err) {
      if (session.status === 'cancelled') return;
      session.status = 'failed';
      session.error = err instanceof Error ? err.message : String(err);
      session.updatedAt = Date.now();
    } finally {
      session._callback = undefined;
    }
  }

  public getLoginSession(sessionId: string): NativeLoginSession | undefined {
    this.pruneExpiredSessions();
    return this.loginSessions.get(sessionId);
  }

  public async submitLoginCode(
    sessionId: string,
    code: string,
  ): Promise<NativeLoginSession> {
    const session = this.loginSessions.get(sessionId);
    if (!session) {
      throw new Error('登录会话不存在或已过期');
    }
    if (!session._callback) {
      throw new Error('当前登录会话不接受手动提交授权码');
    }
    const binding = await this.resolveProviderBinding(
      session.pluginId,
      session.providerId,
    );
    session.status = 'pending';
    session.updatedAt = Date.now();
    const cb = session._callback;
    await this.runOAuthCallback(session, binding, cb, code.trim());
    return session;
  }

  public cancelLoginSession(sessionId: string): boolean {
    const session = this.loginSessions.get(sessionId);
    if (!session) return false;
    session.status = 'cancelled';
    session._callback = undefined;
    session.updatedAt = Date.now();
    return true;
  }

  public async listModelsForAccount(accountId: string): Promise<string[]> {
    const account = this.repo.getAccount(accountId);
    if (!account || account.mode !== 'native') {
      throw new Error('原生插件账号不存在');
    }
    const binding = await this.resolveProviderBinding(
      account.pluginId,
      account.providerId,
      account.id,
    );
    const models = new Set<string>();

    if (typeof binding.hooks.provider?.models === 'function') {
      try {
        const raw = await binding.hooks.provider.models({
          id: account.providerId,
          options: binding.plugin.options ?? {},
        });
        for (const m of normalizeModelIds(raw)) models.add(m);
      } catch {
        // Fallback to /models via loader below
      }
    }

    if (models.size === 0 && typeof binding.hooks.auth?.loader === 'function') {
      const getAuth = async () => ({
        ...(this.repo.getAccount(account.id)?.auth ?? {}),
      });
      const loaded = await binding.hooks.auth.loader(getAuth, {
        id: account.providerId,
        options: binding.plugin.options ?? {},
      });
      const base = (loaded?.baseURL || loaded?.baseUrl || account.extra.baseUrl || '').replace(/\/+$/, '');
      if (base && /^https?:\/\//i.test(base)) {
        const pluginFetch =
          loaded && typeof loaded.fetch === 'function' ? loaded.fetch : undefined;
        const headers: Record<string, string> = {
          Accept: 'application/json',
          ...(loaded?.headers ?? {}),
        };
        if (loaded?.apiKey && !headers.Authorization && !headers.authorization) {
          headers.Authorization = `Bearer ${loaded.apiKey}`;
        }
        const res = pluginFetch
          ? await pluginFetch(`${base}/models`, {
              method: 'GET',
              headers,
              signal: AbortSignal.timeout(15_000),
            })
          : await upstreamRequest(`${base}/models`, {
              method: 'GET',
              headers,
              signal: AbortSignal.timeout(15_000),
              allowPrivateNetwork: false,
              redirectMode: 'manual',
            });
        if (res.ok) {
          const json = (await res.json().catch(() => null)) as
            | { data?: unknown[]; models?: unknown[] }
            | unknown[]
            | null;
          const list = Array.isArray(json)
            ? json
            : Array.isArray(json?.data)
              ? json.data
              : Array.isArray(json?.models)
                ? json.models
                : [];
          for (const m of normalizeModelIds(list)) models.add(m);
        }
      }
    }

    const result = Array.from(models);
    if (result.length > 0) {
      this.repo.upsertAccount({
        ...account,
        extra: { ...account.extra, models: result.slice(0, 200) },
      });
    }
    return result;
  }

  public async probeQuotaForAccount(
    accountId: string,
  ): Promise<ChannelQuotaSnapshot | null> {
    const account = this.repo.getAccount(accountId);
    if (!account || account.mode !== 'native') return null;
    const binding = await this.resolveProviderBinding(
      account.pluginId,
      account.providerId,
      account.id,
    );
    if (typeof binding.hooks.auth?.usage !== 'function') {
      return null;
    }
    const getAuth = async () => ({
      ...(this.repo.getAccount(account.id)?.auth ?? {}),
    });
    const rawUsage = await binding.hooks.auth.usage(getAuth, {
      id: account.providerId,
      options: binding.plugin.options ?? {},
    });
    return normalizePluginUsageToQuotaSnapshot(rawUsage);
  }

  public async dispatchChannelRequest(
    account: MagpiePluginAccountRecord,
    params: {
      url: string;
      method: string;
      headers: Record<string, string>;
      body?: string;
      signal?: AbortSignal;
      sessionId?: string;
      protocol: ChannelProtocol | 'models';
    },
  ): Promise<Response> {
    const binding = await this.resolveProviderBinding(
      account.pluginId,
      account.providerId,
      account.id,
    );
    const getAuth = async () => ({
      ...(this.repo.getAccount(account.id)?.auth ?? {}),
    });

    let baseUrl = account.extra.baseUrl || '';
    let customFetch: ((input: string | URL | Request, init?: RequestInit) => Promise<Response>) | undefined;
    const mergedHeaders: Record<string, string> = { ...params.headers };

    if (typeof binding.hooks.auth?.loader === 'function') {
      const loaded = await binding.hooks.auth.loader(getAuth, {
        id: account.providerId,
        options: binding.plugin.options ?? {},
      });
      if (typeof loaded?.baseURL === 'string' && loaded.baseURL.trim()) {
        baseUrl = loaded.baseURL.trim();
      } else if (typeof loaded?.baseUrl === 'string' && loaded.baseUrl.trim()) {
        baseUrl = loaded.baseUrl.trim();
      }
      if (loaded?.headers) {
        for (const [k, v] of Object.entries(loaded.headers)) {
          mergedHeaders[k] = v;
        }
      }
      if (loaded?.apiKey && !mergedHeaders.Authorization && !mergedHeaders.authorization) {
        mergedHeaders.Authorization = `Bearer ${loaded.apiKey}`;
      }
      if (loaded && typeof loaded.fetch === 'function') {
        customFetch = loaded.fetch;
      }
    }

    if (typeof binding.hooks['chat.headers'] === 'function') {
      const headerOut = { headers: mergedHeaders };
      await binding.hooks['chat.headers'](
        {
          sessionID: params.sessionId ?? '',
          provider: { id: account.providerId },
        },
        headerOut,
      );
    }

    let targetUrl = params.url;
    if (baseUrl && /^https?:\/\//i.test(baseUrl)) {
      const cleanBase = baseUrl.replace(/\/+$/, '');
      const suffix = protocolPathSuffix(params.protocol);
      targetUrl = `${cleanBase}${suffix}`;
    }

    const rawRes = customFetch
      ? await customFetch(targetUrl, {
          method: params.method,
          headers: mergedHeaders,
          body: params.body,
          signal: params.signal,
        })
      : await upstreamRequest(targetUrl, {
          method: params.method,
          headers: mergedHeaders,
          body: params.body,
          signal: params.signal,
          allowPrivateNetwork: false,
          redirectMode: 'manual',
        });

    // Strip internal Magpie status headers before returning to proxy/clients
    if (rawRes.headers.has('x-magpie-sign-in')) {
      const cleanHeaders = new Headers(rawRes.headers);
      cleanHeaders.delete('x-magpie-sign-in');
      return new Response(rawRes.body, {
        status: rawRes.status,
        statusText: rawRes.statusText,
        headers: cleanHeaders,
      });
    }

    return rawRes;
  }
}
