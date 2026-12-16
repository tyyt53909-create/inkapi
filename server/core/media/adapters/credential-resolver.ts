import type { ChannelRecord, FlashRepository } from '../../../db/repositories.js';
import type { RuntimeState } from '../../runtime-state.js';
import { computeCredentialRef } from '../state.js';
import { normalizeTrustedInstance } from './url-helpers.js';

export interface SelectedSubmitCredential {
  channel: ChannelRecord;
  apiKey: string;
  keyIndex: number;
  credentialRef: string;
  trustedInstance: string;
}

export type PinnedCredentialLookup =
  | {
      ok: true;
      channel: ChannelRecord;
      apiKey: string;
      fromRetiringPool: boolean;
      trustedInstance: string;
    }
  | {
      ok: false;
      reason:
        | 'channel_missing'
        | 'instance_origin_changed'
        | 'credential_revoked';
      message: string;
    };

function getActivePool(ch: ChannelRecord): string[] {
  if (ch.apiKeys && ch.apiKeys.length > 0) return ch.apiKeys;
  return ch.apiKey ? [ch.apiKey] : [];
}

/**
 * Selects an active (non-retiring) upstream API key for a new submission,
 * honoring per-key runtime cooldowns when available, and computes its stable
 * HMAC `credentialRef` + normalized `trustedInstance`.
 */
export function selectActiveCredentialForSubmit(params: {
  repo: FlashRepository;
  runtime: RuntimeState;
  channelId: string;
  masterSecret: string;
  now?: number;
}): SelectedSubmitCredential | null {
  const ch = params.repo.getChannelById(params.channelId);
  if (!ch) return null;
  const activePool = getActivePool(ch);
  const trustedInstance = normalizeTrustedInstance(ch.baseUrl);
  if (activePool.length === 0) {
    if (ch.authType === 'none') {
      return {
        channel: ch,
        apiKey: '',
        keyIndex: 0,
        credentialRef: computeCredentialRef(`none:${ch.id}`, params.masterSecret),
        trustedInstance,
      };
    }
    return null;
  }

  const picked = params.runtime.keyPool.selectApiKey(
    ch,
    params.now ?? Date.now(),
  );
  const idx = picked.apiKey ? picked.keyIndex : 0;
  const key = picked.apiKey || activePool[0]!;
  return {
    channel: ch,
    apiKey: key,
    keyIndex: idx,
    credentialRef: computeCredentialRef(key, params.masterSecret),
    trustedInstance,
  };
}

/**
 * Strictly resolves the EXACT upstream API key pinned by `credentialRef` for
 * polling or cancelling an in-flight async task.
 *
 * - Searches active `apiKeys` first, then read-only `retiringApiKeys`.
 * - Refuses to send credentials if the channel's `baseUrl` changed away from
 *   the attempt's `trustedInstance` (anti-credential-exfiltration guard).
 * - NEVER falls back to a different key (e.g. Key B) if Key A was revoked.
 */
export function resolvePinnedCredentialForAttempt(params: {
  repo: FlashRepository;
  channelId: string;
  trustedInstance: string;
  credentialRef: string;
  masterSecret: string;
}): PinnedCredentialLookup {
  const ch = params.repo.getChannelById(params.channelId);
  if (!ch) {
    return {
      ok: false,
      reason: 'channel_missing',
      message: `Channel "${params.channelId}" no longer exists.`,
    };
  }

  const currentInstance = normalizeTrustedInstance(ch.baseUrl);
  if (currentInstance !== normalizeTrustedInstance(params.trustedInstance)) {
    return {
      ok: false,
      reason: 'instance_origin_changed',
      message:
        'Channel base URL changed after submission; refusing to send pinned credentials to a new instance.',
    };
  }

  if (ch.authType === 'none') {
    const noneRef = computeCredentialRef(`none:${ch.id}`, params.masterSecret);
    if (noneRef === params.credentialRef) {
      return {
        ok: true,
        channel: ch,
        apiKey: '',
        fromRetiringPool: false,
        trustedInstance: currentInstance,
      };
    }
  }

  for (const key of getActivePool(ch)) {
    if (computeCredentialRef(key, params.masterSecret) === params.credentialRef) {
      return {
        ok: true,
        channel: ch,
        apiKey: key,
        fromRetiringPool: false,
        trustedInstance: currentInstance,
      };
    }
  }

  for (const retiringKey of ch.retiringApiKeys ?? []) {
    if (
      computeCredentialRef(retiringKey, params.masterSecret) ===
      params.credentialRef
    ) {
      return {
        ok: true,
        channel: ch,
        apiKey: retiringKey,
        fromRetiringPool: true,
        trustedInstance: currentInstance,
      };
    }
  }

  return {
    ok: false,
    reason: 'credential_revoked',
    message:
      'Pinned upstream API key is no longer in channel active or retiring key pools; task must reconcile instead of switching keys.',
  };
}
