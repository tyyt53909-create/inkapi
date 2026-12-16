import { Hono, type MiddlewareHandler } from 'hono';
import { HTTPException } from 'hono/http-exception';
import type { AppConfig } from './config.js';
import { MysteryShopperEngine } from './core/mystery-shopper.js';
import type { ModerationPipeline } from './core/moderation.js';
import { AlertNotifier } from './core/notifier.js';
import { wirePhase2aPaymentHooks } from './core/payments/hooks-wiring.js';
import { PaymentService } from './core/payments/service.js';
import { CHANNEL_PRESETS } from './core/presets.js';
import { MAINSTREAM_RELAY_PRICING_PRESETS } from './core/pricing.js';
import { formatProtocolError } from './core/proxy.js';
import { resolveDeadLetterPath } from './core/proxy/dead-letter-logs.js';
import { createMailer, type Mailer } from './core/mailer.js';
import { MediaGatewayRuntime } from './core/media/runtime.js';
import { RuntimeState } from './core/runtime-state.js';
import { SelfHostedTelemetryPoller } from './core/self-hosted-poller.js';
import { serveWebStatic } from './core/static-files.js';
import {
  SupportChatService,
  type SupportAutoResponder,
} from './core/support-chat.js';
import { MagpiePluginManager } from './core/magpie-plugins/index.js';
import { UsagePoller } from './core/usage-poller.js';
import { UserAlertsService } from './core/user-alerts.js';
import { IdentityRepository } from './db/identity-repo.js';
import { MerchantPortalRepository } from './db/merchant-portal-repo.js';
import { OAuthReferralRepository } from './db/oauth-referral-repo.js';
import { RedeemRepository } from './db/redeem-repo.js';
import type { OAuthProviderOverrides } from './core/oauth/providers.js';
import { FlashRepository } from './db/repositories.js';
import { DatabaseCommitError, type FlashDatabase } from './db/sqlite.js';
import { createGeminiV1BetaRoutes } from './protocols/gemini-routes.js';
import { createPublicMediaTicketRoutes } from './protocols/media-routes.js';
import {
  createBillingAliasRoutes,
  createProxyRoutes,
} from './protocols/proxy-routes.js';
import {
  createAuthRoutes,
  createCsrfGuardMiddleware,
  createMustChangePasswordMiddleware,
  createSessionMiddleware,
  requireAuth,
  requireOperator,
} from './routes/auth.js';
import {
  createAdminKeysRoutes,
  createOperatorOrAdminKeyGuard,
} from './routes/admin-keys.js';
import { createChannelsRoutes } from './routes/channels.js';
import {
  createComplaintsRoutes,
  createUserComplaintsHandler,
} from './routes/complaints.js';
import { createKeysRoutes } from './routes/keys.js';
import { createLedgerRoutes } from './routes/ledger.js';
import { createLogsRoutes } from './routes/logs.js';
import { createMeRoutes } from './routes/me.js';
import { createMeMediaRoutes } from './routes/me-media.js';
import { createMePlaygroundRoutes } from './routes/me-playground.js';
import { createMediaAdminRoutes } from './routes/media-admin.js';
import {
  createMeSessionsRoutes,
  createSecurityAuditRoutes,
} from './routes/security-sessions.js';
import { createMembersRoutes } from './routes/members.js';
import { createOrgsRoutes } from './routes/orgs.js';
import {
  createMerchantApplicationsRoutes,
  createMerchantPortalRoutes,
} from './routes/merchant-portal.js';
import { createMerchantsRoutes } from './routes/merchants.js';
import { createMetricsRoutes } from './routes/metrics.js';
import {
  createPaymentsRoutes,
  createPaymentWebhooksRoutes,
} from './routes/payments.js';
import { createWithdrawalsRoutes } from './routes/withdrawals.js';
import { createScopedPromosRoutes } from './routes/scoped-promos.js';
import { createPlaygroundRoutes } from './routes/playground.js';
import { createPublicRoutes } from './routes/public.js';
import {
  createAdminSupportRoutes,
  createPublicSupportRoutes,
} from './routes/support.js';
import { createAllApiHubRoutes } from './routes/all-api-hub.js';
import {
  createMeOAuthBindingsRoutes,
  createOAuthRoutes,
} from './routes/oauth.js';
import {
  createMeReferralsRoutes,
  createOperatorReferralsRoutes,
  createPublicPricingRoutes,
} from './routes/referrals.js';
import { createRedeemCodesRoutes } from './routes/redeem-codes.js';
import { createSettingsRoutes } from './routes/settings.js';
import {
  createPublicSiteBrandRoutes,
  createSiteBrandRoutes,
} from './routes/site-brand.js';
import { createSetupRoutes } from './routes/setup.js';
import { createStage6OpsRoutes } from './routes/stage6-ops.js';
import { createStatsRoutes } from './routes/stats.js';
import {
  createMeSubscriptionsRoutes,
  createOperatorSubscriptionsRoutes,
} from './routes/subscriptions.js';
import { createUsersRoutes } from './routes/users.js';
import {
  createMarketReputationRoutes,
  createVerificationRoutes,
  executeManualProbeNowRoute,
} from './routes/verification.js';
import { APP_VERSION } from './version.js';

