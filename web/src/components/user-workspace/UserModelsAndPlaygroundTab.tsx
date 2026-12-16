import {
  Boxes,
  Check,
  Columns2,
  Copy,
  RefreshCw,
  Search,
  Sparkles,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  api,
  formatApiError,
  type ApiKeyView,
  type CatalogModelItem,
  type ChannelProtocol,
  type ChannelSourceType,
  type CreditsSettings,
} from '../../api';
import { PROTOCOL_LABEL, formatCny } from '../../utils/format';
import { SegmentedControl } from '../UiPrimitives';
import {
  AudioPlaygroundPanel,
  type AudioSubMode,
} from './AudioPlaygroundPanel';
import { MultimodalPlaygroundPanel } from './MultimodalPlaygroundPanel';
import {
  PlaygroundArenaPanel,
  type PlaygroundMode,
} from './PlaygroundArenaPanel';

type SubView = 'catalog' | 'playground';

const SUB_VIEW_OPTIONS: Array<{ value: SubView; label: string }> = [
  { value: 'catalog', label: '可用模型与单价' },
  { value: 'playground', label: '在线流式试玩' },
];

const SOURCE_FILTERS: Array<{ value: '' | ChannelSourceType; label: string }> = [
  { value: '', label: '全部' },
  { value: 'official_payg', label: '官方按量' },
  { value: 'self_hosted', label: '自部署' },
  { value: 'subscription_relay', label: '订阅转发' },
];

const SOURCE_META: Record<
  ChannelSourceType,
  { label: string; tone: 'accent' | 'success' | 'warn' }
> = {
  official_payg: { label: '官方按量', tone: 'accent' },
  self_hosted: { label: '自部署', tone: 'success' },
  subscription_relay: { label: '订阅转发', tone: 'warn' },
};

const NON_CHAT_PROTOCOLS = new Set<ChannelProtocol>([
  'openai-embeddings',
  'openai-rerank',
  'openai-images',
  'openai-audio-speech',
  'openai-audio-transcriptions',
]);

export function isNonChatCatalogItem(
  item: Pick<CatalogModelItem, 'protocols'>,
): boolean {
  return (
    item.protocols.length > 0 &&
    item.protocols.every((p) => NON_CHAT_PROTOCOLS.has(p))
  );
}

export function filterPlaygroundChatModelIds(
  catalog: readonly CatalogModelItem[],
  exposedModels: readonly string[],
  publicModelId: string,
): string[] {
  const nonChatIds = new Set(
    catalog.filter((m) => isNonChatCatalogItem(m)).map((m) => m.id),
  );
  const fromCat = catalog
    .filter((m) => !nonChatIds.has(m.id))
    .map((m) => m.id);
  const nonChatFilteredExposed = exposedModels.filter(
    (id) => !nonChatIds.has(id),
  );
  const fallbackPublic =
    publicModelId && !nonChatIds.has(publicModelId) ? [publicModelId] : [];
  return Array.from(
    new Set(
      [...fromCat, ...nonChatFilteredExposed, ...fallbackPublic].filter(
        Boolean,
      ),
    ),
  );
}

function fmtNum(val: number): string {
  if (!Number.isFinite(val) || Math.abs(val) < 0.00005) return '0';
  if (val < 0.01) return String(Number(val.toFixed(4)));
  if (val < 100) return String(Math.round(val * 100) / 100);
  return (Math.round(val * 10) / 10).toLocaleString('zh-CN', {
    maximumFractionDigits: 1,
  });
}

function trimMultiplier(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return '1.0';
  return value.toFixed(2).replace(/0$/, '');
}

