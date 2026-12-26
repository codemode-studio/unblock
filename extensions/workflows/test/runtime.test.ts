import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { DatabaseSync } from "node:sqlite";
import * as NodeURL from "node:url";

import { DeviceId } from "@unblock/contracts/machine";
import * as Upstream from "@unblock/orchestration/workflows/workflow";
import { Calls, Machine } from "@unblock/sdk";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { afterEach, describe, expect, it } from "vite-plus/test";

import * as Runtime from "../src/runtime.ts";

const REPO = NodeURL.fileURLToPath(new URL("../../../", import.meta.url));
const DAY = 86_400_000;
const MINUTE = 60_000;

const folders: Array<string> = [];
afterEach(() => {
  for (const folder of folders.splice(0)) NodeFS.rmSync(folder, { recursive: true, force: true });
});

const scratchFolder = () => {
  const scratch = NodePath.join(REPO, ".scratch", "tmp");
  NodeFS.mkdirSync(scratch, { recursive: true });
  const folder = NodeFS.mkdtempSync(NodePath.join(scratch, "workflows-runtime-"));
  folders.push(folder);
  return folder;
};

const noCalls = {
  run: () => Effect.die("no command here"),
  watch: () => Stream.die("no stream here"),
};

const definedAs = (resumeAfter: ReadonlyArray<Duration.Input>): Runtime.Defined => ({
  descriptor: {
    name: "naps",
    version: 1,
    accessMode: "read-only",
    resumes: resumeAfter.length > 0,
  },
  implementation: {
    build: (engine) =>
      engine.workflow(
        "naps",
        { version: 1, payload: Schema.Struct({}), resumeAfter },
        () => Effect.void,
      ),
  },
});

/** A run of `naps` with `status`, last changed when the clock started. */
const runRow = (folder: string, status: "waiting" | "paused") => {
  const database = new DatabaseSync(NodePath.join(folder, "workflows.sqlite"));
  const at = new Date(0).toISOString();
  database
    .prepare(
      `INSERT INTO workflow_runs (run_id, workflow, version, engine_tag, idempotency_key, title,
        status, pauses, started_at, updated_at) VALUES ('run-1', 'naps', 1, 'naps@1', 'key-1',
        'Naps', ?, ?, ?, ?)`,
    )
    .run(status, status === "paused" ? 1 : 0, at, at);
  database.close();
};

/** A run of `naps` waiting until `deadline`, as the engine leaves one it closed under. */
const waitingRun = (folder: string, deadline: string) => {
  runRow(folder, "waiting");
  const database = new DatabaseSync(NodePath.join(folder, "workflows.sqlite"));
  const at = new Date(0).toISOString();
  database
    .prepare(
      `INSERT INTO workflow_waits (run_id, name, workflow, token, schema_json, deadline, opened_at)
        VALUES ('run-1', 'later', 'naps', 'token-1', '{}', ?, ?)`,
    )
    .run(deadline, at);
  database.close();
};

const moveDeadline = (folder: string, deadline: string) => {
  const database = new DatabaseSync(NodePath.join(folder, "workflows.sqlite"));
  database.prepare("UPDATE workflow_waits SET deadline = ?").run(deadline);
  database.close();
};

