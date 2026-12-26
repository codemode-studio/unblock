import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { DatabaseSync } from "node:sqlite";
import * as NodeURL from "node:url";

import {
  Calls,
  Command,
  DataDirectory,
  Extension,
  ExtensionPoint,
  Extensions,
  Machine,
  Setting,
} from "@unblock/sdk";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as PubSub from "effect/PubSub";
import * as References from "effect/References";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as Add from "./add.ts";
import * as Commands from "./commands.ts";
import * as Readable from "./readable.ts";
import type * as Runtime from "./runtime.ts";
import * as Workflow from "./workflow.ts";

const MaxRunning = Setting.make("workflows.maxRunning", {
  ui: { page: "workflows", hidden: true },
  title: "Workflow runs at once",
  description:
    "How many workflow runs may go on or wait at once. A start past it is refused; paused runs do not count.",
  schema: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 64 })),
  default: 4,
});

const MaxSteps = Setting.make("workflows.maxSteps", {
  ui: { page: "workflows", hidden: true },
  title: "Steps in a workflow run",
  description:
    "How many steps, agents, questions, waits and sleeps one run may take. A run that reaches it is paused.",
  schema: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 10_000 })),
  default: 200,
});

const tagOf = (descriptor: Workflow.Descriptor) => `${descriptor.name}@${descriptor.version}`;

const GUIDE = NodeURL.fileURLToPath(
  new URL("../../../docs/writing-an-extension.md", import.meta.url),
);

/** The open questions of unfinished runs of `descriptors`. */
const openQuestions = (file: string, descriptors: ReadonlyArray<Workflow.Descriptor>) =>
  Effect.sync(() => {
    if (descriptors.length === 0 || !NodeFS.existsSync(file)) return 0;
    const tags = new Set<unknown>(descriptors.map(tagOf));
    const database = new DatabaseSync(file, { readOnly: true, timeout: 1_000 });
    try {
      return database
        .prepare(
          `SELECT r.engine_tag FROM workflow_waits w JOIN workflow_runs r ON r.run_id = w.run_id
           WHERE w.request_json IS NOT NULL AND w.signalled_at IS NULL AND r.ended_at IS NULL`,
        )
        .all()
        .filter((row) => tags.has(row.engine_tag)).length;
    } catch {
      return 0;
    } finally {
      database.close();
    }
  });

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

const openRun = (file: string, runId: string) =>
  Effect.try(() => {
    if (!NodeFS.existsSync(file)) return undefined;
    const database = new DatabaseSync(file, { readOnly: true, timeout: 1_000 });
    try {
      const row = database
        .prepare(
          "SELECT workflow, version FROM workflow_runs WHERE run_id = ? AND ended_at IS NULL",
        )
        .get(runId);
      return row && { workflow: String(row.workflow), version: Number(row.version) };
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

    /** A run calls as this extension does, so it is held out of what only built-in ones may call. */
    const callsOfRuns: typeof calls = {
      watch: calls.watch,
      run: (command, input, as) =>
        Effect.flatMap(
          Effect.provideContext(ExtensionPoint.descriptors(Command.point), context),
          (all) =>
            all.some(({ descriptor: { id, expose } }) => id === command && expose.length === 0)
              ? Effect.fail(
                  new Calls.CallFailed({
                    id: command,
                    error: "CommandNotExposed",
                    reason: `${command} is not open to a run: only Unblock's own extensions call it.`,
                  }),
                )
              : calls.run(command, input, as),
        ),
    };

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
                .make({
                  dataDirectory,
                  calls: callsOfRuns,
                  maxSteps: settingOf(MaxSteps),
                  annotations,
                })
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
            }).pipe(Effect.provideService(Machine.StaysHere, false)),
      ),
    );

    const changed = Stream.merge(
      ExtensionPoint.watch(Workflow.point).pipe(Stream.provideContext(context)),
      Stream.unwrap(
        Effect.gen(function* () {
          const made = yield* Deferred.await(loaded);
          const changes = yield* PubSub.subscribe(made.store.changes);
          return Stream.concat(Stream.make("now"), Stream.fromSubscription(changes));
        }),
      ),
    );
    const waiting = changed.pipe(
      Stream.mapEffect(() =>
        Effect.flatMap(definitions, (all) =>
          openQuestions(
            file,
            all.map((each) => each.descriptor),
          ),
        ),
      ),
      Stream.changes,
    );

    const add = yield* Add.make({
      calls,
      started,
      defined: Effect.map(definitions, (all) =>
        all.map(({ descriptor: { name, title } }) => ({
          name,
          title: title ?? Readable.words(name),
        })),
      ),
    });
    yield* Commands.register({
      add,
      runtime: Effect.tap(load, (made) => made.caughtUp(definitions)),
      loaded: () => runtime,
      whenLoaded: Deferred.await(loaded),
      anyRuns: Effect.map(probe(file, []), (found) => found.anyRuns),
      openRun: (runId) => openRun(file, runId),
      definitions,
      maxRunning: settingOf(MaxRunning),
      guide: NodeFS.existsSync(GUIDE) ? GUIDE : undefined,
      waiting,
    });

    yield* Effect.gen(function* () {
      yield* started;
      yield* ExtensionPoint.watch(Workflow.point).pipe(
        Stream.runForEach((contributions) =>
          Effect.gen(function* () {
            const made = yield* loading.withPermit(Effect.sync(() => runtime));
            if (made !== undefined) return yield* made.define(yield* definitions);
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
