import { type Caller, rank } from "@unblock/contracts/caller";
import { type CommandDescriptor, levelNeeded } from "@unblock/contracts/command";
import { type Calls, Machine } from "@unblock/sdk";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { type Commands, RunFailed } from "./engine.ts";
import { type AccessMode, actionBy, type Automation } from "./model.ts";

export type Named = (id: string) => Effect.Effect<CommandDescriptor | undefined>;

type Made = Pick<Automation, "actionBy" | "createdBy" | "updatedBy">;

/** An agent's automation runs only what that agent could call itself. */
export const byAgent = (automation: Made) => actionBy(automation).who === "agent";

/**
 * The agent an automation's commands run for: the thread's agent that set what it does, so every
 * fence on that thread holds through the automation. Undefined for a person's.
 */
const agentOf = (automation: Automation): Caller | undefined => {
  const by = actionBy(automation);
  return by.who === "agent" && by.thread !== undefined
    ? { who: "agent", level: automation.accessMode, thread: by.thread }
    : undefined;
};

/** Why an automation at `accessMode` may not run `command` as its action, or undefined when it may. */
export const refusal = (
  command: string,
  descriptor: CommandDescriptor | undefined,
  automation: { readonly accessMode: AccessMode; readonly byAgent: boolean },
): string | undefined => {
  if (descriptor === undefined) return `There is no command ${command}. command.list lists them.`;
  if (descriptor.access === "admin") {
    return `${command} is an admin command: only a person runs it, never an automation.`;
  }
  if (descriptor.acceptsAutomations !== true) {
    return `An automation cannot run ${command}: an action runs only a command that accepts automations, as command.list marks with acceptsAutomations.`;
  }
  if (automation.byAgent && !descriptor.expose.includes("agent")) {
    return `${command} is not available to agents, and an agent made or changed this automation: it runs only what that agent could call itself.`;
  }
  const needed = levelNeeded[descriptor.access];
  return rank(automation.accessMode) < rank(needed)
    ? `${command} needs the ${needed} level, and this automation works at ${automation.accessMode}.`
    : undefined;
};

/** Runs a command action's command as the automation, at its access mode and never above it. */
export const make = (calls: Calls.Calls["Service"], named: Named): Commands => ({
  run: (automation, command, input, run) =>
    Effect.gen(function* () {
      const refused = refusal(command, yield* named(command), {
        accessMode: automation.accessMode,
        byAgent: byAgent(automation),
      });
      if (refused !== undefined) return yield* new RunFailed({ message: refused });
      return yield* calls
        .run(command, input, {
          who: "automation",
          level: automation.accessMode,
          for: agentOf(automation),
        })
        .pipe(
          Effect.provideService(
            Machine.StaysHere,
            run.stayLocal === true || actionBy(automation).staysHere === true,
          ),
          Effect.flatMap(Schema.decodeUnknownEffect(Schema.Json)),
          Effect.mapError((error) => new RunFailed({ message: `${command}: ${error.message}` })),
        );
    }).pipe(Effect.annotateLogs({ automation: automation.id })),
});