describe("the workflow runtime", () => {
  it("notices a deadline that passed during a long gap at its next decision, within a minute", async () => {
    const folder = scratchFolder();
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const runtime = yield* Runtime.make({
          dataDirectory: folder,
          calls: noCalls,
          maxSteps: Effect.succeed(200),
        });
        waitingRun(folder, new Date(DAY).toISOString());
        yield* runtime.define([definedAs([])]);
        const before = runtime.running();
        moveDeadline(folder, new Date(MINUTE / 2).toISOString());
        yield* TestClock.adjust(MINUTE);
        yield* Effect.yieldNow;
        return { before, after: runtime.running() };
      }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
    );
    expect(result).toEqual({ before: false, after: true });
  });

  it("keeps the engine closed while a paused run rests, and opens it when the run resumes", async () => {
    const folder = scratchFolder();
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const runtime = yield* Runtime.make({
          dataDirectory: folder,
          calls: noCalls,
          maxSteps: Effect.succeed(200),
        });
        runRow(folder, "paused");
        yield* runtime.define([definedAs(["1 hour"])]);
        const resting = runtime.running();
        for (let minute = 1; minute < 60; minute++) {
          yield* TestClock.adjust(MINUTE);
          yield* Effect.yieldNow;
        }
        const late = runtime.running();
        yield* TestClock.adjust(MINUTE);
        yield* Effect.yieldNow;
        return { resting, late, due: runtime.running() };
      }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
    );
    expect(result).toEqual({ resting: false, late: false, due: true });
  });

  it("runs as who asked for each run, whoever's command opened the engine", async () => {
    const phone = Schema.decodeSync(DeviceId)(`ed25519:${"B".repeat(43)}`);
    const marks: Array<unknown> = [];
    const calls: Calls.Calls["Service"] = {
      ...noCalls,
      run: () =>
        Effect.gen(function* () {
          marks.push([yield* Calls.AskedFrom, yield* Machine.StaysHere]);
        }),
    };
    const asking: Runtime.Defined = {
      descriptor: { name: "asks", version: 1, accessMode: "read-only", resumes: false },
      implementation: {
        build: ({ workflow, primitives }) =>
          workflow("asks", { version: 1, payload: Schema.Struct({}) }, () =>
            Effect.flatMap(Upstream.RunContext, ({ runId }) =>
              primitives(runId).call("machines.call", {}).pipe(Effect.orDie, Effect.asVoid),
            ),
          ),
      },
    };
    await Effect.runPromise(
      Effect.gen(function* () {
        const runtime = yield* Runtime.make({
          dataDirectory: scratchFolder(),
          calls,
          maxSteps: Effect.succeed(200),
        });
        yield* runtime.define([asking]);
        const ended = (key: string, askedFrom?: typeof phone) =>
          Effect.gen(function* () {
            yield* runtime.startedBy("asks", key, { who: "person", askedFrom });
            const runId = yield* runtime.withEngine(
              (workflows) => workflows.start("asks", {}, { idempotencyKey: key }),
              asking.descriptor,
            );
            while ((yield* runtime.store.run(runId.runId))?.status !== "completed") {
              yield* Effect.sleep("10 millis");
            }
          });
        yield* ended("desk").pipe(
          Effect.provideService(Machine.StaysHere, true),
          Effect.provideService(Calls.AskedFrom, phone),
        );
        yield* ended("phone", phone);
      }).pipe(
        Effect.scoped,
        Effect.provideService(Machine.StaysHere, true),
        Effect.provideService(Calls.AskedFrom, phone),
      ),
    );
    expect(marks).toEqual([
      [undefined, false],
      [phone, false],
    ]);
  });

  it("refuses a start on an engine built without its workflow, to be tried again", async () => {
    const folder = scratchFolder();
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const runtime = yield* Runtime.make({
          dataDirectory: folder,
          calls: noCalls,
          maxSteps: Effect.succeed(200),
        });
        yield* runtime.define([]);
        const started = yield* Effect.flip(
          runtime.withEngine(
            (workflows) => workflows.start("naps", {}, { idempotencyKey: "k" }),
            definedAs([]).descriptor,
          ),
        );
        return { started: started._tag, runs: yield* runtime.reads.list({ limit: 10 }) };
      }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
    );
    expect(result).toEqual({ started: "EngineRestarted", runs: [] });
  });

  it("refuses a start authorized against a definition that was since replaced at the same version", async () => {
    const folder = scratchFolder();
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const runtime = yield* Runtime.make({
          dataDirectory: folder,
          calls: noCalls,
          maxSteps: Effect.succeed(200),
        });
        const authorized = definedAs([]);
        yield* runtime.define([authorized]);
        yield* runtime.define([definedAs([])]);
        const started = yield* Effect.flip(
          runtime.withEngine(
            (workflows) => workflows.start("naps", {}, { idempotencyKey: "k" }),
            authorized.descriptor,
          ),
        );
        return { started: started._tag, runs: yield* runtime.reads.list({ limit: 10 }) };
      }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
    );
    expect(result).toEqual({ started: "EngineRestarted", runs: [] });
  });

  it("holds a caller until the engine has applied the definitions registered now", async () => {
    const folder = scratchFolder();
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const runtime = yield* Runtime.make({
          dataDirectory: folder,
          calls: noCalls,
          maxSteps: Effect.succeed(200),
        });
        const before: ReadonlyArray<Runtime.Defined> = [];
        const after = [definedAs([])];
        let registered = before;
        const current = Effect.sync(() => registered);
        yield* runtime.define(before);
        yield* runtime.caughtUp(current);
        registered = after;
        const waiting = yield* Effect.forkChild(runtime.caughtUp(current), {
          startImmediately: true,
        });
        const held = waiting.pollUnsafe() === undefined;
        yield* runtime.define(after);
        yield* Fiber.join(waiting);
        return held;
      }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
    );
    expect(result).toBe(true);
  });

  it("lets a waiting caller go when the registry returns to the list already applied", async () => {
    const folder = scratchFolder();
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const runtime = yield* Runtime.make({
          dataDirectory: folder,
          calls: noCalls,
          maxSteps: Effect.succeed(200),
        });
        const applied: ReadonlyArray<Runtime.Defined> = [];
        let registered = applied;
        const current = Effect.sync(() => registered);
        yield* runtime.define(applied);
        registered = [definedAs([])];
        const waiting = yield* Effect.forkChild(runtime.caughtUp(current), {
          startImmediately: true,
        });
        const held = waiting.pollUnsafe() === undefined;
        registered = applied;
        yield* runtime.define(applied);
        yield* Fiber.join(waiting);
        return held;
      }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
    );
    expect(result).toBe(true);
  });

  it("lets a waiting caller go when the runtime stops", async () => {
    const folder = scratchFolder();
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const scope = yield* Scope.make();
        const runtime = yield* Runtime.make({
          dataDirectory: folder,
          calls: noCalls,
          maxSteps: Effect.succeed(200),
        }).pipe(Scope.provide(scope));
        yield* runtime.define([]);
        const waiting = yield* Effect.forkChild(
          runtime
            .caughtUp(Effect.succeed([definedAs([])]))
            .pipe(
              Effect.andThen(
                runtime.withEngine((workflows) =>
                  workflows.start("naps", {}, { idempotencyKey: "k" }),
                ),
              ),
              Effect.flip,
            ),
          { startImmediately: true },
        );
        const held = waiting.pollUnsafe() === undefined;
        yield* Scope.close(scope, Exit.void);
        const started = yield* Fiber.join(waiting);
        return { held, started: started._tag };
      }).pipe(Effect.provide(TestClock.layer())),
    );
    expect(result).toEqual({ held: true, started: "EngineRestarted" });
  });
});
