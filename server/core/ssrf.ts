import dns from 'node:dns';
import type { EndpointOverrides } from './presets.js';

export type OutboundDnsLookup = (
  hostname: string,
  options: { all: true; verbatim?: boolean },
) => Promise<Array<{ address: string; family: number }>>;

let testMockLoopbackOrigins: Set<string> | null = null;

/**
 * Registers an ephemeral `http://127.0.0.1:<port>` origin created by a Vitest
 * integration test so simulated external public services (e.g., mock OpenAI,
 * DeepSeek, or Webhook servers) can bind locally while keeping all non-registered
 * loopback ports, `localhost`, IPv6, RFC1918, CGNAT, and metadata SSRF checks
 * strictly fail-closed. Throws immediately if invoked outside Vitest.
 */
export function registerTestLoopbackOrigin(rawOriginOrUrl: string): () => void {
  if (process.env.VITEST !== 'true') {
    throw new Error(
      'registerTestLoopbackOrigin is restricted to Vitest suites only',
    );
  }
  const parsed = new URL(rawOriginOrUrl);
  if (parsed.hostname !== '127.0.0.1' || !parsed.port) {
    throw new Error(
      `registerTestLoopbackOrigin requires an explicit 127.0.0.1:<port> origin, got ${rawOriginOrUrl}`,
    );
  }
  if (!testMockLoopbackOrigins) {
    testMockLoopbackOrigins = new Set();
  }
  const origin = parsed.origin;
  testMockLoopbackOrigins.add(origin);
  return () => {
    testMockLoopbackOrigins?.delete(origin);
  };
}

export const DEFAULT_DNS_PIN_CACHE_TTL_MS = 45_000;
const MAX_DNS_PIN_CACHE_ENTRIES = 1000;

interface DnsPinCacheEntry {
  addresses: PinnedSocketAddress[];
  expiresAt: number;
}

const defaultDnsPinCache = new Map<string, DnsPinCacheEntry>();
let customDnsPinCaches = new WeakMap<
  OutboundDnsLookup,
  Map<string, DnsPinCacheEntry>
>();

export function clearOutboundDnsCache(): void {
  defaultDnsPinCache.clear();
  customDnsPinCaches = new WeakMap();
}

function getDnsPinCacheForLookup(
  customLookup?: OutboundDnsLookup,
): Map<string, DnsPinCacheEntry> {
  if (!customLookup) return defaultDnsPinCache;
  let map = customDnsPinCaches.get(customLookup);
  if (!map) {
    map = new Map();
    customDnsPinCaches.set(customLookup, map);
  }
  return map;
}

function writeDnsPinCache(
  cache: Map<string, DnsPinCacheEntry>,
  host: string,
  addresses: PinnedSocketAddress[],
  expiresAt: number,
): void {
  if (cache.has(host)) {
    cache.delete(host);
  } else if (cache.size >= MAX_DNS_PIN_CACHE_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(host, { addresses: [...addresses], expiresAt });
}

export function clearTestLoopbackOrigins(): void {
  testMockLoopbackOrigins?.clear();
  clearOutboundDnsCache();
}

export function isRegisteredTestLoopbackUrl(url: URL): boolean {
  if (process.env.VITEST !== 'true' || !testMockLoopbackOrigins) {
    return false;
  }
  return testMockLoopbackOrigins.has(url.origin);
}

export function isPrivateOrReservedIpv4(
  octets: [number, number, number, number],
): boolean {
  const [a, b, c] = octets;
  if (a === 0) return true; // 0.0.0.0/8 "this network"
  if (a === 10) return true; // 10.0.0.0/8 RFC1918
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT & 100.100.100.200 metadata
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local & 169.254.169.254 cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 RFC1918
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true; // 192.0.0.0/24 IETF & 192.0.2.0/24 TEST-NET-1
  if (a === 192 && b === 88 && c === 99) return true; // 192.88.99.0/24 6to4 relay anycast
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 RFC1918
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 benchmarking
  if (a === 198 && b === 51 && c === 100) return true; // 198.51.100.0/24 TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return true; // 203.0.113.0/24 TEST-NET-3
  if (a >= 224) return true; // 224.0.0.0/4 multicast & 240.0.0.0/4 reserved/broadcast
  return false;
}

export function parseIpv4DottedQuad(
  host: string,
): [number, number, number, number] | null {
  const parts = host.split('.');
  if (parts.length !== 4) return null;
  const nums: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    if (part.length > 1 && part.startsWith('0')) return null;
    const n = Number(part);
    if (!Number.isInteger(n) || n < 0 || n > 255) return null;
    nums.push(n);
  }
  return [nums[0]!, nums[1]!, nums[2]!, nums[3]!];
}

