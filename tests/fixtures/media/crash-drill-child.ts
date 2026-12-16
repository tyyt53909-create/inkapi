/**
 * Standalone child process entrypoint for M2.4 crash-window recovery drills.
 * Runs a real MediaTaskWorker against a real SQLite file DB + real loopback
 * mock HTTP upstream and terminates abruptly (`process.exit(99)`) at the
 * requested crash window.
 */
import { LocalMediaAssetStore } from '../../../server/core/media/assets/asset-store.js';
import { computeCredentialRef } from '../../../server/core/media/state.js';
import {
  MediaTaskWorker,
  type MediaAdapterExecutor,
  type MediaWorkerStageHookName,
} from '../../../server/core/media/worker.js';
import { registerTestLoopbackOrigin } from '../../../server/core/ssrf.js';
import { MediaRepository } from '../../../server/db/media/media-repo.js';
import { FlashDatabase } from '../../../server/db/sqlite.js';

const dbPath = process.env.DRILL_DB_PATH!;
const mediaDir = process.env.DRILL_MEDIA_DIR!;
const upstreamOrigin = process.env.DRILL_UPSTREAM_ORIGIN!;
const masterSecret = process.env.DRILL_MASTER_SECRET!;
const crashAtStage = (process.env.DRILL_CRASH_STAGE ?? '') as
  | MediaWorkerStageHookName
  | '';
const upstreamKey = 'sk-drill-upstream-key-A';

if (!dbPath || !mediaDir || !upstreamOrigin || !masterSecret) {
  console.error('Missing required DRILL_* environment variables.');
  process.exit(2);
}

registerTestLoopbackOrigin(upstreamOrigin);

const db = new FlashDatabase(dbPath, { singleMerchant: true });
const repo = new MediaRepository(db, masterSecret);
const store = new LocalMediaAssetStore(mediaDir);

const credRef = computeCredentialRef(upstreamKey, masterSecret);

const executor: MediaAdapterExecutor = {
  resolveTarget() {
    return {
      trustedInstance: upstreamOrigin,
      credentialRef: credRef,
      allowedDownloadDomains: ['127.0.0.1'],
      allowPrivateNetwork: true,
      supportsCancel: false,
    };
  },
  async submit({ snapshot, payload }) {
    const resp = await fetch(`${upstreamOrigin}/v1/images/generations/async`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${upstreamKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: snapshot.upstreamModel,
        prompt: payload.prompt,
        n: payload.n,
      }),
    });
    const json = (await resp.json()) as { task_id?: string };
    if (resp.status === 202 && json.task_id) {
      return {
        kind: 'accepted',
        upstreamTaskId: json.task_id,
        pollAfterMs: 10,
      };
    }
    return {
      kind: 'rejected_no_charge',
      statusCode: resp.status,
      errorCode: 'upstream_rejected',
      message: 'Mock upstream rejected request',
      retryable: false,
    };
  },
  async poll({ upstreamTaskId }) {
    const resp = await fetch(
      `${upstreamOrigin}/v1/images/tasks/${encodeURIComponent(upstreamTaskId)}`,
      {
        headers: { authorization: `Bearer ${upstreamKey}` },
      },
    );
    const json = (await resp.json()) as {
      status?: string;
      result?: { data?: Array<{ url?: string; b64_json?: string }> };
    };
    if (json.status === 'processing') {
      return { kind: 'processing', progressPct: 50, pollAfterMs: 10 };
    }
    if (json.status === 'completed' && Array.isArray(json.result?.data)) {
      return {
        kind: 'completed',
        items: json.result.data.map((d, idx) => ({
          index: idx,
          url: d.url,
          b64Json: d.b64_json,
        })),
      };
    }
    return {
      kind: 'uncertain',
      reason: `Unexpected poll response (${resp.status})`,
      statusCode: resp.status,
    };
  },
};

const worker = new MediaTaskWorker({
  workerId: 'drill-child-worker',
  repo,
  store,
  executor,
  leaseDurationMs: 2_000,
  pollInitialMs: 10,
  pollMaxMs: 50,
  onStageBoundary: (stage) => {
    if (crashAtStage && stage === crashAtStage) {
      // Simulate sudden process crash (SIGKILL-equivalent abrupt exit without cleanup)
      process.exit(99);
    }
  },
});

async function main() {
  let steps = 0;
  while (steps < 10) {
    const worked = await worker.runOnce(Date.now());
    if (!worked) break;
    steps += 1;
    await new Promise((r) => setTimeout(r, 15));
  }
  db.close();
  process.exit(0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
