import { readResponseTextStrict, upstreamRequest } from '../upstream-fetch.js';

export interface MagpieCatalogPluginItem {
  id: string;
  packageName: string;
  shortName: string;
  name: string;
  providers: string[];
  icon?: string;
  summaryZh: string;
  summaryEn: string;
  kind: 'provider' | 'builtin-bridge';
  supportsNative: boolean;
  supportsBridge: boolean;
  /** For built-in bridge accounts (`magpie accounts add <agent>`) */
  bridgeAccountAgent?: string;
}

export const MAGPIE_REGISTRY_URL =
  'https://raw.githubusercontent.com/magpie-community/plugins/main/registry.json';

/**
 * Built-in subscriptions natively handled by local `magpie` binary via
 * `magpie accounts add <agent>` (bridge mode).
 */
export const MAGPIE_BUILTIN_BRIDGE_SUBSCRIPTIONS: MagpieCatalogPluginItem[] = [
  {
    id: 'builtin:codex',
    packageName: 'builtin:codex',
    shortName: 'codex',
    name: 'ChatGPT / Codex 订阅',
    providers: ['codex'],
    summaryZh: '通过本机 Magpie 登录 ChatGPT Plus / Pro / Team 订阅账号，支持多账号轮换与 5h/7d 实时配额。',
    summaryEn: 'Sign in to ChatGPT Plus/Pro/Team subscription via local Magpie with 5h/7d quota tracking.',
    kind: 'builtin-bridge',
    supportsNative: false,
    supportsBridge: true,
    bridgeAccountAgent: 'codex',
  },
  {
    id: 'builtin:claude',
    packageName: 'builtin:claude',
    shortName: 'claude',
    name: 'Claude Pro / Max 订阅',
    providers: ['claude'],
    summaryZh: '通过本机 Magpie 登录 Claude Pro / Max 订阅，自动续期与多账号额度池切换。',
    summaryEn: 'Sign in to Claude Pro/Max subscription via local Magpie with automatic renewal.',
    kind: 'builtin-bridge',
    supportsNative: false,
    supportsBridge: true,
    bridgeAccountAgent: 'claude',
  },
  {
    id: 'builtin:gemini',
    packageName: 'builtin:gemini',
    shortName: 'gemini',
    name: 'Google Gemini CLI 订阅',
    providers: ['gemini'],
    summaryZh: '通过本机 Magpie 登录 Google 账号使用 Gemini CLI 免费/订阅配额。',
    summaryEn: 'Sign in with Google account for Gemini CLI quota via local Magpie.',
    kind: 'builtin-bridge',
    supportsNative: false,
    supportsBridge: true,
    bridgeAccountAgent: 'gemini',
  },
  {
    id: 'builtin:antigravity',
    packageName: 'builtin:antigravity',
    shortName: 'antigravity',
    name: 'Google Antigravity 订阅',
    providers: ['antigravity'],
    summaryZh: '通过本机 Magpie 桥接 Antigravity 登录账号与模型配额。',
    summaryEn: 'Bridge Antigravity signed-in Google account via local Magpie.',
    kind: 'builtin-bridge',
    supportsNative: false,
    supportsBridge: true,
    bridgeAccountAgent: 'antigravity',
  },
  {
    id: 'builtin:copilot',
    packageName: 'builtin:copilot',
    shortName: 'copilot',
    name: 'GitHub Copilot（本机桥接）',
    providers: ['github-copilot'],
    summaryZh: '通过本机 Magpie 登录 GitHub.com 或 GitHub Enterprise Copilot 订阅。',
    summaryEn: 'Sign in to GitHub Copilot on github.com or Enterprise via local Magpie.',
    kind: 'builtin-bridge',
    supportsNative: false,
    supportsBridge: true,
    bridgeAccountAgent: 'copilot',
  },
];

/**
 * Curated fallback list of popular `@magpie-community/*` provider plugins
 * (used immediately when offline or before GitHub registry fetch completes).
 */
