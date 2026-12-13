import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { DatabaseSync } from "node:sqlite";
import * as NodeURL from "node:url";

import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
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

const definedAs = (resumeAfter: ReadonlyArray<string>): Runtime.Defined => ({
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
          runtime.withEngine((workflows) => workflows.start("naps", {}, { idempotencyKey: "k" }), {
            name: "naps",
            version: 1,
          }),
        );
        return { started: started._tag, runs: yield* runtime.reads.list({ limit: 10 }) };
      }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
    );
    expect(result).toEqual({ started: "EngineRestarted", runs: [] });
  });
});
