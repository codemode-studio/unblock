import * as NodeCrypto from "node:crypto";

import {
  hold,
  type Kind,
  type Listed,
  missingAgent,
  point,
  reader,
  SyncFailed,
  toItsEnd,
  unreadable,
} from "@unblock/extension-sync/kind";
import { seemsSecret, textOf } from "@unblock/extension-sync/secrets";
import { type Calls, ExtensionPoint, Registry, Store } from "@unblock/sdk";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as Engine from "./engine.ts";
import {
  AccessMode,
  Avatar,
  type Bot,
  BotId,
  BotName,
  Instructions,
  ModelSelection,
} from "./model.ts";
import * as Routines from "./routines.ts";

const Definition = Schema.Struct({
  name: BotName,
  avatar: Avatar,
  instructions: Instructions,
  modelSelection: ModelSelection,
  accessMode: AccessMode,
});
type Definition = typeof Definition.Type;
const read = reader(Definition);
const isId = Schema.is(BotId);
const definitionOf = ({
  name,
  avatar,
  instructions,
  modelSelection,
  accessMode,
}: Bot): Definition => ({ name, avatar, instructions, modelSelection, accessMode });
const hashOf = (id: string, definition: Definition) =>
  NodeCrypto.createHash("sha256")
    .update(JSON.stringify([id, Schema.encodeSync(Definition)(definition)]))
    .digest("hex");
const AgentPoint = ExtensionPoint.make<{ readonly id: string }, never>("threads/provider");
const failed = (error: { readonly message: string }) => new SyncFailed({ reason: error.message });
const sensitive = (definition: Definition) =>
  seemsSecret(textOf(definition)) ||
  definition.modelSelection.options?.some(({ id, value }) => seemsSecret(`${id}=${value}`));
const privateBot = "This bot appears to contain a secret. Remove it to share the bot.";

export const register = Effect.fnUntraced(function* (options: {
  readonly engine: Effect.Effect<Engine.Engine>;
  readonly machine: string;
  readonly calls: Calls.Calls["Service"];
}) {
  const { engine, machine, calls } = options;
  const registry = yield* Registry;
  const stored = yield* Store.collection(Engine.Bots);
  const alone = (yield* Semaphore.make(1)).withPermit;
  const list = Effect.fnUntraced(function* (known: ReadonlyArray<string>) {
    const all = new Map<string, Listed>(known.map((id) => [id, { title: id }]));
    for (const bot of yield* (yield* engine).list) {
      const value = definitionOf(bot);
      all.set(
        bot.id,
        sensitive(value) ? { title: bot.id, held: privateBot } : { title: bot.name, value },
      );
    }
    return all;
  });

  const put = Effect.fnUntraced(function* (id: string, expected: unknown, wanted: unknown) {
    if (!isId(id)) return unreadable;
    const now = (yield* list([id])).get(id);
    if (now?.held !== undefined || !Equal.equals(now?.value, expected)) return "changed" as const;
    const ready = yield* engine;
    if (wanted === undefined) {
      if (expected !== undefined) yield* ready.remove(id, { keepRoutines: true });
      return "saved" as const;
    }
    const value = read(wanted);
    if (!value) return unreadable;
    if (sensitive(value)) return hold(privateBot);
    const agent = value.modelSelection.instanceId;
    if (
      !(yield* registry.descriptors(AgentPoint)).some(({ descriptor }) => descriptor.id === agent)
    ) {
      return hold(missingAgent(agent));
    }
    if (
      (yield* ready.list).some(
        (bot) => bot.id !== id && bot.name.toLowerCase() === value.name.toLowerCase(),
      )
    ) {
      return hold("Another bot here already has this name. Rename one to keep both.");
    }
    if (expected === undefined) yield* ready.create({ ...value, id, machine });
    else yield* ready.update(id, value, "sync");
    return "saved" as const;
  });

  const kind: Kind = {
    list,
    replace: (id, expected, wanted) =>
      put(id, expected, wanted).pipe(
        Effect.catchTag("BotRefused", (error) => Effect.succeed(hold(error.message))),
        Effect.mapError(failed),
        Effect.uninterruptible,
        alone,
        toItsEnd,
      ),
    changed: Stream.orDie(stored.watch({ changesOnly: true })),
  };

  yield* ExtensionPoint.contribute(point, { descriptor: { id: "bots" }, implementation: kind });
  yield* ExtensionPoint.contribute(Routines.point, {
    descriptor: { id: "bots" },
    implementation: {
      get: Effect.fnUntraced(function* (id) {
        const bot = yield* (yield* engine).routineBot(id);
        if (!bot) return undefined;
        return {
          name: bot.name,
          hash: hashOf(id, definitionOf(bot)),
          memoryProjectId: bot.memoryProjectId,
          routines: bot.routines ?? [],
        };
      }),
      set: Effect.fnUntraced(function* (id, automationId, owned) {
        if (owned) {
          const automation = (yield* Routines.list(calls)).find((each) => each.id === automationId);
          if (!automation || !Routines.matches(automation, id)) {
            return yield* Effect.fail(
              new Engine.Refused({ message: "This automation is not a routine for this bot." }),
            );
          }
        }
        yield* (yield* engine).setRoutine(id, automationId, owned);
      }),
    },
  });
  return alone;
});
