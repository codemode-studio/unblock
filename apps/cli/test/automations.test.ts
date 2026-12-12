import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeReadline from "node:readline";
import * as NodeURL from "node:url";

import * as KernelClient from "@unblock/client";
import type { ExtensionStatus } from "@unblock/contracts/extension";
import * as NodeSocket from "@effect/platform-node/NodeSocket";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";

import { socketPaths } from "../src/paths.ts";
import "./fakeClaude.ts";
import "./fakeCodex.ts";
import "./fakeTailscale.ts";
import { invoke, invokeAs, repository, scripted, why } from "./scriptedKernel.ts";

const REPO = NodeURL.fileURLToPath(new URL("../../../", import.meta.url));
const MAIN = NodePath.join(REPO, "apps/cli/src/main.ts");
const SCRIPTED = NodeURL.fileURLToPath(new URL("./fixtures/scripted", import.meta.url));
const SLOW = { timeout: 60_000 };

let home: string;
let kernel: NodeChildProcess.ChildProcess;
const space = (id: string) => NodePath.join(home, "spaces", "default", "extensions", id);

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

const startKernel = async () => {
  kernel = NodeChildProcess.spawn(process.execPath, [MAIN, "serve", "--log-level", "debug"], {
    env: { ...process.env, UNBLOCK_HOME: home },
    stdio: ["ignore", "pipe", "inherit"],
  });
  const lines = NodeReadline.createInterface({ input: kernel.stdout! });
  lines.on("line", (line) => {
    for (const waiter of logWaiters) waiter(line);
  });
  await new Promise<void>((resolve, reject) => {
    lines.on("line", (line) => {
      if (line.includes("Kernel listening")) resolve();
    });
    kernel.once("exit", (code) => reject(new Error(`The kernel exited with code ${code}.`)));
  });
};

const stopKernel = async () => {
  const exited = new Promise((resolve) => kernel.once("exit", resolve));
  kernel.kill();
  await exited;
};

