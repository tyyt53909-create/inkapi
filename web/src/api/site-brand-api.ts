import { requestJson } from './http';

/** 白标销售落地页品牌（对应服务端 `server/core/site-brand.ts`） */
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

export type SiteBrandPatch = Partial<Omit<SiteBrandSettings, 'updatedAt'>>;

export function getSiteBrand(): Promise<{ brand: SiteBrandSettings }> {
  return requestJson('/api/site-brand');
}

export function updateSiteBrand(
  patch: SiteBrandPatch,
): Promise<{ brand: SiteBrandSettings }> {
  return requestJson('/api/site-brand', {
    method: 'PUT',
    body: JSON.stringify(patch),
  });
}
