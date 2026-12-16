import crypto from 'node:crypto';
import { emptyUsage, extractAnthropicTextBlocks, extractUsageFromPayload } from './shared.js';

const GEMINI_SCHEMA_TYPES = new Set([
  'OBJECT', 'STRING', 'NUMBER', 'INTEGER', 'BOOLEAN', 'ARRAY', 'NULL',
]);

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return Boolean(v && typeof v === 'object' && !Array.isArray(v));
}

function parseJsonStruct(raw: unknown): Record<string, unknown> {
  if (isPlainObject(raw)) return raw;
  if (typeof raw === 'string' && raw.trim()) {
    try {
      const parsed = JSON.parse(raw) as unknown;
      return isPlainObject(parsed) ? parsed : { result: parsed };
    } catch {
      return { raw };
    }
  }
  return {};
}

export function convertGeminiSchemaToJsonSchema(schema: unknown, depth = 0): Record<string, unknown> {
  if (!isPlainObject(schema) || depth > 24) return { type: 'object', properties: {} };
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(schema)) {
    if (key === 'nullable') continue;
    if (key === 'type' && typeof value === 'string') {
      const upper = value.trim().toUpperCase();
      if (upper !== 'TYPE_UNSPECIFIED') {
        out.type = GEMINI_SCHEMA_TYPES.has(upper) ? upper.toLowerCase() : value;
      }
    } else if (key === 'properties' && isPlainObject(value)) {
      const propsOut: Record<string, unknown> = {};
      for (const [pName, pVal] of Object.entries(value)) {
        propsOut[pName] = isPlainObject(pVal) ? convertGeminiSchemaToJsonSchema(pVal, depth + 1) : pVal;
      }
      out.properties = propsOut;
    } else if (key === 'items') {
      out.items = Array.isArray(value)
        ? value.map((it) => (isPlainObject(it) ? convertGeminiSchemaToJsonSchema(it, depth + 1) : it))
        : isPlainObject(value)
          ? convertGeminiSchemaToJsonSchema(value, depth + 1)
          : value;
    } else if ((key === 'anyOf' || key === 'oneOf' || key === 'allOf') && Array.isArray(value)) {
      out[key] = value.map((it) => (isPlainObject(it) ? convertGeminiSchemaToJsonSchema(it, depth + 1) : it));
    } else if (key === 'additionalProperties' && isPlainObject(value)) {
      out.additionalProperties = convertGeminiSchemaToJsonSchema(value, depth + 1);
    } else {
      out[key] = value;
    }
  }
  if (!out.type && out.properties) out.type = 'object';
  return out;
}

function sanitizeJsonSchemaForGemini(schema: unknown, depth = 0): Record<string, unknown> {
  if (!isPlainObject(schema) || depth > 24) return { type: 'object', properties: {} };
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(schema)) {
    if (key === '$schema' || key === 'strict' || key === 'additionalProperties') continue;
    if (key === 'type' && Array.isArray(value)) {
      const nonNull = value.find((t) => typeof t === 'string' && t !== 'null');
      if (typeof nonNull === 'string') out.type = nonNull;
      if (value.includes('null')) out.nullable = true;
    } else if (key === 'properties' && isPlainObject(value)) {
      const propsOut: Record<string, unknown> = {};
      for (const [pName, pVal] of Object.entries(value)) {
        propsOut[pName] = isPlainObject(pVal) ? sanitizeJsonSchemaForGemini(pVal, depth + 1) : pVal;
      }
      out.properties = propsOut;
    } else if (key === 'items' && isPlainObject(value)) {
      out.items = sanitizeJsonSchemaForGemini(value, depth + 1);
    } else if ((key === 'anyOf' || key === 'oneOf' || key === 'allOf') && Array.isArray(value)) {
      out[key] = value.map((it) => (isPlainObject(it) ? sanitizeJsonSchemaForGemini(it, depth + 1) : it));
    } else {
      out[key] = value;
    }
  }
  if (!out.type && out.properties) out.type = 'object';
  return out;
}

function extractGeminiSystemText(sys: unknown): string {
  if (typeof sys === 'string') return sys;
  if (Array.isArray(sys)) {
    return sys
      .map((p) => (typeof p === 'string' ? p : isPlainObject(p) && typeof p.text === 'string' ? p.text : ''))
      .filter(Boolean)
      .join('\n');
  }
  if (isPlainObject(sys)) {
    if (typeof sys.text === 'string') return sys.text;
    if (Array.isArray(sys.parts)) return extractGeminiSystemText(sys.parts);
  }
  return '';
}

