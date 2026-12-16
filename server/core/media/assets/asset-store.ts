import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { randomHex } from '../../../db/crypto.js';
import { getRawUpstreamStream, upstreamRequest } from '../../upstream-fetch.js';

export interface StoredMediaObject {
  objectKey: string;
  bytes: number;
  sha256: string;
}

export interface MediaAssetStore {
  putStream(
    stream: Readable,
    opts: { maxBytes: number; keyPrefix?: string },
  ): Promise<StoredMediaObject>;
  putBuffer(
    data: Uint8Array,
    opts?: { maxBytes?: number; keyPrefix?: string },
  ): Promise<StoredMediaObject>;
  openReadStream(
    objectKey: string,
    range?: { start: number; end?: number },
  ): Promise<Readable>;
  readBuffer(objectKey: string, maxBytes: number): Promise<Buffer>;
  stat(objectKey: string): Promise<{ exists: boolean; bytes: number; mtimeMs?: number }>;
  delete(objectKey: string): Promise<boolean>;
  listObjectKeys(): Promise<Array<{ objectKey: string; mtimeMs: number; bytes: number }>>;
}

export class MediaAssetTooLargeError extends Error {
  public readonly maxBytes: number;
  constructor(maxBytes: number) {
    super(`Media asset exceeded maximum byte limit (${maxBytes} bytes).`);
    this.name = 'MediaAssetTooLargeError';
    this.maxBytes = maxBytes;
  }
}

const OBJECT_KEY_RE = /^[a-z0-9][a-z0-9/_-]{4,120}$/;

function assertValidObjectKey(objectKey: string): void {
  if (
    !OBJECT_KEY_RE.test(objectKey) ||
    objectKey.includes('..') ||
    objectKey.includes('//')
  ) {
    throw new Error(`Invalid media objectKey: "${objectKey}"`);
  }
}

/**
 * Minimal local filesystem MediaAssetStore (`DATA_DIR/media`).
 * Writes atomically via `tmp/*.part` -> `rename` into `objects/<shard>/<key>`,
 * enforcing strict streaming byte caps, SHA-256 hashing, and path traversal isolation.
 */
export class LocalMediaAssetStore implements MediaAssetStore {
  private readonly rootDir: string;
  private readonly objectsDir: string;
  private readonly tmpDir: string;

  constructor(rootDir: string) {
    this.rootDir = path.resolve(rootDir);
    this.objectsDir = path.join(this.rootDir, 'objects');
    this.tmpDir = path.join(this.rootDir, 'tmp');
  }

  private async ensureDirs(): Promise<void> {
    await fsp.mkdir(this.objectsDir, { recursive: true, mode: 0o700 });
    await fsp.mkdir(this.tmpDir, { recursive: true, mode: 0o700 });
  }

  private resolveObjectPath(objectKey: string): string {
    assertValidObjectKey(objectKey);
    const full = path.resolve(this.objectsDir, objectKey);
    const rel = path.relative(this.objectsDir, full);
    if (rel.startsWith('..') || path.isAbsolute(rel)) {
      throw new Error(`Resolved media path escapes root: "${objectKey}"`);
    }
    return full;
  }

  private generateObjectKey(keyPrefix = 'obj'): string {
    const safePrefix = keyPrefix.toLowerCase().replace(/[^a-z0-9_-]/g, '') || 'obj';
    const rand = randomHex(16);
    const shard = rand.slice(0, 2);
    return `${shard}/${safePrefix}_${rand}`;
  }

