import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import React from '../web/node_modules/react/index.js';
import { renderToStaticMarkup } from '../web/node_modules/react-dom/server.node.js';
import { createApp } from '../server/app.js';
import { loadConfig } from '../server/config.js';
import {
  DEFAULT_MODEL_PRICING,
  MAINSTREAM_RELAY_PRICING_PRESETS,
} from '../server/core/pricing.js';
import { RuntimeState } from '../server/core/runtime-state.js';
import { IdentityRepository } from '../server/db/identity-repo.js';
import { MerchantPortalRepository } from '../server/db/merchant-portal-repo.js';
import { FlashRepository } from '../server/db/repositories.js';
import { FlashDatabase, PLATFORM_MERCHANT_ID } from '../server/db/sqlite.js';
import type { ModelsCatalogResponse } from '../server/routes/me-playground.js';
import {
  formatModelAliasesText,
  parseModelAliasesText,
  type CatalogModelItem,
  type SystemSettings,
} from '../web/src/api';
import { AnnouncementBanner } from '../web/src/components/AnnouncementBanner';
import { AnnouncementSettingsSection } from '../web/src/components/settings-modal/AnnouncementSettingsSection';
import {
  PLAYGROUND_MODE_OPTIONS,
  PlaygroundArenaPanel,
} from '../web/src/components/user-workspace/PlaygroundArenaPanel';
import { UserAlertSettingsCard } from '../web/src/components/user-workspace/UserAlertSettingsCard';
import {
  filterPlaygroundChatModelIds,
  isNonChatCatalogItem,
} from '../web/src/components/user-workspace/UserModelsAndPlaygroundTab';

const tempDirs: string[] = [];
const openDbs: FlashDatabase[] = [];

