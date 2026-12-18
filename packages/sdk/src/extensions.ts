import type {
  ExtensionIcon,
  ExtensionId,
  ExtensionSource,
  ExtensionStatus,
  ExtensionViewSource,
} from "@unblock/contracts/extension";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export class ActivationFailed extends Schema.TaggedError<ActivationFailed>()("ActivationFailed", {
  id: Schema.String,
  reason: Schema.String,
}) {
  override get message() {
    return this.reason;
  }
}

export class ExtensionToggleFailed extends Schema.TaggedError<ExtensionToggleFailed>()(
  "ExtensionToggleFailed",
  {
    id: Schema.String,
    reason: Schema.String,
  },
) {
  override get message() {
    return this.reason;
  }
}

/** The kernel's extension host, as any extension sees it. */
export class Extensions extends Context.Service<
  Extensions,
  {
    readonly list: Effect.Effect<ReadonlyArray<ExtensionStatus>>;
    /** SVG icons shipped by active extensions in their `icons/` folders. */
    readonly icons: Effect.Effect<ReadonlyArray<ExtensionIcon>>;
    /** Dynamic JS view modules shipped by active extensions via `extension.json` `views`. */
    readonly views: Effect.Effect<ReadonlyArray<ExtensionViewSource>>;
    /** Where extensions are found. A later source replaces the same id in an earlier one. */
    readonly sources: ReadonlyArray<{
      readonly source: ExtensionSource;
      readonly directory: string;
    }>;
    /**
     * Loads an extension's current files and activates them apart from the
     * live version, then unloads them. Nothing they do reaches the kernel:
     * they get a registry of their own, a store that keeps nothing, and
     * settings they can read but not change. It fails when an activation
     * calls it, and when activating takes longer than 10 seconds.
     */
    /**
     * Succeeds once the kernel has loaded the extensions it started with, and
     * at once after that. Work the kernel need not wait for, such as checking
     * for an agent's program, waits for it so the kernel answers sooner.
     */
    readonly started: Effect.Effect<void>;
    readonly tryActivate: (id: string) => Effect.Effect<void, ActivationFailed>;
    /** Enables or disables an extension in this space across restarts. */
    readonly setEnabled: (
      id: ExtensionId,
      enabled: boolean,
    ) => Effect.Effect<ExtensionStatus, ExtensionToggleFailed>;
    /**
     * Marks an extension whose folder is gone as disabled, so it stays off
     * when the folder comes back. It fails while the folder is there, and
     * when an activation calls it.
     */
    readonly disableMissing: (id: ExtensionId) => Effect.Effect<void, ExtensionToggleFailed>;
    /** Runs the TypeScript compiler with the SDK resolvable from every extension folder. */
    readonly typechecker: { readonly command: string; readonly args: ReadonlyArray<string> };
  }
>()("unblock/sdk/Extensions") {}
