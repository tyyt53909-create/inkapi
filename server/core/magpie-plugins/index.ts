import {
  MagpiePluginsRepository,
  type MagpiePluginAccountRecord,
  type MagpiePluginMode,
  type PublicMagpiePluginAccount,
} from '../../db/magpie-plugins-repo.js';
import type { FlashDatabase } from '../../db/sqlite.js';
import type { ChannelProtocol } from '../presets.js';
import type { ChannelQuotaSnapshot } from '../runtime-state.js';
import {
  MagpieBridgeClient,
  probeMagpieGatewayQuota,
  type BridgeLoginSession,
  type BridgeStatusSnapshot,
} from './bridge-client.js';
import {
  fetchMagpiePluginCatalog,
  type MagpieCatalogPluginItem,
} from './catalog.js';
import {
  NativeMagpiePluginHost,
  type LoadedPluginProviderInfo,
  type NativeLoginSession,
} from './native-host.js';

export type PublicLoginSession = {
  id: string;
  mode: MagpiePluginMode;
  providerId: string;
  pluginId?: string;
  methodLabel: string;
  accountLabel: string;
  status: 'pending' | 'awaiting_code' | 'success' | 'failed' | 'cancelled';
  oauthMethod?: 'auto' | 'code';
  url?: string;
  instructions?: string;
  deviceCode?: string;
  logs?: string[];
  error?: string;
  accountId?: string;
  account?: PublicMagpiePluginAccount;
  models?: string[];
  baseUrl?: string;
  createdAt: number;
  updatedAt: number;
};

export class MagpiePluginManager {
  public readonly repo: MagpiePluginsRepository;
  public readonly nativeHost: NativeMagpiePluginHost;
  public readonly bridge: MagpieBridgeClient;

  constructor(db: FlashDatabase, masterSecret: string, dataDir: string) {
    this.repo = new MagpiePluginsRepository(db, masterSecret);
    this.nativeHost = new NativeMagpiePluginHost(this.repo, dataDir);
    this.bridge = new MagpieBridgeClient(this.repo);
  }

  public async getCatalog(forceRefresh = false): Promise<{
    items: MagpieCatalogPluginItem[];
    builtinBridge: MagpieCatalogPluginItem[];
    source: 'remote' | 'fallback';
    fetchedAt: number;
  }> {
    return fetchMagpiePluginCatalog(forceRefresh);
  }

  public async getStatus(): Promise<{
    native: {
      installedPlugins: Array<{
        id: string;
        packageName: string;
        displayName: string;
        providers: string[];
        version: string;
        enabled: boolean;
        providerDetails: LoadedPluginProviderInfo[];
        loadError?: string;
      }>;
      accounts: PublicMagpiePluginAccount[];
    };
    bridge: BridgeStatusSnapshot & {
      savedAccounts: PublicMagpiePluginAccount[];
    };
  }> {
    const [nativeInstalled, bridgeStatus] = await Promise.all([
      this.nativeHost.listInstalledWithDetails(),
      this.bridge.getStatus(),
    ]);

    const nativeAccounts = this.repo
      .listAccounts({ mode: 'native' })
      .map((a) => this.repo.toPublicAccount(a));
    const bridgeSavedAccounts = this.repo
      .listAccounts({ mode: 'bridge' })
      .map((a) => this.repo.toPublicAccount(a));

    return {
      native: {
        installedPlugins: nativeInstalled.map((item) => ({
          id: item.plugin.id,
          packageName: item.plugin.packageName,
          displayName: item.plugin.displayName,
          providers: item.plugin.providers,
          version: item.plugin.version,
          enabled: item.plugin.enabled,
          providerDetails: item.providers,
          loadError: item.loadError,
        })),
        accounts: nativeAccounts,
      },
      bridge: {
        ...bridgeStatus,
        savedAccounts: bridgeSavedAccounts,
      },
    };
  }

  public formatLoginSession(
    raw: NativeLoginSession | BridgeLoginSession,
  ): PublicLoginSession {
    const accountRec = raw.accountId
      ? this.repo.getAccount(raw.accountId)
      : undefined;
    return {
      id: raw.id,
      mode: raw.mode,
      providerId: raw.providerId,
      pluginId: raw.mode === 'native' ? raw.pluginId : undefined,
      methodLabel: raw.methodLabel,
      accountLabel: raw.accountLabel,
      status: raw.status,
      oauthMethod: raw.mode === 'native' ? raw.oauthMethod : undefined,
      url: raw.url,
      instructions: raw.instructions,
      deviceCode: raw.deviceCode,
      logs: raw.mode === 'bridge' ? raw.logs : undefined,
      error: raw.error,
      accountId: raw.accountId,
      account: accountRec ? this.repo.toPublicAccount(accountRec) : undefined,
      models: raw.models,
      baseUrl: raw.baseUrl,
      createdAt: raw.createdAt,
      updatedAt: raw.updatedAt,
    };
  }

