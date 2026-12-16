import { Laptop, LogOut, RefreshCw, Smartphone } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { api, formatApiError, type UserSessionView } from '../../api';
import { useIsMobile } from '../../hooks/useIsMobile';
import { formatTimeShort } from '../../utils/format';

export function UserSessionsCard(props: {
  compact?: boolean;
  onToast: (text: string, tone?: 'success' | 'error' | 'info') => void;
}) {
  const { compact = false, onToast } = props;
  const isMobile = useIsMobile();
  const [sessions, setSessions] = useState<UserSessionView[]>([]);
  const [loopbackBypass, setLoopbackBypass] = useState(false);
  const [loading, setLoading] = useState(true);
  const [revokingId, setRevokingId] = useState<string | null>(null);
  const [revokingOthers, setRevokingOthers] = useState(false);
  const mountedRef = useRef(true);

  const loadSessions = useCallback(async () => {
    setLoading(true);
    try {
      const res = await api.listMySessions();
      if (!mountedRef.current) return;
      setSessions(Array.isArray(res.sessions) ? res.sessions : []);
      setLoopbackBypass(Boolean(res.loopbackBypass));
    } catch (err) {
      if (!mountedRef.current) return;
      onToast(formatApiError(err, '加载活跃会话失败'), 'error');
    } finally {
      if (mountedRef.current) {
        setLoading(false);
      }
    }
  }, [onToast]);

  useEffect(() => {
    mountedRef.current = true;
    void loadSessions();
    return () => {
      mountedRef.current = false;
    };
  }, [loadSessions]);

  const handleRevokeOne = async (session: UserSessionView) => {
    if (revokingId) return;
    setRevokingId(session.id);
    try {
      await api.revokeMySession(session.id);
      onToast(`已下线设备「${session.deviceLabel}」`, 'success');
      void loadSessions();
    } catch (err) {
      onToast(formatApiError(err, '下线设备失败'), 'error');
    } finally {
      if (mountedRef.current) {
        setRevokingId(null);
      }
    }
  };

  const handleRevokeOthers = async () => {
    if (revokingOthers) return;
    setRevokingOthers(true);
    try {
      const res = await api.revokeMyOtherSessions();
      onToast(`已踢出其他 ${res.revokedCount} 台在线设备`, 'success');
      void loadSessions();
    } catch (err) {
      onToast(formatApiError(err, '踢出其他设备失败'), 'error');
    } finally {
      if (mountedRef.current) {
        setRevokingOthers(false);
      }
    }
  };

  const otherSessionsCount = sessions.filter((s) => !s.isCurrent).length;
  const btnMinH = isMobile ? 44 : 32;

  const innerContent = (
    <>
      <div
        className="section-header"
        style={{
          display: 'flex',
          flexWrap: 'wrap',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 10,
          marginBottom: 12,
        }}
      >
        <div className="flex-inline-wrap" style={{ gap: 8 }}>
          <Laptop size={16} strokeWidth={1.65} color="var(--muted)" />
          <h2 className="section-title" style={{ margin: 0 }}>
            登录设备与活跃会话
          </h2>
        </div>

        <div className="flex-inline-wrap" style={{ gap: 8 }}>
          {otherSessionsCount > 0 && (
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              style={{ minHeight: btnMinH }}
              disabled={revokingOthers}
              onClick={() => void handleRevokeOthers()}
            >
              {revokingOthers ? (
                <span className="spinner" />
              ) : (
                <LogOut size={13} strokeWidth={1.65} />
              )}
              踢出其他设备（{otherSessionsCount}）
            </button>
          )}
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            style={{ minHeight: btnMinH }}
            disabled={loading}
            onClick={() => void loadSessions()}
          >
            <RefreshCw
              size={13}
              strokeWidth={1.65}
              className={loading ? 'icon-spin' : ''}
            />
            刷新
          </button>
        </div>
      </div>

      {loading && sessions.length === 0 ? (
        <div className="skeleton" style={{ height: 76 }} />
      ) : sessions.length === 0 ? (
        <div className="empty-state" style={{ padding: '20px 12px' }}>
          <span>
            {loopbackBypass
              ? '当前通过本机回环免密直连访问，未建立独立登录 Cookie 会话'
              : '暂无活跃登录会话'}
          </span>
        </div>
      ) : (
        <div
          className="tabular"
          style={{ display: 'flex', flexDirection: 'column', gap: 8 }}
        >
          {sessions.map((s) => {
            const isMobileUa = /iOS|Android/i.test(s.deviceLabel);
            return (
              <div
                key={s.id}
                style={{
                  display: 'flex',
                  flexWrap: 'wrap',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 10,
                  padding: '10px 12px',
                  borderRadius: 10,
                  border: '1px solid var(--border-soft)',
                  background: s.isCurrent
                    ? 'rgba(0, 113, 227, 0.04)'
                    : 'var(--surface)',
                }}
              >
                <div style={{ minWidth: 0, flex: '1 1 220px' }}>
                  <div className="flex-inline-wrap" style={{ gap: 8 }}>
                    {isMobileUa ? (
                      <Smartphone
                        size={14}
                        strokeWidth={1.65}
                        color="var(--muted)"
                      />
                    ) : (
                      <Laptop
                        size={14}
                        strokeWidth={1.65}
                        color="var(--muted)"
                      />
                    )}
                    <span style={{ fontSize: 13.5, fontWeight: 600 }}>
                      {s.deviceLabel}
                    </span>
                    {s.isCurrent && (
                      <span className="pill pill-accent pill-xs">当前设备</span>
                    )}
                  </div>
                  <div
                    style={{
                      fontSize: 12,
                      color: 'var(--meta)',
                      marginTop: 4,
                      wordBreak: 'break-all',
                    }}
                  >
                    IP {s.ip} · 最近活跃 {formatTimeShort(s.lastSeenAt)} · 过期{' '}
                    {formatTimeShort(s.expiresAt)}
                  </div>
                </div>

                {!s.isCurrent && (
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    style={{ minHeight: btnMinH, flexShrink: 0 }}
                    disabled={revokingId === s.id}
                    onClick={() => void handleRevokeOne(s)}
                  >
                    {revokingId === s.id ? (
                      <span className="spinner" />
                    ) : (
                      <LogOut size={13} strokeWidth={1.65} />
                    )}
                    下线
                  </button>
                )}
              </div>
            );
          })}
        </div>
      )}
    </>
  );

  if (compact) {
    return (
      <div
        style={{
          marginTop: 18,
          paddingTop: 18,
          borderTop: '1px solid var(--border-soft)',
        }}
      >
        {innerContent}
      </div>
    );
  }

  return <div className="card">{innerContent}</div>;
}
