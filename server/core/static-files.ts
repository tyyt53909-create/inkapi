import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import type { Context } from 'hono';

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.json': 'application/json; charset=utf-8',
  '.woff2': 'font/woff2',
};

const COMPRESSIBLE_EXTS = new Set([
  '.html',
  '.js',
  '.css',
  '.svg',
  '.json',
  '.ico',
]);

const STATIC_CACHE_MAX_FILES = 100;
const STATIC_CACHE_MAX_BYTES = 10 * 1024 * 1024; // 10 MiB
const GZIP_MIN_BYTES = 1024;
const HASHED_ASSET_BASENAME_RE = /-[a-zA-Z0-9_-]{8,}\.[^./]+$/;

interface CachedStaticFile {
  raw: Buffer;
  gzip: Buffer | null;
  etag: string;
  gzipEtag: string;
  mtimeMs: number;
  size: number;
  contentType: string;
  totalBytes: number;
}

const staticFileCache = new Map<string, CachedStaticFile>();
let staticCacheTotalBytes = 0;

function evictStaticCacheEntry(key: string): void {
  const existing = staticFileCache.get(key);
  if (!existing) return;
  staticFileCache.delete(key);
  staticCacheTotalBytes = Math.max(
    0,
    staticCacheTotalBytes - existing.totalBytes,
  );
}

function loadStaticFile(targetFile: string, stat: fs.Stats): CachedStaticFile {
  const cached = staticFileCache.get(targetFile);
  if (
    cached &&
    cached.mtimeMs === stat.mtimeMs &&
    cached.size === stat.size
  ) {
    return cached;
  }

  const ext = path.extname(targetFile).toLowerCase();
  const contentType = MIME_TYPES[ext] ?? 'application/octet-stream';
  const raw = fs.readFileSync(targetFile);
  const hash = crypto
    .createHash('sha1')
    .update(raw)
    .digest('base64url')
    .slice(0, 16);
  const etag = `"${hash}"`;
  const gzipEtag = `"${hash}-gzip"`;

  let gzip: Buffer | null = null;
  if (COMPRESSIBLE_EXTS.has(ext) && raw.byteLength >= GZIP_MIN_BYTES) {
    const compressed = zlib.gzipSync(raw, { level: 6 });
    if (compressed.byteLength < raw.byteLength) {
      gzip = compressed;
    }
  }

  const totalBytes = raw.byteLength + (gzip ? gzip.byteLength : 0);
  const entry: CachedStaticFile = {
    raw,
    gzip,
    etag,
    gzipEtag,
    mtimeMs: stat.mtimeMs,
    size: stat.size,
    contentType,
    totalBytes,
  };

  // Only cache entries that fit within total cache budget
  if (totalBytes <= STATIC_CACHE_MAX_BYTES) {
    evictStaticCacheEntry(targetFile);
    while (
      staticFileCache.size >= STATIC_CACHE_MAX_FILES ||
      staticCacheTotalBytes + totalBytes > STATIC_CACHE_MAX_BYTES
    ) {
      const oldestKey = staticFileCache.keys().next().value;
      if (oldestKey === undefined) break;
      evictStaticCacheEntry(oldestKey);
    }
    staticFileCache.set(targetFile, entry);
    staticCacheTotalBytes += totalBytes;
  }

  return entry;
}

