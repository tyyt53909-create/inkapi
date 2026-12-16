import {
  AlertTriangle,
  ArrowUpRight,
  BookOpen,
  Check,
  ChevronDown,
  ChevronUp,
  Copy,
  ExternalLink,
  Search,
  Terminal,
  X,
} from 'lucide-react';
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { api } from '../api';
import {
  DEFAULT_ERROR_MAPPINGS,
  DEFAULT_FAQ_ITEMS,
  type ErrorMappingEntry,
  type FaqEntry,
} from '../content/phase1-ux-presets';
import { useI18n } from '../i18n';
import { SegmentedControl } from './UiPrimitives';
import type { WorkspaceTab } from './user-workspace/user-workspace-helpers';

type DrawerView = 'faq' | 'errors' | 'clients';

function renderInlineMarkdown(line: string, keyPrefix: string): ReactNode[] {
  const tokens = line.split(/(\*\*[^*]+\*\*|`[^`]+`)/g);
  return tokens.map((part, idx) => {
    if (part.startsWith('**') && part.endsWith('**') && part.length > 4) {
      return <strong key={`${keyPrefix}_b_${idx}`}>{part.slice(2, -2)}</strong>;
    }
    if (part.startsWith('`') && part.endsWith('`') && part.length > 2) {
      return (
        <code key={`${keyPrefix}_c_${idx}`} className="p1-inline-code">
          {part.slice(1, -1)}
        </code>
      );
    }
    return <span key={`${keyPrefix}_t_${idx}`}>{part}</span>;
  });
}

function renderFaqMarkdown(markdown: string): ReactNode {
  const blocks = markdown.split(/```([\s\S]*?)```/g);
  return blocks.map((block, bIdx) => {
    if (bIdx % 2 === 1) {
      return (
        <pre key={`code_${bIdx}`} className="p1-faq-code">
          {block.trim()}
        </pre>
      );
    }
    const lines = block
      .split('\n')
      .map((l) => l.trimEnd())
      .filter((l) => l.trim().length > 0);
    return (
      <div
        key={`text_${bIdx}`}
        style={{ display: 'flex', flexDirection: 'column', gap: 6, marginTop: 8 }}
      >
        {lines.map((line, lIdx) => (
          <div key={`line_${bIdx}_${lIdx}`}>
            {renderInlineMarkdown(line, `${bIdx}_${lIdx}`)}
          </div>
        ))}
      </div>
    );
  });
}

export function FaqGuideDrawer(props: {
  open: boolean;
  initialView?: DrawerView;
  onClose: () => void;
  onNavigateTab?: (tab: WorkspaceTab) => void;
  onToast?: (text: string, tone?: 'success' | 'error' | 'info') => void;
}) {
  const { isEn, t } = useI18n();
  const { open, onClose, onNavigateTab, onToast } = props;
  const drawerViewOptions: Array<{ value: DrawerView; label: string }> = [
    { value: 'faq', label: isEn ? 'Setup FAQ' : '常见问题' },
    { value: 'errors', label: isEn ? 'Error Guides' : '报错速查' },
    { value: 'clients', label: isEn ? 'Client Cheatsheet' : '客户端要点' },
  ];
  const [view, setView] = useState<DrawerView>(props.initialView ?? 'faq');
  const [query, setQuery] = useState('');
  const [selectedCategory, setSelectedCategory] = useState('全部');
  const [expandedFaqId, setExpandedFaqId] = useState<string | null>(
    DEFAULT_FAQ_ITEMS[0]?.id ?? null,
  );
  const [faqItems, setFaqItems] = useState<FaqEntry[]>(DEFAULT_FAQ_ITEMS);
  const [errorMappings, setErrorMappings] = useState<ErrorMappingEntry[]>(
    DEFAULT_ERROR_MAPPINGS,
  );
  const [loadedRemote, setLoadedRemote] = useState(false);
  const [copiedId, setCopiedId] = useState<string | null>(null);

  useEffect(() => {
    if (props.initialView) {
      setView(props.initialView);
    }
  }, [props.initialView]);

  useEffect(() => {
    if (!open || loadedRemote) return;
    let active = true;
    void api.getPublicFaq().then((res) => {
      if (!active) return;
      setFaqItems(res.faqItems);
      setErrorMappings(res.errorMappings);
      setLoadedRemote(true);
    });
    return () => {
      active = false;
    };
  }, [open, loadedRemote]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, onClose]);

  const categories = useMemo(() => {
    const source = view === 'faq' ? faqItems : errorMappings;
    const set = new Set<string>();
    for (const item of source) {
      if (item.category) set.add(item.category);
    }
    return ['全部', ...Array.from(set)];
  }, [view, faqItems, errorMappings]);

  useEffect(() => {
    if (!categories.includes(selectedCategory)) {
      setSelectedCategory('全部');
    }
  }, [categories, selectedCategory]);

  const normalizedQuery = query.trim().toLowerCase();

  const filteredFaq = useMemo(() => {
    return faqItems.filter((item) => {
      if (selectedCategory !== '全部' && item.category !== selectedCategory) {
        return false;
      }
      if (!normalizedQuery) return true;
      const haystack = [
        item.question,
        item.summary,
        item.answerMarkdown,
        item.category,
        ...(item.tags ?? []),
      ]
        .join(' ')
        .toLowerCase();
      return haystack.includes(normalizedQuery);
    });
  }, [faqItems, selectedCategory, normalizedQuery]);

  const filteredErrors = useMemo(() => {
    return errorMappings.filter((item) => {
      if (selectedCategory !== '全部' && item.category !== selectedCategory) {
        return false;
      }
      if (!normalizedQuery) return true;
      const haystack = [
        String(item.httpStatus),
        item.category,
        item.errorType,
        item.scenario,
        item.plainExplanation,
        ...item.matchPatterns,
      ]
        .join(' ')
        .toLowerCase();
      return haystack.includes(normalizedQuery);
    });
  }, [errorMappings, selectedCategory, normalizedQuery]);

  if (!open) return null;

  const origin =
    typeof window !== 'undefined'
      ? window.location.origin
      : 'https://your-gateway.example.com';

  const copySnippet = async (text: string, id: string, label: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedId(id);
      onToast?.(`已复制${label}`, 'success');
      window.setTimeout(
        () => setCopiedId((curr) => (curr === id ? null : curr)),
        1600,
      );
    } catch {
      onToast?.('复制失败，请手动复制', 'error');
    }
  };

  const clientCheatCards = [
    {
      id: 'claude',
      name: 'Claude Code / Anthropic SDK',
      badge: isEn ? 'Omit /v1' : '不加 /v1',
      url: origin,
      note: isEn
        ? 'Client appends /v1/messages automatically — paste the root domain to avoid 404s.'
        : '客户端会自动拼接 /v1/messages，填根域名即可避免 404。',
      envHint: `ANTHROPIC_BASE_URL=${origin}`,
    },
    {
      id: 'openai',
      name: 'Codex CLI / OpenCode / Cursor / Cline / OpenAI SDK',
      badge: isEn ? 'Include /v1' : '加 /v1',
      url: `${origin}/v1`,
      note: isEn
        ? 'OpenAI-compatible clients require the /v1 suffix.'
        : 'OpenAI 兼容协议客户端需携带 /v1 后缀。',
      envHint: `OPENAI_BASE_URL=${origin}/v1`,
    },
    {
      id: 'cherry',
      name: isEn ? 'Cherry Studio Desktop' : 'Cherry Studio 桌面客户端',
      badge: isEn ? 'Omit /v1' : '不加 /v1',
      url: origin,
      note: isEn
        ? 'Select OpenAI provider, paste root origin, and verify preview shows a single /v1/chat/completions.'
        : '提供商选 OpenAI，API 地址填根域名，确认下方预览框只有一层 /v1/chat/completions。',
      envHint: origin,
    },
  ];

  return (
    <div
      className="p1-drawer-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={t('faq.drawerTitle')}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <aside className="p1-drawer-panel">
        <div className="p1-drawer-header">
          <div className="flex-inline-wrap" style={{ gap: 10, alignItems: 'flex-start' }}>
            <BookOpen
              size={18}
              strokeWidth={1.8}
              color="var(--accent)"
              style={{ marginTop: 2, flexShrink: 0 }}
            />
            <div>
              <h2 className="p1-drawer-title">
                {isEn ? t('faq.drawerTitle') : '接入文档 & FAQ'}
              </h2>
              <p className="p1-drawer-subtitle">
                {isEn
                  ? t('faq.drawerSubtitle')
                  : `3 分钟接入速查 · ${errorMappings.length} 条高频人话报错排障指南`}
              </p>
            </div>
          </div>
          <button
            type="button"
            className="btn btn-ghost btn-icon"
            onClick={onClose}
            aria-label={t('common.close')}
          >
            <X size={18} strokeWidth={1.8} />
          </button>
        </div>

        <div className="p1-drawer-body">
          <SegmentedControl
            options={drawerViewOptions}
            value={view}
            onChange={(next) => {
              setView(next);
              setSelectedCategory('全部');
            }}
            ariaLabel={t('faq.drawerTitle')}
          />

          {view !== 'clients' && (
            <>
              <div className="p1-faq-search-wrap">
                <Search
                  size={14}
                  strokeWidth={1.8}
                  className="p1-faq-search-icon"
                />
                <input
                  className="input p1-faq-search-input"
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder={t('faq.searchPlaceholder')}
                  aria-label={t('common.search')}
                />
              </div>

              <div className="chip-row">
                {categories.map((cat) => (
                  <button
                    key={cat}
                    type="button"
                    className={`chip ${selectedCategory === cat ? 'selected' : ''}`}
                    style={{ height: 27, fontSize: 12 }}
                    onClick={() => setSelectedCategory(cat)}
                  >
                    {cat === '全部' ? t('faq.allCategories') : cat}
                  </button>
                ))}
              </div>
            </>
          )}

          {view === 'faq' && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
              {filteredFaq.length === 0 ? (
                <div className="empty-state" style={{ padding: '30px 12px' }}>
                  <span>未找到匹配的 FAQ 条目，试试换个关键词</span>
                </div>
              ) : (
                filteredFaq.map((item) => {
                  const isOpen = expandedFaqId === item.id;
                  return (
                    <div
                      key={item.id}
                      className={`p1-faq-card ${isOpen ? 'open' : ''}`}
                    >
                      <button
                        type="button"
                        className="p1-faq-trigger"
                        onClick={() =>
                          setExpandedFaqId(isOpen ? null : item.id)
                        }
                        aria-expanded={isOpen}
                      >
                        <div style={{ minWidth: 0 }}>
                          <div
                            className="flex-inline-wrap"
                            style={{ gap: 6, marginBottom: 4 }}
                          >
                            <span className="pill pill-neutral pill-xs">
                              {item.category}
                            </span>
                          </div>
                          <div style={{ fontWeight: 600, fontSize: 13.5 }}>
                            {item.question}
                          </div>
                          {!isOpen && (
                            <div
                              style={{
                                fontSize: 12,
                                color: 'var(--muted)',
                                marginTop: 3,
                              }}
                            >
                              {item.summary}
                            </div>
                          )}
                        </div>
                        {isOpen ? (
                          <ChevronUp
                            size={16}
                            strokeWidth={1.8}
                            color="var(--muted)"
                            style={{ flexShrink: 0, marginTop: 2 }}
                          />
                        ) : (
                          <ChevronDown
                            size={16}
                            strokeWidth={1.8}
                            color="var(--muted)"
                            style={{ flexShrink: 0, marginTop: 2 }}
                          />
                        )}
                      </button>

                      {isOpen && (
                        <div className="p1-faq-answer">
                          {renderFaqMarkdown(item.answerMarkdown)}
                          {item.relatedTab && onNavigateTab && (
                            <div style={{ marginTop: 10 }}>
                              <button
                                type="button"
                                className="btn btn-secondary btn-sm"
                                onClick={() => {
                                  onNavigateTab(item.relatedTab!);
                                  onClose();
                                }}
                              >
                                <ArrowUpRight size={13} strokeWidth={1.9} />
                                前往相关设置页
                              </button>
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  );
                })
              )}
            </div>
          )}

          {view === 'errors' && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
              {filteredErrors.length === 0 ? (
                <div className="empty-state" style={{ padding: '30px 12px' }}>
                  <span>未找到匹配的报错规则，可清空筛选查看全部 18 条速查</span>
                </div>
              ) : (
                filteredErrors.map((errItem) => (
                  <div key={errItem.id} className="p1-err-card">
                    <div
                      className="flex-inline-wrap"
                      style={{ justifyContent: 'space-between', gap: 8 }}
                    >
                      <div className="flex-inline-wrap" style={{ gap: 6 }}>
                        <span
                          className={`pill pill-xs tabular ${
                            errItem.httpStatus >= 500
                              ? 'pill-danger'
                              : errItem.httpStatus === 429
                                ? 'pill-warn'
                                : 'pill-neutral'
                          }`}
                        >
                          HTTP {errItem.httpStatus}
                        </span>
                        <span className="pill pill-accent pill-xs">
                          {errItem.category}
                        </span>
                      </div>
                      <AlertTriangle
                        size={14}
                        strokeWidth={1.8}
                        color="var(--muted)"
                      />
                    </div>

                    <div style={{ fontWeight: 600, fontSize: 13.5 }}>
                      {errItem.scenario}
                    </div>
                    <div
                      style={{
                        fontSize: 12.5,
                        color: 'var(--fg-2)',
                        lineHeight: 1.6,
                      }}
                    >
                      {errItem.plainExplanation}
                    </div>

                    <div className="p1-err-patterns">
                      {errItem.matchPatterns.map((pat) => (
                        <code key={pat} className="p1-err-pattern-chip">
                          {pat}
                        </code>
                      ))}
                    </div>

                    {errItem.nextActions.length > 0 && (
                      <div className="flex-inline-wrap" style={{ gap: 6, marginTop: 2 }}>
                        {errItem.nextActions.map((act, idx) => {
                          if (act.actionType === 'navigate_tab' && act.targetTab && onNavigateTab) {
                            return (
                              <button
                                key={`${errItem.id}_act_${idx}`}
                                type="button"
                                className="btn btn-secondary btn-sm"
                                onClick={() => {
                                  onNavigateTab(act.targetTab!);
                                  onClose();
                                }}
                              >
                                <ArrowUpRight size={12} strokeWidth={1.9} />
                                {act.label}
                              </button>
                            );
                          }
                          if (act.actionType === 'open_path' && act.targetPath) {
                            return (
                              <a
                                key={`${errItem.id}_act_${idx}`}
                                href={act.targetPath}
                                target="_blank"
                                rel="noreferrer"
                                className="btn btn-secondary btn-sm"
                              >
                                <ExternalLink size={12} strokeWidth={1.8} />
                                {act.label}
                              </a>
                            );
                          }
                          return (
                            <span
                              key={`${errItem.id}_act_${idx}`}
                              style={{ fontSize: 12, color: 'var(--muted)' }}
                            >
                              建议：{act.label}
                            </span>
                          );
                        })}
                      </div>
                    )}
                  </div>
                ))
              )}
            </div>
          )}

          {view === 'clients' && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
              {clientCheatCards.map((card) => (
                <div key={card.id} className="p1-err-card">
                  <div
                    className="flex-inline-wrap"
                    style={{ justifyContent: 'space-between', gap: 8 }}
                  >
                    <div className="flex-inline-wrap" style={{ gap: 6 }}>
                      <Terminal size={14} strokeWidth={1.8} color="var(--accent)" />
                      <strong style={{ fontSize: 13.5 }}>{card.name}</strong>
                    </div>
                    <span className="pill pill-accent pill-xs">
                      {card.badge}
                    </span>
                  </div>

                  <div
                    className="p1-cherry-field"
                    style={{ padding: '8px 10px' }}
                  >
                    <div style={{ minWidth: 0 }}>
                      <div style={{ fontSize: 11, color: 'var(--meta)' }}>
                        Base URL
                      </div>
                      <div className="p1-cherry-field-val">{card.url}</div>
                    </div>
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      onClick={() =>
                        void copySnippet(card.url, `url_${card.id}`, `${card.name} 地址`)
                      }
                    >
                      {copiedId === `url_${card.id}` ? (
                        <Check size={12} strokeWidth={2} />
                      ) : (
                        <Copy size={12} strokeWidth={1.7} />
                      )}
                      复制
                    </button>
                  </div>

                  <div style={{ fontSize: 12, color: 'var(--muted)', lineHeight: 1.55 }}>
                    {card.note}
                  </div>
                </div>
              ))}

              {onNavigateTab && (
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  onClick={() => {
                    onNavigateTab('keys');
                    onClose();
                  }}
                >
                  <ArrowUpRight size={13} strokeWidth={2} />
                  前往「Key 与接入」复制一条命令（支持 macOS / Linux / Windows）
                </button>
              )}
            </div>
          )}
        </div>

        <div className="p1-drawer-footer">
          <a
            href="/status"
            target="_blank"
            rel="noreferrer"
            className="btn btn-ghost btn-sm"
          >
            <ExternalLink size={13} strokeWidth={1.7} />
            {t('faq.openStatusPage')}
          </a>
          <a
            href="/quota"
            target="_blank"
            rel="noreferrer"
            className="btn btn-ghost btn-sm"
          >
            <ExternalLink size={13} strokeWidth={1.7} />
            {t('nav.actions.publicQuota')}
          </a>
        </div>
      </aside>
    </div>
  );
}
