import type dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import type net from 'node:net';
import { Readable, Transform } from 'node:stream';
import zlib from 'node:zlib';
import {
  isPrivateOrReservedHostname,
  isRegisteredTestLoopbackUrl,
  normalizeHostnameLiteral,
  parseIpv4DottedQuad,
  resolveAndPinOutboundUrl,
  type OutboundDnsLookup,
  type PinnedSocketAddress,
} from './ssrf.js';

const RAW_UPSTREAM_STREAM_SYM = Symbol('flash_studio_raw_upstream_stream');

export type FastChunkReadResult =
  | { value: Uint8Array; done: false }
  | { value: undefined; done: true };

export interface FastChunkReader {
  read(): Promise<FastChunkReadResult>;
  cancel(): Promise<void>;
}

export function getRawUpstreamStream(resp: Response): Readable | null {
  return (
    (resp as unknown as Record<symbol, Readable | undefined>)[
      RAW_UPSTREAM_STREAM_SYM
    ] ?? null
  );
}

/**
 * Lightweight Node Readable -> { read(), cancel() } adapter that bypasses
 * Node's heavy Readable.toWeb() WHATWG adapter on high-concurrency SSE paths
 * while preserving native pause/resume backpressure and error propagation.
 */
export function createNodeReadableChunkReader(
  stream: Readable,
): FastChunkReader {
  const queue: Uint8Array[] = [];
  let streamError: Error | null =
    stream.errored instanceof Error
      ? stream.errored
      : stream.errored
        ? new Error(String(stream.errored))
        : null;
  let ended = Boolean(stream.readableEnded || stream.destroyed);
  let waitingResolve: ((res: FastChunkReadResult) => void) | null = null;
  let waitingReject: ((err: Error) => void) | null = null;
  let paused = false;

  const flushWaiter = () => {
    if (!waitingResolve) return;
    if (queue.length > 0) {
      const value = queue.shift()!;
      const resFn = waitingResolve;
      waitingResolve = null;
      waitingReject = null;
      if (paused && queue.length < 2 && !ended && !stream.destroyed) {
        paused = false;
        stream.resume();
      }
      resFn({ value, done: false });
      return;
    }
    if (streamError) {
      const err = streamError;
      const rejFn = waitingReject!;
      waitingResolve = null;
      waitingReject = null;
      rejFn(err);
      return;
    }
    if (ended) {
      const resFn = waitingResolve;
      waitingResolve = null;
      waitingReject = null;
      resFn({ value: undefined, done: true });
    }
  };

  if (!streamError && !ended) {
    stream.on('data', (chunk: Buffer | Uint8Array | string) => {
      const bytes =
        chunk instanceof Uint8Array
          ? chunk
          : Buffer.from(String(chunk), 'utf8');
      if (bytes.byteLength === 0) return;
      if (waitingResolve) {
        const resFn = waitingResolve;
        waitingResolve = null;
        waitingReject = null;
        resFn({ value: bytes, done: false });
        return;
      }
      queue.push(bytes);
      if (!paused && queue.length >= 2) {
        paused = true;
        stream.pause();
      }
    });

    stream.once('end', () => {
      ended = true;
      flushWaiter();
    });

    stream.once('close', () => {
      ended = true;
      flushWaiter();
    });

    stream.once('error', (err) => {
      streamError = err instanceof Error ? err : new Error(String(err));
      flushWaiter();
    });
  }

  return {
    read(): Promise<FastChunkReadResult> {
      if (queue.length > 0) {
        const value = queue.shift()!;
        if (paused && queue.length < 2 && !ended && !stream.destroyed) {
          paused = false;
          stream.resume();
        }
        return Promise.resolve({ value, done: false });
      }
      if (streamError) {
        return Promise.reject(streamError);
      }
      if (ended) {
        return Promise.resolve({ value: undefined, done: true });
      }
      return new Promise((resolve, reject) => {
        waitingResolve = resolve;
        waitingReject = reject;
      });
    },
    async cancel(): Promise<void> {
      ended = true;
      queue.length = 0;
      if (!stream.destroyed) {
        stream.destroy();
      }
      flushWaiter();
    },
  };
}

