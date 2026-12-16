import crypto from 'node:crypto';
import type { ChannelProtocol } from './presets.js';

export interface AffinityFingerprints {
  sessionKey: string;
  prefixGroupKey: string; // empty string '' when shared prefix < 1024 chars
}

interface ToolsDigestInfo {
  digest: string;
  approxChars: number;
}

const SHARED_PREFIX_MIN_CHARS = 1024;
const MAX_SYSTEM_PREFIX_CHARS = 1600;
const MAX_USER_PREFIX_CHARS = 600;
const MAX_TOOLS_INSPECTED = 256;
const MAX_PROPS_PER_TOOL = 24;
const MAX_TOTAL_SCHEMA_PROPS = 1024;

const EXPLICIT_SESSION_HEADERS = [
  'x-opencode-session',
  'x-session-id',
  'anthropic-session-id',
  'x-conversation-id',
  'openai-conversation-id',
  'session_id',
  'x-flash-session',
] as const;

const SESSION_MARKER_RE =
  /(?:^|[_:\-/])(?:session|sess|conv|conversation|thread|chat)[_:-][A-Za-z0-9_-]{6,}/i;
const UUID_MARKER_RE =
  /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

function stringifyContentPrefix(content: unknown, maxLen: number): string {
  if (typeof content === 'string') {
    return content.slice(0, maxLen);
  }
  if (Array.isArray(content)) {
    const parts: string[] = [];
    let len = 0;
    for (const item of content) {
      if (len >= maxLen) break;
      if (typeof item === 'string') {
        parts.push(item);
        len += item.length;
      } else if (item && typeof item === 'object') {
        const obj = item as Record<string, unknown>;
        if (typeof obj.text === 'string') {
          parts.push(obj.text);
          len += obj.text.length;
        } else if (typeof obj.content === 'string') {
          parts.push(obj.content);
          len += obj.content.length;
        }
      }
    }
    return parts.join('\n').slice(0, maxLen);
  }
  return '';
}

function measureContentLength(content: unknown, cap: number): number {
  if (typeof content === 'string') {
    return Math.min(content.length, cap);
  }
  if (Array.isArray(content)) {
    let total = 0;
    for (const item of content) {
      if (total >= cap) return cap;
      if (typeof item === 'string') {
        total += item.length;
      } else if (item && typeof item === 'object') {
        const obj = item as Record<string, unknown>;
        if (typeof obj.text === 'string') {
          total += obj.text.length;
        } else if (typeof obj.content === 'string') {
          total += obj.content.length;
        }
      }
    }
    return Math.min(total, cap);
  }
  return 0;
}

function hashText(input: string): string {
  return crypto.createHash('sha256').update(input, 'utf8').digest('hex').slice(0, 24);
}

/**
 * Checks whether `metadata.user_id` already encodes a per-session identifier
 * (e.g. Claude Code's `user_..._session_<uuid>` or an embedded UUID) rather
 * than a coarse account/user ID shared across parallel IDE workspaces.
 */
function looksSessionScopedUserId(uid: string): boolean {
  return SESSION_MARKER_RE.test(uid) || UUID_MARKER_RE.test(uid);
}

