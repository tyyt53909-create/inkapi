import crypto from 'node:crypto';

export type AnnouncementLevel = 'info' | 'warning' | 'highlight';

export interface SystemAnnouncementSettings {
  enabled: boolean;
  id: string;
  level: AnnouncementLevel;
  title: string;
  content: string;
  linkUrl: string;
  linkLabel: string;
  expiresAt: number | null;
  updatedAt: number;
}

export interface ActiveAnnouncementView {
  id: string;
  level: AnnouncementLevel;
  title: string;
  content: string;
  linkUrl: string;
  linkLabel: string;
  expiresAt: number | null;
  updatedAt: number;
}

export interface AnnouncementHistoryItem extends ActiveAnnouncementView {
  publishedAt: number;
  archivedAt: number | null;
}

export type UserAnnouncementStatus = 'active' | 'expired' | 'archived';

export interface UserAnnouncementItem extends ActiveAnnouncementView {
  publishedAt: number;
  status: UserAnnouncementStatus;
}

export const DEFAULT_ANNOUNCEMENT_SETTINGS: SystemAnnouncementSettings = {
  enabled: false,
  id: 'ann_default',
  level: 'info',
  title: '',
  content: '',
  linkUrl: '',
  linkLabel: '',
  expiresAt: null,
  updatedAt: 0,
};

export function sanitizeAnnouncementLinkUrl(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed) return '';
  try {
    const u = new URL(trimmed);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') {
      return '';
    }
    return trimmed.slice(0, 512);
  } catch {
    return '';
  }
}

export function sanitizeAnnouncementSettings(
  raw: unknown,
  fallback: SystemAnnouncementSettings = DEFAULT_ANNOUNCEMENT_SETTINGS,
): SystemAnnouncementSettings {
  if (!raw || typeof raw !== 'object') {
    return { ...fallback };
  }
  const obj = raw as Partial<SystemAnnouncementSettings>;
  const enabled =
    typeof obj.enabled === 'boolean' ? obj.enabled : fallback.enabled;
  const level: AnnouncementLevel =
    obj.level === 'warning' || obj.level === 'highlight' || obj.level === 'info'
      ? obj.level
      : fallback.level;
  const title =
    typeof obj.title === 'string'
      ? obj.title.trim().slice(0, 80)
      : fallback.title;
  const content =
    typeof obj.content === 'string'
      ? obj.content.trim().slice(0, 500)
      : fallback.content;
  const linkUrl =
    obj.linkUrl !== undefined
      ? sanitizeAnnouncementLinkUrl(obj.linkUrl)
      : fallback.linkUrl;
  const linkLabel =
    typeof obj.linkLabel === 'string'
      ? obj.linkLabel.trim().slice(0, 24)
      : fallback.linkLabel;
  const expiresAt =
    obj.expiresAt === null
      ? null
      : typeof obj.expiresAt === 'number' &&
          Number.isFinite(obj.expiresAt) &&
          obj.expiresAt > 0
        ? Math.round(obj.expiresAt)
        : fallback.expiresAt;
  const updatedAt =
    typeof obj.updatedAt === 'number' &&
    Number.isFinite(obj.updatedAt) &&
    obj.updatedAt >= 0
      ? Math.round(obj.updatedAt)
      : fallback.updatedAt;
  const digest = crypto
    .createHash('sha256')
    .update(`${level}|${title}|${content}|${linkUrl}|${linkLabel}`)
    .digest('hex')
    .slice(0, 12);
  const id = title || content ? `ann_${digest}` : 'ann_default';
  return {
    enabled,
    id,
    level,
    title,
    content,
    linkUrl,
    linkLabel,
    expiresAt,
    updatedAt,
  };
}

export function resolveActiveAnnouncement(
  announcement: SystemAnnouncementSettings | undefined | null,
  now = Date.now(),
): ActiveAnnouncementView | null {
  if (!announcement || !announcement.enabled) return null;
  if (!announcement.title.trim() && !announcement.content.trim()) return null;
  if (
    typeof announcement.expiresAt === 'number' &&
    Number.isFinite(announcement.expiresAt) &&
    now >= announcement.expiresAt
  ) {
    return null;
  }
  return {
    id: announcement.id,
    level: announcement.level,
    title: announcement.title,
    content: announcement.content,
    linkUrl: sanitizeAnnouncementLinkUrl(announcement.linkUrl),
    linkLabel: announcement.linkLabel,
    expiresAt: announcement.expiresAt,
    updatedAt: announcement.updatedAt,
  };
}

const MAX_ANNOUNCEMENT_HISTORY = 50;