const MAX_REDIRECTS = 5;
export const DEFAULT_MAX_UPSTREAM_RESPONSE_BYTES = 16 * 1024 * 1024;
export const DEFAULT_MAX_DECOMPRESSED_BYTES = 32 * 1024 * 1024;

export class UpstreamResponseTooLargeError extends Error {
  public readonly code = 'response_too_large' as const;
  public readonly maxBytes: number;
  public readonly kind: 'response' | 'decompressed';

  constructor(maxBytes: number, kind: 'response' | 'decompressed' = 'response') {
    const mb = Math.max(1, Math.round((maxBytes / (1024 * 1024)) * 10) / 10);
    super(
      kind === 'decompressed'
        ? `Upstream compressed response exceeded maximum decompressed size (${mb} MB)`
        : `Upstream response body exceeded maximum size (${mb} MB)`,
    );
    this.name = 'UpstreamResponseTooLargeError';
    this.maxBytes = maxBytes;
    this.kind = kind;
  }
}
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const NULL_BODY_STATUSES = new Set([204, 205, 304]);
const SENSITIVE_REDIRECT_HEADERS = new Set([
  'authorization',
  'x-api-key',
  'api-key',
  'x-goog-api-key',
  'x-auth-token',
  'proxy-authorization',
  'cookie',
]);

class PinnedHttpAgent extends http.Agent {
  public override getName(
    options: http.RequestOptions & { pinnedIp?: string } = {},
  ): string {
    return `${super.getName(options)}:pin=${options.pinnedIp ?? ''}`;
  }
}

class PinnedHttpsAgent extends https.Agent {
  public override getName(
    options: https.RequestOptions & { pinnedIp?: string } = {},
  ): string {
    return `${super.getName(options)}:pin=${options.pinnedIp ?? ''}`;
  }
}

const UPSTREAM_AGENT_MAX_SOCKETS = 1024;
const UPSTREAM_AGENT_MAX_FREE_SOCKETS = 256;

let publicHttpAgent: http.Agent | null = null;
let publicHttpsAgent: https.Agent | null = null;
let privateHttpAgent: http.Agent | null = null;
let privateHttpsAgent: https.Agent | null = null;

function getHttpAgent(allowPrivateNetwork: boolean): http.Agent {
  if (allowPrivateNetwork) {
    if (!privateHttpAgent) {
      privateHttpAgent = new PinnedHttpAgent({
        keepAlive: true,
        maxSockets: UPSTREAM_AGENT_MAX_SOCKETS,
        maxFreeSockets: UPSTREAM_AGENT_MAX_FREE_SOCKETS,
        keepAliveMsecs: 30_000,
      });
    }
    return privateHttpAgent;
  }
  if (!publicHttpAgent) {
    publicHttpAgent = new PinnedHttpAgent({
      keepAlive: true,
      maxSockets: UPSTREAM_AGENT_MAX_SOCKETS,
      maxFreeSockets: UPSTREAM_AGENT_MAX_FREE_SOCKETS,
      keepAliveMsecs: 30_000,
    });
  }
  return publicHttpAgent;
}

function getHttpsAgent(allowPrivateNetwork: boolean): https.Agent {
  if (allowPrivateNetwork) {
    if (!privateHttpsAgent) {
      privateHttpsAgent = new PinnedHttpsAgent({
        keepAlive: true,
        maxSockets: UPSTREAM_AGENT_MAX_SOCKETS,
        maxFreeSockets: UPSTREAM_AGENT_MAX_FREE_SOCKETS,
        keepAliveMsecs: 30_000,
      });
    }
    return privateHttpsAgent;
  }
  if (!publicHttpsAgent) {
    publicHttpsAgent = new PinnedHttpsAgent({
      keepAlive: true,
      maxSockets: UPSTREAM_AGENT_MAX_SOCKETS,
      maxFreeSockets: UPSTREAM_AGENT_MAX_FREE_SOCKETS,
      keepAliveMsecs: 30_000,
    });
  }
  return publicHttpsAgent;
}

