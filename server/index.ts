import { serve } from '@hono/node-server';
import {
  APP_VERSION,
  createApp,
  createSelfHostedTelemetryPoller,
} from './app.js';
import {
  isLoopbackBindHost,
  isProductionEnv,
  loadConfig,
} from './config.js';
import { BackgroundMaintenance } from './core/health-prober.js';
import { MediaGatewayRuntime } from './core/media/runtime.js';
import { metricsCollector } from './core/metrics-collector.js';
import { MysteryShopperEngine } from './core/mystery-shopper.js';
import { AlertNotifier } from './core/notifier.js';
import { RuntimeState } from './core/runtime-state.js';
import { closeUpstreamAgents } from './core/upstream-fetch.js';
import { UsagePoller } from './core/usage-poller.js';
import { FlashRepository } from './db/repositories.js';
import { FlashDatabase } from './db/sqlite.js';

const config = loadConfig();
const db = new FlashDatabase(config.dbPath, { singleMerchant: true });
const repo = new FlashRepository(db, config.secret);
const runtime = new RuntimeState(db);
runtime.hydrateSubscriptionWindows(repo);
const notifier = new AlertNotifier(db);
const usagePoller = new UsagePoller(repo, runtime, notifier, db);
const mysteryShopper = new MysteryShopperEngine(db, repo, notifier, {
  allowPrivateUpstreamForMerchants: config.allowPrivateUpstreamForMerchants,
});
const selfHostedPoller = createSelfHostedTelemetryPoller(repo, runtime, db);
const maintenance = new BackgroundMaintenance(
  db,
  repo,
  runtime,
  notifier,
  config.dataDir,
);
const mediaRuntime = new MediaGatewayRuntime({
  config,
  db,
  repo,
  runtime,
});
const startedAt = Date.now();
let shuttingDown = false;
let pendingExitCode = 0;
const app = createApp({
  config,
  db,
  repo,
  runtime,
  usagePoller,
  selfHostedPoller,
  notifier,
  mysteryShopper,
  mediaRuntime,
  startedAt,
  isShuttingDown: () => shuttingDown,
});
usagePoller.start();
selfHostedPoller.start();
maintenance.start();
mysteryShopper.start();
mediaRuntime.start();
metricsCollector.startEventLoopMonitor();

const server = serve(
  {
    fetch: app.fetch,
    hostname: config.host,
    port: config.port,
  },
  (info) => {
    console.log(
      `[Flash Studio v${APP_VERSION}] listening on http://${info.address}:${info.port}`,
    );
    console.log(`[Flash Studio] SQLite database: ${config.dbPath}`);
    if (!config.envAdminPassword) {
      if (!isLoopbackBindHost(config.host) || isProductionEnv(config)) {
        console.warn(
          '[Flash Studio][SECURITY] Running on non-loopback host or NODE_ENV=production without FLASH_STUDIO_ADMIN_PASSWORD: passwordless bypass is DISABLED. Configure FLASH_STUDIO_ADMIN_PASSWORD or set an admin password in DB.',
        );
      } else {
        console.log(
          '[Flash Studio] No env admin password set: loopback (127.0.0.1) bypass enabled unless password is set in UI.',
        );
      }
    }
  },
);

// Support very long streaming generations (384K output on DeepSeek V4.1 Flash)
if ('requestTimeout' in server) {
  (server as { requestTimeout: number }).requestTimeout = 0;
}
if ('headersTimeout' in server) {
  (server as { headersTimeout: number }).headersTimeout = 60_000;
}
if ('keepAliveTimeout' in server) {
  (server as { keepAliveTimeout: number }).keepAliveTimeout = 65_000;
}

function shutdown(signal: string, exitCode = 0): void {
  pendingExitCode = Math.max(pendingExitCode, exitCode);
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(
    `[Flash Studio] Received ${signal}, draining in-flight requests (timeout ${config.shutdownTimeoutMs}ms)...`,
  );
  usagePoller.stop();
  selfHostedPoller.stop();
  maintenance.stop();
  mysteryShopper.stop();
  metricsCollector.stopEventLoopMonitor();

  const mediaDrainPromise = mediaRuntime
    .stop(Math.min(5_000, config.shutdownTimeoutMs))
    .catch((err) => {
      console.error('[Flash Studio] Error stopping media runtime:', err);
    });

  const forceTimer = setTimeout(() => {
    console.error(
      `[Flash Studio] Graceful shutdown timed out after ${config.shutdownTimeoutMs}ms, forcing exit.`,
    );
    closeUpstreamAgents();
    runtime.close();
    db.close();
    process.exit(1);
  }, config.shutdownTimeoutMs);
  forceTimer.unref();

  server.close((err) => {
    void mediaDrainPromise.finally(() => {
      clearTimeout(forceTimer);
      if (err) {
        console.error('[Flash Studio] Error closing HTTP server:', err);
      }
      closeUpstreamAgents();
      runtime.close();
      db.close();
      process.exit(err ? 1 : pendingExitCode);
    });
  });

  (
    server as unknown as { closeIdleConnections?: () => void }
  ).closeIdleConnections?.();
}

process.on('SIGINT', () => shutdown('SIGINT', 0));
process.on('SIGTERM', () => shutdown('SIGTERM', 0));
process.on('unhandledRejection', (reason) => {
  console.error('[Flash Studio] Unhandled promise rejection:', reason);
});
process.on('uncaughtException', (err) => {
  console.error('[Flash Studio] Uncaught exception:', err);
  shutdown('uncaughtException', 1);
});
