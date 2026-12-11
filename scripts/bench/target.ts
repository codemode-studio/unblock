import { registerHooks } from "node:module";
import * as path from "node:path";
import { pathToFileURL } from "node:url";

export const CHECKOUT_ENV = "UNBLOCK_BENCH_CHECKOUT";

const folderUrl = (folder: string) => pathToFileURL(`${path.resolve(folder)}${path.sep}`).href;

const bench = folderUrl(import.meta.dirname);
const repo = folderUrl(path.join(import.meta.dirname, "..", ".."));
const target = folderUrl(process.env[CHECKOUT_ENV] ?? path.join(import.meta.dirname, "..", ".."));
const anchor = new URL("apps/cli/src/main.ts", target).href;

const PRODUCT = /^(apps|packages|extensions)\//;

const isBare = (specifier: string) =>
  !specifier.startsWith(".") && !specifier.startsWith("/") && !/^[a-z]+:/.test(specifier);

registerHooks({
  resolve: (specifier, context, next) => {
    if (context.parentURL === undefined || !context.parentURL.startsWith(bench)) {
      return next(specifier, context);
    }
    if (isBare(specifier)) return next(specifier, { ...context, parentURL: anchor });
    const resolved = next(specifier, context);
    const inRepo = resolved.url.startsWith(repo) ? resolved.url.slice(repo.length) : undefined;
    if (inRepo === undefined || !PRODUCT.test(inRepo)) return resolved;
    return next(new URL(inRepo, target).href, context);
  },
});
