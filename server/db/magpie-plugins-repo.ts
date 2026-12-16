import crypto from 'node:crypto';
import { decryptSecret, encryptSecret } from './crypto.js';
import { toPlainArray, type FlashDatabase } from './sqlite.js';

export type MagpiePluginMode = 'native' | 'bridge';
export type MagpiePluginAuthType = 'oauth' | 'api' | 'bridge';

export interface MagpiePluginRecord {
  id: string;
  packageName: string;
  displayName: string;
  providers: string[];
  installDir: string;
  entryFile: string;
  version: string;
  enabled: boolean;
  options: Record<string, unknown>;
  createdAt: number;
  updatedAt: number;
}

export interface MagpiePluginAuthPayload {
  type: 'oauth' | 'api' | 'bridge';
  refresh?: string;
  access?: string;
  expires?: number;
  key?: string;
  accountId?: string;
  enterpriseUrl?: string;
  [extraKey: string]: unknown;
}

export interface MagpiePluginAccountExtra {
  baseUrl?: string;
  models?: string[];
  methodLabel?: string;
  enterpriseUrl?: string;
  magpieGatewayUrl?: string;
  magpieAccountUser?: string;
  plan?: string;
  providerName?: string;
}

export interface MagpiePluginAccountRecord {
  id: string;
  mode: MagpiePluginMode;
  pluginId: string;
  providerId: string;
  accountLabel: string;
  authType: MagpiePluginAuthType;
  auth: MagpiePluginAuthPayload | null;
  extra: MagpiePluginAccountExtra;
  channelId: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface PublicMagpiePluginAccount {
  id: string;
  mode: MagpiePluginMode;
  pluginId: string;
  providerId: string;
  accountLabel: string;
  authType: MagpiePluginAuthType;
  hasCredentials: boolean;
  expiresAt: number | null;
  extra: MagpiePluginAccountExtra;
  channelId: string | null;
  createdAt: number;
  updatedAt: number;
}

interface MagpiePluginRow {
  id: string;
  package_name: string;
  display_name: string;
  providers_json: string;
  install_dir: string;
  entry_file: string;
  version: string;
  enabled: number;
  options_json: string;
  created_at: number;
  updated_at: number;
}

interface MagpiePluginAccountRow {
  id: string;
  mode: string;
  plugin_id: string;
  provider_id: string;
  account_label: string;
  auth_type: string;
  auth_enc: string;
  extra_json: string;
  channel_id: string | null;
  created_at: number;
  updated_at: number;
}

function safeJsonParse<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw || typeof raw !== 'string') return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function mapPluginRow(row: MagpiePluginRow): MagpiePluginRecord {
  const providersRaw = safeJsonParse<unknown>(row.providers_json, []);
  const providers = Array.isArray(providersRaw)
    ? providersRaw.map((x) => String(x).trim()).filter(Boolean)
    : [];
  const optionsRaw = safeJsonParse<unknown>(row.options_json, {});
  const options =
    optionsRaw && typeof optionsRaw === 'object' && !Array.isArray(optionsRaw)
      ? (optionsRaw as Record<string, unknown>)
      : {};
  return {
    id: String(row.id),
    packageName: String(row.package_name),
    displayName: String(row.display_name || row.package_name),
    providers,
    installDir: String(row.install_dir || ''),
    entryFile: String(row.entry_file || ''),
    version: String(row.version || ''),
    enabled: Number(row.enabled) !== 0,
    options,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

export class MagpiePluginsRepository {
  private channelMapCache: Map<string, MagpiePluginAccountRecord> | null = null;

  constructor(
    private readonly db: FlashDatabase,
    private readonly masterSecret: string,
  ) {}

  private invalidateCache(): void {
    this.channelMapCache = null;
  }

  private mapAccountRow(
    row: MagpiePluginAccountRow,
  ): MagpiePluginAccountRecord {
    let auth: MagpiePluginAuthPayload | null = null;
    if (row.auth_enc && row.auth_enc.trim()) {
      try {
        const plain = decryptSecret(row.auth_enc, this.masterSecret);
        if (plain) {
          const parsed = JSON.parse(plain) as unknown;
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            auth = parsed as MagpiePluginAuthPayload;
          }
        }
      } catch {
        auth = null;
      }
    }
    const extraRaw = safeJsonParse<unknown>(row.extra_json, {});
    const extra =
      extraRaw && typeof extraRaw === 'object' && !Array.isArray(extraRaw)
        ? (extraRaw as MagpiePluginAccountExtra)
        : {};
    const mode: MagpiePluginMode = row.mode === 'bridge' ? 'bridge' : 'native';
    const authType: MagpiePluginAuthType =
      row.auth_type === 'api' || row.auth_type === 'bridge'
        ? row.auth_type
        : 'oauth';

    return {
      id: String(row.id),
      mode,
      pluginId: String(row.plugin_id),
      providerId: String(row.provider_id),
      accountLabel: String(row.account_label || ''),
      authType,
      auth,
      extra,
      channelId: row.channel_id ? String(row.channel_id) : null,
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
    };
  }

  public toPublicAccount(
    rec: MagpiePluginAccountRecord,
  ): PublicMagpiePluginAccount {
    const expiresRaw = rec.auth?.expires;
    const expiresAt =
      typeof expiresRaw === 'number' && Number.isFinite(expiresRaw) && expiresRaw > 0
        ? expiresRaw
        : null;
    const hasCredentials =
      rec.mode === 'bridge'
        ? true
        : Boolean(
            rec.auth &&
              (rec.auth.access ||
                rec.auth.refresh ||
                rec.auth.key),
          );
    return {
      id: rec.id,
      mode: rec.mode,
      pluginId: rec.pluginId,
      providerId: rec.providerId,
      accountLabel: rec.accountLabel,
      authType: rec.authType,
      hasCredentials,
      expiresAt,
      extra: { ...rec.extra },
      channelId: rec.channelId,
      createdAt: rec.createdAt,
      updatedAt: rec.updatedAt,
    };
  }

  public listPlugins(): MagpiePluginRecord[] {
    const rows = toPlainArray(
      this.db.raw
        .prepare('SELECT * FROM magpie_plugins ORDER BY created_at DESC')
        .all(),
    ) as unknown as MagpiePluginRow[];
    return rows.map(mapPluginRow);
  }

  public getPlugin(idOrPackage: string): MagpiePluginRecord | undefined {
    const row = this.db.raw
      .prepare(
        'SELECT * FROM magpie_plugins WHERE id = ? OR package_name = ? LIMIT 1',
      )
      .get(idOrPackage, idOrPackage) as MagpiePluginRow | undefined;
    return row ? mapPluginRow(row) : undefined;
  }

  public getPluginByProvider(providerId: string): MagpiePluginRecord | undefined {
    const target = providerId.trim().toLowerCase();
    return this.listPlugins().find(
      (p) =>
        p.enabled &&
        p.providers.some((prov) => prov.trim().toLowerCase() === target),
    );
  }

  public upsertPlugin(input: {
    id?: string;
    packageName: string;
    displayName: string;
    providers: string[];
    installDir: string;
    entryFile: string;
    version?: string;
    enabled?: boolean;
    options?: Record<string, unknown>;
  }): MagpiePluginRecord {
    const now = Date.now();
    const existing = this.getPlugin(input.id ?? input.packageName);
    const id = existing?.id ?? input.id ?? input.packageName;
    const providersJson = JSON.stringify(
      Array.from(
        new Set(input.providers.map((p) => p.trim()).filter(Boolean)),
      ),
    );
    const optionsJson = JSON.stringify(
      input.options ?? existing?.options ?? {},
    );
    const enabledInt = (input.enabled ?? existing?.enabled ?? true) ? 1 : 0;

    if (existing) {
      this.db.raw
        .prepare(
          `UPDATE magpie_plugins
           SET display_name = ?, providers_json = ?, install_dir = ?, entry_file = ?,
               version = ?, enabled = ?, options_json = ?, updated_at = ?
           WHERE id = ?`,
        )
        .run(
          input.displayName,
          providersJson,
          input.installDir,
          input.entryFile,
          input.version ?? existing.version,
          enabledInt,
          optionsJson,
          now,
          id,
        );
    } else {
      this.db.raw
        .prepare(
          `INSERT INTO magpie_plugins
            (id, package_name, display_name, providers_json, install_dir, entry_file, version, enabled, options_json, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          input.packageName,
          input.displayName,
          providersJson,
          input.installDir,
          input.entryFile,
          input.version ?? '',
          enabledInt,
          optionsJson,
          now,
          now,
        );
    }
    return this.getPlugin(id)!;
  }

  public setPluginEnabled(id: string, enabled: boolean): MagpiePluginRecord | undefined {
    const existing = this.getPlugin(id);
    if (!existing) return undefined;
    this.db.raw
      .prepare('UPDATE magpie_plugins SET enabled = ?, updated_at = ? WHERE id = ?')
      .run(enabled ? 1 : 0, Date.now(), existing.id);
    return this.getPlugin(existing.id);
  }

  public deletePlugin(id: string): boolean {
    const existing = this.getPlugin(id);
    if (!existing) return false;
    const res = this.db.raw
      .prepare('DELETE FROM magpie_plugins WHERE id = ?')
      .run(existing.id);
    return Number(res.changes) > 0;
  }

  public listAccounts(filter?: {
    mode?: MagpiePluginMode;
    providerId?: string;
  }): MagpiePluginAccountRecord[] {
    const clauses: string[] = [];
    const params: string[] = [];
    if (filter?.mode) {
      clauses.push('mode = ?');
      params.push(filter.mode);
    }
    if (filter?.providerId) {
      clauses.push('provider_id = ?');
      params.push(filter.providerId);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = toPlainArray(
      this.db.raw
        .prepare(
          `SELECT * FROM magpie_plugin_accounts ${where} ORDER BY updated_at DESC`,
        )
        .all(...params),
    ) as unknown as MagpiePluginAccountRow[];
    return rows.map((r) => this.mapAccountRow(r));
  }

  public getAccount(id: string): MagpiePluginAccountRecord | undefined {
    const row = this.db.raw
      .prepare('SELECT * FROM magpie_plugin_accounts WHERE id = ? LIMIT 1')
      .get(id) as MagpiePluginAccountRow | undefined;
    return row ? this.mapAccountRow(row) : undefined;
  }

  public getAccountByChannelId(
    channelId: string,
  ): MagpiePluginAccountRecord | undefined {
    if (!channelId) return undefined;
    if (!this.channelMapCache) {
      const map = new Map<string, MagpiePluginAccountRecord>();
      for (const acc of this.listAccounts()) {
        if (acc.channelId) {
          map.set(acc.channelId, acc);
        }
      }
      this.channelMapCache = map;
    }
    return this.channelMapCache.get(channelId);
  }

  public upsertAccount(input: {
    id?: string;
    mode: MagpiePluginMode;
    pluginId: string;
    providerId: string;
    accountLabel: string;
    authType: MagpiePluginAuthType;
    auth: MagpiePluginAuthPayload | null;
    extra?: MagpiePluginAccountExtra;
    channelId?: string | null;
  }): MagpiePluginAccountRecord {
    const now = Date.now();
    const existing = input.id ? this.getAccount(input.id) : undefined;
    const id = existing?.id ?? input.id ?? `mpa_${crypto.randomBytes(8).toString('hex')}`;
    const authEnc = input.auth
      ? encryptSecret(JSON.stringify(input.auth), this.masterSecret)
      : '';
    const mergedExtra: MagpiePluginAccountExtra = {
      ...(existing?.extra ?? {}),
      ...(input.extra ?? {}),
    };
    const channelId =
      input.channelId !== undefined
        ? input.channelId
        : (existing?.channelId ?? null);

    if (existing) {
      this.db.raw
        .prepare(
          `UPDATE magpie_plugin_accounts
           SET mode = ?, plugin_id = ?, provider_id = ?, account_label = ?,
               auth_type = ?, auth_enc = ?, extra_json = ?, channel_id = ?, updated_at = ?
           WHERE id = ?`,
        )
        .run(
          input.mode,
          input.pluginId,
          input.providerId,
          input.accountLabel,
          input.authType,
          authEnc,
          JSON.stringify(mergedExtra),
          channelId,
          now,
          id,
        );
    } else {
      this.db.raw
        .prepare(
          `INSERT INTO magpie_plugin_accounts
            (id, mode, plugin_id, provider_id, account_label, auth_type, auth_enc, extra_json, channel_id, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          input.mode,
          input.pluginId,
          input.providerId,
          input.accountLabel,
          input.authType,
          authEnc,
          JSON.stringify(mergedExtra),
          channelId,
          now,
          now,
        );
    }
    this.invalidateCache();
    return this.getAccount(id)!;
  }

  public updateAccountAuth(
    accountId: string,
    auth: MagpiePluginAuthPayload,
    extraPatch?: Partial<MagpiePluginAccountExtra>,
  ): MagpiePluginAccountRecord | undefined {
    const existing = this.getAccount(accountId);
    if (!existing) return undefined;
    const authEnc = encryptSecret(JSON.stringify(auth), this.masterSecret);
    const mergedExtra = extraPatch
      ? { ...existing.extra, ...extraPatch }
      : existing.extra;
    this.db.raw
      .prepare(
        `UPDATE magpie_plugin_accounts
         SET auth_type = ?, auth_enc = ?, extra_json = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(
        auth.type === 'api' ? 'api' : auth.type === 'bridge' ? 'bridge' : 'oauth',
        authEnc,
        JSON.stringify(mergedExtra),
        Date.now(),
        accountId,
      );
    this.invalidateCache();
    return this.getAccount(accountId);
  }

  public bindAccountToChannel(
    accountId: string,
    channelId: string | null,
  ): MagpiePluginAccountRecord | undefined {
    const existing = this.getAccount(accountId);
    if (!existing) return undefined;
    if (channelId) {
      this.db.raw
        .prepare(
          'UPDATE magpie_plugin_accounts SET channel_id = NULL, updated_at = ? WHERE channel_id = ? AND id != ?',
        )
        .run(Date.now(), channelId, accountId);
    }
    this.db.raw
      .prepare(
        'UPDATE magpie_plugin_accounts SET channel_id = ?, updated_at = ? WHERE id = ?',
      )
      .run(channelId, Date.now(), accountId);
    this.invalidateCache();
    return this.getAccount(accountId);
  }

  public unbindChannel(channelId: string): void {
    this.db.raw
      .prepare(
        'UPDATE magpie_plugin_accounts SET channel_id = NULL, updated_at = ? WHERE channel_id = ?',
      )
      .run(Date.now(), channelId);
    this.invalidateCache();
  }

  public deleteAccount(id: string): boolean {
    const res = this.db.raw
      .prepare('DELETE FROM magpie_plugin_accounts WHERE id = ?')
      .run(id);
    this.invalidateCache();
    return Number(res.changes) > 0;
  }
}
