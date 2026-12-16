import crypto from 'node:crypto';
import type { ChannelProtocol } from '../../core/presets.js';
import { StreamingTokenCounter } from '../../core/token-counter.js';
import {
  mapGeminiFinishReasonToOpenAi,
  mapOpenAiFinishReasonToGemini,
} from './gemini-openai.js';
import {
  MAX_SSE_BUFFER_CHARS,
  computePendingUtf8Bytes,
  emptyUsage,
  extractSseChunkOutputText,
  tryExtractSimpleOpenAiChatSseContent,
  extractUsageFromPayload,
  formatSseEvent,
  mapAnthropicStopReason,
  mapOpenAiFinishReason,
  mergeUsage,
  type NormalizedUsage,
} from './shared.js';

export class OpenAiToAnthropicSseTranslator {
  private readonly msgId = `msg_${crypto.randomBytes(8).toString('hex')}`;
  private started = false;
  private finished = false;
  private buffer = '';
  private nextBlockIndex = 0;
  private openSimpleBlock: { type: 'thinking' | 'text'; index: number } | null =
    null;
  private readonly toolBlocks = new Map<
    number,
    { blockIndex: number; id: string; name: string; closed: boolean }
  >();
  private activeToolTcIndex: number | null = null;
  private finishReason: unknown = 'stop';
  private observedOutputChars = 0;
  private readonly tokenCounter: StreamingTokenCounter;
  public usage: NormalizedUsage = emptyUsage();

  constructor(
    private readonly requestModel: string,
    tokenizerModel?: string,
  ) {
    this.tokenCounter = new StreamingTokenCounter(
      tokenizerModel || requestModel,
    );
  }

  public getObservedOutputChars(): number {
    return this.observedOutputChars;
  }

  public getPlatformOutputTokens(): number {
    return this.tokenCounter.getTokens();
  }

  private ensureStarted(out: string[]): void {
    if (this.started) return;
    this.started = true;
    out.push(
      formatSseEvent('message_start', {
        type: 'message_start',
        message: {
          id: this.msgId,
          type: 'message',
          role: 'assistant',
          model: this.requestModel,
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: {
            input_tokens: 0,
            cache_read_input_tokens: 0,
            cache_creation_input_tokens: 0,
            output_tokens: 0,
          },
        },
      }),
    );
  }

  private closeSimpleBlock(out: string[]): void {
    if (!this.openSimpleBlock) return;
    out.push(
      formatSseEvent('content_block_stop', {
        type: 'content_block_stop',
        index: this.openSimpleBlock.index,
      }),
    );
    this.openSimpleBlock = null;
  }

  public pushTextChunk(chunk: string): string {
    this.buffer += chunk;
    const out: string[] = [];

    let offset = 0;
    let idx: number;
    while ((idx = this.buffer.indexOf('\n', offset)) !== -1) {
      if (idx - offset > MAX_SSE_BUFFER_CHARS) {
        offset = idx + 1;
        continue;
      }
      const line = this.buffer.slice(offset, idx).trim();
      offset = idx + 1;
      if (!line || line.startsWith(':')) continue;
      if (!line.startsWith('data:')) continue;
      const payloadStr = line.slice(5).trim();
      if (!payloadStr) continue;

      if (payloadStr === '[DONE]') {
        this.buffer = this.buffer.slice(offset);
        offset = 0;
        out.push(this.finish());
        continue;
      }

      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(payloadStr) as Record<string, unknown>;
      } catch {
        continue;
      }

      if (parsed.error && typeof parsed.error === 'object') {
        const errObj = parsed.error as Record<string, unknown>;
        this.finished = true;
        out.push(
          formatSseEvent('error', {
            type: 'error',
            error: {
              type: String(errObj.type ?? 'api_error'),
              message: String(errObj.message ?? 'Upstream stream error'),
            },
          }),
        );
        continue;
      }

      this.usage = mergeUsage(
        this.usage,
        extractUsageFromPayload('openai-chat', parsed),
      );
      this.ensureStarted(out);

      const choices = Array.isArray(parsed.choices) ? parsed.choices : [];
      const choice = choices[0] as Record<string, unknown> | undefined;
      if (!choice) continue;

      if (choice.finish_reason) {
        this.finishReason = choice.finish_reason;
      }

      const delta = (choice.delta as Record<string, unknown> | undefined) ?? {};

      if (
        typeof delta.reasoning_content === 'string' &&
        delta.reasoning_content.length > 0
      ) {
        this.observedOutputChars += delta.reasoning_content.length;
        this.tokenCounter.push(delta.reasoning_content);
        if (this.openSimpleBlock?.type !== 'thinking') {
          this.closeSimpleBlock(out);
          const blockIdx = this.nextBlockIndex++;
          this.openSimpleBlock = { type: 'thinking', index: blockIdx };
          out.push(
            formatSseEvent('content_block_start', {
              type: 'content_block_start',
              index: blockIdx,
              content_block: { type: 'thinking', thinking: '' },
            }),
          );
        }
        out.push(
          formatSseEvent('content_block_delta', {
            type: 'content_block_delta',
            index: this.openSimpleBlock.index,
            delta: {
              type: 'thinking_delta',
              thinking: delta.reasoning_content,
            },
          }),
        );
      }

      if (typeof delta.content === 'string' && delta.content.length > 0) {
        this.observedOutputChars += delta.content.length;
        this.tokenCounter.push(delta.content);
        if (this.openSimpleBlock?.type !== 'text') {
          this.closeSimpleBlock(out);
          const blockIdx = this.nextBlockIndex++;
          this.openSimpleBlock = { type: 'text', index: blockIdx };
          out.push(
            formatSseEvent('content_block_start', {
              type: 'content_block_start',
              index: blockIdx,
              content_block: { type: 'text', text: '' },
            }),
          );
        }
        out.push(
          formatSseEvent('content_block_delta', {
            type: 'content_block_delta',
            index: this.openSimpleBlock.index,
            delta: { type: 'text_delta', text: delta.content },
          }),
        );
      }

      if (Array.isArray(delta.tool_calls)) {
        this.closeSimpleBlock(out);
        for (const tc of delta.tool_calls) {
          if (!tc || typeof tc !== 'object') continue;
          const call = tc as Record<string, unknown>;
          const tcIndex = Number(call.index ?? 0);
          const fn = (call.function as Record<string, unknown> | undefined) ?? {};

          let tracked = this.toolBlocks.get(tcIndex);
          if (!tracked) {
            if (
              this.activeToolTcIndex !== null &&
              this.activeToolTcIndex !== tcIndex
            ) {
              const prevTool = this.toolBlocks.get(this.activeToolTcIndex);
              if (prevTool && !prevTool.closed) {
                prevTool.closed = true;
                out.push(
                  formatSseEvent('content_block_stop', {
                    type: 'content_block_stop',
                    index: prevTool.blockIndex,
                  }),
                );
              }
            }

            const blockIdx = this.nextBlockIndex++;
            tracked = {
              blockIndex: blockIdx,
              id:
                typeof call.id === 'string'
                  ? call.id
                  : `toolu_${crypto.randomBytes(6).toString('hex')}`,
              name: typeof fn.name === 'string' ? fn.name : '',
              closed: false,
            };
            this.toolBlocks.set(tcIndex, tracked);
            this.activeToolTcIndex = tcIndex;
            out.push(
              formatSseEvent('content_block_start', {
                type: 'content_block_start',
                index: blockIdx,
                content_block: {
                  type: 'tool_use',
                  id: tracked.id,
                  name: tracked.name,
                  input: {},
                },
              }),
            );
          }

          if (
            !tracked.closed &&
            typeof fn.arguments === 'string' &&
            fn.arguments.length > 0
          ) {
            this.observedOutputChars += fn.arguments.length;
            this.tokenCounter.push(fn.arguments);
            out.push(
              formatSseEvent('content_block_delta', {
                type: 'content_block_delta',
                index: tracked.blockIndex,
                delta: {
                  type: 'input_json_delta',
                  partial_json: fn.arguments,
                },
              }),
            );
          }
        }
      }
    }

