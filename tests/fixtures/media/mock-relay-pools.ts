import http from 'node:http';
import { registerTestLoopbackOrigin } from '../../../server/core/ssrf.js';

export type MockRelayPoolKind =
  | 'newapi-sync'
  | 'sub2api-sync-only'
  | 'sub2api-async-enabled';

export interface RecordedMockRequest {
  method: string;
  url: string;
  headers: Record<string, string | string[] | undefined>;
  bodyText: string;
  contentType: string;
}

export interface MockRelayPoolScenario {
  kind: MockRelayPoolKind;
  /** Override response mode for /v1/images/generations */
  generationBehavior?:
    | 'ok_url'
    | 'ok_b64'
    | 'empty_data'
    | 'partial_valid'
    | 'oversized_body'
    | 'http_504'
    | 'reject_url_format';
  /** Number of items to return when generationBehavior is 'partial_valid' */
  partialValidCount?: number;
  /** Optional usage payload returned by upstream */
  usagePayload?: {
    input_tokens?: number;
    output_tokens?: number;
    total_tokens?: number;
  };
  /** Optional delay in ms before responding */
  delayMs?: number;
  /** Optional Sub2API async task sequence overrides */
  asyncTaskStates?: Array<'processing' | 'completed' | 'failed' | 'not_found'>;
  /** Whether async endpoint returns 404 (disabled on instance) */
  asyncDisabledOnInstance?: boolean;
}

/** 1x1 transparent PNG (67 bytes, valid PNG signature + IHDR + IDAT + IEND) */
export const TINY_VALID_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

/** Desensitized wire contract fixtures for the three target relay pools. */
export const RELAY_POOL_WIRE_SAMPLES = {
  newApiSync: {
    poolKind: 'newapi-sync' as const,
    baseUrlWithV1: 'https://relay-a.example.invalid/v1',
    baseUrlWithoutV1: 'https://relay-a.example.invalid',
    supportedEndpoints: ['/v1/images/generations', '/v1/images/edits'],
    sampleGenerationResponse: {
      created: 1765600000,
      data: [
        {
          url: 'https://cdn-a.example.invalid/gen/img-001.png',
          revised_prompt: 'A quiet lighthouse at snow night',
        },
      ],
    },
    sampleEditResponse: {
      created: 1765600010,
      data: [{ b64_json: TINY_VALID_PNG_BASE64 }],
    },
  },
  sub2ApiSyncOnly: {
    poolKind: 'sub2api-sync-only' as const,
    baseUrlWithV1: 'https://relay-b.example.invalid/v1',
    supportedEndpoints: ['/v1/images/generations'],
    asyncDisabledResponse: {
      status: 404,
      body: {
        error: {
          type: 'not_found_error',
          code: 'async_images_not_enabled',
          message: 'Async image tasks are not enabled for this group.',
        },
      },
    },
    sampleGenerationB64Response: {
      created: 1765600020,
      data: [{ b64_json: TINY_VALID_PNG_BASE64 }],
      usage: {
        input_tokens: 24,
        output_tokens: 1024,
        total_tokens: 1048,
      },
    },
  },
  sub2ApiAsyncEnabled: {
    poolKind: 'sub2api-async-enabled' as const,
    baseUrlWithV1: 'https://relay-c.example.invalid/v1',
    supportedEndpoints: [
      '/v1/images/generations',
      '/v1/images/edits',
      '/v1/images/generations/async',
      '/v1/images/edits/async',
      '/v1/images/tasks/{id}',
    ],
    sampleSubmitAccepted: {
      status: 202,
      headers: {
        'retry-after': '3',
        location: '/v1/images/tasks/sub2_task_001',
      },
      body: {
        task_id: 'sub2_task_001',
        status: 'processing',
        poll_url: '/v1/images/tasks/sub2_task_001',
      },
    },
    samplePollProcessing: {
      task_id: 'sub2_task_001',
      status: 'processing',
      created_at: 1765600030,
    },
    samplePollCompleted: {
      task_id: 'sub2_task_001',
      status: 'completed',
      created_at: 1765600030,
      completed_at: 1765600045,
      result: {
        created: 1765600045,
        data: [{ url: 'https://cdn-c.example.invalid/tasks/sub2_task_001-0.png' }],
      },
    },
    samplePollFailed: {
      task_id: 'sub2_task_002',
      status: 'failed',
      error: {
        code: 'content_policy_violation',
        message: 'Prompt rejected by upstream safety filter.',
      },
    },
  },
} as const;

