import type { SettingLayer } from "@unblock/contracts/setting";
import type { Setting } from "@unblock/sdk";
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";

import { type Kind, SyncFailed } from "./kind.ts";

const failed = (error: { readonly message: string }) => new SyncFailed({ reason: error.message });

/** Where a setting names the agent that a thread, a bot or the writer then can't do without. */
const AGENT_IN: Readonly<Record<string, string>> = {
  "threads.defaultModel": "instanceId",
  "threads.fallbackModel": "instanceId",
  "bots.defaultModel": "instanceId",
  "threads.writer": "agent",
};

/**
 * The settings marked `sync`, one key for each layer. Every space on a computer shares the user
 * layer and has a kernel of its own, so only the default space's shares it.
 */
export const make = (
  settings: Setting.Settings["Service"],
  layers: ReadonlyArray<SettingLayer>,
  agents: Effect.Effect<ReadonlyArray<string>>,
): Kind => ({
  list: () =>
    settings.layered.pipe(
      Effect.map(
        (all) =>
          new Map(
            all.flatMap(({ layer, state: { id, title, value, sync, issue, layer: from } }) =>
              sync === true && issue === undefined && layers.includes(layer)
                ? [[`${layer}/${id}`, from === "default" ? { title } : { title, value }] as const]
                : [],
            ),
          ),
      ),
      Effect.mapError(failed),
    ),
  replace: (id, expected, value) =>
    Effect.gen(function* () {
      const layer = id.startsWith("space/") ? "space" : "user";
      const setting = id.slice(layer.length + 1);
      const agent = Predicate.isObject(value) ? value[AGENT_IN[setting] ?? ""] : undefined;
      if (typeof agent === "string" && !(yield* agents).includes(agent)) {
        return {
          held: `The agent ${agent} isn't on this computer. Add it here under that id, or keep this setting separate.`,
        };
      }
      const outcome = yield* settings.replace(setting, layer, expected, value);
      return outcome === "unreadable"
        ? { held: "This version of Unblock can't read it. Update Unblock here." }
        : outcome;
    }).pipe(Effect.mapError(failed)),
});