    if (offset > 0) {
      this.buffer = this.buffer.slice(offset);
    }
    if (this.buffer.length > MAX_SSE_BUFFER_CHARS) {
      this.buffer = '';
    }

    return out.join('');
  }

  public finish(): string {
    if (this.finished) return '';
    let prefix = '';
    if (this.buffer.trim()) {
      prefix = this.pushTextChunk('\n');
      if (this.finished) return prefix;
    } else {
      this.buffer = '';
    }
    this.finished = true;
    const out: string[] = [];
    this.ensureStarted(out);
    this.closeSimpleBlock(out);

    for (const tracked of this.toolBlocks.values()) {
      if (tracked.closed) continue;
      tracked.closed = true;
      out.push(
        formatSseEvent('content_block_stop', {
          type: 'content_block_stop',
          index: tracked.blockIndex,
        }),
      );
    }
    this.toolBlocks.clear();
    this.activeToolTcIndex = null;

    const uncachedInput = Math.max(
      0,
      this.usage.inputTokens - this.usage.cacheReadTokens,
    );
    out.push(
      formatSseEvent('message_delta', {
        type: 'message_delta',
        delta: {
          stop_reason: mapAnthropicStopReason(this.finishReason),
          stop_sequence: null,
        },
        usage: {
          input_tokens: uncachedInput,
          cache_read_input_tokens: this.usage.cacheReadTokens,
          output_tokens: this.usage.outputTokens,
        },
      }),
    );
    out.push(formatSseEvent('message_stop', { type: 'message_stop' }));
    return prefix + out.join('');
  }
}

export class AnthropicToOpenAiSseTranslator {
  private readonly chunkId = `chatcmpl-${crypto.randomBytes(8).toString('hex')}`;
  private readonly created = Math.floor(Date.now() / 1000);
  private buffer = '';
  private sentRole = false;
  private finished = false;
  private toolCounter = 0;
  private readonly blockToToolIndex = new Map<number, number>();
  private finishReason = 'stop';
  private observedOutputChars = 0;
  private readonly tokenCounter: StreamingTokenCounter;
  public usage: NormalizedUsage = emptyUsage();

  constructor(
    private readonly requestModel: string,
    tokenizerModel?: string,
  ) {
    this.tokenCounter = new StreamingTokenCounter(
      tokenizerModel || requestModel,
    );
  }

  public getObservedOutputChars(): number {
    return this.observedOutputChars;
  }

  public getPlatformOutputTokens(): number {
    return this.tokenCounter.getTokens();
  }

