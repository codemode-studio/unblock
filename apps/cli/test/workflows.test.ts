import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { DatabaseSync } from "node:sqlite";

import * as KernelClient from "@unblock/client";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { describe, expect, it, onTestFinished } from "vite-plus/test";

import { invoke, invokeAs, repository, why } from "./scripted-kernel.ts";
import {
  SLOW,
  home,
  space,
  log,
  logged,
  install,
  run,
  until,
  ready,
  type WorkflowRun,
  untilRun,
  start,
  get,
  counted,
  countOf,
  useWorkflowKernel,
} from "./workflows-kernel.ts";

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

interface Automation {
  readonly id: string;
  readonly lastRun: { readonly status: string } | null;
}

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

const runEnded = (runId: string) =>
  untilRun(runId, (each) => each.status !== "waiting" && each.status !== "running");

describe("workflows", () => {
  useWorkflowKernel();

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
          yield* invoke("workflows.signal", { runId: renamedRun, wait: "go", value: "go" });
          yield* invoke("workflows.signal", { runId: reshapedRun, wait: "go", value: "go" });
          const renamed = yield* runEnded(renamedRun);
          const reshaped = yield* runEnded(reshapedRun);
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
          return yield* Effect.gen(function* () {
            yield* until((all) => !all.has("workflow-fixture"));
            const retired = (yield* get(runId)).run;
            NodeFS.rmSync(parked, { recursive: true, force: true });
            install("workflow-fixture");
            yield* ready;
            yield* invoke("workflows.signal", { runId, wait: "go", value: "back" });
            const done = yield* untilRun(runId, (each) => each.status === "completed");
            return { retired, done };
          }).pipe(
            Effect.ensuring(
              Effect.gen(function* () {
                NodeFS.rmSync(parked, { recursive: true, force: true });
                if (
                  !NodeFS.existsSync(NodePath.join(space("workflow-fixture"), "extension.json"))
                ) {
                  install("workflow-fixture");
                  yield* Effect.ignore(ready);
                }
              }),
            ),
          );
        }),
      );
      expect(result.retired).toMatchObject({ status: "waiting", retired: true });
      expect(result.done.result).toBe("back then second");
      expect(countOf("unloaded")).toEqual(["first", "second"]);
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
          const placing = yield* start("call-high", {
            command: "extensions.add",
            input: { id: "placed", title: "Placed", files: { "src/index.ts": "" } },
          });
          const placingPaused = yield* untilRun(placing, (each) => each.status === "paused");
          yield* invoke("workflows.cancel", { runId: placing });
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
          return {
            above,
            readOnly,
            lowPaused,
            adminPaused,
            placingPaused,
            itselfPaused,
            started,
          };
        }),
      );
      expect(result.lowPaused.detail).toContain("needs the auto-accept-edits level");
      expect(result.adminPaused.detail).toContain("admin");
      expect(result.placingPaused.detail).toContain("extensions.add is not open to a run");
      expect(NodeFS.existsSync(space("placed"))).toBe(false);
      expect(result.itselfPaused.detail).toContain("no workflows.* command is open to a run");
      expect(result.started.runs).toHaveLength(3);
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
      onTestFinished(async () => {
        await run(invoke("settings.reset", { id: "workflows.maxRunning" }));
      });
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
          const subscribed = yield* Deferred.make<void>();
          const everyEnded = yield* Deferred.make<void>();
          const settle = Effect.suspend(() =>
            started.size === all && [...started].every((id) => ended.has(id))
              ? Deferred.succeed(everyEnded, undefined)
              : Effect.void,
          );
          yield* client["stream.subscribe"]({
            id: "workflows.all",
            input: {},
          }).pipe(
            Stream.tap(({ item }) => {
              const change = item as { _tag: string; runs?: ReadonlyArray<WorkflowRun> };
              if (change._tag !== "snapshot") return Effect.void;
              for (const each of change.runs ?? []) {
                if (each.workflow === "high" && each.status === "completed") {
                  ended.add(each.runId);
                }
              }
              return Deferred.succeed(subscribed, undefined);
            }),
            Stream.runForEach(({ item }) => {
              const change = item as { _tag: string; run?: WorkflowRun };
              if (change.run?.workflow === "high" && change.run.status === "completed") {
                ended.add(change.run.runId);
              }
              return settle;
            }),
            Effect.forkScoped,
          );
          yield* Deferred.await(subscribed);
          yield* Effect.forEach(
            Array.from({ length: all }, (_, index) => index),
            () => Effect.map(start("high", {}), (runId) => started.add(runId)),
            { concurrency: 16, discard: true },
          );
          yield* settle;
          yield* Deferred.await(everyEnded);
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
      onTestFinished(async () => {
        await run(
          Effect.all([
            invoke("settings.reset", { id: "workflows.maxSteps" }),
            invoke("settings.reset", { id: "workflows.maxRunning" }),
          ]),
        );
      });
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