afterEach(() => {
  for (const db of openDbs.splice(0)) {
    try {
      db.close();
    } catch {
      // ignore
    }
  }
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('v0.15.0 M4: Per-Request Catalog, Model Alias Parser & Arena/Alerts/Announcement UI Surfaces', () => {
  it('1. GET /api/me/models-catalog exposes perRequestCny, perRequestCredits, and rerank/image protocols while filtering non-chat models from Arena', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flash-v015-m4-'));
    tempDirs.push(dataDir);
    const dbPath = path.join(dataDir, 'flash.sqlite');
    const db = new FlashDatabase(dbPath);
    openDbs.push(db);

    const config = loadConfig({
      dataDir,
      dbPath,
      secret: 'v015-m4-catalog-secret-0123456789abcdef',
      envAdminPassword: 'OperatorPassword123!',
    });
    const repo = new FlashRepository(db, config.secret);
    const identity = new IdentityRepository(db);
    const merchantPortal = new MerchantPortalRepository(db, identity);
    const runtime = new RuntimeState(db);
    const app = createApp({
      config,
      db,
      repo,
      identity,
      runtime,
      merchantPortal,
      startedAt: Date.now(),
    });

    db.updateSystemSettings({
      publicModelId: 'deepseek-v4.1-flash',
      credits: { unitName: '积分', perCny: 100 },
      modelPricing: [
        ...MAINSTREAM_RELAY_PRICING_PRESETS,
        ...DEFAULT_MODEL_PRICING,
      ],
    });

    await identity.createUser({
      username: 'op_v015_m4',
      password: 'OperatorPassword123!',
      role: 'operator',
    });
    const buyer = await identity.createUser({
      username: 'buyer_v015_m4',
      password: 'BuyerPassword123!',
      role: 'user',
    });
    const { rawToken } = identity.createSession({ userId: buyer.id });
    const cookie = `flash_studio_session=${rawToken}`;

    repo.createChannel({
      name: 'Chat + Multimodal Relay',
      providerPreset: 'siliconflow',
      baseUrl: 'https://api.example.com/v1',
      apiKey: 'sk-test-multimodal',
      upstreamModel: 'deepseek-v4.1-flash',
      modelPatterns: ['deepseek-v4.1-flash', 'qwen4-35b'],
      ownerMerchantId: PLATFORM_MERCHANT_ID,
      visibility: 'public',
      protocols: ['openai-chat', 'openai-rerank', 'openai-images'],
    });
    repo.createChannel({
      name: 'Dedicated Image Channel',
      providerPreset: 'openai-relay',
      baseUrl: 'https://img.example.com/v1',
      apiKey: 'sk-test-image',
      upstreamModel: 'dall-e-3',
      modelPatterns: ['dall-e-3'],
      ownerMerchantId: PLATFORM_MERCHANT_ID,
      visibility: 'public',
      protocols: ['openai-images'],
    });
    repo.createChannel({
      name: 'Dedicated Rerank Channel',
      providerPreset: 'siliconflow',
      baseUrl: 'https://rerank.example.com/v1',
      apiKey: 'sk-test-rerank',
      upstreamModel: 'bge-reranker-v2-m3',
      modelPatterns: ['bge-reranker-v2-m3'],
      ownerMerchantId: PLATFORM_MERCHANT_ID,
      visibility: 'public',
      protocols: ['openai-rerank'],
    });
    repo.invalidateCaches();

    const res = await app.request('http://localhost/api/me/models-catalog', {
      headers: { Cookie: cookie },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as ModelsCatalogResponse;

    const dalle = body.models.find((m) => m.id === 'dall-e-3');
    expect(dalle).toBeDefined();
    expect(dalle!.protocols).toEqual(['openai-images']);
    expect(dalle!.perRequestCny).toBe(0.28);
    expect(dalle!.perRequestCredits).toBe(28);
    expect(isNonChatCatalogItem(dalle!)).toBe(true);

    const rerank = body.models.find((m) => m.id === 'bge-reranker-v2-m3');
    expect(rerank).toBeDefined();
    expect(rerank!.protocols).toEqual(['openai-rerank']);
    expect(rerank!.inputPerMCny).toBe(0.5);
    expect(rerank!.inputPerMCredits).toBe(50);
    expect(rerank!.perRequestCny).toBe(0);
    expect(isNonChatCatalogItem(rerank!)).toBe(true);

    const flash = body.models.find((m) => m.id === 'deepseek-v4.1-flash');
    expect(flash).toBeDefined();
    expect(isNonChatCatalogItem(flash!)).toBe(false);

    const arenaModels = filterPlaygroundChatModelIds(
      body.models as unknown as CatalogModelItem[],
      body.models.map((m) => m.id),
      'deepseek-v4.1-flash',
    );
    expect(arenaModels).toContain('deepseek-v4.1-flash');
    expect(arenaModels).toContain('qwen4-35b');
    expect(arenaModels).not.toContain('dall-e-3');
    expect(arenaModels).not.toContain('bge-reranker-v2-m3');
  });

  it('2. parseModelAliasesText & formatModelAliasesText handle = and -> syntax, reject wildcards in targets, duplicates, and >20 entries', () => {
    const parsed = parseModelAliasesText(
      'claude-*=deepseek-v4.1-flash\ngpt-4o -> qwen4-35b\n',
    );
    expect(parsed).toEqual({
      ok: true,
      aliases: {
        'claude-*': 'deepseek-v4.1-flash',
        'gpt-4o': 'qwen4-35b',
      },
    });
    if (parsed.ok) {
      expect(formatModelAliasesText(parsed.aliases)).toBe(
        'claude-*=deepseek-v4.1-flash\ngpt-4o=qwen4-35b',
      );
    }

    const badTarget = parseModelAliasesText('claude-* -> qwen-*');
    expect(badTarget.ok).toBe(false);

    const dupSource = parseModelAliasesText('gpt-4o=a\ngpt-4o=b');
    expect(dupSource.ok).toBe(false);

    const overLimit = parseModelAliasesText(
      Array.from({ length: 21 }, (_, idx) => `m${idx}=target`).join('\n'),
    );
    expect(overLimit.ok).toBe(false);
  });

  it('3. SSR smoke test renders AnnouncementBanner (with XSS link guard), PlaygroundArenaPanel (arena mode), UserAlertSettingsCard, and AnnouncementSettingsSection cleanly', () => {
    const unsafeBannerHtml = renderToStaticMarkup(
      React.createElement(AnnouncementBanner, {
        announcement: {
          id: 'ann_xss',
          level: 'warning',
          title: '夜间维护通知',
          content: '凌晨 02:00 升级数据库',
          linkUrl: 'javascript:alert(1)',
          linkLabel: '点我',
          expiresAt: null,
          updatedAt: Date.now(),
        },
        lowBalanceAlert: {
          lowBalanceEnabled: true,
          lowBalanceThresholdCredits: 100,
          isCurrentlyLowBalance: true,
          currentSpendableCredits: 42,
          webhookEnabled: false,
          webhookProvider: 'generic',
          hasWebhookUrl: false,
          maskedWebhookUrl: '',
          telegramChatId: '',
          lastLowBalanceNotifiedAt: null,
        },
        unitName: '积分',
      }),
    );
    expect(unsafeBannerHtml).toContain('夜间维护通知');
    expect(unsafeBannerHtml).toContain('42 积分');
    expect(unsafeBannerHtml).not.toContain('javascript:');

    const arenaHtml = renderToStaticMarkup(
      React.createElement(PlaygroundArenaPanel, {
        mode: 'arena',
        onModeChange: () => {},
        chatModelIds: ['deepseek-v4.1-flash', 'qwen4-35b'],
        selectedModel: 'deepseek-v4.1-flash',
        onSelectModel: () => {},
        compareModelB: 'qwen4-35b',
        onSelectCompareModelB: () => {},
        enabledKeys: [
          {
            id: 'key_1',
            name: 'Playground Key',
            keyPrefix: 'fk-demo',
            enabled: true,
            memberId: 'm_1',
            memberName: 'buyer',
            dailyTokenSoftLimit: null,
            totalCostLimitCny: null,
            enforceDailyTokenLimit: false,
            enforceTotalCostLimit: false,
            usedCostCny: 0,
            usedTokens: 0,
            usedRequests: 0,
            totalEstimatedCostCny: 0,
            priceMultiplier: 1,
            expiresAt: null,
            maxConcurrency: null,
            rpmLimit: null,
            allowedModels: [],
            allowedGroups: [],
            allowedIps: [],
            modelAliases: {},
            exposeUpstreamQuota: false,
            lastUsedAt: null,
            createdAt: Date.now(),
            todayTokens: 0,
            todayRequests: 0,
            totalTokens: 0,
            totalRequests: 0,
          },
        ],
        selectedKeyId: 'key_1',
        onSelectKeyId: () => {},
        creatingKey: false,
        onQuickMintKey: () => {},
        catalog: [],
        unitName: '积分',
        isMobile: false,
        onReloadBase: () => {},
        onToast: () => {},
      }),
    );
    const modeLabels = PLAYGROUND_MODE_OPTIONS.map((o) => o.label);
    expect(modeLabels).toContain('单模型对话');
    expect(modeLabels).toContain('双模型对比');
    expect(arenaHtml).toContain('双模型同题竞技');
    expect(arenaHtml).toContain('模型 A');
    expect(arenaHtml).toContain('模型 B');

    const alertCardHtml = renderToStaticMarkup(
      React.createElement(UserAlertSettingsCard, {
        alerts: {
          lowBalanceEnabled: true,
          lowBalanceThresholdCredits: 150,
          isCurrentlyLowBalance: false,
          currentSpendableCredits: 500,
          webhookEnabled: true,
          webhookProvider: 'feishu',
          hasWebhookUrl: true,
          maskedWebhookUrl: 'https://open.feishu.cn/...abcd',
          telegramChatId: '',
          lastLowBalanceNotifiedAt: null,
        },
        unitName: '积分',
        onReloadBase: () => {},
        onToast: () => {},
      }),
    );
    expect(alertCardHtml).toContain('低余额预警与个人通知');
    expect(alertCardHtml).toContain('https://open.feishu.cn/...abcd');
    expect(alertCardHtml).toContain('测试推送');

    const annSettingsHtml = renderToStaticMarkup(
      React.createElement(AnnouncementSettingsSection, {
        settings: {
          announcement: {
            enabled: true,
            id: 'ann_1',
            level: 'highlight',
            title: 'v0.15.0 上线',
            content: '支持双模型对比试玩与 Rerank/画图计费',
            linkUrl: 'https://docs.example.com/v015',
            linkLabel: '更新说明',
            expiresAt: null,
            updatedAt: Date.now(),
          },
        } as unknown as SystemSettings,
        onSettingsUpdated: () => {},
        onUpdated: () => {},
        onToast: () => {},
      }),
    );
    expect(annSettingsHtml).toContain('站内置顶公告（买家与商家工作台可见）');
    expect(annSettingsHtml).toContain('v0.15.0 上线');
  });
});
