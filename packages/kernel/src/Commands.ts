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
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

export const needs: Record<CommandAccess, AccessLevel> = {
  read: "read-only",
  write: "auto-accept-edits",
  destructive: "auto",
  admin: "full-access",
};

export const rank = (level: AccessLevel) => AccessLevel.literals.indexOf(level);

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

    return Commands.of({
      list: Effect.map(contributions, (all) => all.map((contribution) => contribution.descriptor)),
      invoke: Effect.fn("Commands.invoke")(function* (id, input, caller) {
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
      }),
    });
  }),
);