const run = <A, E>(effect: Effect.Effect<A, E, KernelClient.KernelClient | Scope.Scope>) =>
  Effect.runPromise(
    effect.pipe(
      Effect.provide(
        KernelClient.layerSocket.pipe(
          Layer.provide(NodeSocket.layerNet({ path: socketPaths(home).socket })),
        ),
      ),
      Effect.scoped,
    ),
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

const ready = until((all) =>
  ["threads", "projects", "scripted", "automations"].every((id) => all.get(id)?.state === "active"),
);

interface Run {
  readonly id: string;
  readonly status: string;
  readonly threadId: string | null;
  readonly triggerId: string;
  readonly error: string | null;
  readonly data?: { readonly threadId?: string };
  readonly depth: number;
}

interface Automation {
  readonly id: string;
  readonly name: string;
  readonly createdBy: { readonly who: string; readonly thread?: string };
  readonly updatedBy: { readonly who: string; readonly thread?: string };
  readonly lastRun: Run | null;
}

const nextTurn = invoke<{ turn: number; text: string }>("scripted.next-turn", {});
const complete = (turn: number) => invoke("scripted.complete", { turn });

/** Waits, on the automations' own stream, until `automationId` satisfies `predicate`. */
const untilAutomation = (automationId: string, predicate: (automation: Automation) => boolean) =>
  Effect.gen(function* () {
    const client = yield* KernelClient.KernelClient;
    const known = new Map<string, Automation>();
    return yield* client["stream.subscribe"]({ id: "automations.all", input: {} }).pipe(
      Stream.map(({ item }) => {
        // `automations.all` declares this item's Schema.
        const change = item as
          | { _tag: "Snapshot"; documents: ReadonlyArray<Automation> }
          | { _tag: "Put"; document: Automation }
          | { _tag: "Deleted"; key: string };
        if (change._tag === "Snapshot") {
          for (const each of change.documents) known.set(each.id, each);
        } else if (change._tag === "Put") known.set(change.document.id, change.document);
        return known.get(automationId);
      }),
      Stream.filter((automation) => automation !== undefined && predicate(automation)),
      Stream.runHead,
      Effect.map(Option.getOrUndefined),
    );
  });

const runsOf = (automationId: string) =>
  Effect.map(invoke<{ runs: ReadonlyArray<Run> }>("automations.runs", { automationId }), (out) =>
    out.runs.toReversed(),
  );

const added = (name: string) =>
  Effect.map(
    invoke<{ project: { id: string } }>("projects.add", {
      folder: repository(NodePath.join(home, name)),
    }),
    ({ project }) => project.id,
  );

let projectId: string;
let otherProjectId: string;

const automation = (fields: object) =>
  invoke<{ automation: Automation }>("automations.create", {
    name: "Nightly review",
    triggers: [{ kind: "manual" }],
    prompt: "Review what changed.",
    projectId,
    modelSelection: scripted,
    accessMode: "auto-accept-edits",
    workspace: "folder",
    ...fields,
  });

/** A person's thread in `project` that runs once and ends. */
const personThread = (project: string, text: string) =>
  Effect.gen(function* () {
    const { project: shell } = yield* invoke<{ project: { workspaceRoot: string } }>(
      "projects.get",
      { projectId: project },
    );
    const { threadId } = yield* invoke<{ threadId: string }>("threads.create", {
      folder: shell.workspaceRoot,
      modelSelection: scripted,
      accessMode: "auto-accept-edits",
      workspace: { type: "folder" },
    });
    yield* invoke("threads.send", { threadId, text });
    yield* complete((yield* nextTurn).turn);
    return threadId;
  });

describe("automations", () => {
  beforeAll(async () => {
    const scratch = NodePath.join(REPO, ".scratch", "tmp");
    NodeFS.mkdirSync(scratch, { recursive: true });
    home = NodeFS.mkdtempSync(NodePath.join(scratch, "automations-"));
    NodeFS.cpSync(NodePath.join(SCRIPTED, "src"), NodePath.join(space("scripted"), "src"), {
      recursive: true,
    });
    NodeFS.copyFileSync(
      NodePath.join(SCRIPTED, "extension.json"),
      NodePath.join(space("scripted"), "extension.json"),
    );
    await startKernel();
    [projectId, otherProjectId] = await run(
      Effect.gen(function* () {
        yield* ready;
        return [yield* added("monodrive"), yield* added("fsearch")];
      }),
    );
  }, 60_000);

  afterAll(async () => {
    await stopKernel();
    NodeFS.rmSync(home, { recursive: true, force: true });
  });

  it(
    "runs by hand in a thread the agent answers, logged with the automation, and ends succeeded with that thread",
    SLOW,
    async () => {
      const result = await run(
        Effect.gen(function* () {
          const { automation: created } = yield* automation({});
          const createdThread = logged(
            "Command started",
            "command=threads.create",
            "caller=automation",
            "extension=automations",
            `automation=${created.id}`,
          );
          const { run: started } = yield* invoke<{ run: Run }>("automations.run", {
            automationId: created.id,
          });
          const turn = yield* nextTurn;
          yield* Effect.promise(() => createdThread);
          yield* complete(turn.turn);
          const done = yield* untilAutomation(
            created.id,
            (each) => each.lastRun?.status === "succeeded",
          );
          const [kept] = yield* runsOf(created.id);
          const thread = yield* invoke<{ thread: { title: string } }>("threads.read", {
            threadId: kept?.threadId,
          });
          return {
            started: started.status,
            text: turn.text,
            done,
            kept,
            title: thread.thread.title,
          };
        }),
      );

      expect(result.started).toBe("pending");
      expect(result.text).toBe("Review what changed.");
      expect(result.done?.createdBy).toEqual({ who: "person" });
      expect(result.kept).toMatchObject({ status: "succeeded", triggerId: "t1", error: null });
      expect(result.kept?.threadId).toEqual(expect.any(String));
      expect(result.title).toBe("Nightly review");
    },
  );

  it(
    "fires when a thread in its project finishes, once more for its own run's thread, never for an agent's or another project's",
    SLOW,
    async () => {
      const result = await run(
        Effect.gen(function* () {
          const following = logged("Following threads for automations");
          const { automation: watcher } = yield* automation({
            name: "After each thread",
            triggers: [{ kind: "thread-finished", projectId }],
            prompt: "Summarize the thread that finished.",
          });
          const { automation: elsewhere } = yield* automation({
            name: "Elsewhere",
            triggers: [{ kind: "thread-finished", projectId: otherProjectId }],
          });
          const seen = new Set<string>();
          /** Completes the next turn, an automation run's, and waits until that run succeeded. */
          const nextRunSucceeds = Effect.gen(function* () {
            yield* complete((yield* nextTurn).turn);
            const done = yield* untilAutomation(
              watcher.id,
              (each) =>
                each.lastRun !== null &&
                !seen.has(each.lastRun.id) &&
                each.lastRun.status === "succeeded",
            );
            if (done?.lastRun) seen.add(done.lastRun.id);
          });
          yield* Effect.promise(() => following);
          const first = yield* personThread(projectId, "Fix the login bug.");
          const fired = yield* nextTurn;
          yield* complete(fired.turn);
          const done = yield* untilAutomation(
            watcher.id,
            (each) => each.lastRun?.status === "succeeded",
          );
          if (done?.lastRun) seen.add(done.lastRun.id);
          yield* nextRunSucceeds;
          const { project: shell } = yield* invoke<{ project: { workspaceRoot: string } }>(
            "projects.get",
            { projectId },
          );
          const agent = {
            who: "agent",
            level: "auto-accept-edits",
            thread: "thread-parent",
          } as const;
          const { threadId: byAgent } = yield* invokeAs<{ threadId: string }>(
            agent,
            "threads.create",
            {
              folder: shell.workspaceRoot,
              modelSelection: scripted,
              accessMode: "auto-accept-edits",
              workspace: { type: "folder" },
            },
          );
          yield* invoke("threads.send", { threadId: byAgent, text: "A side task." });
          yield* complete((yield* nextTurn).turn);
          const second = yield* personThread(projectId, "Now the logout bug.");
          yield* nextRunSucceeds;
          yield* nextRunSucceeds;
          const runs = yield* runsOf(watcher.id);
          yield* invoke("automations.remove", { automationId: watcher.id });
          return {
            fired: fired.text,
            first,
            second,
            byAgent,
            runs: runs.map((each) => ({ about: each.data?.threadId, depth: each.depth })),
            own: runs.map((each) => each.threadId),
            elsewhere: (yield* runsOf(elsewhere.id)).length,
          };
        }),
      );

      expect(result.fired.startsWith("Summarize the thread that finished.\n\n")).toBe(true);
      expect(result.fired).toContain(`"threadId": "${result.first}"`);
      expect(result.runs).toEqual([
        { about: result.first, depth: 0 },
        { about: result.own[0], depth: 1 },
        { about: result.second, depth: 0 },
        { about: result.own[2], depth: 1 },
      ]);
      expect(result.runs.map((each) => each.about)).not.toContain(result.byAgent);
      expect(result.elsewhere).toBe(0);
    },
  );

  it("never lets a caller give an automation more access than it has", SLOW, async () => {
    const agent = { who: "agent", level: "auto-accept-edits", thread: "thread-parent" } as const;
    const result = await run(
      Effect.gen(function* () {
        const input = {
          name: "Deploy",
          triggers: [{ kind: "manual" }],
          prompt: "Deploy.",
          projectId,
          modelSelection: scripted,
          workspace: "folder",
        };
        const above = yield* why(
          invokeAs(agent, "automations.create", { ...input, accessMode: "full-access" }),
        );
        const readOnly = yield* why(
          invokeAs({ level: "read-only" }, "automations.create", {
            ...input,
            accessMode: "approval-required",
          }),
        );
        const { automation: own } = yield* invokeAs<{ automation: Automation }>(
          agent,
          "automations.create",
          { ...input, accessMode: "auto-accept-edits" },
        );
        const { automation: personsLow } = yield* automation({ name: "Low" });
        const { automation: rewritten } = yield* invokeAs<{ automation: Automation }>(
          agent,
          "automations.update",
          { automationId: personsLow.id, prompt: "Something else." },
        );
        const raised = yield* why(
          invokeAs(agent, "automations.update", { automationId: own.id, accessMode: "auto" }),
        );
        const { automation: person } = yield* automation({ accessMode: "full-access" });
        const changed = yield* why(
          invokeAs(agent, "automations.update", { automationId: person.id, prompt: "Other." }),
        );
        const removed = yield* why(
          invokeAs({ ...agent, level: "auto" }, "automations.remove", { automationId: person.id }),
        );
        const removedOwn = yield* why(
          invokeAs(agent, "automations.remove", { automationId: own.id }),
        );
        const elsewhere = yield* why(
          automation({ name: "Somewhere else", machine: "new-computer" }),
        );
        const listed = yield* invoke<{ automations: ReadonlyArray<Automation> }>(
          "automations.list",
          {},
        );
        return {
          above,
          readOnly,
          raised,
          changed,
          removed,
          removedOwn,
          elsewhere,
          createdBy: listed.automations.find((each) => each.id === own.id)?.createdBy,
          rewritten: [rewritten.createdBy, rewritten.updatedBy],
          listedRewrite: listed.automations.find((each) => each.id === personsLow.id)?.updatedBy,
        };
      }),
    );

    expect(result.above).toContain("needs that level; this caller has auto-accept-edits");
    expect(result.readOnly).toContain("auto-accept-edits");
    expect(result.raised).toContain("this caller has auto-accept-edits");
    expect(result.changed).toContain("works at full-access");
    expect(result.removed).toContain("works at full-access");
    expect(result.removedOwn).toContain("needs the auto level");
    expect(result.elsewhere).toContain("not built yet");
    expect(result.createdBy).toEqual({ who: "agent", thread: "thread-parent" });
    expect(result.rewritten).toEqual([
      { who: "person" },
      { who: "agent", thread: "thread-parent" },
    ]);
    expect(result.listedRewrite).toEqual({ who: "agent", thread: "thread-parent" });
  });

  it(
    "ends a run whose thread asks a person as waiting, and runs again on the next firing",
    SLOW,
    async () => {
      const result = await run(
        Effect.gen(function* () {
          const { automation: created } = yield* automation({
            name: "Asks first",
            accessMode: "approval-required",
          });
          yield* invoke("automations.run", { automationId: created.id });
          const asking = yield* nextTurn;
          yield* invoke("scripted.approval", { turn: asking.turn, nativeId: "approve-rm" });
          const waiting = yield* untilAutomation(
            created.id,
            (each) => each.lastRun?.status === "waiting",
          );
          const { run: again } = yield* invoke<{ run: Run }>("automations.run", {
            automationId: created.id,
          });
          yield* complete((yield* nextTurn).turn);
          yield* untilAutomation(
            created.id,
            (each) => each.lastRun?.id === again.id && each.lastRun.status === "succeeded",
          );
          yield* complete(asking.turn);
          return {
            waiting: waiting?.lastRun?.threadId !== null,
            again: again.status,
            runs: (yield* runsOf(created.id)).map((each) => each.status),
          };
        }),
      );

      expect(result).toEqual({
        waiting: true,
        again: "pending",
        runs: ["waiting", "succeeded"],
      });
    },
  );

  it(
    "continues one thread: each firing lands in it, and a queued one waits on its own run",
    SLOW,
    async () => {
      const result = await run(
        Effect.gen(function* () {
          const { automation: created } = yield* automation({
            name: "One conversation",
            threadMode: "continue",
            accessMode: "approval-required",
          });
          const automationId = created.id;
          yield* invoke("automations.run", { automationId });
          yield* complete((yield* nextTurn).turn);
          const first = yield* untilAutomation(
            automationId,
            (each) => each.lastRun?.status === "succeeded",
          );
          yield* invoke("automations.run", { automationId });
          const asking = yield* nextTurn;
          const { requestId } = yield* invoke<{ requestId: string }>("scripted.approval", {
            turn: asking.turn,
            nativeId: "approve-rm",
          });
          yield* untilAutomation(automationId, (each) => each.lastRun?.status === "waiting");
          const { run: queued } = yield* invoke<{ run: Run }>("automations.run", {
            automationId,
          });
          const threadId = first?.lastRun?.threadId ?? "";
          yield* invoke("threads.respond", { threadId, requestId, decision: "accept" });
          yield* invoke("scripted.next-response", {});
          yield* complete(asking.turn);
          const third = yield* nextTurn;
          const whileThird = (yield* runsOf(automationId)).find((each) => each.id === queued.id);
          yield* complete(third.turn);
          yield* untilAutomation(
            automationId,
            (each) => each.lastRun?.id === queued.id && each.lastRun.status === "succeeded",
          );
          return {
            threads: new Set((yield* runsOf(automationId)).map((each) => each.threadId)).size,
            statuses: (yield* runsOf(automationId)).map((each) => each.status),
            whileThird: whileThird?.status,
          };
        }),
      );

      expect(result).toEqual({
        threads: 1,
        statuses: ["succeeded", "waiting", "succeeded"],
        whileThird: "running",
      });
    },
  );

  it("lets a person try an automation that is off, and not an agent", SLOW, async () => {
    const result = await run(
      Effect.gen(function* () {
        const { automation: off } = yield* automation({ name: "Not yet", enabled: false });
        const byAgent = yield* why(
          invokeAs(
            { who: "agent", level: "full-access", thread: "thread-parent" },
            "automations.run",
            {
              automationId: off.id,
            },
          ),
        );
        const { run: tried } = yield* invoke<{ run: Run }>("automations.run", {
          automationId: off.id,
        });
        yield* complete((yield* nextTurn).turn);
        const done = yield* untilAutomation(off.id, (each) => each.lastRun?.status === "succeeded");
        return { byAgent, tried: tried.status, done: done?.lastRun?.id === tried.id };
      }),
    );

    expect(result.byAgent).toContain("turned off");
    expect(result).toMatchObject({ tried: "pending", done: true });
  });

  it(
    "keeps its automations when it unloads and loads again, and waits on a run whose thread still works",
    SLOW,
    async () => {
      const { automationId, turn } = await run(
        Effect.gen(function* () {
          const { automation: created } = yield* automation({ name: "Across a reload" });
          yield* invoke("automations.run", { automationId: created.id });
          return { automationId: created.id, turn: (yield* nextTurn).turn };
        }),
      );
      NodeFS.mkdirSync(NodePath.join(space("automations"), "src"), { recursive: true });
      NodeFS.writeFileSync(
        NodePath.join(space("automations"), "src", "index.ts"),
        'import { Extension } from "@unblock/sdk";\nimport * as Effect from "effect/Effect";\n\nexport default Extension.make({ activate: Effect.void });\n',
      );
      NodeFS.writeFileSync(
        NodePath.join(space("automations"), "extension.json"),
        JSON.stringify({ name: "Automations, turned off", version: "0.1.0" }),
      );
      const off = await run(
        Effect.gen(function* () {
          yield* until((all) => all.get("automations")?.name === "Automations, turned off");
          const client = yield* KernelClient.KernelClient;
          return (yield* client["command.list"]()).filter(({ id }) =>
            id.startsWith("automations."),
          );
        }),
      );
      NodeFS.rmSync(space("automations"), { recursive: true });
      const back = await run(
        Effect.gen(function* () {
          yield* until((all) => all.get("automations")?.name === "Automations");
          const listed = (yield* invoke<{ automations: ReadonlyArray<Automation> }>(
            "automations.list",
            {},
          )).automations.length;
          const during = (yield* runsOf(automationId)).map((each) => each.status);
          const again = (yield* invoke<{ run: Run }>("automations.run", { automationId })).run
            .status;
          yield* complete(turn);
          yield* untilAutomation(automationId, (each) => each.lastRun?.status === "succeeded");
          return {
            listed,
            during,
            again,
            after: (yield* runsOf(automationId)).map((each) => each.status),
          };
        }),
      );

      expect(off).toEqual([]);
      expect(back.listed).toBeGreaterThan(0);
      expect(back.during).toEqual(["running"]);
      expect(back.again).toBe("skipped");
      expect(back.after).toEqual(["succeeded", "skipped"]);
    },
  );

  it("closes a run the kernel stopped during with how its thread's run ended", SLOW, async () => {
    const automationId = await run(
      Effect.gen(function* () {
        const { automation: created } = yield* automation({ name: "Cut short" });
        yield* invoke("automations.run", { automationId: created.id });
        yield* nextTurn;
        return created.id;
      }),
    );
    await stopKernel();
    await startKernel();
    const result = await run(
      Effect.gen(function* () {
        yield* ready;
        yield* untilAutomation(automationId, (each) => each.lastRun?.status !== "running");
        return yield* runsOf(automationId);
      }),
    );

    expect(result).toEqual([
      expect.objectContaining({
        status: "failed",
        error: "The thread's run ended cancelled.",
        threadId: expect.any(String),
      }),
    ]);
  });
});
