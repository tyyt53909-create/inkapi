import {
  ChevronLeft,
  MessageCircle,
  RefreshCw,
  Send,
  X,
} from 'lucide-react';
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent,
} from 'react';
import { ApiError, formatApiError } from '../../api';
import {
  supportApi,
  type SupportConversationView,
  type SupportMessageView,
  type VisitorSupportSession,
} from '../../api/support-api';
import { useI18n } from '../../i18n';
import '../../styles/support-chat.css';

const VISITOR_SESSION_KEY = 'flash-studio-support-session-v1';

function loadVisitorSession(): VisitorSupportSession | null {
  if (typeof window === 'undefined') return null;
  try {
    const raw = window.localStorage.getItem(VISITOR_SESSION_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<VisitorSupportSession>;
    if (
      typeof parsed.conversationId === 'string' &&
      parsed.conversationId &&
      typeof parsed.token === 'string' &&
      parsed.token
    ) {
      return {
        conversationId: parsed.conversationId,
        token: parsed.token,
      };
    }
  } catch {
    // ignore corrupted storage
  }
  return null;
}

function saveVisitorSession(session: VisitorSupportSession): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(VISITOR_SESSION_KEY, JSON.stringify(session));
  } catch {
    // storage may be unavailable in private mode
  }
}

function clearVisitorSession(): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.removeItem(VISITOR_SESSION_KEY);
  } catch {
    // ignore
  }
}

function formatClock(ts: number, isEn: boolean): string {
  try {
    return new Date(ts).toLocaleTimeString(isEn ? 'en-US' : 'zh-CN', {
      hour: '2-digit',
      minute: '2-digit',
    });
  } catch {
    return '';
  }
}

function SupportMessageBubble(props: {
  message: SupportMessageView;
  isEn: boolean;
  t: ReturnType<typeof useI18n>['t'];
}) {
  const { message, isEn, t } = props;
  if (message.senderType === 'system') {
    const content =
      message.meta?.kind === 'welcome' ? t('support.welcome') : message.content;
    return <div className="support-chat-msg system">{content}</div>;
  }
  const senderLabel =
    message.senderType === 'visitor'
      ? t('support.visitor')
      : message.senderType === 'admin'
        ? message.senderName || t('support.admin')
        : message.senderName || t('support.ai');
  return (
    <div className={`support-chat-msg ${message.senderType}`}>
      {message.senderType !== 'visitor' && (
        <span className="support-chat-sender">{senderLabel}</span>
      )}
      {message.content}
      <span
        style={{
          display: 'block',
          marginTop: 4,
          fontSize: 10,
          opacity: 0.62,
          textAlign: message.senderType === 'visitor' ? 'right' : 'left',
        }}
      >
        {formatClock(message.createdAt, isEn)}
      </span>
    </div>
  );
}

function useAutoScroll(dep: unknown) {
  const endRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    endRef.current?.scrollIntoView({ block: 'end' });
  }, [dep]);
  return endRef;
}

export interface VisitorSupportChatProps {
  open: boolean;
  onClose: () => void;
  context?: {
    source?: 'login' | 'register' | 'other';
    lastError?: string;
    page?: string;
  };
  visitorName?: string;
  visitorEmail?: string;
}

