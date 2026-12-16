import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { DatabaseSync } from "node:sqlite";

import { Calls, DataDirectory, Extension, ExtensionPoint, Extensions, Setting } from "@unblock/sdk";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as References from "effect/References";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as Commands from "./commands.ts";
import type * as Runtime from "./runtime.ts";
import * as Workflow from "./workflow.ts";

const MaxRunning = Setting.make("workflows.maxRunning", {
  title: "Workflow runs at once",
  description:
    "How many workflow runs may go on or wait at once. A start past it is refused; paused runs do not count.",
  schema: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 64 })),
  default: 4,
  ui: {
    page: "automations",
    sectionKey: "section.workflows",
    sectionOrder: 20,
    order: 10,
    scopes: ["user", "machine"],
    labelKey: "setting.maxRunning.label",
    control: "integer",
  },
});

const MaxSteps = Setting.make("workflows.maxSteps", {
  title: "Steps in a workflow run",
  description:
    "How many steps, agents, questions, waits and sleeps one run may take. A run that reaches it is paused.",
  schema: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 10_000 })),
  default: 200,
  ui: {
    page: "automations",
    sectionKey: "section.workflows",
    sectionOrder: 20,
    order: 20,
    scopes: ["user", "machine"],
    labelKey: "setting.maxSteps.label",
    hintKey: "setting.maxSteps.hint",
    control: "integer",
  },
});

const tagOf = (descriptor: Workflow.Descriptor) => `${descriptor.name}@${descriptor.version}`;

const probe = (file: string, descriptors: ReadonlyArray<Workflow.Descriptor>) =>
  Effect.sync(() => {
    if (!NodeFS.existsSync(file)) return { anyRuns: false, unfinished: false };
    const database = new DatabaseSync(file, { readOnly: true });
    try {
      const rows = database
        .prepare("SELECT engine_tag, status, ended_at FROM workflow_runs WHERE ended_at IS NULL")
        .all();
      const any = database.prepare("SELECT 1 FROM workflow_runs LIMIT 1").all().length > 0;
      const unfinished = rows.some((row) =>
        descriptors.some(
          (descriptor) =>
            row.engine_tag === tagOf(descriptor) && (row.status !== "paused" || descriptor.resumes),
        ),
      );
      return { anyRuns: any, unfinished };
    } catch {
      return { anyRuns: false, unfinished: false };
    } finally {
      database.close();
    }
  });

export default Extension.make({
  activate: Effect.gen(function* () {
    yield* Setting.declare(MaxRunning);
    yield* Setting.declare(MaxSteps);
    const calls = yield* Calls.Calls;
    const { started } = yield* Extensions.Extensions;
    const { path: dataDirectory } = yield* DataDirectory;
    const scope = yield* Effect.scope;
    const context = yield* Effect.context<Extension.Services>();
    const file = NodePath.join(dataDirectory, "workflows.sqlite");
    const annotations = yield* References.CurrentLogAnnotations;

    const settingOf = (setting: typeof MaxRunning) =>
      Setting.get(setting).pipe(
        Effect.orElseSucceed(() => setting.default),
        Effect.provideContext(context),
      );
    const definitions = ExtensionPoint.contributions(Workflow.point).pipe(
      Effect.provideContext(context),
    );

    let runtime: Runtime.Runtime | undefined;
    const loaded = yield* Deferred.make<Runtime.Runtime>();
    const loading = yield* Semaphore.make(1);
    const load = loading.withPermit(
      Effect.suspend(() =>
        runtime !== undefined
          ? Effect.succeed(runtime)
          : Effect.gen(function* () {
              const module = yield* Effect.promise(() => import("./runtime.ts"));
              const made = yield* module
                .make({ dataDirectory, calls, maxSteps: settingOf(MaxSteps), annotations })
                .pipe(
                  Effect.orDie,
                  Effect.provideService(Scope.Scope, scope),
                  Effect.provideService(References.CurrentLogAnnotations, annotations),
                );
              yield* made.define(yield* definitions);
              runtime = made;
              yield* Deferred.succeed(loaded, made);
              yield* Effect.logDebug("Loaded the workflow engine's modules");
              return made;
            }),
      ),
    );

    yield* Commands.register({
      runtime: load,
      loaded: () => runtime,
      whenLoaded: Deferred.await(loaded),
      anyRuns: Effect.map(probe(file, []), (found) => found.anyRuns),
      definitions,
      maxRunning: settingOf(MaxRunning),
    });

    yield* Effect.gen(function* () {
      yield* started;
      yield* ExtensionPoint.watch(Workflow.point).pipe(
        Stream.runForEach((contributions) =>
          Effect.gen(function* () {
            if (runtime !== undefined) return yield* runtime.define(contributions);
            if (contributions.length === 0) return;
            const found = yield* probe(
              file,
              contributions.map((each) => each.descriptor),
            );
            if (found.unfinished) yield* load;
          }),
        ),
        Effect.provideContext(context),
      );
    }).pipe(Effect.forkScoped);
  }),
});
