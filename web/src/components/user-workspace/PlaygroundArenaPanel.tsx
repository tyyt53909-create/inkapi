import {
  ArrowUp,
  Check,
  ChevronDown,
  ChevronRight,
  Columns2,
  KeyRound,
  SlidersHorizontal,
  Sparkles,
  Square,
  Trash2,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { loadUserPreferences } from '../../utils/preferences';
import {
  api,
  formatApiError,
  type ApiKeyView,
  type CatalogModelItem,
  type PlaygroundChatUsage,
} from '../../api';

export type PlaygroundMode =
  | 'single'
  | 'arena'
  | 'images'
  | 'rerank'
  | 'audio';

interface ChatTurn {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  reasoningContent?: string;
  reasoningOpen?: boolean;
  streaming?: boolean;
  error?: string;
  ttftMs?: number | null;
  tokensPerSec?: number | null;
  usage?: PlaygroundChatUsage | null;
  estimatedCredits?: number | null;
  startedAt?: number;
  durationMs?: number;
}

interface ArenaComparisonRound {
  id: string;
  prompt: string;
  leftModel: string;
  rightModel: string;
  left: ChatTurn;
  right: ChatTurn;
}

export const PLAYGROUND_MODE_OPTIONS: Array<{
  value: PlaygroundMode;
  label: string;
}> = [
  { value: 'single', label: '单模型对话' },
  { value: 'arena', label: '双模型对比' },
  { value: 'images', label: '文生图试玩' },
  { value: 'rerank', label: '重排打分' },
  { value: 'audio', label: '语音试玩' },
];

const PLAYGROUND_MODE_DESC: Record<PlaygroundMode, string> = {
  single: '单模型流式对话',
  arena: '同题并发对比两个模型',
  images: '图像生成试玩',
  rerank: '检索重排打分',
  audio: '语音合成 / 转写',
};

const STARTER_PROMPTS = [
  '用两句话解释复式零和账本为什么不会算错钱',
  '写一个带超时控制的 TypeScript 重试工具函数',
  '对比 vLLM 与 Ollama 在本地部署时的核心差异',
];

const SOURCE_LABEL: Record<string, string> = {
  official_payg: '官方按量',
  self_hosted: '自部署',
  subscription_relay: '订阅转发',
};

function fmtCredits(val: number): string {
  if (!Number.isFinite(val) || Math.abs(val) < 0.00005) return '0';
  if (val < 0.01) return String(Number(val.toFixed(4)));
  if (val < 100) return String(Math.round(val * 100) / 100);
  return (Math.round(val * 10) / 10).toLocaleString('zh-CN', {
    maximumFractionDigits: 1,
  });
}

function formatReasoningDuration(ms: number | undefined): string {
  if (!ms || ms < 0) return '';
  const seconds = Math.max(1, Math.round(ms / 1000));
  if (seconds < 60) return `${seconds} 秒`;
  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  return `${minutes} 分 ${rest} 秒`;
}

function splitReasoningSteps(content: string): string[] {
  const normalized = content.replace(/\r\n/g, '\n').trim();
  if (!normalized) return [];
  const lines = normalized
    .split(/\n+/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (lines.length > 1) return lines.slice(0, 10);
  const sentences =
    normalized.match(/[^。！？；.!?]+[。！？；.!?]?/g)?.map((s) => s.trim()) ??
    [normalized];
  const chunks: string[] = [];
  let current = '';
  for (const sentence of sentences) {
    if (!sentence) continue;
    if (current && current.length + sentence.length > 96) {
      chunks.push(current);
      current = sentence;
    } else {
      current += sentence;
    }
  }
  if (current) chunks.push(current);
  return chunks.slice(0, 8);
}

function ReasoningTrace(props: {
  content: string;
  streaming?: boolean;
  open: boolean;
  durationMs?: number;
  onToggle: () => void;
}) {
  const steps = useMemo(
    () => splitReasoningSteps(props.content),
    [props.content],
  );
  const [expanded, setExpanded] = useState<Record<number, boolean>>({});
  if (!props.content && !props.streaming) return null;
  const duration = formatReasoningDuration(props.durationMs);
  const label = props.streaming
    ? '正在思考…'
    : duration
      ? `已处理 · 用时 ${duration}`
      : '已处理';
  return (
    <div className="reasoning-trace">
      <button
        type="button"
        className="reasoning-trace-head"
        onClick={props.onToggle}
        aria-expanded={props.open}
      >
        <span
          className={`reasoning-trace-dot${props.streaming ? ' is-live' : ''}`}
          aria-hidden="true"
        />
        <span>{label}</span>
        {props.open ? (
          <ChevronDown size={13} strokeWidth={1.7} />
        ) : (
          <ChevronRight size={13} strokeWidth={1.7} />
        )}
      </button>
      {props.open && steps.length > 0 && (
        <div className="reasoning-steps">
          {steps.map((step, index) => {
            const isExpanded = Boolean(expanded[index]);
            const title =
              step.length > 52 ? `${step.slice(0, 52).trim()}…` : step;
            return (
              <div className="reasoning-step" key={`${index}-${step.slice(0, 12)}`}>
                <span className="reasoning-step-dot" aria-hidden="true" />
                <div className="reasoning-step-body">
                  <button
                    type="button"
                    className="reasoning-step-title"
                    onClick={() =>
                      setExpanded((prev) => ({
                        ...prev,
                        [index]: !prev[index],
                      }))
                    }
                    aria-expanded={isExpanded}
                  >
                    <span>{title}</span>
                    {isExpanded ? (
                      <ChevronDown size={12} strokeWidth={1.7} />
                    ) : (
                      <ChevronRight size={12} strokeWidth={1.7} />
                    )}
                  </button>
                  {isExpanded && (
                    <div className="reasoning-step-text">{step}</div>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

export function PlaygroundArenaPanel(props: {
  mode: PlaygroundMode;
  onModeChange: (mode: PlaygroundMode) => void;
  chatModelIds: string[];
  selectedModel: string;
  onSelectModel: (id: string) => void;
  compareModelB: string;
  onSelectCompareModelB: (id: string) => void;
  enabledKeys: ApiKeyView[];
  selectedKeyId: string;
  onSelectKeyId: (id: string) => void;
  creatingKey: boolean;
  onQuickMintKey: () => void;
  catalog: CatalogModelItem[];
  unitName: string;
  isMobile: boolean;
  onReloadBase: () => void;
  onToast: (text: string, tone?: 'success' | 'error' | 'info') => void;
}) {
  const {
    mode,
    chatModelIds,
    selectedModel,
    compareModelB,
    enabledKeys,
    selectedKeyId,
    creatingKey,
    catalog,
    unitName,
    isMobile,
    onToast,
  } = props;

  const [paramsOpen, setParamsOpen] = useState(false);
  const [modePickerOpen, setModePickerOpen] = useState(false);
  const modePickerRef = useRef<HTMLDivElement | null>(null);
  const [systemPrompt, setSystemPrompt] = useState('');
  const [temperatureStr, setTemperatureStr] = useState(
    () => loadUserPreferences().defaultTemperature,
  );
  const [maxTokensStr, setMaxTokensStr] = useState(
    () => loadUserPreferences().defaultMaxTokens,
  );
  const showUsageFooter = useMemo(
    () => loadUserPreferences().showUsageFooter,
    [],
  );
  const [inputDraft, setInputDraft] = useState('');

  // Single-model state
  const [turns, setTurns] = useState<ChatTurn[]>([]);
  const [singleStreaming, setSingleStreaming] = useState(false);
  const singleAbortRef = useRef<AbortController | null>(null);
  const singleViewportRef = useRef<HTMLDivElement | null>(null);

  // Dual-model Arena state
  const [arenaRounds, setArenaRounds] = useState<ArenaComparisonRound[]>([]);
  const [leftStreaming, setLeftStreaming] = useState(false);
  const [rightStreaming, setRightStreaming] = useState(false);
  const leftAbortRef = useRef<AbortController | null>(null);
  const rightAbortRef = useRef<AbortController | null>(null);
  const mountedRef = useRef(true);
  const prefAppliedRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      singleAbortRef.current?.abort();
      leftAbortRef.current?.abort();
      rightAbortRef.current?.abort();
    };
  }, []);

  useEffect(() => {
    if (prefAppliedRef.current || chatModelIds.length === 0) return;
    prefAppliedRef.current = true;
    const pref = loadUserPreferences().defaultModel;
    if (pref && chatModelIds.includes(pref)) {
      props.onSelectModel(pref);
    }
  }, [chatModelIds, props.onSelectModel]);

  useEffect(() => {
    if (!modePickerOpen) return;
    const onPointerDown = (event: MouseEvent) => {
      if (!modePickerRef.current?.contains(event.target as Node)) {
        setModePickerOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setModePickerOpen(false);
    };
    document.addEventListener('mousedown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [modePickerOpen]);

  const estimateTurnCredits = useCallback(
    (modelId: string, usage: PlaygroundChatUsage | null) => {
      if (!usage) return null;
      const item = catalog.find((m) => m.id === modelId);
      if (!item) return null;
      const cacheRead = Math.min(usage.inputTokens, usage.cacheReadTokens);
      const regularInput = Math.max(0, usage.inputTokens - cacheRead);
      const tokenPart =
        (regularInput * item.inputPerMCredits +
          cacheRead * item.cacheReadPerMCredits +
          usage.outputTokens * item.outputPerMCredits) /
        1_000_000;
      return tokenPart + (item.perRequestCredits ?? 0);
    },
    [catalog],
  );

  const resolveSamplingParams = () => {
    const tempVal = Number(temperatureStr);
    const temperature =
      temperatureStr.trim() !== '' &&
      Number.isFinite(tempVal) &&
      tempVal >= 0 &&
      tempVal <= 2
        ? tempVal
        : undefined;
    const maxTokVal = Number(maxTokensStr);
    const maxTokens =
      maxTokensStr.trim() !== '' &&
      Number.isInteger(maxTokVal) &&
      maxTokVal >= 1 &&
      maxTokVal <= 32768
        ? maxTokVal
        : undefined;
    return { temperature, maxTokens };
  };

  const anyStreaming = singleStreaming || leftStreaming || rightStreaming;

  const sendSinglePrompt = async (overrideText?: string) => {
    const text = (overrideText ?? inputDraft).trim();
    if (!text || singleStreaming) return;
    if (!selectedKeyId) {
      onToast('请先选择或一键创建试玩子 Key', 'info');
      return;
    }

    const { temperature, maxTokens } = resolveSamplingParams();
    const history = turns
      .filter((t) => !t.error && t.content.trim())
      .map((t) => ({ role: t.role, content: t.content }));
    const reqMessages = [
      ...(systemPrompt.trim()
        ? [{ role: 'system' as const, content: systemPrompt.trim() }]
        : []),
      ...history,
      { role: 'user' as const, content: text },
    ];

    const userTurnId = `u_${Date.now()}`;
    const assistantTurnId = `a_${Date.now() + 1}`;
    if (!overrideText) setInputDraft('');
    setTurns((prev) => [
      ...prev,
      { id: userTurnId, role: 'user', content: text },
      {
        id: assistantTurnId,
        role: 'assistant',
        content: '',
        reasoningContent: '',
        reasoningOpen: true,
        streaming: true,
        startedAt: Date.now(),
      },
    ]);

    const controller = new AbortController();
    singleAbortRef.current = controller;
    setSingleStreaming(true);

    try {
      const result = await api.streamMyPlaygroundChat(
        {
          keyId: selectedKeyId,
          model: selectedModel,
          messages: reqMessages,
          stream: true,
          temperature,
          maxTokens,
        },
        controller.signal,
        {
          onDelta: (delta) => {
            if (!mountedRef.current) return;
            setTurns((prev) =>
              prev.map((t) =>
                t.id === assistantTurnId
                  ? {
                      ...t,
                      content: t.content + (delta.content ?? ''),
                      reasoningContent:
                        (t.reasoningContent ?? '') +
                        (delta.reasoningContent ?? ''),
                    }
                  : t,
              ),
            );
            if (singleViewportRef.current) {
              singleViewportRef.current.scrollTop =
                singleViewportRef.current.scrollHeight;
            }
          },
        },
      );
      if (!mountedRef.current) return;
      const estCredits = estimateTurnCredits(selectedModel, result.usage);
      setTurns((prev) =>
        prev.map((t) =>
          t.id === assistantTurnId
            ? {
                ...t,
                content: result.content,
                reasoningContent: result.reasoningContent,
                reasoningOpen: Boolean(result.reasoningContent),
                streaming: false,
                ttftMs: result.ttftMs,
                tokensPerSec: result.tokensPerSec,
                usage: result.usage,
                estimatedCredits: estCredits,
                durationMs: Date.now() - (t.startedAt ?? Date.now()),
              }
            : t,
        ),
      );
      props.onReloadBase();
    } catch (err) {
      if (!mountedRef.current) return;
      const aborted =
        controller.signal.aborted ||
        (err instanceof Error && err.name === 'AbortError');
      setTurns((prev) =>
        prev.map((t) =>
          t.id === assistantTurnId
            ? {
                ...t,
                streaming: false,
                error: aborted
                  ? t.content
                    ? undefined
                    : '已停止生成'
                  : formatApiError(err, '生成失败'),
              }
            : t,
        ),
      );
    } finally {
      if (singleAbortRef.current === controller) {
        singleAbortRef.current = null;
      }
      if (mountedRef.current) {
        setSingleStreaming(false);
      }
    }
  };

  const sendArenaPrompt = async (overrideText?: string) => {
    const text = (overrideText ?? inputDraft).trim();
    if (!text || leftStreaming || rightStreaming) return;
    if (!selectedKeyId) {
      onToast('请先选择或一键创建试玩子 Key', 'info');
      return;
    }

    const { temperature, maxTokens } = resolveSamplingParams();
    const sysMsg = systemPrompt.trim()
      ? [{ role: 'system' as const, content: systemPrompt.trim() }]
      : [];

    const leftHistory = arenaRounds.flatMap((r) =>
      !r.left.error && r.left.content.trim()
        ? [
            { role: 'user' as const, content: r.prompt },
            { role: 'assistant' as const, content: r.left.content },
          ]
        : [],
    );
    const rightHistory = arenaRounds.flatMap((r) =>
      !r.right.error && r.right.content.trim()
        ? [
            { role: 'user' as const, content: r.prompt },
            { role: 'assistant' as const, content: r.right.content },
          ]
        : [],
    );

    const roundLeftModel = selectedModel;
    const roundRightModel = compareModelB;
    const roundId = `ar_${Date.now()}`;
    if (!overrideText) setInputDraft('');
    setArenaRounds((prev) => [
      ...prev,
      {
        id: roundId,
        prompt: text,
        leftModel: roundLeftModel,
        rightModel: roundRightModel,
        left: {
          id: `${roundId}_l`,
          role: 'assistant',
          content: '',
          reasoningContent: '',
          reasoningOpen: false,
          streaming: true,
          startedAt: Date.now(),
        },
        right: {
          id: `${roundId}_r`,
          role: 'assistant',
          content: '',
          reasoningContent: '',
          reasoningOpen: false,
          streaming: true,
          startedAt: Date.now(),
        },
      },
    ]);

    const runLane = async (
      side: 'left' | 'right',
      modelId: string,
      history: Array<{ role: 'user' | 'assistant'; content: string }>,
    ) => {
      const controller = new AbortController();
      if (side === 'left') {
        leftAbortRef.current = controller;
        setLeftStreaming(true);
      } else {
        rightAbortRef.current = controller;
        setRightStreaming(true);
      }

      try {
        const result = await api.streamMyPlaygroundChat(
          {
            keyId: selectedKeyId,
            model: modelId,
            messages: [
              ...sysMsg,
              ...history,
              { role: 'user' as const, content: text },
            ],
            stream: true,
            temperature,
            maxTokens,
          },
          controller.signal,
          {
            onDelta: (delta) => {
              if (!mountedRef.current) return;
              setArenaRounds((prev) =>
                prev.map((r) =>
                  r.id === roundId
                    ? {
                        ...r,
                        [side]: {
                          ...r[side],
                          content: r[side].content + (delta.content ?? ''),
                          reasoningContent:
                            (r[side].reasoningContent ?? '') +
                            (delta.reasoningContent ?? ''),
                        },
                      }
                    : r,
                ),
              );
            },
          },
        );
        if (!mountedRef.current) return;
        const estCredits = estimateTurnCredits(modelId, result.usage);
        setArenaRounds((prev) =>
          prev.map((r) =>
            r.id === roundId
              ? {
                  ...r,
                  [side]: {
                    ...r[side],
                    content: result.content,
                    reasoningContent: result.reasoningContent,
                    streaming: false,
                    ttftMs: result.ttftMs,
                    tokensPerSec: result.tokensPerSec,
                    usage: result.usage,
                    estimatedCredits: estCredits,
                    durationMs:
                      Date.now() - (r[side].startedAt ?? Date.now()),
                  },
                }
              : r,
          ),
        );
      } catch (err) {
        if (!mountedRef.current) return;
        const aborted =
          controller.signal.aborted ||
          (err instanceof Error && err.name === 'AbortError');
        setArenaRounds((prev) =>
          prev.map((r) =>
            r.id === roundId
              ? {
                  ...r,
                  [side]: {
                    ...r[side],
                    streaming: false,
                    error: aborted
                      ? r[side].content
                        ? undefined
                        : '已停止生成'
                      : formatApiError(err, '生成失败'),
                  },
                }
              : r,
          ),
        );
      } finally {
        if (side === 'left') {
          if (leftAbortRef.current === controller) {
            leftAbortRef.current = null;
          }
          if (mountedRef.current) setLeftStreaming(false);
        } else {
          if (rightAbortRef.current === controller) {
            rightAbortRef.current = null;
          }
          if (mountedRef.current) setRightStreaming(false);
        }
      }
    };

    await Promise.allSettled([
      runLane('left', roundLeftModel, leftHistory),
      runLane('right', roundRightModel, rightHistory),
    ]);
    if (mountedRef.current) {
      props.onReloadBase();
    }
  };

  const handleSubmit = (overrideText?: string) => {
    if (mode === 'arena') {
      void sendArenaPrompt(overrideText);
    } else {
      void sendSinglePrompt(overrideText);
    }
  };

  const stopAll = () => {
    singleAbortRef.current?.abort();
    leftAbortRef.current?.abort();
    rightAbortRef.current?.abort();
  };

  const clearCurrent = () => {
    if (mode === 'arena') {
      setArenaRounds([]);
    } else {
      setTurns([]);
    }
  };

  const btnMinH = isMobile ? 44 : 34;
  const hasHistory = mode === 'arena' ? arenaRounds.length > 0 : turns.length > 0;

  const renderTurnFooter = (turn: ChatTurn, isFasterBadge?: boolean) => {
    if (!showUsageFooter) return null;
    if (turn.streaming || turn.error) return null;
    return (
      <div
        className="tabular"
        style={{
          marginTop: 8,
          paddingTop: 6,
          borderTop: '1px solid var(--border-soft)',
          fontSize: 11.5,
          color: 'var(--meta)',
          display: 'flex',
          flexWrap: 'wrap',
          alignItems: 'center',
          gap: 6,
        }}
      >
        <span>
          首字 {turn.ttftMs ?? '—'}ms ·{' '}
          {turn.tokensPerSec !== null && turn.tokensPerSec !== undefined
            ? `${turn.tokensPerSec.toFixed(1)} tok/s`
            : '— tok/s'}{' '}
          · 输入 {turn.usage?.inputTokens ?? 0} / 输出{' '}
          {turn.usage?.outputTokens ?? 0} tok
          {turn.estimatedCredits !== null &&
            turn.estimatedCredits !== undefined &&
            ` · 约 ${fmtCredits(turn.estimatedCredits)} ${unitName}`}
        </span>
        {isFasterBadge && (
          <span className="pill pill-accent pill-xs">更快响应</span>
        )}
      </div>
    );
  };

  const modelCards = useMemo(
    () =>
      chatModelIds.map((id) => ({
        id,
        item: catalog.find((model) => model.id === id) ?? null,
      })),
    [chatModelIds, catalog],
  );

  return (
    <div className="playground-layout">
      <aside className="playground-sidebar">
        <div className="playground-sidebar-head">
          <span>可用模型</span>
          <span>{modelCards.length}</span>
        </div>
        <div className="playground-model-cards">
          {modelCards.map(({ id, item }) => {
            const active = selectedModel === id;
            const compare = mode === 'arena' && compareModelB === id;
            const perReqOnly =
              (item?.perRequestCredits ?? 0) > 0 &&
              item?.inputPerMCredits === 0 &&
              item?.outputPerMCredits === 0;
            const priceText = item
              ? perReqOnly
                ? `${fmtCredits(item.perRequestCredits ?? 0)} ${unitName}/次`
                : `输入 ${fmtCredits(item.inputPerMCredits)} / 输出 ${fmtCredits(item.outputPerMCredits)} ${unitName}·M`
              : '按量计费';
            return (
              <button
                key={id}
                type="button"
                className={`playground-model-card${active ? ' active' : ''}`}
                onClick={() => props.onSelectModel(id)}
                title={id}
              >
                <div className="playground-model-card-top">
                  <span className="playground-model-card-name">
                    {item?.label && item.label !== id ? item.label : id}
                  </span>
                  {active && mode === 'arena' && (
                    <span className="playground-model-badge">A</span>
                  )}
                  {compare && (
                    <span className="playground-model-badge is-b">B</span>
                  )}
                </div>
                {item?.label && item.label !== id && (
                  <div className="playground-model-card-id mono">{id}</div>
                )}
                <div className="playground-model-card-price tabular">
                  {priceText}
                </div>
                <div className="playground-model-card-meta">
                  {item?.offPeakDiscount && (
                    <span className="playground-model-tag">闲时 5 折</span>
                  )}
                  {item?.sourceTypes.map((st) => (
                    <span key={st}>{SOURCE_LABEL[st] ?? st}</span>
                  ))}
                </div>
              </button>
            );
          })}
        </div>
      </aside>
      <div className="playground-main">
    <div className="playground-shell" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
      <div className="playground-hero">
        <textarea
          className="playground-hero-input"
          rows={2}
          value={inputDraft}
          onChange={(e) => setInputDraft(e.target.value)}
          onKeyDown={(e) => {
            if (
              e.key === 'Enter' &&
              !e.shiftKey &&
              !e.nativeEvent.isComposing
            ) {
              e.preventDefault();
              handleSubmit();
            }
          }}
          placeholder={
            mode === 'arena'
              ? '输入同一条测试指令，Enter 同时并发请求模型 A 与模型 B…'
              : '问问 DeepSeek，或输入一条测试消息…'
          }
          aria-label="试玩消息输入框"
        />
      <div
        className="ws-filter-bar playground-topbar"
        style={{ marginBottom: 0, alignItems: 'center' }}
      >
        <div
          className="flex-inline-wrap playground-topbar-left"
          style={{ gap: 8, maxWidth: '100%', minWidth: 0 }}
        >
          <div className="playground-mode-picker" ref={modePickerRef}>
            <button
              type="button"
              className="playground-mode-btn"
              aria-haspopup="listbox"
              aria-expanded={modePickerOpen}
              aria-label="试玩模式切换"
              onClick={() => setModePickerOpen((open) => !open)}
            >
              <span>
                {PLAYGROUND_MODE_OPTIONS.find((option) => option.value === mode)
                  ?.label ?? '单模型对话'}
              </span>
              <ChevronDown size={13} strokeWidth={1.7} />
            </button>
            {modePickerOpen && (
              <div className="playground-mode-popover" role="listbox">
                {PLAYGROUND_MODE_OPTIONS.map((option) => {
                  const active = option.value === mode;
                  return (
                    <button
                      key={option.value}
                      type="button"
                      role="option"
                      aria-selected={active}
                      className={`playground-mode-option${active ? ' active' : ''}`}
                      onClick={() => {
                        if (!active) {
                          stopAll();
                          props.onModeChange(option.value);
                        }
                        setModePickerOpen(false);
                      }}
                    >
                      <span className="playground-mode-option-text">
                        <span className="playground-mode-option-title">
                          {option.label}
                        </span>
                        <span className="playground-mode-option-desc">
                          {PLAYGROUND_MODE_DESC[option.value]}
                        </span>
                      </span>
                      {active && (
                        <Check size={14} strokeWidth={1.8} color="var(--accent)" />
                      )}
                    </button>
                  );
                })}
              </div>
            )}
          </div>
          {mode === 'single' && (
            <select
              className="select mono playground-model-select"
              value={selectedModel}
              onChange={(e) => props.onSelectModel(e.target.value)}
              aria-label="选择试玩模型"
            >
              {chatModelIds.map((m) => (
                <option key={m} value={m}>
                  {m}
                </option>
              ))}
            </select>
          )}
        </div>

        <div className="flex-inline-wrap playground-topbar-actions" style={{ gap: 8 }}>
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
              className="select playground-key-select"
              style={{
                height: btnMinH,
                width: isMobile ? '100%' : 'auto',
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
          <button
            type="button"
            className={`btn btn-sm ${paramsOpen ? 'btn-primary' : 'btn-secondary'}`}
            style={{ minHeight: btnMinH }}
            title="参数"
            aria-label="参数"
            onClick={() => setParamsOpen((v) => !v)}
          >
            <SlidersHorizontal size={13} strokeWidth={1.65} />
            <span className="playground-btn-label">参数</span>
          </button>
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            style={{ minHeight: btnMinH }}
            title="清空"
            aria-label="清空"
            disabled={!hasHistory || anyStreaming}
            onClick={clearCurrent}
          >
            <Trash2 size={13} strokeWidth={1.65} />
            <span className="playground-btn-label">清空</span>
          </button>
          {anyStreaming ? (
            <button
              type="button"
              className="btn btn-secondary btn-sm playground-send-btn"
              title={mode === 'arena' ? '全部停止' : '停止生成'}
              aria-label={mode === 'arena' ? '全部停止' : '停止生成'}
              onClick={stopAll}
            >
              <Square size={14} strokeWidth={1.65} />
            </button>
          ) : (
            <button
              type="button"
              className="btn btn-primary btn-sm playground-send-btn"
              title={mode === 'arena' ? '并发对比' : '发送'}
              aria-label={mode === 'arena' ? '并发对比' : '发送'}
              disabled={!inputDraft.trim()}
              onClick={() => handleSubmit()}
            >
              <ArrowUp size={15} strokeWidth={1.8} />
            </button>
          )}
        </div>
      </div>
      </div>

      <div className="playground-composer-hint">
        <span>Enter 发送 · Shift + Enter 换行</span>
        <span>流式响应 · 按实际 Token 计费</span>
      </div>

      {mode !== 'single' && (
        <div
          className="playground-modelbar playground-modelbar-arena"
          style={{
            display: 'grid',
            gridTemplateColumns: isMobile ? '1fr' : '1fr auto 1fr',
            gap: 8,
            alignItems: 'center',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
            <span className="pill pill-neutral pill-xs" style={{ flexShrink: 0 }}>
              模型 A
            </span>
            <select
              className="select mono"
              style={{ height: btnMinH, width: '100%', fontSize: 12.5 }}
              value={selectedModel}
              onChange={(e) => props.onSelectModel(e.target.value)}
              aria-label="选择对比模型 A"
            >
              {chatModelIds.map((m) => (
                <option key={m} value={m}>
                  {m}
                </option>
              ))}
            </select>
          </div>
          {!isMobile && (
            <span
              className="mono"
              style={{ fontSize: 11.5, color: 'var(--meta)', padding: '0 4px' }}
            >
              VS
            </span>
          )}
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
            <span className="pill pill-accent pill-xs" style={{ flexShrink: 0 }}>
              模型 B
            </span>
            <select
              className="select mono"
              style={{ height: btnMinH, width: '100%', fontSize: 12.5 }}
              value={compareModelB}
              onChange={(e) => props.onSelectCompareModelB(e.target.value)}
              aria-label="选择对比模型 B"
            >
              {chatModelIds.map((m) => (
                <option key={m} value={m}>
                  {m}
                </option>
              ))}
            </select>
          </div>
        </div>
      )}

      {paramsOpen && (
        <div
          className="form-grid playground-params"
          style={{
            padding: 12,
            borderRadius: 'var(--radius-md)',
            background: 'var(--surface-subtle)',
            border: '1px solid var(--border-soft)',
          }}
        >
          <div className="form-field full">
            <label className="form-label">System Prompt（可选）</label>
            <input
              className="input"
              value={systemPrompt}
              onChange={(e) => setSystemPrompt(e.target.value)}
              placeholder="例如：请用简洁精准的中文作答"
            />
          </div>
          <div className="form-field">
            <label className="form-label">Temperature（0–2）</label>
            <input
              className="input tabular"
              type="number"
              step="0.1"
              min={0}
              max={2}
              value={temperatureStr}
              onFocus={(e) => e.currentTarget.select()}
              onChange={(e) => setTemperatureStr(e.target.value)}
            />
          </div>
          <div className="form-field">
            <label className="form-label">Max Tokens</label>
            <input
              className="input tabular"
              type="number"
              min={1}
              max={32768}
              value={maxTokensStr}
              onFocus={(e) => e.currentTarget.select()}
              onChange={(e) => setMaxTokensStr(e.target.value)}
            />
          </div>
        </div>
      )}

      <div className="playground-workbench">
      {mode === 'single' ? (
        <div
          ref={singleViewportRef}
          className="playground-canvas"
        >
          {turns.length === 0 ? (
            <div className="playground-welcome">
              <div className="playground-welcome-mark">
                <Sparkles size={18} strokeWidth={1.65} color="var(--accent)" />
              </div>
              <div className="playground-welcome-title">今天想试点什么？</div>
              <div className="playground-welcome-sub">
                选择模型后输入问题，实时体验流式响应与精确计费
              </div>
              <div className="playground-prompts">
                {STARTER_PROMPTS.map((p) => (
                  <button
                    key={p}
                    type="button"
                    className="playground-prompt"
                    onClick={() => handleSubmit(p)}
                  >
                    {p}
                  </button>
                ))}
              </div>
            </div>
          ) : (
            turns.map((turn) =>
              turn.role === 'user' ? (
                <div key={turn.id} className="playground-msg-user">
                  {turn.content}
                </div>
              ) : (
                <div key={turn.id} className="playground-msg-assistant">
                  <div className="playground-msg-avatar" aria-hidden="true">
                    <Sparkles size={12} strokeWidth={1.8} />
                  </div>
                  <div className="playground-msg-body">
                  <ReasoningTrace
                    content={turn.reasoningContent ?? ''}
                    streaming={turn.streaming}
                    open={Boolean(turn.reasoningOpen)}
                    durationMs={turn.durationMs}
                    onToggle={() =>
                      setTurns((prev) =>
                        prev.map((x) =>
                          x.id === turn.id
                            ? { ...x, reasoningOpen: !x.reasoningOpen }
                            : x,
                        ),
                      )
                    }
                  />
                  <div style={{ whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>
                    {turn.content || (turn.streaming ? '思考中…' : '')}
                  </div>
                  {turn.error && (
                    <div className="field-error" style={{ marginTop: 6 }}>
                      {turn.error}
                    </div>
                  )}
                  {renderTurnFooter(turn)}
                  </div>
                </div>
              ),
            )
          )}
        </div>
      ) : (
        <div className="playground-canvas playground-canvas-arena">
          {arenaRounds.length === 0 ? (
            <div className="playground-welcome">
              <div className="playground-welcome-mark">
                <Columns2 size={18} strokeWidth={1.65} color="var(--accent)" />
              </div>
              <div className="playground-welcome-title">双模型同题竞技</div>
              <div className="playground-welcome-sub">
                一条指令同时并发请求两个模型，直观对比速度、质量与{unitName}成本
              </div>
              <div className="playground-prompts">
                {STARTER_PROMPTS.map((p) => (
                  <button
                    key={p}
                    type="button"
                    className="playground-prompt"
                    onClick={() => handleSubmit(p)}
                  >
                    {p}
                  </button>
                ))}
              </div>
            </div>
          ) : (
            arenaRounds.map((round) => {
              const bothDone =
                !round.left.streaming &&
                !round.right.streaming &&
                !round.left.error &&
                !round.right.error;
              const leftTtft = round.left.ttftMs ?? Infinity;
              const rightTtft = round.right.ttftMs ?? Infinity;
              const leftFaster =
                bothDone &&
                Number.isFinite(leftTtft) &&
                Number.isFinite(rightTtft) &&
                leftTtft + 15 < rightTtft;
              const rightFaster =
                bothDone &&
                Number.isFinite(leftTtft) &&
                Number.isFinite(rightTtft) &&
                rightTtft + 15 < leftTtft;

              return (
                <div
                  key={round.id}
                  style={{ display: 'flex', flexDirection: 'column', gap: 10 }}
                >
                  <div
                    className="playground-msg-user compact"
                  >
                    {round.prompt}
                  </div>

                  <div
                    style={{
                      display: 'grid',
                      gridTemplateColumns: isMobile ? '1fr' : '1fr 1fr',
                      gap: 12,
                      alignItems: 'stretch',
                    }}
                  >
                    {(
                      [
                        {
                          side: 'left' as const,
                          tag: '模型 A',
                          modelId: round.leftModel,
                          turn: round.left,
                          faster: leftFaster,
                          onAbort: () => leftAbortRef.current?.abort(),
                        },
                        {
                          side: 'right' as const,
                          tag: '模型 B',
                          modelId: round.rightModel,
                          turn: round.right,
                          faster: rightFaster,
                          onAbort: () => rightAbortRef.current?.abort(),
                        },
                      ] as const
                    ).map((lane) => (
                      <div
                        key={lane.side}
                        className="playground-arena-lane"
                      >
                        <div>
                          <div
                            style={{
                              display: 'flex',
                              alignItems: 'center',
                              justifyContent: 'space-between',
                              gap: 8,
                              paddingBottom: 8,
                              marginBottom: 8,
                              borderBottom: '1px solid var(--border-soft)',
                            }}
                          >
                            <div
                              style={{
                                display: 'flex',
                                alignItems: 'center',
                                gap: 6,
                                minWidth: 0,
                              }}
                            >
                              <span
                                className={`pill pill-xs ${lane.side === 'right' ? 'pill-accent' : 'pill-neutral'}`}
                              >
                                {lane.tag}
                              </span>
                              <span
                                className="mono"
                                style={{
                                  fontSize: 12,
                                  fontWeight: 600,
                                  overflow: 'hidden',
                                  textOverflow: 'ellipsis',
                                  whiteSpace: 'nowrap',
                                }}
                              >
                                {lane.modelId}
                              </span>
                            </div>
                            {lane.turn.streaming && (
                              <button
                                type="button"
                                className="btn btn-ghost btn-sm"
                                style={{ height: 24, padding: '0 6px', fontSize: 11.5 }}
                                onClick={lane.onAbort}
                              >
                                停止
                              </button>
                            )}
                          </div>

                          <div
                            style={{
                              whiteSpace: 'pre-wrap',
                              wordBreak: 'break-word',
                              lineHeight: 1.6,
                            }}
                          >
                            {lane.turn.content ||
                              (lane.turn.streaming ? '思考中…' : '')}
                          </div>
                          {lane.turn.error && (
                            <div className="field-error" style={{ marginTop: 6 }}>
                              {lane.turn.error}
                            </div>
                          )}
                        </div>

                        {renderTurnFooter(lane.turn, lane.faster)}
                      </div>
                    ))}
                  </div>
                </div>
              );
            })
          )}
        </div>
      )}
      </div>
    </div>
      </div>
    </div>
  );
}
