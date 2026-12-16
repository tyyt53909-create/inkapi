import { getPresetById, type AuthType, type ChannelProtocol, type EndpointOverrides, type ProviderPresetId } from './presets.js';
import { SettlementService } from './settlement-worker.js';
import { canChannelEnablePrivateTarget, isAbsoluteEndpointOverride, shouldAllowPrivateNetworkForChannel, validateMerchantEndpointOverrides, validateUpstreamBaseUrlWithDns, type OutboundDnsLookup } from './ssrf.js';
import {
  buildChannelCustomHealthProbeUrl,
  buildUpstreamHeaders,
  buildUpstreamUrl,
  matchesHealthProbeExpectedStatus,
} from './upstream.js';
import {
  buildMultipartAudioBody,
  createSilentWavBuffer,
  isValidSynthesizedAudioPayload,
} from '../protocols/audio-handler.js';
import { readResponseTextLimited, upstreamRequest } from './upstream-fetch.js';
import { InvalidChannelFieldError, VALID_CHANNEL_SOURCE_TYPES, VALID_CHANNEL_VISIBILITIES, type ChannelRecord, type ChannelSourceType, type ChannelVisibility, type FlashRepository } from '../db/repositories.js';
import { PLATFORM_MERCHANT_ID, type FlashDatabase } from '../db/sqlite.js';

export const MAX_BATCH_CHANNELS = 50;
export const MAX_BATCH_RAW_CHARS = 262_144;
export type BatchChannelFormat = 'json' | 'csv' | 'lines';
export type DuplicateNamePolicy = 'skip' | 'suffix' | 'error';

export type BatchChannelActor =
  | { mode: 'operator' }
  | { mode: 'merchant'; merchantId: string; ownerUserId: string; riskAcknowledged?: boolean };

export interface BatchChannelItemInput {
  name?: string; providerPreset?: ProviderPresetId | string; providerLabel?: string;
  baseUrl?: string; apiKey?: string; apiKeys?: string[] | string; authType?: AuthType | string; authHeaderName?: string;
  upstreamModel?: string; modelPatterns?: string[] | string; protocols?: ChannelProtocol[] | string;
  endpointOverrides?: EndpointOverrides; extraHeaders?: Record<string, string>;
  sourceType?: ChannelSourceType | string; visibility?: ChannelVisibility | string;
  merchantMultiplier?: number | string; tier?: number | string; weight?: number | string;
  maxConcurrency?: number | string; channelGroup?: string; allowResale?: boolean | string;
  allowPrivateTarget?: boolean | string; upstreamChannelId?: string | null;
  enabled?: boolean | string; notes?: string; ownerMerchantId?: string; riskAcknowledged?: boolean | string;
}

export type BatchChannelDefaults = Partial<BatchChannelItemInput> & { namePrefix?: string };
export interface ParseBatchChannelInputParams { format: BatchChannelFormat; rawText?: string; items?: unknown[]; defaults?: BatchChannelDefaults; }
export interface BatchImportRowResult { index: number; name: string; status: 'created' | 'valid' | 'skipped' | 'error'; channelId?: string; error?: string; }
export interface BatchImportResult { ok: boolean; dryRun: boolean; summary: { total: number; created: number; valid: number; skipped: number; failed: number }; results: BatchImportRowResult[]; }
export interface ExecuteBatchImportParams { db: FlashDatabase; repo: FlashRepository; actor: BatchChannelActor; items: BatchChannelItemInput[]; defaults?: BatchChannelDefaults; dryRun?: boolean; onDuplicateName?: DuplicateNamePolicy; dnsLookup?: OutboundDnsLookup; }
export interface BatchChannelProbeOutcome { ok: boolean; statusCode: number | null; latencyMs: number; message: string; }
export type BatchChannelProbeFn = (params: { channel: ChannelRecord; allowPrivateNetwork: boolean; timeoutMs: number; }) => Promise<BatchChannelProbeOutcome>;
export interface BatchChannelTestItemResult { channelId: string; name: string; status: 'passed' | 'failed' | 'not_found'; ok: boolean; statusCode: number | null; latencyMs: number; message: string; error?: string; }
export interface BatchChannelTestResult { ok: true; summary: { total: number; passed: number; failed: number }; results: BatchChannelTestItemResult[]; }
export interface ExecuteBatchTestParams { repo: FlashRepository; actor: BatchChannelActor; channelIds: string[]; concurrency?: number; timeoutMs?: number; probeFn?: BatchChannelProbeFn; dnsLookup?: OutboundDnsLookup; }

