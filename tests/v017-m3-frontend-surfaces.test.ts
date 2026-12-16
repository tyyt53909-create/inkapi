import React from '../web/node_modules/react/index.js';
import { renderToStaticMarkup } from '../web/node_modules/react-dom/server.node.js';
import { describe, expect, it } from 'vitest';
import { buildClientSampleWavBlob } from '../web/src/api/v017-types';
import { ChannelAdvancedSection } from '../web/src/components/channel-modal/ChannelAdvancedSection';
import { PROTOCOL_OPTIONS } from '../web/src/components/channel-modal/channel-modal-constants';
import { buildOverridesPayload } from '../web/src/components/channel-modal/channel-modal-submit';
import { AudioPlaygroundPanel } from '../web/src/components/user-workspace/AudioPlaygroundPanel';
import {
  filterPlaygroundChatModelIds,
  isNonChatCatalogItem,
} from '../web/src/components/user-workspace/UserModelsAndPlaygroundTab';
import { UserKeysTab } from '../web/src/components/user-workspace/UserKeysTab';
import { UserUsageAnalyticsCard } from '../web/src/components/user-workspace/UserUsageAnalyticsCard';
import { SecurityAuditSection } from '../web/src/pages/accounts/SecurityAuditSection';
import { KeysListSection } from '../web/src/pages/keys/KeysListSection';
import { OverviewTrendChartCard } from '../web/src/pages/overview/OverviewChartsSection';
import { PROTOCOL_LABEL } from '../web/src/utils/format';

