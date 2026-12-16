import type { ChannelQuotaSnapshot } from './channel-types';
import { requestJson as request } from './http';

export type MagpiePluginMode = 'native' | 'bridge';
export type MagpiePluginAuthType = 'oauth' | 'api' | 'bridge';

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
  bridgeAccountAgent?: string;
}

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

export interface NativeInstalledPluginView {
  id: string;
  packageName: string;
  displayName: string;
  providers: string[];
  version: string;
  enabled: boolean;
  providerDetails: LoadedPluginProviderInfo[];
  loadError?: string;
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

export interface MagpiePluginsStatusResponse {
  native: {
    installedPlugins: NativeInstalledPluginView[];
    accounts: PublicMagpiePluginAccount[];
  };
  bridge: {
    cliAvailable: boolean;
    cliPath: string | null;
    cliVersion: string | null;
    gatewayReachable: boolean;
    gatewayUrl: string;
    installedPlugins: BridgeInstalledPlugin[];
    accounts: BridgeSignedInAccount[];
    modelsByProvider: Record<string, string[]>;
    savedAccounts: PublicMagpiePluginAccount[];
  };
}

export interface MagpiePluginsCatalogResponse {
  items: MagpieCatalogPluginItem[];
  builtinBridge: MagpieCatalogPluginItem[];
  source: 'remote' | 'fallback';
  fetchedAt: number;
}

export interface MagpieLoginSessionView {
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
}

export const magpiePluginsApi = {
  getMagpiePluginCatalog: (refresh = false) =>
    request<MagpiePluginsCatalogResponse>(
      `/api/channels/magpie-plugins/catalog${refresh ? '?refresh=1' : ''}`,
    ),

  getMagpiePluginStatus: () =>
    request<MagpiePluginsStatusResponse>('/api/channels/magpie-plugins/status'),

  installMagpiePlugin: (payload: {
    mode: MagpiePluginMode;
    packageName: string;
  }) =>
    request<{
      ok: boolean;
      mode: MagpiePluginMode;
      plugin?: unknown;
      providers?: LoadedPluginProviderInfo[];
      output?: string;
      error?: string;
    }>('/api/channels/magpie-plugins/install', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  uninstallMagpiePlugin: (payload: {
    mode: MagpiePluginMode;
    pluginId: string;
  }) =>
    request<{ ok: boolean; error?: string }>(
      '/api/channels/magpie-plugins/uninstall',
      {
        method: 'POST',
        body: JSON.stringify(payload),
      },
    ),

  toggleMagpiePlugin: (payload: {
    mode: MagpiePluginMode;
    pluginId: string;
    enabled: boolean;
  }) =>
    request<{ ok: boolean; error?: string }>(
      '/api/channels/magpie-plugins/toggle',
      {
        method: 'POST',
        body: JSON.stringify(payload),
      },
    ),

  startMagpiePluginLogin: (payload: {
    mode: MagpiePluginMode;
    pluginId?: string;
    providerId: string;
    methodIndex?: number;
    method?: string;
    bridgeKind?: 'plugin' | 'account';
    inputs?: Record<string, string>;
    accountLabel?: string;
  }) =>
    request<{ ok: boolean; session: MagpieLoginSessionView; error?: string }>(
      '/api/channels/magpie-plugins/login/start',
      {
        method: 'POST',
        body: JSON.stringify(payload),
      },
    ),

  getMagpieLoginSession: (sessionId: string) =>
    request<{ ok: boolean; session: MagpieLoginSessionView }>(
      `/api/channels/magpie-plugins/login/${encodeURIComponent(sessionId)}`,
    ),

  submitMagpieLoginCode: (sessionId: string, code: string) =>
    request<{ ok: boolean; session: MagpieLoginSessionView; error?: string }>(
      `/api/channels/magpie-plugins/login/${encodeURIComponent(sessionId)}/code`,
      {
        method: 'POST',
        body: JSON.stringify({ code }),
      },
    ),

  cancelMagpieLoginSession: (sessionId: string) =>
    request<{ ok: boolean }>(
      `/api/channels/magpie-plugins/login/${encodeURIComponent(sessionId)}/cancel`,
      { method: 'POST' },
    ),

  importBridgeAccount: (payload: {
    providerId: string;
    user?: string;
    plan?: string;
    providerName?: string;
    accountLabel?: string;
    models?: string[];
  }) =>
    request<{
      ok: boolean;
      account: PublicMagpiePluginAccount;
      gatewayUrl: string;
    }>('/api/channels/magpie-plugins/bridge/import-account', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  deleteMagpiePluginAccount: (accountId: string) =>
    request<{ ok: boolean }>(
      `/api/channels/magpie-plugins/accounts/${encodeURIComponent(accountId)}`,
      { method: 'DELETE' },
    ),

  fetchMagpieAccountModels: (accountId: string) =>
    request<{ ok: boolean; models: string[]; error?: string }>(
      `/api/channels/magpie-plugins/accounts/${encodeURIComponent(accountId)}/models`,
      { method: 'POST' },
    ),

  probeMagpieAccountQuota: (accountId: string) =>
    request<{ ok: boolean; quota: ChannelQuotaSnapshot | null; error?: string }>(
      `/api/channels/magpie-plugins/accounts/${encodeURIComponent(accountId)}/quota`,
      { method: 'POST' },
    ),
};
