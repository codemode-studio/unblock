import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeReadline from "node:readline";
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
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  onTestFinished,
} from "vite-plus/test";

import { socketPaths } from "../src/paths.ts";
import "./fake-claude.ts";
import "./fake-codex.ts";
import "./fake-tailscale.ts";
import { IN_ORDER } from "./in-order.ts";
import { invoke, invokeAs, repository, scripted, why } from "./scripted-kernel.ts";
import { runOptions } from "./test-signal.ts";

const REPO = NodeURL.fileURLToPath(new URL("../../../", import.meta.url));
const MAIN = NodePath.join(REPO, "apps/cli/src/main.ts");
const SCRIPTED = NodeURL.fileURLToPath(new URL("./fixtures/scripted", import.meta.url));
const SLOW = { timeout: 60_000 };
const signWebhook = (secret: string, body: string) =>
  `sha256=${NodeCrypto.createHmac("sha256", secret).update(Buffer.from(body, "utf8")).digest("hex")}`;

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
  readonly command?: string;
  readonly result?: unknown;
}

interface Automation {
  readonly id: string;
  readonly name: string;
  readonly createdBy: { readonly who: string; readonly thread?: string };
  readonly updatedBy: { readonly who: string; readonly thread?: string };
  readonly lastRun: Run | null;
}

const nextTurnOf = (threadId: string) =>
  invoke<{ turn: number; text: string }>("scripted.next-turn", { threadId });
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

/** Runs `automationId` by hand and answers how its run ended. */
const ranToEnd = (automationId: string) =>
  Effect.gen(function* () {
    yield* invoke("automations.run", { automationId });
    const done = yield* untilAutomation(
      automationId,
      (each) => each.lastRun?.status === "failed" || each.lastRun?.status === "succeeded",
    );
    return { status: done?.lastRun?.status, error: done?.lastRun?.error };
  });

/** The next turn on the thread of `automationId`'s newest run once that run is one `which` names. */
const turnOfRun = (automationId: string, which: (run: Run) => boolean) =>
  Effect.gen(function* () {
    const found = yield* untilAutomation(
      automationId,
      (each) => each.lastRun !== null && each.lastRun.threadId !== null && which(each.lastRun),
    );
    return yield* nextTurnOf(found?.lastRun?.threadId ?? "");
  });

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

const continueAfterRestart = (value: boolean) =>
  invoke("settings.set", { id: "threads.continueAfterRestart", value });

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
    yield* complete((yield* nextTurnOf(threadId)).turn);
    yield* invoke("threads.wait", { threadId, timeoutSeconds: 30 });
    return threadId;
  });

const echoAction = (dataField?: string) => ({
  kind: "command",
  command: "scripted.echo",
  input: { say: "hello" },
  ...(dataField === undefined ? {} : { dataField }),
});

const createFailed = (reason: string) => `automations.create failed: ${reason}`;
const notForAutomations = (command: string) =>
  createFailed(
    `An automation cannot run ${command}: an action runs only a command that accepts automations, as command.list marks with acceptsAutomations.`,
  );

/** A space extension whose one command needs `access`. */
const writeRaised = (access: string, version: string) => {
  NodeFS.mkdirSync(NodePath.join(space("raised"), "src"), { recursive: true });
  NodeFS.writeFileSync(
    NodePath.join(space("raised"), "src", "index.ts"),
    [
      'import { Command, Extension } from "@unblock/sdk";',
      'import * as Effect from "effect/Effect";',
      'import * as Schema from "effect/Schema";',
      `const Ping = Command.make("raised.ping", { title: "Ping", access: "${access}", expose: ["cli"], acceptsAutomations: true, input: Schema.Struct({}), output: Schema.Struct({ pong: Schema.Boolean }) });`,
      "export default Extension.make({ activate: Command.handle(Ping, () => Effect.succeed({ pong: true })) });",
    ].join("\n"),
  );
  NodeFS.writeFileSync(
    NodePath.join(space("raised"), "extension.json"),
    JSON.stringify({ name: "Raised", version }),
  );
};
const raisedLoaded = (version: string) =>
  until((all) => all.get("raised")?.state === "active" && all.get("raised")?.version === version);

const continuedAfterRestart = async (name: string) => {
  const { automationId, threadId } = await run(
    Effect.gen(function* () {
      yield* continueAfterRestart(true);
      const { automation: created } = yield* automation({ name });
      const { run: started } = yield* invoke<{ run: Run }>("automations.run", {
        automationId: created.id,
      });
      yield* turnOfRun(created.id, (each) => each.id === started.id);
      const [taken] = yield* runsOf(created.id);
      yield* turnRunning(taken?.threadId ?? "");
      return { automationId: created.id, threadId: taken?.threadId ?? "" };
    }),
  );
  await stopKernel();
  await startKernel();
  const continued = await run(Effect.andThen(ready, nextTurnOf(threadId)));
  return { automationId, threadId, continued };
};