export function ipv4HextetsToOctets(
  hi: number,
  lo: number,
): [number, number, number, number] {
  return [(hi >> 8) & 0xff, hi & 0xff, (lo >> 8) & 0xff, lo & 0xff];
}

function expandIpv6Hextets(raw: string): number[] | null {
  let addr = raw.trim().toLowerCase();
  if (!addr || addr.includes('%')) return null;

  const lastColon = addr.lastIndexOf(':');
  let embeddedV4Hextets: [number, number] | null = null;
  if (lastColon >= 0) {
    const tail = addr.slice(lastColon + 1);
    if (tail.includes('.')) {
      const octets = parseIpv4DottedQuad(tail);
      if (!octets) return null;
      embeddedV4Hextets = [
        ((octets[0] << 8) | octets[1]) & 0xffff,
        ((octets[2] << 8) | octets[3]) & 0xffff,
      ];
      addr = addr.slice(0, lastColon + 1);
      if (addr.endsWith(':') && !addr.endsWith('::')) {
        addr = addr.slice(0, -1);
      }
    }
  }

  const dblIdx = addr.indexOf('::');
  if (dblIdx !== -1 && addr.indexOf('::', dblIdx + 2) !== -1) {
    return null;
  }

  const parseGroups = (seg: string): number[] | null => {
    if (!seg) return [];
    const parts = seg.split(':');
    const out: number[] = [];
    for (const p of parts) {
      if (!/^[0-9a-f]{1,4}$/.test(p)) return null;
      out.push(parseInt(p, 16));
    }
    return out;
  };

  let hextets: number[];
  if (dblIdx !== -1) {
    const leftRaw = addr.slice(0, dblIdx);
    const rightRaw = addr.slice(dblIdx + 2);
    const left = parseGroups(leftRaw);
    const right = parseGroups(rightRaw);
    if (!left || !right) return null;
    const totalUsed = left.length + right.length + (embeddedV4Hextets ? 2 : 0);
    if (totalUsed > 8) return null;
    const zeros = new Array<number>(8 - totalUsed).fill(0);
    hextets = [...left, ...zeros, ...right, ...(embeddedV4Hextets ?? [])];
  } else {
    const groups = parseGroups(addr);
    if (!groups) return null;
    hextets = [...groups, ...(embeddedV4Hextets ?? [])];
  }

  return hextets.length === 8 ? hextets : null;
}

export function normalizeHostnameLiteral(rawHostname: string): string {
  return rawHostname
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.+$/, '');
}