  private makeChunk(
    delta: Record<string, unknown>,
    finishReason: string | null = null,
    includeUsage = false,
  ): string {
    const payload: Record<string, unknown> = {
      id: this.chunkId,
      object: 'chat.completion.chunk',
      created: this.created,
      model: this.requestModel,
      choices: [
        {
          index: 0,
          delta,
          finish_reason: finishReason,
        },
      ],
    };
    if (includeUsage) {
      payload.usage = {
        prompt_tokens: this.usage.inputTokens,
        completion_tokens: this.usage.outputTokens,
        total_tokens: this.usage.inputTokens + this.usage.outputTokens,
        prompt_tokens_details: {
          cached_tokens: this.usage.cacheReadTokens,
        },
      };
    }
    return `data: ${JSON.stringify(payload)}\n\n`;
  }

  public pushTextChunk(chunk: string): string {
    this.buffer += chunk;
    const out: string[] = [];

    let offset = 0;
    let idx: number;
    while ((idx = this.buffer.indexOf('\n', offset)) !== -1) {
      if (idx - offset > MAX_SSE_BUFFER_CHARS) {
        offset = idx + 1;
        continue;
      }
      const line = this.buffer.slice(offset, idx).trim();
      offset = idx + 1;
      if (!line.startsWith('data:')) continue;
      const raw = line.slice(5).trim();
      if (!raw || raw === '[DONE]') continue;

      let ev: Record<string, unknown>;
      try {
        ev = JSON.parse(raw) as Record<string, unknown>;
      } catch {
        continue;
      }

      this.usage = mergeUsage(
        this.usage,
        extractUsageFromPayload('anthropic', ev),
      );

      const type = String(ev.type ?? '');
      if (type === 'message_start') {
        if (!this.sentRole) {
          this.sentRole = true;
          out.push(this.makeChunk({ role: 'assistant', content: '' }));
        }
      } else if (type === 'content_block_start') {
        const block =
          (ev.content_block as Record<string, unknown> | undefined) ?? {};
        const blockIdx = Number(ev.index ?? 0);
        if (block.type === 'tool_use') {
          const toolIdx = this.toolCounter++;
          this.blockToToolIndex.set(blockIdx, toolIdx);
          out.push(
            this.makeChunk({
              tool_calls: [
                {
                  index: toolIdx,
                  id: String(
                    block.id ?? `call_${crypto.randomBytes(6).toString('hex')}`,
                  ),
                  type: 'function',
                  function: {
                    name: String(block.name ?? ''),
                    arguments: '',
                  },
                },
              ],
            }),
          );
        }
      } else if (type === 'content_block_delta') {
        if (!this.sentRole) {
          this.sentRole = true;
          out.push(this.makeChunk({ role: 'assistant' }));
        }
        const delta = (ev.delta as Record<string, unknown> | undefined) ?? {};
        const blockIdx = Number(ev.index ?? 0);
        if (delta.type === 'text_delta' && typeof delta.text === 'string') {
          this.observedOutputChars += delta.text.length;
          this.tokenCounter.push(delta.text);
          out.push(this.makeChunk({ content: delta.text }));
        } else if (
          delta.type === 'thinking_delta' &&
          typeof delta.thinking === 'string'
        ) {
          this.observedOutputChars += delta.thinking.length;
          this.tokenCounter.push(delta.thinking);
          out.push(this.makeChunk({ reasoning_content: delta.thinking }));
        } else if (
          delta.type === 'input_json_delta' &&
          typeof delta.partial_json === 'string'
        ) {
          this.observedOutputChars += delta.partial_json.length;
          this.tokenCounter.push(delta.partial_json);
          const toolIdx = this.blockToToolIndex.get(blockIdx) ?? 0;
          out.push(
            this.makeChunk({
              tool_calls: [
                {
                  index: toolIdx,
                  function: { arguments: delta.partial_json },
                },
              ],
            }),
          );
        }
      } else if (type === 'message_delta') {
        const delta = (ev.delta as Record<string, unknown> | undefined) ?? {};
        if (delta.stop_reason) {
          this.finishReason = mapOpenAiFinishReason(delta.stop_reason);
        }
      } else if (type === 'error') {
        this.finished = true;
        const errObj =
          ev.error && typeof ev.error === 'object'
            ? (ev.error as Record<string, unknown>)
            : {
                message: 'Upstream Anthropic stream error',
                type: 'server_error',
              };
        out.push(
          `data: ${JSON.stringify({
            error: {
              message: String(errObj.message ?? 'Upstream stream error'),
              type: String(errObj.type ?? 'server_error'),
              code: String(errObj.type ?? 'server_error'),
            },
          })}\n\n`,
        );
      } else if (type === 'message_stop') {
        this.buffer = this.buffer.slice(offset);
        offset = 0;
        out.push(this.finish());
      }
    }

    if (offset > 0) {
      this.buffer = this.buffer.slice(offset);
    }
    if (this.buffer.length > MAX_SSE_BUFFER_CHARS) {
      this.buffer = '';
    }

    return out.join('');
  }

  public finish(): string {
    if (this.finished) return '';
    let prefix = '';
    if (this.buffer.trim()) {
      prefix = this.pushTextChunk('\n');
      if (this.finished) return prefix;
    } else {
      this.buffer = '';
    }
    this.finished = true;
    return `${prefix}${this.makeChunk({}, this.finishReason, true)}data: [DONE]\n\n`;
  }
}

