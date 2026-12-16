import crypto from 'node:crypto';
import { emptyUsage, extractUsageFromPayload } from './shared.js';

export function responsesToChatRequest(
  body: Record<string, unknown>,
  upstreamModel: string,
): Record<string, unknown> {
  const messages: Array<Record<string, unknown>> = [];

  if (typeof body.instructions === 'string' && body.instructions.trim()) {
    messages.push({ role: 'system', content: body.instructions });
  }

  const pushAssistantToolCall = (callItem: Record<string, unknown>): void => {
    const callId =
      typeof callItem.call_id === 'string'
        ? callItem.call_id
        : typeof callItem.id === 'string'
          ? callItem.id
          : `call_${crypto.randomBytes(6).toString('hex')}`;
    const toolCall = {
      id: callId,
      type: 'function',
      function: {
        name: String(callItem.name ?? ''),
        arguments:
          typeof callItem.arguments === 'string'
            ? callItem.arguments
            : JSON.stringify(callItem.arguments ?? {}),
      },
    };
    const prev = messages[messages.length - 1];
    if (prev && prev.role === 'assistant' && Array.isArray(prev.tool_calls)) {
      (prev.tool_calls as Array<unknown>).push(toolCall);
    } else if (prev && prev.role === 'assistant' && !prev.tool_calls) {
      prev.tool_calls = [toolCall];
    } else {
      messages.push({
        role: 'assistant',
        content: null,
        tool_calls: [toolCall],
      });
    }
  };

  const input = body.input;
  if (typeof input === 'string') {
    messages.push({ role: 'user', content: input });
  } else if (Array.isArray(input)) {
    for (const item of input) {
      if (typeof item === 'string') {
        messages.push({ role: 'user', content: item });
      } else if (item && typeof item === 'object') {
        const obj = item as Record<string, unknown>;
        const itemType = typeof obj.type === 'string' ? obj.type : '';

        if (itemType === 'function_call') {
          pushAssistantToolCall(obj);
          continue;
        }

        if (itemType === 'function_call_output') {
          messages.push({
            role: 'tool',
            tool_call_id: String(obj.call_id ?? obj.id ?? ''),
            content:
              typeof obj.output === 'string'
                ? obj.output
                : JSON.stringify(obj.output ?? ''),
          });
          continue;
        }

        const role = typeof obj.role === 'string' ? obj.role : 'user';
        if (typeof obj.content === 'string') {
          messages.push({ role, content: obj.content });
        } else if (Array.isArray(obj.content)) {
          const parts: Array<Record<string, unknown>> = [];
          let hasImage = false;
          for (const part of obj.content) {
            if (typeof part === 'string') {
              parts.push({ type: 'text', text: part });
              continue;
            }
            if (!part || typeof part !== 'object') continue;
            const p = part as Record<string, unknown>;
            if (p.type === 'input_image' || p.type === 'image_url') {
              const imgUrl =
                typeof p.image_url === 'string'
                  ? p.image_url
                  : typeof (p.image_url as Record<string, unknown> | undefined)
                        ?.url === 'string'
                    ? String((p.image_url as Record<string, unknown>).url)
                    : typeof p.url === 'string'
                      ? p.url
                      : '';
              if (imgUrl) {
                hasImage = true;
                parts.push({ type: 'image_url', image_url: { url: imgUrl } });
              }
            } else if (typeof p.text === 'string' && p.text) {
              parts.push({ type: 'text', text: p.text });
            }
          }
          if (hasImage) {
            messages.push({ role, content: parts });
          } else {
            const text = parts
              .map((p) => (typeof p.text === 'string' ? p.text : ''))
              .filter(Boolean)
              .join('\n');
            if (text) messages.push({ role, content: text });
          }
        }
      }
    }
  }

  const req: Record<string, unknown> = {
    model: upstreamModel,
    messages,
    stream: Boolean(body.stream),
  };

  if (body.stream) {
    req.stream_options = { include_usage: true };
  }
  if (typeof body.max_output_tokens === 'number') {
    req.max_tokens = body.max_output_tokens;
  }
  if (typeof body.temperature === 'number') {
    req.temperature = body.temperature;
  }
  if (typeof body.top_p === 'number') {
    req.top_p = body.top_p;
  }
  if (Array.isArray(body.tools) && body.tools.length > 0) {
    req.tools = body.tools.map((t) => {
      const tool = t as Record<string, unknown>;
      if (tool.type === 'function' && tool.function) return tool;
      return {
        type: 'function',
        function: {
          name: String(tool.name ?? ''),
          description:
            typeof tool.description === 'string' ? tool.description : '',
          parameters: tool.parameters ?? { type: 'object', properties: {} },
        },
      };
    });
  }

  if (
    body.tool_choice === 'auto' ||
    body.tool_choice === 'none' ||
    body.tool_choice === 'required'
  ) {
    req.tool_choice = body.tool_choice;
  } else if (body.tool_choice && typeof body.tool_choice === 'object') {
    const tc = body.tool_choice as Record<string, unknown>;
    if (tc.type === 'function' && typeof tc.name === 'string') {
      req.tool_choice = {
        type: 'function',
        function: { name: tc.name },
      };
    } else if (tc.type === 'function' && tc.function) {
      req.tool_choice = tc;
    }
  }

  return req;
}