export function isPrivateOrReservedHostname(rawHostname: string): boolean {
  const host = normalizeHostnameLiteral(rawHostname);
  if (!host) return true;

  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host === 'metadata' ||
    host === 'metadata.goog' ||
    host.endsWith('.metadata.goog') ||
    host === 'instance-data'
  ) {
    return true;
  }

  const ipv4 = parseIpv4DottedQuad(host);
  if (ipv4) {
    return isPrivateOrReservedIpv4(ipv4);
  }

  // Catch non-standard numeric/hex/octal IPv4 forms if passed outside WHATWG URL normalization
  if (/^(?:0x[0-9a-f]+|\d+)(?:\.(?:0x[0-9a-f]+|\d+)){0,3}$/i.test(host)) {
    return true;
  }

  if (host.includes(':')) {
    if (host.includes('%')) return true;
    const h = expandIpv6Hextets(host);
    if (!h) return true;

    const [h0, h1, h2, h3, h4, h5, _h6, h7] = h as [
      number,
      number,
      number,
      number,
      number,
      number,
      number,
      number,
    ];

    // ::/128 (unspecified) and ::1/128 (loopback)
    if (
      h0 === 0 &&
      h1 === 0 &&
      h2 === 0 &&
      h3 === 0 &&
      h4 === 0 &&
      h5 === 0 &&
      _h6 === 0 &&
      (h7 === 0 || h7 === 1)
    ) {
      return true;
    }
    // IPv4-compatible IPv6 ::/96, IPv4-mapped IPv6 ::ffff:0:0/96, and SIIT ::ffff:0:0:0/96
    if (
      h0 === 0 &&
      h1 === 0 &&
      h2 === 0 &&
      h3 === 0 &&
      ((h4 === 0 && (h5 === 0 || h5 === 0xffff)) ||
        (h4 === 0xffff && h5 === 0))
    ) {
      return true;
    }
    // Discard-Only 100::/64
    if (h0 === 0x0100 && h1 === 0 && h2 === 0 && h3 === 0) {
      return true;
    }
    // Teredo 2001::/32, Benchmarking 2001:2::/48, Documentation 2001:db8::/32
    if (h0 === 0x2001) {
      if (h1 === 0x0000) return true;
      if (h1 === 0x0002 && h2 === 0) return true;
      if (h1 === 0x0db8) return true;
    }
    // NAT64 well-known / local-use prefixes (64:ff9b::/96 and 64:ff9b:1::/48)
    if (h0 === 0x0064 && h1 === 0xff9b) {
      if (h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0) return true;
      if (h2 === 0x0001) return true;
    }
    // 6to4 IPv6 embedding IPv4 in hextets 1..2: 2002:<hi>:<lo>::...
    if (h0 === 0x2002 && isPrivateOrReservedIpv4(ipv4HextetsToOctets(h1, h2))) {
      return true;
    }
    // Unique local fc00::/7
    if ((h0 & 0xfe00) === 0xfc00) return true;
    // Link-local fe80::/10 and deprecated site-local fec0::/10
    if ((h0 & 0xffc0) === 0xfe80 || (h0 & 0xffc0) === 0xfec0) return true;
    // Multicast ff00::/8
    if ((h0 & 0xff00) === 0xff00) return true;
  }

  return false;
}

export function validateUpstreamBaseUrl(
  rawUrl: string,
  opts?: { allowPrivateNetwork?: boolean; allowQuery?: boolean; allowHash?: boolean },
): { ok: true; url: URL } | { ok: false; message: string } {
  const allowPrivateNetwork = opts?.allowPrivateNetwork === true;
  const allowQuery = opts?.allowQuery === true;
  const allowHash = opts?.allowHash === true;
  const trimmed = rawUrl.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return {
      ok: false,
      message: '请输入有效的 Base URL（需包含 http:// 或 https://）',
    };
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, message: 'Base URL 仅支持 http:// 或 https:// 协议' };
  }

  if (parsed.username || parsed.password) {
    return {
      ok: false,
      message: 'Base URL 禁止包含用户名或密码（userinfo）凭据',
    };
  }

  if ((!allowQuery && parsed.search) || (!allowHash && parsed.hash)) {
    return {
      ok: false,
      message: 'Base URL 禁止包含查询参数（?）或锚点（#）',
    };
  }

  if (!allowPrivateNetwork && !isRegisteredTestLoopbackUrl(parsed)) {
    if (isPrivateOrReservedHostname(parsed.hostname)) {
      return {
        ok: false,
        message: '禁止使用本机、保留、CGNAT、元数据或内网地址作为目标 URL',
      };
    }
  }

  return { ok: true, url: parsed };
}

function isOfflineTestDummyHostname(host: string): boolean {
  return (
    host === 'example.com' ||
    host.endsWith('.example.com') ||
    host.endsWith('.invalid') ||
    host.endsWith('.test')
  );
}

export interface PinnedSocketAddress {
  address: string;
  family: 4 | 6;
}

