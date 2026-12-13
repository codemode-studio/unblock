import * as Context from "effect/Context";

/**
 * The kernel's home folder, which holds its keys, settings, secrets and every
 * extension's data. An extension that hands out files keeps it from callers
 * below full access.
 */
export class KernelHome extends Context.Service<KernelHome, { readonly path: string }>()(
  "unblock/sdk/KernelHome",
) {}