export function closeUpstreamAgents(): void {
  for (const agent of [
    publicHttpAgent,
    publicHttpsAgent,
    privateHttpAgent,
    privateHttpsAgent,
  ]) {
    agent?.destroy();
  }
  publicHttpAgent = null;
  publicHttpsAgent = null;
  privateHttpAgent = null;
  privateHttpsAgent = null;
}

function toAbortError(reason: unknown): Error {
  if (reason instanceof Error) return reason;
  const message =
    typeof reason === 'string' && reason.trim()
      ? reason.trim()
      : 'The operation was aborted';
  const err = new Error(message);
  err.name = 'AbortError';
  return err;
}

export type UpstreamHeadersInit =
  | Headers
  | Record<string, string>
  | Array<[string, string]>;

function normalizeHeaders(
  input?: UpstreamHeadersInit,
): Record<string, string> {
  const out: Record<string, string> = {};
  if (!input) return out;

  if (input instanceof Headers) {
    input.forEach((value, key) => {
      out[key] = value;
    });
    return out;
  }

  if (Array.isArray(input)) {
    for (const [key, value] of input) {
      out[key] = value;
    }
    return out;
  }

  for (const [key, value] of Object.entries(input)) {
    if (value !== undefined) {
      out[key] = String(value);
    }
  }
  return out;
}

function hasHeaderIgnoreCase(
  headers: Record<string, string>,
  targetLower: string,
): boolean {
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === targetLower) return true;
  }
  return false;
}

function deleteHeadersIgnoreCase(
  headers: Record<string, string>,
  namesLower: Iterable<string>,
): void {
  const toDelete = new Set(namesLower);
  for (const key of Object.keys(headers)) {
    if (toDelete.has(key.toLowerCase())) {
      delete headers[key];
    }
  }
}

function normalizeWebStatus(status: number): number {
  return Number.isInteger(status) && status >= 200 && status <= 599
    ? status
    : 502;
}

function sanitizeStatusText(statusText: string | undefined): string {
  if (!statusText) return '';
  return statusText.replace(/[^\x20-\x7E\xA0-\xFF]/g, '').trim();
}

function buildWebHeaders(
  rawHeaders: http.IncomingHttpHeaders,
  stripCompressionHeaders: boolean,
): Headers {
  const headers = new Headers();
  for (const [key, value] of Object.entries(rawHeaders)) {
    if (value === undefined) continue;
    const lower = key.toLowerCase();
    if (
      stripCompressionHeaders &&
      (lower === 'content-encoding' || lower === 'content-length')
    ) {
      continue;
    }
    if (Array.isArray(value)) {
      for (const item of value) {
        try {
          headers.append(key, item);
        } catch {
          // Ignore malformed header values from non-compliant upstreams
        }
      }
    } else {
      try {
        headers.set(key, value);
      } catch {
        // Ignore malformed header values from non-compliant upstreams
      }
    }
  }
  return headers;
}

