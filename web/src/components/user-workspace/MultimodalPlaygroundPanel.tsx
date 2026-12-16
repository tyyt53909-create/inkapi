import {
  KeyRound,
  ListOrdered,
  Plus,
  Square,
  Trash2,
} from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import {
  api,
  formatApiError,
  type ApiKeyView,
  type CatalogModelItem,
  type PlaygroundRerankResultItem,
} from '../../api';
import { SegmentedControl } from '../UiPrimitives';
import {
  PLAYGROUND_MODE_OPTIONS,
  type PlaygroundMode,
} from './PlaygroundArenaPanel';
import { MediaImageStudioPanel } from './MediaImageStudioPanel';

const RERANK_SAMPLE_QUERY = 'Flash Studio 如何防止商家渠道虚报 Token 用量？';
const RERANK_SAMPLE_DOCS = [
  '网关默认按北京时间 00:30–08:30 支持闲时算力五折计费规则。',
  '网关内置 BPE 离线分词审计器，当上游呈报的 Token 偏离平台实测超过容忍阈值时自动触发截断按实测计费并记录可疑审计。',
  '子 Key 支持独立配置每日软限额、总消费硬上限、模型白名单与客户端模型别名映射。',
  '复式微元账本要求每笔调用同时写入买家扣款、商家结算与平台抽成，确保全库金额之和恒等于零。',
];

interface RerankRun {
  id: string;
  model: string;
  query: string;
  documents: string[];
  durationMs: number;
  promptTokens: number;
  estimatedCredits: number | null;
  results: PlaygroundRerankResultItem[];
}

function fmtCredits(val: number): string {
  if (!Number.isFinite(val) || Math.abs(val) < 0.00005) return '0';
  if (val < 0.01) return String(Number(val.toFixed(4)));
  if (val < 100) return String(Math.round(val * 100) / 100);
  return (Math.round(val * 10) / 10).toLocaleString('zh-CN', {
    maximumFractionDigits: 1,
  });
}

