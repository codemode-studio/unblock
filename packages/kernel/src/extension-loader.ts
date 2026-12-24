import type { ExtensionIsolation } from "@unblock/contracts/extension";
import type { Extension } from "@unblock/sdk";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export class ExtensionLoadError extends Schema.TaggedError<ExtensionLoadError>()(
  "ExtensionLoadError",
  { reason: Schema.String },
) {
  override get message() {
    return this.reason;
  }
}

export class ExtensionLoader extends Context.Service<
  ExtensionLoader,
  {
    /**
     * Imports an extension's entry file. `attempt` is unique per call for one
     * extension root, so an implementation can bypass its module cache.
     *
     * With `isolated`, no code of the extension may run in the kernel's
     * process: what it returns activates the extension in a process of its own,
     * from the files as they are now, or fails. `stopped` is told why when that
     * process ends on its own after activating.
     */
    readonly load: (input: {
      readonly root: string;
      readonly entry: string;
      readonly attempt: number;
      readonly isolated?: { readonly stopped: (reason: string) => Effect.Effect<void> };
    }) => Effect.Effect<Extension.Extension, ExtensionLoadError>;
    /** What holds an isolated extension on this machine, or undefined when none can load. */
    readonly isolation: Effect.Effect<ExtensionIsolation | undefined>;
  }
>()("unblock/kernel/ExtensionLoader") {}
