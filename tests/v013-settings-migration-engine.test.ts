import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../server/config.js';
import {
  buildResaleValidationCandidate,
  exportV012ChannelRelations,
  restoreV012ChannelGrantsAndInvites,
  sortAndValidateImportedChannels,
  validateAndResolveImportedResale,
} from '../server/core/settings-v012-migration.js';
import { IdentityRepository } from '../server/db/identity-repo.js';
import { FlashRepository } from '../server/db/repositories.js';
import { FlashDatabase } from '../server/db/sqlite.js';

const tempDirs: string[] = [];

function createEnv() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flash-v013-mig-'));
  tempDirs.push(dataDir);
  const config = loadConfig({ dataDir, allowInProcessLoopback: true });
  const db = new FlashDatabase(config.dbPath);
  const repo = new FlashRepository(db, config.secret);
  const identity = new IdentityRepository(db);
  return { db, repo, identity };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('Stage 6-6: v0.12 Settings Export/Import Migration Engine', () => {
  it('topologically sorts multi-hop resale channels and rejects cycles, >2 hops, self-refs, and <1.0 multipliers', () => {
    const valid = sortAndValidateImportedChannels(
      [
        {
          id: 'ch_hop2',
          name: 'Hop-2 Wrapper',
          baseUrl: '',
          upstreamChannelName: 'Hop-1 Wrapper',
          merchantMultiplier: 1.5,
        },
        {
          id: 'ch_hop1',
          name: 'Hop-1 Wrapper',
          baseUrl: '',
          upstreamChannelId: 'ch_root',
          merchantMultiplier: 1.2,
        },
        {
          id: 'ch_root',
          name: 'Direct Root',
          baseUrl: 'https://api.example.com',
        },
      ],
      [],
      'replace',
    );
    expect(valid.ok).toBe(true);
    if (valid.ok) {
      expect(valid.ordered.map((x) => x.name)).toEqual([
        'Direct Root',
        'Hop-1 Wrapper',
        'Hop-2 Wrapper',
      ]);
    }

    // Cycle rejected
    const cycle = sortAndValidateImportedChannels(
      [
        { name: 'A', baseUrl: '', upstreamChannelName: 'B', merchantMultiplier: 1.1 },
        { name: 'B', baseUrl: '', upstreamChannelName: 'A', merchantMultiplier: 1.1 },
      ],
      [],
      'replace',
    );
    expect(cycle.ok).toBe(false);

    // >2 resale hops (depth > 3) rejected
    const tooDeep = sortAndValidateImportedChannels(
      [
        { name: 'Root', baseUrl: 'https://api.example.com' },
        { name: 'H1', baseUrl: '', upstreamChannelName: 'Root', merchantMultiplier: 1.1 },
        { name: 'H2', baseUrl: '', upstreamChannelName: 'H1', merchantMultiplier: 1.2 },
        { name: 'H3', baseUrl: '', upstreamChannelName: 'H2', merchantMultiplier: 1.3 },
      ],
      [],
      'replace',
    );
    expect(tooDeep.ok).toBe(false);

    // Sub-1.0 multiplier on resale rejected
    const lowMult = sortAndValidateImportedChannels(
      [
        { name: 'Root', baseUrl: 'https://api.example.com' },
        { name: 'Bad', baseUrl: '', upstreamChannelName: 'Root', merchantMultiplier: 0.8 },
      ],
      [],
      'replace',
    );
    expect(lowMult.ok).toBe(false);
  });

  it('exports and restores channelTeamGrants, channelInvites (redacting codes when includeSecrets=false), and channelInviteGrants across fresh DBs', async () => {
    const src = createEnv();
    const dst = createEnv();
    try {
      const srcWallet = src.repo.createMember({ name: 'Team Alpha Wallet', totalCostLimitCny: 100 });
      const srcUser = await src.identity.createUser({
        username: 'teammate_one',
        password: 'password123',
        role: 'user',
        walletMemberId: srcWallet.id,
      });
      const srcMchOwner = await src.identity.createUser({
        username: 'mch_owner',
        password: 'password123',
        role: 'user',
      });
      const srcMch = src.identity.createMerchant({
        ownerUserId: srcMchOwner.id,
        name: '源商家',
      });

      const teamCh = src.repo.createChannel({
        name: 'Team-Only Root',
        providerPreset: 'custom',
        baseUrl: 'https://team-root.example.com',
        protocols: ['openai-chat'],
        ownerMerchantId: srcMch.id,
        visibility: 'team',
        allowResale: true,
      });
      const inviteCh = src.repo.createChannel({
        name: 'Invite Wrapper',
        providerPreset: 'custom',
        baseUrl: '',
        protocols: ['openai-chat'],
        ownerMerchantId: srcMch.id,
        visibility: 'invite',
        merchantMultiplier: 1.25,
        upstreamChannelId: teamCh.id,
      });

      src.db.raw
        .prepare(
          `INSERT INTO channel_team_grants (id, channel_id, target_type, target_id, granted_by_user_id, note, created_at)
           VALUES ('ctg_1', ?, 'user', ?, ?, 'vip user', 1700000000000),
                  ('ctg_2', ?, 'wallet_member', ?, ?, 'alpha wallet', 1700000001000)`,
        )
        .run(teamCh.id, srcUser.id, srcMchOwner.id, teamCh.id, srcWallet.id, srcMchOwner.id);

      src.db.raw
        .prepare(
          `INSERT INTO channel_invites (id, channel_id, merchant_id, code, max_uses, used_count, expires_at, enabled, note, created_at)
           VALUES ('chi_1', ?, ?, 'CH-TEST-2026', 20, 1, NULL, 1, 'beta code', 1700000002000)`,
        )
        .run(inviteCh.id, srcMch.id);

      src.db.raw
        .prepare(
          `INSERT INTO channel_invite_grants (id, channel_id, invite_id, user_id, wallet_member_id, created_at)
           VALUES ('cig_1', ?, 'chi_1', ?, ?, 1700000003000)`,
        )
        .run(inviteCh.id, srcUser.id, srcWallet.id);

      const redacted = exportV012ChannelRelations(src.db, src.repo.listChannels(), false);
      expect(redacted.channelTeamGrants).toHaveLength(2);
      expect(redacted.channelInvites[0]?.code).toBe('');
      expect(redacted.channelInvites[0]?.hasCode).toBe(true);
      expect(redacted.channelInviteGrants).toHaveLength(0);

      const full = exportV012ChannelRelations(src.db, src.repo.listChannels(), true);
      expect(full.channelInvites[0]?.code).toBe('CH-TEST-2026');
      expect(full.channelInviteGrants).toHaveLength(1);

      // Setup destination DB with matching usernames & wallet names (different generated IDs!)
      const dstWallet = dst.repo.createMember({ name: 'Team Alpha Wallet', totalCostLimitCny: 100 });
      const dstUser = await dst.identity.createUser({
        username: 'teammate_one',
        password: 'password123',
        role: 'user',
        walletMemberId: dstWallet.id,
      });
      const dstMchOwner = await dst.identity.createUser({
        username: 'mch_owner',
        password: 'password123',
        role: 'user',
      });
      const dstMch = dst.identity.createMerchant({
        ownerUserId: dstMchOwner.id,
        name: '源商家',
      });

      const dstTeamCh = dst.repo.createChannel({
        name: 'Team-Only Root',
        providerPreset: 'custom',
        baseUrl: 'https://team-root.example.com',
        protocols: ['openai-chat'],
        ownerMerchantId: dstMch.id,
        visibility: 'team',
        allowResale: true,
      });

      const candidate = buildResaleValidationCandidate({
        id: '__check__',
        name: 'Invite Wrapper',
        ownerMerchantId: dstMch.id,
        upstreamChannel: dstTeamCh,
        merchantMultiplier: 1.25,
        visibility: 'invite',
      });
      // Same-merchant resale is rejected by validateChannelResaleMutation unless different merchant!
      // Verify validateAndResolveImportedResale catches same-merchant self-resale cleanly:
      expect(validateAndResolveImportedResale({ db: dst.db, repo: dst.repo, candidate }).ok).toBe(false);

      const dstResellerUser = await dst.identity.createUser({
        username: 'reseller_two',
        password: 'password123',
        role: 'user',
      });
      const dstReseller = dst.identity.createMerchant({
        ownerUserId: dstResellerUser.id,
        name: '下游转售商',
      });
      // Grant reseller_two access to dstTeamCh so resale check passes
      dst.db.raw
        .prepare(
          `INSERT INTO channel_team_grants (id, channel_id, target_type, target_id, granted_by_user_id, note, created_at)
           VALUES ('ctg_res', ?, 'user', ?, ?, 'resale grant', 1700000000000)`,
        )
        .run(dstTeamCh.id, dstResellerUser.id, dstMchOwner.id);

      const validCandidate = buildResaleValidationCandidate({
        id: '__check2__',
        name: 'Invite Wrapper',
        ownerMerchantId: dstReseller.id,
        upstreamChannel: dstTeamCh,
        merchantMultiplier: 1.25,
        visibility: 'invite',
      });
      expect(validateAndResolveImportedResale({ db: dst.db, repo: dst.repo, candidate: validCandidate }).ok).toBe(true);

      const dstInviteCh = dst.repo.createChannel({
        name: 'Invite Wrapper',
        providerPreset: 'custom',
        baseUrl: '',
        protocols: ['openai-chat'],
        ownerMerchantId: dstReseller.id,
        visibility: 'invite',
        merchantMultiplier: 1.25,
        upstreamChannelId: dstTeamCh.id,
      });

      const restored = restoreV012ChannelGrantsAndInvites({
        db: dst.db,
        repo: dst.repo,
        channelIdBySourceId: new Map([
          [teamCh.id, dstTeamCh.id],
          [inviteCh.id, dstInviteCh.id],
        ]),
        channelIdByNameLower: new Map([
          ['team-only root', dstTeamCh.id],
          ['invite wrapper', dstInviteCh.id],
        ]),
        channelTeamGrants: full.channelTeamGrants,
        channelInvites: full.channelInvites,
        channelInviteGrants: full.channelInviteGrants,
      });

      expect(restored.restoredTeamGrants).toBe(2);
      expect(restored.restoredInvites).toBe(1);
      expect(restored.restoredInviteGrants).toBe(1);

      const dstGrants = dst.db.raw
        .prepare('SELECT target_type, target_id FROM channel_team_grants WHERE channel_id = ?')
        .all(dstTeamCh.id) as Array<{ target_type: string; target_id: string }>;
      expect(dstGrants).toEqual(
        expect.arrayContaining([
          { target_type: 'user', target_id: dstUser.id },
          { target_type: 'wallet', target_id: dstWallet.id },
        ]),
      );

      const dstInviteGrant = dst.db.raw
        .prepare('SELECT user_id, wallet_member_id FROM channel_invite_grants WHERE channel_id = ?')
        .get(dstInviteCh.id) as { user_id: string; wallet_member_id: string };
      expect(dstInviteGrant).toEqual({
        user_id: dstUser.id,
        wallet_member_id: dstWallet.id,
      });
    } finally {
      src.db.close();
      dst.db.close();
    }
  });
});