describe('v0.17.0 M3: Voice Playground, Buyer Usage Analytics, Sub-Key Rotation & Hourly Cost UI', () => {
  it('1. generates valid RIFF/WAVE PCM sample audio Blob and preserves multi-protocol chat models while classifying dedicated TTS/ASR models', async () => {
    const wavBlob = buildClientSampleWavBlob(500, 440);
    expect(wavBlob.type).toBe('audio/wav');
    // 500ms @ 16000Hz * 2 bytes + 44 header = 16044 bytes
    expect(wavBlob.size).toBe(16_044);
    const bytes = new Uint8Array(await wavBlob.arrayBuffer());
    const riff = String.fromCharCode(bytes[0]!, bytes[1]!, bytes[2]!, bytes[3]!);
    const wave = String.fromCharCode(bytes[8]!, bytes[9]!, bytes[10]!, bytes[11]!);
    expect(riff).toBe('RIFF');
    expect(wave).toBe('WAVE');

    expect(isNonChatCatalogItem({ protocols: ['openai-audio-speech'] })).toBe(true);
    expect(
      isNonChatCatalogItem({ protocols: ['openai-audio-transcriptions'] }),
    ).toBe(true);
    expect(
      isNonChatCatalogItem({
        protocols: ['openai-chat', 'openai-audio-speech'],
      }),
    ).toBe(false);

    const chatIds = filterPlaygroundChatModelIds(
      [
        {
          id: 'deepseek-v4.1-flash',
          protocols: ['openai-chat', 'openai-audio-speech'],
        } as never,
        {
          id: 'tts-1',
          protocols: ['openai-audio-speech'],
        } as never,
        {
          id: 'whisper-1',
          protocols: ['openai-audio-transcriptions'],
        } as never,
      ],
      ['deepseek-v4.1-flash', 'tts-1', 'whisper-1'],
      'deepseek-v4.1-flash',
    );
    expect(chatIds).toEqual(['deepseek-v4.1-flash']);
  });

  it('2. supports all 9 protocol endpointOverrides, labels, and channel modal options including TTS & ASR', () => {
    expect(PROTOCOL_LABEL['openai-audio-speech']).toBe('TTS');
    expect(PROTOCOL_LABEL['openai-audio-transcriptions']).toBe('ASR');
    expect(
      PROTOCOL_OPTIONS.some((p) => p.id === 'openai-audio-speech'),
    ).toBe(true);
    expect(
      PROTOCOL_OPTIONS.some((p) => p.id === 'openai-audio-transcriptions'),
    ).toBe(true);

    const built = buildOverridesPayload({
      protocols: [
        'openai-chat',
        'openai-audio-speech',
        'openai-audio-transcriptions',
      ],
      overridesMap: {
        'openai-chat': '/custom/chat',
        'openai-audio-speech': '/custom/speech',
        'openai-audio-transcriptions': '/custom/transcriptions',
        'openai-images': '/ignored/images',
      },
    });
    expect(built).toEqual({
      'openai-chat': '/custom/chat',
      'openai-audio-speech': '/custom/speech',
      'openai-audio-transcriptions': '/custom/transcriptions',
    });
  });

  it('3. SSR renders AudioPlaygroundPanel (TTS & ASR), UserUsageAnalyticsCard, Sub-Key rotation controls, ChannelAdvancedSection & Overview cost tab', () => {
    const noop = () => {};

    const ttsHtml = renderToStaticMarkup(
      React.createElement(AudioPlaygroundPanel, {
        initialSubMode: 'tts',
        onSubModeChange: noop,
        onModeChange: noop,
        speechModelIds: ['tts-1', 'tts-1-hd'],
        selectedSpeechModel: 'tts-1',
        onSelectSpeechModel: noop,
        asrModelIds: ['whisper-1'],
        selectedAsrModel: 'whisper-1',
        onSelectAsrModel: noop,
        enabledKeys: [],
        selectedKeyId: '',
        onSelectKeyId: noop,
        creatingKey: false,
        onQuickMintKey: noop,
        catalog: [],
        unitName: '积分',
        isMobile: false,
        onReloadBase: noop,
        onToast: noop,
      }),
    );
    expect(ttsHtml).toContain('语音试玩');
    expect(ttsHtml).toContain('文字转语音 (TTS)');
    expect(ttsHtml).toContain('tts-1');
    expect(ttsHtml).toContain('生成语音');

    const asrHtml = renderToStaticMarkup(
      React.createElement(AudioPlaygroundPanel, {
        initialSubMode: 'asr',
        onSubModeChange: noop,
        onModeChange: noop,
        speechModelIds: ['tts-1'],
        selectedSpeechModel: 'tts-1',
        onSelectSpeechModel: noop,
        asrModelIds: ['whisper-1'],
        selectedAsrModel: 'whisper-1',
        onSelectAsrModel: noop,
        enabledKeys: [],
        selectedKeyId: '',
        onSelectKeyId: noop,
        creatingKey: false,
        onQuickMintKey: noop,
        catalog: [],
        unitName: '积分',
        isMobile: true,
        onReloadBase: noop,
        onToast: noop,
      }),
    );
    expect(asrHtml).toContain('语音转文字 (ASR)');
    expect(asrHtml).toContain('whisper-1');
    expect(asrHtml).toContain('填入测试样本');
    expect(asrHtml).toContain('开始转写');

    const analyticsHtml = renderToStaticMarkup(
      React.createElement(UserUsageAnalyticsCard, {
        effectiveCredits: { unitName: '积分', perCny: 100 },
        unitName: '积分',
        isMobile: false,
      }),
    );
    expect(analyticsHtml).toContain('用量趋势与模型拆解');
    expect(analyticsHtml).toContain('近 7 天');
    expect(analyticsHtml).toContain('近 30 天');

    const sampleKey = {
      id: 'key_1',
      name: 'CLI Key',
      keyPrefix: 'fs-sk-123456…abcd',
      enabled: true,
      memberId: 'mem_1',
      memberName: 'Team',
      dailyTokenSoftLimit: null,
      dailyCostSoftLimitCny: null,
      totalCostLimitCny: 10,
      enforceDailyTokenLimit: false,
      enforceDailyCostLimit: false,
      enforceTotalCostLimit: true,
      usedCostCny: 1.2,
      usedTokens: 5000,
      usedRequests: 8,
      priceMultiplier: 1,
      expiresAt: null,
      maxConcurrency: null,
      rpmLimit: null,
      allowedModels: [],
      allowedGroups: [],
      allowedSourceTypes: [],
      allowedIps: [],
      modelAliases: {},
      exposeUpstreamQuota: false,
      lastUsedAt: null,
      createdAt: 1733000000000,
      todayTokens: 1000,
      todayRequests: 2,
      todayEstimatedCostCny: 0.2,
      totalTokens: 5000,
      totalRequests: 8,
      totalEstimatedCostCny: 1.2,
    };

    const buyerKeysMobileHtml = renderToStaticMarkup(
      React.createElement(UserKeysTab, {
        keys: [sampleKey],
        keysLoading: false,
        isMobile: true,
        effectiveCredits: { unitName: '积分', perCny: 100 },
        onOpenCreateKeyModal: noop,
        onOpenEditKeyModal: noop,
        onRotateKey: noop,
        onToggleKey: noop,
        onDeleteKey: noop,
      }),
    );
    expect(buyerKeysMobileHtml).toContain('重置密钥');

    const opKeysHtml = renderToStaticMarkup(
      React.createElement(KeysListSection, {
        keys: [sampleKey],
        loading: false,
        globalKeyDailyCostCny: null,
        onOpenCreateKey: noop,
        onOpenEditKey: noop,
        onOpenAdjust: noop,
        onRequestRotateKey: noop,
        onToggleKey: noop,
        onRequestDeleteKey: noop,
      }),
    );
    expect(opKeysHtml).toContain('重置 CLI Key 密钥');

    const auditHtml = renderToStaticMarkup(
      React.createElement(SecurityAuditSection, {
        isMobile: false,
        onToast: noop,
      }),
    );
    expect(auditHtml).toContain('子 Key 安全');

    const advHtml = renderToStaticMarkup(
      React.createElement(ChannelAdvancedSection, {
        advancedOpen: true,
        onToggleAdvancedOpen: noop,
        authType: 'bearer',
        onAuthTypeChange: noop,
        authHeaderName: '',
        onAuthHeaderNameChange: noop,
        showCloudQuotaControls: true,
        sourceType: 'official_payg',
        quotaProbeType: 'auto',
        onQuotaProbeTypeChange: noop,
        protocols: ['openai-audio-speech', 'openai-audio-transcriptions'],
        overridesMap: {},
        onOverrideChange: noop,
        healthProbePath: '',
        onHealthProbePathChange: noop,
        healthProbeExpectedStatus: '',
        onHealthProbeExpectedStatusChange: noop,
        extraHeaders: [],
        setExtraHeaders: noop as never,
        notes: '',
        onNotesChange: noop,
      }),
    );
    expect(advHtml).toContain('TTS 语音合成路径覆盖');
    expect(advHtml).toContain('ASR 语音转写路径覆盖');

    const ovChartHtml = renderToStaticMarkup(
      React.createElement(OverviewTrendChartCard, {
        stats: {
          hourly24h: [
            {
              timestamp: 1733000000000,
              requests: 3,
              tokens: 1200,
              cacheReadTokens: 0,
              errors: 0,
              costCny: 0.45,
            },
          ],
        } as never,
        trends: null,
        trendsLoading: false,
        chartRange: '24h',
        onChangeRange: noop,
      }),
    );
    expect(ovChartHtml).toContain('费用');
  });
});
