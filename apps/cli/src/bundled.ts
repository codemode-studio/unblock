import * as NodeURL from "node:url";

/**
 * What a download has in its bundle, which `scripts/download/bundle.ts` puts in place of this
 * file. A checkout has none and runs from its source.
 */

/** Loads the entry of each built-in extension in the bundle, by its id. */
export const extensions: ReadonlyMap<string, () => Promise<{ readonly default?: unknown }>> =
  new Map();

/** The bundle's own copy of the module an extension outside it imports as `specifier`. */
export const moduleUrl = (_specifier: string): string | undefined => undefined;

/** The bundle's folder. */
export const folder: string | undefined = undefined;

/** The file that runs `un`. */
export const main = NodeURL.fileURLToPath(new URL("./main.ts", import.meta.url));