function buildDecompressPipeline(
  res: http.IncomingMessage,
  req: http.ClientRequest,
  maxDecompressedBytes: number,
): {
  stream: Readable;
  decompressed: boolean;
  extraStreams: Readable[];
} {
  const rawEncoding = res.headers['content-encoding'];
  const encodingHeader = Array.isArray(rawEncoding)
    ? rawEncoding.join(',')
    : rawEncoding ?? '';
  const encodings = encodingHeader
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter((s) => s && s !== 'identity');

  if (encodings.length === 0) {
    return { stream: res, decompressed: false, extraStreams: [] };
  }

  const extraStreams: Readable[] = [];
  let current: Readable = res;

  for (let i = encodings.length - 1; i >= 0; i--) {
    const enc = encodings[i];
    let decoder: zlib.Gunzip | zlib.Inflate | zlib.BrotliDecompress;
    if (enc === 'gzip' || enc === 'x-gzip') {
      decoder = zlib.createGunzip({ chunkSize: 16 * 1024 });
    } else if (enc === 'deflate') {
      decoder = zlib.createInflate({ chunkSize: 16 * 1024 });
    } else if (enc === 'br') {
      decoder = zlib.createBrotliDecompress({ chunkSize: 16 * 1024 });
    } else {
      if (extraStreams.length === 0) {
        return { stream: res, decompressed: false, extraStreams: [] };
      }
      break;
    }

    const prev = current;
    prev.on('error', (err) => {
      if (!decoder.destroyed) {
        decoder.destroy(err);
      }
    });
    prev.pipe(decoder);
    extraStreams.push(decoder);
    current = decoder;
  }

  if (
    extraStreams.length > 0 &&
    Number.isFinite(maxDecompressedBytes) &&
    maxDecompressedBytes > 0
  ) {
    let totalDecompressed = 0;
    const prev = current;
    const limiter = new Transform({
      transform(chunk, _encoding, callback) {
        const len = Buffer.isBuffer(chunk)
          ? chunk.byteLength
          : Buffer.byteLength(String(chunk));
        totalDecompressed += len;
        if (totalDecompressed > maxDecompressedBytes) {
          const limitErr = new UpstreamResponseTooLargeError(
            maxDecompressedBytes,
            'decompressed',
          );
          // Immediately sever upstream socket & decoders to stop decompression bombs
          res.on('error', () => {});
          req.on('error', () => {});
          for (const extra of extraStreams) {
            extra.on('error', () => {});
            if (extra !== limiter && !extra.destroyed) {
              extra.destroy();
            }
          }
          if (!res.destroyed) res.destroy();
          if (!req.destroyed) req.destroy();
          callback(limitErr);
          return;
        }
        callback(null, chunk);
      },
    });
    prev.on('error', (err) => {
      if (!limiter.destroyed) {
        limiter.destroy(err);
      }
    });
    prev.pipe(limiter);
    extraStreams.push(limiter);
    current = limiter;
  }

  return {
    stream: current,
    decompressed: extraStreams.length > 0,
    extraStreams,
  };
}

function createPinnedLookup(pinned: PinnedSocketAddress): net.LookupFunction {
  return (_hostname, options, callback) => {
    const cb =
      typeof options === 'function'
        ? (options as unknown as (
            err: NodeJS.ErrnoException | null,
            address: string,
            family: number,
          ) => void)
        : callback;
    const opts =
      typeof options === 'object' && options !== null
        ? (options as dns.LookupOptions)
        : undefined;
    if (opts?.all) {
      (
        cb as unknown as (
          err: NodeJS.ErrnoException | null,
          addresses: dns.LookupAddress[],
        ) => void
      )(null, [{ address: pinned.address, family: pinned.family }]);
      return;
    }
    cb(null, pinned.address, pinned.family);
  };
}

function isDisallowedSocketRemoteAddress(
  remoteAddress: string | undefined,
  pinned: PinnedSocketAddress | undefined,
): boolean {
  if (!remoteAddress) return true;
  let candidate = remoteAddress.trim();
  // Dual-stack IPv4 socket representation ::ffff:<ipv4> for an explicitly vetted IPv4 pin
  if (
    pinned?.family === 4 &&
    candidate.toLowerCase().startsWith('::ffff:') &&
    parseIpv4DottedQuad(candidate.slice(7))
  ) {
    candidate = candidate.slice(7);
  }
  if (isPrivateOrReservedHostname(candidate)) {
    return true;
  }
  if (
    pinned &&
    normalizeHostnameLiteral(candidate) !==
      normalizeHostnameLiteral(pinned.address)
  ) {
    return true;
  }
  return false;
}

export interface UpstreamRequestInit {
  method?: string;
  headers?: UpstreamHeadersInit;
  body?: string | Uint8Array | Buffer | null;
  signal?: AbortSignal;
  /**
   * Defaults to `false` (FAIL-CLOSED). May only be `true` for platform-owned
   * `self_hosted` channels where the operator explicitly enabled `allowPrivateTarget`.
   */
  allowPrivateNetwork?: boolean;
  /**
   * `'follow'` (default) re-validates and pins DNS on every redirect hop up to 5 hops;
   * `'manual'` returns 3xx responses directly without following redirects.
   */
  redirectMode?: 'follow' | 'manual';
  dnsLookup?: OutboundDnsLookup;
  /**
   * Maximum decompressed bytes allowed when upstream sends gzip/deflate/br
   * Content-Encoding. Defaults to 32 MiB to stop decompression bombs.
   */
  maxDecompressedBytes?: number;
  /**
   * Override short-TTL DNS pin cache duration in ms (`0` disables caching).
   */
  dnsCacheTtlMs?: number;
  /**
   * When true, 2xx SSE responses attach the raw Node Readable stream directly
   * via `getRawUpstreamStream()` instead of wrapping in `Readable.toWeb()`.
   */
  preferRawSseStream?: boolean;
}