  public getLoginSession(sessionId: string): PublicLoginSession | null {
    const native = this.nativeHost.getLoginSession(sessionId);
    if (native) return this.formatLoginSession(native);
    const bridge = this.bridge.getLoginSession(sessionId);
    if (bridge) return this.formatLoginSession(bridge);
    return null;
  }

  public async submitLoginCode(
    sessionId: string,
    code: string,
  ): Promise<PublicLoginSession> {
    if (this.nativeHost.getLoginSession(sessionId)) {
      const s = await this.nativeHost.submitLoginCode(sessionId, code);
      return this.formatLoginSession(s);
    }
    if (this.bridge.getLoginSession(sessionId)) {
      const s = this.bridge.submitLoginCode(sessionId, code);
      return this.formatLoginSession(s);
    }
    throw new Error('登录会话不存在或已过期');
  }

  public cancelLoginSession(sessionId: string): boolean {
    return (
      this.nativeHost.cancelLoginSession(sessionId) ||
      this.bridge.cancelLoginSession(sessionId)
    );
  }

  public getNativeAccountForChannel(
    channelId: string,
  ): MagpiePluginAccountRecord | undefined {
    const acc = this.repo.getAccountByChannelId(channelId);
    if (acc && acc.mode === 'native') {
      return acc;
    }
    return undefined;
  }

  public getPublicAccountForChannel(
    channelId: string,
  ): PublicMagpiePluginAccount | null {
    const acc = this.repo.getAccountByChannelId(channelId);
    return acc ? this.repo.toPublicAccount(acc) : null;
  }

  public async dispatchNativeChannelRequest(
    channelId: string,
    params: {
      url: string;
      method: string;
      headers: Record<string, string>;
      body?: string;
      signal?: AbortSignal;
      sessionId?: string;
      protocol: ChannelProtocol | 'models';
    },
  ): Promise<Response | null> {
    const acc = this.getNativeAccountForChannel(channelId);
    if (!acc) return null;
    return this.nativeHost.dispatchChannelRequest(acc, params);
  }

  public async listModelsForAccount(accountId: string): Promise<string[]> {
    const acc = this.repo.getAccount(accountId);
    if (!acc) throw new Error('订阅账号不存在');
    if (acc.mode === 'native') {
      return this.nativeHost.listModelsForAccount(accountId);
    }
    const status = await this.bridge.getStatus();
    const models = status.modelsByProvider[acc.providerId] ?? [];
    if (models.length > 0) {
      this.repo.upsertAccount({
        ...acc,
        extra: { ...acc.extra, models: models.slice(0, 200) },
      });
    }
    return models;
  }

  public async probeQuotaForAccount(
    accountId: string,
    options?: { allowPrivateNetwork?: boolean },
  ): Promise<ChannelQuotaSnapshot | null> {
    const acc = this.repo.getAccount(accountId);
    if (!acc) return null;
    if (acc.mode === 'native') {
      return this.nativeHost.probeQuotaForAccount(acc.id);
    }
    return probeMagpieGatewayQuota(
      acc.extra.magpieGatewayUrl || this.bridge.getGatewayUrl(),
      {
        providerId: acc.providerId,
        accountUser: acc.extra.magpieAccountUser,
        allowPrivateNetwork: options?.allowPrivateNetwork,
        trustedBridgeOrigin:
          options?.allowPrivateNetwork === false
            ? undefined
            : this.bridge.getGatewayUrl(),
      },
    );
  }

  public async probeQuotaForChannel(
    channelId: string,
    fallbackBaseUrl?: string,
    options?: { allowPrivateNetwork?: boolean },
  ): Promise<ChannelQuotaSnapshot | null> {
    const acc = this.repo.getAccountByChannelId(channelId);
    if (acc) {
      if (acc.mode === 'native') {
        return this.nativeHost.probeQuotaForAccount(acc.id);
      }
      return probeMagpieGatewayQuota(
        acc.extra.magpieGatewayUrl || fallbackBaseUrl || this.bridge.getGatewayUrl(),
        {
          providerId: acc.providerId,
          accountUser: acc.extra.magpieAccountUser,
          allowPrivateNetwork: options?.allowPrivateNetwork,
          trustedBridgeOrigin:
            options?.allowPrivateNetwork === false
              ? undefined
              : this.bridge.getGatewayUrl(),
        },
      );
    }
    if (fallbackBaseUrl) {
      return probeMagpieGatewayQuota(fallbackBaseUrl, {
        allowPrivateNetwork: options?.allowPrivateNetwork,
        trustedBridgeOrigin:
          options?.allowPrivateNetwork === false
            ? undefined
            : this.bridge.getGatewayUrl(),
      });
    }
    return null;
  }
}

export { probeMagpieGatewayQuota };
