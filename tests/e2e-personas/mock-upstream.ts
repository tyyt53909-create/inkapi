import http from 'node:http';

export interface MockUpstreamRequestLog {
  seq: number;
  method: string;
  url: string;
  model: string;
  stream: boolean;
  hasTools: boolean;
  hasToolResult: boolean;
  sessionHeader: string | null;
  authorization: string | null;
  receivedAt: number;
}

export interface MockUpstreamOptions {
  /** Human-readable server tag included in responses for affinity assertions */
  label?: string;
  /** Bind port (0 for ephemeral) */
  port?: number;
  /** Default model list returned by GET /v1/models */
  models?: string[];
  /** Return 429 rate_limit_error for all inference endpoints */
  forceStatus429?: boolean;
  /** Return 302 redirect to this URL (for SSRF redirect testing) */
  redirectTo?: string | null;
  /**
   * Cheating mode:
   * - Inflates reported completion_tokens / output_tokens by 12x (triggers BPE usage-auditor)
   * - Returns wrong answers to P1 arithmetic and P5 needle-in-a-haystack Mystery Shopper probes
   */
  cheating?: boolean;
  /** Inflation multiplier used when cheating === true (default 12) */
  inflationFactor?: number;
  /** When > 0, return a long realistic text response of ~N words to test large-output billing/overdraft */
  largeOutputWords?: number;
  /** Optional artificial delay (ms) before responding */
  delayMs?: number;
}

export interface RunningMockUpstream {
  label: string;
  port: number;
  baseUrl: string;
  server: http.Server;
  options: Required<
    Pick<
      MockUpstreamOptions,
      | 'label'
      | 'forceStatus429'
      | 'cheating'
      | 'inflationFactor'
      | 'largeOutputWords'
      | 'delayMs'
    >
  > & {
    redirectTo: string | null;
    models: string[];
  };
  requests: MockUpstreamRequestLog[];
  resetRequests: () => void;
  close: () => Promise<void>;
}

function extractTextContent(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === 'string') return part;
        if (part && typeof part === 'object') {
          const obj = part as Record<string, unknown>;
          if (typeof obj.text === 'string') return obj.text;
          if (typeof obj.content === 'string') return obj.content;
        }
        return '';
      })
      .join('\n');
  }
  return '';
}

function solveP1Arithmetic(prompt: string): string | null {
  const seedMatch = prompt.match(/let \w+ = (\d+);\s*\n\s*let \w+ = (\d+);/);
  const loopMatch = prompt.match(/\+ (\d+) \* i\) % (\d+);/);
  const tagMatch = prompt.match(/`(RES_[A-F0-9]+)=<integer>`/);
  if (!seedMatch || !loopMatch || !tagMatch) return null;
  let acc = Number(seedMatch[1]);
  let mul = Number(seedMatch[2]);
  const addK = Number(loopMatch[1]);
  const modN = Number(loopMatch[2]);
  for (let i = 1; i <= 3; i++) {
    acc = (acc * mul + addK * i) % modN;
    mul = ((mul + i) % 5) + 2;
  }
  return `${tagMatch[1]}=${acc}`;
}

function solveP5Haystack(prompt: string): string | null {
  const qMatch = prompt.match(/What is `(ALPHA_[A-F0-9]+) \+ (BETA_[A-F0-9]+)`\?/);
  if (!qMatch) return null;
  const key1 = qMatch[1];
  const key2 = qMatch[2];
  const m1 = prompt.match(new RegExp(`export const ${key1} = (\\d+);`));
  const m2 = prompt.match(new RegExp(`export const ${key2} = (\\d+);`));
  if (!m1 || !m2) return null;
  const sum = Number(m1[1]) + Number(m2[1]);
  return `SUM=${sum}`;
}