export function chatToResponsesResponse(
  data: Record<string, unknown>,
  requestModel: string,
): Record<string, unknown> {
  const choices = Array.isArray(data.choices) ? data.choices : [];
  const first = (choices[0] as Record<string, unknown> | undefined) ?? {};
  const msg = (first.message as Record<string, unknown> | undefined) ?? {};
  const text = typeof msg.content === 'string' ? msg.content : '';
  const reasoning =
    typeof msg.reasoning_content === 'string' ? msg.reasoning_content : '';
  const toolCalls = Array.isArray(msg.tool_calls) ? msg.tool_calls : [];
  const usage = extractUsageFromPayload('openai-chat', data) ?? emptyUsage();
  const respId = `resp_${crypto.randomBytes(8).toString('hex')}`;

  const output: Array<Record<string, unknown>> = [];

  if (reasoning) {
    output.push({
      id: `rs_${crypto.randomBytes(8).toString('hex')}`,
      type: 'reasoning',
      status: 'completed',
      summary: [{ type: 'summary_text', text: reasoning }],
    });
  }

  if (text || toolCalls.length === 0) {
    output.push({
      id: `msg_${crypto.randomBytes(8).toString('hex')}`,
      type: 'message',
      status: 'completed',
      role: 'assistant',
      content: [
        {
          type: 'output_text',
          text,
          annotations: [],
        },
      ],
    });
  }

  for (const rawTc of toolCalls) {
    if (!rawTc || typeof rawTc !== 'object') continue;
    const call = rawTc as Record<string, unknown>;
    const fn = (call.function as Record<string, unknown> | undefined) ?? {};
    const callId =
      typeof call.id === 'string'
        ? call.id
        : `call_${crypto.randomBytes(6).toString('hex')}`;
    output.push({
      id: `fc_${crypto.randomBytes(8).toString('hex')}`,
      type: 'function_call',
      status: 'completed',
      call_id: callId,
      name: String(fn.name ?? ''),
      arguments:
        typeof fn.arguments === 'string'
          ? fn.arguments
          : JSON.stringify(fn.arguments ?? {}),
    });
  }

  return {
    id: respId,
    object: 'response',
    created_at: Math.floor(Date.now() / 1000),
    status: 'completed',
    model: requestModel,
    output,
    output_text: text,
    usage: {
      input_tokens: usage.inputTokens,
      input_tokens_details: { cached_tokens: usage.cacheReadTokens },
      output_tokens: usage.outputTokens,
      total_tokens: usage.inputTokens + usage.outputTokens,
    },
  };
}