export function mapOpenAiFinishReasonToGemini(reason: unknown): 'STOP' | 'MAX_TOKENS' | 'SAFETY' {
  if (reason === 'length' || reason === 'max_tokens') return 'MAX_TOKENS';
  if (reason === 'content_filter') return 'SAFETY';
  return 'STOP';
}

export function mapGeminiFinishReasonToOpenAi(reason: unknown, hasToolCalls = false): string {
  if (hasToolCalls) return 'tool_calls';
  const upper = typeof reason === 'string' ? reason.trim().toUpperCase() : '';
  if (upper === 'MAX_TOKENS') return 'length';
  if (
    upper === 'SAFETY' || upper === 'RECITATION' || upper === 'BLOCKLIST' ||
    upper === 'PROHIBITED_CONTENT' || upper === 'SPII' || upper === 'IMAGE_SAFETY'
  ) {
    return 'content_filter';
  }
  return 'stop';
}

export function geminiRequestToOpenAIChat(
  body: Record<string, unknown>,
  upstreamModel: string,
): Record<string, unknown> {
  const messages: Array<Record<string, unknown>> = [];
  const rawSystem = body.systemInstruction ?? body.system_instruction;
  if (rawSystem !== undefined) {
    const sysText = extractGeminiSystemText(rawSystem);
    if (sysText) messages.push({ role: 'system', content: sysText });
  }

  const pendingCallIdsByName = new Map<string, string[]>();
  const rawContents = Array.isArray(body.contents) ? body.contents : [];

  for (const rawContent of rawContents) {
    if (!isPlainObject(rawContent)) continue;
    const rawRole = typeof rawContent.role === 'string' ? rawContent.role : 'user';
    const isModel = rawRole === 'model' || rawRole === 'assistant';
    const parts = Array.isArray(rawContent.parts) ? rawContent.parts : [];

    if (isModel) {
      const textPieces: string[] = [];
      const thoughtPieces: string[] = [];
      const toolCalls: Array<Record<string, unknown>> = [];

      for (const part of parts) {
        if (!isPlainObject(part)) continue;
        if (part.thought === true && typeof part.text === 'string') thoughtPieces.push(part.text);
        else if (typeof part.text === 'string') textPieces.push(part.text);

        const fc = part.functionCall ?? part.function_call;
        if (isPlainObject(fc)) {
          const fnName = String(fc.name ?? '');
          const callId =
            typeof fc.id === 'string' && fc.id.trim()
              ? fc.id.trim()
              : `call_${crypto.randomBytes(6).toString('hex')}`;
          const queue = pendingCallIdsByName.get(fnName) ?? [];
          queue.push(callId);
          pendingCallIdsByName.set(fnName, queue);
          toolCalls.push({
            id: callId,
            type: 'function',
            function: {
              name: fnName,
              arguments: typeof fc.args === 'string' ? fc.args : JSON.stringify(fc.args ?? {}),
            },
          });
        }
      }

      const outMsg: Record<string, unknown> = {
        role: 'assistant',
        content: textPieces.length > 0 ? textPieces.join('') : toolCalls.length > 0 ? null : '',
      };
      if (thoughtPieces.length > 0) outMsg.reasoning_content = thoughtPieces.join('');
      if (toolCalls.length > 0) outMsg.tool_calls = toolCalls;
      messages.push(outMsg);
      continue;
    }

    const userParts: Array<Record<string, unknown>> = [];
    const toolResults: Array<Record<string, unknown>> = [];

    for (const rawPart of parts) {
      if (typeof rawPart === 'string') {
        userParts.push({ type: 'text', text: rawPart });
        continue;
      }
      if (!isPlainObject(rawPart)) continue;
      if (typeof rawPart.text === 'string') userParts.push({ type: 'text', text: rawPart.text });

      const inlineData = rawPart.inlineData ?? rawPart.inline_data;
      if (isPlainObject(inlineData) && typeof inlineData.data === 'string') {
        const mimeType =
          typeof inlineData.mimeType === 'string'
            ? inlineData.mimeType
            : typeof inlineData.mime_type === 'string'
              ? inlineData.mime_type
              : 'image/png';
        userParts.push({
          type: 'image_url',
          image_url: { url: `data:${mimeType};base64,${inlineData.data}` },
        });
      }

      const fileData = rawPart.fileData ?? rawPart.file_data;
      if (isPlainObject(fileData)) {
        const fileUri = String(fileData.fileUri ?? fileData.file_uri ?? '');
        if (/^(?:https?:|data:)/i.test(fileUri)) {
          userParts.push({ type: 'image_url', image_url: { url: fileUri } });
        }
      }

      const fr = rawPart.functionResponse ?? rawPart.function_response;
      if (isPlainObject(fr)) {
        const fnName = String(fr.name ?? '');
        const explicitId = typeof fr.id === 'string' && fr.id.trim() ? fr.id.trim() : '';
        const queue = pendingCallIdsByName.get(fnName);
        const callId =
          explicitId ||
          (queue && queue.length > 0 ? queue.shift()! : `call_${fnName || crypto.randomBytes(4).toString('hex')}`);
        toolResults.push({
          role: 'tool',
          tool_call_id: callId,
          content: typeof fr.response === 'string' ? fr.response : JSON.stringify(fr.response ?? {}),
        });
      }
    }

    messages.push(...toolResults);
    if (userParts.length > 0) {
      const allText = userParts.every((p) => p.type === 'text');
      messages.push({
        role: 'user',
        content: allText ? userParts.map((p) => String(p.text)).join('\n') : userParts,
      });
    }
  }

  const isStream = Boolean(body.stream);
  const openAiReq: Record<string, unknown> = { model: upstreamModel, messages, stream: isStream };
  if (isStream) openAiReq.stream_options = { include_usage: true };

  const genCfg = body.generationConfig ?? body.generation_config;
  if (isPlainObject(genCfg)) {
    if (typeof genCfg.temperature === 'number') openAiReq.temperature = genCfg.temperature;
    const topP = genCfg.topP ?? genCfg.top_p;
    if (typeof topP === 'number') openAiReq.top_p = topP;
    const maxOut = genCfg.maxOutputTokens ?? genCfg.max_output_tokens;
    if (typeof maxOut === 'number') openAiReq.max_tokens = maxOut;
    const stopSeqs = genCfg.stopSequences ?? genCfg.stop_sequences;
    if (Array.isArray(stopSeqs) && stopSeqs.length > 0) openAiReq.stop = stopSeqs;
    if ((genCfg.responseMimeType ?? genCfg.response_mime_type) === 'application/json') {
      openAiReq.response_format = { type: 'json_object' };
    }
    const thCfg = genCfg.thinkingConfig ?? genCfg.thinking_config;
    if (isPlainObject(thCfg)) {
      const budget = thCfg.thinkingBudget ?? thCfg.thinking_budget;
      if (typeof budget === 'number' && Number.isFinite(budget) && budget > 0) {
        openAiReq.thinking = { type: 'enabled', budget_tokens: Math.ceil(budget) };
      }
    }
  }
  if (openAiReq.max_tokens === undefined && typeof body.max_tokens === 'number') {
    openAiReq.max_tokens = body.max_tokens;
  }

  if (Array.isArray(body.tools) && body.tools.length > 0) {
    const openAiTools: Array<Record<string, unknown>> = [];
    for (const group of body.tools) {
      if (!isPlainObject(group)) continue;
      const decls = group.functionDeclarations ?? group.function_declarations;
      if (!Array.isArray(decls)) continue;
      for (const decl of decls) {
        if (!isPlainObject(decl)) continue;
        const rawParams = decl.parameters ?? decl.parametersJsonSchema;
        openAiTools.push({
          type: 'function',
          function: {
            name: String(decl.name ?? ''),
            description: typeof decl.description === 'string' ? decl.description : '',
            parameters: rawParams ? convertGeminiSchemaToJsonSchema(rawParams) : { type: 'object', properties: {} },
          },
        });
      }
    }
    if (openAiTools.length > 0) openAiReq.tools = openAiTools;
  }

  const toolCfg = body.toolConfig ?? body.tool_config;
  const fnCallCfg = isPlainObject(toolCfg)
    ? (toolCfg.functionCallingConfig ?? toolCfg.function_calling_config)
    : undefined;
  if (isPlainObject(fnCallCfg)) {
    const mode = typeof fnCallCfg.mode === 'string' ? fnCallCfg.mode.trim().toUpperCase() : '';
    const allowed = fnCallCfg.allowedFunctionNames ?? fnCallCfg.allowed_function_names;
    if (mode === 'AUTO') openAiReq.tool_choice = 'auto';
    else if (mode === 'NONE') openAiReq.tool_choice = 'none';
    else if (mode === 'ANY') {
      openAiReq.tool_choice =
        Array.isArray(allowed) && allowed.length === 1 && typeof allowed[0] === 'string'
          ? { type: 'function', function: { name: allowed[0] } }
          : 'required';
    }
  }

  return openAiReq;
}