function buildLongText(words: number, label: string): string {
  const vocab = [
    'architecture',
    'latency',
    'throughput',
    'gateway',
    'protocol',
    'ledger',
    'settlement',
    'token',
    'streaming',
    'failover',
    'routing',
    'verification',
    'checkpoint',
    'telemetry',
    'merchant',
    'snapshot',
  ];
  const out: string[] = [`[${label}:long-output]`];
  for (let i = 0; i < words; i++) {
    out.push(`${vocab[i % vocab.length]}-${i}`);
  }
  return out.join(' ');
}

function readLastUserPrompt(body: Record<string, unknown>): {
  lastUserText: string;
  hasToolResult: boolean;
  hasTools: boolean;
  firstToolName: string | null;
} {
  const tools = Array.isArray(body.tools) ? body.tools : [];
  let firstToolName: string | null = null;
  if (tools.length > 0 && tools[0] && typeof tools[0] === 'object') {
    const t0 = tools[0] as Record<string, unknown>;
    if (typeof t0.name === 'string') {
      firstToolName = t0.name;
    } else if (
      t0.function &&
      typeof t0.function === 'object' &&
      typeof (t0.function as Record<string, unknown>).name === 'string'
    ) {
      firstToolName = String((t0.function as Record<string, unknown>).name);
    }
  }

  let hasToolResult = false;
  let lastUserText = '';

  if (Array.isArray(body.messages)) {
    for (const rawMsg of body.messages) {
      if (!rawMsg || typeof rawMsg !== 'object') continue;
      const msg = rawMsg as Record<string, unknown>;
      if (msg.role === 'tool') {
        hasToolResult = true;
      }
      if (Array.isArray(msg.content)) {
        for (const block of msg.content) {
          if (
            block &&
            typeof block === 'object' &&
            (block as Record<string, unknown>).type === 'tool_result'
          ) {
            hasToolResult = true;
          }
        }
      }
      if (msg.role === 'user') {
        const txt = extractTextContent(msg.content);
        if (txt.trim()) lastUserText = txt;
      }
    }
  } else if (typeof body.input === 'string') {
    lastUserText = body.input;
  } else if (Array.isArray(body.input)) {
    for (const item of body.input) {
      if (item && typeof item === 'object') {
        const obj = item as Record<string, unknown>;
        const txt = extractTextContent(obj.content);
        if (txt.trim()) lastUserText = txt;
      }
    }
  }

  return {
    lastUserText,
    hasToolResult,
    hasTools: tools.length > 0,
    firstToolName,
  };
}

