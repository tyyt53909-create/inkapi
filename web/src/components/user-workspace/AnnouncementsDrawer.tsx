import {
  AlertTriangle,
  ArrowUpRight,
  Bell,
  Clock,
  History,
  Megaphone,
  RefreshCw,
  Sparkles,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  api,
  type ActiveAnnouncementView,
  type AnnouncementLevel,
  type UserAnnouncementItem,
} from '../../api';
import { useI18n } from '../../i18n';
import { SheetDrawer } from '../SheetDrawer';

export const SEEN_ANNOUNCEMENT_STORAGE_KEY = 'fs_seen_ann_id';

type ScopeFilter = 'all' | 'active' | 'history';
type LevelFilter = 'all' | AnnouncementLevel;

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

function formatDateTime(epochMs: number, isEn: boolean): string {
  if (!epochMs || !Number.isFinite(epochMs)) return isEn ? 'Just now' : '刚刚';
  try {
    const d = new Date(epochMs);
    const pad = (n: number) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  } catch {
    return '';
  }
}

function formatRelativeTime(epochMs: number, isEn: boolean): string {
  if (!epochMs || !Number.isFinite(epochMs)) return '';
  const diffMin = Math.max(0, Math.floor((Date.now() - epochMs) / 60_000));
  if (diffMin < 1) return isEn ? 'Just now' : '刚刚';
  if (diffMin < 60) return isEn ? `${diffMin}m ago` : `${diffMin} 分钟前`;
  const diffH = Math.floor(diffMin / 60);
  if (diffH < 24) return isEn ? `${diffH}h ago` : `${diffH} 小时前`;
  const diffD = Math.floor(diffH / 24);
  if (diffD < 30) return isEn ? `${diffD}d ago` : `${diffD} 天前`;
  return formatDateTime(epochMs, isEn);
}

function renderLevelIcon(level: AnnouncementLevel, size = 15) {
  if (level === 'warning') {
    return (
      <AlertTriangle
        size={size}
        strokeWidth={1.8}
        color="var(--warn)"
        style={{ flexShrink: 0 }}
      />
    );
  }
  if (level === 'highlight') {
    return (
      <Sparkles
        size={size}
        strokeWidth={1.8}
        color="var(--accent)"
        style={{ flexShrink: 0 }}
      />
    );
  }
  return (
    <Bell
      size={size}
      strokeWidth={1.8}
      color="var(--muted)"
      style={{ flexShrink: 0 }}
    />
  );
}

function levelLabel(level: AnnouncementLevel, isEn: boolean): string {
  if (level === 'warning') return isEn ? 'Maintenance / Alert' : '维护 / 预警';
  if (level === 'highlight') return isEn ? 'Release / Feature' : '新模型 / 新特性';
  return isEn ? 'Notice' : '常规通知';
}

function statusLabel(status: UserAnnouncementItem['status'], isEn: boolean): string {
  if (status === 'active') return isEn ? 'Active Now' : '当前生效';
  if (status === 'expired') return isEn ? 'Expired' : '已到期';
  return isEn ? 'Archived' : '历史归档';
}

export interface AnnouncementsDrawerProps {
  open: boolean;
  onClose: () => void;
  initialActive?: ActiveAnnouncementView | null;
  initialItems?: UserAnnouncementItem[];
  onSeenLatest?: (id: string) => void;
}