function inspectToolSchemaBounded(
  schema: unknown,
  parts: string[],
  budget: { remaining: number },
  perToolPropCap: number,
): number {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) {
    return 0;
  }

  const obj = schema as Record<string, unknown>;
  let approxChars = 16;

  if (typeof obj.type === 'string') {
    parts.push(`t:${obj.type}`);
    approxChars += obj.type.length + 10;
  }

  if (Array.isArray(obj.required)) {
    const req = obj.required;
    const reqLimit = Math.min(req.length, 16);
    let reqSummary = 'r:';
    for (let i = 0; i < reqLimit; i++) {
      const r = req[i];
      if (typeof r === 'string') {
        reqSummary += i === 0 ? r : `,${r}`;
        approxChars += r.length + 3;
      }
    }
    if (req.length > reqLimit) {
      reqSummary += `+${req.length - reqLimit}`;
      approxChars += (req.length - reqLimit) * 8;
    }
    parts.push(reqSummary);
  }

  const props = obj.properties;
  if (props && typeof props === 'object' && !Array.isArray(props)) {
    const propMap = props as Record<string, unknown>;
    let toolProps = 0;
    let propSummary = 'p:';
    for (const propKey in propMap) {
      if (!Object.prototype.hasOwnProperty.call(propMap, propKey)) continue;
      if (toolProps >= perToolPropCap || budget.remaining <= 0) {
        propSummary += '+';
        approxChars += 48;
        break;
      }
      toolProps += 1;
      budget.remaining -= 1;

      const pv = propMap[propKey];
      let propType = '';
      if (pv && typeof pv === 'object' && !Array.isArray(pv)) {
        const pObj = pv as Record<string, unknown>;
        if (typeof pObj.type === 'string') propType = pObj.type;
        if (typeof pObj.description === 'string') {
          approxChars += pObj.description.length + 18;
        }
        if (Array.isArray(pObj.enum)) {
          propType += `[${pObj.enum.length}]`;
          approxChars += pObj.enum.length * 8;
        }
      }
      propSummary += toolProps === 1 ? `${propKey}:${propType}` : `,${propKey}:${propType}`;
      approxChars += propKey.length + propType.length + 20;
    }
    if (toolProps > 0) {
      parts.push(propSummary);
    }
  }

  if (obj.items && typeof obj.items === 'object' && !Array.isArray(obj.items)) {
    const itemType = (obj.items as Record<string, unknown>).type;
    if (typeof itemType === 'string') {
      parts.push(`i:${itemType}`);
      approxChars += itemType.length + 14;
    }
  }

  const unionArr = Array.isArray(obj.anyOf)
    ? obj.anyOf
    : Array.isArray(obj.oneOf)
      ? obj.oneOf
      : Array.isArray(obj.allOf)
        ? obj.allOf
        : null;
  if (unionArr) {
    parts.push(`u:${unionArr.length}`);
    approxChars += unionArr.length * 24;
  }

  return approxChars;
}

function extractToolsDigest(tools: unknown): ToolsDigestInfo {
  if (!Array.isArray(tools) || tools.length === 0) {
    return { digest: '', approxChars: 0 };
  }

  const parts: string[] = [`n=${tools.length}`];
  let approxChars = 2; // []
  const inspectCount = Math.min(tools.length, MAX_TOOLS_INSPECTED);
  const budget = { remaining: MAX_TOTAL_SCHEMA_PROPS };
  const perToolPropCap = Math.min(
    MAX_PROPS_PER_TOOL,
    Math.max(4, Math.floor(MAX_TOTAL_SCHEMA_PROPS / inspectCount)),
  );

  for (let i = 0; i < inspectCount; i++) {
    const raw = tools[i];
    if (!raw || typeof raw !== 'object') {
      parts.push(`x:${typeof raw}`);
      approxChars += 8;
      continue;
    }

    const item = raw as Record<string, unknown>;
    const fnObj =
      item.function && typeof item.function === 'object' && !Array.isArray(item.function)
        ? (item.function as Record<string, unknown>)
        : null;

    const toolType = typeof item.type === 'string' ? item.type : fnObj ? 'function' : 'tool';
    const name =
      typeof fnObj?.name === 'string'
        ? fnObj.name
        : typeof item.name === 'string'
          ? item.name
          : '';
    const description =
      typeof fnObj?.description === 'string'
        ? fnObj.description
        : typeof item.description === 'string'
          ? item.description
          : '';
    const schema = fnObj?.parameters ?? item.input_schema ?? item.parameters;

    const descHead = description.slice(0, 48);
    const descTail = description.length > 48 ? description.slice(-24) : '';
    parts.push(`${toolType}:${name}:${description.length}:${descHead}:${descTail}`);

    const schemaChars =
      schema !== undefined ? inspectToolSchemaBounded(schema, parts, budget, perToolPropCap) : 0;
    approxChars += 28 + toolType.length + name.length + description.length + schemaChars;
  }

  if (tools.length > inspectCount) {
    approxChars += (tools.length - inspectCount) * 120;
  }

  return {
    digest: hashText(parts.join('|')),
    approxChars,
  };
}