export interface StartedMockRelayPool {
  kind: MockRelayPoolKind;
  baseUrl: string;
  server: http.Server;
  requests: RecordedMockRequest[];
  scenario: MockRelayPoolScenario;
  close(): Promise<void>;
}

/**
 * Starts a loopback mock HTTP server representing one of the three relay pools
 * (New-API sync, Sub2API sync-only, Sub2API async-enabled) for M1 baseline and
 * downstream contract testing. Never uses real credentials or external hosts.
 */
export async function startMockRelayPoolServer(
  initialScenario: MockRelayPoolScenario,
): Promise<StartedMockRelayPool> {
  const scenario: MockRelayPoolScenario = { ...initialScenario };
  const requests: RecordedMockRequest[] = [];
  const asyncTasks = new Map<
    string,
    { ownerAuth: string; pollCount: number; model: string; n: number }
  >();
  let taskSeq = 0;

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const bodyText = Buffer.concat(chunks).toString('utf8');
      const contentType = String(req.headers['content-type'] ?? '');
      const urlPath = req.url ?? '/';
      requests.push({
        method: req.method ?? 'GET',
        url: urlPath,
        headers: { ...req.headers },
        bodyText,
        contentType,
      });

      const respond = () => {
        if (res.writableEnded || res.destroyed) return;

        // 1. Sub2API async submission endpoints
        if (
          req.method === 'POST' &&
          (urlPath === '/v1/images/generations/async' ||
            urlPath === '/v1/images/edits/async')
        ) {
          if (
            scenario.kind !== 'sub2api-async-enabled' ||
            scenario.asyncDisabledOnInstance
          ) {
            res.writeHead(404, { 'content-type': 'application/json' });
            res.end(
              JSON.stringify(
                RELAY_POOL_WIRE_SAMPLES.sub2ApiSyncOnly.asyncDisabledResponse
                  .body,
              ),
            );
            return;
          }
          taskSeq += 1;
          const taskId = `sub2_task_${String(taskSeq).padStart(3, '0')}`;
          let model = 'studio-image';
          let n = 1;
          if (contentType.includes('application/json')) {
            try {
              const parsed = JSON.parse(bodyText || '{}') as {
                model?: string;
                n?: number;
              };
              if (typeof parsed.model === 'string') model = parsed.model;
              if (typeof parsed.n === 'number') n = parsed.n;
            } catch {
              // ignore malformed JSON in fixture
            }
          }
          asyncTasks.set(taskId, {
            ownerAuth: String(req.headers.authorization ?? ''),
            pollCount: 0,
            model,
            n,
          });
          res.writeHead(202, {
            'content-type': 'application/json',
            'retry-after': '3',
            location: `/v1/images/tasks/${taskId}`,
          });
          res.end(
            JSON.stringify({
              task_id: taskId,
              status: 'processing',
              poll_url: `/v1/images/tasks/${taskId}`,
            }),
          );
          return;
        }

        // 2. Sub2API async task polling endpoint
        if (req.method === 'GET' && urlPath.startsWith('/v1/images/tasks/')) {
          const taskId = urlPath.slice('/v1/images/tasks/'.length).trim();
          const task = asyncTasks.get(taskId);
          const reqAuth = String(req.headers.authorization ?? '');
          if (
            scenario.kind !== 'sub2api-async-enabled' ||
            !task ||
            task.ownerAuth !== reqAuth
          ) {
            res.writeHead(404, { 'content-type': 'application/json' });
            res.end(
              JSON.stringify({
                error: {
                  type: 'not_found_error',
                  code: 'task_not_found',
                  message: 'Image task not found for this API key.',
                },
              }),
            );
            return;
          }
          const states = scenario.asyncTaskStates ?? ['processing', 'completed'];
          const stateIdx = Math.min(task.pollCount, states.length - 1);
          const state = states[stateIdx] ?? 'completed';
          task.pollCount += 1;

          if (state === 'not_found') {
            res.writeHead(404, { 'content-type': 'application/json' });
            res.end(
              JSON.stringify({
                error: {
                  type: 'not_found_error',
                  code: 'task_not_found',
                  message: 'Task expired or removed.',
                },
              }),
            );
            return;
          }
          if (state === 'processing') {
            res.writeHead(200, {
              'content-type': 'application/json',
              'retry-after': '3',
            });
            res.end(
              JSON.stringify({
                task_id: taskId,
                status: 'processing',
              }),
            );
            return;
          }
          if (state === 'failed') {
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(
              JSON.stringify({
                task_id: taskId,
                status: 'failed',
                error: {
                  code: 'upstream_generation_failed',
                  message: 'Synthetic upstream generation failure.',
                },
              }),
            );
            return;
          }
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              task_id: taskId,
              status: 'completed',
              result: {
                created: 1765600045,
                data: Array.from({ length: task.n }, (_, i) => ({
                  url: `https://cdn-c.example.invalid/tasks/${taskId}-${i}.png`,
                })),
              },
            }),
          );
          return;
        }

        // 3. Sync image edits endpoint
        if (req.method === 'POST' && urlPath === '/v1/images/edits') {
          if (scenario.kind === 'sub2api-sync-only') {
            res.writeHead(404, { 'content-type': 'application/json' });
            res.end(
              JSON.stringify({
                error: {
                  type: 'not_found_error',
                  message: 'Image edits are not supported on this pool.',
                },
              }),
            );
            return;
          }
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              created: 1765600010,
              data: [{ b64_json: TINY_VALID_PNG_BASE64 }],
            }),
          );
          return;
        }

        // 4. Sync image generations endpoint
        if (req.method === 'POST' && urlPath === '/v1/images/generations') {
          const parsed = JSON.parse(bodyText || '{}') as {
            n?: number;
            response_format?: string;
            model?: string;
          };
          const count = Math.max(1, Math.trunc(Number(parsed.n ?? 1)));
          const behavior =
            scenario.generationBehavior ??
            (scenario.kind === 'sub2api-sync-only' ? 'ok_b64' : 'ok_url');

          if (behavior === 'http_504') {
            res.writeHead(504, { 'content-type': 'application/json' });
            res.end(
              JSON.stringify({
                error: {
                  type: 'timeout_error',
                  message: 'Upstream gateway timed out while generating image.',
                },
              }),
            );
            return;
          }

          if (behavior === 'reject_url_format' && parsed.response_format === 'url') {
            res.writeHead(400, { 'content-type': 'application/json' });
            res.end(
              JSON.stringify({
                error: {
                  type: 'invalid_request_error',
                  message:
                    "Unknown parameter: 'response_format' is not supported for this model.",
                },
              }),
            );
            return;
          }

          if (behavior === 'empty_data') {
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ created: 1765600000, data: [] }));
            return;
          }

          if (behavior === 'oversized_body') {
            res.writeHead(200, { 'content-type': 'application/json' });
            // > 20 MiB payload to trigger current rerank-images-handler 20 MiB cap
            const hugeChunk = 'A'.repeat(1024 * 1024);
            res.write('{"created":1765600000,"data":[{"b64_json":"');
            for (let i = 0; i < 21; i += 1) {
              if (res.destroyed) return;
              res.write(hugeChunk);
            }
            res.end('"}]}');
            return;
          }

          if (behavior === 'partial_valid') {
            const validCount = Math.max(
              1,
              scenario.partialValidCount ?? Math.max(1, count - 1),
            );
            const items: Array<Record<string, unknown>> = Array.from(
              { length: validCount },
              (_, i) => ({
                url: `https://cdn-a.example.invalid/${scenario.kind}-partial-${i}.png`,
              }),
            );
            // Append an invalid item (empty url/b64_json) to test handler filtering
            items.push({ url: '   ', revised_prompt: 'invalid-empty' });
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(
              JSON.stringify({
                created: 1765600000,
                data: items,
                ...(scenario.usagePayload ? { usage: scenario.usagePayload } : {}),
              }),
            );
            return;
          }

          if (behavior === 'ok_b64') {
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(
              JSON.stringify({
                created: 1765600020,
                data: Array.from({ length: count }, () => ({
                  b64_json: TINY_VALID_PNG_BASE64,
                })),
                ...(scenario.usagePayload ? { usage: scenario.usagePayload } : {}),
              }),
            );
            return;
          }

          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              created: 1765600000,
              data: Array.from({ length: count }, (_, i) => ({
                url: `https://cdn-a.example.invalid/${scenario.kind}-${i}.png`,
              })),
              ...(scenario.usagePayload ? { usage: scenario.usagePayload } : {}),
            }),
          );
          return;
        }

        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: `Unknown mock path: ${urlPath}` } }));
      };

      if (scenario.delayMs && scenario.delayMs > 0) {
        const t = setTimeout(respond, scenario.delayMs);
        req.on('close', () => clearTimeout(t));
      } else {
        respond();
      }
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  if (!addr || typeof addr === 'string') {
    throw new Error('Failed to bind mock relay pool server');
  }
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  registerTestLoopbackOrigin(baseUrl);

  return {
    kind: scenario.kind,
    baseUrl,
    server,
    requests,
    scenario,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  };
}
