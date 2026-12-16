export const MAX_CHANNEL_API_KEYS = 50;
export const MAX_ALLOWED_IPS_PER_KEY = 32;

const KEY_429_BACKOFF_MS = [30_000, 120_000, 300_000];
const KEY_AUTH_COOLDOWN_MS = 15 * 60_000;

export interface ChannelKeyPoolSummary {
  totalKeys: number;
  healthyKeys: number;
  cooledKeys: number;
  depletedKeys?: number;
}

interface PerKeyCooldownEntry {
  cooldownUntil: number;
  statusCode: number | null;
  consecutiveFailures: number;
}

export class InvalidIpAllowlistError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidIpAllowlistError';
  }
}

export class InvalidChannelKeyPoolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidChannelKeyPoolError';
  }
}

function parseStrictIpv4ToBigInt(addr: string): bigint | null {
  const parts = addr.split('.');
  if (parts.length !== 4) return null;
  let result = 0n;
  for (const part of parts) {
    if (!/^(?:0|[1-9]\d{0,2})$/.test(part)) return null;
    const n = Number(part);
    if (!Number.isInteger(n) || n < 0 || n > 255) return null;
    result = (result << 8n) | BigInt(n);
  }
  return result;
}

function formatBigIntToIpv4(val: bigint): string {
  const a = Number((val >> 24n) & 0xffn);
  const b = Number((val >> 16n) & 0xffn);
  const c = Number((val >> 8n) & 0xffn);
  const d = Number(val & 0xffn);
  return `${a}.${b}.${c}.${d}`;
}

function parseIpv6ToBigInt(addr: string): bigint | null {
  if (!addr.includes(':') || addr.includes(':::')) return null;

  let working = addr.toLowerCase();
  // Convert trailing embedded IPv4 (e.g. ::ffff:192.168.1.1) into two 16-bit hex groups
  const lastColon = working.lastIndexOf(':');
  if (lastColon !== -1 && working.slice(lastColon + 1).includes('.')) {
    const v4Big = parseStrictIpv4ToBigInt(working.slice(lastColon + 1));
    if (v4Big === null) return null;
    const hi = ((v4Big >> 16n) & 0xffffn).toString(16);
    const lo = (v4Big & 0xffffn).toString(16);
    working = `${working.slice(0, lastColon)}:${hi}:${lo}`;
  }

  const doubleColonParts = working.split('::');
  if (doubleColonParts.length > 2) return null;

  let groups: string[];
  if (doubleColonParts.length === 2) {
    const left = doubleColonParts[0] ? doubleColonParts[0].split(':') : [];
    const right = doubleColonParts[1] ? doubleColonParts[1].split(':') : [];
    if (
      left.some((g) => g.length === 0) ||
      right.some((g) => g.length === 0)
    ) {
      return null;
    }
    const missing = 8 - (left.length + right.length);
    if (missing < 1) return null;
    groups = [...left, ...new Array<string>(missing).fill('0'), ...right];
  } else {
    groups = working.split(':');
    if (groups.length !== 8) return null;
  }

  let out = 0n;
  for (const g of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
    out = (out << 16n) | BigInt(parseInt(g, 16));
  }
  return out;
}

interface ParsedIpOrCidr {
  family: 4 | 6;
  value: bigint;
  prefix: number;
  canonical: string;
}

const IPV4_MAPPED_PREFIX_MASK = 0xffffffffffffffffffffffff00000000n;
const IPV4_MAPPED_PREFIX_VAL = 0x00000000000000000000ffff00000000n;

function stripZoneAndPort(rawIp: string): string {
  let s = rawIp.trim();
  if (!s) return '';
  if (s.startsWith('[')) {
    const closeIdx = s.indexOf(']');
    if (closeIdx > 1) {
      s = s.slice(1, closeIdx);
    }
  } else if (s.includes('.') && (s.match(/:/g)?.length ?? 0) === 1) {
    const colonIdx = s.lastIndexOf(':');
    const maybePort = s.slice(colonIdx + 1);
    if (/^\d{1,5}$/.test(maybePort)) {
      s = s.slice(0, colonIdx);
    }
  }
  const pctIdx = s.indexOf('%');
  if (pctIdx !== -1) {
    s = s.slice(0, pctIdx);
  }
  return s.trim();
}