function isEtagMatch(
  ifNoneMatchHeader: string | undefined,
  etag: string,
): boolean {
  if (!ifNoneMatchHeader) return false;
  const trimmed = ifNoneMatchHeader.trim();
  if (!trimmed) return false;
  if (trimmed === '*') return true;
  const normalizedTarget = etag.replace(/^W\//, '');
  const parts = trimmed.split(',');
  for (const part of parts) {
    const candidate = part.trim().replace(/^W\//, '');
    if (candidate === normalizedTarget) {
      return true;
    }
  }
  return false;
}

function safeStat(filePath: string): fs.Stats | null {
  try {
    return fs.statSync(filePath);
  } catch {
    return null;
  }
}

function buildStaticFileResponse(
  c: Context,
  targetFile: string,
  stat: fs.Stats,
  isImmutableAsset: boolean,
): Response {
  const entry = loadStaticFile(targetFile, stat);
  const cacheControl = isImmutableAsset
    ? 'public, max-age=31536000, immutable'
    : 'no-cache';

  const acceptEncoding = c.req.header('accept-encoding') ?? '';
  const useGzip = entry.gzip !== null && /\bgzip\b/i.test(acceptEncoding);
  const activeEtag = useGzip ? entry.gzipEtag : entry.etag;

  if (isEtagMatch(c.req.header('if-none-match'), activeEtag)) {
    const headers: Record<string, string> = {
      etag: activeEtag,
      'cache-control': cacheControl,
    };
    if (entry.gzip) {
      headers.vary = 'accept-encoding';
    }
    return new Response(null, { status: 304, headers });
  }

  if (useGzip && entry.gzip) {
    return new Response(entry.gzip, {
      status: 200,
      headers: {
        'content-type': entry.contentType,
        'content-encoding': 'gzip',
        'content-length': String(entry.gzip.byteLength),
        vary: 'accept-encoding',
        etag: activeEtag,
        'cache-control': cacheControl,
      },
    });
  }

  const headers: Record<string, string> = {
    'content-type': entry.contentType,
    'content-length': String(entry.raw.byteLength),
    etag: activeEtag,
    'cache-control': cacheControl,
  };
  if (entry.gzip) {
    headers.vary = 'accept-encoding';
  }

  return new Response(entry.raw, {
    status: 200,
    headers,
  });
}

function resolveInsideRoot(rootDir: string, relativePath: string): string | null {
  const resolvedRoot = path.resolve(rootDir);
  const candidate = path.resolve(resolvedRoot, relativePath || 'index.html');
  if (
    candidate !== resolvedRoot &&
    !candidate.startsWith(`${resolvedRoot}${path.sep}`)
  ) {
    return null;
  }
  return candidate;
}

function hasDotfileSegment(pathText: string): boolean {
  const slashNormalized = pathText.replace(/\\/g, '/');
  const rawSegments = slashNormalized
    .split('/')
    .filter((seg) => seg.length > 0 && seg !== '.' && seg !== '..');
  if (rawSegments.some((seg) => seg.startsWith('.'))) {
    return true;
  }
  const normalized = path.posix.normalize(`/${slashNormalized}`);
  const normSegments = normalized
    .split('/')
    .filter((seg) => seg.length > 0 && seg !== '.' && seg !== '..');
  return normSegments.some((seg) => seg.startsWith('.'));
}

function resolveRealFileInsideRoot(
  rootDir: string,
  targetFile: string,
): { ok: true; realPath: string } | { ok: false; status: 403 | 404 } {
  let realRoot: string;
  let realTarget: string;
  try {
    realRoot = fs.realpathSync(rootDir);
    realTarget = fs.realpathSync(targetFile);
  } catch {
    return { ok: false, status: 404 };
  }
  if (
    realTarget !== realRoot &&
    !realTarget.startsWith(`${realRoot}${path.sep}`)
  ) {
    return { ok: false, status: 403 };
  }
  return { ok: true, realPath: realTarget };
}

function isSpaRoute(pathname: string): boolean {
  return (
    pathname === '/app' ||
    pathname.startsWith('/app/') ||
    pathname === '/status' ||
    pathname.startsWith('/status/') ||
    pathname === '/pricing' ||
    pathname.startsWith('/pricing/') ||
    pathname === '/quota' ||
    pathname.startsWith('/quota/') ||
    pathname.startsWith('/assets/')
  );
}

export function serveWebStatic(
  c: Context,
  distDir: string,
  siteDir?: string,
): Response | null {
  const reqPath = c.req.path;
  if (
    reqPath.startsWith('/api/') ||
    reqPath === '/api' ||
    reqPath.startsWith('/v1/') ||
    reqPath === '/v1' ||
    reqPath.startsWith('/v1beta/') ||
    reqPath === '/v1beta' ||
    reqPath.startsWith('/dashboard/billing/') ||
    reqPath === '/dashboard/billing' ||
    reqPath === '/health'
  ) {
    return null;
  }

  let decodedPath: string;
  try {
    decodedPath = decodeURIComponent(reqPath);
  } catch {
    return c.text('Bad Request', 400);
  }

  if (decodedPath.includes('\0')) {
    return c.text('Bad Request', 400);
  }

  const relative = decodedPath.replace(/^\/+/, '');
  const normalizedRelative = path.posix
    .normalize(`/${relative.replace(/\\/g, '/')}`)
    .replace(/^\/+/, '');
  const isAssetPath =
    normalizedRelative === 'assets' ||
    normalizedRelative.startsWith('assets/');

  // Check path traversal up front regardless of whether siteDir or distDir serves this path
  const resolvedWebRoot = path.resolve(distDir);
  const webCandidate = resolveInsideRoot(resolvedWebRoot, relative);
  if (!webCandidate) {
    return c.text('Forbidden', 403);
  }

  const trimmedSiteDir = siteDir?.trim() ?? '';
  const resolvedSiteRoot = trimmedSiteDir ? path.resolve(trimmedSiteDir) : '';
  const hasSite =
    resolvedSiteRoot.length > 0 &&
    Boolean(safeStat(path.join(resolvedSiteRoot, 'index.html'))?.isFile());

  if (hasSite && !isSpaRoute(decodedPath)) {
    const isSitePrefixed =
      decodedPath === '/site' || decodedPath.startsWith('/site/');
    const siteRelative = isSitePrefixed
      ? decodedPath.replace(/^\/site\/?/, '')
      : relative;

    const siteCandidate = resolveInsideRoot(
      resolvedSiteRoot,
      siteRelative || 'index.html',
    );
    if (!siteCandidate) {
      return c.text('Forbidden', 403);
    }

    if (hasDotfileSegment(decodedPath) || hasDotfileSegment(siteRelative)) {
      return c.text('Not Found', 404);
    }

    if (
      decodedPath === '/' ||
      decodedPath === '/index.html' ||
      decodedPath === '/site' ||
      decodedPath === '/site/'
    ) {
      const siteIndex = path.join(resolvedSiteRoot, 'index.html');
      const siteIndexStat = safeStat(siteIndex);
      if (siteIndexStat && siteIndexStat.isFile()) {
        const realIndex = resolveRealFileInsideRoot(resolvedSiteRoot, siteIndex);
        if (!realIndex.ok) {
          return c.text(
            realIndex.status === 403 ? 'Forbidden' : 'Not Found',
            realIndex.status,
          );
        }
        return buildStaticFileResponse(
          c,
          realIndex.realPath,
          siteIndexStat,
          false,
        );
      }
    }

    const siteStat = safeStat(siteCandidate);
    if (siteStat) {
      const realSite = resolveRealFileInsideRoot(
        resolvedSiteRoot,
        siteCandidate,
      );
      if (!realSite.ok) {
        return c.text(
          realSite.status === 403 ? 'Forbidden' : 'Not Found',
          realSite.status,
        );
      }
      if (siteStat.isFile()) {
        return buildStaticFileResponse(c, realSite.realPath, siteStat, false);
      }
    }

    if (isSitePrefixed) {
      return c.text('Not Found', 404);
    }
  }

  if (hasDotfileSegment(decodedPath)) {
    return c.text('Not Found', 404);
  }

  if (!fs.existsSync(resolvedWebRoot)) {
    return c.text(
      'Flash Studio Web UI is not built yet. Run `npm run build` first.',
      404,
    );
  }

  let targetFile = webCandidate;
  let stat = safeStat(targetFile);
  if (stat) {
    const realTarget = resolveRealFileInsideRoot(resolvedWebRoot, targetFile);
    if (!realTarget.ok) {
      return c.text(
        realTarget.status === 403 ? 'Forbidden' : 'Not Found',
        realTarget.status,
      );
    }
    targetFile = realTarget.realPath;
  }

  let isSpaFallback = false;
  if (!stat || stat.isDirectory()) {
    if (isAssetPath) {
      return c.text('Not Found', 404);
    }
    targetFile = path.join(resolvedWebRoot, 'index.html');
    stat = safeStat(targetFile);
    if (!stat || stat.isDirectory()) {
      return c.text('Not Found', 404);
    }
    const realIndex = resolveRealFileInsideRoot(resolvedWebRoot, targetFile);
    if (!realIndex.ok) {
      return c.text(
        realIndex.status === 403 ? 'Forbidden' : 'Not Found',
        realIndex.status,
      );
    }
    targetFile = realIndex.realPath;
    isSpaFallback = true;
  }

  const isImmutableAsset =
    !isSpaFallback &&
    isAssetPath &&
    HASHED_ASSET_BASENAME_RE.test(path.basename(targetFile));
  return buildStaticFileResponse(c, targetFile, stat, isImmutableAsset);
}
