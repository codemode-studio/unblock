import { AccessLevel, type Caller } from "@unblock/contracts/caller";
import {
  type CommandAccess,
  type CommandDescriptor,
  type CommandFailed,
  type CommandInputInvalid,
  CommandNotAllowed,
  CommandNotExposed,
  CommandNotFound,
} from "@unblock/contracts/command";
import { Command, Registry } from "@unblock/sdk";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";

export const needs: Record<CommandAccess, AccessLevel> = {
  read: "read-only",
  write: "auto-accept-edits",
  destructive: "auto",
  admin: "full-access",
};

export const rank = (level: AccessLevel) => AccessLevel.literals.indexOf(level);

/** Who a log line is about: never what they sent or got back. */
const callerAnnotations = (caller: Caller) => ({
  caller: caller.who ?? "person",
  level: caller.level,
  ...(caller.thread === undefined ? {} : { thread: caller.thread }),
  ...(caller.device === undefined ? {} : { device: caller.device }),
});

const outcomeOf = (exit: Exit.Exit<unknown, { readonly _tag: string }>) =>
  Exit.isSuccess(exit)
    ? "ok"
    : exit.cause.reasons.every((reason) => reason._tag === "Interrupt")
      ? "interrupted"
      : (exit.cause.reasons.find((reason) => reason._tag === "Fail")?.error._tag ?? "defect");

/** Logs a command's start and end at debug level, with its id, caller, outcome and duration. */
const logged = <A, E extends { readonly _tag: string }, R>(
  id: string,
  caller: Caller,
  self: Effect.Effect<A, E, R>,
) =>
  Effect.gen(function* () {
    yield* Effect.logDebug("Command started");
    const start = yield* Clock.currentTimeMillis;
    return yield* Effect.onExit(self, (exit) =>
      Effect.flatMap(Clock.currentTimeMillis, (end) =>
        Effect.logDebug("Command ended").pipe(
          Effect.annotateLogs({ outcome: outcomeOf(exit), durationMs: end - start }),
        ),
      ),
    );
  }).pipe(Effect.annotateLogs({ command: id, ...callerAnnotations(caller) }));

export class Commands extends Context.Service<
  Commands,
  {
    readonly list: Effect.Effect<ReadonlyArray<CommandDescriptor>>;
    readonly invoke: (
      id: string,
      input: unknown,
      caller: Caller,
    ) => Effect.Effect<
      unknown,
      CommandNotFound | CommandInputInvalid | CommandNotAllowed | CommandNotExposed | CommandFailed
    >;
  }
>()("unblock/kernel/Commands") {}

export const layer = Layer.effect(
  Commands,
  Effect.gen(function* () {
    const registry = yield* Registry;
    const contributions = registry.contributions(Command.point);

    const invoke = Effect.fn("Commands.invoke")(function* (
      id: string,
      input: unknown,
      caller: Caller,
    ) {
      const command = (yield* contributions).find(
        (contribution) => contribution.descriptor.id === id,
      );
      if (command === undefined) return yield* new CommandNotFound({ id });
      if (caller.who === "agent" && !command.descriptor.expose.includes("agent")) {
        return yield* new CommandNotExposed({ id });
      }
      const needed = needs[command.descriptor.access];
      if (rank(caller.level) < rank(needed)) {
        return yield* new CommandNotAllowed({ id, level: caller.level, needs: needed });
      }
      return yield* command.implementation.run(input, caller);
    });

    return Commands.of({
      list: Effect.map(contributions, (all) => all.map((contribution) => contribution.descriptor)),
      invoke: (id, input, caller) => logged(id, caller, invoke(id, input, caller)),
    });
  }),
);