export function openAIChatRequestToGemini(body: Record<string, unknown>): Record<string, unknown> {
  const systemParts: string[] = [];
  const contents: Array<{ role: 'user' | 'model'; parts: Array<Record<string, unknown>> }> = [];
  const callIdToName = new Map<string, string>();

  const pushTurn = (role: 'user' | 'model', parts: Array<Record<string, unknown>>): void => {
    if (parts.length === 0) return;
    const prev = contents[contents.length - 1];
    if (prev && prev.role === role) prev.parts.push(...parts);
    else contents.push({ role, parts });
  };

  const rawMessages = Array.isArray(body.messages) ? body.messages : [];
  for (const rawMsg of rawMessages) {
    if (!isPlainObject(rawMsg)) continue;
    const role = String(rawMsg.role ?? 'user');

    if (role === 'system' || role === 'developer') {
      const text = extractAnthropicTextBlocks(rawMsg.content);
      if (text) systemParts.push(text);
      continue;
    }

    if (role === 'assistant') {
      const parts: Array<Record<string, unknown>> = [];
      if (typeof rawMsg.reasoning_content === 'string' && rawMsg.reasoning_content.length > 0) {
        parts.push({ text: rawMsg.reasoning_content, thought: true });
      }
      if (typeof rawMsg.content === 'string' && rawMsg.content.length > 0) {
        parts.push({ text: rawMsg.content });
      } else if (Array.isArray(rawMsg.content)) {
        for (const item of rawMsg.content) {
          if (typeof item === 'string' && item) parts.push({ text: item });
          else if (isPlainObject(item) && typeof item.text === 'string' && item.text) {
            parts.push({ text: item.text });
          }
        }
      }
      if (Array.isArray(rawMsg.tool_calls)) {
        for (const tc of rawMsg.tool_calls) {
          if (!isPlainObject(tc)) continue;
          const fn = isPlainObject(tc.function) ? tc.function : {};
          const fnName = String(fn.name ?? '');
          if (typeof tc.id === 'string' && tc.id && fnName) callIdToName.set(tc.id, fnName);
          parts.push({ functionCall: { name: fnName, args: parseJsonStruct(fn.arguments) } });
        }
      }
      pushTurn('model', parts);
      continue;
    }

    if (role === 'tool') {
      const callId = String(rawMsg.tool_call_id ?? '');
      const fnName =
        (typeof rawMsg.name === 'string' && rawMsg.name.trim()) || callIdToName.get(callId) || 'tool';
      let responseStruct: Record<string, unknown> = { result: '' };
      if (isPlainObject(rawMsg.content)) {
        responseStruct = rawMsg.content;
      } else if (typeof rawMsg.content === 'string') {
        try {
          const parsed = JSON.parse(rawMsg.content) as unknown;
          responseStruct = isPlainObject(parsed) ? parsed : { result: parsed };
        } catch {
          responseStruct = { result: rawMsg.content };
        }
      } else if (rawMsg.content !== undefined && rawMsg.content !== null) {
        responseStruct = { result: rawMsg.content };
      }
      pushTurn('user', [{ functionResponse: { name: fnName, response: responseStruct } }]);
      continue;
    }

    const userParts: Array<Record<string, unknown>> = [];
    if (typeof rawMsg.content === 'string') {
      userParts.push({ text: rawMsg.content });
    } else if (Array.isArray(rawMsg.content)) {
      for (const rawPart of rawMsg.content) {
        if (typeof rawPart === 'string') {
          userParts.push({ text: rawPart });
        } else if (isPlainObject(rawPart)) {
          if (rawPart.type === 'text' && typeof rawPart.text === 'string') {
            userParts.push({ text: rawPart.text });
          } else if (rawPart.type === 'image_url') {
            const imgUrl =
              typeof rawPart.image_url === 'string'
                ? rawPart.image_url
                : isPlainObject(rawPart.image_url)
                  ? String(rawPart.image_url.url ?? '')
                  : '';
            const dataMatch = /^data:([^;]+);base64,(.+)$/s.exec(imgUrl);
            if (dataMatch) {
              userParts.push({ inlineData: { mimeType: dataMatch[1], data: dataMatch[2] } });
            } else if (imgUrl) {
              userParts.push({ fileData: { mimeType: 'image/jpeg', fileUri: imgUrl } });
            }
          }
        }
      }
    }
    pushTurn('user', userParts);
  }

  if (contents.length === 0) contents.push({ role: 'user', parts: [{ text: '' }] });

  const geminiReq: Record<string, unknown> = { contents };
  if (systemParts.length > 0) {
    geminiReq.systemInstruction = { parts: [{ text: systemParts.join('\n\n') }] };
  }

  const generationConfig: Record<string, unknown> = {};
  if (typeof body.temperature === 'number') generationConfig.temperature = body.temperature;
  if (typeof body.top_p === 'number') generationConfig.topP = body.top_p;
  const maxOut =
    typeof body.max_completion_tokens === 'number'
      ? body.max_completion_tokens
      : typeof body.max_tokens === 'number'
        ? body.max_tokens
        : undefined;
  if (maxOut !== undefined) generationConfig.maxOutputTokens = maxOut;
  if (typeof body.stop === 'string') generationConfig.stopSequences = [body.stop];
  else if (Array.isArray(body.stop) && body.stop.length > 0) generationConfig.stopSequences = body.stop;

  if (isPlainObject(body.response_format)) {
    const rf = body.response_format;
    if (rf.type === 'json_object' || rf.type === 'json_schema') {
      generationConfig.responseMimeType = 'application/json';
      if (isPlainObject(rf.json_schema) && isPlainObject(rf.json_schema.schema)) {
        generationConfig.responseSchema = sanitizeJsonSchemaForGemini(rf.json_schema.schema);
      }
    }
  }
  if (
    isPlainObject(body.thinking) &&
    body.thinking.type === 'enabled' &&
    typeof body.thinking.budget_tokens === 'number' &&
    body.thinking.budget_tokens > 0
  ) {
    generationConfig.thinkingConfig = { thinkingBudget: Math.ceil(body.thinking.budget_tokens) };
  }
  if (Object.keys(generationConfig).length > 0) geminiReq.generationConfig = generationConfig;

  if (Array.isArray(body.tools) && body.tools.length > 0) {
    const declarations = body.tools
      .filter(isPlainObject)
      .map((tool) => {
        const fn = isPlainObject(tool.function) ? tool.function : tool;
        return {
          name: String(fn.name ?? ''),
          description: typeof fn.description === 'string' ? fn.description : '',
          parameters: sanitizeJsonSchemaForGemini(fn.parameters ?? { type: 'object', properties: {} }),
        };
      })
      .filter((d) => d.name.length > 0);
    if (declarations.length > 0) geminiReq.tools = [{ functionDeclarations: declarations }];

    if (body.tool_choice === 'auto') geminiReq.toolConfig = { functionCallingConfig: { mode: 'AUTO' } };
    else if (body.tool_choice === 'none') geminiReq.toolConfig = { functionCallingConfig: { mode: 'NONE' } };
    else if (body.tool_choice === 'required') geminiReq.toolConfig = { functionCallingConfig: { mode: 'ANY' } };
    else if (isPlainObject(body.tool_choice)) {
      const tc = body.tool_choice;
      const fn = isPlainObject(tc.function) ? tc.function : undefined;
      const fnName = typeof fn?.name === 'string' ? fn.name : typeof tc.name === 'string' ? tc.name : '';
      if (fnName) {
        geminiReq.toolConfig = { functionCallingConfig: { mode: 'ANY', allowedFunctionNames: [fnName] } };
      }
    }
  }

  return geminiReq;
}

