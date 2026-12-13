import * as Context from "effect/Context";

/**
 * A folder of the extension's own, for data it keeps in files, such as a
 * database. It outlives reloads, restarts and the extension's removal.
 */
export class DataDirectory extends Context.Service<DataDirectory, { readonly path: string }>()(
  "unblock/sdk/DataDirectory",
) {}