export function sanitizeAnnouncementHistory(
  raw: unknown,
): AnnouncementHistoryItem[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: AnnouncementHistoryItem[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue;
    const obj = entry as Partial<AnnouncementHistoryItem>;
    const sanitized = sanitizeAnnouncementSettings(
      {
        enabled: true,
        level: obj.level,
        title: obj.title,
        content: obj.content,
        linkUrl: obj.linkUrl,
        linkLabel: obj.linkLabel,
        expiresAt: obj.expiresAt ?? null,
        updatedAt: obj.updatedAt ?? 0,
      },
      DEFAULT_ANNOUNCEMENT_SETTINGS,
    );
    if (!sanitized.title && !sanitized.content) continue;
    const id =
      typeof obj.id === 'string' && obj.id.trim()
        ? obj.id.trim().slice(0, 48)
        : sanitized.id;
    if (seen.has(id)) continue;
    seen.add(id);
    const updatedAt = sanitized.updatedAt || Date.now();
    const publishedAt =
      typeof obj.publishedAt === 'number' &&
      Number.isFinite(obj.publishedAt) &&
      obj.publishedAt > 0
        ? Math.round(obj.publishedAt)
        : updatedAt;
    const archivedAt =
      obj.archivedAt === null
        ? null
        : typeof obj.archivedAt === 'number' &&
            Number.isFinite(obj.archivedAt) &&
            obj.archivedAt > 0
          ? Math.round(obj.archivedAt)
          : null;
    out.push({
      id,
      level: sanitized.level,
      title: sanitized.title,
      content: sanitized.content,
      linkUrl: sanitized.linkUrl,
      linkLabel: sanitized.linkLabel,
      expiresAt: sanitized.expiresAt,
      updatedAt,
      publishedAt,
      archivedAt,
    });
    if (out.length >= MAX_ANNOUNCEMENT_HISTORY) break;
  }
  out.sort((a, b) => b.publishedAt - a.publishedAt || b.updatedAt - a.updatedAt);
  return out;
}

export function upsertAnnouncementHistory(
  history: AnnouncementHistoryItem[],
  next: SystemAnnouncementSettings,
  prev?: SystemAnnouncementSettings,
  now = Date.now(),
): AnnouncementHistoryItem[] {
  const byId = new Map<string, AnnouncementHistoryItem>();
  for (const item of sanitizeAnnouncementHistory(history)) {
    byId.set(item.id, { ...item });
  }

  // Ensure previous non-empty announcement is archived before replacing
  if (
    prev &&
    (prev.title.trim() || prev.content.trim()) &&
    prev.id !== next.id
  ) {
    const existingPrev = byId.get(prev.id);
    byId.set(prev.id, {
      id: prev.id,
      level: prev.level,
      title: prev.title,
      content: prev.content,
      linkUrl: sanitizeAnnouncementLinkUrl(prev.linkUrl),
      linkLabel: prev.linkLabel,
      expiresAt: prev.expiresAt,
      updatedAt: prev.updatedAt || now,
      publishedAt: existingPrev?.publishedAt ?? prev.updatedAt ?? now,
      archivedAt: existingPrev?.archivedAt ?? now,
    });
  }

  // Mark any previously active history entries as archived if a different active announcement is published
  if (next.enabled && (next.title.trim() || next.content.trim())) {
    for (const [id, item] of byId.entries()) {
      if (id !== next.id && item.archivedAt === null) {
        item.archivedAt = now;
      }
    }
  }

  if (next.title.trim() || next.content.trim()) {
    const existing = byId.get(next.id);
    byId.set(next.id, {
      id: next.id,
      level: next.level,
      title: next.title,
      content: next.content,
      linkUrl: sanitizeAnnouncementLinkUrl(next.linkUrl),
      linkLabel: next.linkLabel,
      expiresAt: next.expiresAt,
      updatedAt: next.updatedAt || now,
      publishedAt: existing?.publishedAt ?? (next.updatedAt || now),
      archivedAt: next.enabled ? null : existing?.archivedAt ?? now,
    });
  }

  return Array.from(byId.values())
    .sort((a, b) => b.publishedAt - a.publishedAt || b.updatedAt - a.updatedAt)
    .slice(0, MAX_ANNOUNCEMENT_HISTORY);
}

export function resolveUserAnnouncementFeed(
  announcement: SystemAnnouncementSettings | undefined | null,
  history: AnnouncementHistoryItem[] | undefined | null,
  now = Date.now(),
): UserAnnouncementItem[] {
  const active = resolveActiveAnnouncement(announcement, now);
  const byId = new Map<string, AnnouncementHistoryItem>();

  for (const item of sanitizeAnnouncementHistory(history)) {
    byId.set(item.id, item);
  }

  if (announcement && (announcement.title.trim() || announcement.content.trim())) {
    const existing = byId.get(announcement.id);
    const updatedAt = announcement.updatedAt || existing?.updatedAt || now;
    byId.set(announcement.id, {
      id: announcement.id,
      level: announcement.level,
      title: announcement.title,
      content: announcement.content,
      linkUrl: sanitizeAnnouncementLinkUrl(announcement.linkUrl),
      linkLabel: announcement.linkLabel,
      expiresAt: announcement.expiresAt,
      updatedAt,
      publishedAt: existing?.publishedAt ?? updatedAt,
      archivedAt: announcement.enabled ? null : existing?.archivedAt ?? updatedAt,
    });
  }

  const items: UserAnnouncementItem[] = [];
  for (const item of byId.values()) {
    const isCurrentActive = Boolean(active && active.id === item.id);
    const isExpired = Boolean(
      typeof item.expiresAt === 'number' &&
        Number.isFinite(item.expiresAt) &&
        now >= item.expiresAt,
    );
    const status: UserAnnouncementStatus = isCurrentActive
      ? 'active'
      : isExpired
        ? 'expired'
        : 'archived';
    items.push({
      id: item.id,
      level: item.level,
      title: item.title,
      content: item.content,
      linkUrl: item.linkUrl,
      linkLabel: item.linkLabel,
      expiresAt: item.expiresAt,
      updatedAt: item.updatedAt,
      publishedAt: item.publishedAt,
      status,
    });
  }

  items.sort((a, b) => {
    if (a.status === 'active' && b.status !== 'active') return -1;
    if (b.status === 'active' && a.status !== 'active') return 1;
    return b.publishedAt - a.publishedAt || b.updatedAt - a.updatedAt;
  });

  return items;
}
