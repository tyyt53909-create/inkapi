import {
  OrgNotFoundError,
  OrgValidationError,
  BYOK_CHANNEL_ID_PREFIX,
  type OrgByokChannelRecord,
  type PublicOrgByokChannelView,
} from '../core/orgs/types.js';
import type { ChannelProtocol, ProviderPresetId } from '../core/presets.js';
import {
  decryptSecret,
  encryptSecret,
  maskApiKey,
  randomHex,
} from './crypto.js';
import { toPlainArray, toPlainObject, type FlashDatabase } from './sqlite.js';

interface OrgByokChannelRow extends Record<string, unknown> {
  id: string;
  org_id: string;
  name: string;
  provider_preset: string;
  base_url: string;
  api_key_enc: string;
  key_prefix: string;
  protocols_json: string;
  models_json: string;
  enabled: number;
  created_by: string | null;
  created_at: number;
  updated_at: number;
}

const VALID_BYOK_PROTOCOLS = new Set<ChannelProtocol>([
  'openai-chat',
  'openai-responses',
  'anthropic',
  'gemini',
  'openai-embeddings',
  'openai-rerank',
  'openai-images',
  'openai-audio-speech',
  'openai-audio-transcriptions',
]);

function parseProtocols(raw: string | null | undefined): ChannelProtocol[] {
  if (!raw) return ['openai-chat'];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return ['openai-chat'];
    const clean = parsed.filter(
      (p): p is ChannelProtocol =>
        typeof p === 'string' && VALID_BYOK_PROTOCOLS.has(p as ChannelProtocol),
    );
    return clean.length > 0 ? Array.from(new Set(clean)) : ['openai-chat'];
  } catch {
    return ['openai-chat'];
  }
}

function parseModels(raw: string | null | undefined): string[] {
  if (!raw) return ['*'];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return ['*'];
    const clean = Array.from(
      new Set(
        parsed
          .map((m) => (typeof m === 'string' ? m.trim() : ''))
          .filter(Boolean),
      ),
    );
    return clean.length > 0 ? clean : ['*'];
  } catch {
    return ['*'];
  }
}

function sanitizeProtocols(input?: readonly string[]): ChannelProtocol[] {
  if (!input || input.length === 0) return ['openai-chat'];
  const clean = input.filter(
    (p): p is ChannelProtocol =>
      typeof p === 'string' && VALID_BYOK_PROTOCOLS.has(p as ChannelProtocol),
  );
  if (clean.length === 0) {
    throw new OrgValidationError('请至少选择一个有效的协议');
  }
  return Array.from(new Set(clean));
}

function sanitizeModels(input?: readonly string[]): string[] {
  if (!input || input.length === 0) return ['*'];
  const clean = Array.from(
    new Set(input.map((m) => m.trim()).filter(Boolean)),
  ).slice(0, 60);
  return clean.length > 0 ? clean : ['*'];
}