export class BatchParseError extends Error {
  constructor(public readonly code: 'batch_limit_exceeded' | 'invalid_batch_format', message: string, public readonly statusCode = 400) {
    super(message);
    this.name = 'BatchParseError';
  }
}

const VALID_PROTOCOLS = new Set<ChannelProtocol>(['openai-chat', 'openai-responses', 'anthropic', 'gemini', 'openai-embeddings', 'openai-rerank', 'openai-images', 'openai-audio-speech', 'openai-audio-transcriptions']);
const VALID_AUTH_TYPES = new Set<AuthType>(['bearer', 'x-api-key', 'custom-header', 'none']);
const VALID_OVERRIDE_KEYS = new Set<keyof EndpointOverrides>(['openai-chat', 'openai-responses', 'anthropic', 'gemini', 'openai-embeddings', 'openai-rerank', 'openai-images', 'openai-audio-speech', 'openai-audio-transcriptions', 'models']);
const FORBIDDEN_RECORD_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const CSV_HEADER_MAP: Record<string, keyof BatchChannelItemInput> = {
  name: 'name', providerpreset: 'providerPreset', preset: 'providerPreset',
  providerlabel: 'providerLabel', baseurl: 'baseUrl', url: 'baseUrl',
  apikey: 'apiKey', key: 'apiKey', authtype: 'authType', authheadername: 'authHeaderName',
  upstreammodel: 'upstreamModel', model: 'upstreamModel', modelpatterns: 'modelPatterns',
  protocols: 'protocols', sourcetype: 'sourceType', visibility: 'visibility',
  merchantmultiplier: 'merchantMultiplier', multiplier: 'merchantMultiplier',
  tier: 'tier', weight: 'weight', maxconcurrency: 'maxConcurrency',
  channelgroup: 'channelGroup', group: 'channelGroup', allowresale: 'allowResale',
  allowprivatetarget: 'allowPrivateTarget', upstreamchannelid: 'upstreamChannelId',
  enabled: 'enabled', notes: 'notes', ownermerchantid: 'ownerMerchantId',
  riskacknowledged: 'riskAcknowledged',
};

const parseBool = (val: unknown): boolean | undefined => {
  if (typeof val === 'boolean') return val;
  if (typeof val === 'number') return val !== 0;
  if (typeof val === 'string') {
    const low = val.trim().toLowerCase();
    if (low === 'true' || low === '1' || low === 'yes' || low === 'y') return true;
    if (low === 'false' || low === '0' || low === 'no' || low === 'n') return false;
  }
  return undefined;
};

const parseNum = (val: unknown): number | undefined => {
  if (typeof val === 'number') return Number.isFinite(val) ? val : undefined;
  if (typeof val === 'string' && val.trim() !== '') {
    const n = Number(val.trim());
    return Number.isFinite(n) ? n : undefined;
  }
  return undefined;
};

const parseList = (val: unknown): string[] | undefined => {
  if (Array.isArray(val)) return val.slice(0, 64).map((v) => String(v ?? '').trim()).filter(Boolean);
  if (typeof val === 'string') return val.trim() ? val.split(/[;,|]+/).map((s) => s.trim()).filter(Boolean).slice(0, 64) : [];
  return undefined;
};

function parseSafeStringMap(val: unknown, allowedKeys?: ReadonlySet<string>): Record<string, string> | null {
  if (val === undefined) return {};
  if (!val || typeof val !== 'object' || Array.isArray(val)) return null;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
    const key = k.trim();
    if (!key || FORBIDDEN_RECORD_KEYS.has(key)) continue;
    if (allowedKeys && !allowedKeys.has(key)) return null;
    if (typeof v !== 'string') return null;
    const trimmed = v.trim();
    if (trimmed) out[key] = trimmed;
  }
  return out;
}