export function UserModelsAndPlaygroundTab(props: {
  keys: ApiKeyView[];
  exposedModels: string[];
  publicModelId: string;
  effectiveCredits: CreditsSettings;
  unitName: string;
  isMobile: boolean;
  onKeyMinted: (minted: { name: string; plaintext: string }) => void;
  onReloadBase: () => void;
  onViewLedgerForRequest?: (requestId: string) => void;
  onToast: (text: string, tone?: 'success' | 'error' | 'info') => void;
}) {
  const { keys, exposedModels, publicModelId, unitName, isMobile, onToast } =
    props;
  const [subView, setSubView] = useState<SubView>('catalog');
  const [playgroundMode, setPlaygroundMode] =
    useState<PlaygroundMode>('single');
  const [catalog, setCatalog] = useState<CatalogModelItem[]>([]);
  const [catalogLoading, setCatalogLoading] = useState(true);
  const [searchQuery, setSearchQuery] = useState('');
  const [sourceFilter, setSourceFilter] = useState<'' | ChannelSourceType>('');
  const [copiedModelId, setCopiedModelId] = useState<string | null>(null);

  const [selectedModel, setSelectedModel] = useState(publicModelId);
  const [compareModelB, setCompareModelB] = useState('');
  const [selectedImageModel, setSelectedImageModel] = useState('');
  const [selectedRerankModel, setSelectedRerankModel] = useState('');
  const [selectedSpeechModel, setSelectedSpeechModel] = useState('');
  const [selectedAsrModel, setSelectedAsrModel] = useState('');
  const [audioSubMode, setAudioSubMode] = useState<AudioSubMode>('tts');
  const [selectedKeyId, setSelectedKeyId] = useState('');
  const [creatingKey, setCreatingKey] = useState(false);
  const mountedRef = useRef(true);

  const loadCatalog = useCallback(async () => {
    setCatalogLoading(true);
    try {
      const res = await api.getMyModelsCatalog();
      if (!mountedRef.current) return;
      setCatalog(res.models ?? []);
    } catch (err) {
      if (!mountedRef.current) return;
      onToast(formatApiError(err, '加载模型目录失败'), 'error');
    } finally {
      if (mountedRef.current) {
        setCatalogLoading(false);
      }
    }
  }, [onToast]);

  useEffect(() => {
    void loadCatalog();
  }, [loadCatalog, exposedModels.length]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const enabledKeys = useMemo(() => keys.filter((k) => k.enabled), [keys]);
  useEffect(() => {
    if (
      enabledKeys.length > 0 &&
      !enabledKeys.some((k) => k.id === selectedKeyId)
    ) {
      setSelectedKeyId(enabledKeys[0]!.id);
    }
  }, [enabledKeys, selectedKeyId]);

  const chatModelIds = useMemo(
    () => filterPlaygroundChatModelIds(catalog, exposedModels, publicModelId),
    [catalog, exposedModels, publicModelId],
  );

  const imageModelIds = useMemo(() => {
    const dedicated = catalog
      .filter((m) => isNonChatCatalogItem(m) && m.protocols.includes('openai-images'))
      .map((m) => m.id);
    const others = catalog
      .filter((m) => !isNonChatCatalogItem(m) && m.protocols.includes('openai-images'))
      .map((m) => m.id);
    return Array.from(new Set([...dedicated, ...others]));
  }, [catalog]);

  const rerankModelIds = useMemo(() => {
    const dedicated = catalog
      .filter((m) => isNonChatCatalogItem(m) && m.protocols.includes('openai-rerank'))
      .map((m) => m.id);
    const others = catalog
      .filter((m) => !isNonChatCatalogItem(m) && m.protocols.includes('openai-rerank'))
      .map((m) => m.id);
    return Array.from(new Set([...dedicated, ...others]));
  }, [catalog]);

  const speechModelIds = useMemo(() => {
    const dedicated = catalog
      .filter(
        (m) =>
          isNonChatCatalogItem(m) &&
          m.protocols.includes('openai-audio-speech'),
      )
      .map((m) => m.id);
    const others = catalog
      .filter(
        (m) =>
          !isNonChatCatalogItem(m) &&
          m.protocols.includes('openai-audio-speech'),
      )
      .map((m) => m.id);
    return Array.from(new Set([...dedicated, ...others]));
  }, [catalog]);

  const asrModelIds = useMemo(() => {
    const dedicated = catalog
      .filter(
        (m) =>
          isNonChatCatalogItem(m) &&
          m.protocols.includes('openai-audio-transcriptions'),
      )
      .map((m) => m.id);
    const others = catalog
      .filter(
        (m) =>
          !isNonChatCatalogItem(m) &&
          m.protocols.includes('openai-audio-transcriptions'),
      )
      .map((m) => m.id);
    return Array.from(new Set([...dedicated, ...others]));
  }, [catalog]);

  useEffect(() => {
    if (
      imageModelIds.length > 0 &&
      !imageModelIds.includes(selectedImageModel)
    ) {
      setSelectedImageModel(imageModelIds[0]!);
    }
  }, [imageModelIds, selectedImageModel]);

  useEffect(() => {
    if (
      rerankModelIds.length > 0 &&
      !rerankModelIds.includes(selectedRerankModel)
    ) {
      setSelectedRerankModel(rerankModelIds[0]!);
    }
  }, [rerankModelIds, selectedRerankModel]);

  useEffect(() => {
    if (
      speechModelIds.length > 0 &&
      !speechModelIds.includes(selectedSpeechModel)
    ) {
      setSelectedSpeechModel(speechModelIds[0]!);
    }
  }, [speechModelIds, selectedSpeechModel]);

  useEffect(() => {
    if (asrModelIds.length > 0 && !asrModelIds.includes(selectedAsrModel)) {
      setSelectedAsrModel(asrModelIds[0]!);
    }
  }, [asrModelIds, selectedAsrModel]);

  useEffect(() => {
    if (chatModelIds.length > 0 && !chatModelIds.includes(selectedModel)) {
      setSelectedModel(chatModelIds[0]!);
    }
  }, [chatModelIds, selectedModel]);

  useEffect(() => {
    if (chatModelIds.length === 0) return;
    if (!compareModelB || !chatModelIds.includes(compareModelB)) {
      const second =
        chatModelIds.find((m) => m !== selectedModel) ?? chatModelIds[0]!;
      setCompareModelB(second);
    }
  }, [chatModelIds, compareModelB, selectedModel]);

  const filteredCatalog = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return catalog.filter((item) => {
      if (sourceFilter && !item.sourceTypes.includes(sourceFilter)) {
        return false;
      }
      return (
        !q ||
        item.id.toLowerCase().includes(q) ||
        item.label.toLowerCase().includes(q)
      );
    });
  }, [catalog, searchQuery, sourceFilter]);

  const copyModel = async (id: string) => {
    try {
      await navigator.clipboard.writeText(id);
      setCopiedModelId(id);
      onToast(`已复制模型名 ${id}`, 'success');
      window.setTimeout(
        () => setCopiedModelId((curr) => (curr === id ? null : curr)),
        1600,
      );
    } catch {
      onToast('复制失败', 'error');
    }
  };

  const handleQuickMintKey = async () => {
    if (creatingKey) return;
    setCreatingKey(true);
    try {
      const res = await api.createMyKey({ name: '在线试玩 Key' });
      props.onKeyMinted({ name: res.key.name, plaintext: res.plaintextKey });
      setSelectedKeyId(res.key.id);
      props.onReloadBase();
      onToast('已创建试玩子 Key 并自动选中', 'success');
    } catch (err) {
      onToast(formatApiError(err, '创建子 Key 失败'), 'error');
    } finally {
      setCreatingKey(false);
    }
  };

  const btnMinH = isMobile ? 44 : 34;

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 18 }}>
      <div className="page-header" style={{ marginBottom: 0 }}>
        <div>
          <h1 className="page-title">模型与试玩</h1>
          <p className="page-subtitle">按账号实时可见的单价与来源，直接在线试玩</p>
        </div>
        {subView === 'catalog' && (
          <div className="header-actions">
            {chatModelIds.length >= 2 && (
              <button
                type="button"
                className="btn btn-secondary"
                onClick={() => {
                  setPlaygroundMode('arena');
                  setSubView('playground');
                }}
              >
                <Columns2 size={13} strokeWidth={1.65} />
                双模型对比
              </button>
            )}
            <button
              type="button"
              className="btn btn-secondary"
              onClick={() => void loadCatalog()}
              disabled={catalogLoading}
            >
              <RefreshCw
                size={13}
                strokeWidth={1.65}
                className={catalogLoading ? 'icon-spin' : ''}
              />
              刷新目录
            </button>
          </div>
        )}
      </div>

      <div className={subView === 'catalog' ? 'catalog-panel' : 'playground-panel'}>
        <div
          className="ws-filter-bar"
          style={{
            marginBottom: 16,
            alignItems: 'center',
            justifyContent: 'center',
          }}
        >
          <div className="flex-inline-wrap" style={{ gap: 10 }}>
            <Sparkles size={16} strokeWidth={1.65} color="var(--accent)" />
            <SegmentedControl
              options={SUB_VIEW_OPTIONS}
              value={subView}
              onChange={setSubView}
              ariaLabel="模型与试玩切换"
            />
          </div>
        </div>

        {subView === 'catalog' ? (
          <>
            <div
              style={{
                display: 'flex',
                flexWrap: 'wrap',
                gap: 10,
                alignItems: 'center',
                marginBottom: 14,
              }}
            >
              <div
                className="search-pill"
                style={{ flex: '1 1 200px', maxWidth: 320 }}
              >
                <Search size={14} strokeWidth={1.65} color="var(--meta)" />
                <input
                  className="search-pill-input"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder="搜索模型 ID 或系列…"
                  aria-label="搜索可用模型"
                />
              </div>
              <div
                style={{
                  display: 'flex',
                  gap: 6,
                  overflowX: 'auto',
                  maxWidth: '100%',
                  paddingBottom: 2,
                }}
              >
                {SOURCE_FILTERS.map((sf) => (
                  <button
                    key={sf.value || 'all'}
                    type="button"
                    className={`chip ${sourceFilter === sf.value ? 'selected' : ''}`}
                    style={{ minHeight: isMobile ? 44 : 30, flexShrink: 0 }}
                    onClick={() => setSourceFilter(sf.value)}
                  >
                    {sf.label}
                  </button>
                ))}
              </div>
            </div>

            {catalogLoading && catalog.length === 0 ? (
              <div className="model-grid">
                {[0, 1, 2].map((i) => (
                  <div
                    key={i}
                    className="skeleton"
                    style={{ height: 232, borderRadius: 'var(--radius-book)' }}
                  />
                ))}
              </div>
            ) : filteredCatalog.length === 0 ? (
              <div className="empty-state" style={{ padding: '36px 16px' }}>
                <Boxes size={30} strokeWidth={1.5} color="var(--meta)" />
                <span>暂无匹配的可用模型</span>
              </div>
            ) : (
              <div className="model-grid">
                {filteredCatalog.map((item) => {
                  const isNonChat = isNonChatCatalogItem(item);
                  const perReqCny = item.perRequestCny ?? 0;
                  const perReqCred = item.perRequestCredits ?? 0;
                  const hasTokenPrice =
                    item.inputPerMCredits > 0 ||
                    item.outputPerMCredits > 0 ||
                    item.cacheReadPerMCredits > 0;
                  const perReqOnly = !hasTokenPrice && perReqCred > 0;

                  const priceCells = perReqOnly
                    ? [
                        {
                          label: '每次调用',
                          credits: perReqCred,
                          cny: perReqCny,
                        },
                      ]
                    : [
                        ...(item.inputPerMCredits > 0 || !hasTokenPrice
                          ? [
                              {
                                label: '输入',
                                credits: item.inputPerMCredits,
                                cny: item.inputPerMCny,
                              },
                            ]
                          : []),
                        ...(item.outputPerMCredits > 0
                          ? [
                              {
                                label: '输出',
                                credits: item.outputPerMCredits,
                                cny: item.outputPerMCny,
                              },
                            ]
                          : []),
                        ...(item.cacheReadPerMCredits > 0
                          ? [
                              {
                                label: '缓存读',
                                credits: item.cacheReadPerMCredits,
                                cny: item.cacheReadPerMCny,
                              },
                            ]
                          : []),
                      ];

                  const stats: Array<{ label: string; value: string }> = [];
                  if (item.successRate !== null) {
                    stats.push({
                      label: '24h',
                      value: `${(item.successRate * 100).toFixed(1)}%`,
                    });
                  }
                  if (item.ttftMs !== null) {
                    stats.push({ label: '首字', value: `${item.ttftMs}ms` });
                  }
                  if (item.reputationScore !== null) {
                    stats.push({
                      label: '信誉',
                      value: item.reputationScore.toFixed(1),
                    });
                  }

                  const multiplier =
                    item.minMultiplier === item.maxMultiplier
                      ? `×${trimMultiplier(item.minMultiplier)}`
                      : `×${trimMultiplier(item.minMultiplier)}–${trimMultiplier(item.maxMultiplier)}`;

                  const nonChatKind = item.protocols.includes('openai-images')
                    ? 'images'
                    : item.protocols.includes('openai-rerank')
                      ? 'rerank'
                      : item.protocols.includes('openai-audio-speech')
                        ? 'speech'
                        : item.protocols.includes(
                              'openai-audio-transcriptions',
                            )
                          ? 'asr'
                          : null;

                  const openNonChatPlayground = () => {
                    if (nonChatKind === 'images') {
                      setSelectedImageModel(item.id);
                      setPlaygroundMode('images');
                    } else if (nonChatKind === 'rerank') {
                      setSelectedRerankModel(item.id);
                      setPlaygroundMode('rerank');
                    } else if (nonChatKind === 'speech') {
                      setSelectedSpeechModel(item.id);
                      setAudioSubMode('tts');
                      setPlaygroundMode('audio');
                    } else if (nonChatKind === 'asr') {
                      setSelectedAsrModel(item.id);
                      setAudioSubMode('asr');
                      setPlaygroundMode('audio');
                    }
                    setSubView('playground');
                  };

                  const displayName =
                    item.label && item.label !== item.id ? item.label : item.id;
                  const showIdLine = displayName !== item.id;

                  return (
                    <article key={item.id} className="model-card">
                      <header className="mc-head">
                        <div className="mc-title">
                          <div className="mc-name-row">
                            <h3 className="mc-name">{displayName}</h3>
                            {!showIdLine && (
                              <button
                                type="button"
                                className="mc-copy"
                                onClick={() => void copyModel(item.id)}
                                title="复制模型 ID"
                                aria-label={`复制模型 ID ${item.id}`}
                              >
                                {copiedModelId === item.id ? (
                                  <Check
                                    size={13}
                                    strokeWidth={1.8}
                                    color="var(--success)"
                                  />
                                ) : (
                                  <Copy
                                    size={12}
                                    strokeWidth={1.65}
                                    color="var(--meta)"
                                  />
                                )}
                              </button>
                            )}
                          </div>
                          {showIdLine && (
                            <button
                              type="button"
                              className="mc-id"
                              onClick={() => void copyModel(item.id)}
                              title="点击复制模型 ID"
                            >
                              <span>{item.id}</span>
                              {copiedModelId === item.id ? (
                                <Check
                                  size={12}
                                  strokeWidth={1.8}
                                  color="var(--success)"
                                />
                              ) : (
                                <Copy
                                  size={11}
                                  strokeWidth={1.65}
                                  color="var(--meta)"
                                />
                              )}
                            </button>
                          )}
                        </div>
                        {item.offPeakDiscount && (
                          <span className="mc-offpeak">
                            <i aria-hidden="true" />
                            闲时 5 折
                          </span>
                        )}
                      </header>

                      <div className="mc-rule" aria-hidden="true" />

                      <div className="mc-price tabular">
                        <div className="mc-price-head">
                          <span>
                            {unitName}
                            {perReqOnly ? ' / 次' : ' / 百万 Token'}
                          </span>
                          <span className="mc-mult">
                            倍率 <strong>{multiplier}</strong>
                          </span>
                        </div>
                        <div className="mc-cells">
                          {priceCells.map((cell) => (
                            <div className="mc-cell" key={cell.label}>
                              <span className="mc-cell-label">{cell.label}</span>
                              <span className="mc-cell-val">
                                {fmtNum(cell.credits)}
                              </span>
                              <span className="mc-cell-cny">
                                {formatCny(cell.cny)}
                              </span>
                            </div>
                          ))}
                        </div>
                        {!perReqOnly && perReqCred > 0 && (
                          <div className="mc-price-extra">
                            另 +{fmtNum(perReqCred)} {unitName}/次
                          </div>
                        )}
                      </div>

                      <div className="mc-meta">
                        {item.sourceTypes.map((st) => {
                          const meta = SOURCE_META[st];
                          return (
                            <span
                              key={st}
                              className={`mc-source mc-source-${meta?.tone ?? 'warn'}`}
                            >
                              <i aria-hidden="true" />
                              {meta?.label ?? st}
                            </span>
                          );
                        })}
                        {item.protocols.length > 0 && (
                          <span className="mc-protocols">
                            {item.protocols
                              .map((p) => PROTOCOL_LABEL[p] ?? p)
                              .join(' · ')}
                          </span>
                        )}
                      </div>

                      <div className="mc-rule" aria-hidden="true" />

                      <footer className="mc-foot">
                        {stats.length > 0 && (
                          <div className="mc-stats">
                            {stats.map((s) => (
                              <span key={s.label}>
                                {s.label} <strong>{s.value}</strong>
                              </span>
                            ))}
                          </div>
                        )}
                        <div className="mc-actions">
                          {isNonChat ? (
                            nonChatKind && (
                              <button
                                type="button"
                                className="btn btn-primary btn-sm"
                                style={{ minHeight: btnMinH }}
                                onClick={openNonChatPlayground}
                              >
                                试玩
                              </button>
                            )
                          ) : (
                            <>
                              {chatModelIds.length >= 2 && (
                                <button
                                  type="button"
                                  className="btn btn-ghost btn-sm"
                                  style={{ minHeight: btnMinH }}
                                  onClick={() => {
                                    setSelectedModel(item.id);
                                    const other =
                                      chatModelIds.find(
                                        (m) => m !== item.id,
                                      ) ?? item.id;
                                    setCompareModelB(other);
                                    setPlaygroundMode('arena');
                                    setSubView('playground');
                                  }}
                                >
                                  对比
                                </button>
                              )}
                              <button
                                type="button"
                                className="btn btn-primary btn-sm"
                                style={{ minHeight: btnMinH }}
                                onClick={() => {
                                  setSelectedModel(item.id);
                                  setPlaygroundMode('single');
                                  setSubView('playground');
                                }}
                              >
                                试玩
                              </button>
                            </>
                          )}
                        </div>
                      </footer>
                    </article>
                  );
                })}
              </div>
            )}
          </>
        ) : playgroundMode === 'audio' ? (
          <AudioPlaygroundPanel
            initialSubMode={audioSubMode}
            onSubModeChange={setAudioSubMode}
            onModeChange={setPlaygroundMode}
            speechModelIds={speechModelIds}
            selectedSpeechModel={selectedSpeechModel}
            onSelectSpeechModel={setSelectedSpeechModel}
            asrModelIds={asrModelIds}
            selectedAsrModel={selectedAsrModel}
            onSelectAsrModel={setSelectedAsrModel}
            enabledKeys={enabledKeys}
            selectedKeyId={selectedKeyId}
            onSelectKeyId={setSelectedKeyId}
            creatingKey={creatingKey}
            onQuickMintKey={() => void handleQuickMintKey()}
            catalog={catalog}
            unitName={unitName}
            isMobile={isMobile}
            onReloadBase={props.onReloadBase}
            onToast={onToast}
          />
        ) : playgroundMode === 'images' || playgroundMode === 'rerank' ? (
          <MultimodalPlaygroundPanel
            mode={playgroundMode}
            onModeChange={setPlaygroundMode}
            imageModelIds={imageModelIds}
            selectedImageModel={selectedImageModel}
            onSelectImageModel={setSelectedImageModel}
            rerankModelIds={rerankModelIds}
            selectedRerankModel={selectedRerankModel}
            onSelectRerankModel={setSelectedRerankModel}
            enabledKeys={enabledKeys}
            selectedKeyId={selectedKeyId}
            onSelectKeyId={setSelectedKeyId}
            creatingKey={creatingKey}
            onQuickMintKey={() => void handleQuickMintKey()}
            catalog={catalog}
            unitName={unitName}
            isMobile={isMobile}
            onReloadBase={props.onReloadBase}
            onViewLedgerForRequest={props.onViewLedgerForRequest}
            onToast={onToast}
          />
        ) : (
          <PlaygroundArenaPanel
            mode={playgroundMode}
            onModeChange={setPlaygroundMode}
            chatModelIds={chatModelIds}
            selectedModel={selectedModel}
            onSelectModel={setSelectedModel}
            compareModelB={compareModelB}
            onSelectCompareModelB={setCompareModelB}
            enabledKeys={enabledKeys}
            selectedKeyId={selectedKeyId}
            onSelectKeyId={setSelectedKeyId}
            creatingKey={creatingKey}
            onQuickMintKey={() => void handleQuickMintKey()}
            catalog={catalog}
            unitName={unitName}
            isMobile={isMobile}
            onReloadBase={props.onReloadBase}
            onToast={onToast}
          />
        )}
      </div>
    </div>
  );
}
