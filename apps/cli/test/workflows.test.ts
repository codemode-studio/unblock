import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeReadline from "node:readline";
import { DatabaseSync } from "node:sqlite";
import * as NodeURL from "node:url";

import * as KernelClient from "@unblock/client";
import type { ExtensionStatus } from "@unblock/contracts/extension";
import * as NodeSocket from "@effect/platform-node/NodeSocket";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { afterAll, beforeAll, describe, expect, it, onTestFinished } from "vite-plus/test";

import { socketPaths } from "../src/paths.ts";
import "./fake-claude.ts";
import "./fake-codex.ts";
import "./fake-tailscale.ts";
import { invoke, invokeAs, repository, why } from "./scripted-kernel.ts";
import { runOptions } from "./test-signal.ts";

const REPO = NodeURL.fileURLToPath(new URL("../../../", import.meta.url));
const MAIN = NodePath.join(REPO, "apps/cli/src/main.ts");
const FIXTURES = NodeURL.fileURLToPath(new URL("./fixtures", import.meta.url));
const SLOW = { timeout: 90_000 };

let home: string;
let kernel: NodeChildProcess.ChildProcess;
const space = (id: string) => NodePath.join(home, "spaces", "default", "extensions", id);
const log: Array<string> = [];
const logWaiters = new Set<(line: string) => void>();

/** The next line the kernel logs that has every one of `parts`. */
const logged = (...parts: ReadonlyArray<string>) =>
  new Promise<string>((resolve) => {
    const waiter = (line: string) => {
      if (!parts.every((part) => line.includes(part))) return;
      logWaiters.delete(waiter);
      resolve(line);
    };
    logWaiters.add(waiter);
  });

/** Copies a fixture extension into the space, its manifest last. */
const install = (fixture: string, id = fixture) => {
  const from = NodePath.join(FIXTURES, fixture);
  NodeFS.cpSync(NodePath.join(from, "src"), NodePath.join(space(id), "src"), { recursive: true });
  NodeFS.copyFileSync(
    NodePath.join(from, "extension.json"),
    NodePath.join(space(id), "extension.json"),
  );
};

const startKernel = async () => {
  log.length = 0;
  kernel = NodeChildProcess.spawn(process.execPath, [MAIN, "serve", "--log-level", "debug"], {
    env: { ...process.env, UNBLOCK_HOME: home },
    stdio: ["ignore", "pipe", "inherit"],
  });
  const lines = NodeReadline.createInterface({ input: kernel.stdout! });
  lines.on("line", (line) => {
    log.push(line);
    for (const waiter of logWaiters) waiter(line);
  });
  await new Promise<void>((resolve, reject) => {
    lines.on("line", (line) => {
      if (line.includes("Kernel listening")) resolve();
    });
    kernel.once("exit", (code) => reject(new Error(`The kernel exited with code ${code}.`)));
  });
};

/** `un stop` on the home, as a person stops the kernel, waited for until the process is gone. */
const stopKernel = async (within = 60_000) => {
  const exited = new Promise((resolve) => kernel.once("exit", resolve));
  const stopped = NodeChildProcess.spawnSync(process.execPath, [MAIN, "stop"], {
    env: { ...process.env, UNBLOCK_HOME: home, UNBLOCK_MACHINE: "" },
    encoding: "utf8",
    timeout: within,
  });
  if (stopped.status !== 0) kernel.kill("SIGKILL");
  await exited;
  expect(stopped.status, stopped.stderr).toBe(0);
};

/** Kills the kernel by the PID it started with, as a crash ends it, waited for until it is gone. */
const killKernel = async () => {
  const exited = new Promise((resolve) => kernel.once("exit", resolve));
  kernel.kill("SIGKILL");
  await exited;
};

const run = <A, E>(effect: Effect.Effect<A, E, KernelClient.KernelClient | Scope.Scope>) =>
  Effect.runPromise(
    effect.pipe(
      Effect.provide(
        KernelClient.layerLocalSocket.pipe(
          Layer.provide(NodeSocket.layerNet({ path: socketPaths(home).socket })),
        ),
      ),
      Effect.scoped,
    ),
    runOptions(),
  );

const until = (predicate: (extensions: ReadonlyMap<string, ExtensionStatus>) => boolean) =>
  Effect.gen(function* () {
    const client = yield* KernelClient.KernelClient;
    yield* client["extension.watch"]().pipe(
      Stream.scan(
        (): ReadonlyMap<string, ExtensionStatus> => new Map(),
        (current, event) => {
          if (event._tag === "Snapshot") {
            return new Map(event.extensions.map((status) => [status.id, status]));
          }
          const next = new Map(current);
          if (event._tag === "Removed") next.delete(event.id);
          else next.set(event.status.id, event.status);
          return next;
        },
      ),
      Stream.drop(1),
      Stream.filter(predicate),
      Stream.runHead,
    );
  });

/** A space extension `id` defining `body`, its manifest at `version` written last. */
const writeDefinition = (id: string, version: string, body: string) => {
  NodeFS.mkdirSync(NodePath.join(space(id), "src"), { recursive: true });
  NodeFS.writeFileSync(
    NodePath.join(space(id), "src", "index.ts"),
    [
      'import * as Workflow from "@unblock/extension-workflows/workflow";',
      'import { Extension } from "@unblock/sdk";',
      'import * as Effect from "effect/Effect";',
      'import * as Schema from "effect/Schema";',
      `export default Extension.make({ activate: ${body} });`,
    ].join("\n"),
  );
  NodeFS.writeFileSync(
    NodePath.join(space(id), "extension.json"),
    JSON.stringify({ name: id, version }),
  );
};

