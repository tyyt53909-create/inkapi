import type { FlashRepository } from '../../../db/repositories.js';
import type { MediaRepository, MediaTaskRecord } from '../../../db/media/media-repo.js';
import type { RuntimeState } from '../../runtime-state.js';
import { shouldAllowPrivateNetworkForChannel } from '../../ssrf.js';
import type { MediaAssetStore } from '../assets/asset-store.js';
import type {
  MediaAdapterCancelResult,
  MediaAdapterPollResult,
  MediaAdapterSubmitResult,
  MediaProfileSnapshot,
} from '../contracts.js';
import type {
  MediaAdapterCancelContext,
  MediaAdapterExecutor,
  MediaAdapterPollContext,
  MediaAdapterSubmitContext,
  MediaResolvedAttemptTarget,
} from '../worker.js';
import {
  resolvePinnedCredentialForAttempt,
  selectActiveCredentialForSubmit,
} from './credential-resolver.js';
import { executeRelayImagesSync } from './relay-images-sync.js';
import {
  cancelSub2ApiImagesAsync,
  pollSub2ApiImagesAsync,
  submitSub2ApiImagesAsync,
} from './sub2api-images-async.js';
import { normalizeTrustedInstance } from './url-helpers.js';

export interface MediaAdapterDispatcherDeps {
  repo: FlashRepository;
  mediaRepo: MediaRepository;
  runtime: RuntimeState;
  store: MediaAssetStore;
  masterSecret: string;
}

/**
 * Production `MediaAdapterExecutor` that dispatches tasks to the exact adapter
 * pinned in `snapshot.adapterId` / `snapshot.executionStrategy`:
 * - `relay-images-sync` / `async_over_sync`: calls New-API / Sub2API sync endpoint
 *   and returns staged outputs to the worker for local persistence & settlement.
 * - `sub2api-images-async` / `native_async`: submits to Sub2API `/async` and polls
 *   strictly using the pinned `credentialRef` (supporting `retiringApiKeys` seamlessly
 *   and refusing to switch keys on emergency revocation).
 */
export class MediaAdapterDispatcher implements MediaAdapterExecutor {
  constructor(private readonly deps: MediaAdapterDispatcherDeps) {}

  public resolveTarget(
    _task: MediaTaskRecord,
    snapshot: MediaProfileSnapshot,
  ): MediaResolvedAttemptTarget {
    const picked = selectActiveCredentialForSubmit({
      repo: this.deps.repo,
      runtime: this.deps.runtime,
      channelId: snapshot.channelId,
      masterSecret: this.deps.masterSecret,
    });
    const profile = this.deps.mediaRepo.getMediaProfile(snapshot.profileId);
    const channel = picked?.channel ?? this.deps.repo.getChannelById(snapshot.channelId);

    return {
      trustedInstance:
        picked?.trustedInstance ??
        (channel ? normalizeTrustedInstance(channel.baseUrl) : ''),
      credentialRef: picked?.credentialRef ?? '',
      allowedDownloadDomains: profile?.allowedDownloadDomains ?? [],
      allowPrivateNetwork: channel
        ? shouldAllowPrivateNetworkForChannel(channel)
        : false,
      supportsCancel: profile?.supportsCancel ?? false,
    };
  }

  public async submit(
    ctx: MediaAdapterSubmitContext,
  ): Promise<MediaAdapterSubmitResult> {
    const { attempt, snapshot, payload, signal } = ctx;
    const pinned = resolvePinnedCredentialForAttempt({
      repo: this.deps.repo,
      channelId: attempt.channelId,
      trustedInstance: attempt.trustedInstance,
      credentialRef: attempt.credentialRef,
      masterSecret: this.deps.masterSecret,
    });
    if (!pinned.ok) {
      return {
        kind: 'rejected_no_charge',
        statusCode: 503,
        errorCode: pinned.reason,
        message: pinned.message,
        retryable: false,
      };
    }

    // Load staged input images & mask from private store for edit operations
    const images: Array<{ buffer: Buffer; mimeType: string }> = [];
    for (const inp of payload.inputAssets) {
      const buf = await this.deps.store.readBuffer(
        inp.objectKey,
        32 * 1024 * 1024,
      );
      images.push({ buffer: buf, mimeType: inp.mimeType });
    }
    let mask: { buffer: Buffer; mimeType: string } | null = null;
    if (payload.maskAsset) {
      const buf = await this.deps.store.readBuffer(
        payload.maskAsset.objectKey,
        32 * 1024 * 1024,
      );
      mask = { buffer: buf, mimeType: payload.maskAsset.mimeType };
    }

    if (
      snapshot.executionStrategy === 'native_async' &&
      snapshot.adapterId === 'sub2api-images-async'
    ) {
      return submitSub2ApiImagesAsync({
        channel: pinned.channel,
        apiKey: pinned.apiKey,
        snapshot,
        prompt: payload.prompt,
        style: payload.style,
        background: payload.background,
        outputFormat: payload.outputFormat,
        images,
        mask,
        idempotencyKey: ctx.task.requestId,
        signal,
      });
    }

    const syncRes = await executeRelayImagesSync({
      channel: pinned.channel,
      apiKey: pinned.apiKey,
      snapshot,
      prompt: payload.prompt,
      style: payload.style,
      background: payload.background,
      outputFormat: payload.outputFormat,
      images,
      mask,
      signal,
    });
    return syncRes.submitResult;
  }

  public async poll(ctx: MediaAdapterPollContext): Promise<MediaAdapterPollResult> {
    const pinned = resolvePinnedCredentialForAttempt({
      repo: this.deps.repo,
      channelId: ctx.attempt.channelId,
      trustedInstance: ctx.trustedInstance,
      credentialRef: ctx.credentialRef,
      masterSecret: this.deps.masterSecret,
    });
    if (!pinned.ok) {
      // NEVER switch to another key on poll — return uncertain so worker moves to reconciling
      return {
        kind: 'uncertain',
        reason: `${pinned.reason}: ${pinned.message}`,
      };
    }

    if (ctx.snapshot.adapterId === 'sub2api-images-async') {
      return pollSub2ApiImagesAsync({
        channel: pinned.channel,
        apiKey: pinned.apiKey,
        snapshot: ctx.snapshot,
        upstreamTaskId: ctx.upstreamTaskId,
        signal: ctx.signal,
      });
    }

    return {
      kind: 'uncertain',
      reason: `Unsupported poll adapter: ${ctx.snapshot.adapterId}`,
    };
  }

  public async cancel(
    ctx: MediaAdapterCancelContext,
  ): Promise<MediaAdapterCancelResult> {
    const pinned = resolvePinnedCredentialForAttempt({
      repo: this.deps.repo,
      channelId: ctx.attempt.channelId,
      trustedInstance: ctx.trustedInstance,
      credentialRef: ctx.credentialRef,
      masterSecret: this.deps.masterSecret,
    });
    if (!pinned.ok) {
      return { kind: 'uncertain', reason: pinned.reason };
    }
    if (ctx.snapshot.adapterId === 'sub2api-images-async') {
      return cancelSub2ApiImagesAsync({
        channel: pinned.channel,
        apiKey: pinned.apiKey,
        snapshot: ctx.snapshot,
        upstreamTaskId: ctx.upstreamTaskId,
        signal: ctx.signal,
      });
    }
    return { kind: 'unsupported' };
  }
}
