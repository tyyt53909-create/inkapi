import {
  AlertTriangle,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Copy,
  Download,
  Fingerprint,
  RefreshCw,
  ShieldAlert,
  Trash2,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  api,
  formatTimeShort,
  type ChannelView,
  type DetectorCatalogInfo,
  type DetectorChallenge,
  type DetectorMode,
  type DetectorRunReport,
  type DetectorVerdict,
} from '../../api';
import { SegmentedControl } from '../UiPrimitives';

const HISTORY_STORAGE_KEY = 'flash_studio_model_detector_history_v1';
const MAX_HISTORY_ITEMS = 10;

const DETECTOR_MODES: Array<{
  id: DetectorMode;
  title: string;
  badge: string;
  desc: string;
  requests: number;
}> = [
  {
    id: 'standard',
    title: '标准检测',
    badge: '推荐 · 2 次',
    desc: '快速核对指纹归属、响应模型字段与吐字速率',
    requests: 2,
  },
  {
    id: 'precise',
    title: '精准核验',
    badge: '3 次 · 校准置信度',
    desc: '3 轮采样解锁校准概率，区分相近版本',
    requests: 3,
  },
  {
    id: 'random_swap',
    title: '查随机掺假',
    badge: '连测两批 · 4 次',
    desc: '连续跑两批比对漂移，专抓按比例随机切便宜模型',
    requests: 4,
  },
  {
    id: 'long_input',
    title: '长输入测指纹',
    badge: '~2.8K 背景 · 2 次',
    desc: '题前拼接真实工程背景，排查输入变长后换模',
    requests: 2,
  },
  {
    id: 'short_vs_long',
    title: '短 vs 长双批对比',
    badge: '先短后长 · 4 次',
    desc: '专抓「短请求真模型、聊长了偷换便宜模型」',
    requests: 4,
  },
];

const PROTOCOL_CHOICES: Array<{
  id: 'openai-chat' | 'openai-responses' | 'anthropic' | 'gemini';
  label: string;
}> = [
  { id: 'openai-chat', label: 'OpenAI Chat' },
  { id: 'anthropic', label: 'Anthropic Messages' },
  { id: 'openai-responses', label: 'OpenAI Responses' },
  { id: 'gemini', label: 'Google Gemini' },
];

const VERDICT_STYLE: Record<
  DetectorVerdict,
  { cls: string; tone: 'success' | 'warn' | 'danger' | 'neutral' }
> = {
  consistent: { cls: 'pill-success', tone: 'success' },
  close: { cls: 'pill-accent', tone: 'warn' },
  mismatch: { cls: 'pill-danger', tone: 'danger' },
  drift: { cls: 'pill-danger', tone: 'danger' },
  inconclusive: { cls: 'pill-neutral', tone: 'neutral' },
};

function loadHistory(): DetectorRunReport[] {
  try {
    const raw = localStorage.getItem(HISTORY_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as DetectorRunReport[]).slice(0, MAX_HISTORY_ITEMS) : [];
  } catch {
    return [];
  }
}

function saveHistory(items: DetectorRunReport[]): void {
  try {
    localStorage.setItem(
      HISTORY_STORAGE_KEY,
      JSON.stringify(items.slice(0, MAX_HISTORY_ITEMS)),
    );
  } catch {
    // Ignore storage quota issues
  }
}

function defaultModelForChannel(ch: ChannelView | undefined): string {
  if (!ch) return '';
  const up = (ch.upstreamModel || '').trim();
  if (up && up !== '*' && !up.includes('*')) return up;
  const mapKeys = Object.keys(ch.modelMap ?? {});
  if (mapKeys.length > 0) return mapKeys[0]!;
  const explicitPattern = (ch.modelPatterns ?? []).find(
    (p) => p.trim() && !p.includes('*'),
  );
  if (explicitPattern) return explicitPattern.trim();
  return '';
}

function defaultProtocolForChannel(
  ch: ChannelView | undefined,
): 'openai-chat' | 'openai-responses' | 'anthropic' | 'gemini' {
  if (!ch) return 'openai-chat';
  if (ch.protocols.includes('openai-chat')) return 'openai-chat';
  if (ch.protocols.includes('anthropic')) return 'anthropic';
  if (ch.protocols.includes('openai-responses')) return 'openai-responses';
  if (ch.protocols.includes('gemini')) return 'gemini';
  return 'openai-chat';
}