function mapPublicByokRow(row: OrgByokChannelRow): PublicOrgByokChannelView {
  return {
    id: String(row.id),
    orgId: String(row.org_id),
    name: String(row.name),
    providerPreset: (row.provider_preset || 'custom') as ProviderPresetId,
    baseUrl: String(row.base_url),
    keyPrefix: String(row.key_prefix || '****'),
    hasApiKey: Boolean(row.api_key_enc),
    protocols: parseProtocols(row.protocols_json),
    models: parseModels(row.models_json),
    enabled: Number(row.enabled ?? 1) === 1,
    createdBy: row.created_by ? String(row.created_by) : null,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

const byokRepoByDb = new WeakMap<
  FlashDatabase,
  Map<string, OrgByokRepository>
>();

export function getOrgByokRepository(
  db: FlashDatabase,
  masterSecret: string,
): OrgByokRepository {
  let map = byokRepoByDb.get(db);
  if (!map) {
    map = new Map();
    byokRepoByDb.set(db, map);
  }
  let repo = map.get(masterSecret);
  if (!repo) {
    repo = new OrgByokRepository(db, masterSecret);
    map.set(masterSecret, repo);
  }
  return repo;
}

export class OrgByokRepository {
  private readonly enabledByOrgCache = new Map<string, OrgByokChannelRecord[]>();

  constructor(
    private readonly db: FlashDatabase,
    private readonly masterSecret: string,
  ) {
    this.db.registerGroupCommitRollbackHandler(() => {
      this.enabledByOrgCache.clear();
    });
  }

  public invalidateOrgCache(orgId?: string): void {
    if (orgId) {
      this.enabledByOrgCache.delete(orgId);
    } else {
      this.enabledByOrgCache.clear();
    }
  }

  /**
   * Lists public (masked) BYOK channels strictly scoped to `orgId`.
   * NEVER exposes `api_key_enc` or decrypted plaintext `apiKey`.
   */
  public listByokChannels(orgId: string): PublicOrgByokChannelView[] {
    const cleanOrgId = orgId.trim();
    if (!cleanOrgId) return [];
    const rows = toPlainArray(
      this.db.raw
        .prepare(
          `SELECT * FROM org_byok_channels
           WHERE org_id = ?
           ORDER BY created_at DESC`,
        )
        .all(cleanOrgId) as OrgByokChannelRow[],
    );
    return rows.map(mapPublicByokRow);
  }

  public getByokChannelById(
    orgId: string,
    channelId: string,
  ): PublicOrgByokChannelView | null {
    const cleanOrgId = orgId.trim();
    const cleanId = channelId.trim();
    if (!cleanOrgId || !cleanId) return null;
    const row = toPlainObject(
      this.db.raw
        .prepare(
          `SELECT * FROM org_byok_channels
           WHERE id = ? AND org_id = ?
           LIMIT 1`,
        )
        .get(cleanId, cleanOrgId) as OrgByokChannelRow | undefined,
    );
    return row ? mapPublicByokRow(row) : null;
  }

  /**
   * Internal proxy-routing helper: returns decrypted BYOK channels STRICTLY for `orgId`.
   * Never mixes across orgs and never leaks into global channel pools.
   */
  public listEnabledByokChannelsForRouting(
    orgId: string,
  ): OrgByokChannelRecord[] {
    const cleanOrgId = orgId.trim();
    if (!cleanOrgId) return [];
    const cached = this.enabledByOrgCache.get(cleanOrgId);
    if (cached) return cached;

    const rows = toPlainArray(
      this.db.raw
        .prepare(
          `SELECT * FROM org_byok_channels
           WHERE org_id = ? AND enabled = 1
           ORDER BY created_at ASC`,
        )
        .all(cleanOrgId) as OrgByokChannelRow[],
    );

    const records: OrgByokChannelRecord[] = [];
    for (const row of rows) {
      if (String(row.org_id) !== cleanOrgId) continue;
      let decrypted = '';
      try {
        decrypted = decryptSecret(String(row.api_key_enc || ''), this.masterSecret);
      } catch {
        continue;
      }
      if (!decrypted) continue;
      records.push({
        id: String(row.id),
        orgId: cleanOrgId,
        name: String(row.name),
        providerPreset: (row.provider_preset || 'custom') as ProviderPresetId,
        baseUrl: String(row.base_url),
        apiKey: decrypted,
        keyPrefix: String(row.key_prefix || '****'),
        protocols: parseProtocols(row.protocols_json),
        models: parseModels(row.models_json),
        enabled: true,
        createdBy: row.created_by ? String(row.created_by) : null,
        createdAt: Number(row.created_at),
        updatedAt: Number(row.updated_at),
      });
    }

    this.enabledByOrgCache.set(cleanOrgId, records);
    return records;
  }

  public createByokChannel(input: {
    orgId: string;
    name: string;
    providerPreset?: ProviderPresetId;
    baseUrl: string;
    apiKey: string;
    protocols?: ChannelProtocol[];
    models?: string[];
    enabled?: boolean;
    createdBy?: string | null;
    now?: number;
  }): PublicOrgByokChannelView {
    const cleanName = input.name.trim();
    if (!cleanName || cleanName.length > 80) {
      throw new OrgValidationError('BYOK 渠道名称长度需在 1–80 个字符之间');
    }
    const cleanKey = input.apiKey.trim();
    if (!cleanKey || cleanKey.length < 4 || cleanKey.length > 512) {
      throw new OrgValidationError('请填写有效的上游 API Key');
    }
    const cleanBaseUrl = input.baseUrl.trim().replace(/\/+$/, '');
    const protocols = sanitizeProtocols(input.protocols);
    const models = sanitizeModels(input.models);
    const providerPreset = (input.providerPreset ?? 'custom').trim() || 'custom';
    const enabled = input.enabled !== false;
    const now = input.now ?? Date.now();
    const id = `${BYOK_CHANNEL_ID_PREFIX}${randomHex(6)}`;
    const encrypted = encryptSecret(cleanKey, this.masterSecret);
    const keyPrefix = maskApiKey(cleanKey);

    this.db.raw
      .prepare(
        `INSERT INTO org_byok_channels (
          id, org_id, name, provider_preset, base_url, api_key_enc, key_prefix,
          protocols_json, models_json, enabled, created_by, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.orgId,
        cleanName,
        providerPreset,
        cleanBaseUrl,
        encrypted,
        keyPrefix,
        JSON.stringify(protocols),
        JSON.stringify(models),
        enabled ? 1 : 0,
        input.createdBy ?? null,
        now,
        now,
      );

    this.invalidateOrgCache(input.orgId);
    return this.getByokChannelById(input.orgId, id)!;
  }

  public updateByokChannel(
    orgId: string,
    channelId: string,
    patch: {
      name?: string;
      providerPreset?: ProviderPresetId;
      baseUrl?: string;
      apiKey?: string;
      protocols?: ChannelProtocol[];
      models?: string[];
      enabled?: boolean;
      now?: number;
    },
  ): PublicOrgByokChannelView {
    const row = toPlainObject(
      this.db.raw
        .prepare(
          'SELECT * FROM org_byok_channels WHERE id = ? AND org_id = ? LIMIT 1',
        )
        .get(channelId, orgId) as OrgByokChannelRow | undefined,
    );
    if (!row) {
      throw new OrgNotFoundError('团队 BYOK 渠道不存在');
    }

    const nextName =
      patch.name !== undefined ? patch.name.trim() : String(row.name);
    if (!nextName || nextName.length > 80) {
      throw new OrgValidationError('BYOK 渠道名称长度需在 1–80 个字符之间');
    }
    const nextBaseUrl =
      patch.baseUrl !== undefined
        ? patch.baseUrl.trim().replace(/\/+$/, '')
        : String(row.base_url);
    const nextPreset =
      patch.providerPreset !== undefined
        ? patch.providerPreset.trim() || 'custom'
        : String(row.provider_preset || 'custom');
    const nextProtocols =
      patch.protocols !== undefined
        ? sanitizeProtocols(patch.protocols)
        : parseProtocols(row.protocols_json);
    const nextModels =
      patch.models !== undefined
        ? sanitizeModels(patch.models)
        : parseModels(row.models_json);
    const nextEnabled =
      patch.enabled !== undefined
        ? patch.enabled
        : Number(row.enabled ?? 1) === 1;

    let nextApiKeyEnc = String(row.api_key_enc);
    let nextKeyPrefix = String(row.key_prefix);
    if (patch.apiKey !== undefined) {
      const cleanKey = patch.apiKey.trim();
      if (!cleanKey || cleanKey.length < 4 || cleanKey.length > 512) {
        throw new OrgValidationError('请填写有效的上游 API Key');
      }
      nextApiKeyEnc = encryptSecret(cleanKey, this.masterSecret);
      nextKeyPrefix = maskApiKey(cleanKey);
    }

    const now = patch.now ?? Date.now();
    this.db.raw
      .prepare(
        `UPDATE org_byok_channels
         SET name = ?, provider_preset = ?, base_url = ?, api_key_enc = ?,
             key_prefix = ?, protocols_json = ?, models_json = ?,
             enabled = ?, updated_at = ?
         WHERE id = ? AND org_id = ?`,
      )
      .run(
        nextName,
        nextPreset,
        nextBaseUrl,
        nextApiKeyEnc,
        nextKeyPrefix,
        JSON.stringify(nextProtocols),
        JSON.stringify(nextModels),
        nextEnabled ? 1 : 0,
        now,
        channelId,
        orgId,
      );

    this.invalidateOrgCache(orgId);
    return this.getByokChannelById(orgId, channelId)!;
  }

  public deleteByokChannel(orgId: string, channelId: string): boolean {
    const result = this.db.raw
      .prepare('DELETE FROM org_byok_channels WHERE id = ? AND org_id = ?')
      .run(channelId, orgId);
    this.invalidateOrgCache(orgId);
    return Number(result.changes) > 0;
  }
}
