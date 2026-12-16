import crypto from 'node:crypto';
import {
  emptyUsage,
  extractAnthropicTextBlocks,
  extractUsageFromPayload,
  mapAnthropicStopReason,
  mapOpenAiFinishReason,
} from './shared.js';

export function anthropicToOpenAiRequest(
  body: Record<string, unknown>,
  upstreamModel: string,
): Record<string, unknown> {
  const messages: Array<Record<string, unknown>> = [];

  if (body.system !== undefined) {
    const sysText = extractAnthropicTextBlocks(body.system);
    if (sysText) {
      messages.push({ role: 'system', content: sysText });
    }
  }

  const rawMessages = Array.isArray(body.messages) ? body.messages : [];
  for (const rawMsg of rawMessages) {
    if (!rawMsg || typeof rawMsg !== 'object') continue;
    const msg = rawMsg as Record<string, unknown>;
    const role = String(msg.role ?? 'user');
    const content = msg.content;

    if (typeof content === 'string') {
      messages.push({ role, content });
      continue;
    }

    if (!Array.isArray(content)) continue;

    if (role === 'user') {
      const userParts: Array<Record<string, unknown>> = [];
      const toolResults: Array<Record<string, unknown>> = [];

      for (const item of content) {
        if (!item || typeof item !== 'object') continue;
        const block = item as Record<string, unknown>;
        if (block.type === 'text' && typeof block.text === 'string') {
          userParts.push({ type: 'text', text: block.text });
        } else if (block.type === 'image') {
          const source = block.source as Record<string, unknown> | undefined;
          if (source?.type === 'base64' && typeof source.data === 'string') {
            const mediaType =
              typeof source.media_type === 'string'
                ? source.media_type
                : 'image/png';
            userParts.push({
              type: 'image_url',
              image_url: { url: `data:${mediaType};base64,${source.data}` },
            });
          } else if (source?.type === 'url' && typeof source.url === 'string') {
            userParts.push({
              type: 'image_url',
              image_url: { url: source.url },
            });
          }
        } else if (block.type === 'tool_result') {
          const toolUseId = String(block.tool_use_id ?? '');
          const resultContent =
            typeof block.content === 'string'
              ? block.content
              : Array.isArray(block.content)
                ? extractAnthropicTextBlocks(block.content)
                : JSON.stringify(block.content ?? '');
          toolResults.push({
            role: 'tool',
            tool_call_id: toolUseId,
            content: resultContent,
          });
        }
      }

      for (const tr of toolResults) {
        messages.push(tr);
      }

      if (userParts.length > 0) {
        const allText = userParts.every((p) => p.type === 'text');
        messages.push({
          role: 'user',
          content: allText
            ? userParts.map((p) => String(p.text)).join('\n')
            : userParts,
        });
      }
    } else if (role === 'assistant') {
      const textPieces: string[] = [];
      const toolCalls: Array<Record<string, unknown>> = [];

      for (const item of content) {
        if (!item || typeof item !== 'object') continue;
        const block = item as Record<string, unknown>;
        if (block.type === 'text' && typeof block.text === 'string') {
          textPieces.push(block.text);
        } else if (block.type === 'tool_use') {
          toolCalls.push({
            id:
              typeof block.id === 'string'
                ? block.id
                : `call_${crypto.randomBytes(6).toString('hex')}`,
            type: 'function',
            function: {
              name: String(block.name ?? ''),
              arguments:
                typeof block.input === 'string'
                  ? block.input
                  : JSON.stringify(block.input ?? {}),
            },
          });
        }
      }

      const outMsg: Record<string, unknown> = {
        role: 'assistant',
        content: textPieces.length > 0 ? textPieces.join('') : null,
      };
      if (toolCalls.length > 0) {
        outMsg.tool_calls = toolCalls;
      }
      messages.push(outMsg);
    }
  }

  const openAiReq: Record<string, unknown> = {
    model: upstreamModel,
    messages,
    stream: Boolean(body.stream),
  };

  if (body.stream) {
    openAiReq.stream_options = { include_usage: true };
  }
  if (typeof body.max_tokens === 'number') {
    openAiReq.max_tokens = body.max_tokens;
  }
  if (typeof body.temperature === 'number') {
    openAiReq.temperature = body.temperature;
  }
  if (typeof body.top_p === 'number') {
    openAiReq.top_p = body.top_p;
  }
  if (Array.isArray(body.stop_sequences) && body.stop_sequences.length > 0) {
    openAiReq.stop = body.stop_sequences;
  }

  if (Array.isArray(body.tools) && body.tools.length > 0) {
    openAiReq.tools = body.tools
      .filter((t) => t && typeof t === 'object')
      .map((t) => {
        const tool = t as Record<string, unknown>;
        return {
          type: 'function',
          function: {
            name: String(tool.name ?? ''),
            description:
              typeof tool.description === 'string' ? tool.description : '',
            parameters: tool.input_schema ?? {
              type: 'object',
              properties: {},
            },
          },
        };
      });
  }

  if (body.tool_choice && typeof body.tool_choice === 'object') {
    const tc = body.tool_choice as Record<string, unknown>;
    if (tc.type === 'auto') openAiReq.tool_choice = 'auto';
    else if (tc.type === 'any') openAiReq.tool_choice = 'required';
    else if (tc.type === 'none') openAiReq.tool_choice = 'none';
    else if (tc.type === 'tool' && typeof tc.name === 'string') {
      openAiReq.tool_choice = {
        type: 'function',
        function: { name: tc.name },
      };
    }
  }

  return openAiReq;
}

