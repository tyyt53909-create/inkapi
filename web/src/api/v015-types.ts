import type { WebhookProvider } from './domain-types';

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

export interface MeAnnouncementsResponse {
  active: ActiveAnnouncementView | null;
  items: UserAnnouncementItem[];
  total: number;
}

export interface UserAlertSettingsView {
  lowBalanceEnabled: boolean;
  lowBalanceThresholdCredits: number;
  isCurrentlyLowBalance: boolean;
  currentSpendableCredits: number | null;
  webhookEnabled: boolean;
  webhookProvider: WebhookProvider;
  hasWebhookUrl: boolean;
  maskedWebhookUrl: string;
  telegramChatId: string;
  lastLowBalanceNotifiedAt: number | null;
}

export interface UpdateUserAlertsPayload {
  lowBalanceEnabled?: boolean;
  lowBalanceThresholdCredits?: number;
  webhookEnabled?: boolean;
  webhookProvider?: WebhookProvider;
  webhookUrl?: string;
  clearWebhookUrl?: boolean;
  telegramChatId?: string;
}

export function formatModelAliasesText(
  aliases?: Record<string, string> | null,
): string {
  if (!aliases) return '';
  return Object.entries(aliases)
    .map(([src, dst]) => `${src}=${dst}`)
    .join('\n');
}

export function parseModelAliasesText(
  raw: string,
): { ok: true; aliases: Record<string, string> } | { ok: false; error: string } {
  const lines = raw
    .split(/[\r\n]+/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (lines.length > 20) {
    return { ok: false, error: '单个子 Key 最多配置 20 条模型别名映射' };
  }
  const asciiRe = /^[\x21-\x7e]+$/;
  const seenLower = new Set<string>();
  const out: Record<string, string> = {};
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    const sepMatch = /^([^=>]+?)\s*(?:=|->)\s*(.+)$/.exec(line);
    if (!sepMatch) {
      return {
        ok: false,
        error: `第 ${i + 1} 行格式无效，请使用「源模型=目标模型」（如 claude-*=deepseek-v4.1-flash）`,
      };
    }
    const src = sepMatch[1]!.trim();
    const dst = sepMatch[2]!.trim();
    if (!src || !dst) {
      return {
        ok: false,
        error: `第 ${i + 1} 行源模型或目标模型不能为空`,
      };
    }
    if (!asciiRe.test(src) || !asciiRe.test(dst)) {
      return {
        ok: false,
        error: `第 ${i + 1} 行模型名仅支持不含空格的可见 ASCII 字符`,
      };
    }
    if (dst.includes('*')) {
      return {
        ok: false,
        error: `第 ${i + 1} 行目标模型 "${dst}" 需为具体模型名，不支持通配符 *`,
      };
    }
    const lowerSrc = src.toLowerCase();
    if (seenLower.has(lowerSrc)) {
      return {
        ok: false,
        error: `第 ${i + 1} 行存在重复的源模型 "${src}"`,
      };
    }
    seenLower.add(lowerSrc);
    out[src] = dst;
  }
  return { ok: true, aliases: out };
}