  public async putStream(
    stream: Readable,
    opts: { maxBytes: number; keyPrefix?: string },
  ): Promise<StoredMediaObject> {
    await this.ensureDirs();
    const maxBytes = Math.max(1, Math.trunc(opts.maxBytes));
    const objectKey = this.generateObjectKey(opts.keyPrefix);
    const finalPath = this.resolveObjectPath(objectKey);
    const tmpPath = path.join(this.tmpDir, `${randomHex(16)}.part`);

    await fsp.mkdir(path.dirname(finalPath), { recursive: true, mode: 0o700 });

    const hash = crypto.createHash('sha256');
    let totalBytes = 0;

    const limiter = new Transform({
      transform(chunk: Buffer, _enc, cb) {
        totalBytes += chunk.byteLength;
        if (totalBytes > maxBytes) {
          cb(new MediaAssetTooLargeError(maxBytes));
          return;
        }
        hash.update(chunk);
        cb(null, chunk);
      },
    });

    const writeStream = fs.createWriteStream(tmpPath, {
      flags: 'wx',
      mode: 0o600,
    });

    try {
      await pipeline(stream, limiter, writeStream);
      if (totalBytes <= 0) {
        throw new Error('Refusing to store empty media stream.');
      }
      await fsp.rename(tmpPath, finalPath);
      return {
        objectKey,
        bytes: totalBytes,
        sha256: hash.digest('hex'),
      };
    } catch (err) {
      await fsp.unlink(tmpPath).catch(() => {});
      throw err;
    }
  }

  public async putBuffer(
    data: Uint8Array,
    opts?: { maxBytes?: number; keyPrefix?: string },
  ): Promise<StoredMediaObject> {
    const maxBytes = opts?.maxBytes ?? Math.max(1, data.byteLength);
    if (data.byteLength > maxBytes) {
      throw new MediaAssetTooLargeError(maxBytes);
    }
    if (data.byteLength === 0) {
      throw new Error('Refusing to store empty media buffer.');
    }
    return this.putStream(Readable.from([Buffer.from(data)]), {
      maxBytes,
      keyPrefix: opts?.keyPrefix,
    });
  }

  public async openReadStream(
    objectKey: string,
    range?: { start: number; end?: number },
  ): Promise<Readable> {
    const full = this.resolveObjectPath(objectKey);
    await fsp.access(full, fs.constants.R_OK);
    return fs.createReadStream(full, {
      ...(range ? { start: range.start, end: range.end } : {}),
    });
  }

  public async readBuffer(objectKey: string, maxBytes: number): Promise<Buffer> {
    const info = await this.stat(objectKey);
    if (!info.exists) {
      throw new Error(`Media object not found: ${objectKey}`);
    }
    if (info.bytes > maxBytes) {
      throw new MediaAssetTooLargeError(maxBytes);
    }
    const full = this.resolveObjectPath(objectKey);
    return fsp.readFile(full);
  }

  public async stat(
    objectKey: string,
  ): Promise<{ exists: boolean; bytes: number; mtimeMs?: number }> {
    const full = this.resolveObjectPath(objectKey);
    try {
      const st = await fsp.stat(full);
      if (!st.isFile()) return { exists: false, bytes: 0 };
      return { exists: true, bytes: st.size, mtimeMs: st.mtimeMs };
    } catch {
      return { exists: false, bytes: 0 };
    }
  }

  public async delete(objectKey: string): Promise<boolean> {
    const full = this.resolveObjectPath(objectKey);
    try {
      await fsp.unlink(full);
      return true;
    } catch {
      return false;
    }
  }

  public async listObjectKeys(): Promise<
    Array<{ objectKey: string; mtimeMs: number; bytes: number }>
  > {
    const results: Array<{ objectKey: string; mtimeMs: number; bytes: number }> = [];
    let shards: fs.Dirent[];
    try {
      shards = await fsp.readdir(this.objectsDir, { withFileTypes: true });
    } catch {
      return results;
    }
    for (const shard of shards) {
      if (!shard.isDirectory()) continue;
      const shardDir = path.join(this.objectsDir, shard.name);
      const entries = await fsp
        .readdir(shardDir, { withFileTypes: true })
        .catch(() => []);
      for (const entry of entries) {
        if (!entry.isFile()) continue;
        const full = path.join(shardDir, entry.name);
        const st = await fsp.stat(full).catch(() => null);
        if (!st) continue;
        results.push({
          objectKey: `${shard.name}/${entry.name}`,
          mtimeMs: st.mtimeMs,
          bytes: st.size,
        });
      }
    }
    return results;
  }

