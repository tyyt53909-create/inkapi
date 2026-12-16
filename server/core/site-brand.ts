/**
 * 白标站点品牌（对外销售落地页 `site/` 使用）。
 * 独立存放在 settings 表的 `site_brand` 键，不进入 SystemSettings，
 * 避免影响路由 / 计费 / 配置导入导出等热路径。全部字段都是公开信息。
 */
import type { FlashDatabase } from '../db/sqlite.js';

export const SITE_BRAND_SETTING_KEY = 'site_brand';

export interface SiteBrandSettings {
  name: string;
  nameEn: string;
  logoUrl: string;
  accent: string;
  headline: string;
  headlineEn: string;
  subline: string;
  sublineEn: string;
  contactEmail: string;
  contactTelegram: string;
  contactWechat: string;
  poweredBy: boolean;
  updatedAt: number | null;
}

export const DEFAULT_SITE_BRAND: SiteBrandSettings = {
  name: '',
  nameEn: '',
  logoUrl: '',
  accent: '',
  headline: '',
  headlineEn: '',
  subline: '',
  sublineEn: '',
  contactEmail: '',
  contactTelegram: '',
  contactWechat: '',
  poweredBy: true,
  updatedAt: null,
};

export const SITE_BRAND_LIMITS = {
  name: 40,
  headline: 60,
  subline: 160,
  logoUrl: 512,
  contact: 80,
} as const;

const HEX_COLOR_RE = /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i;
const EMAIL_RE = /^[^\s@<>"']{1,64}@[^\s@<>"']{1,190}\.[a-z]{2,24}$/i;
const TELEGRAM_RE = /^@?[A-Za-z0-9_]{3,40}$/;

/** 去掉控制字符与尖括号，按长度截断 */
function cleanText(value: unknown, max: number): string {
  if (typeof value !== 'string') return '';
  return value
    .replace(/[\u0000-\u001f\u007f<>]/g, '')
    .trim()
    .slice(0, max);
}

/** Logo 只允许 https:// 绝对地址或站内 `/` 开头的相对路径（禁止 `//`、`javascript:`、`data:`） */
export function isSafeLogoUrl(value: string): boolean {
  if (!value) return true;
  if (value.length > SITE_BRAND_LIMITS.logoUrl) return false;
  if (/^\/(?!\/)[A-Za-z0-9._~\-/%]+$/.test(value)) return !value.includes('..');
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password;
  } catch {
    return false;
  }
}

export function sanitizeSiteBrand(
  raw: unknown,
  fallback: SiteBrandSettings = DEFAULT_SITE_BRAND,
): SiteBrandSettings {
  if (!raw || typeof raw !== 'object') return { ...fallback };
  const o = raw as Partial<Record<keyof SiteBrandSettings, unknown>>;
  const pick = (key: keyof SiteBrandSettings, max: number): string =>
    o[key] === undefined ? (fallback[key] as string) : cleanText(o[key], max);

  const logoUrl = pick('logoUrl', SITE_BRAND_LIMITS.logoUrl);
  const accent = pick('accent', 7);
  const contactEmail = pick('contactEmail', SITE_BRAND_LIMITS.contact);
  const contactTelegram = pick('contactTelegram', 41);

  return {
    name: pick('name', SITE_BRAND_LIMITS.name),
    nameEn: pick('nameEn', SITE_BRAND_LIMITS.name),
    logoUrl: isSafeLogoUrl(logoUrl) ? logoUrl : fallback.logoUrl,
    accent: !accent || HEX_COLOR_RE.test(accent) ? accent : fallback.accent,
    headline: pick('headline', SITE_BRAND_LIMITS.headline),
    headlineEn: pick('headlineEn', SITE_BRAND_LIMITS.headline),
    subline: pick('subline', SITE_BRAND_LIMITS.subline),
    sublineEn: pick('sublineEn', SITE_BRAND_LIMITS.subline),
    contactEmail: !contactEmail || EMAIL_RE.test(contactEmail) ? contactEmail : fallback.contactEmail,
    contactTelegram: !contactTelegram || TELEGRAM_RE.test(contactTelegram) ? contactTelegram : fallback.contactTelegram,
    contactWechat: pick('contactWechat', SITE_BRAND_LIMITS.contact),
    poweredBy: typeof o.poweredBy === 'boolean' ? o.poweredBy : fallback.poweredBy,
    updatedAt: typeof o.updatedAt === 'number' && Number.isFinite(o.updatedAt) ? o.updatedAt : fallback.updatedAt,
  };
}

/** 校验补丁，返回第一条可读错误；全部合法时返回 null */
export function validateSiteBrandPatch(patch: Record<string, unknown>): string | null {
  const text = (k: string) => (typeof patch[k] === 'string' ? (patch[k] as string).trim() : '');
  if (patch.logoUrl !== undefined && !isSafeLogoUrl(text('logoUrl'))) {
    return 'Logo 地址只支持 https:// 链接或以 / 开头的站内路径';
  }
  if (patch.accent !== undefined && text('accent') && !HEX_COLOR_RE.test(text('accent'))) {
    return '主色需为 #RGB 或 #RRGGBB 格式';
  }
  if (patch.contactEmail !== undefined && text('contactEmail') && !EMAIL_RE.test(text('contactEmail'))) {
    return '联系邮箱格式无效';
  }
  if (patch.contactTelegram !== undefined && text('contactTelegram') && !TELEGRAM_RE.test(text('contactTelegram'))) {
    return 'Telegram 用户名只能包含字母、数字与下划线（3–40 位）';
  }
  return null;
}

export function readSiteBrand(db: FlashDatabase): SiteBrandSettings {
  return sanitizeSiteBrand(db.getSettingRaw<unknown>(SITE_BRAND_SETTING_KEY));
}

export function writeSiteBrand(
  db: FlashDatabase,
  patch: Partial<SiteBrandSettings>,
): SiteBrandSettings {
  const current = readSiteBrand(db);
  const next = sanitizeSiteBrand({ ...current, ...patch, updatedAt: Date.now() }, current);
  db.setSettingRaw(SITE_BRAND_SETTING_KEY, next);
  return next;
}