const drifting = (name: string, step: string, returns: string, value: string) =>
  `Workflow.define("${name}", { version: 1, accessMode: "auto-accept-edits", payload: Schema.Struct({}), returns: Schema.String }, () => Effect.gen(function* () {
    yield* Workflow.step("${step}", { returns: ${returns} }, Effect.succeed(${value}));
    yield* Workflow.wait("go", { returns: Schema.String });
    return yield* Workflow.step("after", { returns: Schema.String }, Effect.succeed("done"));
  }))`;

const READY = ["threads", "projects", "scripted", "automations", "workflows", "workflow-fixture"];
const ready = until((all) => READY.every((id) => all.get(id)?.state === "active"));

interface Automation {
  readonly id: string;
  readonly lastRun: { readonly status: string } | null;
}

interface WorkflowRun {
  readonly runId: string;
  readonly endedAt: string | null;
  readonly workflow: string;
  readonly title: string;
  readonly status: string;
  readonly detail: string | null;
  readonly result: unknown;
  readonly retired: boolean;
}

interface Step {
  readonly name: string;
  readonly kind: string;
  readonly status: string;
  readonly attempts: number;
  readonly threadId: string | null;
  readonly result: unknown;
}

/** Waits, on the workflows' own stream, until `runId` satisfies `predicate`. */
const untilRun = (runId: string, predicate: (run: WorkflowRun) => boolean) =>
  Effect.gen(function* () {
    const client = yield* KernelClient.KernelClient;
    const known = new Map<string, WorkflowRun>();
    return yield* client["stream.subscribe"]({ id: "workflows.all", input: {} }).pipe(
      Stream.map(({ item }) => {
        // `workflows.all` declares this item's Schema.
        const change = item as
          | { _tag: "snapshot"; runs: ReadonlyArray<WorkflowRun> }
          | { _tag: "run"; run: WorkflowRun };
        if (change._tag === "snapshot") for (const each of change.runs) known.set(each.runId, each);
        else known.set(change.run.runId, change.run);
        return known.get(runId);
      }),
      Stream.filter((found): found is WorkflowRun => found !== undefined && predicate(found)),
      Stream.runHead,
      Effect.map(Option.getOrThrow),
    );
  });

/** Waits, on the thread's own stream, until its agent's turn is stored as running, which a restart continues. */
const turnRunning = (threadId: string) =>
  Effect.flatMap(KernelClient.KernelClient, (client) =>
    client["stream.subscribe"]({ id: "threads.thread", input: { threadId } }).pipe(
      Stream.filter(({ item }) => {
        // `threads.thread` declares these items' Schemas.
        const each = item as
          | { kind: "snapshot"; projection: { providerTurns: ReadonlyArray<{ status: string }> } }
          | { kind: "event"; event: { type: string; payload: { status?: string } } }
          | { kind: "other" };
        return each.kind === "snapshot"
          ? each.projection.providerTurns.some((turn) => turn.status === "running")
          : each.kind === "event" &&
              each.event.type === "provider-turn.updated" &&
              each.event.payload.status === "running";
      }),
      Stream.runHead,
    ),
  );

const start = (workflow: string, input: object) =>
  Effect.map(invoke<{ runId: string }>("workflows.start", { workflow, input }), (out) => out.runId);

const get = (runId: string) =>
  invoke<{
    run: WorkflowRun;
    steps: ReadonlyArray<Step>;
    questions: ReadonlyArray<{ name: string }>;
    startedBy: { who: string; thread?: string } | null;
  }>("workflows.get", { runId });

/** Waits for the engine to stop, failing with why instead of at the case's timeout. */
const engineStops = (stopped: Promise<string>) =>
  Effect.promise(() => stopped).pipe(
    Effect.timeoutOrElse({
      duration: "20 seconds",
      orElse: () => Effect.die(new Error("The workflow engine did not stop within 20 seconds.")),
    }),
  );

const engine = Effect.map(
  invoke<{ engine: string; workflows: ReadonlyArray<{ name: string }> }>("workflows.list", {}),
  (out) => out.engine,
);

const counted = (name: string) => NodePath.join(home, `${name}.count`);
const countOf = (name: string) =>
  NodeFS.existsSync(counted(name))
    ? NodeFS.readFileSync(counted(name), "utf8").trim().split("\n")
    : [];

const agentAt = (level: "read-only" | "auto-accept-edits" | "full-access") => ({
  who: "agent" as const,
  level,
  thread: "thread-of-an-agent",
});

const early = (runId: string, caller: "agent" | "person", choice: string) => {
  const input = { runId, wait: "approve", value: { choice } };
  return caller === "agent"
    ? invokeAs<{ delivery: string }>(agentAt("full-access"), "workflows.signal", input)
    : invoke<{ delivery: string }>("workflows.signal", input);
};

