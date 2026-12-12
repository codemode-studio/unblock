import type { Caller } from "@unblock/contracts/caller";
import type { ExtensionId, ExtensionManifest } from "@unblock/contracts/extension";
import { Calls as Sdk } from "@unblock/sdk";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

import type { Commands } from "./Commands.ts";
import type { Streams } from "./Streams.ts";

const callerOf = (as: Sdk.As): Caller => ({ who: as.who, level: as.level });

const failed = (id: string) => (error: { readonly _tag: string; readonly message: string }) =>
  new Sdk.CallFailed({ id, error: error._tag, reason: error.message });

/** The SDK service one extension gets: it calls only with the `commands` capability. */
export const forExtension = (
  extension: { readonly id: ExtensionId; readonly manifest: ExtensionManifest },
  commands: Commands["Service"],
  streams: Streams["Service"],
): Sdk.Calls["Service"] => {
  const allowed = extension.manifest.capabilities?.includes("commands") === true;
  const notAllowed = new Sdk.CallsNotAllowed({ id: extension.id });
  return {
    run: (command, input, as) =>
      allowed
        ? commands.invoke(command, input, callerOf(as)).pipe(Effect.mapError(failed(command)))
        : Effect.fail(notAllowed),
    watch: (stream, input, as) =>
      allowed
        ? streams
            .subscribe({ id: stream, input }, callerOf(as))
            .pipe(Stream.mapError(failed(stream)))
        : Stream.fail(notAllowed),
  };
};

/** For a trial activation: nothing it runs reaches the kernel. */
export const forTrial = (extension: { readonly id: ExtensionId }): Sdk.Calls["Service"] => {
  const refused = new Sdk.CallFailed({
    id: extension.id,
    error: "TrialActivation",
    reason: "A trial activation cannot run commands.",
  });
  return { run: () => Effect.fail(refused), watch: () => Stream.fail(refused) };
};
