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
     */
    readonly load: (input: {
      readonly root: string;
      readonly entry: string;
      readonly attempt: number;
    }) => Effect.Effect<Extension.Extension, ExtensionLoadError>;
  }
>()("unblock/kernel/ExtensionLoader") {}