export function openAiToAnthropicResponse(
  data: Record<string, unknown>,
  requestModel: string,
): Record<string, unknown> {
  const choices = Array.isArray(data.choices) ? data.choices : [];
  const firstChoice =
    (choices[0] as Record<string, unknown> | undefined) ?? {};
  const msg =
    (firstChoice.message as Record<string, unknown> | undefined) ?? {};

  const content: Array<Record<string, unknown>> = [];

  if (typeof msg.reasoning_content === 'string' && msg.reasoning_content) {
    content.push({
      type: 'thinking',
      thinking: msg.reasoning_content,
    });
  }
  if (typeof msg.content === 'string' && msg.content) {
    content.push({
      type: 'text',
      text: msg.content,
    });
  }
  if (Array.isArray(msg.tool_calls)) {
    for (const tc of msg.tool_calls) {
      if (!tc || typeof tc !== 'object') continue;
      const call = tc as Record<string, unknown>;
      const fn = (call.function as Record<string, unknown> | undefined) ?? {};
      let parsedInput: unknown = {};
      if (typeof fn.arguments === 'string') {
        try {
          parsedInput = JSON.parse(fn.arguments);
        } catch {
          parsedInput = { raw: fn.arguments };
        }
      }
      content.push({
        type: 'tool_use',
        id:
          typeof call.id === 'string'
            ? call.id
            : `toolu_${crypto.randomBytes(6).toString('hex')}`,
        name: String(fn.name ?? ''),
        input: parsedInput,
      });
    }
  }

  if (content.length === 0) {
    content.push({ type: 'text', text: '' });
  }

  const usage = extractUsageFromPayload('openai-chat', data) ?? emptyUsage();
  const uncachedInput = Math.max(0, usage.inputTokens - usage.cacheReadTokens);

  return {
    id:
      typeof data.id === 'string'
        ? `msg_${data.id.replace(/^chatcmpl-/, '')}`
        : `msg_${crypto.randomBytes(8).toString('hex')}`,
    type: 'message',
    role: 'assistant',
    model: requestModel,
    content,
    stop_reason: mapAnthropicStopReason(firstChoice.finish_reason),
    stop_sequence: null,
    usage: {
      input_tokens: uncachedInput,
      cache_read_input_tokens: usage.cacheReadTokens,
      cache_creation_input_tokens: 0,
      output_tokens: usage.outputTokens,
    },
  };
}