export class ChatToResponsesSseTranslator {
  private readonly respId = `resp_${crypto.randomBytes(8).toString('hex')}`;
  private readonly msgItemId = `msg_${crypto.randomBytes(8).toString('hex')}`;
  private readonly reasoningItemId = `rs_${crypto.randomBytes(8).toString('hex')}`;
  private buffer = '';
  private started = false;
  private finished = false;
  private nextOutputIndex = 0;
  private reasoningOutputIndex: number | null = null;
  private msgOutputIndex: number | null = null;
  private fullReasoning = '';
  private fullText = '';
  private readonly toolItems = new Map<
    number,
    {
      outputIndex: number;
      itemId: string;
      callId: string;
      name: string;
      arguments: string;
    }
  >();
  private observedOutputChars = 0;
  private readonly tokenCounter: StreamingTokenCounter;
  public usage: NormalizedUsage = emptyUsage();

  constructor(
    private readonly requestModel: string,
    tokenizerModel?: string,
  ) {
    this.tokenCounter = new StreamingTokenCounter(
      tokenizerModel || requestModel,
    );
  }

  public getObservedOutputChars(): number {
    return this.observedOutputChars;
  }

  public getPlatformOutputTokens(): number {
    return this.tokenCounter.getTokens();
  }

  private ensureStarted(out: string[]): void {
    if (this.started) return;
    this.started = true;
    out.push(
      formatSseEvent('response.created', {
        type: 'response.created',
        response: {
          id: this.respId,
          object: 'response',
          status: 'in_progress',
          model: this.requestModel,
          output: [],
        },
      }),
    );
  }

  private ensureReasoningItem(out: string[]): number {
    if (this.reasoningOutputIndex !== null) return this.reasoningOutputIndex;
    const idx = this.nextOutputIndex++;
    this.reasoningOutputIndex = idx;
    out.push(
      formatSseEvent('response.output_item.added', {
        type: 'response.output_item.added',
        output_index: idx,
        item: {
          id: this.reasoningItemId,
          type: 'reasoning',
          status: 'in_progress',
          summary: [],
        },
      }),
    );
    return idx;
  }

  private ensureMessageItem(out: string[]): number {
    if (this.msgOutputIndex !== null) return this.msgOutputIndex;
    const idx = this.nextOutputIndex++;
    this.msgOutputIndex = idx;
    out.push(
      formatSseEvent('response.output_item.added', {
        type: 'response.output_item.added',
        output_index: idx,
        item: {
          id: this.msgItemId,
          type: 'message',
          status: 'in_progress',
          role: 'assistant',
          content: [{ type: 'output_text', text: '', annotations: [] }],
        },
      }),
    );
    return idx;
  }

  public pushTextChunk(chunk: string): string {
    this.buffer += chunk;
    const out: string[] = [];

    let offset = 0;
    let idx: number;
    while ((idx = this.buffer.indexOf('\n', offset)) !== -1) {
      if (idx - offset > MAX_SSE_BUFFER_CHARS) {
        offset = idx + 1;
        continue;
      }
      const line = this.buffer.slice(offset, idx).trim();
      offset = idx + 1;
      if (!line.startsWith('data:')) continue;
      const payloadStr = line.slice(5).trim();
      if (!payloadStr) continue;
      if (payloadStr === '[DONE]') {
        this.buffer = this.buffer.slice(offset);
        offset = 0;
        out.push(this.finish());
        continue;
      }

      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(payloadStr) as Record<string, unknown>;
      } catch {
        continue;
      }

      if (parsed.error && typeof parsed.error === 'object') {
        const errObj = parsed.error as Record<string, unknown>;
        this.finished = true;
        out.push(
          formatSseEvent('error', {
            type: 'error',
            error: {
              type: String(errObj.type ?? 'api_error'),
              message: String(errObj.message ?? 'Upstream stream error'),
            },
          }),
        );
        continue;
      }

      this.usage = mergeUsage(
        this.usage,
        extractUsageFromPayload('openai-chat', parsed),
      );
      this.ensureStarted(out);

      const choices = Array.isArray(parsed.choices) ? parsed.choices : [];
      const delta = (choices[0] as Record<string, unknown> | undefined)
        ?.delta as Record<string, unknown> | undefined;

      if (
        typeof delta?.reasoning_content === 'string' &&
        delta.reasoning_content.length > 0
      ) {
        const rIdx = this.ensureReasoningItem(out);
        this.observedOutputChars += delta.reasoning_content.length;
        this.tokenCounter.push(delta.reasoning_content);
        this.fullReasoning += delta.reasoning_content;
        out.push(
          formatSseEvent('response.reasoning_summary_text.delta', {
            type: 'response.reasoning_summary_text.delta',
            item_id: this.reasoningItemId,
            output_index: rIdx,
            summary_index: 0,
            delta: delta.reasoning_content,
          }),
        );
      }

      if (typeof delta?.content === 'string' && delta.content.length > 0) {
        const mIdx = this.ensureMessageItem(out);
        this.observedOutputChars += delta.content.length;
        this.tokenCounter.push(delta.content);
        this.fullText += delta.content;
        out.push(
          formatSseEvent('response.output_text.delta', {
            type: 'response.output_text.delta',
            item_id: this.msgItemId,
            output_index: mIdx,
            content_index: 0,
            delta: delta.content,
          }),
        );
      }

      if (Array.isArray(delta?.tool_calls)) {
        for (const rawTc of delta.tool_calls) {
          if (!rawTc || typeof rawTc !== 'object') continue;
          const call = rawTc as Record<string, unknown>;
          const tcIdx = Number(call.index ?? 0);
          const fn =
            (call.function as Record<string, unknown> | undefined) ?? {};
          let tracked = this.toolItems.get(tcIdx);
          if (!tracked) {
            const outputIndex = this.nextOutputIndex++;
            tracked = {
              outputIndex,
              itemId: `fc_${crypto.randomBytes(8).toString('hex')}`,
              callId:
                typeof call.id === 'string'
                  ? call.id
                  : `call_${crypto.randomBytes(6).toString('hex')}`,
              name: typeof fn.name === 'string' ? fn.name : '',
              arguments: '',
            };
            this.toolItems.set(tcIdx, tracked);
            out.push(
              formatSseEvent('response.output_item.added', {
                type: 'response.output_item.added',
                output_index: outputIndex,
                item: {
                  id: tracked.itemId,
                  type: 'function_call',
                  status: 'in_progress',
                  call_id: tracked.callId,
                  name: tracked.name,
                  arguments: '',
                },
              }),
            );
          } else {
            if (typeof fn.name === 'string' && fn.name && !tracked.name) {
              tracked.name = fn.name;
            }
          }

          if (typeof fn.arguments === 'string' && fn.arguments.length > 0) {
            this.observedOutputChars += fn.arguments.length;
            this.tokenCounter.push(fn.arguments);
            tracked.arguments += fn.arguments;
            out.push(
              formatSseEvent('response.function_call_arguments.delta', {
                type: 'response.function_call_arguments.delta',
                item_id: tracked.itemId,
                output_index: tracked.outputIndex,
                delta: fn.arguments,
              }),
            );
          }
        }
      }
    }

