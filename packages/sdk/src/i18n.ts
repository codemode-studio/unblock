import type { LocaleCatalogs } from "@unblock/contracts/locale";
import * as Effect from "effect/Effect";

import { ExtensionContext } from "./extension-context.ts";

export interface FormatOptions {
  readonly locale?: string | undefined;
  readonly params?: Readonly<Record<string, string | number>> | undefined;
  readonly count?: number | undefined;
  readonly fallback?: string | undefined;
}

const lookupKey = (
  catalogs: LocaleCatalogs | undefined,
  locale: string,
  key: string,
): string | undefined => {
  if (catalogs === undefined) return undefined;
  const exact = catalogs[locale]?.[key];
  if (exact !== undefined) return exact;
  const base = locale.split("-")[0];
  if (base !== undefined && base !== locale) {
    const baseHit = catalogs[base]?.[key];
    if (baseHit !== undefined) return baseHit;
  }
  return catalogs["en"]?.[key];
};

const interpolate = (
  template: string,
  params: Readonly<Record<string, string | number>> | undefined,
): string => {
  if (params === undefined) return template;
  return template.replace(/\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}/g, (match, name: string) =>
    Object.hasOwn(params, name) ? String(params[name]) : match,
  );
};

export const lookup = (
  catalogs: LocaleCatalogs | undefined,
  key: string,
  options?: FormatOptions,
): string | undefined => {
  const locale = options?.locale ?? "en";
  if (options?.count !== undefined) {
    const category = new Intl.PluralRules(locale).select(options.count);
    const hit =
      lookupKey(catalogs, locale, `${key}.${category}`) ??
      lookupKey(catalogs, locale, `${key}.other`) ??
      lookupKey(catalogs, locale, key);
    if (hit === undefined) return undefined;
    return interpolate(hit, { count: options.count, ...options.params });
  }
  const hit = lookupKey(catalogs, locale, key);
  return hit === undefined ? undefined : interpolate(hit, options?.params);
};

export const format = (
  catalogs: LocaleCatalogs | undefined,
  key: string,
  options?: FormatOptions,
): string =>
  lookup(catalogs, key, options) ??
  (options?.fallback !== undefined
    ? interpolate(
        options.fallback,
        options.count === undefined ? options.params : { count: options.count, ...options.params },
      )
    : key);

export const t = (key: string, options?: FormatOptions) =>
  Effect.map(ExtensionContext, ({ locales }) => format(locales, key, options));
