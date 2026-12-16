import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export interface AppConfig {
  port: number;
  host: string;
  nodeEnv: string;
  dataDir: string;
  dbPath: string;
  secret: string;
  secretSource: 'env' | 'override' | 'file';
  envAdminPassword: string | null;
  maxBodyBytes: number;
  maxUpstreamResponseBytes: number;
  maxDecompressedResponseBytes: number;
  webDistDir: string;
  siteDir: string;
  allowInProcessLoopback: boolean;
  allowPrivateUpstreamForMerchants?: boolean;
  trustProxy: boolean;
  trustProxyHops: number;
  shutdownTimeoutMs: number;
  sseWriteTimeoutMs: number;
  sseMaxDurationMs: number;
  publicBaseUrl: string | null;
  allowedSetupHosts: string[];
  allowedDevOrigins: string[];
  mailTransport: 'console' | 'smtp';
  mailFrom: string;
  smtpUrl: string | null;
}

export interface ConfigOverrides {
  port?: number;
  host?: string;
  nodeEnv?: string;
  dataDir?: string;
  dbPath?: string;
  secret?: string;
  envAdminPassword?: string | null;
  maxBodyBytes?: number;
  maxUpstreamResponseBytes?: number;
  maxDecompressedResponseBytes?: number;
  webDistDir?: string;
  siteDir?: string;
  allowInProcessLoopback?: boolean;
  allowPrivateUpstreamForMerchants?: boolean;
  trustProxy?: boolean;
  trustProxyHops?: number;
  shutdownTimeoutMs?: number;
  sseWriteTimeoutMs?: number;
  sseMaxDurationMs?: number;
  publicBaseUrl?: string | null;
  allowedSetupHosts?: string[];
  allowedDevOrigins?: string[];
  mailTransport?: 'console' | 'smtp';
  mailFrom?: string;
  smtpUrl?: string | null;
}

function loadDotEnv(cwd: string): void {
  const envPath = path.join(cwd, '.env');
  if (!fs.existsSync(envPath)) return;
  const raw = fs.readFileSync(envPath, 'utf8');
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eqIndex = trimmed.indexOf('=');
    if (eqIndex <= 0) continue;
    const key = trimmed.slice(0, eqIndex).trim();
    let value = trimmed.slice(eqIndex + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (process.env[key] === undefined) {
      process.env[key] = value;
    }
  }
}

function resolveOrCreateSecret(
  dataDir: string,
  explicitSecret?: string,
): { secret: string; source: 'env' | 'file'; rejectedShortEnvSecret: boolean } {
  const trimmed = explicitSecret?.trim();
  if (trimmed && trimmed.length >= 16) {
    return { secret: trimmed, source: 'env', rejectedShortEnvSecret: false };
  }
  const rejectedShortEnvSecret = Boolean(trimmed && trimmed.length < 16);

  fs.mkdirSync(dataDir, { recursive: true });
  const secretFile = path.join(dataDir, '.secret');
  if (fs.existsSync(secretFile)) {
    const existing = fs.readFileSync(secretFile, 'utf8').trim();
    if (existing.length >= 16) {
      return { secret: existing, source: 'file', rejectedShortEnvSecret };
    }
  }

  const generated = crypto.randomBytes(32).toString('hex');
  fs.writeFileSync(secretFile, `${generated}\n`, { mode: 0o600 });
  return { secret: generated, source: 'file', rejectedShortEnvSecret };
}

export function isLoopbackBindHost(host?: string | null): boolean {
  const cleaned = (host ?? '127.0.0.1').trim().toLowerCase();
  return (
    cleaned === '127.0.0.1' ||
    cleaned === 'localhost' ||
    cleaned === '::1' ||
    cleaned === '[::1]'
  );
}

export function isProductionEnv(
  config?: Pick<Partial<AppConfig>, 'nodeEnv'>,
): boolean {
  return (
    (config?.nodeEnv ?? process.env.NODE_ENV ?? '').trim().toLowerCase() ===
    'production'
  );
}