const RETRYABLE_CONNECT_ERROR_CODES = new Set([
  'ECONNREFUSED',
  'ETIMEDOUT',
  'ENETUNREACH',
  'EHOSTUNREACH',
  'ECONNRESET',
  'EPIPE',
  'EADDRNOTAVAIL',
]);

function isRetryableConnectError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as NodeJS.ErrnoException;
  if (e.name === 'AbortError') return false;
  if (typeof e.message === 'string' && e.message.startsWith('Blocked ')) {
    return false;
  }
  return typeof e.code === 'string' && RETRYABLE_CONNECT_ERROR_CODES.has(e.code);
}

async function performSingleRequest(
  rawTargetUrl: URL,
  method: string,
  headers: Record<string, string>,
  bodyBuffer: Buffer | null,
  signal: AbortSignal | undefined,
  redirectCount: number,
  allowPrivateNetwork: boolean,
  redirectMode: 'follow' | 'manual',
  dnsLookup: OutboundDnsLookup | undefined,
  maxDecompressedBytes: number,
  dnsCacheTtlMs?: number,
  preferRawSseStream = false,
): Promise<Response> {
  if (signal?.aborted) {
    throw toAbortError(signal.reason);
  }

  const resolved = await resolveAndPinOutboundUrl(rawTargetUrl.toString(), {
    allowPrivateNetwork,
    dnsLookup,
    allowOfflineDummyDomains: false,
    dnsCacheTtlMs,
  });
  if (!resolved.ok) {
    const prefix =
      redirectCount > 0 ? 'Blocked redirect target' : 'Blocked outbound target';
    throw new Error(`${prefix}: ${resolved.message}`);
  }

  const targetUrl = resolved.url;
  const candidatePins: Array<PinnedSocketAddress | undefined> =
    resolved.pinnedAddresses && resolved.pinnedAddresses.length > 0
      ? resolved.pinnedAddresses
      : [resolved.pinnedAddress];
  const isRegisteredTestMock =
    !allowPrivateNetwork && isRegisteredTestLoopbackUrl(targetUrl);

  const isHttps = targetUrl.protocol === 'https:';
  if (!isHttps && targetUrl.protocol !== 'http:') {
    throw new TypeError(`Unsupported upstream protocol: ${targetUrl.protocol}`);
  }

  const reqHeaders: Record<string, string> = { ...headers };
  if (
    bodyBuffer !== null &&
    !hasHeaderIgnoreCase(reqHeaders, 'content-length') &&
    !hasHeaderIgnoreCase(reqHeaders, 'transfer-encoding')
  ) {
    reqHeaders['content-length'] = String(bodyBuffer.byteLength);
  }

  const transport = isHttps ? https : http;
  const agent = isHttps
    ? getHttpsAgent(allowPrivateNetwork)
    : getHttpAgent(allowPrivateNetwork);

  const cleanHost = normalizeHostnameLiteral(targetUrl.hostname);
  const isIpLiteral =
    Boolean(parseIpv4DottedQuad(cleanHost)) || cleanHost.includes(':');

  const attemptWithPin = (
    pinnedAddress: PinnedSocketAddress | undefined,
  ): Promise<Response> =>
    new Promise<Response>((resolve, reject) => {
    let settled = false;
    let activeRes: http.IncomingMessage | null = null;
    let activeOutputStream: Readable | null = null;
    let activeExtraStreams: Readable[] = [];

    const cleanupSignal = () => {
      signal?.removeEventListener('abort', onAbort);
    };

    const failBeforeResponse = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanupSignal();
      reject(err);
    };

    const reqOptions: https.RequestOptions & { pinnedIp?: string } = {
      method,
      headers: reqHeaders,
      agent,
      timeout: 0,
      ...(pinnedAddress
        ? {
            lookup: createPinnedLookup(pinnedAddress),
            family: pinnedAddress.family,
            autoSelectFamily: false,
            pinnedIp: pinnedAddress.address,
          }
        : {}),
      ...(isHttps && !isIpLiteral && cleanHost
        ? { servername: cleanHost }
        : {}),
    };

    const req = transport.request(targetUrl, reqOptions, (res) => {
      if (settled) {
        res.on('error', () => {});
        res.destroy();
        return;
      }

      if (
        !allowPrivateNetwork &&
        !isRegisteredTestMock &&
        isDisallowedSocketRemoteAddress(res.socket?.remoteAddress, pinnedAddress)
      ) {
        const blockErr = new Error(
          'Blocked outbound target: socket connected to private or reserved IP',
        );
        res.on('error', () => {});
        res.destroy(blockErr);
        req.destroy(blockErr);
        failBeforeResponse(blockErr);
        return;
      }

      const status = res.statusCode ?? 502;
      const safeStatus = normalizeWebStatus(status);
      const safeStatusText = sanitizeStatusText(res.statusMessage);
      const location = res.headers.location;

      if (
        redirectMode === 'follow' &&
        REDIRECT_STATUSES.has(status) &&
        location
      ) {
        settled = true;
        cleanupSignal();
        res.on('error', () => {});
        res.destroy();

        if (redirectCount >= MAX_REDIRECTS) {
          reject(new Error(`Too many redirects (exceeded ${MAX_REDIRECTS})`));
          return;
        }

        let nextUrl: URL;
        try {
          nextUrl = new URL(location, targetUrl);
        } catch {
          reject(new Error(`Invalid redirect location: ${location}`));
          return;
        }

        if (targetUrl.protocol === 'https:' && nextUrl.protocol === 'http:') {
          reject(
            new Error(
              'Blocked redirect target: HTTPS-to-HTTP protocol downgrade is forbidden',
            ),
          );
          return;
        }

        const nextHeaders: Record<string, string> = { ...headers };
        deleteHeadersIgnoreCase(nextHeaders, ['host']);
        if (nextUrl.origin !== targetUrl.origin) {
          deleteHeadersIgnoreCase(nextHeaders, SENSITIVE_REDIRECT_HEADERS);
        }

        let nextMethod = method;
        let nextBody = bodyBuffer;
        if (
          (status === 303 && method !== 'GET' && method !== 'HEAD') ||
          ((status === 301 || status === 302) && method === 'POST')
        ) {
          nextMethod = 'GET';
          nextBody = null;
          deleteHeadersIgnoreCase(nextHeaders, [
            'content-length',
            'content-type',
            'transfer-encoding',
          ]);
        }

        performSingleRequest(
          nextUrl,
          nextMethod,
          nextHeaders,
          nextBody,
          signal,
          redirectCount + 1,
          allowPrivateNetwork,
          redirectMode,
          dnsLookup,
          maxDecompressedBytes,
          dnsCacheTtlMs,
          preferRawSseStream,
        ).then(resolve, reject);
        return;
      }

      settled = true;
      activeRes = res;

      if (method === 'HEAD' || NULL_BODY_STATUSES.has(status)) {
        cleanupSignal();
        res.on('error', () => {});
        res.resume();
        const webHeaders = buildWebHeaders(res.headers, false);
        try {
          resolve(
            new Response(null, {
              status: safeStatus,
              statusText: safeStatusText,
              headers: webHeaders,
            }),
          );
        } catch (err) {
          if (!res.destroyed) res.destroy();
          if (!req.destroyed) req.destroy();
          reject(err instanceof Error ? err : new Error(String(err)));
        }
        return;
      }

      const { stream: outputStream, decompressed, extraStreams } =
        buildDecompressPipeline(res, req, maxDecompressedBytes);
      activeOutputStream = outputStream;
      activeExtraStreams = extraStreams;

      const webHeaders = buildWebHeaders(res.headers, decompressed);

      res.on('close', () => {
        if (
          !res.complete &&
          !outputStream.destroyed &&
          !outputStream.readableEnded
        ) {
          outputStream.destroy(new Error('Upstream stream closed prematurely'));
        }
      });

      outputStream.once('end', cleanupSignal);
      outputStream.once('error', cleanupSignal);
      outputStream.once('close', () => {
        cleanupSignal();
        if (!res.complete) {
          for (const extra of extraStreams) {
            if (!extra.destroyed) extra.destroy();
          }
          if (!res.destroyed) res.destroy();
          if (!req.destroyed) req.destroy();
        }
      });

      try {
        const ct = webHeaders.get('content-type') || '';
        const useRawSse =
          preferRawSseStream &&
          safeStatus >= 200 &&
          safeStatus < 300 &&
          (ct.includes('text/event-stream') || !ct.includes('application/json'));

        if (useRawSse) {
          const resp = new Response(null, {
            status: safeStatus,
            statusText: safeStatusText,
            headers: webHeaders,
          });
          (resp as unknown as Record<symbol, Readable>)[
            RAW_UPSTREAM_STREAM_SYM
          ] = outputStream;
          resolve(resp);
        } else {
          const webBody = Readable.toWeb(
            outputStream,
          ) as unknown as ReadableStream<Uint8Array>;

          resolve(
            new Response(webBody, {
              status: safeStatus,
              statusText: safeStatusText,
              headers: webHeaders,
            }),
          );
        }
      } catch (err) {
        cleanupSignal();
        outputStream.on('error', () => {});
        res.on('error', () => {});
        if (!outputStream.destroyed) outputStream.destroy();
        for (const extra of extraStreams) {
          extra.on('error', () => {});
          if (!extra.destroyed) extra.destroy();
        }
        if (!res.destroyed) res.destroy();
        if (!req.destroyed) req.destroy();
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });

    if (!allowPrivateNetwork && !isRegisteredTestMock) {
      req.on('socket', (socket) => {
        const verifySocket = () => {
          if (
            isDisallowedSocketRemoteAddress(socket.remoteAddress, pinnedAddress)
          ) {
            const blockErr = new Error(
              'Blocked outbound target: socket connected to private or reserved IP',
            );
            socket.destroy(blockErr);
            req.destroy(blockErr);
            failBeforeResponse(blockErr);
          }
        };
        if (socket.connecting) {
          socket.once('connect', verifySocket);
        } else {
          verifySocket();
        }
      });
    }

    const onAbort = () => {
      const abortErr = toAbortError(signal?.reason);
      if (!settled) {
        req.destroy(abortErr);
        failBeforeResponse(abortErr);
        return;
      }
      if (activeOutputStream && !activeOutputStream.destroyed) {
        activeOutputStream.destroy(abortErr);
      }
      for (const extra of activeExtraStreams) {
        if (!extra.destroyed) extra.destroy(abortErr);
      }
      if (activeRes && !activeRes.destroyed) {
        activeRes.destroy(abortErr);
      }
      if (!req.destroyed) {
        req.destroy(abortErr);
      }
    };

    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }

    req.on('error', (err) => {
      if (!settled) {
        failBeforeResponse(err);
        return;
      }
      if (activeOutputStream && !activeOutputStream.destroyed) {
        activeOutputStream.destroy(err);
      }
      if (activeRes && !activeRes.destroyed) {
        activeRes.destroy(err);
      }
    });

    if (bodyBuffer !== null && bodyBuffer.byteLength > 0) {
      req.end(bodyBuffer);
    } else {
      req.end();
    }
  });

  let lastConnectError: unknown;
  for (let i = 0; i < candidatePins.length; i += 1) {
    try {
      return await attemptWithPin(candidatePins[i]);
    } catch (err) {
      lastConnectError = err;
      const canFallback =
        i + 1 < candidatePins.length &&
        !signal?.aborted &&
        isRetryableConnectError(err);
      if (!canFallback) {
        throw err;
      }
    }
  }
  throw lastConnectError instanceof Error
    ? lastConnectError
    : new Error('All pinned upstream IP connections failed');
}

