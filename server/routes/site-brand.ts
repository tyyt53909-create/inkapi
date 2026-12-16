import { Hono } from 'hono';
import { z } from 'zod';
import {
  readSiteBrand,
  SITE_BRAND_LIMITS,
  validateSiteBrandPatch,
  writeSiteBrand,
} from '../core/site-brand.js';
import type { FlashDatabase } from '../db/sqlite.js';

export interface SiteBrandRoutesDeps {
  db: FlashDatabase;
}

const patchSchema = z
  .object({
    name: z.string().max(SITE_BRAND_LIMITS.name),
    nameEn: z.string().max(SITE_BRAND_LIMITS.name),
    logoUrl: z.string().max(SITE_BRAND_LIMITS.logoUrl),
    accent: z.string().max(7),
    headline: z.string().max(SITE_BRAND_LIMITS.headline),
    headlineEn: z.string().max(SITE_BRAND_LIMITS.headline),
    subline: z.string().max(SITE_BRAND_LIMITS.subline),
    sublineEn: z.string().max(SITE_BRAND_LIMITS.subline),
    contactEmail: z.string().max(SITE_BRAND_LIMITS.contact),
    contactTelegram: z.string().max(41),
    contactWechat: z.string().max(SITE_BRAND_LIMITS.contact),
    poweredBy: z.boolean(),
  })
  .partial()
  .strict();

/** 运营端：读取 / 更新白标品牌（挂在 operatorGuard 之后） */
export function createSiteBrandRoutes(deps: SiteBrandRoutesDeps): Hono {
  const router = new Hono();

  router.get('/', (c) => c.json({ brand: readSiteBrand(deps.db) }));

  router.put('/', async (c) => {
    const body = await c.req.json().catch(() => null);
    const parsed = patchSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: 'invalid_site_brand', message: '品牌设置字段无效或超出长度限制' }, 400);
    }
    const message = validateSiteBrandPatch(parsed.data);
    if (message) {
      return c.json({ error: 'invalid_site_brand', message }, 400);
    }
    return c.json({ brand: writeSiteBrand(deps.db, parsed.data) });
  });

  return router;
}

/** 公开端：销售落地页读取品牌（全部字段均为公开展示信息） */
export function createPublicSiteBrandRoutes(deps: SiteBrandRoutesDeps): Hono {
  const router = new Hono();
  router.get('/brand', (c) => {
    const { updatedAt: _updatedAt, ...brand } = readSiteBrand(deps.db);
    c.header('Cache-Control', 'public, max-age=30, stale-while-revalidate=60');
    return c.json({ brand });
  });
  return router;
}
