import type { zhCN } from './zh-CN';

export type Locale = 'zh-CN' | 'en';

export type DeepStringify<T> = {
  [K in keyof T]: T[K] extends string
    ? string
    : T[K] extends Record<string, unknown>
      ? DeepStringify<T[K]>
      : T[K];
};

type Join<K, P> = K extends string | number
  ? P extends string | number
    ? `${K}.${P}`
    : never
  : never;

export type NestedKeyOf<T> = {
  [K in keyof T & string]: T[K] extends string
    ? K
    : T[K] extends Record<string, unknown>
      ? Join<K, NestedKeyOf<T[K]>>
      : never;
}[keyof T & string];

export type TranslationDictionary = DeepStringify<typeof zhCN>;

export type TranslationKey = NestedKeyOf<typeof zhCN>;

export type TranslationParams = Record<
  string,
  string | number | boolean | null | undefined
>;

export type TranslateFn = (
  key: TranslationKey,
  params?: TranslationParams,
) => string;

export interface I18nContextValue {
  locale: Locale;
  isEn: boolean;
  isZh: boolean;
  setLocale: (next: Locale) => void;
  toggleLocale: () => Locale;
  t: TranslateFn;
}
