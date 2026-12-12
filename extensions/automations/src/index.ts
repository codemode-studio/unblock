import { Calls, Extension, ExtensionPoint, Extensions, Machine } from "@unblock/sdk";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

import * as Commands from "./commands.ts";
import * as Engine from "./Engine.ts";
import * as Kinds from "./kinds.ts";
import * as ThreadFinished from "./threadFinished.ts";
import * as Threads from "./threads.ts";
import * as Trigger from "./Trigger.ts";

/** A kind another extension adds is named after it, so two never claim one name. */
const named = (kinds: ReadonlyArray<Engine.Kind>) =>
  kinds.filter(
    (kind) =>
      kind.extensionId === "automations" || kind.descriptor.kind.startsWith(`${kind.extensionId}.`),
  );

export default Extension.make({
  activate: Effect.gen(function* () {
    const calls = yield* Calls.Calls;
    const machine = yield* Machine.Machine;
    const { started } = yield* Extensions.Extensions;
    const context = yield* Effect.context<Extension.Services>();

    for (const kind of [Kinds.Schedule, ThreadFinished.make(calls), Kinds.Manual]) {
      yield* ExtensionPoint.contribute(Trigger.point, kind);
    }
    const kinds = ExtensionPoint.contributions(Trigger.point).pipe(
      Effect.map(named),
      Effect.provideContext(context),
    );

    const engine = yield* Deferred.make<Engine.Engine>();
    yield* Commands.register({ engine, machine: machine.id, calls, kinds });
    yield* Effect.gen(function* () {
      yield* started;
      const ready = yield* Engine.make({
        threads: Threads.make(calls),
        kinds,
        kindChanges: ExtensionPoint.watch(Trigger.point).pipe(
          Stream.map(named),
          Stream.provideContext(context),
        ),
      });
      yield* ready.start;
      yield* Deferred.succeed(engine, ready);
    }).pipe(Effect.forkScoped);
  }),
});