export function openAiToAnthropicRequest(
  body: Record<string, unknown>,
  upstreamModel: string,
): Record<string, unknown> {
  const systemParts: string[] = [];
  const anthropicMessages: Array<Record<string, unknown>> = [];

  const pushAnthropicMessage = (
    role: 'user' | 'assistant',
    blocks: Array<Record<string, unknown>>,
    plainString?: string,
  ): void => {
    const prev = anthropicMessages[anthropicMessages.length - 1];
    if (prev && prev.role === role) {
      const prevBlocks: Array<Record<string, unknown>> = Array.isArray(
        prev.content,
      )
        ? (prev.content as Array<Record<string, unknown>>)
        : typeof prev.content === 'string' && prev.content.length > 0
          ? [{ type: 'text', text: prev.content }]
          : [];
      const nextBlocks =
        blocks.length > 0
          ? blocks
          : plainString
            ? [{ type: 'text', text: plainString }]
            : [];
      prev.content = [...prevBlocks, ...nextBlocks];
      return;
    }

    if (blocks.length > 0) {
      anthropicMessages.push({ role, content: blocks });
    } else if (plainString !== undefined) {
      anthropicMessages.push({ role, content: plainString });
    }
  };

  const rawMessages = Array.isArray(body.messages) ? body.messages : [];
  for (const rawMsg of rawMessages) {
    if (!rawMsg || typeof rawMsg !== 'object') continue;
    const msg = rawMsg as Record<string, unknown>;
    const role = String(msg.role ?? 'user');

    if (role === 'system' || role === 'developer') {
      const text = extractAnthropicTextBlocks(msg.content);
      if (text) systemParts.push(text);
      continue;
    }

    if (role === 'tool') {
      pushAnthropicMessage('user', [
        {
          type: 'tool_result',
          tool_use_id: String(msg.tool_call_id ?? ''),
          content:
            typeof msg.content === 'string'
              ? msg.content
              : JSON.stringify(msg.content ?? ''),
        },
      ]);
      continue;
    }

    if (role === 'assistant') {
      const blocks: Array<Record<string, unknown>> = [];
      if (typeof msg.content === 'string' && msg.content) {
        blocks.push({ type: 'text', text: msg.content });
      }
      if (Array.isArray(msg.tool_calls)) {
        for (const tc of msg.tool_calls) {
          if (!tc || typeof tc !== 'object') continue;
          const call = tc as Record<string, unknown>;
          const fn =
            (call.function as Record<string, unknown> | undefined) ?? {};
          let inputObj: unknown = {};
          if (typeof fn.arguments === 'string') {
            try {
              inputObj = JSON.parse(fn.arguments);
            } catch {
              inputObj = { raw: fn.arguments };
            }
          }
          blocks.push({
            type: 'tool_use',
            id:
              typeof call.id === 'string'
                ? call.id
                : `toolu_${crypto.randomBytes(6).toString('hex')}`,
            name: String(fn.name ?? ''),
            input: inputObj,
          });
        }
      }
      if (blocks.length > 0) {
        pushAnthropicMessage('assistant', blocks);
      }
      continue;
    }

    if (typeof msg.content === 'string') {
      pushAnthropicMessage('user', [], msg.content);
    } else if (Array.isArray(msg.content)) {
      const blocks: Array<Record<string, unknown>> = [];
      for (const part of msg.content) {
        if (!part || typeof part !== 'object') continue;
        const p = part as Record<string, unknown>;
        if (p.type === 'text' && typeof p.text === 'string') {
          blocks.push({ type: 'text', text: p.text });
        } else if (p.type === 'image_url') {
          const imgUrl =
            typeof p.image_url === 'string'
              ? p.image_url
              : String(
                  (p.image_url as Record<string, unknown> | undefined)?.url ??
                    '',
                );
          const dataMatch = /^data:([^;]+);base64,(.+)$/s.exec(imgUrl);
          if (dataMatch) {
            blocks.push({
              type: 'image',
              source: {
                type: 'base64',
                media_type: dataMatch[1],
                data: dataMatch[2],
              },
            });
          } else if (imgUrl) {
            blocks.push({
              type: 'image',
              source: { type: 'url', url: imgUrl },
            });
          }
        }
      }
      if (blocks.length > 0) {
        pushAnthropicMessage('user', blocks);
      }
    }
  }

  const maxTokens =
    typeof body.max_completion_tokens === 'number'
      ? body.max_completion_tokens
      : typeof body.max_tokens === 'number'
        ? body.max_tokens
        : 8192;

  const req: Record<string, unknown> = {
    model: upstreamModel,
    max_tokens: maxTokens,
    stream: Boolean(body.stream),
    messages: anthropicMessages,
  };

  if (systemParts.length > 0) {
    req.system = systemParts.join('\n\n');
  }
  if (typeof body.temperature === 'number') {
    req.temperature = body.temperature;
  }
  if (typeof body.top_p === 'number') {
    req.top_p = body.top_p;
  }
  if (typeof body.stop === 'string') {
    req.stop_sequences = [body.stop];
  } else if (Array.isArray(body.stop)) {
    req.stop_sequences = body.stop;
  }

  if (Array.isArray(body.tools) && body.tools.length > 0) {
    req.tools = body.tools
      .filter((t) => t && typeof t === 'object')
      .map((t) => {
        const tool = t as Record<string, unknown>;
        const fn =
          (tool.function as Record<string, unknown> | undefined) ?? tool;
        return {
          name: String(fn.name ?? ''),
          description:
            typeof fn.description === 'string' ? fn.description : '',
          input_schema: fn.parameters ?? { type: 'object', properties: {} },
        };
      });

    if (body.tool_choice === 'auto') {
      req.tool_choice = { type: 'auto' };
    } else if (body.tool_choice === 'required') {
      req.tool_choice = { type: 'any' };
    } else if (body.tool_choice === 'none') {
      req.tool_choice = { type: 'none' };
    } else if (body.tool_choice && typeof body.tool_choice === 'object') {
      const tc = body.tool_choice as Record<string, unknown>;
      const fn = tc.function as Record<string, unknown> | undefined;
      const fnName =
        typeof fn?.name === 'string'
          ? fn.name
          : typeof tc.name === 'string'
            ? tc.name
            : '';
      if (fnName) {
        req.tool_choice = { type: 'tool', name: fnName };
      }
    }
  }

  return req;
}