    if (offset > 0) {
      this.buffer = this.buffer.slice(offset);
    }
    if (this.buffer.length > MAX_SSE_BUFFER_CHARS) {
      this.buffer = '';
    }

    return out.join('');
  }

  public finish(): string {
    if (this.finished) return '';
    let prefix = '';
    if (this.buffer.trim()) {
      prefix = this.pushTextChunk('\n');
      if (this.finished) return prefix;
    } else {
      this.buffer = '';
    }
    this.finished = true;
    const out: string[] = [];
    this.ensureStarted(out);

    const outputEntries: Array<{
      index: number;
      item: Record<string, unknown>;
    }> = [];

    if (this.reasoningOutputIndex !== null) {
      const reasoningItem: Record<string, unknown> = {
        id: this.reasoningItemId,
        type: 'reasoning',
        status: 'completed',
        summary: [{ type: 'summary_text', text: this.fullReasoning }],
      };
      out.push(
        formatSseEvent('response.output_item.done', {
          type: 'response.output_item.done',
          output_index: this.reasoningOutputIndex,
          item: reasoningItem,
        }),
      );
      outputEntries.push({
        index: this.reasoningOutputIndex,
        item: reasoningItem,
      });
    }

    if (this.msgOutputIndex !== null || this.toolItems.size === 0) {
      const mIdx = this.msgOutputIndex ?? this.nextOutputIndex++;
      const msgItem: Record<string, unknown> = {
        id: this.msgItemId,
        type: 'message',
        status: 'completed',
        role: 'assistant',
        content: [
          {
            type: 'output_text',
            text: this.fullText,
            annotations: [],
          },
        ],
      };
      if (this.msgOutputIndex !== null) {
        out.push(
          formatSseEvent('response.output_text.done', {
            type: 'response.output_text.done',
            item_id: this.msgItemId,
            output_index: mIdx,
            content_index: 0,
            text: this.fullText,
          }),
        );
        out.push(
          formatSseEvent('response.output_item.done', {
            type: 'response.output_item.done',
            output_index: mIdx,
            item: msgItem,
          }),
        );
      }
      outputEntries.push({ index: mIdx, item: msgItem });
    }

    for (const tracked of this.toolItems.values()) {
      out.push(
        formatSseEvent('response.function_call_arguments.done', {
          type: 'response.function_call_arguments.done',
          item_id: tracked.itemId,
          output_index: tracked.outputIndex,
          arguments: tracked.arguments,
        }),
      );
      const fcItem: Record<string, unknown> = {
        id: tracked.itemId,
        type: 'function_call',
        status: 'completed',
        call_id: tracked.callId,
        name: tracked.name,
        arguments: tracked.arguments,
      };
      out.push(
        formatSseEvent('response.output_item.done', {
          type: 'response.output_item.done',
          output_index: tracked.outputIndex,
          item: fcItem,
        }),
      );
      outputEntries.push({ index: tracked.outputIndex, item: fcItem });
    }

    outputEntries.sort((a, b) => a.index - b.index);

    out.push(
      formatSseEvent('response.completed', {
        type: 'response.completed',
        response: {
          id: this.respId,
          object: 'response',
          status: 'completed',
          model: this.requestModel,
          output: outputEntries.map((e) => e.item),
          output_text: this.fullText,
          usage: {
            input_tokens: this.usage.inputTokens,
            input_tokens_details: { cached_tokens: this.usage.cacheReadTokens },
            output_tokens: this.usage.outputTokens,
            total_tokens: this.usage.inputTokens + this.usage.outputTokens,
          },
        },
      }),
    );
    return prefix + out.join('');
  }
}

export class SseUsageObserver {
  private buffer = '';
  private pendingUtf8Needed = 0;
  private observedOutputChars = 0;
  private readonly tokenCounter: StreamingTokenCounter;
  public usage: NormalizedUsage = emptyUsage();