export async function upstreamRequest(
  url: string | URL,
  init: UpstreamRequestInit = {},
): Promise<Response> {
  // Strictly FAIL-CLOSED by default: private/loopback/metadata access requires explicit true
  const allowPrivateNetwork = init.allowPrivateNetwork === true;
  const redirectMode = init.redirectMode ?? 'follow';

  let parsedUrl: URL;
  try {
    parsedUrl = url instanceof URL ? new URL(url.toString()) : new URL(url);
  } catch {
    throw new Error(
      'Blocked outbound target: 请输入有效的 URL（需包含 http:// 或 https://）',
    );
  }

  const method = (init.method ?? 'GET').toUpperCase();
  const headers = normalizeHeaders(init.headers);
  const bodyBuffer =
    init.body === undefined || init.body === null
      ? null
      : typeof init.body === 'string'
        ? Buffer.from(init.body, 'utf8')
        : Buffer.isBuffer(init.body)
          ? init.body
          : Buffer.from(
              init.body.buffer,
              init.body.byteOffset,
              init.body.byteLength,
            );

  const maxDecompressedBytes =
    init.maxDecompressedBytes !== undefined
      ? init.maxDecompressedBytes
      : DEFAULT_MAX_DECOMPRESSED_BYTES;

  return performSingleRequest(
    parsedUrl,
    method,
    headers,
    bodyBuffer,
    init.signal,
    0,
    allowPrivateNetwork,
    redirectMode,
    init.dnsLookup,
    maxDecompressedBytes,
    init.dnsCacheTtlMs,
    init.preferRawSseStream === true,
  );
}