export function anthropicToOpenAiResponse(
  data: Record<string, unknown>,
  requestModel: string,
): Record<string, unknown> {
  const blocks = Array.isArray(data.content) ? data.content : [];
  const textParts: string[] = [];
  const thinkingParts: string[] = [];
  const toolCalls: Array<Record<string, unknown>> = [];

  for (const raw of blocks) {
    if (!raw || typeof raw !== 'object') continue;
    const b = raw as Record<string, unknown>;
    if (b.type === 'text' && typeof b.text === 'string') {
      textParts.push(b.text);
    } else if (b.type === 'thinking' && typeof b.thinking === 'string') {
      thinkingParts.push(b.thinking);
    } else if (b.type === 'tool_use') {
      toolCalls.push({
        id: String(b.id ?? `call_${crypto.randomBytes(6).toString('hex')}`),
        type: 'function',
        function: {
          name: String(b.name ?? ''),
          arguments:
            typeof b.input === 'string'
              ? b.input
              : JSON.stringify(b.input ?? {}),
        },
      });
    }
  }

  const message: Record<string, unknown> = {
    role: 'assistant',
    content: textParts.length > 0 ? textParts.join('') : null,
  };
  if (thinkingParts.length > 0) {
    message.reasoning_content = thinkingParts.join('');
  }
  if (toolCalls.length > 0) {
    message.tool_calls = toolCalls;
  }

  const usage = extractUsageFromPayload('anthropic', data) ?? emptyUsage();

  return {
    id:
      typeof data.id === 'string'
        ? `chatcmpl-${data.id.replace(/^msg_/, '')}`
        : `chatcmpl-${crypto.randomBytes(8).toString('hex')}`,
    object: 'chat.completion',
    created: Math.floor(Date.now() / 1000),
    model: requestModel,
    choices: [
      {
        index: 0,
        message,
        finish_reason: mapOpenAiFinishReason(data.stop_reason),
      },
    ],
    usage: {
      prompt_tokens: usage.inputTokens,
      completion_tokens: usage.outputTokens,
      total_tokens: usage.inputTokens + usage.outputTokens,
      prompt_tokens_details: {
        cached_tokens: usage.cacheReadTokens,
      },
    },
  };
}