export function extractAffinityFingerprints(opts: {
  apiKeyId: string;
  protocol: ChannelProtocol;
  model?: string;
  headers: Headers;
  body: Record<string, unknown>;
}): AffinityFingerprints {
  const { apiKeyId, protocol, headers, body } = opts;
  const modelTag = opts.model?.trim().toLowerCase() || '';
  const scopePrefix = modelTag ? `${apiKeyId}:m=${modelTag}` : apiKeyId;

  // Shared prefix components (system/developer/instructions + tools schema digest)
  // Used both in conversation head and in `prefixGroupKey` (without firstUserMsg or apiKeyId).
  const sharedSystemParts: string[] = [];
  const conversationParts: string[] = [];
  let systemChars = 0;

  if (body.system !== undefined) {
    const sysText = stringifyContentPrefix(body.system, MAX_SYSTEM_PREFIX_CHARS);
    if (sysText) {
      const part = `sys:${sysText}`;
      sharedSystemParts.push(part);
      conversationParts.push(part);
      systemChars += measureContentLength(body.system, SHARED_PREFIX_MIN_CHARS * 4);
    }
  }
  if (typeof body.instructions === 'string' && body.instructions.trim()) {
    const trimmed = body.instructions.trim();
    const part = `ins:${trimmed.slice(0, MAX_SYSTEM_PREFIX_CHARS)}`;
    sharedSystemParts.push(part);
    conversationParts.push(part);
    systemChars += trimmed.length;
  }

  const toolsInfo = extractToolsDigest(body.tools);
  if (toolsInfo.digest) {
    const toolPart = `tools:${toolsInfo.digest}`;
    sharedSystemParts.push(toolPart);
    conversationParts.push(toolPart);
  }

  if (Array.isArray(body.messages)) {
    let foundSystem = false;
    let foundUser = false;
    for (const msg of body.messages) {
      if (!msg || typeof msg !== 'object') continue;
      const m = msg as Record<string, unknown>;
      const role = String(m.role ?? '');
      if (!foundSystem && (role === 'system' || role === 'developer')) {
        const text = stringifyContentPrefix(m.content, MAX_SYSTEM_PREFIX_CHARS);
        if (text) {
          const part = `msys:${text}`;
          sharedSystemParts.push(part);
          conversationParts.push(part);
          systemChars += measureContentLength(m.content, SHARED_PREFIX_MIN_CHARS * 4);
          foundSystem = true;
        }
      } else if (!foundUser && role === 'user') {
        const text = stringifyContentPrefix(m.content, MAX_USER_PREFIX_CHARS);
        if (text) {
          conversationParts.push(`u0:${text}`);
          foundUser = true;
        }
      }
      if (foundSystem && foundUser) break;
    }
  } else if (body.input !== undefined) {
    if (typeof body.input === 'string') {
      if (body.input) {
        conversationParts.push(`in0:${body.input.slice(0, MAX_USER_PREFIX_CHARS)}`);
      }
    } else if (Array.isArray(body.input)) {
      let foundSystem = false;
      for (const item of body.input) {
        if (typeof item === 'string') {
          if (item) {
            conversationParts.push(`in0:${item.slice(0, MAX_USER_PREFIX_CHARS)}`);
          }
          break;
        }
        if (item && typeof item === 'object') {
          const obj = item as Record<string, unknown>;
          const role = String(obj.role ?? '');
          if (!foundSystem && (role === 'system' || role === 'developer')) {
            const text = stringifyContentPrefix(obj.content, MAX_SYSTEM_PREFIX_CHARS);
            if (text) {
              const part = `in:${role}:${text}`;
              sharedSystemParts.push(part);
              conversationParts.push(part);
              systemChars += measureContentLength(obj.content, SHARED_PREFIX_MIN_CHARS * 4);
              foundSystem = true;
            }
          } else {
            const text = stringifyContentPrefix(obj.content, MAX_USER_PREFIX_CHARS);
            if (text) {
              conversationParts.push(`in:${role}:${text}`);
              if (role === 'user') break;
            }
          }
        }
      }
    }
  }

  // Layer 2: Shared Prefix Group Key (only when system + tools >= 1024 chars)
  // Scoped by modelTag + protocol (not apiKeyId) so teammates hitting the same
  // filtered self-hosted pool with identical large system+tools prompts co-locate
  // onto the same KV-cache replica.
  const sharedPrefixChars = systemChars + toolsInfo.approxChars;
  const prefixGroupKey =
    sharedPrefixChars >= SHARED_PREFIX_MIN_CHARS && sharedSystemParts.length > 0
      ? `${modelTag || '*'}:${protocol}:pg:${hashText(sharedSystemParts.join('|'))}`
      : '';

  // Layer 1: Session Key
  let sessionKey = '';

  // 1. Explicit session/conversation header
  for (const h of EXPLICIT_SESSION_HEADERS) {
    const val = headers.get(h)?.trim();
    if (val) {
      sessionKey = `${scopePrefix}:hdr:${hashText(val)}`;
      break;
    }
  }

  // 2. Explicit metadata.session_id or metadata.conversation_id
  const metadata =
    body.metadata && typeof body.metadata === 'object' && !Array.isArray(body.metadata)
      ? (body.metadata as Record<string, unknown>)
      : undefined;

  if (!sessionKey && metadata) {
    const explicitMetaSession =
      (typeof metadata.session_id === 'string' && metadata.session_id.trim()) ||
      (typeof metadata.conversation_id === 'string' && metadata.conversation_id.trim()) ||
      '';
    if (explicitMetaSession) {
      sessionKey = `${scopePrefix}:mses:${hashText(explicitMetaSession)}`;
    }
  }

  // 3. metadata.user_id with coarse-user multi-workspace collision protection
  if (!sessionKey && metadata && typeof metadata.user_id === 'string') {
    const uid = metadata.user_id.trim();
    if (uid.length > 0) {
      if (looksSessionScopedUserId(uid)) {
        sessionKey = `${scopePrefix}:meta:${hashText(uid)}`;
      } else if (conversationParts.length > 0) {
        sessionKey = `${scopePrefix}:${protocol}:mu:${hashText([`uid:${uid}`, ...conversationParts].join('|'))}`;
      } else if (uid.length >= 6) {
        sessionKey = `${scopePrefix}:meta:${hashText(uid)}`;
      }
    }
  }

  // 4. Stable conversation prefix hash (system + tools + first user message)
  if (!sessionKey) {
    if (conversationParts.length > 0) {
      sessionKey = `${scopePrefix}:${protocol}:pfx:${hashText(conversationParts.join('|'))}`;
    } else if (typeof body.user === 'string' && body.user.trim().length > 0) {
      sessionKey = `${scopePrefix}:usr:${hashText(body.user.trim())}`;
    }
  }

  return {
    sessionKey,
    prefixGroupKey,
  };
}

export function extractSessionFingerprint(opts: {
  apiKeyId: string;
  protocol: ChannelProtocol;
  model?: string;
  headers: Headers;
  body: Record<string, unknown>;
}): string {
  return extractAffinityFingerprints(opts).sessionKey;
}

export function resolveOpenCodeSessionId(
  incomingSessionHeader: string | null | undefined,
  fingerprint: string,
): string {
  const explicit = incomingSessionHeader?.trim();
  if (explicit) {
    return explicit.slice(0, 128);
  }
  if (fingerprint) {
    return `ses_${hashText(fingerprint)}`;
  }
  return `ses_${crypto.randomBytes(12).toString('hex')}`;
}
