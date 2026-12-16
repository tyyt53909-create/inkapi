import { Hono } from 'hono';
import { SettlementService } from '../core/settlement-worker.js';
import { MerchantPortalRepository } from '../db/merchant-portal-repo.js';
import type { ChannelRecord } from '../db/repositories.js';
import { registerChannelAccessRoutes } from './channels/access-handlers.js';
import { registerChannelAdminCrudRoutes } from './channels/admin-crud.js';
import { registerChannelCostBillingRoutes } from './channels/cost-billing-routes.js';
import { registerChannelMediaProfileRoutes } from './channels/media-profiles-routes.js';
import { registerChannelQuotaEstimateRoutes } from './channels/quota-estimate-routes.js';
import { registerChannelProbeRoutes } from './channels/probe-helpers.js';
import { registerMagpiePluginRoutes } from './channels/magpie-plugins-routes.js';
import type { ChannelsRouteDeps } from './channels/schemas.js';

export {
  addTeamGrantSchema,
  allowPrivateNetworkForContext,
  channelBaseShape,
  cleanExtraHeaders,
  cleanOverrides,
  createChannelInvitesSchema,
  createChannelSchema,
  detectEngineSchema,
  isSameOriginUrl,
  probeModelsSchema,
  probeQuotaSchema,
  unquarantineSchema,
  updateChannelInviteSchema,
  updateChannelSchema,
  validateUpstreamBaseUrl,
  validateUpstreamBaseUrlWithDns,
  type ChannelsRouteDeps,
} from './channels/schemas.js';
export {
  executeProbeModelsHelper,
  executeProbeQuotaHelper,
  runChannelInferenceTestHelper,
} from './channels/probe-helpers.js';
export {
  handleAddChannelTeamGrant,
  handleCreateChannelInvites,
  handleUpdateChannelInvite,
} from './channels/access-handlers.js';

export function createChannelsRoutes(deps: ChannelsRouteDeps): Hono {
  const router = new Hono();
  const settlement = deps.db
    ? new SettlementService(deps.db, deps.repo, undefined, deps.runtime)
    : null;
  const portalRepo =
    deps.merchantPortal ??
    (deps.db ? new MerchantPortalRepository(deps.db) : null);

  const buildSnapshot = (ch: ChannelRecord, now = Date.now()) => {
    const settings = deps.db?.getSystemSettings();
    return deps.runtime.getChannelSnapshot(
      ch.id,
      now,
      ch.quotaGuardPercent,
      settings?.adaptiveRouting,
      ch.lowBalanceGuardCny,
      settings?.relayQuota?.usdToCnyRate ?? 7.2,
      ch,
    );
  };

  registerChannelProbeRoutes(router, deps, buildSnapshot);
  registerMagpiePluginRoutes(router, deps);
  registerChannelCostBillingRoutes(router, deps);
  registerChannelQuotaEstimateRoutes(router, deps);
  registerChannelMediaProfileRoutes(router, deps);
  registerChannelAdminCrudRoutes(router, deps, {
    settlement,
    portalRepo,
    buildSnapshot,
  });
  registerChannelAccessRoutes(router, deps, portalRepo);

  return router;
}