export function ModelDetectorPanel(props: {
  channels: ChannelView[];
  initialChannelId?: string | null;
  onToast: (text: string, tone?: 'success' | 'error' | 'info') => void;
}) {
  const [inputMode, setInputMode] = useState<'api' | 'manual'>('api');
  const [targetSource, setTargetSource] = useState<'channel' | 'adhoc'>(
    'channel',
  );

  // Catalog state
  const [catalog, setCatalog] = useState<DetectorCatalogInfo | null>(null);
  const [catalogLoading, setCatalogLoading] = useState(true);
  const [catalogExpanded, setCatalogExpanded] = useState(false);

  // API mode state
  const enabledChannels = useMemo(
    () => props.channels.filter((ch) => ch.enabled),
    [props.channels],
  );
  const [channelId, setChannelId] = useState<string>(
    props.initialChannelId || '',
  );
  const [adHocBaseUrl, setAdHocBaseUrl] = useState('');
  const [adHocApiKey, setAdHocApiKey] = useState('');
  const [protocol, setProtocol] = useState<
    'openai-chat' | 'openai-responses' | 'anthropic' | 'gemini'
  >('openai-chat');
  const [targetModel, setTargetModel] = useState('');
  const [referenceModelId, setReferenceModelId] = useState('');
  const [mode, setMode] = useState<DetectorMode>('standard');

  const [probingModels, setProbingModels] = useState(false);
  const [availableModels, setAvailableModels] = useState<string[]>([]);
  const [modelSearch, setModelSearch] = useState('');

  // Manual mode state
  const [manualCount, setManualCount] = useState<2 | 3>(2);
  const [challenges, setChallenges] = useState<DetectorChallenge[]>([]);
  const [manualReplies, setManualReplies] = useState<string[]>(['', '']);
  const [copiedChallengeId, setCopiedChallengeId] = useState<string | null>(
    null,
  );

  // Execution & report state
  const [running, setRunning] = useState(false);
  const [report, setReport] = useState<DetectorRunReport | null>(null);
  const [samplesOpen, setSamplesOpen] = useState(false);
  const [history, setHistory] = useState<DetectorRunReport[]>(() =>
    loadHistory(),
  );

  // Sync initial channel selection (e.g. jumped from ChannelsPage "测掺水")
  useEffect(() => {
    if (props.initialChannelId) {
      setTargetSource('channel');
      setInputMode('api');
      setChannelId(props.initialChannelId);
      const found = props.channels.find((c) => c.id === props.initialChannelId);
      if (found) {
        const defModel = defaultModelForChannel(found);
        if (defModel) setTargetModel(defModel);
        setProtocol(defaultProtocolForChannel(found));
      }
      setAvailableModels([]);
    }
  }, [props.initialChannelId, props.channels]);

  useEffect(() => {
    if (!channelId && enabledChannels.length > 0) {
      const first = enabledChannels[0]!;
      setChannelId(first.id);
      setTargetModel((prev) => prev || defaultModelForChannel(first));
      setProtocol(defaultProtocolForChannel(first));
    }
  }, [channelId, enabledChannels]);

  useEffect(() => {
    let active = true;
    setCatalogLoading(true);
    void api
      .getDetectorCatalog()
      .then((res) => {
        if (active) setCatalog(res);
      })
      .catch((err) => {
        if (active) {
          setCatalog({
            ready: false,
            builtAt: null,
            totalModels: 0,
            families: [],
            error: err instanceof Error ? err.message : '加载指纹库失败',
          });
        }
      })
      .finally(() => {
        if (active) setCatalogLoading(false);
      });
    return () => {
      active = false;
    };
  }, []);

  const loadManualChallenges = useCallback(
    async (count: 2 | 3) => {
      try {
        const res = await api.getDetectorChallenges(count);
        setChallenges(res.challenges);
        setManualReplies(res.challenges.map(() => ''));
      } catch (err) {
        props.onToast(
          err instanceof Error ? err.message : '生成指纹提问失败',
          'error',
        );
      }
    },
    [props],
  );

  useEffect(() => {
    if (inputMode === 'manual' && challenges.length !== manualCount) {
      void loadManualChallenges(manualCount);
    }
  }, [inputMode, manualCount, challenges.length, loadManualChallenges]);

  const selectedChannel = useMemo(
    () => props.channels.find((c) => c.id === channelId),
    [props.channels, channelId],
  );

  const handleChannelSelect = (nextId: string) => {
    setChannelId(nextId);
    setAvailableModels([]);
    setModelSearch('');
    const found = props.channels.find((c) => c.id === nextId);
    if (found) {
      const defModel = defaultModelForChannel(found);
      setTargetModel(defModel);
      setProtocol(defaultProtocolForChannel(found));
    }
  };

  const handleFetchModels = async () => {
    let baseUrl = '';
    let apiKey = '';
    let authType: string = 'bearer';
    let authHeaderName = '';
    let sourceType: string | undefined;
    let allowPrivateTarget = false;
    let probeChannelId: string | undefined;

    if (targetSource === 'channel') {
      if (!selectedChannel) {
        props.onToast('请先选择目标渠道', 'error');
        return;
      }
      baseUrl = selectedChannel.baseUrl;
      authType = selectedChannel.authType;
      authHeaderName = selectedChannel.authHeaderName;
      sourceType = selectedChannel.sourceType;
      allowPrivateTarget = Boolean(selectedChannel.allowPrivateTarget);
      probeChannelId = selectedChannel.id;
    } else {
      baseUrl = adHocBaseUrl.trim();
      apiKey = adHocApiKey.trim();
      if (!/^https?:\/\//i.test(baseUrl)) {
        props.onToast('请先输入以 http:// 或 https:// 开头的接口地址', 'error');
        return;
      }
    }

    setProbingModels(true);
    try {
      const res = await api.probeModels({
        ...(probeChannelId ? { channelId: probeChannelId } : {}),
        baseUrl,
        ...(apiKey ? { apiKey } : {}),
        authType,
        authHeaderName,
        ...(sourceType ? { sourceType } : {}),
        ...(allowPrivateTarget ? { allowPrivateTarget: true } : {}),
      });
      if (!res.ok || res.models.length === 0) {
        props.onToast(res.error || '未能拉取到可用模型列表，可手动输入模型 ID', 'info');
        return;
      }
      setAvailableModels(res.models);
      setModelSearch('');
      if (!targetModel.trim()) {
        setTargetModel(res.models[0]!);
      }
      props.onToast(`已拉取 ${res.models.length} 个模型`, 'success');
    } catch (err) {
      props.onToast(
        err instanceof Error ? err.message : '拉取模型列表失败',
        'error',
      );
    } finally {
      setProbingModels(false);
    }
  };

  const pushToHistory = (nextReport: DetectorRunReport) => {
    setHistory((prev) => {
      const updated = [nextReport, ...prev.filter((r) => r.id !== nextReport.id)].slice(
        0,
        MAX_HISTORY_ITEMS,
      );
      saveHistory(updated);
      return updated;
    });
  };

  const handleRunApiDetection = async () => {
    const cleanModel = targetModel.trim();
    if (!cleanModel) {
      props.onToast('请先输入或选择待测模型 ID', 'error');
      return;
    }
    if (targetSource === 'channel' && !channelId) {
      props.onToast('请先选择目标渠道', 'error');
      return;
    }
    if (targetSource === 'adhoc') {
      if (!/^https?:\/\//i.test(adHocBaseUrl.trim())) {
        props.onToast('请输入有效的 http:// 或 https:// 中转地址', 'error');
        return;
      }
      if (!adHocApiKey.trim()) {
        props.onToast('请输入测试用的 API Key', 'error');
        return;
      }
    }

    setRunning(true);
    setSamplesOpen(false);
    try {
      const res = await api.runModelDetector({
        ...(targetSource === 'channel'
          ? { channelId }
          : {
              adHoc: {
                baseUrl: adHocBaseUrl.trim(),
                apiKey: adHocApiKey.trim(),
                protocol,
              },
            }),
        targetModel: cleanModel,
        referenceModelId: referenceModelId.trim() || null,
        protocol,
        mode,
      });
      setReport(res.report);
      setSamplesOpen(res.report.verdict === 'inconclusive');
      pushToHistory(res.report);
      if (targetSource === 'adhoc') {
        setAdHocApiKey('');
      }
      props.onToast(
        `检测完成：${res.report.verdictLabel}`,
        res.report.verdict === 'consistent'
          ? 'success'
          : res.report.verdict === 'mismatch' || res.report.verdict === 'drift'
            ? 'error'
            : 'info',
      );
    } catch (err) {
      props.onToast(
        err instanceof Error ? err.message : '防掺水检测执行失败',
        'error',
      );
    } finally {
      setRunning(false);
    }
  };

  const handleRunManualAnalysis = async () => {
    const cleanModel = targetModel.trim() || '待测模型';
    const outputs = challenges
      .map((ch, idx) => ({
        text: (manualReplies[idx] || '').trim(),
        expectedCount: ch.expected_count,
      }))
      .filter((item) => item.text.length > 0);
    if (outputs.length === 0) {
      props.onToast('请至少粘贴 1 条模型回答', 'error');
      return;
    }

    setRunning(true);
    setSamplesOpen(false);
    try {
      const res = await api.analyzeManualDetector({
        targetModel: cleanModel,
        referenceModelId: referenceModelId.trim() || null,
        outputs,
      });
      setReport(res.report);
      setSamplesOpen(res.report.verdict === 'inconclusive');
      pushToHistory(res.report);
      props.onToast(`指纹比对完成：${res.report.verdictLabel}`, 'success');
    } catch (err) {
      props.onToast(
        err instanceof Error ? err.message : '指纹分析失败',
        'error',
      );
    } finally {
      setRunning(false);
    }
  };

  const handleCopyPrompt = async (ch: DetectorChallenge) => {
    try {
      await navigator.clipboard.writeText(ch.prompt);
      setCopiedChallengeId(ch.id);
      props.onToast('已复制指纹提问', 'success');
      setTimeout(() => setCopiedChallengeId(null), 1600);
    } catch {
      props.onToast('复制失败，请手动选中复制', 'error');
    }
  };

  const handleExportReport = () => {
    if (!report) return;
    const blob = new Blob([JSON.stringify(report, null, 2)], {
      type: 'application/json;charset=utf-8',
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `model-detector-${report.targetModel.replace(/[^a-zA-Z0-9._-]+/g, '_')}-${report.id}.json`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const filteredModels = useMemo(() => {
    const q = modelSearch.trim().toLowerCase();
    const list = q
      ? availableModels.filter((m) => m.toLowerCase().includes(q))
      : availableModels;
    return list.slice(0, 30);
  }, [availableModels, modelSearch]);

  const activeModeMeta =
    DETECTOR_MODES.find((m) => m.id === mode) ?? DETECTOR_MODES[0]!;

  return (
    <div className="detector-shell">
      {/* Compact top status strip */}
      <div className="detector-topbar">
        <div className="flex-inline-wrap" style={{ gap: 10 }}>
          <button
            type="button"
            className="detector-bank-pill tabular"
            onClick={() => setCatalogExpanded((v) => !v)}
          >
            <span
              className={`inline-dot ${catalog?.ready ? 'on' : ''}`.trim()}
            />
            {catalogLoading
              ? '正在加载指纹库…'
              : catalog?.ready
                ? `指纹库就绪 · ${catalog.families.length} 系列 · ${catalog.totalModels} 型号`
                : '指纹库未就绪'}
            {catalogExpanded ? (
              <ChevronDown size={13} strokeWidth={1.8} />
            ) : (
              <ChevronRight size={13} strokeWidth={1.8} />
            )}
          </button>
          {catalog?.builtAt && (
            <span className="detector-muted tabular">
              基准更新 {catalog.builtAt.slice(0, 10)}
            </span>
          )}
        </div>

        <SegmentedControl<'api' | 'manual'>
          value={inputMode}
          onChange={setInputMode}
          ariaLabel="检测方式"
          options={[
            { value: 'api', label: 'API 自动检测' },
            { value: 'manual', label: '手动粘贴比对' },
          ]}
        />
      </div>

      {/* Collapsible supported families catalog */}
      {catalogExpanded && catalog && catalog.families.length > 0 && (
        <div className="card detector-catalog-card">
          <div className="detector-catalog-grid">
            {catalog.families.map((fam) => (
              <div key={fam.id} className="detector-catalog-fam">
                <div className="detector-catalog-fam-head tabular">
                  <strong>{fam.name}</strong>
                  <span>{fam.models.length}</span>
                </div>
                <div className="chip-row" style={{ gap: 4 }}>
                  {fam.models.map((m) => (
                    <button
                      key={m.id}
                      type="button"
                      className={`chip mono ${
                        referenceModelId === m.id ? 'selected' : ''
                      }`}
                      style={{ height: 24, padding: '0 8px', fontSize: 11.5 }}
                      onClick={() => {
                        setReferenceModelId(m.id);
                        if (!targetModel.trim()) setTargetModel(m.id);
                        setCatalogExpanded(false);
                      }}
                    >
                      {m.displayName}
                    </button>
                  ))}
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Main two-column workbench */}
      <div className="detector-grid">
        {/* Left: Config card */}
        <div className="card detector-config-card">
          {inputMode === 'api' ? (
            <>
              <div className="form-field">
                <div className="detector-step-label">
                  <span>01</span>
                  排查模式
                </div>
                <div className="detector-mode-list">
                  {DETECTOR_MODES.map((m) => (
                    <button
                      key={m.id}
                      type="button"
                      className={`detector-mode-item ${mode === m.id ? 'active' : ''}`}
                      onClick={() => setMode(m.id)}
                    >
                      <div className="detector-mode-head">
                        <span className="detector-mode-title">{m.title}</span>
                        <span className="pill pill-neutral pill-xs tabular">
                          {m.badge}
                        </span>
                      </div>
                      <div className="detector-mode-desc">{m.desc}</div>
                    </button>
                  ))}
                </div>
              </div>

              <div className="form-field">
                <div className="form-label-row">
                  <label className="form-label" style={{ margin: 0 }}>
                    <span className="detector-step-index">02</span>
                    检测目标
                  </label>
                  <div className="chip-row" style={{ gap: 4 }}>
                    <button
                      type="button"
                      className={`chip ${targetSource === 'channel' ? 'selected' : ''}`}
                      style={{ height: 24, padding: '0 9px', fontSize: 11.5 }}
                      onClick={() => setTargetSource('channel')}
                    >
                      已配渠道
                    </button>
                    <button
                      type="button"
                      className={`chip ${targetSource === 'adhoc' ? 'selected' : ''}`}
                      style={{ height: 24, padding: '0 9px', fontSize: 11.5 }}
                      onClick={() => setTargetSource('adhoc')}
                    >
                      临时外部中转
                    </button>
                  </div>
                </div>

                {targetSource === 'channel' ? (
                  <select
                    className="select"
                    value={channelId}
                    onChange={(e) => handleChannelSelect(e.target.value)}
                  >
                    {enabledChannels.length === 0 && (
                      <option value="">暂无已启用渠道（可切至临时外部中转）</option>
                    )}
                    {enabledChannels.map((ch) => (
                      <option key={ch.id} value={ch.id}>
                        {ch.name}（{ch.providerLabel || ch.providerPreset}）
                      </option>
                    ))}
                  </select>
                ) : (
                  <div className="detector-adhoc-fields">
                    <input
                      className="input mono"
                      value={adHocBaseUrl}
                      onChange={(e) => setAdHocBaseUrl(e.target.value)}
                      placeholder="https://relay.example.com/v1"
                    />
                    <input
                      className="input mono"
                      type="password"
                      value={adHocApiKey}
                      onChange={(e) => setAdHocApiKey(e.target.value)}
                      placeholder="临时测试 API Key（不落库，测完自动清空）"
                    />
                  </div>
                )}
              </div>

              <div className="form-field">
                <div className="form-label-row">
                  <label className="form-label" style={{ margin: 0 }}>
                    <span className="detector-step-index">03</span>
                    待测模型 ID
                  </label>
                  <button
                    type="button"
                    className="btn btn-secondary"
                    style={{ height: 26, padding: '0 9px', fontSize: 11.5 }}
                    disabled={probingModels}
                    onClick={() => void handleFetchModels()}
                  >
                    {probingModels ? (
                      <span className="spinner" />
                    ) : (
                      <RefreshCw size={12} strokeWidth={1.8} />
                    )}
                    拉取模型
                  </button>
                </div>
                <input
                  className="input mono"
                  value={targetModel}
                  onChange={(e) => setTargetModel(e.target.value)}
                  placeholder="例如：claude-sonnet-4-6 / gpt-5 / deepseek-v4.1-flash"
                />
                {availableModels.length > 0 && (
                  <div className="detector-model-picker">
                    {availableModels.length > 10 && (
                      <input
                        className="input mono"
                        style={{ height: 32, fontSize: 12, marginBottom: 6 }}
                        value={modelSearch}
                        onChange={(e) => setModelSearch(e.target.value)}
                        placeholder={`筛选 ${availableModels.length} 个上游模型…`}
                      />
                    )}
                    <div className="chip-row" style={{ gap: 5 }}>
                      {filteredModels.map((m) => (
                        <button
                          key={m}
                          type="button"
                          className={`chip mono ${targetModel === m ? 'selected' : ''}`}
                          style={{ height: 24, padding: '0 8px', fontSize: 11.5 }}
                          onClick={() => setTargetModel(m)}
                        >
                          {m}
                        </button>
                      ))}
                    </div>
                  </div>
                )}
              </div>

              <div className="detector-step-label">
                <span>04</span>
                对照与协议
              </div>
              <div className="form-grid" style={{ gap: 10 }}>
                <div className="form-field">
                  <label className="form-label">对照参考（可选）</label>
                  <select
                    className="select"
                    value={referenceModelId}
                    onChange={(e) => setReferenceModelId(e.target.value)}
                  >
                    <option value="">按待测模型名自动匹配</option>
                    {(catalog?.families ?? []).map((fam) => (
                      <optgroup key={fam.id} label={fam.name}>
                        {fam.models.map((m) => (
                          <option key={m.id} value={m.id}>
                            {m.displayName}
                          </option>
                        ))}
                      </optgroup>
                    ))}
                  </select>
                </div>

                <div className="form-field">
                  <label className="form-label">接口协议</label>
                  <select
                    className="select"
                    value={protocol}
                    onChange={(e) =>
                      setProtocol(
                        e.target.value as
                          | 'openai-chat'
                          | 'openai-responses'
                          | 'anthropic'
                          | 'gemini',
                      )
                    }
                  >
                    {PROTOCOL_CHOICES.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.label}
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              <button
                type="button"
                className="btn btn-primary"
                style={{ width: '100%', height: 42 }}
                disabled={running}
                onClick={() => void handleRunApiDetection()}
              >
                {running ? (
                  <>
                    <span className="spinner" />
                    正在采样比对（约需 10–35 秒）…
                  </>
                ) : (
                  <>
                    <Fingerprint size={15} strokeWidth={1.9} />
                    开始{activeModeMeta.title}（{activeModeMeta.requests} 次请求）
                  </>
                )}
              </button>
            </>
          ) : (
            <>
              <div className="form-grid" style={{ gap: 10 }}>
                <div className="form-field">
                  <label className="form-label">待测模型名</label>
                  <input
                    className="input mono"
                    value={targetModel}
                    onChange={(e) => setTargetModel(e.target.value)}
                    placeholder="例如：claude-opus-4-6"
                  />
                </div>
                <div className="form-field">
                  <label className="form-label">对照参考（可选）</label>
                  <select
                    className="select"
                    value={referenceModelId}
                    onChange={(e) => setReferenceModelId(e.target.value)}
                  >
                    <option value="">自动匹配</option>
                    {(catalog?.families ?? []).map((fam) => (
                      <optgroup key={fam.id} label={fam.name}>
                        {fam.models.map((m) => (
                          <option key={m.id} value={m.id}>
                            {m.displayName}
                          </option>
                        ))}
                      </optgroup>
                    ))}
                  </select>
                </div>
              </div>

              <div className="form-label-row">
                <div className="chip-row" style={{ gap: 6 }}>
                  <button
                    type="button"
                    className={`chip ${manualCount === 2 ? 'selected' : ''}`}
                    style={{ height: 26, fontSize: 12 }}
                    onClick={() => setManualCount(2)}
                  >
                    2 次提问（标准）
                  </button>
                  <button
                    type="button"
                    className={`chip ${manualCount === 3 ? 'selected' : ''}`}
                    style={{ height: 26, fontSize: 12 }}
                    onClick={() => setManualCount(3)}
                  >
                    3 次提问（精准）
                  </button>
                </div>
                <button
                  type="button"
                  className="btn btn-secondary"
                  style={{ height: 26, padding: '0 9px', fontSize: 11.5 }}
                  onClick={() => void loadManualChallenges(manualCount)}
                >
                  <RefreshCw size={12} strokeWidth={1.8} />
                  换一组题
                </button>
              </div>

              <div className="detector-manual-list">
                {challenges.map((ch, idx) => (
                  <div key={ch.id} className="detector-manual-item">
                    <div className="form-label-row" style={{ marginBottom: 6 }}>
                      <span className="tabular" style={{ fontSize: 12.5, fontWeight: 600 }}>
                        探针 #{idx + 1}（要求 {ch.expected_count} 个数字）
                      </span>
                      <button
                        type="button"
                        className="btn btn-secondary"
                        style={{ height: 24, padding: '0 8px', fontSize: 11.5 }}
                        onClick={() => void handleCopyPrompt(ch)}
                      >
                        {copiedChallengeId === ch.id ? (
                          <Check size={12} strokeWidth={2} />
                        ) : (
                          <Copy size={12} strokeWidth={1.7} />
                        )}
                        {copiedChallengeId === ch.id ? '已复制' : '复制提问'}
                      </button>
                    </div>
                    <textarea
                      className="textarea mono"
                      rows={3}
                      value={manualReplies[idx] || ''}
                      onChange={(e) => {
                        const val = e.target.value;
                        setManualReplies((prev) =>
                          prev.map((item, i) => (i === idx ? val : item)),
                        );
                      }}
                      placeholder="将模型完整数字回答粘贴到这里…"
                    />
                  </div>
                ))}
              </div>

              <button
                type="button"
                className="btn btn-primary"
                style={{ width: '100%', height: 42 }}
                disabled={running}
                onClick={() => void handleRunManualAnalysis()}
              >
                {running ? (
                  <>
                    <span className="spinner" />
                    正在分析指纹…
                  </>
                ) : (
                  <>
                    <Fingerprint size={15} strokeWidth={1.9} />
                    开始指纹比对
                  </>
                )}
              </button>
            </>
          )}
        </div>

        {/* Right: Report panel */}
        <div className="card detector-result-card">
          {!report ? (
            <div className="empty-state" style={{ minHeight: 360 }}>
              <Fingerprint size={36} strokeWidth={1.4} color="var(--meta)" />
              <div style={{ fontWeight: 600, color: 'var(--fg)', fontSize: 15 }}>
                检测结论将显示在这里
              </div>
              <span style={{ maxWidth: 340, textAlign: 'center' }}>
                选择已配渠道或临时外部中转站，按需开启「查随机掺假」或「短 vs 长双批对比」，快速核验是否被换模或降智。
              </span>
            </div>
          ) : (
            <div className="detector-report">
              {/* Verdict header */}
              <div className="detector-verdict-head">
                <div className="flex-inline-wrap" style={{ gap: 8 }}>
                  <span
                    className={`pill ${VERDICT_STYLE[report.verdict].cls}`}
                    style={{ fontWeight: 600 }}
                  >
                    {report.verdict === 'consistent' ? (
                      <CheckCircle2 size={13} strokeWidth={2} />
                    ) : report.verdict === 'mismatch' ||
                      report.verdict === 'drift' ? (
                      <ShieldAlert size={13} strokeWidth={2} />
                    ) : (
                      <AlertTriangle size={13} strokeWidth={2} />
                    )}
                    {report.verdictLabel}
                  </span>
                  <span className="mono" style={{ fontWeight: 600, fontSize: 14 }}>
                    {report.targetModel}
                  </span>
                </div>
                <div className="flex-inline-wrap tabular" style={{ gap: 8 }}>
                  <span className="detector-muted">
                    {report.sourceLabel} · {(report.durationMs / 1000).toFixed(1)}s
                  </span>
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    onClick={handleExportReport}
                  >
                    <Download size={13} strokeWidth={1.7} />
                    导出
                  </button>
                </div>
              </div>

              <p className="detector-verdict-summary">{report.summary}</p>

              {/* Key findings */}
              {report.findings.length > 0 && (
                <ul className="detector-findings">
                  {report.findings.map((f, idx) => (
                    <li key={idx}>{f}</li>
                  ))}
                </ul>
              )}

              {/* Batch cards (side-by-side when 2 batches) */}
              <div
                className={`detector-batches ${
                  report.batches.length >= 2 ? 'two-col' : ''
                }`.trim()}
              >
                {report.batches.map((b) => {
                  const maxScore = Math.max(
                    0.001,
                    ...b.topCandidates.map((c) => Math.abs(c.score)),
                  );
                  return (
                    <div key={b.batchIndex} className="detector-batch-box">
                      <div className="detector-batch-head tabular">
                        <strong>{b.label}</strong>
                        <span className="detector-muted">
                          有效 {b.validSamples}/{b.totalSamples}
                        </span>
                      </div>

                      <div className="detector-batch-pred tabular">
                        <div>
                          <div className="detector-muted" style={{ fontSize: 11.5 }}>
                            指纹 Top-1 归属
                          </div>
                          <div className="mono" style={{ fontWeight: 600, fontSize: 14 }}>
                            {b.predictionName || b.prediction || '未识别'}
                          </div>
                        </div>
                        {b.probability !== null && (
                          <span className="pill pill-accent pill-xs">
                            置信度 {Math.round(b.probability * 100)}%
                          </span>
                        )}
                      </div>

                      <div className="detector-batch-metrics tabular">
                        <span>
                          家族：{b.familyPredictionName || '—'}
                        </span>
                        <span>
                          首字：{b.avgTtftMs !== null ? `${b.avgTtftMs}ms` : '—'}
                        </span>
                        <span>
                          吐字：{b.avgTps !== null ? `${b.avgTps} tok/s` : '—'}
                        </span>
                      </div>

                      {b.echoedModels.length > 0 && (
                        <div className="detector-echo-row mono">
                          回显 model：{b.echoedModels.join(', ')}
                        </div>
                      )}

                      {b.topCandidates.length > 0 && (
                        <div className="detector-cand-list tabular">
                          {b.topCandidates.map((c, idx) => {
                            const barPct =
                              c.probability !== null
                                ? Math.max(4, Math.round(c.probability * 100))
                                : Math.max(
                                    12,
                                    Math.round((Math.abs(c.score) / maxScore) * 100),
                                  );
                            const isRef =
                              Boolean(report.referenceModel) &&
                              c.model === report.referenceModel;
                            return (
                              <div key={c.model} className="detector-cand-row">
                                <div className="detector-cand-label">
                                  <span className="mono">
                                    {idx + 1}. {c.displayName}
                                  </span>
                                  {isRef && (
                                    <span className="pill pill-accent pill-xs">
                                      对照
                                    </span>
                                  )}
                                  <span className="detector-muted" style={{ marginLeft: 'auto' }}>
                                    {c.probability !== null
                                      ? `${(c.probability * 100).toFixed(1)}%`
                                      : c.score.toFixed(2)}
                                  </span>
                                </div>
                                <div className="quota-meter-track" aria-hidden="true">
                                  <div
                                    className="quota-meter-fill"
                                    style={{
                                      width: `${Math.min(100, barPct)}%`,
                                      opacity: idx === 0 ? 1 : 0.45,
                                    }}
                                  />
                                </div>
                              </div>
                            );
                          })}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>

              {/* Expandable sample telemetry */}
              <div>
                <button
                  type="button"
                  className="collapse-trigger"
                  onClick={() => setSamplesOpen((v) => !v)}
                >
                  {samplesOpen ? (
                    <ChevronDown size={14} strokeWidth={1.8} />
                  ) : (
                    <ChevronRight size={14} strokeWidth={1.8} />
                  )}
                  逐次采样明细（{report.samples.length} 次）
                </button>
                {samplesOpen && (
                  <div className="quota-key-list tabular" style={{ marginTop: 8 }}>
                    {report.samples.map((s) => (
                      <div
                        key={`${s.batchIndex}-${s.sampleIndex}-${s.challengeId}`}
                        className={`quota-key-row ${s.state === 'failed' ? 'is-depleted' : ''}`.trim()}
                      >
                        <span className="mono">
                          B{s.batchIndex + 1}#{s.sampleIndex + 1} ·{' '}
                          {s.variant === 'long' ? '长背景' : '常规'} ·{' '}
                          {s.parsedCount}/{s.expectedCount} 数
                        </span>
                        <span>
                          {s.error
                            ? s.error
                            : `${s.ttftMs ?? '—'}ms 首字 · ${s.tps ?? '—'} tok/s${
                                s.responseModel ? ` · ${s.responseModel}` : ''
                              }`}
                        </span>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              <div className="detector-footnote">
                指纹内核与基准库基于 MIT 开源项目 lmfpd-sdk / lm-detector；检测反映行为分布相似度，仅供参考，相近型号可结合「抽检报告」P1 编程暗访复核。
              </div>
            </div>
          )}
        </div>
      </div>

      {/* Local detection history */}
      {history.length > 0 && (
        <div className="card detector-history-card">
          <div className="section-header" style={{ marginBottom: 10 }}>
            <h2 className="section-title" style={{ fontSize: 14 }}>
              本地检测记录（最近 {history.length} 条）
            </h2>
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={() => {
                setHistory([]);
                saveHistory([]);
              }}
            >
              <Trash2 size={13} strokeWidth={1.7} />
              清空记录
            </button>
          </div>
          <div className="detector-history-list tabular">
            {history.map((item) => (
              <button
                key={item.id}
                type="button"
                className={`detector-history-row ${report?.id === item.id ? 'active' : ''}`}
                onClick={() => {
                  setReport(item);
                  setSamplesOpen(false);
                }}
              >
                <span className={`pill pill-xs ${VERDICT_STYLE[item.verdict].cls}`}>
                  {item.verdictLabel}
                </span>
                <span className="mono" style={{ fontWeight: 600 }}>
                  {item.targetModel}
                </span>
                <span className="detector-muted">{item.sourceLabel}</span>
                <span className="detector-muted" style={{ marginLeft: 'auto' }}>
                  {formatTimeShort(item.createdAt)}
                </span>
              </button>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