function parseEntry(rawEntry: string, allowCidr: boolean): ParsedIpOrCidr | null {
  const trimmed = rawEntry.trim();
  if (!trimmed) return null;

  let addrPart = trimmed;
  let prefixStr: string | null = null;
  const slashIdx = trimmed.indexOf('/');
  if (slashIdx !== -1) {
    if (!allowCidr || trimmed.indexOf('/', slashIdx + 1) !== -1) return null;
    addrPart = trimmed.slice(0, slashIdx).trim();
    prefixStr = trimmed.slice(slashIdx + 1).trim();
    if (!/^(?:0|[1-9]\d{0,2})$/.test(prefixStr)) return null;
  }

  const cleanAddr = allowCidr ? addrPart : stripZoneAndPort(addrPart);
  if (!cleanAddr) return null;

  const v4 = parseStrictIpv4ToBigInt(cleanAddr);
  if (v4 !== null) {
    const prefix = prefixStr !== null ? Number(prefixStr) : 32;
    if (!Number.isInteger(prefix) || prefix < 0 || prefix > 32) return null;
    const masked =
      prefix === 0
        ? 0n
        : prefix === 32
          ? v4
          : (v4 >> BigInt(32 - prefix)) << BigInt(32 - prefix);
    const canonicalIp = formatBigIntToIpv4(masked);
    return {
      family: 4,
      value: masked,
      prefix,
      canonical: prefixStr !== null ? `${canonicalIp}/${prefix}` : canonicalIp,
    };
  }

  const v6 = parseIpv6ToBigInt(cleanAddr);
  if (v6 !== null) {
    const prefix = prefixStr !== null ? Number(prefixStr) : 128;
    if (!Number.isInteger(prefix) || prefix < 0 || prefix > 128) return null;

    // Normalize IPv4-mapped IPv6 (::ffff:a.b.c.d or ::ffff:a.b.c.d/96..128) into IPv4
    if (
      (v6 & IPV4_MAPPED_PREFIX_MASK) === IPV4_MAPPED_PREFIX_VAL &&
      prefix >= 96
    ) {
      const embeddedV4 = v6 & 0xffffffffn;
      const v4Prefix = prefix - 96;
      const maskedV4 =
        v4Prefix === 0
          ? 0n
          : v4Prefix === 32
            ? embeddedV4
            : (embeddedV4 >> BigInt(32 - v4Prefix)) << BigInt(32 - v4Prefix);
      const canonicalV4 = formatBigIntToIpv4(maskedV4);
      return {
        family: 4,
        value: maskedV4,
        prefix: v4Prefix,
        canonical:
          prefixStr !== null ? `${canonicalV4}/${v4Prefix}` : canonicalV4,
      };
    }

    const maskedV6 =
      prefix === 0
        ? 0n
        : prefix === 128
          ? v6
          : (v6 >> BigInt(128 - prefix)) << BigInt(128 - prefix);
    const lowerAddr = cleanAddr.toLowerCase();
    return {
      family: 6,
      value: maskedV6,
      prefix,
      canonical: prefixStr !== null ? `${lowerAddr}/${prefix}` : lowerAddr,
    };
  }

  return null;
}