/**
 * Strictly reads a Response body as UTF-8 text up to `maxBytes`.
 * Unlike `readResponseTextLimited` (which silently truncates error snippets),
 * exceeding `maxBytes` immediately cancels/closes the upstream body stream
 * and throws `UpstreamResponseTooLargeError`.
 */
export async function readResponseTextStrict(
  resp: Response,
  maxBytes = DEFAULT_MAX_UPSTREAM_RESPONSE_BYTES,
): Promise<string> {
  const declaredLen = Number(resp.headers.get('content-length'));
  if (
    Number.isFinite(declaredLen) &&
    declaredLen > maxBytes &&
    !resp.headers.get('content-encoding')
  ) {
    await resp.body?.cancel().catch(() => {});
    throw new UpstreamResponseTooLargeError(maxBytes, 'response');
  }

  if (!resp.body) {
    const text = await resp.text();
    if (Buffer.byteLength(text, 'utf8') > maxBytes) {
      throw new UpstreamResponseTooLargeError(maxBytes, 'response');
    }
    return text;
  }

  const reader = resp.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new UpstreamResponseTooLargeError(maxBytes, 'response');
      }
      chunks.push(value);
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // Ignore if reader lock was already released
    }
  }

  if (totalBytes === 0) return '';
  if (chunks.length === 1) {
    return new TextDecoder('utf-8', { fatal: false }).decode(chunks[0]);
  }
  const merged = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder('utf-8', { fatal: false }).decode(merged);
}

