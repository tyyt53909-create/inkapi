import { adminEn } from './namespaces/admin.en';
import { commerceEn } from './namespaces/commerce.en';
import { coreEn } from './namespaces/core.en';
import { workspaceEn } from './namespaces/workspace.en';
import type { TranslationDictionary } from './types';

export const en: TranslationDictionary = {
  ...coreEn,
  ...commerceEn,
  ...workspaceEn,
  ...adminEn,
};