export const CURATED_COMMUNITY_PROVIDER_PLUGINS: MagpieCatalogPluginItem[] = [
  {
    id: '@magpie-community/opencode-copilot-auth',
    packageName: '@magpie-community/opencode-copilot-auth',
    shortName: 'copilot',
    name: 'GitHub Copilot',
    providers: ['github-copilot'],
    summaryZh: 'GitHub Copilot（github.com / Enterprise）设备码 OAuth 登录，支持高级请求额度查询。',
    summaryEn: 'GitHub Copilot device-code OAuth sign-in on GitHub.com or Enterprise with quota support.',
    kind: 'provider',
    supportsNative: true,
    supportsBridge: true,
  },
  {
    id: '@magpie-community/opencode-cline-auth',
    packageName: '@magpie-community/opencode-cline-auth',
    shortName: 'cline',
    name: 'Cline / ClinePass',
    providers: ['cline'],
    summaryZh: 'Cline（cline.bot）设备码浏览器登录或 API Key，支持 ClinePass 订阅、免费模型与余额查询。',
    summaryEn: 'Cline device-code browser sign-in or API key with ClinePass and free models.',
    kind: 'provider',
    supportsNative: true,
    supportsBridge: true,
  },
  {
    id: '@magpie-community/opencode-cursor-auth',
    packageName: '@magpie-community/opencode-cursor-auth',
    shortName: 'cursor',
    name: 'Cursor 订阅',
    providers: ['cursor'],
    summaryZh: 'Cursor Pro / Pro+ / Ultra / Teams 订阅登录与模型转发。',
    summaryEn: 'Cursor subscription (Pro, Pro+, Ultra, Teams) sign-in and model relay.',
    kind: 'provider',
    supportsNative: true,
    supportsBridge: true,
  },
  {
    id: '@magpie-community/opencode-workbuddy-auth',
    packageName: '@magpie-community/opencode-workbuddy-auth',
    shortName: 'workbuddy',
    name: 'WorkBuddy / CodeBuddy',
    providers: ['workbuddy', 'workbuddy-ai'],
    summaryZh: '腾讯 WorkBuddy / CodeBuddy（国内版与国际版）订阅登录、模型目录与额度查询。',
    summaryEn: 'Tencent WorkBuddy / CodeBuddy coding plans sign-in and quota tracking.',
    kind: 'provider',
    supportsNative: true,
    supportsBridge: true,
  },
  {
    id: '@magpie-community/opencode-trae-auth',
    packageName: '@magpie-community/opencode-trae-auth',
    shortName: 'trae',
    name: 'Trae 订阅',
    providers: ['trae'],
    summaryZh: '字节 Trae Coding 订阅账号接入与模型转发。',
    summaryEn: 'Trae coding subscription sign-in and model relay.',
    kind: 'provider',
    supportsNative: true,
    supportsBridge: true,
  },
  {
    id: '@magpie-community/opencode-kiro-auth',
    packageName: '@magpie-community/opencode-kiro-auth',
    shortName: 'kiro',
    name: 'Kiro (AWS)',
    providers: ['kiro'],
    summaryZh: 'AWS Kiro 订阅 OAuth 登录，支持 Claude 等模型额度转发。',
    summaryEn: 'AWS Kiro subscription OAuth sign-in.',
    kind: 'provider',
    supportsNative: true,
    supportsBridge: true,
  },
  {
    id: '@magpie-community/opencode-qoder-auth',
    packageName: '@magpie-community/opencode-qoder-auth',
    shortName: 'qoder',
    name: 'Qoder',
    providers: ['qoder'],
    summaryZh: '阿里 Qoder 编程订阅登录与模型转发。',
    summaryEn: 'Qoder coding plan sign-in and model relay.',
    kind: 'provider',
    supportsNative: true,
    supportsBridge: true,
  },
  {
    id: '@magpie-community/opencode-catpaw-auth',
    packageName: '@magpie-community/opencode-catpaw-auth',
    shortName: 'catpaw',
    name: '美团妙手 CatPaw',
    providers: ['catpaw'],
    summaryZh: '美团妙手 CatPaw 浏览器网页登录或本地客户端凭据接入。',
    summaryEn: 'Meituan CatPaw browser web sign-in or desktop credential reuse.',
    kind: 'provider',
    supportsNative: true,
    supportsBridge: true,
  },
  {
    id: '@magpie-community/opencode-comate-auth',
    packageName: '@magpie-community/opencode-comate-auth',
    shortName: 'comate',
    name: '百度文心快码 Comate',
    providers: ['comate'],
    summaryZh: '百度 Comate 设备码登录 / License 接入，支持模型倍率与积分查询。',
    summaryEn: 'Baidu Comate device sign-in or license reuse.',
    kind: 'provider',
    supportsNative: true,
    supportsBridge: true,
  },
  {
    id: '@magpie-community/opencode-atomcode-auth',
    packageName: '@magpie-community/opencode-atomcode-auth',
    shortName: 'atomcode',
    name: 'AtomCode (AtomGit)',
    providers: ['atomcode'],
    summaryZh: 'AtomGit CodingPlan 浏览器 OAuth 登录，支持实时模型与额度窗口。',
    summaryEn: 'AtomGit CodingPlan browser OAuth sign-in with live models and quota.',
    kind: 'provider',
    supportsNative: true,
    supportsBridge: true,
  },
  {
    id: '@magpie-community/opencode-codearts-auth',
    packageName: '@magpie-community/opencode-codearts-auth',
    shortName: 'codearts',
    name: '华为云码道 CodeArts',
    providers: ['codearts'],
    summaryZh: '华为云 CodeArts（码道）编码套餐 OAuth 登录。',
    summaryEn: 'Huawei Cloud CodeArts coding plan OAuth sign-in.',
    kind: 'provider',
    supportsNative: true,
    supportsBridge: true,
  },
  {
    id: '@magpie-community/opencode-inkstone-auth',
    packageName: '@magpie-community/opencode-inkstone-auth',
    shortName: 'inkstone',
    name: '书生·端砚 Token Plan',
    providers: ['intern-inkstone'],
    summaryZh: '书生·端砚 Token Plan 浏览器登录，支持 5h/7d 窗口与模型列表。',
    summaryEn: 'Intern Inkstone Token Plan browser sign-in with 5h/7d quota windows.',
    kind: 'provider',
    supportsNative: true,
    supportsBridge: true,
  },
  {
    id: '@magpie-community/opencode-bailucode-auth',
    packageName: '@magpie-community/opencode-bailucode-auth',
    shortName: 'bailucode',
    name: '白鹿 BAILU AI',
    providers: ['bailucode'],
    summaryZh: '白鹿开放平台浏览器登录或 API Key，支持通行证额度查询。',
    summaryEn: 'BAILU AI Open Platform browser sign-in or API key.',
    kind: 'provider',
    supportsNative: true,
    supportsBridge: true,
  },
  {
    id: '@magpie-community/opencode-v0-auth',
    packageName: '@magpie-community/opencode-v0-auth',
    shortName: 'v0',
    name: 'Vercel v0',
    providers: ['v0'],
    summaryZh: '通过 Vercel v0 Platform API 接入 Mini / Pro / Max 模型。',
    summaryEn: 'Vercel v0 Mini, Pro, Max via Platform API.',
    kind: 'provider',
    supportsNative: true,
    supportsBridge: true,
  },
  {
    id: '@magpie-community/opencode-factory-auth',
    packageName: '@magpie-community/opencode-factory-auth',
    shortName: 'factory',
    name: 'Factory (Droid)',
    providers: ['factory'],
    summaryZh: 'Factory (Droid) 订阅账号登录。',
    summaryEn: 'Factory (Droid) subscription sign-in.',
    kind: 'provider',
    supportsNative: true,
    supportsBridge: true,
  },
  {
    id: '@magpie-community/opencode-warp-auth',
    packageName: '@magpie-community/opencode-warp-auth',
    shortName: 'warp',
    name: 'Warp 订阅',
    providers: ['warp'],
    summaryZh: 'Warp AI 终端订阅接入。',
    summaryEn: 'Warp AI subscription integration.',
    kind: 'provider',
    supportsNative: true,
    supportsBridge: true,
  },
];