export function parseAndValidateIpAllowlist(input: unknown): string[] {
  if (input === undefined || input === null) return [];
  if (!Array.isArray(input)) {
    throw new InvalidIpAllowlistError('IP 白名单必须是字符串数组');
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const rawItem of input) {
    if (typeof rawItem !== 'string') {
      throw new InvalidIpAllowlistError('IP 白名单项必须为字符串');
    }
    const trimmed = rawItem.trim();
    if (!trimmed) continue;
    const parsed = parseEntry(trimmed, true);
    if (!parsed) {
      throw new InvalidIpAllowlistError(
        `无效的 IP 或 CIDR 白名单规则: "${trimmed.slice(0, 64)}"（示例: 203.0.113.5、10.0.0.0/8、2001:db8::/32）`,
      );
    }
    if (!seen.has(parsed.canonical)) {
      seen.add(parsed.canonical);
      out.push(parsed.canonical);
    }
    if (out.length > MAX_ALLOWED_IPS_PER_KEY) {
      throw new InvalidIpAllowlistError(
        `每个子 Key 最多允许配置 ${MAX_ALLOWED_IPS_PER_KEY} 条 IP / CIDR 白名单规则`,
      );
    }
  }
  return out;
}

export function isClientIpAllowed(
  clientIp: string | null | undefined,
  allowedIps: readonly string[] | null | undefined,
): boolean {
  if (!allowedIps || allowedIps.length === 0) {
    return true;
  }
  if (!clientIp || clientIp === 'unknown') {
    return false;
  }
  const parsedClient = parseEntry(clientIp, false);
  if (!parsedClient) {
    return false;
  }

  for (const ruleStr of allowedIps) {
    const rule = parseEntry(ruleStr, true);
    if (!rule || rule.family !== parsedClient.family) continue;
    const width = rule.family === 4 ? 32 : 128;
    if (rule.prefix === 0) return true;
    if (rule.prefix >= width) {
      if (parsedClient.value === rule.value) return true;
      continue;
    }
    const shift = BigInt(width - rule.prefix);
    if ((parsedClient.value >> shift) === (rule.value >> shift)) {
      return true;
    }
  }
  return false;
}

export function cleanChannelApiKeys(rawKeys: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of rawKeys) {
    if (typeof raw !== 'string') continue;
    const trimmed = raw.trim();
    if (!trimmed) continue;
    if (trimmed.length > 512) {
      throw new InvalidChannelKeyPoolError('单个上游 API Key 长度不能超过 512 个字符');
    }
    if (!seen.has(trimmed)) {
      seen.add(trimmed);
      out.push(trimmed);
    }
    if (out.length > MAX_CHANNEL_API_KEYS) {
      throw new InvalidChannelKeyPoolError(
        `单个渠道最多支持配置 ${MAX_CHANNEL_API_KEYS} 个轮询 API Key`,
      );
    }
  }
  return out;
}

export function resolveChannelApiKeys(params: {
  apiKey?: string;
  apiKeys?: readonly string[];
  clearApiKey?: boolean;
  existingApiKeys?: readonly string[];
  existingApiKey?: string;
}): string[] {
  if (params.clearApiKey) {
    return [];
  }
  if (params.apiKeys !== undefined) {
    const cleaned = cleanChannelApiKeys(params.apiKeys);
    if (cleaned.length > 0) {
      return cleaned;
    }
  }
  if (params.apiKey !== undefined && params.apiKey.trim().length > 0) {
    return cleanChannelApiKeys([params.apiKey]);
  }
  if (params.existingApiKeys && params.existingApiKeys.length > 0) {
    return [...params.existingApiKeys];
  }
  if (params.existingApiKey && params.existingApiKey.trim().length > 0) {
    return [params.existingApiKey.trim()];
  }
  return [];
}

export class ChannelKeyPoolRuntime {
  private readonly rrCursors = new Map<string, number>();
  private readonly cooldownsByChannel = new Map<
    string,
    Map<number, PerKeyCooldownEntry>
  >();
  private readonly depletedByChannel = new Map<string, Set<number>>();

  public setDepletedKeys(
    channelId: string,
    depletedIndices: ReadonlySet<number>,
  ): void {
    if (depletedIndices.size === 0) {
      this.depletedByChannel.delete(channelId);
      return;
    }
    this.depletedByChannel.set(channelId, new Set(depletedIndices));
  }