  /** Sweeps abandoned `.part` temp files older than `maxAgeMs`. */
  public async sweepStaleTempFiles(maxAgeMs = 60_000, now = Date.now()): Promise<number> {
    let removed = 0;
    let files: fs.Dirent[];
    try {
      files = await fsp.readdir(this.tmpDir, { withFileTypes: true });
    } catch {
      return 0;
    }
    for (const entry of files) {
      if (!entry.isFile()) continue;
      const full = path.join(this.tmpDir, entry.name);
      const st = await fsp.stat(full).catch(() => null);
      if (!st) continue;
      if (now - st.mtimeMs >= maxAgeMs) {
        await fsp.unlink(full).catch(() => {});
        removed += 1;
      }
    }
    return removed;
  }
}

export interface UpstreamDownloadOptions {
  maxBytes: number;
  allowedDomains?: readonly string[];
  allowPrivateNetwork?: boolean;
  /** Only attach auth headers when fetching from the registered upstream instance endpoint. */
  headers?: Record<string, string>;
  signal?: AbortSignal;
  keyPrefix?: string;
}

function isDomainAllowed(hostname: string, allowedDomains: readonly string[]): boolean {
  const cleanHost = hostname.trim().toLowerCase();
  return allowedDomains.some((raw) => {
    const dom = raw.trim().toLowerCase();
    if (!dom) return false;
    if (dom.startsWith('*.')) {
      const suffix = dom.slice(1); // '.example.com'
      return cleanHost.endsWith(suffix) && cleanHost.length > suffix.length;
    }
    return cleanHost === dom;
  });
}

/**
 * Streams an external upstream media URL directly into `MediaAssetStore` using
 * SSRF-pinned `upstreamRequest` + `getRawUpstreamStream()` without buffering
 * whole files in memory. Never follows automatic redirects and never leaks
 * upstream API keys to untrusted download domains.
 */
export async function downloadFromUpstreamToStore(
  rawUrl: string,
  store: MediaAssetStore,
  opts: UpstreamDownloadOptions,
): Promise<StoredMediaObject> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`Invalid upstream media download URL.`);
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error(`Disallowed media download scheme: ${parsed.protocol}`);
  }
  if (opts.allowedDomains !== undefined) {
    if (!isDomainAllowed(parsed.hostname, opts.allowedDomains)) {
      throw new Error(
        `Upstream media download host "${parsed.hostname}" is not in allowedDownloadDomains.`,
      );
    }
  }

  const resp = await upstreamRequest(parsed.toString(), {
    method: 'GET',
    headers: opts.headers ?? {},
    signal: opts.signal,
    allowPrivateNetwork: opts.allowPrivateNetwork === true,
    redirectMode: 'manual',
    preferRawSseStream: true,
    maxDecompressedBytes: opts.maxBytes,
  });

  if (!resp.ok) {
    throw new Error(`Upstream media download failed with HTTP ${resp.status}.`);
  }

  const declaredLen = Number(resp.headers.get('content-length') ?? 'NaN');
  if (Number.isFinite(declaredLen) && declaredLen > opts.maxBytes) {
    throw new MediaAssetTooLargeError(opts.maxBytes);
  }

  const rawStream = getRawUpstreamStream(resp);
  let nodeStream: Readable;
  if (rawStream) {
    nodeStream = rawStream;
  } else if (resp.body) {
    nodeStream = Readable.fromWeb(
      resp.body as unknown as Parameters<typeof Readable.fromWeb>[0],
    );
  } else {
    throw new Error('Upstream media download response had no body stream.');
  }

  return store.putStream(nodeStream, {
    maxBytes: opts.maxBytes,
    keyPrefix: opts.keyPrefix ?? 'dl',
  });
}