export { APP_VERSION };

export interface AppContext {
  config: AppConfig;
  db: FlashDatabase;
  startedAt: number;
  repo?: FlashRepository;
  identity?: IdentityRepository;
  redeem?: RedeemRepository;
  merchantPortal?: MerchantPortalRepository;
  runtime?: RuntimeState;
  usagePoller?: UsagePoller;
  selfHostedPoller?: SelfHostedTelemetryPoller;
  notifier?: AlertNotifier;
  mysteryShopper?: MysteryShopperEngine;
  moderation?: ModerationPipeline;
  paymentService?: PaymentService;
  magpiePlugins?: MagpiePluginManager;
  mailer?: Mailer;
  oauthProviderOverrides?: OAuthProviderOverrides;
  mediaRuntime?: MediaGatewayRuntime;
  isShuttingDown?: () => boolean;
  supportAutoResponder?: SupportAutoResponder;
}

export function createSelfHostedTelemetryPoller(
  repo: FlashRepository,
  runtime: RuntimeState,
  db: FlashDatabase,
): SelfHostedTelemetryPoller {
  return new SelfHostedTelemetryPoller(repo, {
    getActiveCount: (channelId) => runtime.getActiveCount(channelId),
    getEffectiveMaxConcurrency: (ch) => runtime.getEffectiveMaxConcurrency(ch),
    onSnapshot: (channelId, snapshot) => {
      const ch = repo.getChannelById(channelId);
      return runtime.setSelfHostedTelemetry(
        channelId,
        snapshot,
        ch,
        db.getSystemSettings().adaptiveRouting,
        snapshot.fetchedAt,
      );
    },
  });
}