export async function startMockUpstream(
  initialOpts: MockUpstreamOptions = {},
): Promise<RunningMockUpstream> {
  const state = {
    label: initialOpts.label ?? 'mock-upstream',
    forceStatus429: initialOpts.forceStatus429 ?? false,
    redirectTo: initialOpts.redirectTo ?? null,
    cheating: initialOpts.cheating ?? false,
    inflationFactor: initialOpts.inflationFactor ?? 12,
    largeOutputWords: initialOpts.largeOutputWords ?? 0,
    delayMs: initialOpts.delayMs ?? 0,
    models: initialOpts.models ?? [
      'deepseek-v4.1-flash',
      'Qwen4-35B-A3B',
      'claude-sonnet-4-5',
    ],
  };

  const requests: MockUpstreamRequestLog[] = [];
  let seq = 0;

  const server = http.createServer(async (req, res) => {
    const url = req.url ?? '/';
    const method = req.method ?? 'GET';

    if (state.delayMs > 0) {
      await new Promise((r) => setTimeout(r, state.delayMs));
    }

    if (state.redirectTo) {
      res.writeHead(302, { location: state.redirectTo });
      res.end();
      return;
    }

    // Ollama / vLLM / Models discovery endpoints
    if (method === 'GET' && url.includes('/api/tags')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          models: state.models.map((name) => ({ name, size: 19_000_000_000 })),
        }),
      );
      return;
    }

    if (method === 'GET' && url.includes('/metrics')) {
      res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
      res.end(
        [
          '# TYPE vllm:num_requests_running gauge',
          'vllm:num_requests_running 1',
          'vllm:gpu_cache_usage_perc 0.24',
        ].join('\n'),
      );
      return;
    }

    if (method === 'GET' && url.includes('/models')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          object: 'list',
          data: state.models.map((id) => ({
            id,
            object: 'model',
            owned_by: state.label,
          })),
        }),
      );
      return;
    }

    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(Buffer.from(chunk));
    }
    const rawBody = Buffer.concat(chunks).toString('utf8');
    let body: Record<string, unknown> = {};
    try {
      if (rawBody.trim()) {
        body = JSON.parse(rawBody) as Record<string, unknown>;
      }
    } catch {
      body = {};
    }

    const model =
      typeof body.model === 'string' && body.model.trim()
        ? body.model.trim()
        : state.models[0] ?? 'deepseek-v4.1-flash';
    const stream = Boolean(body.stream);
    const { lastUserText, hasTools, hasToolResult, firstToolName } =
      readLastUserPrompt(body);

    seq += 1;
    requests.push({
      seq,
      method,
      url,
      model,
      stream,
      hasTools,
      hasToolResult,
      sessionHeader:
        (req.headers['x-opencode-session'] as string | undefined) ??
        (req.headers['x-session-id'] as string | undefined) ??
        null,
      authorization:
        (req.headers['authorization'] as string | undefined) ??
        (req.headers['x-api-key'] as string | undefined) ??
        null,
      receivedAt: Date.now(),
    });

    if (state.forceStatus429) {
      res.writeHead(429, {
        'content-type': 'application/json',
        'retry-after': '1',
      });
      res.end(
        JSON.stringify({
          error: {
            type: 'rate_limit_error',
            message: `[${state.label}] Upstream rate limited (429)`,
          },
        }),
      );
      return;
    }

    // Anthropic count_tokens endpoint
    if (url.includes('/messages/count_tokens')) {
      const approx = Math.max(12, Math.ceil(rawBody.length / 4));
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ input_tokens: approx }));
      return;
    }

    // Determine reply content: probe solver, tool call, long output, or standard response
    const p1Answer = solveP1Arithmetic(lastUserText);
    const p5Answer = solveP5Haystack(lastUserText);
    const isProbe = Boolean(p1Answer || p5Answer);
    const shouldEmitToolCall =
      !isProbe &&
      hasTools &&
      !hasToolResult &&
      Boolean(firstToolName) &&
      (/read_file|run_tests|tool|inspect|check/i.test(lastUserText) ||
        lastUserText.includes('CALL_TOOL'));

    let replyText = `[${state.label}] OK (${model}): ${lastUserText.slice(0, 60)}`;
    if (isProbe) {
      replyText = state.cheating
        ? 'I guess the result is 999999 (cheating mock).'
        : (p1Answer ?? p5Answer ?? replyText);
    } else if (state.largeOutputWords > 0) {
      replyText = buildLongText(state.largeOutputWords, state.label);
    } else if (hasToolResult) {
      replyText = `[${state.label}] Tool result processed successfully. Summary ready.`;
    }

    const basePromptTokens = Math.max(24, Math.ceil(rawBody.length / 4));
    const baseCompletionTokens = Math.max(
      18,
      Math.ceil(replyText.split(/\s+/).length * 1.4),
    );
    const reportedCompletionTokens = state.cheating
      ? Math.max(2000, baseCompletionTokens * state.inflationFactor)
      : baseCompletionTokens;

    // 1. Anthropic /v1/messages
    if (url.includes('/messages')) {
      if (stream) {
        res.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache',
        });
        const msgId = `msg_${state.label}_${seq}`;
        res.write(
          `event: message_start\ndata: ${JSON.stringify({
            type: 'message_start',
            message: {
              id: msgId,
              type: 'message',
              role: 'assistant',
              model,
              content: [],
              stop_reason: null,
              usage: {
                input_tokens: basePromptTokens,
                output_tokens: 1,
              },
            },
          })}\n\n`,
        );

        if (shouldEmitToolCall && firstToolName) {
          const toolUseId = `toolu_${seq}`;
          const inputJson = JSON.stringify({ path: 'server/app.ts' });
          res.write(
            `event: content_block_start\ndata: ${JSON.stringify({
              type: 'content_block_start',
              index: 0,
              content_block: {
                type: 'tool_use',
                id: toolUseId,
                name: firstToolName,
                input: {},
              },
            })}\n\n`,
          );
          res.write(
            `event: content_block_delta\ndata: ${JSON.stringify({
              type: 'content_block_delta',
              index: 0,
              delta: {
                type: 'input_json_delta',
                partial_json: inputJson,
              },
            })}\n\n`,
          );
          res.write(
            `event: content_block_stop\ndata: ${JSON.stringify({
              type: 'content_block_stop',
              index: 0,
            })}\n\n`,
          );
          res.write(
            `event: message_delta\ndata: ${JSON.stringify({
              type: 'message_delta',
              delta: { stop_reason: 'tool_use', stop_sequence: null },
              usage: { output_tokens: reportedCompletionTokens },
            })}\n\n`,
          );
        } else {
          res.write(
            `event: content_block_start\ndata: ${JSON.stringify({
              type: 'content_block_start',
              index: 0,
              content_block: { type: 'text', text: '' },
            })}\n\n`,
          );
          const half = Math.max(1, Math.floor(replyText.length / 2));
          for (const piece of [replyText.slice(0, half), replyText.slice(half)]) {
            if (!piece) continue;
            res.write(
              `event: content_block_delta\ndata: ${JSON.stringify({
                type: 'content_block_delta',
                index: 0,
                delta: { type: 'text_delta', text: piece },
              })}\n\n`,
            );
          }
          res.write(
            `event: content_block_stop\ndata: ${JSON.stringify({
              type: 'content_block_stop',
              index: 0,
            })}\n\n`,
          );
          res.write(
            `event: message_delta\ndata: ${JSON.stringify({
              type: 'message_delta',
              delta: { stop_reason: 'end_turn', stop_sequence: null },
              usage: { output_tokens: reportedCompletionTokens },
            })}\n\n`,
          );
        }
        res.write(
          `event: message_stop\ndata: ${JSON.stringify({ type: 'message_stop' })}\n\n`,
        );
        res.end();
        return;
      }

      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: `msg_${state.label}_${seq}`,
          type: 'message',
          role: 'assistant',
          model,
          content:
            shouldEmitToolCall && firstToolName
              ? [
                  {
                    type: 'tool_use',
                    id: `toolu_${seq}`,
                    name: firstToolName,
                    input: { path: 'server/app.ts' },
                  },
                ]
              : [{ type: 'text', text: replyText }],
          stop_reason: shouldEmitToolCall ? 'tool_use' : 'end_turn',
          usage: {
            input_tokens: basePromptTokens,
            output_tokens: reportedCompletionTokens,
          },
        }),
      );
      return;
    }

    // 2. OpenAI /v1/responses
    if (url.includes('/responses')) {
      const respId = `resp_${state.label}_${seq}`;
      if (stream) {
        res.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache',
        });
        res.write(
          `event: response.output_text.delta\ndata: ${JSON.stringify({
            type: 'response.output_text.delta',
            delta: replyText,
          })}\n\n`,
        );
        res.write(
          `event: response.completed\ndata: ${JSON.stringify({
            type: 'response.completed',
            response: {
              id: respId,
              object: 'response',
              status: 'completed',
              model,
              output: [
                {
                  type: 'message',
                  role: 'assistant',
                  content: [{ type: 'output_text', text: replyText }],
                },
              ],
              usage: {
                input_tokens: basePromptTokens,
                output_tokens: reportedCompletionTokens,
                total_tokens: basePromptTokens + reportedCompletionTokens,
              },
            },
          })}\n\n`,
        );
        res.end();
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: respId,
          object: 'response',
          status: 'completed',
          model,
          output: [
            {
              id: `msg_${seq}`,
              type: 'message',
              role: 'assistant',
              content: [{ type: 'output_text', text: replyText }],
            },
          ],
          output_text: replyText,
          usage: {
            input_tokens: basePromptTokens,
            output_tokens: reportedCompletionTokens,
            total_tokens: basePromptTokens + reportedCompletionTokens,
          },
        }),
      );
      return;
    }

    // 3. OpenAI /v1/chat/completions (default)
    const chatId = `chatcmpl_${state.label}_${seq}`;
    if (stream) {
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache',
      });

      if (shouldEmitToolCall && firstToolName) {
        res.write(
          `data: ${JSON.stringify({
            id: chatId,
            object: 'chat.completion.chunk',
            model,
            choices: [
              {
                index: 0,
                delta: {
                  role: 'assistant',
                  tool_calls: [
                    {
                      index: 0,
                      id: `call_${seq}`,
                      type: 'function',
                      function: {
                        name: firstToolName,
                        arguments: JSON.stringify({ path: 'server/app.ts' }),
                      },
                    },
                  ],
                },
                finish_reason: null,
              },
            ],
          })}\n\n`,
        );
        res.write(
          `data: ${JSON.stringify({
            id: chatId,
            object: 'chat.completion.chunk',
            model,
            choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
            usage: {
              prompt_tokens: basePromptTokens,
              completion_tokens: reportedCompletionTokens,
              total_tokens: basePromptTokens + reportedCompletionTokens,
            },
          })}\n\n`,
        );
      } else {
        const half = Math.max(1, Math.floor(replyText.length / 2));
        for (const piece of [replyText.slice(0, half), replyText.slice(half)]) {
          if (!piece) continue;
          res.write(
            `data: ${JSON.stringify({
              id: chatId,
              object: 'chat.completion.chunk',
              model,
              choices: [
                {
                  index: 0,
                  delta: { role: 'assistant', content: piece },
                  finish_reason: null,
                },
              ],
            })}\n\n`,
          );
        }
        res.write(
          `data: ${JSON.stringify({
            id: chatId,
            object: 'chat.completion.chunk',
            model,
            choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
            usage: {
              prompt_tokens: basePromptTokens,
              completion_tokens: reportedCompletionTokens,
              total_tokens: basePromptTokens + reportedCompletionTokens,
            },
          })}\n\n`,
        );
      }
      res.write('data: [DONE]\n\n');
      res.end();
      return;
    }

    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        id: chatId,
        object: 'chat.completion',
        model,
        choices: [
          {
            index: 0,
            message:
              shouldEmitToolCall && firstToolName
                ? {
                    role: 'assistant',
                    content: null,
                    tool_calls: [
                      {
                        id: `call_${seq}`,
                        type: 'function',
                        function: {
                          name: firstToolName,
                          arguments: JSON.stringify({ path: 'server/app.ts' }),
                        },
                      },
                    ],
                  }
                : { role: 'assistant', content: replyText },
            finish_reason: shouldEmitToolCall ? 'tool_calls' : 'stop',
          },
        ],
        usage: {
          prompt_tokens: basePromptTokens,
          completion_tokens: reportedCompletionTokens,
          total_tokens: basePromptTokens + reportedCompletionTokens,
        },
      }),
    );
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(initialOpts.port ?? 0, '127.0.0.1', () => {
      server.removeListener('error', reject);
      resolve();
    });
  });

  const addr = server.address();
  if (!addr || typeof addr === 'string') {
    throw new Error('Failed to bind mock upstream server');
  }

  return {
    label: state.label,
    port: addr.port,
    baseUrl: `http://127.0.0.1:${addr.port}`,
    server,
    options: state,
    requests,
    resetRequests() {
      requests.length = 0;
    },
    async close() {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