interface RegistryRawEntry {
  package?: string;
  name?: string;
  kind?: string;
  icon?: string;
  providers?: unknown;
  summary?: { en?: string; zh?: string } | string;
}

interface CatalogCache {
  fetchedAt: number;
  items: MagpieCatalogPluginItem[];
  source: 'remote' | 'fallback';
}

const CATALOG_TTL_MS = 10 * 60 * 1000;
let catalogCache: CatalogCache | null = null;

function deriveShortName(pkg: string, providers: string[]): string {
  const m = /^@magpie-community\/opencode-([a-z0-9-]+?)-auth$/i.exec(pkg);
  if (m?.[1]) return m[1].toLowerCase();
  const m2 = /^opencode-([a-z0-9-]+?)-auth$/i.exec(pkg);
  if (m2?.[1]) return m2[1].toLowerCase();
  if (providers[0]) return providers[0].toLowerCase();
  return pkg.replace(/^@[^/]+\//, '').toLowerCase();
}

export async function fetchMagpiePluginCatalog(
  forceRefresh = false,
): Promise<{
  items: MagpieCatalogPluginItem[];
  builtinBridge: MagpieCatalogPluginItem[];
  source: 'remote' | 'fallback';
  fetchedAt: number;
}> {
  const now = Date.now();
  if (!forceRefresh && catalogCache && now - catalogCache.fetchedAt < CATALOG_TTL_MS) {
    return {
      items: catalogCache.items,
      builtinBridge: MAGPIE_BUILTIN_BRIDGE_SUBSCRIPTIONS,
      source: catalogCache.source,
      fetchedAt: catalogCache.fetchedAt,
    };
  }

  try {
    const res = await upstreamRequest(MAGPIE_REGISTRY_URL, {
      method: 'GET',
      headers: {
        Accept: 'application/json',
        'User-Agent': 'flash-studio/magpie-catalog',
      },
      signal: AbortSignal.timeout(8_000),
      allowPrivateNetwork: false,
    });
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      throw new Error(`HTTP ${res.status}`);
    }
    const text = await readResponseTextStrict(res, 2 * 1024 * 1024);
    const data = JSON.parse(text) as { plugins?: RegistryRawEntry[] };
    const rawPlugins = Array.isArray(data?.plugins) ? data.plugins : [];
    const seen = new Set<string>();
    const items: MagpieCatalogPluginItem[] = [];

    for (const entry of rawPlugins) {
      const pkg = typeof entry.package === 'string' ? entry.package.trim() : '';
      if (!pkg || seen.has(pkg)) continue;
      // Only include provider/subscription plugins (skip middleware, hooks, pages, tools, routing-only)
      if (entry.kind && entry.kind !== 'provider' && entry.kind !== 'auth') {
        continue;
      }
      const providers = Array.isArray(entry.providers)
        ? entry.providers.map((p) => String(p).trim()).filter(Boolean)
        : [];
      if (providers.length === 0) continue;

      seen.add(pkg);
      const summaryEn =
        typeof entry.summary === 'string'
          ? entry.summary
          : String(entry.summary?.en ?? '');
      const summaryZh =
        typeof entry.summary === 'string'
          ? entry.summary
          : String(entry.summary?.zh ?? summaryEn);

      items.push({
        id: pkg,
        packageName: pkg,
        shortName: deriveShortName(pkg, providers),
        name: String(entry.name || deriveShortName(pkg, providers)),
        providers,
        icon: typeof entry.icon === 'string' ? entry.icon : undefined,
        summaryZh,
        summaryEn,
        kind: 'provider',
        supportsNative: true,
        supportsBridge: true,
      });
    }

    if (items.length > 0) {
      // Put curated popular items first while preserving all remote items
      const curatedRank = new Map(
        CURATED_COMMUNITY_PROVIDER_PLUGINS.map((c, idx) => [c.packageName, idx]),
      );
      items.sort((a, b) => {
        const ra = curatedRank.get(a.packageName) ?? 9999;
        const rb = curatedRank.get(b.packageName) ?? 9999;
        if (ra !== rb) return ra - rb;
        return a.name.localeCompare(b.name);
      });

      catalogCache = { fetchedAt: now, items, source: 'remote' };
      return {
        items,
        builtinBridge: MAGPIE_BUILTIN_BRIDGE_SUBSCRIPTIONS,
        source: 'remote',
        fetchedAt: now,
      };
    }
  } catch {
    // Fallback to curated list when offline or GitHub is unreachable
  }

  catalogCache = {
    fetchedAt: now,
    items: CURATED_COMMUNITY_PROVIDER_PLUGINS,
    source: 'fallback',
  };
  return {
    items: CURATED_COMMUNITY_PROVIDER_PLUGINS,
    builtinBridge: MAGPIE_BUILTIN_BRIDGE_SUBSCRIPTIONS,
    source: 'fallback',
    fetchedAt: now,
  };
}