export function loadConfig(overrides: ConfigOverrides = {}): AppConfig {
  const cwd = process.cwd();
  loadDotEnv(cwd);

  const port = overrides.port ?? (Number(process.env.PORT) || 3456);
  const host = overrides.host ?? (process.env.HOST?.trim() || '127.0.0.1');
  const nodeEnv = (
    overrides.nodeEnv ??
    process.env.NODE_ENV ??
    'development'
  ).trim();
  const dataDir = path.resolve(
    cwd,
    overrides.dataDir ?? (process.env.DATA_DIR?.trim() || './data'),
  );
  const dbPath =
    overrides.dbPath ??
    path.join(dataDir, 'flash-studio.db');

  if (dbPath !== ':memory:') {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  }

  let secret: string;
  let secretSource: 'env' | 'override' | 'file';
  if (overrides.secret !== undefined) {
    secret = overrides.secret;
    secretSource = 'override';
  } else {
    const resolved = resolveOrCreateSecret(
      dataDir,
      process.env.FLASH_STUDIO_SECRET,
    );
    secret = resolved.secret;
    secretSource = resolved.source;
    if (resolved.rejectedShortEnvSecret) {
      const prod = nodeEnv.toLowerCase() === 'production';
      console.warn(
        prod
          ? '[Flash Studio][SECURITY] 生产环境检测到环境变量 FLASH_STUDIO_SECRET 长度不足 16 字符（已拒绝并回退至 ./data/.secret 文件），存在严重安全与多实例密钥漂移风险，请立即配置 >= 16 字符的高强度 FLASH_STUDIO_SECRET。'
          : '[Flash Studio][SECURITY] 环境变量 FLASH_STUDIO_SECRET 长度不足 16 字符（已忽略并回退至 ./data/.secret 文件），请配置 >= 16 字符的高强度主加密密钥。',
      );
    } else if (secretSource === 'file') {
      console.warn(
        '[Flash Studio][SECURITY] 未配置 FLASH_STUDIO_SECRET 环境变量，主加密密钥已回退至 ./data/.secret 文件；生产部署请通过独立环境变量注入 FLASH_STUDIO_SECRET 以与数据目录分离。',
      );
    }
  }

  const envAdminRaw =
    overrides.envAdminPassword !== undefined
      ? overrides.envAdminPassword
      : process.env.FLASH_STUDIO_ADMIN_PASSWORD ?? null;
  const envAdminPassword =
    envAdminRaw && envAdminRaw.trim().length > 0 ? envAdminRaw.trim() : null;

  const maxBodyMb = Number(process.env.MAX_BODY_MB) || 50;
  const maxBodyBytes = overrides.maxBodyBytes ?? maxBodyMb * 1024 * 1024;
  const maxUpstreamResponseMb =
    Number(process.env.MAX_UPSTREAM_RESPONSE_MB) || 16;
  const maxUpstreamResponseBytes =
    overrides.maxUpstreamResponseBytes ??
    Math.max(1, maxUpstreamResponseMb) * 1024 * 1024;
  const maxDecompressedMb =
    Number(process.env.MAX_DECOMPRESSED_RESPONSE_MB) || 32;
  const maxDecompressedResponseBytes =
    overrides.maxDecompressedResponseBytes ??
    Math.max(1, maxDecompressedMb) * 1024 * 1024;
  const webDistDir =
    overrides.webDistDir ?? path.resolve(cwd, 'dist/web');
  const siteDir =
    overrides.siteDir !== undefined
      ? overrides.siteDir
      : path.resolve(cwd, 'site');
  // Merchant channels are strictly forbidden from targeting private networks;
  // private targets may only be enabled per channel by operators on platform-owned self_hosted channels.
  const allowPrivateUpstreamForMerchants = false;
  const trustProxyRaw = process.env.TRUST_PROXY?.trim().toLowerCase();
  const trustProxy =
    overrides.trustProxy ?? (trustProxyRaw === 'true' || trustProxyRaw === '1');
  const rawTrustProxyHops =
    overrides.trustProxyHops !== undefined
      ? overrides.trustProxyHops
      : process.env.TRUST_PROXY_HOPS?.trim()
        ? Number(process.env.TRUST_PROXY_HOPS.trim())
        : 1;
  const trustProxyHops =
    Number.isFinite(rawTrustProxyHops) && rawTrustProxyHops >= 1
      ? Math.min(10, Math.floor(rawTrustProxyHops))
      : 1;
  const rawShutdownTimeout =
    overrides.shutdownTimeoutMs !== undefined
      ? overrides.shutdownTimeoutMs
      : process.env.FLASH_STUDIO_SHUTDOWN_TIMEOUT_MS?.trim()
        ? Number(process.env.FLASH_STUDIO_SHUTDOWN_TIMEOUT_MS.trim())
        : 30_000;
  const shutdownTimeoutMs = Number.isFinite(rawShutdownTimeout)
    ? Math.max(1_000, Math.min(120_000, Math.round(rawShutdownTimeout)))
    : 30_000;
  const rawSseWriteTimeout =
    overrides.sseWriteTimeoutMs !== undefined
      ? overrides.sseWriteTimeoutMs
      : process.env.SSE_WRITE_TIMEOUT_MS?.trim()
        ? Number(process.env.SSE_WRITE_TIMEOUT_MS.trim())
        : 60_000;
  const sseWriteTimeoutMs = Number.isFinite(rawSseWriteTimeout)
    ? Math.max(0, Math.round(rawSseWriteTimeout))
    : 60_000;
  const rawSseMaxDuration =
    overrides.sseMaxDurationMs !== undefined
      ? overrides.sseMaxDurationMs
      : process.env.SSE_MAX_DURATION_MS?.trim()
        ? Number(process.env.SSE_MAX_DURATION_MS.trim())
        : 30 * 60_000;
  const sseMaxDurationMs = Number.isFinite(rawSseMaxDuration)
    ? Math.max(0, Math.round(rawSseMaxDuration))
    : 30 * 60_000;

  const rawPublicBaseUrl =
    overrides.publicBaseUrl !== undefined
      ? overrides.publicBaseUrl
      : process.env.PUBLIC_BASE_URL ?? null;
  let publicBaseUrl: string | null = null;
  if (rawPublicBaseUrl && rawPublicBaseUrl.trim().length > 0) {
    try {
      const parsed = new URL(rawPublicBaseUrl.trim());
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        publicBaseUrl = parsed.origin;
      }
    } catch {
      publicBaseUrl = null;
    }
  }

  const parseCsvList = (raw: string | undefined): string[] =>
    (raw ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter((s) => s.length > 0);

  const allowedSetupHosts = (
    overrides.allowedSetupHosts ??
    parseCsvList(process.env.ALLOWED_SETUP_HOSTS)
  ).map((h) => h.toLowerCase());

  const allowedDevOrigins = (
    overrides.allowedDevOrigins ??
    parseCsvList(process.env.ALLOWED_DEV_ORIGINS)
  ).map((o) => {
    try {
      return new URL(o).origin.toLowerCase();
    } catch {
      return o.toLowerCase();
    }
  });

  const mailTransportRaw = (
    overrides.mailTransport ?? process.env.MAIL_TRANSPORT ?? 'console'
  )
    .trim()
    .toLowerCase();
  const mailTransport: 'console' | 'smtp' =
    mailTransportRaw === 'smtp' ? 'smtp' : 'console';
  const mailFrom =
    (overrides.mailFrom ?? process.env.MAIL_FROM ?? '').trim() ||
    'Flash Studio <no-reply@localhost>';
  const rawSmtpUrl =
    overrides.smtpUrl !== undefined
      ? overrides.smtpUrl
      : process.env.SMTP_URL ?? null;
  const smtpUrl =
    rawSmtpUrl && rawSmtpUrl.trim().length > 0 ? rawSmtpUrl.trim() : null;
  if (mailTransport === 'smtp' && !smtpUrl) {
    throw new Error(
      'MAIL_TRANSPORT=smtp 需要配置 SMTP_URL（smtp:// 或 smtps:// 连接串）',
    );
  }

  return {
    port,
    host,
    nodeEnv,
    dataDir,
    dbPath,
    secret,
    secretSource,
    envAdminPassword,
    maxBodyBytes,
    maxUpstreamResponseBytes,
    maxDecompressedResponseBytes,
    webDistDir,
    siteDir,
    allowInProcessLoopback: overrides.allowInProcessLoopback ?? false,
    allowPrivateUpstreamForMerchants,
    trustProxy,
    trustProxyHops,
    shutdownTimeoutMs,
    sseWriteTimeoutMs,
    sseMaxDurationMs,
    publicBaseUrl,
    allowedSetupHosts,
    allowedDevOrigins,
    mailTransport,
    mailFrom,
    smtpUrl,
  };
}