  constructor(
    private readonly protocol: ChannelProtocol,
    model?: string | null,
  ) {
    this.tokenCounter = new StreamingTokenCounter(model);
  }

  public getObservedOutputChars(): number {
    return this.observedOutputChars;
  }

  public getPlatformOutputTokens(): number {
    return this.tokenCounter.getTokens();
  }

  public hasPendingIncompleteState(): boolean {
    return this.buffer.length > 0 || this.pendingUtf8Needed > 0;
  }

  public trackDecodedBytes(chunk: Uint8Array): void {
    this.pendingUtf8Needed = computePendingUtf8Bytes(
      chunk,
      this.pendingUtf8Needed,
    );
  }

  private processLine(rawLine: string): void {
    const line = rawLine.trim();
    if (!line.startsWith('data:')) return;
    const payload = line.slice(5).trim();
    if (!payload || payload === '[DONE]') return;
    if (this.protocol === 'openai-chat') {
      const fastText = tryExtractSimpleOpenAiChatSseContent(payload);
      if (fastText !== null) {
        if (fastText.length > 0) {
          this.observedOutputChars += fastText.length;
          this.tokenCounter.push(fastText);
        }
        return;
      }
    }
    try {
      const parsed = JSON.parse(payload);
      if (this.protocol !== 'openai-chat' || payload.includes('"usage"')) {
        const extracted = extractUsageFromPayload(this.protocol, parsed);
        if (extracted) {
          this.usage = mergeUsage(this.usage, extracted);
        }
      }
      if (parsed && typeof parsed === 'object') {
        const text = extractSseChunkOutputText(
          this.protocol,
          parsed as Record<string, unknown>,
        );
        if (text) {
          this.observedOutputChars += text.length;
          this.tokenCounter.push(text);
        }
      }
    } catch {
      // Ignore partial or non-JSON SSE data lines
    }
  }

  public observe(textChunk: string): void {
    const src = this.buffer ? this.buffer + textChunk : textChunk;
    let offset = 0;
    let idx: number;
    while ((idx = src.indexOf('\n', offset)) !== -1) {
      if (idx - offset <= MAX_SSE_BUFFER_CHARS) {
        const line = src.slice(offset, idx);
        if (line.length > 0 && line.charCodeAt(0) !== 58) {
          this.processLine(line);
        }
      }
      offset = idx + 1;
    }
    if (offset >= src.length) {
      this.buffer = '';
    } else {
      const tail = src.slice(offset);
      this.buffer = tail.length > MAX_SSE_BUFFER_CHARS ? '' : tail;
    }
  }

  public flush(): void {
    this.pendingUtf8Needed = 0;
    if (!this.buffer) return;
    const trailing = this.buffer;
    this.buffer = '';
    if (trailing.length <= MAX_SSE_BUFFER_CHARS) {
      this.processLine(trailing);
    }
  }
}

export class OpenAiToGeminiSseTranslator {
  private buffer = '';
  private finished = false;
  private emittedAnyCandidate = false;
  private finishReason: unknown = 'stop';
  private readonly toolCalls = new Map<
    number,
    { id: string; name: string; arguments: string }
  >();
  private observedOutputChars = 0;
  private readonly tokenCounter: StreamingTokenCounter;
  public usage: NormalizedUsage = emptyUsage();

  constructor(
    private readonly requestModel: string,
    tokenizerModel?: string,
  ) {
    this.tokenCounter = new StreamingTokenCounter(
      tokenizerModel || requestModel,
    );
  }

  public getObservedOutputChars(): number {
    return this.observedOutputChars;
  }

  public getPlatformOutputTokens(): number {
    return this.tokenCounter.getTokens();
  }

  private emitCandidate(
    parts: Array<Record<string, unknown>>,
    finishReason?: 'STOP' | 'MAX_TOKENS' | 'SAFETY',
    includeUsage = false,
  ): string {
    const candidate: Record<string, unknown> = {
      index: 0,
      content: {
        role: 'model',
        parts,
      },
    };
    if (finishReason) {
      candidate.finishReason = finishReason;
    }
    const payload: Record<string, unknown> = {
      candidates: [candidate],
      modelVersion: this.requestModel,
    };
    if (includeUsage) {
      const thoughtsTokens = this.usage.reasoningTokens ?? 0;
      const candidatesTokens = Math.max(
        0,
        this.usage.outputTokens - thoughtsTokens,
      );
      const usageMetadata: Record<string, unknown> = {
        promptTokenCount: this.usage.inputTokens,
        candidatesTokenCount: candidatesTokens,
        totalTokenCount: this.usage.inputTokens + this.usage.outputTokens,
      };
      if (this.usage.cacheReadTokens > 0) {
        usageMetadata.cachedContentTokenCount = this.usage.cacheReadTokens;
      }
      if (thoughtsTokens > 0) {
        usageMetadata.thoughtsTokenCount = thoughtsTokens;
      }
      payload.usageMetadata = usageMetadata;
    }
    this.emittedAnyCandidate = true;
    return `data: ${JSON.stringify(payload)}\n\n`;
  }