export function VisitorSupportChat(props: VisitorSupportChatProps) {
  const { t, isEn } = useI18n();
  const { open, onClose } = props;
  const [session, setSession] = useState<VisitorSupportSession | null>(null);
  const [messages, setMessages] = useState<SupportMessageView[]>([]);
  const [draft, setDraft] = useState('');
  const [loading, setLoading] = useState(false);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState('');
  const endRef = useAutoScroll(messages.length);
  const sessionRef = useRef(session);
  sessionRef.current = session;

  const fetchMessages = useCallback(
    async (active: VisitorSupportSession, surfaceError: boolean) => {
      try {
        const res = await supportApi.getVisitorMessages(
          active.conversationId,
          active.token,
        );
        setMessages(res.messages);
      } catch (err) {
        if (err instanceof ApiError && err.status === 404) {
          clearVisitorSession();
          setSession(null);
          setMessages([]);
          return;
        }
        if (surfaceError) {
          setError(formatApiError(err, t('support.loadFailed')));
        }
      }
    },
    [t],
  );

  useEffect(() => {
    if (!open) return;
    setError('');
    const stored = loadVisitorSession();
    if (!stored) {
      setSession(null);
      setMessages([]);
      return;
    }
    setSession(stored);
    setLoading(true);
    void fetchMessages(stored, true).finally(() => setLoading(false));
  }, [open, fetchMessages]);

  useEffect(() => {
    if (!open || !session) return;
    const timer = window.setInterval(() => {
      if (document.visibilityState !== 'visible') return;
      const active = sessionRef.current;
      if (!active) return;
      void fetchMessages(active, false);
    }, 3000);
    return () => window.clearInterval(timer);
  }, [open, session, fetchMessages]);

  const handleSend = async (e?: FormEvent) => {
    e?.preventDefault();
    const text = draft.trim();
    if (!text || sending) return;
    setError('');
    setSending(true);
    try {
      let active = session;
      if (!active) {
        const created = await supportApi.createConversation({
          name: props.visitorName?.trim() || undefined,
          email: props.visitorEmail?.trim() || undefined,
          context: {
            ...props.context,
            page:
              props.context?.page ??
              (typeof window !== 'undefined' ? window.location.pathname : undefined),
          },
        });
        active = {
          conversationId: created.conversation.id,
          token: created.token,
        };
        saveVisitorSession(active);
        setSession(active);
        setMessages(created.messages);
      }
      await supportApi.sendVisitorMessage(
        active.conversationId,
        active.token,
        text,
      );
      setDraft('');
      await fetchMessages(active, false);
    } catch (err) {
      if (err instanceof ApiError && err.status === 404) {
        clearVisitorSession();
        setSession(null);
      }
      setError(formatApiError(err, t('support.sendFailed')));
    } finally {
      setSending(false);
    }
  };

  const handleDraftKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      void handleSend();
    }
  };

  if (!open) return null;

  return (
    <div className="support-chat-root">
      <div
        className="support-chat-panel"
        role="dialog"
        aria-modal="false"
        aria-label={t('support.panelTitle')}
      >
        <div className="support-chat-header">
          <div className="support-chat-header-main">
            <span className="support-chat-header-icon">
              <MessageCircle size={15} strokeWidth={1.9} />
            </span>
            <div style={{ minWidth: 0 }}>
              <div className="support-chat-title">{t('support.panelTitle')}</div>
              <div className="support-chat-subtitle">
                {t('support.panelSubtitle')}
              </div>
            </div>
          </div>
          <div className="support-chat-header-actions">
            {session && (
              <button
                type="button"
                className="support-chat-icon-btn"
                onClick={() => {
                  const active = sessionRef.current;
                  if (active) void fetchMessages(active, true);
                }}
                aria-label={t('common.refresh')}
                title={t('common.refresh')}
              >
                <RefreshCw size={14} strokeWidth={1.8} />
              </button>
            )}
            <button
              type="button"
              className="support-chat-icon-btn"
              onClick={onClose}
              aria-label={t('support.close')}
              title={t('support.close')}
            >
              <X size={16} strokeWidth={1.8} />
            </button>
          </div>
        </div>

        <div className="support-chat-messages">
          {loading ? (
            <div className="support-chat-empty">
              <span className="spinner" />
              <span>{t('support.loading')}</span>
            </div>
          ) : messages.length === 0 ? (
            <div className="support-chat-msg system">
              {t('support.welcome')}
            </div>
          ) : (
            messages.map((message) => (
              <SupportMessageBubble
                key={message.id}
                message={message}
                isEn={isEn}
                t={t}
              />
            ))
          )}
          <div ref={endRef} />
        </div>

        {error && <div className="support-chat-error">{error}</div>}

        <form className="support-chat-composer" onSubmit={(e) => void handleSend(e)}>
          <textarea
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={handleDraftKeyDown}
            placeholder={t('support.placeholder')}
            maxLength={2000}
            rows={2}
            aria-label={t('support.placeholder')}
          />
          <button
            type="submit"
            className="btn btn-primary support-chat-send"
            disabled={sending || !draft.trim()}
          >
            {sending ? (
              <span className="spinner" />
            ) : (
              <Send size={14} strokeWidth={1.9} />
            )}
            <span>{sending ? t('support.sending') : t('support.send')}</span>
          </button>
        </form>
      </div>
    </div>
  );
}