export async function readResponseTextLimited(
  resp: Response,
  maxBytes = 65_536,
): Promise<string> {
  if (maxBytes <= 0) {
    await resp.body?.cancel().catch(() => {});
    return '';
  }

  if (!resp.body) {
    const text = await resp.text();
    if (Buffer.byteLength(text, 'utf8') <= maxBytes) {
      return text;
    }
    return Buffer.from(text, 'utf8').subarray(0, maxBytes).toString('utf8');
  }

  const reader = resp.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  let hitLimit = false;

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;

      const remaining = maxBytes - totalBytes;
      if (value.byteLength >= remaining) {
        if (remaining > 0) {
          chunks.push(value.subarray(0, remaining));
          totalBytes += remaining;
        }
        hitLimit = true;
        break;
      }

      chunks.push(value);
      totalBytes += value.byteLength;
    }
  } finally {
    if (hitLimit) {
      await reader.cancel().catch(() => {});
    }
    try {
      reader.releaseLock();
    } catch {
      // Ignore if reader lock was already released
    }
  }

  if (totalBytes === 0) return '';
  if (chunks.length === 1) {
    return new TextDecoder('utf-8', { fatal: false }).decode(chunks[0]);
  }
  const merged = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder('utf-8', { fatal: false }).decode(merged);
}