function parseCsvMatrix(raw: string): string[][] {
  if (raw.length > MAX_BATCH_RAW_CHARS) throw new BatchParseError('batch_limit_exceeded', '批量导入文本过大（单次上限 256 KB）');
  const input = raw.replace(/^\uFEFF/, '');
  const rows: string[][] = [];
  let row: string[] = [], cell = '', inQuotes = false, lineCount = 1;
  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (input[i + 1] === '"') { cell += '"'; i += 1; } else inQuotes = false;
      } else {
        if (ch === '\n') lineCount += 1;
        cell += ch;
      }
    } else if (ch === '"') { inQuotes = true; }
    else if (ch === ',') { row.push(cell); cell = ''; }
    else if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && input[i + 1] === '\n') i += 1;
      lineCount += 1;
      row.push(cell);
      if (row.some((c) => c.trim().length > 0)) {
        rows.push(row);
        if (rows.length > MAX_BATCH_CHANNELS + 1) throw new BatchParseError('batch_limit_exceeded', `单次批量导入条数不能超过 ${MAX_BATCH_CHANNELS} 条`);
      }
      row = []; cell = '';
    } else cell += ch;
    if (lineCount > 500) throw new BatchParseError('batch_limit_exceeded', '批量导入行数过多（上限 500 行）');
  }
  if (inQuotes) throw new BatchParseError('invalid_batch_format', 'CSV 引号未闭合');
  if (cell.length > 0 || row.length > 0) {
    row.push(cell);
    if (row.some((c) => c.trim().length > 0)) rows.push(row);
  }
  if (rows.length > MAX_BATCH_CHANNELS + 1) throw new BatchParseError('batch_limit_exceeded', `单次批量导入条数不能超过 ${MAX_BATCH_CHANNELS} 条`);
  return rows;
}

function mergeDefaults(item: BatchChannelItemInput, defaults: BatchChannelDefaults | undefined, idx: number): BatchChannelItemInput {
  const merged: BatchChannelItemInput = { ...(defaults ?? {}) };
  for (const [k, v] of Object.entries(item)) {
    if (v !== undefined && v !== '') (merged as Record<string, unknown>)[k] = v;
  }
  if (!merged.name || !String(merged.name).trim()) {
    merged.name = `${defaults?.namePrefix?.trim() || '节点'} #${idx + 1}`;
  }
  return merged;
}

export function parseBatchChannelInput(params: ParseBatchChannelInputParams): BatchChannelItemInput[] {
  const { format, rawText = '', defaults } = params;
  if (rawText.length > MAX_BATCH_RAW_CHARS) throw new BatchParseError('batch_limit_exceeded', '批量导入文本过大（单次上限 256 KB）');
  const rawItems: BatchChannelItemInput[] = [];

  if (format === 'json') {
    let source: unknown = params.items;
    if (source === undefined) {
      if (!rawText.trim()) throw new BatchParseError('batch_limit_exceeded', '批量导入内容不能为空（需 1–50 条）');
      try { source = JSON.parse(rawText.trim()); } catch { throw new BatchParseError('invalid_batch_format', 'JSON 格式解析失败'); }
    }
    const arr = Array.isArray(source) ? source
      : source && typeof source === 'object' && Array.isArray((source as { channels?: unknown[] }).channels) ? (source as { channels: unknown[] }).channels : null;
    if (!arr) throw new BatchParseError('invalid_batch_format', 'JSON 需为数组或包含 channels 数组的对象');
    if (arr.length === 0 || arr.length > MAX_BATCH_CHANNELS) throw new BatchParseError('batch_limit_exceeded', `单次批量导入条数需为 1–${MAX_BATCH_CHANNELS} 条（当前 ${arr.length} 条）`);
    for (const el of arr) {
      if (!el || typeof el !== 'object' || Array.isArray(el)) throw new BatchParseError('invalid_batch_format', 'JSON 数组中每一项都必须是对象');
      rawItems.push(el as BatchChannelItemInput);
    }
  } else if (format === 'csv') {
    const matrix = parseCsvMatrix(rawText);
    if (matrix.length < 2) throw new BatchParseError('batch_limit_exceeded', 'CSV 至少需包含表头与 1 条渠道记录');
    const fields = matrix[0]!.map((h) => CSV_HEADER_MAP[h.trim().toLowerCase().replace(/[_\-\s]+/g, '')] ?? null);
    if (!fields.some(Boolean)) throw new BatchParseError('invalid_batch_format', 'CSV 表头未匹配到任何有效字段');
    for (let r = 1; r < matrix.length; r += 1) {
      const item: BatchChannelItemInput = {};
      for (let c = 0; c < fields.length; c += 1) {
        const val = (matrix[r]![c] ?? '').trim();
        if (fields[c] && val !== '') (item as Record<string, unknown>)[fields[c]!] = val;
      }
      rawItems.push(item);
    }
  } else if (format === 'lines') {
    const rawLines = rawText.replace(/^\uFEFF/, '').split(/\r?\n/, 1001);
    if (rawLines.length > 1000) throw new BatchParseError('batch_limit_exceeded', '批量导入行数过多（上限 1000 行）');
    const isUrl = (s?: string) => Boolean(s && /^https?:\/\//i.test(s));
    for (const rawLine of rawLines) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#')) continue;
      if (rawItems.length >= MAX_BATCH_CHANNELS) throw new BatchParseError('batch_limit_exceeded', `单次批量导入条数需为 1–${MAX_BATCH_CHANNELS} 条`);
      const parts = line.includes('|') ? line.split('|').map((p) => p.trim())
        : line.includes(',') ? (parseCsvMatrix(line)[0]?.map((p) => p.trim()) ?? [line])
        : line.includes('\t') ? line.split('\t').map((p) => p.trim()) : [line];
      const item: BatchChannelItemInput = {};
      if (parts.length >= 2 && !isUrl(parts[0]) && isUrl(parts[1])) {
        if (parts[0]) item.name = parts[0];
        item.baseUrl = parts[1];
        if (parts[2]) item.apiKey = parts[2];
        if (parts[3]) item.providerPreset = parts[3];
        if (parts[4]) item.upstreamModel = parts[4];
      } else {
        item.baseUrl = parts[0];
        if (parts[1]) item.apiKey = parts[1];
        if (parts[2]) item.providerPreset = parts[2];
        if (parts[3]) item.upstreamModel = parts[3];
      }
      rawItems.push(item);
    }
  } else {
    throw new BatchParseError('invalid_batch_format', `不支持的批量导入格式: ${String(format)}`);
  }

  if (rawItems.length === 0 || rawItems.length > MAX_BATCH_CHANNELS) {
    throw new BatchParseError('batch_limit_exceeded', `单次批量导入条数需为 1–${MAX_BATCH_CHANNELS} 条（当前 ${rawItems.length} 条）`);
  }
  return rawItems.map((item, idx) => mergeDefaults(item, defaults, idx));
}