/**
 * Resolves DNS at most ONCE and verifies every returned record against private,
 * loopback, link-local, CGNAT, metadata, and IPv4-mapped IPv6 ranges.
 * Returns `pinnedAddress` so the HTTP transport connects directly to the vetted IP,
 * defeating DNS rebinding TOCTOU. Fails CLOSED by default.
 */
export async function resolveAndPinOutboundUrl(
  rawUrl: string,
  opts?: {
    allowPrivateNetwork?: boolean;
    dnsLookup?: OutboundDnsLookup;
    allowOfflineDummyDomains?: boolean;
    disallowQuery?: boolean;
    dnsCacheTtlMs?: number;
    now?: number;
  },
): Promise<
  | {
      ok: true;
      url: URL;
      pinnedAddress?: PinnedSocketAddress;
      pinnedAddresses?: PinnedSocketAddress[];
    }
  | { ok: false; message: string }
> {
  const allowPrivateNetwork = opts?.allowPrivateNetwork === true;
  const baseCheck = validateUpstreamBaseUrl(rawUrl, {
    allowPrivateNetwork,
    allowQuery: opts?.disallowQuery !== true,
    allowHash: false,
  });
  if (!baseCheck.ok) {
    return baseCheck;
  }

  if (allowPrivateNetwork) {
    return { ok: true, url: baseCheck.url };
  }

  if (isRegisteredTestLoopbackUrl(baseCheck.url)) {
    const pin: PinnedSocketAddress = { address: '127.0.0.1', family: 4 };
    return {
      ok: true,
      url: baseCheck.url,
      pinnedAddress: pin,
      pinnedAddresses: [pin],
    };
  }

  const host = normalizeHostnameLiteral(baseCheck.url.hostname);
  const ipv4 = parseIpv4DottedQuad(host);
  if (ipv4) {
    const pin: PinnedSocketAddress = { address: host, family: 4 };
    return {
      ok: true,
      url: baseCheck.url,
      pinnedAddress: pin,
      pinnedAddresses: [pin],
    };
  }
  if (host.includes(':')) {
    const pin: PinnedSocketAddress = { address: host, family: 6 };
    return {
      ok: true,
      url: baseCheck.url,
      pinnedAddress: pin,
      pinnedAddresses: [pin],
    };
  }

  const now = opts?.now ?? Date.now();
  const cacheTtlMs =
    opts?.dnsCacheTtlMs !== undefined
      ? Math.max(0, Math.floor(opts.dnsCacheTtlMs))
      : DEFAULT_DNS_PIN_CACHE_TTL_MS;
  const cacheMap =
    cacheTtlMs > 0 ? getDnsPinCacheForLookup(opts?.dnsLookup) : null;
  if (cacheMap) {
    const cached = cacheMap.get(host);
    if (cached && now < cached.expiresAt && cached.addresses.length > 0) {
      const copy = cached.addresses.map((a) => ({ ...a }));
      return {
        ok: true,
        url: baseCheck.url,
        pinnedAddress: copy[0],
        pinnedAddresses: copy,
      };
    }
    if (cached) {
      cacheMap.delete(host);
    }
  }

  const lookupFn: OutboundDnsLookup =
    opts?.dnsLookup ??
    ((hostname, lookupOpts) => dns.promises.lookup(hostname, lookupOpts));

  try {
    const records = await lookupFn(host, { all: true, verbatim: true });
    if (!Array.isArray(records) || records.length === 0) {
      if (opts?.allowOfflineDummyDomains && isOfflineTestDummyHostname(host)) {
        return { ok: true, url: baseCheck.url };
      }
      return {
        ok: false,
        message: '目标域名 DNS 解析未返回有效公网地址，已按安全策略拒绝',
      };
    }

    const vetted: PinnedSocketAddress[] = [];
    const seen = new Set<string>();
    for (const rec of records) {
      if (!rec?.address || isPrivateOrReservedHostname(rec.address)) {
        // Fail-closed: never cache any host that returns even one private/reserved IP
        cacheMap?.delete(host);
        return {
          ok: false,
          message:
            '禁止访问解析到本机、保留、CGNAT、元数据或内网地址的域名（SSRF 防护）',
        };
      }
      const family: 4 | 6 =
        rec.family === 6 || rec.address.includes(':') ? 6 : 4;
      const key = `${family}:${normalizeHostnameLiteral(rec.address)}`;
      if (!seen.has(key)) {
        seen.add(key);
        vetted.push({ address: rec.address, family });
      }
    }

    if (cacheMap && vetted.length > 0) {
      writeDnsPinCache(cacheMap, host, vetted, now + cacheTtlMs);
    }

    return {
      ok: true,
      url: baseCheck.url,
      pinnedAddress: vetted[0],
      pinnedAddresses: vetted,
    };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (
      opts?.allowOfflineDummyDomains &&
      isOfflineTestDummyHostname(host) &&
      (code === 'ENOTFOUND' || code === 'EAI_AGAIN')
    ) {
      return { ok: true, url: baseCheck.url };
    }
    return {
      ok: false,
      message: '目标域名 DNS 解析失败，无法验证出站地址安全性（默认拒绝）',
    };
  }
}