describe("workflows", () => {
  beforeAll(async () => {
    const scratch = NodePath.join(REPO, ".scratch", "tmp");
    NodeFS.mkdirSync(scratch, { recursive: true });
    home = NodeFS.mkdtempSync(NodePath.join(scratch, "workflows-"));
    install("scripted");
    install("workflow-fixture");
    await startKernel();
    await run(ready);
  }, 60_000);

  afterAll(async () => {
    if (kernel.exitCode === null && kernel.signalCode === null) await stopKernel();
    NodeFS.rmSync(home, { recursive: true, force: true });
  });

  it("lists what the space defines and follows runs without loading the engine", SLOW, async () => {
    const listed = await run(
      Effect.gen(function* () {
        const client = yield* KernelClient.KernelClient;
        yield* client["stream.subscribe"]({ id: "workflows.all", input: {} }).pipe(Stream.runHead);
        return yield* invoke<{
          engine: string;
          workflows: ReadonlyArray<{ name: string; accessMode: string }>;
        }>("workflows.list", {});
      }),
    );
    expect(listed.engine).toBe("unloaded");
    expect(listed.workflows.map((each) => [each.name, each.accessMode]).toSorted()).toEqual([
      ["agent", "auto-accept-edits"],
      ["asks", "auto-accept-edits"],
      ["asks-later", "auto-accept-edits"],
      ["call-high", "full-access"],
      ["call-low", "read-only"],
      ["echo", "auto-accept-edits"],
      ["flaky", "auto-accept-edits"],
      ["high", "full-access"],
      ["loop", "read-only"],
      ["naps", "auto-accept-edits"],
      ["relay", "full-access"],
      ["slow", "auto-accept-edits"],
      ["steps", "auto-accept-edits"],
      ["throws", "auto-accept-edits"],
      ["typed", "auto-accept-edits"],
      ["wrong", "auto-accept-edits"],
    ]);
    expect(log.some((line) => line.includes("workflow engine"))).toBe(false);
  });

  it(
    "continues a run after un stop from the step it was on, without running a finished step again",
    SLOW,
    async () => {
      const runId = await run(
        Effect.gen(function* () {
          const started = yield* start("steps", { counter: counted("steps") });
          yield* untilRun(started, (each) => each.status === "waiting" && each.detail === "go");
          return started;
        }),
      );
      expect(countOf("steps")).toEqual(["first"]);

      await stopKernel();
      await startKernel();
      const result = await run(
        Effect.gen(function* () {
          yield* ready;
          const stopped = logged("Stopped the workflow engine");
          yield* invoke("workflows.signal", { runId, wait: "go", value: "go" });
          const done = yield* untilRun(runId, (each) => each.status === "completed");
          yield* engineStops(stopped);
          return { done, steps: (yield* get(runId)).steps, engine: yield* engine };
        }),
      );
      expect(result.done).toMatchObject({ title: "Counted steps", result: "go then second" });
      expect(
        result.steps.map((step) => [step.name, step.kind, step.status, step.attempts]),
      ).toEqual([
        ["first", "step", "completed", 1],
        ["go", "wait", "completed", 1],
        ["nap", "sleep", "completed", 1],
        ["second", "step", "completed", 1],
      ]);
      expect(countOf("steps")).toEqual(["first", "second"]);
      expect(result.engine).toBe("idle");
    },
  );

  it(
    "stops within 15 seconds while a long step runs, closing the engine before its database",
    SLOW,
    async () => {
      const runId = await run(
        Effect.gen(function* () {
          const started = yield* start("slow", {});
          yield* untilRun(started, (each) => each.title === "Working");
          return started;
        }),
      );
      await stopKernel(15_000);
      const stopping = log.filter(
        (line) =>
          line.includes("PersistenceError") ||
          line.includes("Could not release shards") ||
          line.includes("Shard lock storage is unhealthy"),
      );
      await startKernel();
      await run(
        Effect.gen(function* () {
          yield* ready;
          yield* invoke("workflows.cancel", { runId });
          yield* untilRun(runId, (each) => each.status === "cancelled");
        }),
      );
      expect(stopping).toEqual([]);
    },
  );

  it(
    "closes the engine while runs wait only for a person or a deadline, and opens it again for them",
    SLOW,
    async () => {
      const result = await run(
        Effect.gen(function* () {
          const closedForQuestion = logged("Stopped the workflow engine");
          const asked = yield* start("asks", { counter: counted("closed") });
          yield* engineStops(closedForQuestion);
          const whileAsking = yield* engine;
          const reopened = logged("Started the workflow engine");
          yield* invoke("workflows.answer", { runId: asked, name: "approve", choice: "yes" });
          const reopenedLine = yield* Effect.promise(() => reopened);
          const answered = yield* untilRun(asked, (each) => each.status === "completed");

          const closedForSleep = logged("Stopped the workflow engine");
          const napping = yield* start("naps", { counter: counted("naps") });
          yield* engineStops(closedForSleep);
          const whileSleeping = yield* engine;
          const woke = yield* untilRun(napping, (each) => each.status === "completed");
          return { whileAsking, reopenedLine, answered, whileSleeping, woke };
        }),
      );
      expect(result.reopenedLine).not.toMatch(/command=|caller=/);
      expect(result.whileAsking).toBe("idle");
      expect(result.answered.result).toBe("yes");
      expect(result.whileSleeping).toBe("idle");
      expect(result.woke.result).toBe("woke");
    },
  );

  it(
    "keeps a question across un stop, and ends a run whose body breaks or returns the wrong shape",
    SLOW,
    async () => {
      const asked = await run(
        Effect.gen(function* () {
          const runId = yield* start("asks", { counter: counted("asked-across") });
          yield* untilRun(runId, (each) => each.detail === "approve");
          const broke = yield* start("throws", {});
          const wrongShape = yield* start("wrong", {});
          return {
            runId,
            broke: yield* untilRun(
              broke,
              (each) => each.status !== "running" && each.status !== "waiting",
            ),
            wrongShape: yield* untilRun(
              wrongShape,
              (each) => each.status !== "running" && each.status !== "waiting",
            ),
          };
        }),
      );
      await stopKernel();
      await startKernel();
      const result = await run(
        Effect.gen(function* () {
          yield* ready;
          const { questions } = yield* get(asked.runId);
          yield* invoke("workflows.answer", { runId: asked.runId, name: "approve", choice: "yes" });
          return {
            questions,
            done: yield* untilRun(asked.runId, (each) => each.status === "completed"),
          };
        }),
      );
      expect(result.questions.map((question) => question.name)).toEqual(["approve"]);
      expect(result.done.result).toBe("yes");
    },
  );

  it(
    "refuses a definition with a bad name, and goes on with a run whose definition changed without a version",
    SLOW,
    async () => {
      const result = await run(
        Effect.gen(function* () {
          writeDefinition(
            "badly",
            "0.1.0",
            `Workflow.define("bad name!", { version: 1, accessMode: "read-only", payload: Schema.Struct({}) }, () => Effect.void)`,
          );
          yield* until((all) => all.get("badly")?.state === "failed");
          const both = (version: string, renamed: string, returns: string, value: string) =>
            writeDefinition(
              "drift",
              version,
              `Effect.all([${drifting("drift", renamed, returns, value)}, ${drifting("reshaped", "first", returns, value)}], { discard: true })`,
            );
          both("0.1.0", "first", "Schema.String", '"one"');
          yield* until((all) => all.get("drift")?.version === "0.1.0");
          const renamedRun = yield* start("drift", {});
          const reshapedRun = yield* start("reshaped", {});
          yield* untilRun(renamedRun, (each) => each.detail === "go");
          yield* untilRun(reshapedRun, (each) => each.detail === "go");
          both("0.2.0", "renamed", "Schema.Number", "1");
          yield* until((all) => all.get("drift")?.version === "0.2.0");
          const ended = (runId: string) =>
            untilRun(runId, (each) => each.status !== "waiting" && each.status !== "running");
          yield* invoke("workflows.signal", { runId: renamedRun, wait: "go", value: "go" });
          yield* invoke("workflows.signal", { runId: reshapedRun, wait: "go", value: "go" });
          const renamed = yield* ended(renamedRun);
          const reshaped = yield* ended(reshapedRun);
          const steps = (yield* get(renamedRun)).steps.map((step) => step.name);
          for (const each of [renamed, reshaped]) {
            if (each.endedAt === null) yield* invoke("workflows.cancel", { runId: each.runId });
          }
          NodeFS.rmSync(space("badly"), { recursive: true, force: true });
          NodeFS.rmSync(space("drift"), { recursive: true, force: true });
          return { renamed, reshaped, steps };
        }),
      );
      expect(result.renamed.status).toBe("completed");
      expect(result.steps).toEqual(["first", "go", "renamed", "after"]);
      expect(result.reshaped.status).toBe("paused");
    },
  );

  it(
    "pauses a run at a failed step until it is resumed, then runs only that step again",
    SLOW,
    async () => {
      const result = await run(
        Effect.gen(function* () {
          const runId = yield* start("flaky", { counter: counted("flaky") });
          const paused = yield* untilRun(runId, (each) => each.status === "paused");
          NodeFS.writeFileSync(`${counted("flaky")}.ok`, "");
          yield* invoke("workflows.resume", { runId });
          const done = yield* untilRun(runId, (each) => each.status === "completed");
          return { paused, done };
        }),
      );
      expect(result.paused.detail).toContain("the dependency is down");
      expect(result.done.result).toBe("recovered");
      expect(countOf("flaky")).toEqual(["before", "flaky", "flaky"]);
    },
  );

  it("waits for a person to answer a question, which an agent may not do", SLOW, async () => {
    const result = await run(
      Effect.gen(function* () {
        const runId = yield* start("asks", { counter: counted("asks") });
        yield* untilRun(runId, (each) => each.status === "waiting");
        const asked = yield* get(runId);
        const answering = yield* why(
          invokeAs(agentAt("full-access"), "workflows.answer", {
            runId,
            name: "approve",
            choice: "yes",
          }),
        );
        const signalling = yield* why(
          invokeAs(agentAt("full-access"), "workflows.signal", {
            runId,
            wait: "approve",
            value: { choice: "yes" },
          }),
        );
        yield* invoke("workflows.answer", { runId, name: "approve", choice: "yes" });
        const done = yield* untilRun(runId, (each) => each.status === "completed");
        return { asked, answering, signalling, done };
      }),
    );
    expect(result.asked.questions.map((question) => question.name)).toEqual(["approve"]);
    expect(result.answering).toContain("workflows.answer");
    expect(result.signalling).toContain("answer it with workflows.answer");
    expect(result.done.result).toBe("yes");
    expect(countOf("asks")).toEqual(["after yes"]);
  });

  it(
    "drops an agent's signal kept for a question before it opened, and takes a person's",
    SLOW,
    async () => {
      const result = await run(
        Effect.gen(function* () {
          const byAgent = yield* start("asks-later", { counter: counted("asks-later") });
          const byPerson = yield* start("asks-later", { counter: counted("asks-later") });
          yield* untilRun(byAgent, (each) => each.detail === "go");
          yield* untilRun(byPerson, (each) => each.detail === "go");
          const kept = [
            (yield* early(byAgent, "agent", "yes")).delivery,
            (yield* early(byPerson, "person", "yes")).delivery,
          ];
          yield* invoke("workflows.signal", { runId: byAgent, wait: "go", value: "go" });
          yield* invoke("workflows.signal", { runId: byPerson, wait: "go", value: "go" });
          const personDone = yield* untilRun(byPerson, (each) => each.status === "completed");
          yield* untilRun(byAgent, (each) => each.detail === "approve");
          const asked = yield* get(byAgent);
          yield* invoke("workflows.answer", { runId: byAgent, name: "approve", choice: "no" });
          const agentDone = yield* untilRun(byAgent, (each) => each.status === "completed");
          return { kept, asked, personDone, agentDone };
        }),
      );
      expect(result.kept).toEqual(["buffered", "buffered"]);
      expect(result.personDone.result).toBe("yes");
      expect(result.asked.questions.map((question) => question.name)).toEqual(["approve"]);
      expect(result.agentDone.result).toBe("no");
    },
  );

  it("runs an agent step as a turn in a thread and returns what the agent said", SLOW, async () => {
    const result = await run(
      Effect.gen(function* () {
        const folder = repository(NodePath.join(home, "monodrive"));
        const { project } = yield* invoke<{ project: { id: string } }>("projects.add", { folder });
        const runId = yield* start("agent", { project: project.id });
        const turn = yield* invoke<{ turn: number; text: string }>("scripted.next-turn", {
          workflowRunId: runId,
        });
        yield* invoke("scripted.text", {
          turn: turn.turn,
          itemId: "answer",
          text: "It looks right.",
          completed: true,
        });
        yield* invoke("scripted.complete", { turn: turn.turn });
        const done = yield* untilRun(runId, (each) => each.status === "completed");
        return { turn, done, steps: (yield* get(runId)).steps };
      }),
    );
    expect(result.turn.text).toBe("Review what changed.");
    expect(result.done.result).toBe("It looks right.");
    expect(result.steps).toMatchObject([
      { name: "review", kind: "agent", status: "completed", threadId: expect.any(String) },
    ]);
  });

  it(
    "resends an agent step after each of three stops with thread continuation off, cancels the active turn and respects a person's Stop",
    { timeout: 300_000 },
    async () => {
      const id = "threads.continueAfterRestart";
      onTestFinished(async () => {
        await run(invoke("settings.reset", { id }));
      });
      const { runId, threadId, cancelled, cancelledThread } = await run(
        Effect.gen(function* () {
          yield* invoke("settings.set", { id, value: false });
          const folder = repository(NodePath.join(home, "bot-box"));
          const { project } = yield* invoke<{ project: { id: string } }>("projects.add", {
            folder,
          });
          const first = yield* start("agent", { project: project.id });
          yield* invoke("scripted.next-turn", { workflowRunId: first });
          const [step] = (yield* get(first)).steps;
          const second = yield* start("agent", { project: project.id });
          yield* invoke("scripted.next-turn", { workflowRunId: second });
          const [cancelledStep] = (yield* get(second)).steps;
          return {
            runId: first,
            threadId: step?.threadId ?? "",
            cancelled: second,
            cancelledThread: cancelledStep?.threadId ?? "",
          };
        }),
      );
      await stopKernel();
      await startKernel();
      const result = await run(
        Effect.gen(function* () {
          yield* ready;
          const turn = yield* invoke<{ turn: number; text: string; runId: string }>(
            "scripted.next-turn",
            { threadId },
          );
          yield* invoke("scripted.next-turn", { threadId: cancelledThread });
          yield* invoke("workflows.cancel", { runId: cancelled });
          yield* untilRun(cancelled, (each) => each.status === "cancelled");
          const stoppedAgain = yield* invoke<{ status: string }>("threads.wait", {
            threadId: cancelledThread,
            timeoutSeconds: 60,
          });
          return { turn, stoppedAgain: stoppedAgain.status };
        }),
      );
      const restartAndTake = async () => {
        await stopKernel();
        await startKernel();
        return run(
          Effect.gen(function* () {
            yield* ready;
            return yield* invoke<{ turn: number; text: string; runId: string }>(
              "scripted.next-turn",
              { threadId },
            );
          }),
        );
      };
      const second = await restartAndTake();
      const turn = await restartAndTake();
      const resent = [result.turn, second, turn];
      const ended = await run(
        Effect.gen(function* () {
          yield* invoke("scripted.text", {
            turn: turn.turn,
            itemId: "answer",
            text: "Reviewed after a restart.",
            completed: true,
          });
          yield* invoke("scripted.complete", { turn: turn.turn });
          const done = yield* untilRun(runId, (each) => each.status === "completed");
          const steps = (yield* get(runId)).steps;

          const { recentRuns } = yield* invoke<{ recentRuns: ReadonlyArray<{ runId: string }> }>(
            "threads.read",
            { threadId, runLimit: 10 },
          );
          const stopped = yield* start("agent", { project: NodePath.join(home, "bot-box") });
          yield* invoke("scripted.next-turn", { workflowRunId: stopped });
          const [step] = (yield* get(stopped)).steps;
          yield* invoke("threads.interrupt", { threadId: step?.threadId ?? "" });
          const paused = yield* untilRun(stopped, (each) => each.status === "paused");
          yield* invoke("workflows.cancel", { runId: stopped });
          return { done, steps, paused, recentRuns };
        }),
      );
      for (const each of resent) {
        expect(each.text).toMatch(/cut off when Unblock restarted.*Review what changed\./s);
      }
      expect(new Set(resent.map((each) => each.runId)).size).toBe(3);
      expect(ended.recentRuns.map((each) => each.runId)).toEqual([
        turn.runId,
        second.runId,
        result.turn.runId,
        expect.any(String),
      ]);
      expect(result.stoppedAgain).toBe("interrupted");
      expect(ended.done.result).toBe("Reviewed after a restart.");
      expect(ended.steps.map((step) => step.threadId)).toEqual([threadId]);
      expect(ended.paused.detail).toContain("interrupted");
    },
  );

  it(
    "follows completed and cancelled agent steps across thread continuations after a crash",
    { timeout: 180_000 },
    async () => {
      const { runId, threadId, cancelled, cancelledThread } = await run(
        Effect.gen(function* () {
          const folder = repository(NodePath.join(home, "configs"));
          const { project } = yield* invoke<{ project: { id: string } }>("projects.add", {
            folder,
          });
          const started = yield* start("agent", { project: project.id });
          yield* invoke("scripted.next-turn", { workflowRunId: started });
          const [step] = (yield* get(started)).steps;
          const stepThread = step?.threadId ?? "";
          yield* turnRunning(stepThread);
          const other = yield* start("agent", { project: project.id });
          yield* invoke("scripted.next-turn", { workflowRunId: other });
          const otherThread = (yield* get(other)).steps[0]?.threadId ?? "";
          yield* turnRunning(otherThread);
          return {
            runId: started,
            threadId: stepThread,
            cancelled: other,
            cancelledThread: otherThread,
          };
        }),
      );
      await killKernel();
      await startKernel();
      const result = await run(
        Effect.gen(function* () {
          yield* ready;
          const turn = yield* invoke<{ turn: number; text: string }>("scripted.next-turn", {
            threadId,
          });
          const resumed = yield* invoke<{ text: string }>("scripted.next-turn", {
            threadId: cancelledThread,
          });
          yield* turnRunning(cancelledThread);
          yield* invoke("workflows.cancel", { runId: cancelled });
          yield* untilRun(cancelled, (each) => each.status === "cancelled");
          const stopped = yield* invoke<{ status: string }>("threads.wait", {
            threadId: cancelledThread,
            timeoutSeconds: 5,
          });
          yield* invoke("scripted.text", {
            turn: turn.turn,
            itemId: "answer",
            text: "Reviewed after a crash.",
            completed: true,
          });
          yield* invoke("scripted.complete", { turn: turn.turn });
          const done = yield* untilRun(runId, (each) => each.status === "completed");
          const read = yield* invoke<{ recentRuns: ReadonlyArray<{ status: string }> }>(
            "threads.read",
            { threadId, runLimit: 10 },
          );
          return { resumed, stopped, turn, done, runs: read.recentRuns.map((each) => each.status) };
        }),
      );
      expect(result.resumed.text).toContain("Continue where you left off.");
      expect(result.stopped.status).toBe("interrupted");
      expect(result.turn.text).toContain("Continue where you left off.");
      expect(result.done.result).toBe("Reviewed after a crash.");
      expect(result.runs).toHaveLength(2);
      expect(result.runs[0]).toBe("completed");
    },
  );

  it(
    "starts a step whose thread was deleted on a new thread when its run is resumed",
    SLOW,
    async () => {
      const result = await run(
        Effect.gen(function* () {
          const folder = repository(NodePath.join(home, "unblock"));
          const { project } = yield* invoke<{ project: { id: string } }>("projects.add", {
            folder,
          });
          const runId = yield* start("agent", { project: project.id });
          yield* invoke("scripted.next-turn", { workflowRunId: runId });
          const [step] = (yield* get(runId)).steps;
          const deleted = step?.threadId ?? "";
          yield* invoke("threads.delete", { threadId: deleted });
          const paused = yield* untilRun(runId, (each) => each.status === "paused");
          yield* invoke("workflows.resume", { runId });
          const turn = yield* invoke<{ turn: number; text: string }>("scripted.next-turn", {
            workflowRunId: runId,
          });
          yield* invoke("scripted.text", {
            turn: turn.turn,
            itemId: "answer",
            text: "Reviewed on a new thread.",
            completed: true,
          });
          yield* invoke("scripted.complete", { turn: turn.turn });
          const done = yield* untilRun(runId, (each) => each.status === "completed");
          const [after] = (yield* get(runId)).steps;
          return { deleted, paused, done, threadId: after?.threadId };
        }),
      );
      expect(result.paused.detail).toContain(result.deleted);
      expect(result.done.result).toBe("Reviewed on a new thread.");
      expect(result.threadId).not.toBe(result.deleted);
    },
  );

  it(
    "asks an agent step for a typed result as large as a run's result may be, in a thread kept out of the thread list",
    SLOW,
    async () => {
      const result = await run(
        Effect.gen(function* () {
          const { project } = yield* invoke<{ project: { id: string } }>("projects.add", {
            folder: repository(NodePath.join(home, "fsearch")),
          });
          const runId = yield* start("typed", { project: project.id });
          const turn = yield* invoke<{ turn: number; text: string }>("scripted.next-turn", {
            workflowRunId: runId,
          });
          const [step] = (yield* get(runId)).steps;
          const threadId = step?.threadId ?? "";
          const listed = yield* invoke<{ threads: ReadonlyArray<{ threadId: string }> }>(
            "threads.list",
            {},
          );
          yield* invokeAs(
            { who: "agent", level: "auto-accept-edits", thread: threadId },
            "threads.submitOutput",
            { json: JSON.stringify({ count: 3, note: "n".repeat(31_000) }) },
          );
          yield* invoke("scripted.complete", { turn: turn.turn });
          const done = yield* untilRun(runId, (each) => each.status === "completed");
          return { turn, listed, threadId, done };
        }),
      );
      expect(result.turn.text).toContain("Count the files.");
      expect(result.listed.threads.map((thread) => thread.threadId)).not.toContain(result.threadId);
      expect(result.done.result).toBe(3);
    },
  );

  it("starts a run from an automation whose action is workflows.start", SLOW, async () => {
    const result = await run(
      Effect.gen(function* () {
        const { project } = yield* invoke<{ project: { id: string } }>("projects.add", {
          folder: repository(NodePath.join(home, "vorea")),
        });
        const { automation } = yield* invoke<{ automation: { id: string } }>("automations.create", {
          name: "Nightly steps",
          triggers: [{ kind: "manual" }],
          projectId: project.id,
          accessMode: "auto-accept-edits",
          action: {
            kind: "command",
            command: "workflows.start",
            input: { workflow: "steps", input: { counter: counted("automated") } },
          },
        });
        yield* invoke("automations.run", { automationId: automation.id });
        const client = yield* KernelClient.KernelClient;
        yield* client["stream.subscribe"]({ id: "automations.all", input: {} }).pipe(
          Stream.filter(({ item }) => {
            // `automations.all` declares this item's Schema.
            const change = item as {
              _tag: string;
              document?: Automation;
              documents?: ReadonlyArray<Automation>;
            };
            const documents =
              change._tag === "Snapshot" ? (change.documents ?? []) : [change.document];
            return documents.some(
              (each) => each?.id === automation.id && each.lastRun?.status === "succeeded",
            );
          }),
          Stream.runHead,
        );
        const [ran] = (yield* invoke<{
          runs: ReadonlyArray<{ status: string; result?: { runId?: string } }>;
        }>("automations.runs", { automationId: automation.id })).runs;
        const runId = ran?.result?.runId ?? "";
        yield* untilRun(runId, (each) => each.detail === "go");
        yield* invoke("workflows.signal", { runId, wait: "go", value: "nightly" });
        const done = yield* untilRun(runId, (each) => each.status === "completed");
        return { ran, done, startedBy: (yield* get(runId)).startedBy };
      }),
    );
    expect(result.ran?.status).toBe("succeeded");
    expect(result.done.result).toBe("nightly then second");
    expect(result.startedBy).toEqual({ who: "automation" });
    expect(countOf("automated")).toEqual(["first", "second"]);
  });

  it("cancels a waiting run an agent started, which runs nothing more", SLOW, async () => {
    const result = await run(
      Effect.gen(function* () {
        const { runId } = yield* invokeAs<{ runId: string }>(
          agentAt("auto-accept-edits"),
          "workflows.start",
          { workflow: "steps", input: { counter: counted("cancelled") } },
        );
        yield* untilRun(runId, (each) => each.detail === "go");
        const { startedBy } = yield* get(runId);
        yield* invoke("workflows.cancel", { runId, reason: "not needed" });
        return { startedBy, ended: yield* untilRun(runId, (each) => each.status === "cancelled") };
      }),
    );
    expect(result.startedBy).toEqual({ who: "agent", thread: "thread-of-an-agent" });
    expect(result.ended.detail).toBe("not needed");
    expect(countOf("cancelled")).toEqual(["first"]);
  });

  it(
    "keeps a run whose definition's extension unloads, and goes on once it loads again",
    SLOW,
    async () => {
      const result = await run(
        Effect.gen(function* () {
          const runId = yield* start("steps", { counter: counted("unloaded") });
          yield* untilRun(runId, (each) => each.detail === "go");
          const parked = NodePath.join(home, "parked-fixture");
          NodeFS.renameSync(space("workflow-fixture"), parked);
          yield* until((all) => !all.has("workflow-fixture"));
          const retired = (yield* get(runId)).run;
          NodeFS.rmSync(parked, { recursive: true, force: true });
          install("workflow-fixture");
          yield* ready;
          yield* invoke("workflows.signal", { runId, wait: "go", value: "back" });
          const done = yield* untilRun(runId, (each) => each.status === "completed");
          return { retired, done };
        }),
      );
      expect(result.retired).toMatchObject({ status: "waiting", retired: true });
      expect(result.done.result).toBe("back then second");
      expect(countOf("unloaded")).toEqual(["first", "second"]);
    },
  );

  it(
    "restarts the engine under runs that call into it, and un stop returns while they do",
    { timeout: 240_000 },
    async () => {
      let waitingRun: string | undefined;
      onTestFinished(async () => {
        for (const index of [0, 1, 2])
          NodeFS.writeFileSync(`${counted(`relay-${index}`)}.stop`, "");
        if (!NodeFS.existsSync(NodePath.join(space("workflow-fixture"), "extension.json"))) {
          install("workflow-fixture");
          await run(ready);
        }
        if (waitingRun !== undefined)
          await run(Effect.ignore(invoke("workflows.cancel", { runId: waitingRun })));
      });
      const { target, relays } = await run(
        Effect.gen(function* () {
          const waiting = yield* start("steps", { counter: counted("relay-target") });
          waitingRun = waiting;
          yield* untilRun(waiting, (each) => each.detail === "go");
          const relaying = logged("scripted.call");
          const started = yield* Effect.all(
            [0, 1, 2].map((index) =>
              start("relay", { counter: counted(`relay-${index}`), runId: waiting }),
            ),
          );
          yield* Effect.promise(() => relaying);
          const parked = NodePath.join(home, "parked-relay");
          NodeFS.renameSync(space("workflow-fixture"), parked);
          yield* until((all) => !all.has("workflow-fixture"));
          NodeFS.rmSync(parked, { recursive: true, force: true });
          const again = logged("scripted.call");
          install("workflow-fixture");
          yield* ready;
          yield* Effect.promise(() => again);
          return { target: waiting, relays: started };
        }),
      );

      await stopKernel();
      await startKernel();
      const ended = await run(
        Effect.gen(function* () {
          yield* ready;
          for (const index of [0, 1, 2])
            NodeFS.writeFileSync(`${counted(`relay-${index}`)}.stop`, "");
          const done = yield* Effect.all(
            relays.map((runId) => untilRun(runId, (each) => each.status === "completed")),
          );
          yield* invoke("workflows.cancel", { runId: target });
          return done;
        }),
      );
      expect(ended.map((each) => each.status)).toEqual(["completed", "completed", "completed"]);
    },
  );

  it(
    "refuses a caller below a workflow's access mode, holds its steps' commands to it, and refuses them workflows.*",
    SLOW,
    async () => {
      const result = await run(
        Effect.gen(function* () {
          const above = yield* why(
            invokeAs(agentAt("auto-accept-edits"), "workflows.start", {
              workflow: "high",
              input: {},
            }),
          );
          const readOnly = yield* why(
            invokeAs(agentAt("read-only"), "workflows.start", {
              workflow: "steps",
              input: { counter: counted("refused") },
            }),
          );
          const low = yield* start("call-low", {
            command: "projects.add",
            input: { folder: NodePath.join(home, "monodrive") },
          });
          const admin = yield* start("call-high", {
            command: "settings.set",
            input: { id: "workflows.maxSteps", value: 1 },
          });
          const itself = yield* start("call-high", {
            command: "workflows.start",
            input: { workflow: "call-high", input: { command: "projects.list", input: {} } },
          });
          const itselfPaused = yield* untilRun(itself, (each) => each.status === "paused");
          yield* invoke("workflows.cancel", { runId: itself });
          const started = yield* invoke<{ runs: ReadonlyArray<unknown> }>("workflows.runs", {
            workflow: "call-high",
          });
          const lowPaused = yield* untilRun(low, (each) => each.status === "paused");
          const adminPaused = yield* untilRun(admin, (each) => each.status === "paused");
          yield* invoke("workflows.cancel", { runId: low });
          yield* invoke("workflows.cancel", { runId: admin });
          return { above, readOnly, lowPaused, adminPaused, itselfPaused, started };
        }),
      );
      expect(result.lowPaused.detail).toContain("needs the auto-accept-edits level");
      expect(result.adminPaused.detail).toContain("admin");
      expect(result.itselfPaused.detail).toContain("no workflows.* command is open to a run");
      expect(result.started.runs).toHaveLength(2);
      expect(result.above).toContain("full-access");
      expect(result.readOnly).toContain("needs the auto-accept-edits level");
      expect(countOf("refused")).toEqual([]);
    },
  );

  it(
    "refuses an input, a signal or an answer past 32,000 characters, and pauses at a step's",
    SLOW,
    async () => {
      const result = await run(
        Effect.gen(function* () {
          const over = "x".repeat(32_001);
          const input = yield* why(start("echo", { text: over }));
          const runId = yield* start("echo", { text: "", size: 32_001 });
          const paused = yield* untilRun(runId, (each) => each.status === "paused");
          const signal = yield* why(
            invoke("workflows.signal", { runId, wait: "later", value: over }),
          );
          const answer = yield* why(
            invoke("workflows.answer", { runId, name: "approve", choice: "yes", reason: over }),
          );
          yield* invoke("workflows.cancel", { runId });
          return { input, paused, signal, answer };
        }),
      );
      expect(result.input).toContain("at most 32000");
      expect(result.paused.detail).toContain("at most 32000");
      expect(result.signal).toContain("at most 32000");
      expect(result.answer).toContain("at most 32000");
    },
  );

  it(
    "lists a workflow's runs past the newest 500 of all, and keeps its newest 100 finished",
    { timeout: 240_000 },
    async () => {
      const result = await run(
        Effect.gen(function* () {
          yield* invoke("settings.set", { id: "workflows.maxRunning", value: 64 });
          const older = yield* start("steps", { counter: counted("older") });
          yield* untilRun(older, (each) => each.detail === "go");
          yield* invoke("workflows.cancel", { runId: older });
          const before = yield* invoke<{ runs: ReadonlyArray<WorkflowRun> }>("workflows.runs", {
            workflow: "steps",
            limit: 200,
          });
          const client = yield* KernelClient.KernelClient;
          const ended = new Set<string>();
          const started = new Set<string>();
          const all = 501;
          const following = yield* client["stream.subscribe"]({
            id: "workflows.all",
            input: {},
          }).pipe(
            Stream.filter(({ item }) => {
              // `workflows.all` declares this item's Schema.
              const change = item as { _tag: string; run?: WorkflowRun };
              if (change.run?.workflow === "high" && change.run.status === "completed") {
                ended.add(change.run.runId);
              }
              return started.size === all && [...started].every((id) => ended.has(id));
            }),
            Stream.runHead,
            Effect.forkScoped,
          );
          yield* Effect.forEach(
            Array.from({ length: all }, (_, index) => index),
            () => Effect.map(start("high", {}), (runId) => started.add(runId)),
            { concurrency: 16, discard: true },
          );
          yield* Fiber.join(following);
          const after = yield* invoke<{ runs: ReadonlyArray<WorkflowRun> }>("workflows.runs", {
            workflow: "steps",
            limit: 200,
          });
          const database = new DatabaseSync(
            NodePath.join(home, "spaces", "default", "data", "workflows", "workflows.sqlite"),
          );
          database.exec("PRAGMA busy_timeout = 5000");
          database
            .prepare(
              "UPDATE workflow_runs SET engine_pruned_at = ended_at WHERE ended_at IS NOT NULL",
            )
            .run();
          database.close();
          const pruned = logged("Pruned", "finished runs of workflow high");
          const last = yield* start("high", {});
          yield* untilRun(last, (each) => each.status === "completed");
          yield* Effect.promise(() => pruned);
          const kept = yield* invoke<{ runs: ReadonlyArray<WorkflowRun> }>("workflows.runs", {
            workflow: "high",
            limit: 200,
          });
          yield* invoke("settings.set", { id: "workflows.maxRunning", value: 4 });
          return { before: before.runs.length, after: after.runs.length, kept: kept.runs.length };
        }),
      );
      expect(result.before).toBeGreaterThan(0);
      expect(result.after).toBe(result.before);
      expect(result.kept).toBe(100);
    },
  );

  it(
    "pauses a run at its step cap, and refuses a start past the runs cap, also among starts that arrive together",
    SLOW,
    async () => {
      const result = await run(
        Effect.gen(function* () {
          yield* invoke("settings.set", { id: "workflows.maxSteps", value: 3 });
          const looping = yield* start("loop", { counter: counted("loop") });
          const capped = yield* untilRun(looping, (each) => each.status === "paused");

          yield* invoke("settings.set", { id: "workflows.maxRunning", value: 1 });
          const first = yield* start("steps", { counter: counted("capped") });
          yield* untilRun(first, (each) => each.detail === "go");
          const refused = yield* why(start("steps", { counter: counted("capped") }));
          yield* invoke("workflows.cancel", { runId: first });
          yield* invoke("workflows.cancel", { runId: looping });

          const going = (yield* invoke<{ runs: ReadonlyArray<WorkflowRun> }>("workflows.runs", {
            limit: 200,
          })).runs.filter(
            (each) => !each.retired && (each.status === "running" || each.status === "waiting"),
          ).length;
          yield* invoke("settings.set", { id: "workflows.maxRunning", value: going + 4 });
          const together = yield* Effect.all(
            Array.from({ length: 12 }, () =>
              Effect.exit(start("steps", { counter: counted("together") })),
            ),
            { concurrency: "unbounded" },
          );
          const accepted = together.flatMap((exit) =>
            exit._tag === "Success" ? [exit.value] : [],
          );
          for (const runId of accepted) yield* invoke("workflows.cancel", { runId });
          return { capped, refused, accepted: accepted.length };
        }),
      );
      expect(result.capped.detail).toContain("cap of 3 steps");
      expect(countOf("loop")).toEqual(["step-0", "step-1", "step-2"]);
      expect(result.refused).toContain("workflows.maxRunning");
      expect(result.accepted).toBe(4);
    },
  );
});
