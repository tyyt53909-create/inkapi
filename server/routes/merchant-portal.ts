import { Hono } from 'hono';
import { requireAuth } from './auth.js';
import { registerMerchantAccessResaleProbesRoutes } from './merchant-portal/access-resale-probes.js';
import { registerMerchantChannelRoutes } from './merchant-portal/channels-handlers.js';
import {
  createMerchantApplicationsRoutes,
  createMerchantPortalHelpers,
  registerMerchantOverviewAndDepositRoutes,
  type MerchantApplicationsRouteDeps,
  type MerchantChannelView,
  type MerchantComplaintView,
  type MerchantPortalRouteDeps,
} from './merchant-portal/overview-deposit.js';

export {
  createMerchantApplicationsRoutes,
  type MerchantApplicationsRouteDeps,
  type MerchantChannelView,
  type MerchantComplaintView,
  type MerchantPortalRouteDeps,
};

export function createMerchantPortalRoutes(
  deps: MerchantPortalRouteDeps,
): Hono {
  const router = new Hono();
  const helpers = createMerchantPortalHelpers(deps);

  router.use('*', requireAuth());
  router.use('*', async (c, next) => {
    if (!deps.db.getSystemSettings().featureFlags.merchantSelfService) {
      return c.json(
        {
          error: 'feature_disabled',
          message: '商家自助工作台当前已关闭',
        },
        403,
      );
    }
    await next();
  });

  registerMerchantOverviewAndDepositRoutes(router, deps, helpers);
  registerMerchantChannelRoutes(router, deps, helpers);
  registerMerchantAccessResaleProbesRoutes(router, deps, helpers);

  return router;
}