/**
 * Validates `baseUrl` both syntactically and (when private network access is disallowed)
 * via DNS resolution so domains resolving to loopback/private/link-local IPs are rejected.
 * Fails closed by default (`allowPrivateNetwork: false`).
 */
export async function validateUpstreamBaseUrlWithDns(
  rawUrl: string,
  opts?: {
    allowPrivateNetwork?: boolean;
    dnsLookup?: OutboundDnsLookup;
    allowQuery?: boolean;
  },
): Promise<{ ok: true; url: URL } | { ok: false; message: string }> {
  const res = await resolveAndPinOutboundUrl(rawUrl, {
    allowPrivateNetwork: opts?.allowPrivateNetwork === true,
    dnsLookup: opts?.dnsLookup,
    allowOfflineDummyDomains: true,
    disallowQuery: opts?.allowQuery !== true,
  });
  if (!res.ok) return res;
  return { ok: true, url: res.url };
}

const ABSOLUTE_OVERRIDE_RE = /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i;

export function isAbsoluteEndpointOverride(rawValue: string): boolean {
  const trimmed = rawValue.trim();
  if (!trimmed) return false;
  return trimmed.includes('://') || ABSOLUTE_OVERRIDE_RE.test(trimmed);
}

export function validateMerchantEndpointOverrides(
  overrides?: EndpointOverrides,
): string | null {
  if (!overrides) return null;
  for (const key of [
    'openai-chat',
    'openai-responses',
    'anthropic',
    'gemini',
    'openai-embeddings',
    'openai-rerank',
    'openai-images',
    'openai-audio-speech',
    'openai-audio-transcriptions',
    'models',
  ] as const) {
    const val = overrides[key];
    if (typeof val === 'string' && isAbsoluteEndpointOverride(val)) {
      return '非平台自营渠道端点覆盖仅支持相对路径（如 /v1/chat/completions），禁止填写完整 URL';
    }
  }
  return null;
}

/**
 * Private target opt-in is strictly restricted to platform-owned (`mch_platform`)
 * self-hosted (`self_hosted`) channels.
 */
export function canChannelEnablePrivateTarget(channel: {
  ownerMerchantId?: string | null;
  sourceType?: string | null;
}): boolean {
  const merchantId = channel.ownerMerchantId?.trim();
  return (
    merchantId === 'mch_platform' && channel.sourceType === 'self_hosted'
  );
}

/**
 * Fails CLOSED (`false`) unless the channel is platform-owned (`mch_platform`),
 * `sourceType === 'self_hosted'`, AND the operator explicitly enabled
 * `allowPrivateTarget === true` on that channel.
 */
export function shouldAllowPrivateNetworkForChannel(
  _repo?: unknown,
  channel?: {
    ownerMerchantId?: string | null;
    sourceType?: string | null;
    allowPrivateTarget?: boolean | null;
  } | null,
  _deprecatedFlag?: boolean,
): boolean {
  if (!channel) return false;
  return (
    canChannelEnablePrivateTarget(channel) &&
    channel.allowPrivateTarget === true
  );
}
