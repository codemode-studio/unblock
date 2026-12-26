import { type Caller, rank } from "@unblock/contracts/caller";
import type { CommandAccess } from "@unblock/contracts/command";
import type { ExtensionId, ExtensionManifest } from "@unblock/contracts/extension";
import { Calls as Sdk } from "@unblock/sdk";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

import type { Commands } from "./commands.ts";
import type { Streams } from "./streams.ts";

const callerOf = (as: Sdk.As, extension: ExtensionId, askedFrom: Caller["askedFrom"]): Caller => ({
  who: as.who,
  level: as.for !== undefined && rank(as.for.level) < rank(as.level) ? as.for.level : as.level,
  extension,
  ...(as.for?.thread === undefined ? {} : { thread: as.for.thread }),
  ...(as.for?.device === undefined ? {} : { device: as.for.device }),
  ...(as.for?.origin === undefined ? {} : { origin: as.for.origin }),
  ...(as.for?.sentForAgent === undefined ? {} : { sentForAgent: as.for.sentForAgent }),
  ...(askedFrom === undefined ? {} : { askedFrom }),
});

const failed = (id: string) => (error: { readonly _tag: string; readonly message: string }) =>
  new Sdk.CallFailed({ id, error: error._tag, reason: error.message });

const adminRefused = (id: string) =>
  new Sdk.CallFailed({
    id,
    error: "CommandNotAllowed",
    reason: `${id} is an admin command: only a person runs it, never a caller an extension names.`,
  });

const callerNow = (as: Sdk.As, extension: ExtensionId) =>
  Effect.map(Sdk.AskedFrom, (askedFrom) => callerOf(as, extension, as.for?.askedFrom ?? askedFrom));

/** A JavaScript extension can name any caller; the SDK's type is no check. */
const kindRefused = (id: string, as: Sdk.As) =>
  as.who === "automation" || as.who === "bot"
    ? undefined
    : new Sdk.CallFailed({
        id,
        error: "CallerRefused",
        reason: `An extension runs ${id} as an automation or a bot, never as ${String(as.who)}.`,
      });

const isAdmin = <D extends { readonly id: string; readonly access: CommandAccess }>(
  all: ReadonlyArray<D>,
  id: string,
) => all.find((descriptor) => descriptor.id === id)?.access === "admin";

/**
 * The SDK service one extension gets: it calls only with the `commands`
 * capability, never an admin command or stream, and the log names it.
 */
export const forExtension = (
  extension: { readonly id: ExtensionId; readonly manifest: ExtensionManifest },
  commands: Commands["Service"],
  streams: Streams["Service"],
): Sdk.Calls["Service"] => {
  const allowed = extension.manifest.capabilities?.includes("commands") === true;
  const notAllowed = new Sdk.CallsNotAllowed({ id: extension.id });
  const named = { extension: extension.id };
  return {
    run: (command, input, as) =>
      !allowed
        ? Effect.fail(notAllowed)
        : Effect.gen(function* () {
            const refused = kindRefused(command, as);
            if (refused !== undefined) return yield* refused;
            if (isAdmin(yield* commands.list, command)) return yield* adminRefused(command);
            return yield* commands
              .invoke(command, input, yield* callerNow(as, extension.id))
              .pipe(Effect.mapError(failed(command)));
          }).pipe(Effect.annotateLogs(named)),
    watch: (stream, input, as) => {
      if (!allowed) return Stream.fail(notAllowed);
      const refused = kindRefused(stream, as);
      if (refused !== undefined) return Stream.fail(refused);
      return Stream.unwrap(
        Effect.gen(function* () {
          const caller = yield* callerNow(as, extension.id);
          return isAdmin(yield* streams.listFor(caller), stream)
            ? Stream.fail(adminRefused(stream))
            : streams
                .subscribe({ id: stream, input }, caller)
                .pipe(Stream.mapError(failed(stream)));
        }),
      );
    },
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