function resolveUniqueName(baseName: string, used: Set<string>): string {
  const clean = baseName.trim().slice(0, 80);
  if (!used.has(clean.toLowerCase())) return clean;
  for (let n = 2; n <= 9999; n += 1) {
    const suffix = ` #${n}`;
    const candidate = `${clean.slice(0, 80 - suffix.length)}${suffix}`;
    if (!used.has(candidate.toLowerCase())) return candidate;
  }
  return `${clean.slice(0, 72)} #${Date.now() % 100000}`;
}

export async function executeBatchChannelImport(params: ExecuteBatchImportParams): Promise<BatchImportResult> {
  const { db, repo, actor, items, defaults, dryRun = false, dnsLookup } = params;
  const onDuplicateName: DuplicateNamePolicy = params.onDuplicateName ?? 'skip';
  if (!Array.isArray(items) || items.length === 0 || items.length > MAX_BATCH_CHANNELS) {
    throw new BatchParseError('batch_limit_exceeded', `单次批量导入条数需为 1–${MAX_BATCH_CHANNELS} 条（当前 ${items?.length ?? 0} 条）`);
  }

  const settlement = new SettlementService(db, repo);
  const usedNames = new Set<string>(
    repo.listChannels().filter((ch) => actor.mode === 'operator' || ch.ownerMerchantId === actor.merchantId).map((ch) => ch.name.trim().toLowerCase()),
  );
  const merchantActive = actor.mode === 'merchant' ? repo.isMerchantActive(actor.merchantId) : true;
  const results: BatchImportRowResult[] = [];
  let created = 0, valid = 0, skipped = 0, failed = 0;

  for (let i = 0; i < items.length; i += 1) {
    const raw = items[i] ?? {};
    const rawName = (typeof raw.name === 'string' && raw.name.trim()) || `${defaults?.namePrefix?.trim() || '节点'} #${i + 1}`;
    const fail = (error: string): void => { failed += 1; results.push({ index: i, name: rawName, status: 'error', error }); };

    if (!merchantActive) { fail('商家账号已停用，禁止导入渠道'); continue; }
    if (rawName.length > 80) { fail('渠道名称长度不能超过 80 个字符'); continue; }

    let resolvedName = rawName;
    if (usedNames.has(rawName.toLowerCase())) {
      if (onDuplicateName === 'skip') { skipped += 1; results.push({ index: i, name: rawName, status: 'skipped', error: '同名渠道已存在，已跳过' }); continue; }
      if (onDuplicateName === 'error') { fail('同名渠道已存在'); continue; }
      resolvedName = resolveUniqueName(rawName, usedNames);
    }

    const presetId = (String(raw.providerPreset ?? 'custom').trim() || 'custom') as ProviderPresetId;
    const preset = getPresetById(presetId);
    if (!preset) { fail(`无效的提供商预设: ${presetId}`); continue; }
    const baseUrl = typeof raw.baseUrl === 'string' ? raw.baseUrl.trim() : '';
    if (!baseUrl) { fail('缺少 Base URL'); continue; }
    const rawProtocols = parseList(raw.protocols);
    const protocols = (rawProtocols && rawProtocols.length > 0 ? rawProtocols : [...preset.defaultProtocols]) as ChannelProtocol[];
    if (protocols.some((p) => !VALID_PROTOCOLS.has(p))) { fail('包含无效的协议类型'); continue; }
    const authType = (String(raw.authType ?? preset.defaultAuthType).trim() || preset.defaultAuthType) as AuthType;
    if (!VALID_AUTH_TYPES.has(authType)) { fail(`无效的鉴权类型: ${authType}`); continue; }
    const sourceType = (String(raw.sourceType ?? preset.defaultSourceType ?? 'official_payg').trim() || 'official_payg') as ChannelSourceType;
    if (!VALID_CHANNEL_SOURCE_TYPES.has(sourceType)) { fail(`无效的渠道供给类型: ${sourceType}`); continue; }
    const visibility = (String(raw.visibility ?? 'public').trim() || 'public') as ChannelVisibility;
    if (!VALID_CHANNEL_VISIBILITIES.has(visibility)) { fail(`无效的可见性设置: ${visibility}`); continue; }

    const multiplier = parseNum(raw.merchantMultiplier) ?? 1.0;
    const tier = parseNum(raw.tier) ?? preset.defaultTier ?? 1;
    const weight = parseNum(raw.weight) ?? preset.defaultWeight ?? 100;
    const maxConcurrency = parseNum(raw.maxConcurrency) ?? preset.defaultMaxConcurrency ?? 6;
    if (multiplier < 0.01 || multiplier > 100) { fail('商家倍率需在 0.01 ~ 100 之间'); continue; }
    if (!Number.isInteger(tier) || tier < 1 || tier > 9) { fail('渠道层级 tier 需为 1–9 的整数'); continue; }
    if (!Number.isInteger(weight) || weight < 1 || weight > 1000) { fail('渠道权重 weight 需为 1–1000 的整数'); continue; }
    if (!Number.isInteger(maxConcurrency) || maxConcurrency < 1 || maxConcurrency > 500) { fail('最大并发需为 1–500 的整数'); continue; }

    const endpointOverrides = parseSafeStringMap(raw.endpointOverrides, VALID_OVERRIDE_KEYS) as EndpointOverrides | null;
    if (!endpointOverrides) { fail('endpointOverrides 格式无效'); continue; }
    const extraHeaders = parseSafeStringMap(raw.extraHeaders);
    if (!extraHeaders) { fail('extraHeaders 格式无效'); continue; }
    if (raw.upstreamChannelId !== undefined && raw.upstreamChannelId !== null && String(raw.upstreamChannelId).trim() !== '') {
      fail('批量导入不支持转卖渠道（upstreamChannelId）'); continue;
    }

    const enabled = parseBool(raw.enabled) ?? true;
    const allowResale = parseBool(raw.allowResale) ?? true;
    const requestedAllowPrivate = parseBool(raw.allowPrivateTarget) ?? false;
    const itemRiskAck = raw.riskAcknowledged !== undefined && raw.riskAcknowledged !== '' ? parseBool(raw.riskAcknowledged) : undefined;
    const riskAck = itemRiskAck !== undefined ? itemRiskAck === true
      : (parseBool(defaults?.riskAcknowledged) === true || (actor.mode === 'merchant' && actor.riskAcknowledged === true));

    let ownerMerchantId = PLATFORM_MERCHANT_ID;
    let channelGroup = typeof raw.channelGroup === 'string' && raw.channelGroup.trim() ? raw.channelGroup.trim() : (preset.defaultChannelGroup || 'default');
    let allowPrivateTarget = false;
    let riskAcknowledgedAt: number | null = riskAck ? Date.now() : null;

    if (actor.mode === 'merchant') {
      if (raw.ownerMerchantId && raw.ownerMerchantId.trim() !== actor.merchantId) { fail('不可跨商家导入渠道'); continue; }
      if (requestedAllowPrivate) { fail('商家工作台禁止开启内网引擎访问权限'); continue; }
      const overrideErr = validateMerchantEndpointOverrides(endpointOverrides);
      if (overrideErr) { fail(overrideErr); continue; }
      if (sourceType === 'subscription_relay' && !riskAck) { fail('上架订阅转供渠道必须勾选并确认账号封禁风险告知'); continue; }
      const depCheck = settlement.checkPublicChannelDeposit({ merchantId: actor.merchantId, visibility, enabled });
      if (!depCheck.ok) { fail(depCheck.message); continue; }
      ownerMerchantId = actor.merchantId;
      channelGroup = 'default';
    } else {
      ownerMerchantId = typeof raw.ownerMerchantId === 'string' && raw.ownerMerchantId.trim() ? raw.ownerMerchantId.trim() : PLATFORM_MERCHANT_ID;
      allowPrivateTarget = requestedAllowPrivate;
      if (db.singleMerchant && ownerMerchantId !== PLATFORM_MERCHANT_ID) {
        fail('仅允许导入站长自营渠道'); continue;
      }
      if (allowPrivateTarget && !canChannelEnablePrivateTarget({ ownerMerchantId, sourceType })) {
        fail('仅平台自营（mch_platform）的自建引擎（self_hosted）渠道允许开启内网目标访问'); continue;
      }
      if (ownerMerchantId !== PLATFORM_MERCHANT_ID) {
        const overrideErr = validateMerchantEndpointOverrides(endpointOverrides);
        if (overrideErr) { fail(overrideErr); continue; }
      }
    }

    const urlCheck = await validateUpstreamBaseUrlWithDns(baseUrl, { allowPrivateNetwork: allowPrivateTarget, dnsLookup });
    if (!urlCheck.ok) { fail(urlCheck.message); continue; }
    let overrideUrlErr = '';
    for (const ov of Object.values(endpointOverrides)) {
      if (typeof ov === 'string' && isAbsoluteEndpointOverride(ov)) {
        const ovCheck = await validateUpstreamBaseUrlWithDns(ov, { allowPrivateNetwork: allowPrivateTarget, dnsLookup });
        if (!ovCheck.ok) { overrideUrlErr = ovCheck.message; break; }
      }
    }
    if (overrideUrlErr) { fail(overrideUrlErr); continue; }

    usedNames.add(resolvedName.toLowerCase());
    if (dryRun) { valid += 1; results.push({ index: i, name: resolvedName, status: 'valid' }); continue; }

    try {
      const ch = repo.createChannel({
        name: resolvedName, providerPreset: presetId, providerLabel: raw.providerLabel?.trim() || preset.providerLabel,
        baseUrl, apiKey: typeof raw.apiKey === 'string' ? raw.apiKey.trim() : '',
        apiKeys: parseList(raw.apiKeys),
        authType,
        authHeaderName: typeof raw.authHeaderName === 'string' ? raw.authHeaderName.trim() : '',
        upstreamModel: typeof raw.upstreamModel === 'string' && raw.upstreamModel.trim() ? raw.upstreamModel.trim() : preset.defaultModel,
        modelPatterns: parseList(raw.modelPatterns) ?? [], protocols: Array.from(new Set(protocols)),
        endpointOverrides, extraHeaders, channelGroup, tier, weight, maxConcurrency, enabled,
        notes: typeof raw.notes === 'string' ? raw.notes.trim().slice(0, 300) : '',
        ownerMerchantId, visibility, sourceType, merchantMultiplier: multiplier,
        allowResale, allowPrivateTarget, riskAcknowledgedAt,
      });
      created += 1;
      results.push({ index: i, name: ch.name, status: 'created', channelId: ch.id });
    } catch (err) {
      fail(err instanceof InvalidChannelFieldError || err instanceof Error ? err.message : '创建渠道失败');
    }
  }

  return { ok: failed === 0, dryRun, summary: { total: items.length, created, valid, skipped, failed }, results };
}

