import { rank } from "@unblock/contracts/caller";
import { type CommandDescriptor, levelNeeded } from "@unblock/contracts/command";
import type { Calls } from "@unblock/sdk";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { type Commands, RunFailed } from "./Engine.ts";
import type { AccessMode } from "./model.ts";

export type Named = (id: string) => Effect.Effect<CommandDescriptor | undefined>;

/** Why an automation at `accessMode` may not run `command` as its action, or undefined when it may. */
export const refusal = (
  command: string,
  descriptor: CommandDescriptor | undefined,
  accessMode: AccessMode,
): string | undefined => {
  if (descriptor === undefined) return `There is no command ${command}. command.list lists them.`;
  if (descriptor.access === "admin") {
    return `${command} is an admin command: only a person runs it, never an automation.`;
  }
  if (descriptor.acceptsAutomations !== true) {
    return `An automation cannot run ${command}: an action runs only a command that accepts automations, as command.list marks with acceptsAutomations.`;
  }
  const needed = levelNeeded[descriptor.access];
  return rank(accessMode) < rank(needed)
    ? `${command} needs the ${needed} level, and this automation works at ${accessMode}.`
    : undefined;
};

/** Runs a command action's command as the automation, at its access mode and never above it. */
export const make = (calls: Calls.Calls["Service"], named: Named): Commands => ({
  run: (automation, command, input) =>
    Effect.gen(function* () {
      const refused = refusal(command, yield* named(command), automation.accessMode);
      if (refused !== undefined) return yield* new RunFailed({ message: refused });
      return yield* calls
        .run(command, input, { who: "automation", level: automation.accessMode })
        .pipe(
          Effect.flatMap(Schema.decodeUnknownEffect(Schema.Json)),
          Effect.mapError((error) => new RunFailed({ message: `${command}: ${error.message}` })),
        );
    }).pipe(Effect.annotateLogs({ automation: automation.id })),
});
