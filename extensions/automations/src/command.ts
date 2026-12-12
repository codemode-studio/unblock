import type { Calls } from "@unblock/sdk";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { type Commands, RunFailed } from "./Engine.ts";

/** Runs a command action's command as the automation, at its access mode and never above it. */
export const make = (calls: Calls.Calls["Service"]): Commands => ({
  run: (automation, command, input) =>
    calls.run(command, input, { who: "automation", level: automation.accessMode }).pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(Schema.Json)),
      Effect.mapError((error) => new RunFailed({ message: `${command}: ${error.message}` })),
      Effect.annotateLogs({ automation: automation.id }),
    ),
});