  public isKeyDepleted(channelId: string, idx: number): boolean {
    return this.depletedByChannel.get(channelId)?.has(idx) ?? false;
  }

  public markKeyDepleted(
    channelId: string,
    keyIndex: number,
    poolSize: number,
    _reason?: string,
  ): void {
    if (poolSize <= 0 || keyIndex < 0) return;
    let set = this.depletedByChannel.get(channelId);
    if (!set) {
      set = new Set<number>();
      this.depletedByChannel.set(channelId, set);
    }
    set.add(keyIndex);
  }

  private getEffectivePool(channel: {
    apiKey: string;
    apiKeys?: readonly string[];
  }): readonly string[] {
    if (channel.apiKeys && channel.apiKeys.length > 0) {
      return channel.apiKeys;
    }
    return channel.apiKey ? [channel.apiKey] : [];
  }

  private getKeyCooldownUntil(
    channelMap: Map<number, PerKeyCooldownEntry> | undefined,
    idx: number,
    now: number,
  ): number {
    const entry = channelMap?.get(idx);
    if (!entry) return 0;
    if (entry.cooldownUntil <= now && now - entry.cooldownUntil >= 30 * 60_000) {
      channelMap!.delete(idx);
      return 0;
    }
    return entry.cooldownUntil > now ? entry.cooldownUntil : 0;
  }

  public getPoolSummary(
    channelId: string,
    poolSize: number,
    now = Date.now(),
  ): ChannelKeyPoolSummary {
    const totalKeys = Math.max(0, Math.floor(poolSize));
    if (totalKeys === 0) {
      return { totalKeys: 0, healthyKeys: 0, cooledKeys: 0 };
    }
    const channelMap = this.cooldownsByChannel.get(channelId);
    const depletedSet = this.depletedByChannel.get(channelId);
    let cooledKeys = 0;
    let depletedKeys = 0;
    let unavailableKeys = 0;
    for (let i = 0; i < totalKeys; i += 1) {
      const isCooled = this.getKeyCooldownUntil(channelMap, i, now) > now;
      const isDepleted = depletedSet?.has(i) ?? false;
      if (isCooled) cooledKeys += 1;
      if (isDepleted) depletedKeys += 1;
      if (isCooled || isDepleted) unavailableKeys += 1;
    }
    return {
      totalKeys,
      healthyKeys: Math.max(0, totalKeys - unavailableKeys),
      cooledKeys,
      ...(depletedKeys > 0 ? { depletedKeys } : {}),
    };
  }

  public selectApiKey(
    channel: { id: string; apiKey: string; apiKeys?: readonly string[] },
    now = Date.now(),
    excludeIndices?: ReadonlySet<number>,
  ): {
    apiKey: string;
    keyIndex: number;
    poolSize: number;
    healthyKeys: number;
    cooledKeys: number;
  } {
    const pool = this.getEffectivePool(channel);
    const poolSize = pool.length;
    if (poolSize === 0) {
      return {
        apiKey: '',
        keyIndex: 0,
        poolSize: 0,
        healthyKeys: 0,
        cooledKeys: 0,
      };
    }

    const channelMap = this.cooldownsByChannel.get(channel.id);
    const depletedSet = this.depletedByChannel.get(channel.id);
    const summary = this.getPoolSummary(channel.id, poolSize, now);
    const startCursor = this.rrCursors.get(channel.id) ?? 0;

    for (let offset = 0; offset < poolSize; offset += 1) {
      const idx = (startCursor + offset) % poolSize;
      if (excludeIndices?.has(idx)) continue;
      if (depletedSet?.has(idx)) continue;
      if (this.getKeyCooldownUntil(channelMap, idx, now) <= now) {
        this.rrCursors.set(channel.id, (idx + 1) % poolSize);
        return {
          apiKey: pool[idx]!,
          keyIndex: idx,
          poolSize,
          healthyKeys: summary.healthyKeys,
          cooledKeys: summary.cooledKeys,
        };
      }
    }

    // Fallback: prefer non-depleted cooled key with earliest cooldown expiry before depleted keys
    let bestIdx = -1;
    let earliestUntil = Number.POSITIVE_INFINITY;
    for (let offset = 0; offset < poolSize; offset += 1) {
      const idx = (startCursor + offset) % poolSize;
      if (excludeIndices?.has(idx)) continue;
      if (depletedSet?.has(idx)) continue;
      const until = this.getKeyCooldownUntil(channelMap, idx, now);
      if (until < earliestUntil) {
        earliestUntil = until;
        bestIdx = idx;
      }
    }
    if (bestIdx === -1) {
      for (let offset = 0; offset < poolSize; offset += 1) {
        const idx = (startCursor + offset) % poolSize;
        if (excludeIndices?.has(idx)) continue;
        const until = this.getKeyCooldownUntil(channelMap, idx, now);
        if (until < earliestUntil) {
          earliestUntil = until;
          bestIdx = idx;
        }
      }
    }
    if (bestIdx === -1) {
      bestIdx = startCursor % poolSize;
    }
    this.rrCursors.set(channel.id, (bestIdx + 1) % poolSize);
    return {
      apiKey: pool[bestIdx]!,
      keyIndex: bestIdx,
      poolSize,
      healthyKeys: summary.healthyKeys,
      cooledKeys: summary.cooledKeys,
    };
  }

