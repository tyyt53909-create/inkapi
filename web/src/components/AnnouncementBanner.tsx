import {
  AlertTriangle,
  ArrowUpRight,
  Bell,
  Gift,
  History,
  Sparkles,
  X,
} from 'lucide-react';
import { useEffect, useState } from 'react';
import type { ActiveAnnouncementView, UserAlertSettingsView } from '../api';

const DISMISSED_STORAGE_PREFIX = 'fs_dismissed_ann_';

function isSafeExternalUrl(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return false;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

export function AnnouncementBanner(props: {
  announcement?: ActiveAnnouncementView | null;
  lowBalanceAlert?: UserAlertSettingsView | null;
  unitName?: string;
  isMobile?: boolean;
  onOpenRedeem?: () => void;
  onOpenAlertSettings?: () => void;
  onOpenHistory?: () => void;
}) {
  const { announcement, lowBalanceAlert, unitName = '积分', isMobile } = props;
  const [dismissedId, setDismissedId] = useState<string | null>(null);

  useEffect(() => {
    if (!announcement?.id) return;
    try {
      const stored = window.localStorage.getItem(
        `${DISMISSED_STORAGE_PREFIX}${announcement.id}`,
      );
      setDismissedId(stored === '1' ? announcement.id : null);
    } catch {
      setDismissedId(null);
    }
  }, [announcement?.id]);

  const dismissAnnouncement = (id: string) => {
    setDismissedId(id);
    try {
      window.localStorage.setItem(`${DISMISSED_STORAGE_PREFIX}${id}`, '1');
    } catch {
      // Ignore storage quota errors
    }
  };

  const showAnnouncement = Boolean(
    announcement &&
      announcement.id !== dismissedId &&
      (announcement.title.trim() || announcement.content.trim()),
  );
  const showLowBalance = Boolean(lowBalanceAlert?.isCurrentlyLowBalance);

  if (!showAnnouncement && !showLowBalance) {
    return null;
  }

  const btnMinH = isMobile ? 44 : 30;

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 10, marginBottom: 14 }}>
      {showAnnouncement && announcement && (
        <div
          role="status"
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            flexWrap: 'wrap',
            gap: 10,
            padding: isMobile ? '12px 14px' : '10px 16px',
            borderRadius: 'var(--radius-md)',
            background: 'var(--bg)',
            border:
              announcement.level === 'warning'
                ? '1px solid rgba(217, 119, 6, 0.35)'
                : announcement.level === 'highlight'
                  ? '1px solid rgba(0, 113, 227, 0.28)'
                  : '1px solid var(--border-soft)',
          }}
        >
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 10,
              flex: '1 1 240px',
              minWidth: 0,
            }}
          >
            {announcement.level === 'warning' ? (
              <AlertTriangle
                size={16}
                strokeWidth={1.65}
                color="var(--warn)"
                style={{ flexShrink: 0 }}
              />
            ) : announcement.level === 'highlight' ? (
              <Sparkles
                size={16}
                strokeWidth={1.65}
                color="var(--accent)"
                style={{ flexShrink: 0 }}
              />
            ) : (
              <Bell
                size={16}
                strokeWidth={1.65}
                color="var(--muted)"
                style={{ flexShrink: 0 }}
              />
            )}
            <div style={{ fontSize: 13, lineHeight: 1.5, minWidth: 0 }}>
              {announcement.title && (
                <strong style={{ fontWeight: 600, color: 'var(--fg)', marginRight: 6 }}>
                  {announcement.title}
                </strong>
              )}
              {announcement.content && (
                <span style={{ color: 'var(--fg-2)' }}>{announcement.content}</span>
              )}
            </div>
          </div>

          <div className="flex-inline-wrap" style={{ gap: 6 }}>
            {props.onOpenHistory && (
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                style={{ minHeight: btnMinH }}
                onClick={props.onOpenHistory}
              >
                <History size={13} strokeWidth={1.7} />
                历史公告
              </button>
            )}
            {isSafeExternalUrl(announcement.linkUrl) && (
              <a
                href={announcement.linkUrl.trim()}
                target="_blank"
                rel="noopener noreferrer"
                className="btn btn-secondary btn-sm"
                style={{ minHeight: btnMinH, textDecoration: 'none' }}
              >
                {announcement.linkLabel?.trim() || '查看详情'}
                <ArrowUpRight size={13} strokeWidth={1.65} />
              </a>
            )}
            <button
              type="button"
              className="btn btn-ghost btn-icon"
              style={{
                width: isMobile ? 44 : 28,
                height: isMobile ? 44 : 28,
              }}
              onClick={() => dismissAnnouncement(announcement.id)}
              aria-label="关闭公告"
              title="不再显示此条公告"
            >
              <X size={14} strokeWidth={1.65} />
            </button>
          </div>
        </div>
      )}

      {showLowBalance && lowBalanceAlert && (
        <div
          role="alert"
          className="tabular"
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            flexWrap: 'wrap',
            gap: 10,
            padding: isMobile ? '12px 14px' : '10px 16px',
            borderRadius: 'var(--radius-md)',
            background: 'var(--bg)',
            border: '1px solid rgba(217, 119, 6, 0.35)',
          }}
        >
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 10,
              flex: '1 1 240px',
              minWidth: 0,
              fontSize: 13,
            }}
          >
            <AlertTriangle
              size={16}
              strokeWidth={1.65}
              color="var(--warn)"
              style={{ flexShrink: 0 }}
            />
            <span>
              可用余额剩余{' '}
              <strong>
                {lowBalanceAlert.currentSpendableCredits ?? 0} {unitName}
              </strong>
              （低于预警线 {lowBalanceAlert.lowBalanceThresholdCredits} {unitName}）
            </span>
          </div>

          <div className="flex-inline-wrap" style={{ gap: 8 }}>
            {props.onOpenAlertSettings && (
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                style={{ minHeight: btnMinH }}
                onClick={props.onOpenAlertSettings}
              >
                预警设置
              </button>
            )}
            {props.onOpenRedeem && (
              <button
                type="button"
                className="btn btn-primary btn-sm"
                style={{ minHeight: btnMinH }}
                onClick={props.onOpenRedeem}
              >
                <Gift size={13} strokeWidth={1.7} />
                兑换{unitName}
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
