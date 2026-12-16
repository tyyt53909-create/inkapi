import type { Context, Hono } from 'hono';
import {
  MerchantPortalConflictError,
  MerchantPortalNotFoundError,
  MerchantPortalValidationError,
  type MerchantPortalRepository,
} from '../../db/merchant-portal-repo.js';
import { requireOperator } from '../auth.js';
import {
  addTeamGrantSchema,
  createChannelInvitesSchema,
  updateChannelInviteSchema,
  type ChannelsRouteDeps,
} from './schemas.js';

export async function handleAddChannelTeamGrant(
  c: Context,
  portalRepo: MerchantPortalRepository,
  channelId: string,
  grantedByUserId: string,
) {
  const body = await c.req.json().catch(() => null);
  const parsed = addTeamGrantSchema.safeParse(body);
  if (!parsed.success) {
    return c.json(
      {
        error: 'invalid_request',
        message: parsed.error.issues[0]?.message ?? '参数无效',
      },
      400,
    );
  }
  try {
    const grant = portalRepo.addTeamGrant(
      channelId,
      parsed.data.targetIdentifier,
      grantedByUserId,
      parsed.data.note,
    );
    return c.json({ grant }, 201);
  } catch (err) {
    if (err instanceof MerchantPortalValidationError) {
      return c.json({ error: err.code, message: err.message }, 400);
    }
    if (err instanceof MerchantPortalNotFoundError) {
      return c.json({ error: err.code, message: err.message }, 404);
    }
    if (err instanceof MerchantPortalConflictError) {
      return c.json({ error: err.code, message: err.message }, 409);
    }
    throw err;
  }
}

export async function handleCreateChannelInvites(
  c: Context,
  portalRepo: MerchantPortalRepository,
  channelId: string,
  merchantId: string,
) {
  const body = await c.req.json().catch(() => ({}));
  const parsed = createChannelInvitesSchema.safeParse(body ?? {});
  if (!parsed.success) {
    return c.json(
      {
        error: 'invalid_request',
        message: parsed.error.issues[0]?.message ?? '参数无效',
      },
      400,
    );
  }
  try {
    const invites = portalRepo.createChannelInvites(channelId, merchantId, {
      count: parsed.data.count,
      maxUses: parsed.data.maxUses,
      expiresInDays: parsed.data.expiresInDays,
      expiresAt: parsed.data.expiresAt,
      note: parsed.data.note,
    });
    return c.json({ invites }, 201);
  } catch (err) {
    if (err instanceof MerchantPortalValidationError) {
      return c.json({ error: err.code, message: err.message }, 400);
    }
    if (err instanceof MerchantPortalConflictError) {
      return c.json({ error: err.code, message: err.message }, 409);
    }
    throw err;
  }
}

export async function handleUpdateChannelInvite(
  c: Context,
  portalRepo: MerchantPortalRepository,
  channelId: string,
  inviteId: string,
) {
  const body = await c.req.json().catch(() => null);
  const parsed = updateChannelInviteSchema.safeParse(body);
  if (!parsed.success) {
    return c.json(
      {
        error: 'invalid_request',
        message: parsed.error.issues[0]?.message ?? '参数无效',
      },
      400,
    );
  }
  const invite = portalRepo.updateChannelInvite(channelId, inviteId, {
    enabled: parsed.data.enabled,
  });
  if (!invite) {
    return c.json({ error: 'not_found', message: '渠道邀请码不存在' }, 404);
  }
  return c.json({ invite });
}

export function registerChannelAccessRoutes(
  router: Hono,
  deps: ChannelsRouteDeps,
  portalRepo: MerchantPortalRepository | null,
): void {
  // --- Operator Aliases for Team Grants & Channel Invites ---

  router.get('/:id/access', requireOperator(), (c) => {
    if (!portalRepo) {
      return c.json(
        { error: 'service_unavailable', message: '渠道授权服务未就绪' },
        500,
      );
    }
    const id = c.req.param('id');
    const channel = deps.repo.getChannelById(id);
    if (!channel) {
      return c.json({ error: 'not_found', message: '渠道不存在' }, 404);
    }
    return c.json(portalRepo.listChannelAccess(id));
  });

  router.post('/:id/team-grants', requireOperator(), async (c) => {
    if (!portalRepo) {
      return c.json(
        { error: 'service_unavailable', message: '渠道授权服务未就绪' },
        500,
      );
    }
    const id = c.req.param('id');
    const channel = deps.repo.getChannelById(id);
    if (!channel) {
      return c.json({ error: 'not_found', message: '渠道不存在' }, 404);
    }
    const operatorUser = c.get('user');
    return handleAddChannelTeamGrant(
      c,
      portalRepo,
      id,
      operatorUser?.id ?? 'operator',
    );
  });

  router.delete('/:id/team-grants/:grantId', requireOperator(), (c) => {
    if (!portalRepo) {
      return c.json(
        { error: 'service_unavailable', message: '渠道授权服务未就绪' },
        500,
      );
    }
    const id = c.req.param('id');
    const grantId = c.req.param('grantId');
    const channel = deps.repo.getChannelById(id);
    if (!channel) {
      return c.json({ error: 'not_found', message: '渠道不存在' }, 404);
    }
    const deleted = portalRepo.removeTeamGrant(id, grantId);
    if (!deleted) {
      return c.json({ error: 'not_found', message: '授权记录不存在' }, 404);
    }
    return c.json({ ok: true });
  });

  router.post('/:id/invites', requireOperator(), async (c) => {
    if (!portalRepo) {
      return c.json(
        { error: 'service_unavailable', message: '渠道授权服务未就绪' },
        500,
      );
    }
    const id = c.req.param('id');
    const channel = deps.repo.getChannelById(id);
    if (!channel) {
      return c.json({ error: 'not_found', message: '渠道不存在' }, 404);
    }
    return handleCreateChannelInvites(
      c,
      portalRepo,
      id,
      channel.ownerMerchantId,
    );
  });

  router.patch('/:id/invites/:inviteId', requireOperator(), async (c) => {
    if (!portalRepo) {
      return c.json(
        { error: 'service_unavailable', message: '渠道授权服务未就绪' },
        500,
      );
    }
    const id = c.req.param('id');
    const inviteId = c.req.param('inviteId');
    const channel = deps.repo.getChannelById(id);
    if (!channel) {
      return c.json({ error: 'not_found', message: '渠道不存在' }, 404);
    }
    return handleUpdateChannelInvite(c, portalRepo, id, inviteId);
  });

  router.delete('/:id/invites/:inviteId', requireOperator(), (c) => {
    if (!portalRepo) {
      return c.json(
        { error: 'service_unavailable', message: '渠道授权服务未就绪' },
        500,
      );
    }
    const id = c.req.param('id');
    const inviteId = c.req.param('inviteId');
    const channel = deps.repo.getChannelById(id);
    if (!channel) {
      return c.json({ error: 'not_found', message: '渠道不存在' }, 404);
    }
    const deleted = portalRepo.deleteChannelInvite(id, inviteId);
    if (!deleted) {
      return c.json({ error: 'not_found', message: '渠道邀请码不存在' }, 404);
    }
    return c.json({ ok: true });
  });
}