export async function resolveCommunityPackageSpec(
  rawInput: string,
): Promise<{ packageName: string; displayName?: string }> {
  const trimmed = rawInput.trim();
  if (!trimmed) {
    throw new Error('插件包名不能为空');
  }
  // Direct local file path (for custom or local plugins)
  if (
    trimmed.startsWith('./') ||
    trimmed.startsWith('../') ||
    trimmed.startsWith('/') ||
    trimmed.endsWith('.mjs') ||
    trimmed.endsWith('.js')
  ) {
    return { packageName: trimmed };
  }
  // Scoped npm package or explicit npm: prefix
  if (trimmed.startsWith('npm:')) {
    return { packageName: trimmed.slice(4).trim() };
  }
  if (trimmed.startsWith('@') || trimmed.includes('/')) {
    return { packageName: trimmed };
  }

  // Match against catalog shortName or provider id
  const lower = trimmed.toLowerCase();
  const catalog = await fetchMagpiePluginCatalog(false);
  const found = catalog.items.find(
    (item) =>
      item.shortName.toLowerCase() === lower ||
      item.packageName.toLowerCase() === lower ||
      item.name.toLowerCase() === lower ||
      item.providers.some((p) => p.toLowerCase() === lower),
  );
  if (found) {
    return { packageName: found.packageName, displayName: found.name };
  }
  return { packageName: trimmed };
}