  public pushTextChunk(chunk: string): string {
    this.buffer += chunk;
    const out: string[] = [];

    let offset = 0;
    let idx: number;
    while ((idx = this.buffer.indexOf('\n', offset)) !== -1) {
      if (idx - offset > MAX_SSE_BUFFER_CHARS) {
        offset = idx + 1;
        continue;
      }
      const line = this.buffer.slice(offset, idx).trim();
      offset = idx + 1;
      if (!line || line.startsWith(':')) continue;
      if (!line.startsWith('data:')) continue;
      const payloadStr = line.slice(5).trim();
      if (!payloadStr) continue;

      if (payloadStr === '[DONE]') {
        this.buffer = this.buffer.slice(offset);
        offset = 0;
        out.push(this.finish());
        continue;
      }

      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(payloadStr) as Record<string, unknown>;
      } catch {
        continue;
      }

      if (parsed.error && typeof parsed.error === 'object') {
        const errObj = parsed.error as Record<string, unknown>;
        this.finished = true;
        out.push(
          `data: ${JSON.stringify({
            error: {
              code: 500,
              message: String(errObj.message ?? 'Upstream stream error'),
              status: 'INTERNAL',
            },
          })}\n\n`,
        );
        continue;
      }

      this.usage = mergeUsage(
        this.usage,
        extractUsageFromPayload('openai-chat', parsed),
      );

      const choices = Array.isArray(parsed.choices) ? parsed.choices : [];
      const choice = choices[0] as Record<string, unknown> | undefined;
      if (!choice) continue;

      if (choice.finish_reason) {
        this.finishReason = choice.finish_reason;
      }

      const delta = (choice.delta as Record<string, unknown> | undefined) ?? {};

      if (
        typeof delta.reasoning_content === 'string' &&
        delta.reasoning_content.length > 0
      ) {
        this.observedOutputChars += delta.reasoning_content.length;
        this.tokenCounter.push(delta.reasoning_content);
        out.push(
          this.emitCandidate([
            { text: delta.reasoning_content, thought: true },
          ]),
        );
      }

      if (typeof delta.content === 'string' && delta.content.length > 0) {
        this.observedOutputChars += delta.content.length;
        this.tokenCounter.push(delta.content);
        out.push(this.emitCandidate([{ text: delta.content }]));
      }

      if (Array.isArray(delta.tool_calls)) {
        for (const rawTc of delta.tool_calls) {
          if (!rawTc || typeof rawTc !== 'object') continue;
          const call = rawTc as Record<string, unknown>;
          const tcIdx = Number(call.index ?? 0);
          const fn =
            (call.function as Record<string, unknown> | undefined) ?? {};
          let tracked = this.toolCalls.get(tcIdx);
          if (!tracked) {
            tracked = {
              id:
                typeof call.id === 'string'
                  ? call.id
                  : `call_${crypto.randomBytes(6).toString('hex')}`,
              name: typeof fn.name === 'string' ? fn.name : '',
              arguments: '',
            };
            this.toolCalls.set(tcIdx, tracked);
          } else if (typeof fn.name === 'string' && fn.name && !tracked.name) {
            tracked.name = fn.name;
          }
          if (typeof fn.arguments === 'string' && fn.arguments.length > 0) {
            this.observedOutputChars += fn.arguments.length;
            this.tokenCounter.push(fn.arguments);
            tracked.arguments += fn.arguments;
          }
        }
      }
    }

    if (offset > 0) {
      this.buffer = this.buffer.slice(offset);
    }
    if (this.buffer.length > MAX_SSE_BUFFER_CHARS) {
      this.buffer = '';
    }

    return out.join('');
  }

  public finish(): string {
    if (this.finished) return '';
    let prefix = '';
    if (this.buffer.trim()) {
      prefix = this.pushTextChunk('\n');
      if (this.finished) return prefix;
    } else {
      this.buffer = '';
    }
    this.finished = true;

    const finalParts: Array<Record<string, unknown>> = [];
    for (const tracked of this.toolCalls.values()) {
      let parsedArgs: Record<string, unknown> = {};
      if (tracked.arguments.trim()) {
        try {
          const candidate = JSON.parse(tracked.arguments) as unknown;
          parsedArgs =
            candidate &&
            typeof candidate === 'object' &&
            !Array.isArray(candidate)
              ? (candidate as Record<string, unknown>)
              : { value: candidate };
        } catch {
          parsedArgs = { raw: tracked.arguments };
        }
      }
      finalParts.push({
        functionCall: {
          name: tracked.name,
          args: parsedArgs,
        },
      });
    }
    this.toolCalls.clear();

    if (finalParts.length === 0 && !this.emittedAnyCandidate) {
      finalParts.push({ text: '' });
    }

    return (
      prefix +
      this.emitCandidate(
        finalParts,
        mapOpenAiFinishReasonToGemini(this.finishReason),
        true,
      )
    );
  }
}

export class GeminiToOpenAiSseTranslator {
  private readonly chunkId = `chatcmpl-${crypto.randomBytes(8).toString('hex')}`;
  private readonly created = Math.floor(Date.now() / 1000);
  private buffer = '';
  private sentRole = false;
  private finished = false;
  private toolCounter = 0;
  private sawToolCall = false;
  private finishReason = 'stop';
  private observedOutputChars = 0;
  private readonly tokenCounter: StreamingTokenCounter;
  public usage: NormalizedUsage = emptyUsage();

  constructor(
    private readonly requestModel: string,
    tokenizerModel?: string,
  ) {
    this.tokenCounter = new StreamingTokenCounter(
      tokenizerModel || requestModel,
    );
  }

  public getObservedOutputChars(): number {
    return this.observedOutputChars;
  }