export function sanitizeErrorForMerchant(message: string): string {
  return message
    .slice(0, 240)
    .replace(/\b(?:\d{1,3}\.){3}\d{1,3}(?::\d+)?\b/g, '[redacted-host]')
    .replace(/\[[0-9a-f:.]+\](?::\d+)?|(?:(?:[0-9a-f]{0,4}:){2,7}[0-9a-f]{0,4}|::[0-9a-f:]*)(?:%\w+)?(?::\d+)?/gi, (m) =>
      m.includes('::') || (m.match(/:/g)?.length ?? 0) >= 3 || m.startsWith('[') ? '[redacted-host]' : m,
    )
    .replace(/\b(?:localhost|[\w-]+\.(?:internal|local|lan|corp|home|arpa))(?::\d+)?\b/gi, '[redacted-host]');
}

async function defaultBatchProbe(
  channel: ChannelRecord, allowPrivateNetwork: boolean, timeoutMs: number, isMerchantCaller: boolean, dnsLookup?: OutboundDnsLookup,
): Promise<BatchChannelProbeOutcome> {
  if (!channel.baseUrl.trim()) return { ok: false, statusCode: null, latencyMs: 0, message: '转售或未配置 Base URL，无法直连测活' };
  if (isMerchantCaller) {
    const overrideErr = validateMerchantEndpointOverrides(channel.endpointOverrides);
    if (overrideErr) return { ok: false, statusCode: 400, latencyMs: 0, message: overrideErr };
  }
  const start = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const customPath = channel.healthProbePath?.trim() ?? '';
    const customExpected = channel.healthProbeExpectedStatus?.trim() ?? '';
    const probeUrl = customPath
      ? buildChannelCustomHealthProbeUrl(channel.baseUrl, customPath)
      : buildUpstreamUrl(channel, 'models');
    const resp = await upstreamRequest(probeUrl, {
      method: 'GET', headers: buildUpstreamHeaders(channel, 'models'),
      signal: controller.signal, allowPrivateNetwork, redirectMode: 'manual', dnsLookup,
    });
    const latencyMs = Date.now() - start;
    if (customPath || customExpected) {
      await readResponseTextLimited(resp, 32_768).catch(() => '');
      const customOk = matchesHealthProbeExpectedStatus(
        resp.status,
        customExpected,
        true,
      );
      return customOk
        ? {
            ok: true,
            statusCode: resp.status,
            latencyMs,
            message: `自定义探针正常 (HTTP ${resp.status}, ${latencyMs}ms)`,
          }
        : {
            ok: false,
            statusCode: resp.status,
            latencyMs,
            message: `自定义探针返回 HTTP ${resp.status}${customExpected ? `（期望 ${customExpected}）` : ''}`,
          };
    }
    if (resp.ok) {
      await readResponseTextLimited(resp, 32_768).catch(() => '');
      return { ok: true, statusCode: resp.status, latencyMs, message: `连通正常 (${latencyMs}ms)` };
    }
    if (resp.status === 404 || resp.status === 405) {
      const protocol: ChannelProtocol = channel.protocols[0] ?? 'openai-chat';
      const rawPattern = channel.modelPatterns[0] || 'deepseek-v4.1-flash';
      const model =
        channel.upstreamModel && channel.upstreamModel !== '*'
          ? channel.upstreamModel
          : rawPattern.includes('*')
            ? 'deepseek-v4.1-flash'
            : rawPattern;
      const inferHeaders = buildUpstreamHeaders(channel, protocol);
      let inferBody: string | Buffer;
      if (protocol === 'openai-audio-transcriptions') {
        const mp = buildMultipartAudioBody({
          fileBuffer: createSilentWavBuffer(160),
          fileName: 'probe.wav',
          model,
        });
        inferHeaders['content-type'] = mp.contentType;
        inferHeaders.accept = 'application/json';
        inferBody = mp.body;
      } else {
        if (protocol === 'openai-audio-speech') {
          inferHeaders.accept = 'audio/*, application/octet-stream, application/json';
        }
        const body =
          protocol === 'gemini'
            ? {
                contents: [{ role: 'user', parts: [{ text: 'OK' }] }],
                generationConfig: { maxOutputTokens: 8 },
              }
            : protocol === 'openai-embeddings'
              ? { model, input: 'ping' }
              : protocol === 'openai-rerank'
                ? { model, query: 'ping', documents: ['pong'], top_n: 1 }
                : protocol === 'openai-images'
                  ? { model, prompt: 'minimal dot', n: 1, size: '256x256' }
                  : protocol === 'openai-audio-speech'
                    ? { model, input: 'ok', voice: 'alloy' }
                    : protocol === 'openai-responses'
                      ? { model, max_output_tokens: 4, stream: false, input: 'OK' }
                      : {
                          model,
                          max_tokens: 4,
                          stream: false,
                          messages: [{ role: 'user', content: 'OK' }],
                        };
        inferBody = JSON.stringify(body);
      }
      const inferResp = await upstreamRequest(buildUpstreamUrl(channel, protocol), {
        method: 'POST', headers: inferHeaders, body: inferBody,
        signal: controller.signal, allowPrivateNetwork, redirectMode: 'manual', dnsLookup,
      });
      const inferLatency = Date.now() - start;
      if (protocol === 'openai-audio-speech' && inferResp.ok) {
        const ab = await inferResp.arrayBuffer().catch(() => new ArrayBuffer(0));
        const audioBuf = Buffer.from(ab.slice(0, 65_536));
        if (
          !isValidSynthesizedAudioPayload(
            inferResp.headers.get('content-type'),
            audioBuf,
            'mp3',
          )
        ) {
          return {
            ok: false,
            statusCode: 502,
            latencyMs: inferLatency,
            message: '上游返回空或非音频内容',
          };
        }
        return {
          ok: true,
          statusCode: inferResp.status,
          latencyMs: inferLatency,
          message: `推理测活正常 (${inferLatency}ms)`,
        };
      }
      await readResponseTextLimited(inferResp, 16_384).catch(() => '');
      return inferResp.ok
        ? { ok: true, statusCode: inferResp.status, latencyMs: inferLatency, message: `推理测活正常 (${inferLatency}ms)` }
        : { ok: false, statusCode: inferResp.status, latencyMs: inferLatency, message: `上游返回 HTTP ${inferResp.status}` };
    }
    return { ok: false, statusCode: resp.status, latencyMs, message: `上游返回 HTTP ${resp.status}` };
  } catch (err) {
    const rawMsg = err instanceof Error ? err.message : '测活请求失败';
    return { ok: false, statusCode: null, latencyMs: Date.now() - start, message: isMerchantCaller ? sanitizeErrorForMerchant(rawMsg) : rawMsg };
  } finally {
    clearTimeout(timer);
  }
}

