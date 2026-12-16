import { describe, expect, it, vi } from 'vitest';
import React from '../web/node_modules/react/index.js';
import { renderToStaticMarkup } from '../web/node_modules/react-dom/server.node.js';
import { api, type CreditsSettings, type SystemSettings } from '../web/src/api';
import { ChannelMediaSection } from '../web/src/components/channel-modal/ChannelMediaSection';
import { MediaGatewaySettingsSection } from '../web/src/components/settings-modal/MediaGatewaySettingsSection';
import { MediaImageStudioPanel } from '../web/src/components/user-workspace/MediaImageStudioPanel';
import { UserLedgerTab } from '../web/src/components/user-workspace/UserLedgerTab';
import { MediaOpsPanel } from '../web/src/components/verification/MediaOpsPanel';
import { I18nProvider } from '../web/src/i18n';

const noop = () => {};

const CREDITS: CreditsSettings = {
  unitName: '积分',
  perCny: 100,
};

const SAMPLE_SETTINGS: SystemSettings = {
  publicModelId: 'deepseek-v4.1-flash',
  modelAliases: [],
  mapClaudeModels: true,
  stickyTtlSeconds: 300,
  firstByteTimeoutMs: 30_000,
  streamTimeoutMs: 300_000,
  maxFailoverAttempts: 2,
  logRetentionDays: 30,
  media: {
    asyncTasksEnabled: false,
    syncProfileRoutingEnabled: false,
    nativeAsyncEnabled: false,
    videoEnabled: false,
    workerClaimingEnabled: false,
    requireVerifiedProfiles: true,
    publicBaseUrl: '',
    maxActiveImageTasksPerPrincipal: 2,
    maxActiveVideoTasksPerPrincipal: 1,
    maxGlobalOutboundSlots: 4,
    maxPerChannelOutboundSlots: 2,
  },
};

describe('M5 · Frontend Media API Surface & UI Component Rendering', () => {
  it('exports all M5 channel, user workbench, and operator media API methods', () => {
    expect(typeof api.listChannelMediaProfiles).toBe('function');
    expect(typeof api.saveChannelMediaProfile).toBe('function');
    expect(typeof api.quoteChannelMediaProfile).toBe('function');
    expect(typeof api.verifyChannelMediaProfileTrial).toBe('function');
    expect(typeof api.getMeMediaCatalog).toBe('function');
    expect(typeof api.quoteMeMedia).toBe('function');
    expect(typeof api.submitMeMediaTask).toBe('function');
    expect(typeof api.listMeMediaTasks).toBe('function');
    expect(typeof api.cancelMeMediaTask).toBe('function');
    expect(typeof api.getMediaAdminOverview).toBe('function');
    expect(typeof api.listMediaAdminTasks).toBe('function');
    expect(typeof api.retryMediaTaskCollect).toBe('function');
    expect(typeof api.repollMediaTask).toBe('function');
    expect(typeof api.releaseMediaTaskHold).toBe('function');
    expect(typeof api.reconcileMediaTaskBill).toBe('function');
    expect(typeof api.pauseMediaChannelSales).toBe('function');
  });

  it('sends the displayed reservation ceiling for both image formats and reports repricing', async () => {
    const mock = vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
      Response.json({ error: { code: 'max_credits_exceeded', message: 'Price changed' } }, { status: 403 }),
    );
    try {
      const draft = {
        keyId: 'key_demo', model: 'demo', prompt: 'test', n: 1,
        idempotencyKey: 'idem_quote_test', maxCreditsMicro: '123456',
      };
      for (const operation of ['image_generate', 'image_edit'] as const) {
        await expect(api.submitMeMediaTask({ ...draft, operation })).rejects.toMatchObject({
          code: 'max_credits_exceeded', status: 403,
        });
        const init = mock.mock.calls.at(-1)?.[1];
        const body = init?.body;
        const cap = body instanceof FormData
          ? body.get('max_credits_micro')
          : JSON.parse(String(body)).max_credits_micro;
        expect(cap).toBe(draft.maxCreditsMicro);
        expect(new Headers(init?.headers).get('Idempotency-Key')).toBe(draft.idempotencyKey);
      }
    } finally {
      mock.mockRestore();
    }
  });

  it('renders ChannelMediaSection, MediaGatewaySettingsSection, MediaImageStudioPanel, MediaOpsPanel, and UserLedgerTab bill highlight cleanly', () => {
    const chHtml = renderToStaticMarkup(
      React.createElement(ChannelMediaSection, {
        channelId: 'ch_demo',
        providerPreset: 'new-api-relay',
        defaultModel: 'flux-pro-1.1',
        onToast: noop,
      }),
    );
    expect(chHtml).toContain('媒体能力与定价');
    expect(chHtml).toContain('新增能力');

    const settingsHtml = renderToStaticMarkup(
      React.createElement(MediaGatewaySettingsSection, {
        settings: SAMPLE_SETTINGS,
        onSettingsUpdated: noop,
        onUpdated: noop,
        onToast: noop,
      }),
    );
    expect(settingsHtml).toContain('媒体任务网关');
    expect(settingsHtml).toContain('异步图片任务接单');
    expect(settingsHtml).toContain('Sub2API 原生异步开关');

    const studioHtml = renderToStaticMarkup(
      React.createElement(MediaImageStudioPanel, {
        fallbackImageModels: ['flux-pro-1.1'],
        selectedImageModel: 'flux-pro-1.1',
        onSelectImageModel: noop,
        selectedKeyId: 'key_demo',
        unitName: '积分',
        isMobile: false,
        onReloadBase: noop,
        onViewLedgerForRequest: noop,
        onToast: noop,
      }),
    );
    expect(studioHtml).toContain('文生图');
    expect(studioHtml).toContain('图像编辑');
    expect(studioHtml).toContain('提交异步任务');
    expect(studioHtml).toContain('任务历史与成图');

    const opsHtml = renderToStaticMarkup(
      React.createElement(MediaOpsPanel, {
        onToast: noop,
      }),
    );
    expect(opsHtml).toContain('活跃冻结总额');
    expect(opsHtml).toContain('待核对任务');
    expect(opsHtml).toContain('按渠道媒体交付与冻结统计');
    expect(opsHtml).toContain('脱敏任务与异常对账队列');

    const ledgerHtml = renderToStaticMarkup(
      React.createElement(
        I18nProvider,
        null,
        React.createElement(UserLedgerTab, {
          wallet: null,
          ledgerItems: [
            {
              id: 'le_1',
              createdAt: 1_760_000_000_000,
              requestId: 'mreq_highlight_001',
              requestModel: 'flux-pro-1.1',
              accountType: 'user_wallet',
              kind: 'usage_charge',
              amountCny: -0.25,
              merchantId: null,
              merchantName: null,
              note: 'Media task flux-pro-1.1',
            },
          ],
          ledgerTotal: 1,
          ledgerPage: 0,
          ledgerKind: 'all',
          ledgerLoading: false,
          isMobile: false,
          effectiveCredits: CREDITS,
          unitName: '积分',
          highlightedRequestId: 'mreq_highlight_001',
          onClearHighlightedRequest: noop,
          onChangeKind: noop,
          onChangePage: noop,
          onOpenRedeemModal: noop,
          onToast: noop,
        }),
      ),
    );
    expect(ledgerHtml).toContain('关联单号');
    expect(ledgerHtml).toContain('mreq_highlight_001');
  });
});