  public getPlatformOutputTokens(): number {
    return this.tokenCounter.getTokens();
  }

  private makeChunk(
    delta: Record<string, unknown>,
    finishReason: string | null = null,
    includeUsage = false,
  ): string {
    const payload: Record<string, unknown> = {
      id: this.chunkId,
      object: 'chat.completion.chunk',
      created: this.created,
      model: this.requestModel,
      choices: [
        {
          index: 0,
          delta,
          finish_reason: finishReason,
        },
      ],
    };
    if (includeUsage) {
      const usageObj: Record<string, unknown> = {
        prompt_tokens: this.usage.inputTokens,
        completion_tokens: this.usage.outputTokens,
        total_tokens: this.usage.inputTokens + this.usage.outputTokens,
        prompt_tokens_details: {
          cached_tokens: this.usage.cacheReadTokens,
        },
      };
      if (this.usage.reasoningTokens && this.usage.reasoningTokens > 0) {
        usageObj.completion_tokens_details = {
          reasoning_tokens: this.usage.reasoningTokens,
        };
      }
      payload.usage = usageObj;
    }
    return `data: ${JSON.stringify(payload)}\n\n`;
  }

  public pushTextChunk(chunk: string): string {
    this.buffer += chunk;
    const out: string[] = [];

    let offset = 0;
    let idx: number;
    while ((idx = this.buffer.indexOf('\n', offset)) !== -1) {
      if (idx - offset > MAX_SSE_BUFFER_CHARS) {
        offset = idx + 1;
        continue;
      }
      const line = this.buffer.slice(offset, idx).trim();
      offset = idx + 1;
      if (!line || line.startsWith(':')) continue;
      if (!line.startsWith('data:')) continue;
      const raw = line.slice(5).trim();
      if (!raw || raw === '[DONE]') continue;

      let ev: Record<string, unknown>;
      try {
        ev = JSON.parse(raw) as Record<string, unknown>;
      } catch {
        continue;
      }

      if (ev.error && typeof ev.error === 'object') {
        this.finished = true;
        const errObj = ev.error as Record<string, unknown>;
        out.push(
          `data: ${JSON.stringify({
            error: {
              message: String(errObj.message ?? 'Upstream Gemini stream error'),
              type: String(errObj.status ?? 'server_error'),
              code: String(errObj.status ?? 'server_error'),
            },
          })}\n\n`,
        );
        continue;
      }

      this.usage = mergeUsage(
        this.usage,
        extractUsageFromPayload('gemini', ev),
      );

      const candidates = Array.isArray(ev.candidates) ? ev.candidates : [];
      const first = candidates[0] as Record<string, unknown> | undefined;
      if (!first) continue;

      const contentObj =
        (first.content as Record<string, unknown> | undefined) ?? {};
      const parts = Array.isArray(contentObj.parts) ? contentObj.parts : [];

      if (parts.length > 0 && !this.sentRole) {
        this.sentRole = true;
        out.push(this.makeChunk({ role: 'assistant', content: '' }));
      }

      for (const rawPart of parts) {
        if (!rawPart || typeof rawPart !== 'object') continue;
        const part = rawPart as Record<string, unknown>;

        if (
          part.thought === true &&
          typeof part.text === 'string' &&
          part.text.length > 0
        ) {
          this.observedOutputChars += part.text.length;
          this.tokenCounter.push(part.text);
          out.push(this.makeChunk({ reasoning_content: part.text }));
        } else if (typeof part.text === 'string' && part.text.length > 0) {
          this.observedOutputChars += part.text.length;
          this.tokenCounter.push(part.text);
          out.push(this.makeChunk({ content: part.text }));
        }

        const fc = (part.functionCall ?? part.function_call) as
          | Record<string, unknown>
          | undefined;
        if (fc && typeof fc === 'object') {
          this.sawToolCall = true;
          const toolIdx = this.toolCounter++;
          const argsStr =
            typeof fc.args === 'string'
              ? fc.args
              : JSON.stringify(fc.args ?? {});
          const fnName = String(fc.name ?? '');
          this.observedOutputChars += fnName.length + argsStr.length;
          this.tokenCounter.push(argsStr);
          out.push(
            this.makeChunk({
              tool_calls: [
                {
                  index: toolIdx,
                  id:
                    typeof fc.id === 'string' && fc.id.trim()
                      ? fc.id.trim()
                      : `call_${crypto.randomBytes(6).toString('hex')}`,
                  type: 'function',
                  function: {
                    name: fnName,
                    arguments: argsStr,
                  },
                },
              ],
            }),
          );
        }
      }

      if (first.finishReason) {
        this.finishReason = mapGeminiFinishReasonToOpenAi(
          first.finishReason,
          this.sawToolCall,
        );
      }
    }

    if (offset > 0) {
      this.buffer = this.buffer.slice(offset);
    }
    if (this.buffer.length > MAX_SSE_BUFFER_CHARS) {
      this.buffer = '';
    }

    return out.join('');
  }

  public finish(): string {
    if (this.finished) return '';
    let prefix = '';
    if (this.buffer.trim()) {
      prefix = this.pushTextChunk('\n');
      if (this.finished) return prefix;
    } else {
      this.buffer = '';
    }
    this.finished = true;
    const finalReason = this.sawToolCall ? 'tool_calls' : this.finishReason;
    return `${prefix}${this.makeChunk({}, finalReason, true)}data: [DONE]\n\n`;
  }
}
