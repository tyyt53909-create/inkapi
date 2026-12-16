import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export interface UxCorpusNextAction {
  label: string;
  actionType: string;
  targetTab?: string;
  targetPath?: string;
  detail?: string;
}

export interface UxCorpusErrorMapping {
  id: string;
  category: string;
  httpStatus: number;
  errorType: string;
  matchPatterns: string[];
  scenario: string;
  plainExplanation: string;
  nextActions: UxCorpusNextAction[];
}

export interface UxCorpusFaqItem {
  id: string;
  category: string;
  question: string;
  summary: string;
  answerMarkdown: string;
  relatedTab?: string;
  tags: string[];
}

export interface UxCorpusData {
  schemaVersion: string;
  product: string;
  updatedAt: string;
  description: string;
  errorMappings: UxCorpusErrorMapping[];
  faqItems: UxCorpusFaqItem[];
}

export interface PublicFaqErrorGuide {
  code: string;
  category: string;
  httpStatus: number;
  errorType: string;
  matchPatterns: string[];
  title: string;
  explanation: string;
  actions: string[];
  nextActions: UxCorpusNextAction[];
}

export interface PublicFaqPayload {
  schemaVersion: string;
  updatedAt: string;
  categories: string[];
  faqItems: UxCorpusFaqItem[];
  errorGuides: PublicFaqErrorGuide[];
}

interface CachedCorpus {
  filePath: string;
  data: UxCorpusData;
  publicFaq: PublicFaqPayload;
  publicFaqJson: string;
  publicFaqEtag: string;
}

let cachedCorpus: CachedCorpus | null = null;

export function resolveUxCorpusPath(): string {
  const currentDir = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(currentDir, '../../shared/ux-corpus.json'),
    path.resolve(currentDir, '../../../shared/ux-corpus.json'),
    path.resolve(currentDir, '../shared/ux-corpus.json'),
    path.resolve(process.cwd(), 'shared/ux-corpus.json'),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  throw new Error(
    `Unable to locate shared/ux-corpus.json. Checked: ${candidates.join(', ')}`,
  );
}

function buildPublicFaqPayload(data: UxCorpusData): PublicFaqPayload {
  const categorySet = new Set<string>();
  const faqItems: UxCorpusFaqItem[] = data.faqItems.map((item) => {
    if (item.category) categorySet.add(item.category);
    return {
      id: item.id,
      category: item.category,
      question: item.question,
      summary: item.summary,
      answerMarkdown: item.answerMarkdown,
      ...(item.relatedTab ? { relatedTab: item.relatedTab } : {}),
      tags: Array.isArray(item.tags) ? [...item.tags] : [],
    };
  });

  const errorGuides: PublicFaqErrorGuide[] = data.errorMappings.map((item) => ({
    code: item.id,
    category: item.category,
    httpStatus: item.httpStatus,
    errorType: item.errorType,
    matchPatterns: Array.isArray(item.matchPatterns)
      ? item.matchPatterns.filter(
          (p): p is string => typeof p === 'string' && p.trim().length > 0,
        )
      : [],
    title: item.scenario,
    explanation: item.plainExplanation,
    actions: item.nextActions.map((a) =>
      a.detail ? `${a.label}（${a.detail}）` : a.label,
    ),
    nextActions: item.nextActions.map((a) => ({ ...a })),
  }));

  return {
    schemaVersion: data.schemaVersion,
    updatedAt: data.updatedAt,
    categories: Array.from(categorySet),
    faqItems,
    errorGuides,
  };
}

function ensureLoaded(): CachedCorpus {
  if (cachedCorpus) return cachedCorpus;
  const filePath = resolveUxCorpusPath();
  const raw = fs.readFileSync(filePath, 'utf8');
  const parsed = JSON.parse(raw) as UxCorpusData;
  if (
    !parsed ||
    typeof parsed !== 'object' ||
    !Array.isArray(parsed.errorMappings) ||
    !Array.isArray(parsed.faqItems)
  ) {
    throw new Error(`Malformed ux-corpus.json at ${filePath}`);
  }
  const publicFaq = buildPublicFaqPayload(parsed);
  const publicFaqJson = JSON.stringify(publicFaq);
  const etagHash = crypto
    .createHash('sha256')
    .update(publicFaqJson, 'utf8')
    .digest('hex')
    .slice(0, 16);
  cachedCorpus = {
    filePath,
    data: parsed,
    publicFaq,
    publicFaqJson,
    publicFaqEtag: `"faq-${etagHash}"`,
  };
  return cachedCorpus;
}

export function loadUxCorpus(): UxCorpusData {
  return ensureLoaded().data;
}

export function getPublicFaqResponseData(): {
  payload: PublicFaqPayload;
  json: string;
  etag: string;
} {
  const loaded = ensureLoaded();
  return {
    payload: loaded.publicFaq,
    json: loaded.publicFaqJson,
    etag: loaded.publicFaqEtag,
  };
}

export function resetUxCorpusCache(): void {
  cachedCorpus = null;
}