export function OperatorSupportDock() {
  const { t, isEn } = useI18n();
  const [open, setOpen] = useState(false);
  const [conversations, setConversations] = useState<SupportConversationView[]>(
    [],
  );
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [activeConversation, setActiveConversation] =
    useState<SupportConversationView | null>(null);
  const [messages, setMessages] = useState<SupportMessageView[]>([]);
  const [draft, setDraft] = useState('');
  const [loadingList, setLoadingList] = useState(false);
  const [loadingThread, setLoadingThread] = useState(false);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState('');
  const endRef = useAutoScroll(messages.length);
  const selectedRef = useRef(selectedId);
  selectedRef.current = selectedId;

  const loadList = useCallback(async () => {
    try {
      const res = await supportApi.listConversations();
      setConversations(res.conversations);
    } catch (err) {
      if (open) {
        setError(formatApiError(err, t('support.loadFailed')));
      }
    }
  }, [open, t]);

  const loadThread = useCallback(
    async (id: string, surfaceError: boolean) => {
      try {
        const res = await supportApi.getAdminConversation(id);
        if (selectedRef.current !== id) return;
        setActiveConversation(res.conversation);
        setMessages(res.messages);
        setConversations((prev) =>
          prev.map((conv) =>
            conv.id === id ? { ...conv, unreadForAdmin: 0 } : conv,
          ),
        );
      } catch (err) {
        if (surfaceError) {
          setError(formatApiError(err, t('support.loadFailed')));
        }
      }
    },
    [t],
  );

  useEffect(() => {
    if (!open) return;
    setError('');
    setLoadingList(true);
    void loadList().finally(() => setLoadingList(false));
    const timer = window.setInterval(() => {
      if (document.visibilityState !== 'visible') return;
      void loadList();
    }, 4000);
    return () => window.clearInterval(timer);
  }, [open, loadList]);

  useEffect(() => {
    if (!open || !selectedId) {
      setActiveConversation(null);
      setMessages([]);
      return;
    }
    setLoadingThread(true);
    void loadThread(selectedId, true).finally(() => setLoadingThread(false));
    const timer = window.setInterval(() => {
      if (document.visibilityState !== 'visible') return;
      const id = selectedRef.current;
      if (id) void loadThread(id, false);
    }, 3000);
    return () => window.clearInterval(timer);
  }, [open, selectedId, loadThread]);

  const handleSend = async (e?: FormEvent) => {
    e?.preventDefault();
    const text = draft.trim();
    if (!text || !selectedId || sending) return;
    setError('');
    setSending(true);
    try {
      const res = await supportApi.sendAdminMessage(selectedId, text);
      setDraft('');
      setActiveConversation(res.conversation);
      setMessages((prev) =>
        prev.some((m) => m.id === res.message.id)
          ? prev
          : [...prev, res.message],
      );
      void loadList();
    } catch (err) {
      setError(formatApiError(err, t('support.sendFailed')));
    } finally {
      setSending(false);
    }
  };

  const handleDraftKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      void handleSend();
    }
  };

  const sourceLabel = (
    conv: SupportConversationView | null | undefined,
  ): string => {
    if (conv?.context?.source === 'register') return t('support.sourceRegister');
    if (conv?.context?.source === 'login') return t('support.sourceLogin');
    return '';
  };

  if (!open) {
    return (
      <div className="support-chat-root">
        <button
          type="button"
          className="support-chat-fab"
          onClick={() => setOpen(true)}
        >
          <MessageCircle size={16} strokeWidth={1.9} />
          <span>{t('support.operatorTitle')}</span>
        </button>
      </div>
    );
  }

  return (
    <div className="support-chat-root">
      <div
        className="support-chat-panel"
        role="dialog"
        aria-modal="false"
        aria-label={t('support.operatorTitle')}
      >
        <div className="support-chat-header">
          <div className="support-chat-header-main">
            {selectedId && (
              <button
                type="button"
                className="support-chat-icon-btn"
                onClick={() => {
                  setSelectedId(null);
                  setError('');
                }}
                aria-label={t('support.back')}
                title={t('support.back')}
              >
                <ChevronLeft size={16} strokeWidth={1.9} />
              </button>
            )}
            <span className="support-chat-header-icon">
              <MessageCircle size={15} strokeWidth={1.9} />
            </span>
            <div style={{ minWidth: 0 }}>
              <div className="support-chat-title">
                {selectedId
                  ? activeConversation?.visitorName ||
                    activeConversation?.visitorEmail ||
                    t('support.anonymous')
                  : t('support.operatorTitle')}
              </div>
              <div className="support-chat-subtitle">
                {selectedId
                  ? [
                      activeConversation?.visitorEmail || t('support.noEmail'),
                      sourceLabel(activeConversation),
                    ]
                      .filter(Boolean)
                      .join(' · ')
                  : t('support.operatorSubtitle')}
              </div>
            </div>
          </div>
          <div className="support-chat-header-actions">
            <button
              type="button"
              className="support-chat-icon-btn"
              onClick={() => {
                void loadList();
                if (selectedId) void loadThread(selectedId, true);
              }}
              aria-label={t('common.refresh')}
              title={t('common.refresh')}
            >
              <RefreshCw size={14} strokeWidth={1.8} />
            </button>
            <button
              type="button"
              className="support-chat-icon-btn"
              onClick={() => setOpen(false)}
              aria-label={t('support.close')}
              title={t('support.close')}
            >
              <X size={16} strokeWidth={1.8} />
            </button>
          </div>
        </div>

        {selectedId ? (
          <>
            {activeConversation?.context?.lastError && (
              <div
                style={{
                  padding: '6px 12px',
                  fontSize: 11.5,
                  color: 'var(--muted)',
                  borderBottom: '1px solid var(--border-soft)',
                  background: 'var(--surface-subtle, var(--paper-2))',
                }}
              >
                {t('support.lastError', {
                  error: String(activeConversation.context.lastError).slice(
                    0,
                    160,
                  ),
                })}
              </div>
            )}
            <div className="support-chat-messages">
              {loadingThread && messages.length === 0 ? (
                <div className="support-chat-empty">
                  <span className="spinner" />
                  <span>{t('support.loading')}</span>
                </div>
              ) : messages.length === 0 ? (
                <div className="support-chat-empty">
                  {t('support.emptyMessages')}
                </div>
              ) : (
                messages.map((message) => (
                  <SupportMessageBubble
                    key={message.id}
                    message={message}
                    isEn={isEn}
                    t={t}
                  />
                ))
              )}
              <div ref={endRef} />
            </div>
            {error && <div className="support-chat-error">{error}</div>}
            <form
              className="support-chat-composer"
              onSubmit={(e) => void handleSend(e)}
            >
              <textarea
                value={draft}
                onChange={(e) => setDraft(e.target.value)}
                onKeyDown={handleDraftKeyDown}
                placeholder={t('support.placeholder')}
                maxLength={2000}
                rows={2}
                aria-label={t('support.placeholder')}
              />
              <button
                type="submit"
                className="btn btn-primary support-chat-send"
                disabled={sending || !draft.trim()}
              >
                {sending ? (
                  <span className="spinner" />
                ) : (
                  <Send size={14} strokeWidth={1.9} />
                )}
                <span>{sending ? t('support.sending') : t('support.send')}</span>
              </button>
            </form>
          </>
        ) : (
          <div className="support-chat-list">
            {error && <div className="support-chat-error">{error}</div>}
            {loadingList && conversations.length === 0 ? (
              <div className="support-chat-empty">
                <span className="spinner" />
                <span>{t('support.loading')}</span>
              </div>
            ) : conversations.length === 0 ? (
              <div className="support-chat-empty">
                {t('support.emptyList')}
              </div>
            ) : (
              conversations.map((conv) => (
                <button
                  key={conv.id}
                  type="button"
                  className="support-chat-list-item"
                  onClick={() => {
                    setSelectedId(conv.id);
                    setError('');
                    setDraft('');
                    setConversations((prev) =>
                      prev.map((item) =>
                        item.id === conv.id
                          ? { ...item, unreadForAdmin: 0 }
                          : item,
                      ),
                    );
                  }}
                >
                  <div className="support-chat-list-top">
                    <span className="support-chat-list-name">
                      {conv.visitorName ||
                        conv.visitorEmail ||
                        t('support.anonymous')}
                    </span>
                    <span className="support-chat-list-time">
                      {formatClock(conv.lastMessageAt, isEn)}
                    </span>
                  </div>
                  <div className="support-chat-list-preview">
                    {conv.lastMessagePreview || t('support.emptyMessages')}
                  </div>
                  <div className="support-chat-list-meta">
                    <span
                      className={`support-chat-status-dot ${
                        conv.status === 'closed' ? 'closed' : ''
                      }`}
                    />
                    <span>
                      {conv.status === 'closed'
                        ? t('support.statusClosed')
                        : t('support.statusOpen')}
                    </span>
                    <span>·</span>
                    <span>{conv.visitorEmail || t('support.noEmail')}</span>
                    {sourceLabel(conv) && (
                      <>
                        <span>·</span>
                        <span>{sourceLabel(conv)}</span>
                      </>
                    )}
                    {conv.unreadForAdmin > 0 && (
                      <span className="support-chat-badge">
                        {conv.unreadForAdmin}
                      </span>
                    )}
                  </div>
                </button>
              ))
            )}
          </div>
        )}
      </div>
    </div>
  );
}
