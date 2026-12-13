import {
  Calls,
  Command,
  Extension,
  ExtensionPoint,
  Extensions,
  Machine,
  Setting,
  Stream as SdkStream,
} from "@unblock/sdk";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as CommandAction from "./command.ts";
import * as Commands from "./commands.ts";
import * as Engine from "./engine.ts";
import * as Kinds from "./kinds.ts";
import * as ThreadFinished from "./thread-finished.ts";
import * as Threads from "./threads.ts";
import * as Trigger from "./trigger.ts";

/** A kind another extension adds is named after it, so two never claim one name. */
const named = (kinds: ReadonlyArray<Engine.Kind>) =>
  kinds.filter(
    (kind) =>
      kind.extensionId === "automations" || kind.descriptor.kind.startsWith(`${kind.extensionId}.`),
  );

const MaxRunning = Setting.make("automations.maxRunning", {
  title: "Runs at once",
  description:
    "How many automation runs may be in flight at once across every automation. The rest wait as pending, in the order they came due.",
  schema: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 64 })),
  default: 4,
});

export default Extension.make({
  activate: Effect.gen(function* () {
    yield* Setting.declare(MaxRunning);
    const calls = yield* Calls.Calls;
    const machine = yield* Machine.Machine;
    const { started } = yield* Extensions.Extensions;
    const context = yield* Effect.context<Extension.Services>();

    const shellListed = ExtensionPoint.watch(SdkStream.point).pipe(
      Stream.map((all) => all.some((each) => each.descriptor.id === "threads.shell")),
      Stream.provideContext(context),
    );
    for (const kind of [Kinds.Schedule, ThreadFinished.make(calls, shellListed), Kinds.Manual]) {
      yield* ExtensionPoint.contribute(Trigger.point, kind);
    }
    const kinds = ExtensionPoint.contributions(Trigger.point).pipe(
      Effect.map(named),
      Effect.provideContext(context),
    );

    const engine = yield* Deferred.make<Engine.Engine>();
    const isStream = (id: string) =>
      ExtensionPoint.descriptors(SdkStream.point).pipe(
        Effect.map((all) => all.some((each) => each.descriptor.id === id)),
        Effect.provideContext(context),
      );
    const commandNamed: CommandAction.Named = (id) =>
      ExtensionPoint.descriptors(Command.point).pipe(
        Effect.map((all) => all.find((each) => each.descriptor.id === id)?.descriptor),
        Effect.provideContext(context),
      );
    yield* Commands.register({
      engine,
      machine: machine.id,
      calls,
      kinds,
      named: commandNamed,
      isStream,
    });
    yield* Effect.gen(function* () {
      yield* started;
      const ready = yield* Engine.make({
        threads: Threads.make(
          calls,
          ExtensionPoint.watch(Command.point).pipe(
            Stream.map((all) => all.some((each) => each.descriptor.id === "threads.wait")),
            Stream.provideContext(context),
          ),
        ),
        commands: CommandAction.make(calls, commandNamed),
        kinds,
        maxRunning: Setting.get(MaxRunning).pipe(
          Effect.orElseSucceed(() => MaxRunning.default),
          Effect.provideContext(context),
        ),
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
