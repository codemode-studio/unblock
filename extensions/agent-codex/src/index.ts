import * as Provider from "@unblock/extension-threads/provider";
import type { CodexSettings } from "@unblock/orchestration-contracts";
import { Command, Extension, ExtensionPoint, Extensions, Setting } from "@unblock/sdk";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import {
  adapterFor,
  catalogModels,
  descriptorFor,
  probe,
  settingsFor,
  textGenerationFor,
} from "./codex.ts";

const Program = Setting.make("agent-codex.program", {
  title: "Codex program",
  description: "Its path, when `codex` is not on PATH.",
  schema: Schema.String,
  default: "codex",
});

const LaunchArguments = Setting.make("agent-codex.launchArguments", {
  title: "Extra launch arguments",
  description: "Added to every Codex session, such as --strict-config or -c key=value.",
  schema: Schema.String,
  default: "",
});

const Home = Setting.make("agent-codex.home", {
  title: "Codex home folder",
  description: "Passed as CODEX_HOME. Empty uses ~/.codex.",
  schema: Schema.String,
  default: "",
});

const Refresh = Command.make("agent-codex.refresh", {
  title: "Check Codex again",
  description:
    "Looks for the codex program and its sign-in again, and offers Codex to threads when it can run.",
  access: "read",
  expose: ["palette", "cli", "agent"],
  input: Schema.Struct({}),
  output: Provider.Descriptor,
});

export default Extension.make({
  activate: Effect.gen(function* () {
    yield* Setting.declare(Program);
    yield* Setting.declare(LaunchArguments);
    yield* Setting.declare(Home);

    const context = yield* Effect.context<Extension.Services>();
    const outer = yield* Effect.scope;
    const lock = yield* Semaphore.make(1);
    let current: { readonly key: string; readonly scope: Scope.Closeable } | undefined;
    const usage = Provider.reportedUsageLimits();

    const chosen = Effect.map(
      Effect.all({
        program: Setting.get(Program),
        launchArguments: Setting.get(LaunchArguments),
        home: Setting.get(Home),
      }),
      settingsFor,
    );
    const offer = (descriptor: Provider.Descriptor, settings: CodexSettings) =>
      Effect.gen(function* () {
        const key = JSON.stringify({ descriptor, settings });
        if (current?.key === key) return descriptor;
        if (current !== undefined) yield* Scope.close(current.scope, Exit.void);
        const scope = yield* Scope.fork(outer);
        current = { key, scope };
        yield* ExtensionPoint.contribute(Provider.point, {
          descriptor,
          implementation: {
            adapter: adapterFor(settings, usage.onUsageLimits),
            textGeneration: textGenerationFor(settings),
            usageLimits: usage.usageLimits,
          },
        }).pipe(Scope.provide(scope));
        return descriptor;
      });
    const refresh = Effect.gen(function* () {
      const settings = yield* chosen;
      const probed = yield* probe(settings).pipe(Scope.provide(outer));
      if (probed.usageLimits !== undefined) yield* usage.replace(probed.usageLimits);
      return yield* offer(descriptorFor(probed), settings);
    }).pipe(Semaphore.withPermit(lock), Effect.provideContext(context));

    yield* offer(
      descriptorFor({
        version: null,
        models: catalogModels,
        reason: "Checking whether Codex can run.",
      }),
      yield* chosen,
    );
    const { started } = yield* Extensions.Extensions;
    yield* Effect.andThen(started, refresh).pipe(Effect.ignore, Effect.forkScoped);
    yield* Command.handle(Refresh, () =>
      refresh.pipe(Effect.mapError((cause) => new Command.Failure({ reason: cause.message }))),
    );
    yield* Stream.unwrap(Setting.changes()).pipe(
      Stream.filter(
        ({ item }) => item._tag === "Changed" && item.setting.id.startsWith("agent-codex."),
      ),
      Stream.runForEach(() => refresh.pipe(Effect.ignore)),
      Effect.forkScoped,
    );
  }),
});
