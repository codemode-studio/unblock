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

import type { Holds } from "./secrets.ts";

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

export class ExtensionSwapFailed extends Schema.TaggedError<ExtensionSwapFailed>()(
  "ExtensionSwapFailed",
  {
    id: Schema.String,
    reason: Schema.String,
  },
) {
  override get message() {
    return this.reason;
  }
}

/**
 * The collection where the `extensions` extension keeps which Git repository an
 * extension was added from, by the extension's id. The kernel runs the code of
 * every extension with an entry there in a process of its own.
 */
export const SOURCES = "sources";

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
     * Succeeds once the kernel has loaded the extensions it started with and
     * sent what the windows open since then show first, and at once after that.
     * Work nobody waits for, such as checking for an agent's program, waits for
     * it so the kernel answers sooner.
     */
    readonly started: Effect.Effect<void>;
    /**
     * With `folder`, it tries the version there in place of the installed one, always in a
     * process of its own, and only while the extension is installed and on.
     */
    readonly tryActivate: (id: string, folder?: string) => Effect.Effect<void, ActivationFailed>;
    /**
     * Puts the version in `folder` in place of a space extension's and loads it,
     * as one step that never leaves the extension without a folder. The version
     * it replaced ends up in `folder`, so a second swap brings it back. When the
     * new version cannot load, the last good one keeps running and the returned
     * status has the `error`. `folder` must be on the same disk as the space.
     */
    readonly swap: (
      id: ExtensionId,
      folder: string,
    ) => Effect.Effect<ExtensionStatus, ExtensionSwapFailed>;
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
    /** Tells whether text that is about to leave this computer has a stored secret in it. */
    readonly holdsSecret: Holds;
    /** Runs the TypeScript compiler with the SDK resolvable from every extension folder. */
    readonly typechecker: { readonly command: string; readonly args: ReadonlyArray<string> };
  }
>()("unblock/sdk/Extensions") {}
