import { Hono } from 'hono';
import { getCachedPublicStatus } from '../core/public-status.js';
import { getPublicFaqResponseData } from '../core/ux-corpus.js';
import type { FlashRepository } from '../db/repositories.js';
import type { FlashDatabase } from '../db/sqlite.js';
import type { RuntimeState } from '../core/runtime-state.js';

export interface PublicRoutesDeps {
  db: FlashDatabase;
  repo: FlashRepository;
  runtime: RuntimeState;
}

export function createPublicRoutes(deps: PublicRoutesDeps): Hono {
  const router = new Hono();

  router.get('/faq', (c) => {
    const { json, etag } = getPublicFaqResponseData();
    const ifNoneMatch = c.req.header('if-none-match')?.trim();
    if (ifNoneMatch && (ifNoneMatch === etag || ifNoneMatch === `W/${etag}`)) {
      return new Response(null, {
        status: 304,
        headers: {
          ETag: etag,
          'Cache-Control': 'public, max-age=60',
        },
      });
    }
    return new Response(json, {
      status: 200,
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        ETag: etag,
        'Cache-Control': 'public, max-age=60',
      },
    });
  });

  router.get('/status', () => {
    const { json, cacheHit } = getCachedPublicStatus({
      db: deps.db,
      repo: deps.repo,
      runtime: deps.runtime,
    });
    return new Response(json, {
      status: 200,
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'public, max-age=15, stale-while-revalidate=15',
        'X-Flash-Cache': cacheHit ? 'HIT' : 'MISS',
      },
    });
  });

  return router;
}