describe("automations", IN_ORDER, () => {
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
        const first = yield* added("monodrive");
        const second = yield* added("fsearch");
        yield* personThread(first, "Warm up.");
        return [first, second] as const;
      }),
    );
  }, 60_000);

  afterEach(async () => {
    NodeFS.rmSync(space("automations"), { recursive: true, force: true });
    NodeFS.rmSync(space("raised"), { recursive: true, force: true });
    NodeFS.rmSync(space("linear-mock"), { recursive: true, force: true });
    if (kernel.exitCode !== null || kernel.signalCode !== null) {
      await startKernel();
      await run(ready);
      throw new Error("The kernel was not running when this test ended.");
    }
  });

  afterAll(async () => {
    if (kernel.exitCode === null && kernel.signalCode === null) await stopKernel();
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
          const turn = yield* turnOfRun(created.id, (each) => each.id === started.id);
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
    "fires when a thread in its project finishes, once more for its own run's thread, never for an agent's, a side chat or another project's",
    SLOW,
    async () => {
      const result = await run(
        Effect.gen(function* () {
          const following = logged("Following threads for automations");
          const { automations: before } = yield* invoke<{
            automations: ReadonlyArray<{ triggers: ReadonlyArray<{ kind: string }> }>;
          }>("automations.list", {});
          const { automation: watcher } = yield* automation({
            name: "After each thread",
            triggers: [{ kind: "thread-finished", projectId }],
            prompt: "Summarize the thread that finished.",
          });
          const { automation: elsewhere } = yield* automation({
            name: "Elsewhere",
            triggers: [{ kind: "thread-finished", projectId: otherProjectId }],
          });
          return yield* Effect.gen(function* () {
            const seen = new Set<string>();
            const nextRunSucceeds = Effect.gen(function* () {
              yield* complete((yield* turnOfRun(watcher.id, (each) => !seen.has(each.id))).turn);
              const done = yield* untilAutomation(
                watcher.id,
                (each) =>
                  each.lastRun !== null &&
                  !seen.has(each.lastRun.id) &&
                  each.lastRun.status === "succeeded",
              );
              if (done?.lastRun) seen.add(done.lastRun.id);
            });
            if (!before.some((each) => each.triggers.some((t) => t.kind === "thread-finished"))) {
              yield* Effect.promise(() => following);
            }
            const first = yield* personThread(projectId, "Fix the login bug.");
            const fired = yield* turnOfRun(watcher.id, () => true);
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
            yield* complete((yield* nextTurnOf(byAgent)).turn);
            const { threadId: sideChat } = yield* invoke<{ threadId: string }>("threads.sideChat", {
              threadId: first,
              text: "Which line was it?",
            });
            yield* complete((yield* nextTurnOf(sideChat)).turn);
            const second = yield* personThread(projectId, "Now the logout bug.");
            yield* nextRunSucceeds;
            yield* nextRunSucceeds;
            const runs = yield* runsOf(watcher.id);
            return {
              fired: fired.text,
              first,
              second,
              byAgent,
              runs: runs.map((each) => ({ about: each.data?.threadId, depth: each.depth })),
              own: runs.map((each) => each.threadId),
              elsewhere: (yield* runsOf(elsewhere.id)).length,
            };
          }).pipe(
            Effect.ensuring(
              Effect.all([
                Effect.ignore(invoke("automations.remove", { automationId: watcher.id })),
                Effect.ignore(invoke("automations.remove", { automationId: elsewhere.id })),
              ]),
            ),
          );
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

  it(
    "runs a command instead of a thread, by hand and when a thread finishes, at the automation's access mode",
    SLOW,
    async () => {
      const result = await run(
        Effect.gen(function* () {
          const commandAutomation = (fields: object) =>
            invoke<{ automation: Automation }>("automations.create", {
              name: "Echo",
              triggers: [{ kind: "manual" }],
              projectId,
              accessMode: "approval-required",
              ...fields,
            });
          const refused = (action: object, accessMode = "approval-required") =>
            why(commandAutomation({ action, accessMode }));
          const { automation: byHand } = yield* commandAutomation({ action: echoAction() });
          yield* invoke("automations.run", { automationId: byHand.id });
          yield* untilAutomation(byHand.id, (each) => each.lastRun?.status === "succeeded");
          const [handRun] = yield* runsOf(byHand.id);

          const following = logged("Following threads for automations");
          const { automations: before } = yield* invoke<{
            automations: ReadonlyArray<{ triggers: ReadonlyArray<{ kind: string }> }>;
          }>("automations.list", {});
          const { automation: afterThreads } = yield* commandAutomation({
            name: "Echo after threads",
            triggers: [{ kind: "thread-finished", projectId }],
            action: echoAction("event"),
          });
          if (!before.some((each) => each.triggers.some((t) => t.kind === "thread-finished"))) {
            yield* Effect.promise(() => following);
          }
          const finished = yield* personThread(projectId, "Tidy the README.");
          const firstFired = yield* untilAutomation(
            afterThreads.id,
            (each) => each.lastRun?.status === "succeeded",
          );
          const { project: shell } = yield* invoke<{ project: { workspaceRoot: string } }>(
            "projects.get",
            { projectId },
          );
          const { threadId: byBot } = yield* invoke<{ threadId: string }>("scripted.call", {
            command: "threads.create",
            input: {
              folder: shell.workspaceRoot,
              modelSelection: scripted,
              accessMode: "auto-accept-edits",
              workspace: { type: "folder" },
            },
            who: "bot",
            level: "auto-accept-edits",
          });
          yield* invoke("threads.send", { threadId: byBot, text: "A bot's errand." });
          yield* complete((yield* nextTurnOf(byBot)).turn);
          const botWaited = yield* invoke<{ timedOut: boolean }>("threads.wait", {
            threadId: byBot,
            timeoutSeconds: 60,
          });
          expect(botWaited.timedOut).toBe(false);
          const second = yield* personThread(projectId, "Tidy the changelog.");
          yield* untilAutomation(
            afterThreads.id,
            (each) =>
              each.lastRun?.status === "succeeded" && each.lastRun.id !== firstFired?.lastRun?.id,
          );
          const afterRuns = yield* runsOf(afterThreads.id);
          yield* invoke("automations.remove", { automationId: afterThreads.id });

          return {
            hand: {
              status: handRun?.status,
              command: handRun?.command,
              result: handRun?.result,
              threadId: handRun?.threadId,
            },
            afterThreads: afterRuns.map((each) => ({
              about: (each.result as { event?: { threadId?: string } } | undefined)?.event
                ?.threadId,
              depth: each.depth,
              threadId: each.threadId,
            })),
            finished,
            second,
            admin: yield* refused({ kind: "command", command: "extensions.create", input: {} }),
            tooLow: yield* refused({ kind: "command", command: "git.fetch", input: {} }),
            bigInput: yield* refused({
              kind: "command",
              command: "scripted.echo",
              input: { say: "x".repeat(16_384) },
            }),
            aStream: yield* refused({ kind: "command", command: "automations.all", input: {} }),
            protoField: yield* refused({ ...echoAction("__proto__") }),
            toStringField: yield* refused({ ...echoAction("toString") }),
            notMarked: yield* refused({ kind: "command", command: "projects.add", input: {} }),
            otherMachine: yield* refused(
              { kind: "command", command: "machines.call", input: {} },
              "full-access",
            ),
            loops: yield* refused({ kind: "command", command: "automations.run", input: {} }),
            threads: yield* refused({ kind: "command", command: "threads.send", input: {} }),
            missing: yield* refused({ kind: "command", command: "scripted.nothing", input: {} }),
            noPrompt: yield* why(commandAutomation({})),
            agentMade: yield* why(
              invokeAs(
                { who: "agent", level: "auto-accept-edits", thread: "thread-parent" },
                "automations.create",
                {
                  name: "Echo",
                  triggers: [{ kind: "manual" }],
                  projectId,
                  accessMode: "approval-required",
                  action: echoAction(),
                },
              ),
            ),
            agentChanged: yield* why(
              invokeAs(
                { who: "agent", level: "auto-accept-edits", thread: "thread-parent" },
                "automations.update",
                { automationId: byHand.id, name: "Echo, renamed" },
              ),
            ),
            above: yield* why(
              invokeAs(
                { who: "agent", level: "auto-accept-edits", thread: "thread-parent" },
                "automations.create",
                {
                  name: "Echo",
                  triggers: [{ kind: "manual" }],
                  projectId,
                  accessMode: "auto",
                  action: echoAction(),
                },
              ),
            ),
          };
        }),
      );

      expect(result.hand).toEqual({
        status: "succeeded",
        command: "scripted.echo",
        result: { say: "hello" },
        threadId: null,
      });
      expect(result.afterThreads).toEqual([
        { about: result.finished, depth: 0, threadId: null },
        { about: result.second, depth: 0, threadId: null },
      ]);
      expect(result).toMatchObject({
        admin: createFailed(
          "extensions.create is an admin command: only a person runs it, never an automation.",
        ),
        tooLow: createFailed(
          "git.fetch needs the auto-accept-edits level, and this automation works at approval-required.",
        ),
        bigInput: createFailed(
          "A command action's input can be at most 16384 bytes of JSON, and this one is 16394. Every reader of the automation gets it.",
        ),
        aStream: createFailed(
          "automations.all is a stream, not a command: an action runs a command. command.list lists them.",
        ),
        protoField: createFailed("dataField cannot be __proto__: that name is not allowed."),
        toStringField: createFailed("dataField cannot be toString: that name is not allowed."),
        notMarked: notForAutomations("projects.add"),
        otherMachine: notForAutomations("machines.call"),
        loops: notForAutomations("automations.run"),
        threads: notForAutomations("threads.send"),
        missing: createFailed("There is no command scripted.nothing. command.list lists them."),
        noPrompt: createFailed(
          "An automation that starts a thread needs a prompt and a modelSelection.",
        ),
        agentMade: createFailed(
          "scripted.echo is not available to agents, and an agent made or changed this automation: it runs only what that agent could call itself.",
        ),
        agentChanged:
          "automations.update failed: scripted.echo is not available to agents, and an agent made or changed this automation: it runs only what that agent could call itself.",
        above: createFailed(
          "This automation works at auto, which needs that level; this caller has auto-accept-edits.",
        ),
      });
    },
  );

  it(
    "fails a command run whose command now needs more than the automation's access mode",
    SLOW,
    async () => {
      const result = await run(
        Effect.gen(function* () {
          const first = yield* Effect.forkScoped(raisedLoaded("1.0.0"));
          writeRaised("read", "1.0.0");
          yield* Fiber.join(first);
          const { automation: ping } = yield* invoke<{ automation: Automation }>(
            "automations.create",
            {
              name: "Ping",
              triggers: [{ kind: "manual" }],
              projectId,
              accessMode: "approval-required",
              action: { kind: "command", command: "raised.ping", input: {} },
            },
          );
          const second = yield* Effect.forkScoped(raisedLoaded("2.0.0"));
          writeRaised("destructive", "2.0.0");
          yield* Fiber.join(second);
          yield* invoke("automations.run", { automationId: ping.id });
          const done = yield* untilAutomation(ping.id, (each) => each.lastRun?.status === "failed");
          return done?.lastRun?.error;
        }).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              NodeFS.rmSync(space("raised"), { recursive: true, force: true });
            }),
          ),
        ),
      );

      expect(result).toBe(
        "raised.ping needs the auto level, and this automation works at approval-required.",
      );
    },
  );

  it(
    "runs a thread's agent's command action as that thread, so it edits no bot's memory but its own even once a person renames the automation or saves the same action again, and a person's as before",
    SLOW,
    async () => {
      const agent = { who: "agent", level: "auto-accept-edits", thread: "thread-parent" } as const;
      const result = await run(
        Effect.gen(function* () {
          yield* until((all) => all.get("bots")?.state === "active");
          const { bot } = yield* invoke<{ bot: { id: string } }>("bots.create", {
            name: "Courier",
            modelSelection: scripted,
            accessMode: "auto-accept-edits",
          });
          const writes = (path: string) => ({
            name: `Write ${path}`,
            triggers: [{ kind: "manual" }],
            projectId,
            accessMode: "auto-accept-edits",
            action: {
              kind: "command",
              command: "bots.memoryWrite",
              input: { bot: bot.id, path, content: "nope" },
            },
          });
          const { automation: agents } = yield* invokeAs<{ automation: Automation }>(
            agent,
            "automations.create",
            writes("tamper.md"),
          );
          const { automation: persons } = yield* invoke<{ automation: Automation }>(
            "automations.create",
            writes("note.md"),
          );
          const { automation: taken } = yield* invoke<{ automation: Automation }>(
            "automations.create",
            writes("held.md"),
          );
          yield* invokeAs(agent, "automations.update", {
            automationId: taken.id,
            action: writes("swapped.md").action,
          });
          const { automation: copied } = yield* invoke<{ automation: Automation }>(
            "automations.duplicate",
            { automationId: agents.id },
          );
          yield* invoke("automations.update", { automationId: taken.id, name: "Renamed" });
          yield* invoke("automations.update", {
            automationId: taken.id,
            action: {
              kind: "command",
              command: "bots.memoryWrite",
              input: { content: "nope", path: "swapped.md", bot: bot.id },
            },
          });
          return {
            direct: yield* why(
              invokeAs(agent, "bots.memoryWrite", writes("direct.md").action.input),
            ),
            byAgent: yield* ranToEnd(agents.id),
            copiedByPerson: yield* ranToEnd(copied.id),
            byPerson: yield* ranToEnd(persons.id),
            renamedByPerson: yield* ranToEnd(taken.id),
            notes: (yield* invoke<{ notes: ReadonlyArray<string> }>("bots.memoryRead", {
              bot: bot.id,
            })).notes,
          };
        }),
      );

      const refused = "A thread's agent can edit only its own bot's memory, not Courier's.";
      expect(result).toEqual({
        direct: `bots.memoryWrite failed: ${refused}`,
        byAgent: {
          status: "failed",
          error: `bots.memoryWrite: bots.memoryWrite failed: ${refused}`,
        },
        copiedByPerson: {
          status: "failed",
          error: `bots.memoryWrite: bots.memoryWrite failed: ${refused}`,
        },
        byPerson: { status: "succeeded", error: null },
        renamedByPerson: {
          status: "failed",
          error: `bots.memoryWrite: bots.memoryWrite failed: ${refused}`,
        },
        notes: ["index.md", "note.md"],
      });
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
    expect(result.elsewhere).toContain("automations.moveSchedule");
    expect(result.createdBy).toEqual({ who: "agent", thread: "thread-parent" });
    expect(result.rewritten).toEqual([
      { who: "person" },
      { who: "agent", thread: "thread-parent" },
    ]);
    expect(result.listedRewrite).toEqual({ who: "agent", thread: "thread-parent" });
  });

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
          const { run: firstRun } = yield* invoke<{ run: Run }>("automations.run", {
            automationId,
          });
          yield* complete((yield* turnOfRun(automationId, (each) => each.id === firstRun.id)).turn);
          yield* untilAutomation(automationId, (each) => each.lastRun?.status === "succeeded");
          const { run: secondRun } = yield* invoke<{ run: Run }>("automations.run", {
            automationId,
          });
          const asking = yield* turnOfRun(automationId, (each) => each.id === secondRun.id);
          const { requestId } = yield* invoke<{ requestId: string }>("scripted.approval", {
            turn: asking.turn,
            nativeId: "approve-rm",
          });
          const waiting = yield* untilAutomation(
            automationId,
            (each) => each.lastRun?.status === "waiting",
          );
          const { run: queued } = yield* invoke<{ run: Run }>("automations.run", {
            automationId,
          });
          yield* invoke("threads.respond", {
            threadId: waiting?.lastRun?.threadId,
            requestId,
            decision: "accept",
          });
          yield* invoke("scripted.next-response", {});
          yield* complete(asking.turn);
          const third = yield* turnOfRun(automationId, (each) => each.id === queued.id);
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

  it(
    "duplicates an automation as one that is off, without its runs or next run, and refuses a caller below it",
    SLOW,
    async () => {
      const result = await run(
        Effect.gen(function* () {
          const { automation: created } = yield* automation({
            name: "n".repeat(200),
            triggers: [{ id: "often", kind: "schedule", everyMinutes: 600 }],
            action: echoAction(),
            missedGraceMinutes: 3,
            eventRunsPerHour: 4,
          });
          const ran = yield* ranToEnd(created.id);
          const automationId = created.id;
          const { automation: original } = yield* invoke<{ automation: Automation }>(
            "automations.get",
            { automationId },
          );
          const { automation: copy } = yield* invoke<{ automation: Automation }>(
            "automations.duplicate",
            { automationId },
          );
          const below = yield* why(
            invokeAs({ level: "approval-required" }, "automations.duplicate", { automationId }),
          );
          return { ran, original, copy, copyRuns: yield* runsOf(copy.id), below };
        }),
      );

      expect(result.ran.status).toBe("succeeded");
      expect(result.original).toHaveProperty("nextRunAt", expect.any(Number));
      expect(result.copy.id).not.toBe(result.original.id);
      expect(result.copy).toEqual({
        ...result.original,
        id: result.copy.id,
        createdAt: expect.any(Number),
        updatedAt: expect.any(Number),
        name: `${"n".repeat(195)} copy`,
        enabled: false,
        nextRuns: {},
        nextRunAt: null,
        lastRun: null,
      });
      expect(result.copyRuns).toEqual([]);
      expect(result.below).toContain("automations.duplicate needs the auto-accept-edits level");
    },
  );

  it(
    "lets a person run and retry an automation that is off, and not an agent or a caller below it",
    SLOW,
    async () => {
      const result = await run(
        Effect.gen(function* () {
          const { automation: off } = yield* automation({
            name: "Not yet",
            enabled: false,
            accessMode: "auto",
          });
          const automationId = off.id;
          const agent = { who: "agent", level: "full-access", thread: "thread-parent" } as const;
          const byAgent = yield* why(invokeAs(agent, "automations.run", { automationId }));
          const { run: tried } = yield* invoke<{ run: Run }>("automations.run", { automationId });
          yield* complete((yield* turnOfRun(automationId, (each) => each.id === tried.id)).turn);
          const done = yield* untilAutomation(
            automationId,
            (each) => each.lastRun?.status === "succeeded",
          );
          const again = { automationId, runId: tried.id };
          const retriedByAgent = yield* why(invokeAs(agent, "automations.retry", again));
          const retriedBelow = yield* why(
            invokeAs({ level: "auto-accept-edits" }, "automations.retry", again),
          );
          const readOnly = yield* why(invokeAs({ level: "read-only" }, "automations.retry", again));
          const { run: retried } = yield* invoke<{ run: Run }>("automations.retry", again);
          yield* complete((yield* turnOfRun(automationId, (each) => each.id === retried.id)).turn);
          yield* untilAutomation(
            automationId,
            (each) => each.lastRun?.id === retried.id && each.lastRun.status === "succeeded",
          );
          return {
            byAgent,
            tried: tried.status,
            done: done?.lastRun?.id === tried.id,
            retriedByAgent,
            retriedBelow,
            readOnly,
            retried,
            runs: (yield* runsOf(automationId)).length,
          };
        }),
      );

      expect(result.byAgent).toContain("turned off");
      expect(result.retriedByAgent).toContain("turned off");
      expect(result.retriedBelow).toContain("works at auto, which needs that level");
      expect(result.readOnly).toContain("needs the auto-accept-edits level");
      expect(result).toMatchObject({ tried: "pending", done: true, runs: 2 });
      expect(result.retried).toMatchObject({ status: "pending" });
    },
  );

  it(
    "keeps its automations when it unloads and loads again, and waits on a run whose thread still works",
    SLOW,
    async () => {
      const { automationId, turn } = await run(
        Effect.gen(function* () {
          const { automation: created } = yield* automation({ name: "Across a reload" });
          const { run: started } = yield* invoke<{ run: Run }>("automations.run", {
            automationId: created.id,
          });
          const taken = yield* turnOfRun(created.id, (each) => each.id === started.id);
          return { automationId: created.id, turn: taken.turn };
        }),
      );
      let off: ReadonlyArray<unknown> = [];
      try {
        NodeFS.mkdirSync(NodePath.join(space("automations"), "src"), { recursive: true });
        NodeFS.writeFileSync(
          NodePath.join(space("automations"), "src", "index.ts"),
          'import { Extension } from "@unblock/sdk";\nimport * as Effect from "effect/Effect";\n\nexport default Extension.make({ activate: Effect.void });\n',
        );
        NodeFS.writeFileSync(
          NodePath.join(space("automations"), "extension.json"),
          JSON.stringify({ name: "Automations, turned off", version: "0.1.0" }),
        );
        off = await run(
          Effect.gen(function* () {
            yield* until((all) => all.get("automations")?.name === "Automations, turned off");
            const client = yield* KernelClient.KernelClient;
            return (yield* client["command.list"]()).filter(({ id }) =>
              id.startsWith("automations."),
            );
          }),
        );
      } finally {
        NodeFS.rmSync(space("automations"), { recursive: true, force: true });
        await run(until((all) => all.get("automations")?.name === "Automations"));
      }
      const back = await run(
        Effect.gen(function* () {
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
    onTestFinished(async () => {
      if (kernel.exitCode === null && kernel.signalCode === null) {
        await run(invoke("settings.reset", { id: "threads.continueAfterRestart" }));
      }
    });
    const automationId = await run(
      Effect.gen(function* () {
        yield* continueAfterRestart(false);
        const { automation: created } = yield* automation({ name: "Cut short" });
        const { run: started } = yield* invoke<{ run: Run }>("automations.run", {
          automationId: created.id,
        });
        yield* turnOfRun(created.id, (each) => each.id === started.id);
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

  it(
    "ends a run the kernel stopped during as threads' continuation of its thread's run ends",
    SLOW,
    async () => {
      const { automationId, threadId, continued } = await continuedAfterRestart("Continued");
      const after = await run(
        Effect.gen(function* () {
          yield* complete(continued.turn);
          yield* untilAutomation(automationId, (each) => each.lastRun?.status !== "running");
          return yield* runsOf(automationId);
        }),
      );

      expect(continued.text).toMatch(/^Continue where you left off\./);
      expect(after).toEqual([
        expect.objectContaining({ status: "succeeded", error: null, threadId }),
      ]);
    },
  );

  it(
    "ends a run the kernel stopped during waiting when threads' continuation asks a person, and lets its automation run again",
    SLOW,
    async () => {
      const { automationId, threadId, continued } = await continuedAfterRestart("Asks after");
      const result = await run(
        Effect.gen(function* () {
          yield* invoke("scripted.approval", { turn: continued.turn, nativeId: "approve-rm" });
          yield* untilAutomation(automationId, (each) => each.lastRun?.status !== "running");
          const waited = yield* runsOf(automationId);
          const { run: again } = yield* invoke<{ run: Run }>("automations.run", { automationId });
          yield* complete((yield* turnOfRun(automationId, (each) => each.id === again.id)).turn);
          yield* untilAutomation(
            automationId,
            (each) => each.lastRun?.id === again.id && each.lastRun.status !== "running",
          );
          return { waited, after: yield* runsOf(automationId) };
        }),
      );

      expect(result.waited).toEqual([
        expect.objectContaining({ status: "waiting", error: null, threadId }),
      ]);
      expect(result.after.map((each) => each.status)).toEqual(["waiting", "succeeded"]);
    },
  );

  it(
    "receives authenticated HMAC webhooks, scrubs credentials, refuses unauthorized callers, survives restart and cleans up on removal",
    SLOW,
    async () => {
      interface WebhookInfo {
        readonly automationId: string;
        readonly triggerId: string;
        readonly listening: boolean;
        readonly url: string | null;
        readonly path: string;
        readonly token: string;
        readonly hasSigningSecret: boolean;
      }

      const beforeRestart = await run(
        Effect.gen(function* () {
          const { automation: created } = yield* automation({
            name: "GitHub PR webhook",
            triggers: [
              {
                id: "gh",
                kind: "webhook",
                signature: { header: "x-hub-signature-256", prefix: "sha256=", encoding: "hex" },
                headers: { "x-github-event": "pull_request" },
                match: { action: "opened" },
              },
            ],
            prompt: "Inspect the opened PR payload.",
            accessMode: "auto",
          });

          // List omits secrets.
          const listed = yield* invoke<{ automations: ReadonlyArray<Automation> }>(
            "automations.list",
            {},
          );

          // Lower-access caller is refused from reading/configuring webhook credentials.
          const refusedLower = yield* why(
            invokeAs({ who: "agent", level: "auto-accept-edits" }, "automations.webhook", {
              automationId: created.id,
              triggerId: "gh",
            }),
          );
          const refusedReadOnly = yield* why(
            invokeAs({ who: "person", level: "read-only" }, "automations.webhook", {
              automationId: created.id,
              triggerId: "gh",
            }),
          );
          const refusedThreadAgent = yield* why(
            invokeAs(
              { who: "agent", level: "full-access", thread: "thread:coding" },
              "automations.webhook",
              { automationId: created.id, triggerId: "gh", rotateToken: true },
            ),
          );

          const endpoint = yield* invoke<WebhookInfo>("automations.webhook", {
            automationId: created.id,
            triggerId: "gh",
            signingSecret: "kernel-webhook-hmac",
          });
          expect(endpoint.listening).toBe(true);
          expect(endpoint.hasSigningSecret).toBe(true);
          expect(endpoint.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/webhooks\//);
          expect(JSON.stringify(listed)).not.toContain(endpoint.token);
          expect(JSON.stringify(listed)).not.toContain("kernel-webhook-hmac");

          const { automation: copy } = yield* invoke<{ automation: Automation }>(
            "automations.duplicate",
            { automationId: created.id },
          );
          const copied = yield* invoke<WebhookInfo>("automations.webhook", {
            automationId: copy.id,
            triggerId: "gh",
          });
          expect(copied.hasSigningSecret).toBe(false);
          expect(copied.token).not.toBe(endpoint.token);
          yield* invoke("automations.remove", { automationId: copy.id });

          const body = JSON.stringify({
            action: "opened",
            pull_request: { number: 7, title: "Webhook support" },
          });

          // Wrong token is rejected with 401.
          const badAuth = yield* Effect.promise(() =>
            fetch(endpoint.url!, {
              method: "POST",
              headers: {
                authorization: "Bearer wrong-token",
                "content-type": "application/json",
                "x-github-event": "pull_request",
                "x-hub-signature-256": signWebhook("kernel-webhook-hmac", body),
              },
              body,
            }),
          );
          expect(badAuth.status).toBe(401);

          // Valid signed webhook triggers a run with credentials stripped from prompt data.
          const accepted = yield* Effect.promise(() =>
            fetch(`${endpoint.url!}?token=${encodeURIComponent(endpoint.token)}&env=prod`, {
              method: "POST",
              headers: {
                "content-type": "application/json",
                "x-github-event": "pull_request",
                "x-github-delivery": "gh-delivery-1",
                "x-hub-signature-256": signWebhook("kernel-webhook-hmac", body),
                cookie: "session=secret-cookie",
              },
              body,
            }),
          );
          expect(accepted.status).toBe(202);

          const turn = yield* turnOfRun(created.id, (each) => each.triggerId === "gh");
          yield* complete(turn.turn);
          yield* untilAutomation(created.id, (each) => each.lastRun?.status === "succeeded");

          return {
            automationId: created.id,
            token: endpoint.token,
            promptText: turn.text,
            refusedLower,
            refusedReadOnly,
            refusedThreadAgent,
          };
        }),
      );

      expect(beforeRestart.refusedLower).toContain("needs that level");
      expect(beforeRestart.refusedReadOnly).toContain("auto-accept-edits");
      expect(beforeRestart.refusedThreadAgent).toContain("A thread's agent cannot read or change");
      expect(beforeRestart.promptText).toContain("Inspect the opened PR payload.");
      expect(beforeRestart.promptText).toContain('<trigger-data kind="webhook">');
      expect(beforeRestart.promptText).toContain("Webhook support");
      expect(beforeRestart.promptText).not.toContain(beforeRestart.token);
      expect(beforeRestart.promptText).not.toContain("secret-cookie");
      expect(beforeRestart.promptText).not.toContain("x-hub-signature-256");

      // Restart the kernel: token & HMAC secret survive and continue authenticating requests.
      await stopKernel();
      await startKernel();

      const afterRestart = await run(
        Effect.gen(function* () {
          yield* ready;
          const endpoint = yield* invoke<WebhookInfo>("automations.webhook", {
            automationId: beforeRestart.automationId,
            triggerId: "gh",
          });
          expect(endpoint.token).toBe(beforeRestart.token);
          expect(endpoint.hasSigningSecret).toBe(true);
          expect(endpoint.listening).toBe(true);
          const url = endpoint.url!;

          const body = JSON.stringify({
            action: "opened",
            pull_request: { number: 8, title: "After restart" },
          });
          const res = yield* Effect.promise(() =>
            fetch(url, {
              method: "POST",
              headers: {
                authorization: `Bearer ${beforeRestart.token}`,
                "content-type": "application/json",
                "x-github-event": "pull_request",
                "x-github-delivery": "gh-delivery-2",
                "x-hub-signature-256": signWebhook("kernel-webhook-hmac", body),
              },
              body,
            }),
          );
          expect(res.status).toBe(202);
          const turn = yield* turnOfRun(
            beforeRestart.automationId,
            (each) => each.triggerId === "gh" && each.status === "running",
          );
          yield* complete(turn.turn);
          yield* untilAutomation(
            beforeRestart.automationId,
            (each) => each.lastRun?.status === "succeeded" && each.lastRun.threadId !== null,
          );

          yield* invoke("automations.remove", { automationId: beforeRestart.automationId });
          const webhookAfterRemove = yield* why(
            invoke("automations.webhook", {
              automationId: beforeRestart.automationId,
              triggerId: "gh",
            }),
          );
          const secretsDir = NodePath.join(home, "spaces", "default", "secrets", "automations");
          const lingeringSecrets = NodeFS.existsSync(secretsDir)
            ? NodeFS.readdirSync(secretsDir).filter((name) => {
                const value = NodeFS.readFileSync(NodePath.join(secretsDir, name), "utf8");
                return value.includes(beforeRestart.token) || value.includes("kernel-webhook-hmac");
              })
            : [];
          const afterRemoveBody = JSON.stringify({
            action: "opened",
            pull_request: { number: 9, title: "After removal" },
          });
          const postAfterRemove = yield* Effect.promise(() =>
            fetch(url, {
              method: "POST",
              headers: {
                authorization: `Bearer ${beforeRestart.token}`,
                "content-type": "application/json",
                "x-github-event": "pull_request",
                "x-github-delivery": "gh-delivery-3",
                "x-hub-signature-256": signWebhook("kernel-webhook-hmac", afterRemoveBody),
              },
              body: afterRemoveBody,
            }).then(
              (response) => response.status,
              () => 0,
            ),
          );
          return {
            text: turn.text,
            url,
            webhookAfterRemove,
            lingeringSecrets,
            postAfterRemove,
          };
        }),
      );

      expect(afterRestart.text).toContain("After restart");
      expect(afterRestart.webhookAfterRemove).toContain("There is no automation");
      expect(afterRestart.lingeringSecrets).toEqual([]);
      expect([0, 401, 404]).toContain(afterRestart.postAfterRemove);
    },
  );

  it(
    "exposes custom space extension trigger descriptors and live triggerOptions, and removes them cleanly on unload",
    SLOW,
    async () => {
      const extDir = space("linear-mock");
      NodeFS.mkdirSync(NodePath.join(extDir, "src"), { recursive: true });
      NodeFS.writeFileSync(
        NodePath.join(extDir, "src", "index.ts"),
        `import * as Trigger from "@unblock/extension-automations/trigger";
import { Extension, ExtensionPoint } from "@unblock/sdk";
import * as Effect from "effect/Effect";

export default Extension.make({
  activate: ExtensionPoint.contribute(Trigger.point, {
    descriptor: {
      kind: "linear-mock.issue",
      title: "Linear issue",
      description: "Runs when a Linear issue matches a team and label.",
      icon: "linear",
      fields: [
        {
          name: "team",
          label: "Team",
          kind: "select",
          required: true,
          dynamicOptions: true,
          placeholder: "Search Linear teams",
        },
      ],
    },
    implementation: {
      check: (trigger) =>
        typeof trigger.team === "string" && trigger.team.trim().length > 0
          ? Effect.succeed({ id: trigger.id, kind: trigger.kind, team: trigger.team.trim() })
          : Effect.fail(new Trigger.Invalid({ message: "team is required." })),
      options: ({ field, query }) =>
        field === "team"
          ? Effect.succeed({
              options: [
                { value: "ENG", label: "Engineering", description: "Core platform" },
                { value: "DES", label: "Design", description: "Product design" },
              ].filter(
                (o) =>
                  !query ||
                  o.label.toLowerCase().includes(query.toLowerCase()) ||
                  o.value.toLowerCase().includes(query.toLowerCase()),
              ),
            })
          : Effect.succeed({ options: [] }),
    },
  }),
});
`,
      );
      NodeFS.writeFileSync(
        NodePath.join(extDir, "extension.json"),
        JSON.stringify({ name: "Linear mock", version: "0.1.0" }),
      );

      const live = await run(
        Effect.gen(function* () {
          yield* until((all) => all.get("linear-mock")?.state === "active");
          const triggers = yield* invoke<{
            kinds: ReadonlyArray<{
              kind: string;
              title: string;
              icon?: string;
              fields?: ReadonlyArray<{ name: string; dynamicOptions?: boolean }>;
            }>;
          }>("automations.triggers", {});
          const allTeams = yield* invoke<{
            options: ReadonlyArray<{ value: string; label: string; description?: string }>;
          }>("automations.triggerOptions", {
            kind: "linear-mock.issue",
            field: "team",
          });
          const filtered = yield* invoke<{
            options: ReadonlyArray<{ value: string; label: string }>;
          }>("automations.triggerOptions", {
            kind: "linear-mock.issue",
            field: "team",
            query: "eng",
          });
          const threadProjects = yield* invoke<{
            options: ReadonlyArray<{ value: string; label: string }>;
          }>("automations.triggerOptions", {
            kind: "thread-finished",
            field: "projectId",
          });
          return { triggers, allTeams, filtered, threadProjects };
        }),
      );

      const linearDesc = live.triggers.kinds.find((k) => k.kind === "linear-mock.issue");
      expect(linearDesc).toMatchObject({
        kind: "linear-mock.issue",
        title: "Linear issue",
        icon: "linear",
      });
      expect(linearDesc?.fields?.[0]).toMatchObject({ name: "team", dynamicOptions: true });
      expect(live.allTeams.options).toHaveLength(2);
      expect(live.filtered.options).toEqual([
        { value: "ENG", label: "Engineering", description: "Core platform" },
      ]);
      expect(live.threadProjects.options.map((p) => p.value)).toContain(projectId);

      NodeFS.rmSync(extDir, { recursive: true, force: true });
      const afterRemove = await run(
        Effect.gen(function* () {
          yield* until((all) => !all.has("linear-mock"));
          return yield* invoke<{ kinds: ReadonlyArray<{ kind: string }> }>(
            "automations.triggers",
            {},
          );
        }),
      );
      expect(afterRemove.kinds.map((k) => k.kind)).not.toContain("linear-mock.issue");
    },
  );
});
