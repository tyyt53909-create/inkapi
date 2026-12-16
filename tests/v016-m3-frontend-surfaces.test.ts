import React from '../web/node_modules/react/index.js';
import { renderToStaticMarkup } from '../web/node_modules/react-dom/server.node.js';
import { describe, expect, it } from 'vitest';
import {
  isSafeExternalHttpUrl,
  resolveSafeGeneratedImageSrc,
} from '../web/src/api/v016-types';
import { ChannelAdvancedSection } from '../web/src/components/channel-modal/ChannelAdvancedSection';
import {
  buildOverridesPayload,
  validateHealthProbeFields,
} from '../web/src/components/channel-modal/channel-modal-submit';
import { MultimodalPlaygroundPanel } from '../web/src/components/user-workspace/MultimodalPlaygroundPanel';
import { UserModelsAndPlaygroundTab } from '../web/src/components/user-workspace/UserModelsAndPlaygroundTab';
import { UserSessionsCard } from '../web/src/components/user-workspace/UserSessionsCard';
import { AccountsPage } from '../web/src/pages/AccountsPage';
import { SecurityAuditSection } from '../web/src/pages/accounts/SecurityAuditSection';

describe('v0.16.0 M3: Multimodal Playground, Full-Protocol Overrides & Security Surfaces', () => {
  it('1. strictly blocks XSS / SVG / credentialed URLs in resolveSafeGeneratedImageSrc while allowing safe https & base64 raster images', () => {
    expect(
      resolveSafeGeneratedImageSrc({
        url: 'https://cdn.example.com/generated/01.png?sig=abc',
      }),
    ).toBe('https://cdn.example.com/generated/01.png?sig=abc');

    expect(
      resolveSafeGeneratedImageSrc({
        b64_json: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
      }),
    ).toBe(
      'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
    );

    // Block XSS schemes, SVG data URIs, HTML data URIs, and embedded basic-auth credentials
    expect(
      resolveSafeGeneratedImageSrc({ url: 'javascript:alert(document.cookie)' }),
    ).toBeNull();
    expect(
      resolveSafeGeneratedImageSrc({
        url: 'data:image/svg+xml;base64,PHN2ZyBvbmxvYWQ9YWxlcnQoMSk+PC9zdmc+',
      }),
    ).toBeNull();
    expect(
      resolveSafeGeneratedImageSrc({
        b64_json: 'data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==',
      }),
    ).toBeNull();
    expect(
      resolveSafeGeneratedImageSrc({
        url: 'https://attacker:secret@evil.example.com/x.png',
      }),
    ).toBeNull();
    expect(isSafeExternalHttpUrl('javascript:alert(1)')).toBe(false);
    expect(isSafeExternalHttpUrl('https://cdn.example.com/a.webp')).toBe(true);
  });

  it('2. supports all 7 protocol endpointOverrides in buildOverridesPayload and validates custom health probe inputs', () => {
    const built = buildOverridesPayload({
      protocols: [
        'openai-chat',
        'anthropic',
        'openai-responses',
        'gemini',
        'openai-embeddings',
        'openai-rerank',
        'openai-images',
      ],
      overridesMap: {
        'openai-chat': '/p/chat',
        anthropic: '/p/messages',
        'openai-responses': '/p/responses',
        gemini: '/p/gemini',
        'openai-embeddings': '/p/embeddings',
        'openai-rerank': '/p/rerank',
        'openai-images': '/p/images',
        models: '/p/models',
      },
    });
    expect(built).toEqual({
      'openai-chat': '/p/chat',
      anthropic: '/p/messages',
      'openai-responses': '/p/responses',
      gemini: '/p/gemini',
      'openai-embeddings': '/p/embeddings',
      'openai-rerank': '/p/rerank',
      'openai-images': '/p/images',
      models: '/p/models',
    });

    // Unchecked protocols are omitted
    const filtered = buildOverridesPayload({
      protocols: ['openai-rerank'],
      overridesMap: {
        'openai-chat': '/p/chat',
        'openai-rerank': '/p/rerank',
      },
    });
    expect(filtered).toEqual({ 'openai-rerank': '/p/rerank' });

    expect(validateHealthProbeFields('/health', '200,204')).toBeNull();
    expect(validateHealthProbeFields('/v1/ping?ready=1', '2xx')).toBeNull();
    expect(
      validateHealthProbeFields('https://evil.example.com/health', '200'),
    ).toContain('同源相对路径');
    expect(validateHealthProbeFields('//evil.example.com/p', '200')).toContain(
      '同源相对路径',
    );
    expect(validateHealthProbeFields('/v1/../admin', '200')).toContain(
      '同源相对路径',
    );
    expect(validateHealthProbeFields('/health', '999')).toContain('格式无效');
  });

  it('3. SSR renders MultimodalPlaygroundPanel, ChannelAdvancedSection, SecurityAuditSection, AccountsPage(audit), and UserSessionsCard cleanly', () => {
    const noop = () => {};

    const imgPanelHtml = renderToStaticMarkup(
      React.createElement(MultimodalPlaygroundPanel, {
        mode: 'images',
        onModeChange: noop,
        imageModelIds: ['dall-e-3', 'flux-1-schnell'],
        selectedImageModel: 'dall-e-3',
        onSelectImageModel: noop,
        rerankModelIds: ['bge-reranker-v2-m3'],
        selectedRerankModel: 'bge-reranker-v2-m3',
        onSelectRerankModel: noop,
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
    expect(imgPanelHtml).toContain('文生图试玩');
    expect(imgPanelHtml).toContain('dall-e-3');
    expect(imgPanelHtml).toContain('提交异步任务');

    const rerankPanelHtml = renderToStaticMarkup(
      React.createElement(MultimodalPlaygroundPanel, {
        mode: 'rerank',
        onModeChange: noop,
        imageModelIds: ['dall-e-3'],
        selectedImageModel: 'dall-e-3',
        onSelectImageModel: noop,
        rerankModelIds: ['bge-reranker-v2-m3'],
        selectedRerankModel: 'bge-reranker-v2-m3',
        onSelectRerankModel: noop,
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
    expect(rerankPanelHtml).toContain('重排打分');
    expect(rerankPanelHtml).toContain('bge-reranker-v2-m3');
    expect(rerankPanelHtml).toContain('开始重排打分');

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
        protocols: [
          'openai-chat',
          'gemini',
          'openai-embeddings',
          'openai-rerank',
          'openai-images',
        ],
        overridesMap: {
          'openai-rerank': '/custom/rerank',
          'openai-images': '/custom/images',
        },
        onOverrideChange: noop,
        healthProbePath: '/healthz',
        onHealthProbePathChange: noop,
        healthProbeExpectedStatus: '200,204',
        onHealthProbeExpectedStatusChange: noop,
        extraHeaders: [],
        setExtraHeaders: noop as never,
        notes: '',
        onNotesChange: noop,
      }),
    );
    expect(advHtml).toContain('Gemini 路径覆盖');
    expect(advHtml).toContain('Embeddings 路径覆盖');
    expect(advHtml).toContain('Rerank 路径覆盖');
    expect(advHtml).toContain('Images 路径覆盖');
    expect(advHtml).toContain('自定义健康探针路径');
    expect(advHtml).toContain('探针期望状态码');

    const auditHtml = renderToStaticMarkup(
      React.createElement(SecurityAuditSection, {
        isMobile: false,
        onToast: noop,
      }),
    );
    expect(auditHtml).toContain('导出 CSV');
    expect(auditHtml).toContain('商家与入驻');

    const accountsAuditHtml = renderToStaticMarkup(
      React.createElement(AccountsPage, {
        members: [],
        initialSubTab: 'audit',
        onReloadMembers: noop,
        onMerchantsChanged: noop,
        onToast: noop,
      }),
    );
    expect(accountsAuditHtml).toContain('安全审计');

    const sessionsHtml = renderToStaticMarkup(
      React.createElement(UserSessionsCard, {
        onToast: noop,
      }),
    );
    expect(sessionsHtml).toContain('登录设备与活跃会话');

    const modelsTabHtml = renderToStaticMarkup(
      React.createElement(UserModelsAndPlaygroundTab, {
        keys: [],
        exposedModels: ['deepseek-v4.1-flash', 'dall-e-3', 'bge-reranker-v2-m3'],
        publicModelId: 'deepseek-v4.1-flash',
        effectiveCredits: { unitName: '积分', perCny: 100 },
        unitName: '积分',
        isMobile: false,
        onKeyMinted: noop,
        onReloadBase: noop,
        onToast: noop,
      }),
    );
    expect(modelsTabHtml).toContain('可用模型与单价');
  });
});
