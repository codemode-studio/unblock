import { type Calls, ExtensionPoint } from "@unblock/sdk";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import type { Engine } from "./engine.ts";

export interface Binding {
  readonly memoryProjectId: string;
  readonly routines: ReadonlyArray<string>;
  readonly name: string;
  readonly hash: string;
}

export const point = ExtensionPoint.make<
  { readonly id: string },
  {
    readonly get: (
      botId: string,
    ) => Effect.Effect<Binding | undefined, { readonly message: string }>;
    readonly set: (
      botId: string,
      automationId: string,
      owned: boolean,
    ) => Effect.Effect<void, { readonly message: string }>;
  }
>("automations/bot-routines");

const AutomationList = Schema.Struct({
  automations: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      routineBotId: Schema.optional(Schema.String),
      action: Schema.optional(
        Schema.Struct({
          kind: Schema.String,
          command: Schema.optional(Schema.String),
          input: Schema.optional(Schema.Record(Schema.String, Schema.Json)),
        }),
      ),
    }),
  ),
});

export const list = (calls: Calls.Calls["Service"]) =>
  calls.run("automations.list", {}, { who: "bot", level: "read-only" }).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(AutomationList)),
    Effect.map(({ automations }) => automations),
  );
export const matches = ({ action }: (typeof AutomationList.Type.automations)[number], id: string) =>
  action?.kind === "command" &&
  (action.command === "bots.send" || action.command === "bots.consolidate") &&
  action.input?.bot === id;

export const reconcile = Effect.fnUntraced(function* (
  engine: Engine,
  calls: Calls.Calls["Service"],
) {
  const bots = yield* engine.list;
  if (!bots.length) return;
  const automations = yield* list(calls);
  for (const bot of bots) {
    const current = new Set(bot.routines);
    for (const automation of automations) {
      if (!matches(automation, bot.id)) continue;
      if (!current.delete(automation.id) && automation.routineBotId === bot.id) {
        yield* engine.setRoutine(bot.id, automation.id, true);
      }
    }
    for (const id of current) yield* engine.setRoutine(bot.id, id, false);
  }
});
