import {
  type CommandDescriptor,
  type CommandFailed,
  type CommandInputInvalid,
  CommandNotFound,
} from "@ade/contracts/command";
import { Command, Registry } from "@ade/sdk";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

export class Commands extends Context.Service<
  Commands,
  {
    readonly list: Effect.Effect<ReadonlyArray<CommandDescriptor>>;
    readonly invoke: (
      id: string,
      input: unknown,
    ) => Effect.Effect<unknown, CommandNotFound | CommandInputInvalid | CommandFailed>;
  }
>()("ade/kernel/Commands") {}

export const layer = Layer.effect(
  Commands,
  Effect.gen(function* () {
    const registry = yield* Registry;
    const contributions = registry.contributions(Command.point);

    return Commands.of({
      list: Effect.map(contributions, (all) => all.map((contribution) => contribution.descriptor)),
      invoke: Effect.fn("Commands.invoke")(function* (id, input) {
        const command = (yield* contributions).find(
          (contribution) => contribution.descriptor.id === id,
        );
        if (command === undefined) return yield* new CommandNotFound({ id });
        return yield* command.implementation.run(input);
      }),
    });
  }),
);