export function AnnouncementsDrawer(props: AnnouncementsDrawerProps) {
  const { open, onClose, initialActive, initialItems = [], onSeenLatest } = props;
  const { isEn } = useI18n();

  const [items, setItems] = useState<UserAnnouncementItem[]>(initialItems);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [scope, setScope] = useState<ScopeFilter>('all');
  const [levelFilter, setLevelFilter] = useState<LevelFilter>('all');

  useEffect(() => {
    if (initialItems.length > 0) {
      setItems(initialItems);
    } else if (initialActive) {
      setItems([
        {
          ...initialActive,
          publishedAt: initialActive.updatedAt || Date.now(),
          status: 'active',
        },
      ]);
    }
  }, [initialItems, initialActive]);

  const fetchAnnouncements = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const res = await api.getMeAnnouncements();
      setItems(res.items ?? []);
      const latestId = res.active?.id ?? res.items?.[0]?.id;
      if (latestId) {
        try {
          window.localStorage.setItem(SEEN_ANNOUNCEMENT_STORAGE_KEY, latestId);
        } catch {
          // Ignore storage quota errors
        }
        onSeenLatest?.(latestId);
      }
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : isEn
            ? 'Failed to load platform announcements'
            : '加载平台公告失败',
      );
    } finally {
      setLoading(false);
    }
  }, [isEn, onSeenLatest]);

  useEffect(() => {
    if (!open) return;
    void fetchAnnouncements();
  }, [open, fetchAnnouncements]);

  const activeItem = useMemo(
    () => items.find((i) => i.status === 'active') ?? null,
    [items],
  );
  const historyItems = useMemo(
    () => items.filter((i) => i.status !== 'active'),
    [items],
  );

  const filteredItems = useMemo(() => {
    return items.filter((item) => {
      if (scope === 'active' && item.status !== 'active') return false;
      if (scope === 'history' && item.status === 'active') return false;
      if (levelFilter !== 'all' && item.level !== levelFilter) return false;
      return true;
    });
  }, [items, scope, levelFilter]);

  return (
    <SheetDrawer
      open={open}
      onClose={onClose}
      size="md"
      title={isEn ? 'Platform Announcements' : '平台公告中心'}
      subtitle={
        isEn
          ? 'Latest active platform notices, model releases, and archived maintenance history.'
          : '查看最新生效的平台公告、新模型上线动态及历史归档通知。'
      }
      headerExtra={
        <button
          type="button"
          className="btn btn-secondary btn-sm"
          onClick={() => void fetchAnnouncements()}
          disabled={loading}
        >
          <RefreshCw
            size={13}
            strokeWidth={1.8}
            className={loading ? 'icon-spin' : ''}
          />
          {isEn ? 'Refresh' : '刷新'}
        </button>
      }
    >
      <div className="ann-drawer-stack">
        {/* Highlighted Latest Active Announcement Hero */}
        {activeItem && (
          <section className={`ann-hero-card is-${activeItem.level}`}>
            <div className="ann-hero-top">
              <span className="ann-hero-badge">
                <Megaphone size={12} strokeWidth={2} />
                {isEn ? 'Latest Active' : '最新生效公告'}
              </span>
              <span className="pill pill-neutral pill-xs">
                {levelLabel(activeItem.level, isEn)}
              </span>
              <span className="ann-time-meta tabular">
                <Clock size={11} strokeWidth={1.8} />
                {formatRelativeTime(activeItem.updatedAt || activeItem.publishedAt, isEn)}
              </span>
            </div>

            {activeItem.title && (
              <h3 className="ann-hero-title">{activeItem.title}</h3>
            )}
            {activeItem.content && (
              <p className="ann-hero-body">{activeItem.content}</p>
            )}

            <div className="ann-hero-foot">
              <span className="ann-date-exact tabular">
                {isEn ? 'Published' : '发布时间'}：
                {formatDateTime(activeItem.publishedAt || activeItem.updatedAt, isEn)}
                {activeItem.expiresAt
                  ? ` · ${isEn ? 'Expires' : '截止'} ${formatDateTime(activeItem.expiresAt, isEn)}`
                  : ''}
              </span>
              {isSafeExternalUrl(activeItem.linkUrl) && (
                <a
                  href={activeItem.linkUrl.trim()}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="btn btn-primary btn-sm"
                  style={{ textDecoration: 'none' }}
                >
                  {activeItem.linkLabel?.trim() || (isEn ? 'Learn More' : '查看详情')}
                  <ArrowUpRight size={13} strokeWidth={1.9} />
                </a>
              )}
            </div>
          </section>
        )}

        {/* Scope & Level Filter Toolbar */}
        <div className="ann-filter-toolbar">
          <div className="segmented" role="tablist" aria-label={isEn ? 'Announcement Scope' : '公告范围'}>
            <button
              type="button"
              role="tab"
              aria-selected={scope === 'all'}
              className={`segmented-btn${scope === 'all' ? ' active' : ''}`}
              onClick={() => setScope('all')}
            >
              {isEn ? `All (${items.length})` : `全部 (${items.length})`}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={scope === 'active'}
              className={`segmented-btn${scope === 'active' ? ' active' : ''}`}
              onClick={() => setScope('active')}
            >
              {isEn
                ? `Active (${activeItem ? 1 : 0})`
                : `当前生效 (${activeItem ? 1 : 0})`}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={scope === 'history'}
              className={`segmented-btn${scope === 'history' ? ' active' : ''}`}
              onClick={() => setScope('history')}
            >
              {isEn
                ? `History (${historyItems.length})`
                : `历史公告 (${historyItems.length})`}
            </button>
          </div>

          <div className="ann-level-chips" role="group" aria-label={isEn ? 'Level filter' : '级别筛选'}>
            {(
              [
                ['all', isEn ? 'All Levels' : '全部级别'],
                ['highlight', isEn ? 'Release' : '新特性'],
                ['warning', isEn ? 'Alert' : '维护预警'],
                ['info', isEn ? 'Notice' : '常规通知'],
              ] as const
            ).map(([val, label]) => (
              <button
                key={val}
                type="button"
                className={`uwp-filter-chip${levelFilter === val ? ' is-active' : ''}`}
                onClick={() => setLevelFilter(val)}
              >
                {label}
              </button>
            ))}
          </div>
        </div>

        {error && <div className="inline-error-bar">{error}</div>}

        {/* Chronological Timeline List */}
        {filteredItems.length === 0 ? (
          <div className="ann-empty-state">
            <div className="ann-empty-icon">
              <History size={22} strokeWidth={1.6} />
            </div>
            <div className="ann-empty-title">
              {items.length === 0
                ? isEn
                  ? 'No platform announcements yet'
                  : '暂无平台公告'
                : isEn
                  ? 'No announcements match the current filter'
                  : '当前筛选条件下暂无公告'}
            </div>
            <div className="ann-empty-desc">
              {items.length === 0
                ? isEn
                  ? 'When operators publish model launches, pricing updates, or maintenance notices, both active and historical announcements will appear here.'
                  : '平台发布新模型上线、维护排期或资费变更公告后，最新公告与历史归档将自动沉淀于此，方便随时回看。'
                : isEn
                  ? 'Try switching back to All announcements to inspect full history.'
                  : '可以切换回「全部」查看完整的平台公告记录。'}
            </div>
          </div>
        ) : (
          <div className="ann-timeline">
            {filteredItems.map((item) => (
              <article
                key={item.id}
                className={`ann-timeline-card is-${item.level}${item.status === 'active' ? ' is-current' : ''}`}
              >
                <div className="ann-timeline-head">
                  <div className="ann-timeline-head-left">
                    {renderLevelIcon(item.level, 14)}
                    <span
                      className={`pill pill-xs ${
                        item.status === 'active'
                          ? 'pill-success'
                          : item.status === 'expired'
                            ? 'pill-warn'
                            : 'pill-neutral'
                      }`}
                    >
                      {statusLabel(item.status, isEn)}
                    </span>
                    <span className="pill pill-neutral pill-xs">
                      {levelLabel(item.level, isEn)}
                    </span>
                  </div>
                  <span className="ann-timeline-date tabular">
                    {formatDateTime(item.publishedAt || item.updatedAt, isEn)}
                  </span>
                </div>

                {item.title && (
                  <h4 className="ann-timeline-title">{item.title}</h4>
                )}
                {item.content && (
                  <p className="ann-timeline-body">{item.content}</p>
                )}

                <div className="ann-timeline-foot">
                  <span className="ann-timeline-meta tabular">
                    {item.expiresAt
                      ? `${isEn ? 'Valid until' : '有效期至'} ${formatDateTime(item.expiresAt, isEn)}`
                      : isEn
                        ? 'Long-term notice'
                        : '长期有效'}
                  </span>
                  {isSafeExternalUrl(item.linkUrl) && (
                    <a
                      href={item.linkUrl.trim()}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="btn btn-secondary btn-sm"
                      style={{ textDecoration: 'none' }}
                    >
                      {item.linkLabel?.trim() || (isEn ? 'Details' : '查看详情')}
                      <ArrowUpRight size={12} strokeWidth={1.8} />
                    </a>
                  )}
                </div>
              </article>
            ))}
          </div>
        )}
      </div>
    </SheetDrawer>
  );
}