export function createApp(ctx: AppContext): Hono {
  ctx.db.setDeadLetterPath(resolveDeadLetterPath(ctx.config.dataDir));
  const app = new Hono();
  const repo = ctx.repo ?? new FlashRepository(ctx.db, ctx.config.secret);
  const identity = ctx.identity ?? new IdentityRepository(ctx.db);
  const redeem = ctx.redeem ?? new RedeemRepository(ctx.db);
  const merchantPortal =
    ctx.merchantPortal ?? new MerchantPortalRepository(ctx.db, identity);
  const oauthRepo = new OAuthReferralRepository(ctx.db);
  const mailer = ctx.mailer ?? createMailer(ctx.config);
  const userAlerts = new UserAlertsService(ctx.db, repo, identity);
  repo.setOnWalletCharged((walletMemberId) => {
    void userAlerts.checkWalletUsersLowBalance(walletMemberId).catch(() => {});
  });
  repo.setOnWalletRecovered((walletMemberId) => {
    userAlerts.resetWalletUsersCooldownIfRecovered(walletMemberId);
  });
  const runtime = ctx.runtime ?? new RuntimeState(ctx.db);
  if (!ctx.runtime) {
    runtime.hydrateSubscriptionWindows(repo);
  }

  const CONSOLE_CSP =
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: https:; media-src 'self' blob: data:; font-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'";

  app.onError((err, c) => {
    if (err instanceof DatabaseCommitError) {
      return c.json(
        {
          error: 'database_commit_failed',
          message: '数据持久化提交失败，请稍后重试',
        },
        500,
      );
    }
    if (err instanceof HTTPException) {
      return err.getResponse();
    }
    console.error(err);
    return c.text('Internal Server Error', 500);
  });

  app.use('*', async (c, next) => {
    await next();
    c.res.headers.set('X-Content-Type-Options', 'nosniff');
    if (!c.res.headers.has('Referrer-Policy')) {
      c.res.headers.set('Referrer-Policy', 'strict-origin-when-cross-origin');
    }
    c.res.headers.set('X-Frame-Options', 'DENY');
    if (!c.res.headers.has('Content-Security-Policy')) {
      c.res.headers.set('Content-Security-Policy', CONSOLE_CSP);
    }
    const isHttps =
      c.req.url.startsWith('https://') ||
      (ctx.config.trustProxy &&
        c.req
          .header('x-forwarded-proto')
          ?.split(',')[0]
          ?.trim()
          .toLowerCase() === 'https');
    if (isHttps) {
      c.res.headers.set(
        'Strict-Transport-Security',
        'max-age=31536000; includeSubDomains',
      );
    }
  });
  const notifier = ctx.notifier ?? new AlertNotifier(ctx.db);
  const supportChat = new SupportChatService(ctx.db, ctx.supportAutoResponder);
  const paymentService =
    ctx.paymentService ??
    new PaymentService({
      db: ctx.db,
      repo,
      masterSecret: ctx.config.secret,
    });
  wirePhase2aPaymentHooks({ db: ctx.db, repo, paymentService });
  const magpiePlugins =
    ctx.magpiePlugins ??
    new MagpiePluginManager(ctx.db, ctx.config.secret, ctx.config.dataDir);
  const usagePoller =
    ctx.usagePoller ??
    new UsagePoller(repo, runtime, notifier, ctx.db, magpiePlugins);
  usagePoller.setMagpiePlugins(magpiePlugins);
  const mysteryShopper =
    ctx.mysteryShopper ??
    new MysteryShopperEngine(ctx.db, repo, notifier, {
      allowPrivateUpstreamForMerchants:
        ctx.config.allowPrivateUpstreamForMerchants,
    });
  const selfHostedPoller =
    ctx.selfHostedPoller ??
    createSelfHostedTelemetryPoller(repo, runtime, ctx.db);
  const mediaRuntime =
    ctx.mediaRuntime ??
    new MediaGatewayRuntime({
      config: ctx.config,
      db: ctx.db,
      repo,
      runtime,
    });

  app.get('/health', (c) => {
    const shuttingDown = ctx.isShuttingDown?.() ?? false;
    const dbOk = ctx.db.ping();
    const uptimeSec = Math.floor((Date.now() - ctx.startedAt) / 1000);
    if (shuttingDown) {
      return c.json(
        {
          status: 'shutting_down',
          service: 'flash-studio',
          version: APP_VERSION,
          uptimeSec,
          db: dbOk ? 'ok' : 'error',
        },
        503,
      );
    }
    return c.json(
      {
        status: dbOk ? 'ok' : 'degraded',
        service: 'flash-studio',
        version: APP_VERSION,
        uptimeSec,
        db: dbOk ? 'ok' : 'error',
      },
      dbOk ? 200 : 503,
    );
  });

  app.route('/setup', createSetupRoutes({ config: ctx.config, db: ctx.db }));
  app.route(
    '/metrics',
    createMetricsRoutes({
      config: ctx.config,
      db: ctx.db,
      repo,
      runtime,
      identity,
    }),
  );

  const API_WRITE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
  app.use('/api/*', async (c, next) => {
    await next();
    if (c.error instanceof DatabaseCommitError) {
      c.res = c.json(
        {
          error: 'database_commit_failed',
          message: '数据持久化提交失败，请稍后重试',
        },
        500,
      );
      return;
    }
    if (API_WRITE_METHODS.has(c.req.method.toUpperCase()) && c.res.status < 400) {
      try {
        ctx.db.flushGroupCommit({ rethrow: true });
      } catch {
        c.res = c.json(
          {
            error: 'database_commit_failed',
            message: '数据持久化提交失败，请稍后重试',
          },
          500,
        );
      }
    }
  });

  app.route(
    '/api/public',
    createPublicRoutes({
      db: ctx.db,
      repo,
      runtime,
    }),
  );
  app.route(
    '/api/public',
    createPublicPricingRoutes({
      db: ctx.db,
      repo,
    }),
  );
  app.route('/api/public', createPublicSiteBrandRoutes({ db: ctx.db }));
  app.route(
    '/api/public/support',
    createPublicSupportRoutes({ config: ctx.config, support: supportChat }),
  );

  // Public signature-verified payment webhooks (bypass CSRF/Session; enforce raw payload verification + rate limit)
  app.route(
    '/api/webhooks/payments',
    createPaymentWebhooksRoutes({
      config: ctx.config,
      db: ctx.db,
      paymentService,
    }),
  );

  app.use(
    '/api/*',
    createCsrfGuardMiddleware(ctx.config.allowedDevOrigins ?? []),
  );
  app.use(
    '/api/*',
    createSessionMiddleware({
      config: ctx.config,
      db: ctx.db,
      identity,
    }),
  );
  app.use('/api/*', createMustChangePasswordMiddleware());
  if (ctx.db.singleMerchant) {
    // Include the batch and reconciliation routes registered outside the portal router.
    for (const path of [
      'merchant', 'merchants', 'merchant-applications', 'market',
      'complaints', 'withdrawals', 'me/complaints', 'me/merchant-application',
    ]) {
      app.use(`/api/${path}/*`, async (c) => c.json({ error: 'single_merchant_only' }, 404));
    }
  }

  app.route(
    '/api/auth/oauth',
    createOAuthRoutes({
      config: ctx.config,
      db: ctx.db,
      identity,
      repo,
      oauthRepo,
      providerOverrides: ctx.oauthProviderOverrides,
    }),
  );
  app.route(
    '/api/auth',
    createAuthRoutes({
      config: ctx.config,
      db: ctx.db,
      identity,
      repo,
      redeem,
      mailer,
    }),
  );

  app.route(
    '/api/me/oauth-bindings',
    createMeOAuthBindingsRoutes({
      config: ctx.config,
      db: ctx.db,
      identity,
      repo,
      oauthRepo,
      providerOverrides: ctx.oauthProviderOverrides,
    }),
  );
  app.route(
    '/api/me/referrals',
    createMeReferralsRoutes({
      db: ctx.db,
      repo,
      oauthRepo,
    }),
  );

  app.route(
    '/api/me/complaints',
    createUserComplaintsHandler({ db: ctx.db, repo, identity, mysteryShopper }),
  );
  app.route(
    '/api/me/sessions',
    createMeSessionsRoutes({ config: ctx.config, db: ctx.db, identity }),
  );
  app.route(
    '/api/me/subscriptions',
    createMeSubscriptionsRoutes({ db: ctx.db, repo, identity, runtime }),
  );
  app.route(
    '/api/me/media',
    createMeMediaRoutes({ db: ctx.db, repo, identity, mediaRuntime }),
  );
  app.route(
    '/api/me',
    createMeRoutes({
      config: ctx.config,
      db: ctx.db,
      repo,
      identity,
      redeem,
      merchantPortal,
      userAlerts,
      runtime,
      notifier,
      usagePoller,
      mysteryShopper,
    }),
  );
  app.route(
    '/api/me',
    createMePlaygroundRoutes({
      config: ctx.config,
      db: ctx.db,
      repo,
      identity,
      runtime,
      merchantPortal,
      usagePoller,
      mysteryShopper,
      notifier,
    }),
  );

  app.route(
    '/',
    createStage6OpsRoutes({
      db: ctx.db,
      repo,
      identity,
      merchantPortal,
      notifier,
      requireOperatorMiddleware: requireOperator(),
    }),
  );

  app.route(
    '/api/merchant',
    createMerchantPortalRoutes({
      config: ctx.config,
      db: ctx.db,
      repo,
      identity,
      merchantPortal,
      runtime,
      usagePoller,
      selfHostedPoller,
      mysteryShopper,
      notifier,
    }),
  );

  app.use('/api/market/*', requireAuth());
  app.route('/api/market', createMarketReputationRoutes(ctx.db));

  app.route(
    '/api/complaints',
    createComplaintsRoutes({
      db: ctx.db,
      repo,
      identity,
      mysteryShopper,
      notifier,
    }),
  );

  app.get('/api/presets', requireAuth(), (c) => {
    return c.json({
      presets: CHANNEL_PRESETS,
      pricingPresets: MAINSTREAM_RELAY_PRICING_PRESETS,
    });
  });

  app.route(
    '/api',
    createAllApiHubRoutes({
      config: ctx.config,
      db: ctx.db,
      repo,
      identity,
      runtime,
      merchantPortal,
      oauthRepo,
    }),
  );

  const operatorGuard = createOperatorOrAdminKeyGuard({ db: ctx.db });

  app.route(
    '/api/payments',
    createPaymentsRoutes({
      config: ctx.config,
      db: ctx.db,
      repo,
      identity,
      paymentService,
      notifier,
      operatorGuard,
    }),
  );

  app.route(
    '/api/withdrawals',
    createWithdrawalsRoutes({
      db: ctx.db,
      repo,
      identity,
      masterSecret: ctx.config.secret,
      operatorGuard,
    }),
  );

  app.route(
    '/api/scoped-promos',
    createScopedPromosRoutes({
      db: ctx.db,
      identity,
      operatorGuard,
    }),
  );

  app.route(
    '/api/orgs',
    createOrgsRoutes({
      db: ctx.db,
      repo,
      identity,
      runtime,
      masterSecret: ctx.config.secret,
    }),
  );

  app.use('/api/*', async (c, next) => {
    if (
      c.req.path === '/api/presets' ||
      c.req.path.startsWith('/api/public/') ||
      c.req.path.startsWith('/api/webhooks/payments/') ||
      c.req.path === '/api/payments' ||
      c.req.path.startsWith('/api/payments/') ||
      c.req.path === '/api/withdrawals' ||
      c.req.path.startsWith('/api/withdrawals/') ||
      c.req.path === '/api/scoped-promos' ||
      c.req.path.startsWith('/api/scoped-promos/') ||
      c.req.path === '/api/orgs' ||
      c.req.path.startsWith('/api/orgs/') ||
      c.req.path.startsWith('/api/auth/') ||
      c.req.path === '/api/me' ||
      c.req.path.startsWith('/api/me/') ||
      c.req.path === '/api/merchant' ||
      c.req.path.startsWith('/api/merchant/') ||
      c.req.path.startsWith('/api/market/') ||
      c.req.path === '/api/complaints' ||
      c.req.path.startsWith('/api/complaints/') ||
      c.req.path === '/api/user/self' ||
      c.req.path === '/api/usage/token' ||
      c.req.path === '/api/usage/token/' ||
      c.req.path === '/api/models/public'
    ) {
      return next();
    }
    return operatorGuard(c, next);
  });

  app.route(
    '/api/support',
    createAdminSupportRoutes({ support: supportChat }),
  );

  app.post('/api/channels/:id/probe-now', (c) =>
    executeManualProbeNowRoute(c, { repo, mysteryShopper }),
  );

  app.route(
    '/api/media-admin',
    createMediaAdminRoutes({
      db: ctx.db,
      repo,
      mediaRuntime,
    }),
  );

  app.route(
    '/api/channels',
    createChannelsRoutes({
      db: ctx.db,
      repo,
      runtime,
      usagePoller,
      selfHostedPoller,
      merchantPortal,
      magpiePlugins,
      mediaRuntime,
    }),
  );
  app.route('/api/members', createMembersRoutes({ repo, runtime }));
  app.route(
    '/api/keys',
    createKeysRoutes({
      config: ctx.config,
      db: ctx.db,
      repo,
      runtime,
      merchantPortal,
      usagePoller,
      notifier,
      mysteryShopper,
    }),
  );
  app.route('/api/admin-keys', createAdminKeysRoutes({ db: ctx.db }));
  app.route('/api/site-brand', createSiteBrandRoutes({ db: ctx.db }));
  app.route(
    '/api/users',
    createUsersRoutes({ config: ctx.config, db: ctx.db, repo, identity }),
  );
  app.route(
    '/api/merchants',
    createMerchantsRoutes({
      db: ctx.db,
      repo,
      identity,
      merchantPortal,
      runtime,
      notifier,
    }),
  );
  app.route(
    '/api/merchant-applications',
    createMerchantApplicationsRoutes({
      db: ctx.db,
      repo,
      identity,
      merchantPortal,
    }),
  );
  app.route(
    '/api/redeem-codes',
    createRedeemCodesRoutes({ db: ctx.db, redeem }),
  );
  app.route(
    '/api/referrals',
    createOperatorReferralsRoutes({ db: ctx.db, repo, oauthRepo }),
  );
  app.route(
    '/api/security-audit',
    createSecurityAuditRoutes({ db: ctx.db }),
  );
  app.route(
    '/api/settings',
    createSettingsRoutes({
      db: ctx.db,
      repo,
      runtime,
      usagePoller,
      selfHostedPoller,
      notifier,
    }),
  );
  app.route(
    '/api/stats',
    createStatsRoutes({
      db: ctx.db,
      repo,
      runtime,
      dataDir: ctx.config.dataDir,
    }),
  );
  app.route('/api/logs', createLogsRoutes({ db: ctx.db, repo }));
  app.route('/api/ledger', createLedgerRoutes({ db: ctx.db }));
  app.route(
    '/api/subscriptions',
    createOperatorSubscriptionsRoutes({ db: ctx.db, repo, identity, runtime }),
  );
  app.route(
    '/api/verification',
    createVerificationRoutes({
      db: ctx.db,
      repo,
      mysteryShopper,
      dataDir: ctx.config.dataDir,
    }),
  );
  app.route(
    '/api/playground',
    createPlaygroundRoutes({
      config: ctx.config,
      db: ctx.db,
      repo,
      runtime,
      merchantPortal,
    }),
  );

  const proxyDeps = {
    config: ctx.config,
    db: ctx.db,
    repo,
    runtime,
    merchantPortal,
    usagePoller,
    notifier,
    mysteryShopper,
    moderation: ctx.moderation,
    magpiePlugins,
    mediaRuntime,
  };

  const shutdownGate: MiddlewareHandler = async (c, next) => {
    if (ctx.isShuttingDown?.()) {
      const protocol = c.req.path.startsWith('/v1beta')
        ? 'gemini'
        : c.req.path.includes('/messages')
          ? 'anthropic'
          : 'openai-chat';
      return formatProtocolError(
        protocol,
        503,
        'overloaded_error',
        'Flash Studio is shutting down. Please retry shortly.',
        {
          Connection: 'close',
          'Retry-After': '5',
        },
      );
    }
    return next();
  };

  app.use('/v1/*', shutdownGate);
  app.use('/v1beta/*', shutdownGate);
  app.use('/api/me/playground/*', shutdownGate);
  app.use('/dashboard/billing/*', shutdownGate);

  app.route('/v1', createProxyRoutes(proxyDeps));
  app.route('/v1beta', createGeminiV1BetaRoutes(proxyDeps));
  app.route('/dashboard/billing', createBillingAliasRoutes(proxyDeps));
  // Independent Bearer-less signed ticket route for private media asset downloads (Design §4)
  app.route('/media', createPublicMediaTicketRoutes(mediaRuntime));

  app.get('*', (c) => {
    const resp = serveWebStatic(c, ctx.config.webDistDir, ctx.config.siteDir);
    if (resp) return resp;
    return c.json({ error: 'not_found' }, 404);
  });

  return app;
}