export async function executeBatchChannelTests(params: ExecuteBatchTestParams): Promise<BatchChannelTestResult> {
  const { repo, actor, dnsLookup } = params;
  const deduped = Array.from(new Set((params.channelIds ?? []).map((id) => (typeof id === 'string' ? id.trim() : '')).filter(Boolean)));
  if (deduped.length === 0 || deduped.length > MAX_BATCH_CHANNELS) {
    throw new BatchParseError('batch_limit_exceeded', `单次批量测活渠道数需为 1–${MAX_BATCH_CHANNELS} 个（当前 ${deduped.length} 个）`);
  }
  const concurrency = Math.max(1, Math.min(8, Math.floor(params.concurrency ?? 4)));
  const timeoutMs = Math.max(1_000, Math.min(30_000, Math.floor(params.timeoutMs ?? 8_000)));
  const results = new Array<BatchChannelTestItemResult>(deduped.length);
  let cursor = 0;

  const worker = async (): Promise<void> => {
    while (cursor < deduped.length) {
      const idx = cursor++;
      const channelId = deduped[idx]!;
      const ch = repo.getChannelById(channelId);
      if (!ch || (actor.mode === 'merchant' && ch.ownerMerchantId !== actor.merchantId)) {
        results[idx] = {
          channelId, name: '', status: 'not_found', ok: false, statusCode: null,
          latencyMs: 0, message: '渠道不存在或无权访问', error: '渠道不存在或无权访问',
        };
        continue;
      }
      const allowPrivate = actor.mode === 'merchant' ? false : shouldAllowPrivateNetworkForChannel(repo, ch, false);
      const outcome = params.probeFn
        ? await params.probeFn({ channel: ch, allowPrivateNetwork: allowPrivate, timeoutMs })
        : await defaultBatchProbe(ch, allowPrivate, timeoutMs, actor.mode === 'merchant', dnsLookup);
      const safeMsg = actor.mode === 'merchant' && !outcome.ok ? sanitizeErrorForMerchant(outcome.message) : outcome.message;
      results[idx] = {
        channelId: ch.id, name: ch.name, status: outcome.ok ? 'passed' : 'failed',
        ok: outcome.ok, statusCode: outcome.statusCode, latencyMs: outcome.latencyMs,
        message: safeMsg, ...(outcome.ok ? {} : { error: safeMsg }),
      };
    }
  };

  await Promise.all(Array.from({ length: Math.min(concurrency, deduped.length) }, () => worker()));
  const passed = results.filter((r) => r.ok).length;
  return { ok: true, summary: { total: results.length, passed, failed: results.length - passed }, results };
}