export function sanitizeGeminiPassthroughRequest(body: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...body };
  const injectedMax = typeof out.max_tokens === 'number' ? out.max_tokens : undefined;
  delete out.model;
  delete out.stream;
  delete out.max_tokens;
  delete out.max_completion_tokens;
  delete out.max_output_tokens;
  delete out.stream_options;
  if (injectedMax !== undefined) {
    const existingGen = isPlainObject(out.generationConfig) ? out.generationConfig : {};
    if (existingGen.maxOutputTokens === undefined) {
      out.generationConfig = { ...existingGen, maxOutputTokens: injectedMax };
    }
  }
  return out;
}

export function openAIChatResponseToGemini(
  openAiPayload: Record<string, unknown>,
  model: string,
): Record<string, unknown> {
  const choices = Array.isArray(openAiPayload.choices) ? openAiPayload.choices : [];
  const firstChoice = isPlainObject(choices[0]) ? choices[0] : {};
  const msg = isPlainObject(firstChoice.message) ? firstChoice.message : {};
  const parts: Array<Record<string, unknown>> = [];

  if (typeof msg.reasoning_content === 'string' && msg.reasoning_content) {
    parts.push({ text: msg.reasoning_content, thought: true });
  }
  if (typeof msg.content === 'string' && msg.content) {
    parts.push({ text: msg.content });
  } else if (Array.isArray(msg.content)) {
    for (const item of msg.content) {
      if (typeof item === 'string' && item) parts.push({ text: item });
      else if (isPlainObject(item) && typeof item.text === 'string' && item.text) parts.push({ text: item.text });
    }
  }
  if (Array.isArray(msg.tool_calls)) {
    for (const call of msg.tool_calls) {
      if (!isPlainObject(call)) continue;
      const fn = isPlainObject(call.function) ? call.function : {};
      parts.push({ functionCall: { name: String(fn.name ?? ''), args: parseJsonStruct(fn.arguments) } });
    }
  }
  if (parts.length === 0) parts.push({ text: '' });

  const usage = extractUsageFromPayload('openai-chat', openAiPayload) ?? emptyUsage();
  const thoughtsTokens = usage.reasoningTokens ?? 0;
  const usageMetadata: Record<string, unknown> = {
    promptTokenCount: usage.inputTokens,
    candidatesTokenCount: Math.max(0, usage.outputTokens - thoughtsTokens),
    totalTokenCount: usage.inputTokens + usage.outputTokens,
  };
  if (usage.cacheReadTokens > 0) usageMetadata.cachedContentTokenCount = usage.cacheReadTokens;
  if (thoughtsTokens > 0) usageMetadata.thoughtsTokenCount = thoughtsTokens;

  return {
    candidates: [
      {
        index: 0,
        content: { role: 'model', parts },
        finishReason: mapOpenAiFinishReasonToGemini(firstChoice.finish_reason),
      },
    ],
    usageMetadata,
    modelVersion: model,
  };
}