  public markKeyFailure(
    channelId: string,
    keyIndex: number,
    poolSize: number,
    statusCode: number,
    retryAfterMs?: number | null,
    now = Date.now(),
  ): {
    keyCooldownMs: number;
    allKeysCooled: boolean;
    healthyKeys: number;
    cooledKeys: number;
  } {
    const safePoolSize = Math.max(1, Math.floor(poolSize));
    const safeIdx = Math.max(0, Math.min(safePoolSize - 1, Math.floor(keyIndex)));
    let channelMap = this.cooldownsByChannel.get(channelId);
    if (!channelMap) {
      channelMap = new Map<number, PerKeyCooldownEntry>();
      this.cooldownsByChannel.set(channelId, channelMap);
    }

    const prev = channelMap.get(safeIdx);
    const consecutiveFailures = (prev?.consecutiveFailures ?? 0) + 1;

    let keyCooldownMs: number;
    if (retryAfterMs && retryAfterMs > 0) {
      keyCooldownMs = Math.min(Math.max(retryAfterMs, 5_000), 30 * 60_000);
    } else if (statusCode === 401 || statusCode === 402 || statusCode === 403) {
      keyCooldownMs = KEY_AUTH_COOLDOWN_MS;
    } else {
      const stepIdx = Math.min(
        consecutiveFailures - 1,
        KEY_429_BACKOFF_MS.length - 1,
      );
      keyCooldownMs = KEY_429_BACKOFF_MS[stepIdx]!;
    }

    channelMap.set(safeIdx, {
      cooldownUntil: now + keyCooldownMs,
      statusCode,
      consecutiveFailures,
    });

    const summary = this.getPoolSummary(channelId, safePoolSize, now);
    return {
      keyCooldownMs,
      allKeysCooled: summary.healthyKeys === 0,
      healthyKeys: summary.healthyKeys,
      cooledKeys: summary.cooledKeys,
    };
  }

  public markKeySuccess(channelId: string, keyIndex: number): void {
    const channelMap = this.cooldownsByChannel.get(channelId);
    if (channelMap) {
      channelMap.delete(keyIndex);
      if (channelMap.size === 0) {
        this.cooldownsByChannel.delete(channelId);
      }
    }
    const depleted = this.depletedByChannel.get(channelId);
    if (depleted) {
      depleted.delete(keyIndex);
      if (depleted.size === 0) {
        this.depletedByChannel.delete(channelId);
      }
    }
  }

  public resetChannel(channelId: string): void {
    this.rrCursors.delete(channelId);
    this.cooldownsByChannel.delete(channelId);
    this.depletedByChannel.delete(channelId);
  }
}