export function MultimodalPlaygroundPanel(props: {
  mode: 'images' | 'rerank';
  onModeChange: (mode: PlaygroundMode) => void;
  imageModelIds: string[];
  selectedImageModel: string;
  onSelectImageModel: (id: string) => void;
  rerankModelIds: string[];
  selectedRerankModel: string;
  onSelectRerankModel: (id: string) => void;
  enabledKeys: ApiKeyView[];
  selectedKeyId: string;
  onSelectKeyId: (id: string) => void;
  creatingKey: boolean;
  onQuickMintKey: () => void;
  catalog: CatalogModelItem[];
  unitName: string;
  isMobile: boolean;
  onReloadBase: () => void;
  onViewLedgerForRequest?: (requestId: string) => void;
  onToast: (text: string, tone?: 'success' | 'error' | 'info') => void;
}) {
  const {
    mode,
    imageModelIds,
    selectedImageModel,
    rerankModelIds,
    selectedRerankModel,
    enabledKeys,
    selectedKeyId,
    creatingKey,
    catalog,
    unitName,
    isMobile,
    onToast,
  } = props;

  // Rerank playground state
  const [rerankQuery, setRerankQuery] = useState(RERANK_SAMPLE_QUERY);
  const [rerankDocs, setRerankDocs] = useState<string[]>([...RERANK_SAMPLE_DOCS]);
  const [rerankTopNStr, setRerankTopNStr] = useState('4');
  const [rerankRunning, setRerankRunning] = useState(false);
  const [rerankError, setRerankError] = useState('');
  const [rerankRun, setRerankRun] = useState<RerankRun | null>(null);
  const rerankAbortRef = useRef<AbortController | null>(null);

  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      rerankAbortRef.current?.abort();
    };
  }, []);

  const btnMinH = isMobile ? 44 : 34;

  const handleRunRerank = async () => {
    const query = rerankQuery.trim();
    const model = selectedRerankModel.trim();
    const cleanDocs = rerankDocs.map((d) => d.trim()).filter(Boolean);
    if (!selectedKeyId) {
      onToast('请先选择或创建一把计费子 Key', 'info');
      return;
    }
    if (!model) {
      onToast('请选择或填写重排模型 ID', 'info');
      return;
    }
    if (!query) {
      onToast('请输入检索问题 Query', 'info');
      return;
    }
    if (cleanDocs.length === 0) {
      onToast('请至少填写 1 条候选文档段落', 'info');
      return;
    }

    const parsedTopN = Number(rerankTopNStr.trim());
    const topN =
      rerankTopNStr.trim() !== '' &&
      Number.isInteger(parsedTopN) &&
      parsedTopN >= 1
        ? Math.min(cleanDocs.length, parsedTopN)
        : undefined;

    rerankAbortRef.current?.abort();
    const controller = new AbortController();
    rerankAbortRef.current = controller;
    setRerankRunning(true);
    setRerankError('');
    const startedAt =
      typeof performance !== 'undefined' ? performance.now() : Date.now();

    try {
      const res = await api.playgroundRerank(
        {
          keyId: selectedKeyId,
          model,
          query,
          documents: cleanDocs,
          ...(topN !== undefined ? { topN } : {}),
        },
        controller.signal,
      );
      if (!mountedRef.current) return;
      const now =
        typeof performance !== 'undefined' ? performance.now() : Date.now();
      const durationMs = Math.max(1, Math.round(now - startedAt));
      const rawResults = Array.isArray(res.results) ? res.results : [];
      const sorted = [...rawResults].sort(
        (a, b) => Number(b.relevance_score ?? 0) - Number(a.relevance_score ?? 0),
      );
      const promptTokens =
        Number(res.usage?.prompt_tokens ?? res.usage?.total_tokens ?? 0) || 0;
      const catItem = catalog.find((m) => m.id === model);
      const estCredits = catItem
        ? (promptTokens * catItem.inputPerMCredits) / 1_000_000 +
          (catItem.perRequestCredits ?? 0)
        : null;

      setRerankRun({
        id: `rr_${Date.now().toString(36)}`,
        model,
        query,
        documents: cleanDocs,
        durationMs,
        promptTokens,
        estimatedCredits: estCredits,
        results: sorted,
      });
      props.onReloadBase();
    } catch (err) {
      if ((err as { name?: string })?.name === 'AbortError') return;
      if (!mountedRef.current) return;
      const msg = formatApiError(err, '重排请求失败');
      setRerankError(msg);
      onToast(msg, 'error');
    } finally {
      if (rerankAbortRef.current === controller) {
        rerankAbortRef.current = null;
      }
      if (mountedRef.current) {
        setRerankRunning(false);
      }
    }
  };

  const busy = rerankRunning;
  const hasHistory = mode === 'rerank' && rerankRun !== null;

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
      <div
        className="ws-filter-bar"
        style={{ marginBottom: 0, alignItems: 'center' }}
      >
        <div
          className="flex-inline-wrap"
          style={{ gap: 8, maxWidth: '100%', minWidth: 0 }}
        >
          <div style={{ overflowX: 'auto', maxWidth: '100%' }}>
            <SegmentedControl
              options={PLAYGROUND_MODE_OPTIONS}
              value={mode}
              onChange={(nextMode) => {
                if (nextMode !== mode) {
                  rerankAbortRef.current?.abort();
                  props.onModeChange(nextMode);
                }
              }}
              ariaLabel="试玩模式切换"
            />
          </div>
          {enabledKeys.length === 0 ? (
            <button
              type="button"
              className="btn btn-primary btn-sm"
              style={{ minHeight: btnMinH }}
              onClick={props.onQuickMintKey}
              disabled={creatingKey}
            >
              {creatingKey ? (
                <span className="spinner" />
              ) : (
                <KeyRound size={13} strokeWidth={1.65} />
              )}
              一键创建试玩子 Key
            </button>
          ) : (
            <select
              className="select"
              style={{
                height: btnMinH,
                width: isMobile ? '100%' : 'auto',
                minWidth: 165,
                fontSize: 12.5,
              }}
              value={selectedKeyId}
              onChange={(e) => props.onSelectKeyId(e.target.value)}
              aria-label="选择计费子 Key"
            >
              {enabledKeys.map((k) => (
                <option key={k.id} value={k.id}>
                  {k.name}（{k.keyPrefix}）
                </option>
              ))}
            </select>
          )}
        </div>

        {mode === 'rerank' && (
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            style={{ minHeight: btnMinH }}
            disabled={!hasHistory || busy}
            onClick={() => {
              setRerankRun(null);
              setRerankError('');
            }}
          >
            <Trash2 size={13} strokeWidth={1.65} />
            清空结果
          </button>
        )}
      </div>

      {mode === 'images' ? (
        <MediaImageStudioPanel
          fallbackImageModels={imageModelIds}
          selectedImageModel={selectedImageModel}
          onSelectImageModel={props.onSelectImageModel}
          selectedKeyId={selectedKeyId}
          unitName={unitName}
          isMobile={isMobile}
          onReloadBase={props.onReloadBase}
          onViewLedgerForRequest={props.onViewLedgerForRequest}
          onToast={onToast}
        />
      ) : (
        <>
          <div
            style={{
              display: 'grid',
              gridTemplateColumns: isMobile ? '1fr' : '1.6fr 0.6fr auto',
              gap: 10,
              alignItems: 'end',
            }}
          >
            <div className="form-field" style={{ margin: 0 }}>
              <label className="form-label">检索重排模型</label>
              {rerankModelIds.length > 0 ? (
                <select
                  className="select mono"
                  style={{ height: btnMinH, fontSize: 12.5 }}
                  value={selectedRerankModel}
                  onChange={(e) => props.onSelectRerankModel(e.target.value)}
                  aria-label="选择重排模型"
                >
                  {rerankModelIds.map((m) => (
                    <option key={m} value={m}>
                      {m}
                    </option>
                  ))}
                </select>
              ) : (
                <input
                  className="input mono"
                  style={{ height: btnMinH, fontSize: 12.5 }}
                  value={selectedRerankModel}
                  onChange={(e) => props.onSelectRerankModel(e.target.value)}
                  placeholder="例如 bge-reranker-v2-m3 或 jina-reranker-v2-base-multilingual"
                  aria-label="输入重排模型"
                />
              )}
            </div>

            <div className="form-field" style={{ margin: 0 }}>
              <label className="form-label">返回 Top N（可选）</label>
              <input
                className="input tabular"
                type="number"
                min={1}
                max={50}
                style={{ height: btnMinH, fontSize: 12.5 }}
                value={rerankTopNStr}
                onChange={(e) => setRerankTopNStr(e.target.value)}
                placeholder="留空全部返回"
                aria-label="返回 Top N"
              />
            </div>

            <button
              type="button"
              className="btn btn-secondary"
              style={{ minHeight: btnMinH }}
              onClick={() => {
                setRerankQuery(RERANK_SAMPLE_QUERY);
                setRerankDocs([...RERANK_SAMPLE_DOCS]);
                setRerankTopNStr('4');
              }}
            >
              填入 RAG 示例
            </button>
          </div>

          <div
            style={{
              padding: isMobile ? 12 : 16,
              borderRadius: 'var(--radius-md)',
              border: '1px solid var(--border-soft)',
              background: 'var(--surface)',
              display: 'flex',
              flexDirection: 'column',
              gap: 12,
            }}
          >
            <div className="form-field" style={{ margin: 0 }}>
              <label className="form-label">检索问题 (Query)</label>
              <input
                className="input"
                style={{ background: 'var(--bg)' }}
                value={rerankQuery}
                onChange={(e) => setRerankQuery(e.target.value)}
                placeholder="输入用户提问或检索关键词…"
                aria-label="检索问题 Query"
              />
            </div>

            <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              <div
                className="flex-inline-wrap"
                style={{ justifyContent: 'space-between', gap: 8 }}
              >
                <span className="form-label" style={{ margin: 0 }}>
                  候选文档段落（{rerankDocs.length} 条）
                </span>
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  style={{ minHeight: isMobile ? 40 : 28 }}
                  disabled={rerankDocs.length >= 30}
                  onClick={() => setRerankDocs((prev) => [...prev, ''])}
                >
                  <Plus size={13} strokeWidth={1.8} />
                  添加候选段落
                </button>
              </div>

              {rerankDocs.map((doc, idx) => (
                <div
                  key={idx}
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    gap: 8,
                  }}
                >
                  <span
                    className="pill pill-neutral pill-xs tabular"
                    style={{ flexShrink: 0 }}
                  >
                    #{idx}
                  </span>
                  <input
                    className="input"
                    style={{ background: 'var(--bg)', flex: 1, minWidth: 0 }}
                    value={doc}
                    onChange={(e) =>
                      setRerankDocs((prev) =>
                        prev.map((item, i) => (i === idx ? e.target.value : item)),
                      )
                    }
                    placeholder={`候选段落 #${idx} 内容…`}
                    aria-label={`候选段落 ${idx}`}
                  />
                  {rerankDocs.length > 1 && (
                    <button
                      type="button"
                      className="btn btn-ghost btn-icon"
                      style={{ minHeight: isMobile ? 44 : 32, flexShrink: 0 }}
                      onClick={() =>
                        setRerankDocs((prev) => prev.filter((_, i) => i !== idx))
                      }
                      aria-label={`删除候选段落 ${idx}`}
                    >
                      <Trash2 size={14} strokeWidth={1.65} />
                    </button>
                  )}
                </div>
              ))}
            </div>

            <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
              {rerankRunning ? (
                <button
                  type="button"
                  className="btn btn-secondary"
                  style={{ minHeight: btnMinH }}
                  onClick={() => rerankAbortRef.current?.abort()}
                >
                  <Square size={13} strokeWidth={1.8} />
                  停止
                </button>
              ) : (
                <button
                  type="button"
                  className="btn btn-primary"
                  style={{ minHeight: btnMinH }}
                  disabled={!rerankQuery.trim() || !selectedRerankModel.trim()}
                  onClick={() => void handleRunRerank()}
                >
                  <ListOrdered size={14} strokeWidth={1.65} />
                  开始重排打分
                </button>
              )}
            </div>
          </div>

          {rerankError && <div className="field-error">{rerankError}</div>}

          {rerankRun && (
            <div
              className="tabular"
              style={{
                padding: isMobile ? 12 : 16,
                borderRadius: 'var(--radius-md)',
                border: '1px solid var(--border-soft)',
                background: 'var(--bg)',
                display: 'flex',
                flexDirection: 'column',
                gap: 10,
              }}
            >
              <div
                className="flex-inline-wrap"
                style={{ justifyContent: 'space-between', gap: 8 }}
              >
                <span style={{ fontSize: 13, fontWeight: 600 }}>
                  重排相关性结果（共 {rerankRun.results.length} 条）
                </span>
                <span style={{ fontSize: 12, color: 'var(--meta)' }}>
                  耗时 {rerankRun.durationMs}ms · 输入 {rerankRun.promptTokens}{' '}
                  tok
                  {rerankRun.estimatedCredits !== null &&
                    ` · 约 ${fmtCredits(rerankRun.estimatedCredits)} ${unitName}`}
                </span>
              </div>

              {rerankRun.results.map((item, rankIdx) => {
                const rawScore = Number(item.relevance_score ?? 0);
                const barPct = Math.max(
                  2,
                  Math.min(100, Math.round(rawScore * 100)),
                );
                const docText =
                  rerankRun.documents[item.index] ?? `段落 #${item.index}`;

                return (
                  <div
                    key={`${item.index}-${rankIdx}`}
                    style={{
                      padding: '10px 12px',
                      borderRadius: 10,
                      border:
                        rankIdx === 0
                          ? '1px solid rgba(0, 113, 227, 0.35)'
                          : '1px solid var(--border-soft)',
                      background:
                        rankIdx === 0
                          ? 'rgba(0, 113, 227, 0.04)'
                          : 'var(--surface)',
                      display: 'flex',
                      flexDirection: 'column',
                      gap: 6,
                    }}
                  >
                    <div
                      className="flex-inline-wrap"
                      style={{ justifyContent: 'space-between', gap: 8 }}
                    >
                      <div className="flex-inline-wrap" style={{ gap: 6 }}>
                        <span
                          className={`pill pill-xs ${
                            rankIdx === 0 ? 'pill-accent' : 'pill-neutral'
                          }`}
                        >
                          Top {rankIdx + 1}
                        </span>
                        <span style={{ fontSize: 12, color: 'var(--meta)' }}>
                          原序号 #{item.index}
                        </span>
                      </div>
                      <span
                        style={{
                          fontSize: 13,
                          fontWeight: 600,
                          color: rankIdx === 0 ? 'var(--accent)' : 'var(--fg)',
                        }}
                      >
                        得分 {rawScore.toFixed(4)}
                      </span>
                    </div>

                    <div
                      style={{
                        height: 5,
                        borderRadius: 999,
                        background: 'rgba(0, 0, 0, 0.06)',
                        overflow: 'hidden',
                      }}
                    >
                      <div
                        style={{
                          width: `${barPct}%`,
                          height: '100%',
                          borderRadius: 999,
                          background:
                            rankIdx === 0
                              ? 'var(--accent)'
                              : 'rgba(29, 29, 31, 0.45)',
                        }}
                      />
                    </div>

                    <div
                      style={{
                        fontSize: 13,
                        color: 'var(--fg)',
                        lineHeight: 1.5,
                      }}
                    >
                      {docText}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </>
      )}
    </div>
  );
}