export function geminiResponseToOpenAIChat(
  geminiPayload: Record<string, unknown>,
  model: string,
): Record<string, unknown> {
  const candidates = Array.isArray(geminiPayload.candidates) ? geminiPayload.candidates : [];
  const first = isPlainObject(candidates[0]) ? candidates[0] : {};
  const contentObj = isPlainObject(first.content) ? first.content : {};
  const parts = Array.isArray(contentObj.parts) ? contentObj.parts : [];

  const textPieces: string[] = [];
  const thoughtPieces: string[] = [];
  const toolCalls: Array<Record<string, unknown>> = [];

  for (const part of parts) {
    if (!isPlainObject(part)) continue;
    if (part.thought === true && typeof part.text === 'string') thoughtPieces.push(part.text);
    else if (typeof part.text === 'string') textPieces.push(part.text);

    const fc = part.functionCall ?? part.function_call;
    if (isPlainObject(fc)) {
      const callId =
        typeof fc.id === 'string' && fc.id.trim() ? fc.id.trim() : `call_${crypto.randomBytes(6).toString('hex')}`;
      toolCalls.push({
        id: callId,
        type: 'function',
        function: {
          name: String(fc.name ?? ''),
          arguments: typeof fc.args === 'string' ? fc.args : JSON.stringify(fc.args ?? {}),
        },
      });
    }
  }

  const message: Record<string, unknown> = {
    role: 'assistant',
    content: textPieces.length > 0 ? textPieces.join('') : toolCalls.length > 0 ? null : '',
  };
  if (thoughtPieces.length > 0) message.reasoning_content = thoughtPieces.join('');
  if (toolCalls.length > 0) message.tool_calls = toolCalls;

  const usage = extractUsageFromPayload('gemini', geminiPayload) ?? emptyUsage();
  const usageObj: Record<string, unknown> = {
    prompt_tokens: usage.inputTokens,
    completion_tokens: usage.outputTokens,
    total_tokens: usage.inputTokens + usage.outputTokens,
    prompt_tokens_details: { cached_tokens: usage.cacheReadTokens },
  };
  if (usage.reasoningTokens && usage.reasoningTokens > 0) {
    usageObj.completion_tokens_details = { reasoning_tokens: usage.reasoningTokens };
  }

  return {
    id:
      typeof geminiPayload.responseId === 'string'
        ? `chatcmpl-${geminiPayload.responseId}`
        : `chatcmpl-${crypto.randomBytes(8).toString('hex')}`,
    object: 'chat.completion',
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{ index: 0, message, finish_reason: mapGeminiFinishReasonToOpenAi(first.finishReason, toolCalls.length > 0) }],
    usage: usageObj,
  };
}
