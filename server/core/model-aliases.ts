import { wildcardMatch } from './router.js';

export const MAX_KEY_MODEL_ALIASES = 20;
export const MAX_ALIAS_SOURCE_LENGTH = 120;
export const MAX_ALIAS_TARGET_LENGTH = 160;

const FORBIDDEN_OBJECT_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const MODEL_ID_ASCII_RE = /^[\x21-\x7e]+$/;

export function formatSafeHeaderModelValue(model: string): string {
  const trimmed = model.trim();
  return MODEL_ID_ASCII_RE.test(trimmed)
    ? trimmed
    : encodeURIComponent(trimmed);
}

export class InvalidModelAliasError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidModelAliasError';
  }
}

export function parseAndValidateModelAliases(
  raw: unknown,
): Record<string, string> {
  if (raw === undefined || raw === null) {
    return {};
  }
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new InvalidModelAliasError('模型别名映射格式无效（需为键值对象）');
  }

  const entries = Object.entries(raw as Record<string, unknown>);
  if (entries.length > MAX_KEY_MODEL_ALIASES) {
    throw new InvalidModelAliasError(
      `单个子 Key 最多配置 ${MAX_KEY_MODEL_ALIASES} 条模型别名映射`,
    );
  }

  const seenLowerKeys = new Set<string>();
  const normalizedResult: Record<string, string> = {};

  for (const [rawPattern, rawTarget] of entries) {
    const pattern = rawPattern.trim();
    if (!pattern) {
      continue;
    }
    const lowerPattern = pattern.toLowerCase();
    if (FORBIDDEN_OBJECT_KEYS.has(lowerPattern)) {
      throw new InvalidModelAliasError(`非法的模型别名源名称 "${pattern}"`);
    }
    if (
      pattern.length > MAX_ALIAS_SOURCE_LENGTH ||
      !MODEL_ID_ASCII_RE.test(pattern)
    ) {
      throw new InvalidModelAliasError(
        `模型别名源名称 "${pattern}" 需为不含空格的可见 ASCII 模型标识（最长 ${MAX_ALIAS_SOURCE_LENGTH} 字符）`,
      );
    }
    if (typeof rawTarget !== 'string') {
      throw new InvalidModelAliasError(`模型别名 "${pattern}" 的目标模型无效`);
    }
    const target = rawTarget.trim();
    if (!target) {
      throw new InvalidModelAliasError(`模型别名 "${pattern}" 的目标模型不能为空`);
    }
    if (FORBIDDEN_OBJECT_KEYS.has(target.toLowerCase())) {
      throw new InvalidModelAliasError(`非法的目标模型名称 "${target}"`);
    }
    if (
      target.length > MAX_ALIAS_TARGET_LENGTH ||
      !MODEL_ID_ASCII_RE.test(target) ||
      target.includes('*')
    ) {
      throw new InvalidModelAliasError(
        `目标模型 "${target}" 需为不含空格与通配符 * 的可见 ASCII 模型 ID（最长 ${MAX_ALIAS_TARGET_LENGTH} 字符）`,
      );
    }
    if (seenLowerKeys.has(lowerPattern)) {
      throw new InvalidModelAliasError(`重复的模型别名源名称 "${pattern}"`);
    }
    seenLowerKeys.add(lowerPattern);
    normalizedResult[pattern] = target;
  }

  return normalizedResult;
}

export function sanitizeStoredModelAliases(
  rawJson: unknown,
): Record<string, string> {
  if (typeof rawJson !== 'string' || !rawJson.trim()) {
    return {};
  }
  try {
    const parsed = JSON.parse(rawJson) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return {};
    }
    const out: Record<string, string> = {};
    const seenLowerKeys = new Set<string>();
    let count = 0;
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (count >= MAX_KEY_MODEL_ALIASES) break;
      const pattern = k.trim();
      const lowerPattern = pattern.toLowerCase();
      const target = typeof v === 'string' ? v.trim() : '';
      if (
        !pattern ||
        !target ||
        pattern.length > MAX_ALIAS_SOURCE_LENGTH ||
        target.length > MAX_ALIAS_TARGET_LENGTH ||
        target.includes('*') ||
        FORBIDDEN_OBJECT_KEYS.has(lowerPattern) ||
        FORBIDDEN_OBJECT_KEYS.has(target.toLowerCase()) ||
        !MODEL_ID_ASCII_RE.test(pattern) ||
        !MODEL_ID_ASCII_RE.test(target) ||
        seenLowerKeys.has(lowerPattern)
      ) {
        continue;
      }
      seenLowerKeys.add(lowerPattern);
      out[pattern] = target;
      count += 1;
    }
    return out;
  } catch {
    return {};
  }
}

/**
 * Single-pass model alias resolution for an API key.
 * 1. Exact key match (case-insensitive fallback) takes precedence.
 * 2. Wildcard (`*`) patterns are evaluated in insertion order.
 * Single-pass semantics guarantee zero infinite recursion even if user defines A->B and B->A.
 */
export function resolveApiKeyModelAlias(
  requestedModel: string,
  aliases: Record<string, string> | undefined | null,
): { resolvedModel: string; aliasedFrom: string | null } {
  const trimmed = requestedModel.trim();
  if (!trimmed || !aliases) {
    return { resolvedModel: trimmed, aliasedFrom: null };
  }

  if (Object.hasOwn(aliases, trimmed)) {
    const exactTarget = aliases[trimmed]?.trim();
    if (exactTarget && exactTarget !== trimmed) {
      return { resolvedModel: exactTarget, aliasedFrom: trimmed };
    }
    return { resolvedModel: trimmed, aliasedFrom: null };
  }

  const lowerTrimmed = trimmed.toLowerCase();
  for (const [pattern, rawTarget] of Object.entries(aliases)) {
    if (pattern.includes('*')) continue;
    if (pattern.toLowerCase() === lowerTrimmed) {
      const target = rawTarget.trim();
      if (target && target !== trimmed) {
        return { resolvedModel: target, aliasedFrom: trimmed };
      }
      return { resolvedModel: trimmed, aliasedFrom: null };
    }
  }

  for (const [pattern, rawTarget] of Object.entries(aliases)) {
    if (!pattern.includes('*')) continue;
    if (wildcardMatch(pattern, trimmed)) {
      const target = rawTarget.trim();
      if (target && target !== trimmed) {
        return { resolvedModel: target, aliasedFrom: trimmed };
      }
      return { resolvedModel: trimmed, aliasedFrom: null };
    }
  }

  return { resolvedModel: trimmed, aliasedFrom: null };
}
