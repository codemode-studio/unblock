import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as Effect from "effect/Effect";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vite-plus/test";

import { connect } from "./http-mcp.ts";
import {
  endsOf,
  gatedRelay,
  inLog,
  invoke,
  type Kernel,
  link,
  makeGate,
  makeRoot,
  mark,
  openGate,
  root,
  serve,
  SLOW,
  startKernel,
  startsOf,
  un,
} from "./linked-kernels.ts";

const scripted = { instanceId: "scripted", model: "scripted-model" };

interface Turn {
  readonly turn: number;
  readonly threadId: string;
  readonly runId: string;
  readonly text: string;
  readonly accessMode: string;
  readonly cwd: string | null;
  readonly mcp?: { readonly url: string; readonly authorization: string };
}
interface Task {
  readonly taskId: string;
  readonly childThreadId: string | null;
  readonly remoteChild?: {
    readonly environmentId: string;
    readonly threadId: string;
    readonly label: string;
  };
  readonly status: string;
  readonly summary: string | null;
  readonly waitTimedOut: boolean;
  readonly hasPendingQuestion: boolean;
  readonly next?: string;
}
interface Listed {
  readonly id: string;
  readonly status: string;
  readonly stoppable: boolean;
  readonly remoteChild?: Task["remoteChild"];
}

const gate = makeGate();
let here: Kernel;
let studio: Kernel;
let away: Kernel;
let closeRelay: () => Promise<void>;

const repoOf = (kernel: Kernel) => NodePath.join(kernel.home, "repos", "monodrive");

const checkout = (kernel: Kernel) => {
  const repo = repoOf(kernel);
  NodeFS.mkdirSync(repo, { recursive: true });
  const git = (...args: Array<string>) => NodeChildProcess.execFileSync("git", args, { cwd: repo });
  git("init", "-q");
  git("remote", "add", "origin", "https://git.example.invalid/donnes/monodrive.git");
  git("commit", "-q", "--allow-empty", "-m", "start");
};

const stop = async (kernel: Kernel) => {
  const stopped = await un(kernel.home, ["stop"]);
  expect(stopped.code, stopped.stderr).toBe(0);
};

/** Cuts the link as studio answers each of `commands`, in turn, once it has run. */
const loseAnswers = (...commands: ReadonlyArray<string>) => {
  const from = mark(studio);
  const lost: Array<string> = [];
  gate.cut = async () => {
    const next = commands[lost.length];
    if (next === undefined || startsOf(studio, from, next).length === 0) return false;
    lost.push(next);
    await inLog(studio, () => endsOf(studio, from, next).length > 0);
    return true;
  };
  return lost;
};

const nextTurn = (threadId: string) => invoke<Turn>("scripted.next-turn", { threadId });
const finish = (turn: number, text: string) =>
  invoke("scripted.text", { turn, itemId: `answer-${turn}`, text, completed: true }).pipe(
    Effect.andThen(invoke("scripted.complete", { turn })),
  );
const wait = (threadId: string, extra: object = {}) =>
  invoke<{ status: string }>("threads.wait", { threadId, timeoutSeconds: 60, ...extra });

const agentOf = async (turn: Turn) => {
  const session = await connect(turn.mcp?.url ?? "", turn.mcp?.authorization ?? "");
  const call = (name: string, input: object) => session.call(name, input);
  return {
    call,
    json: async <A>(name: string, input: object) => {
      const { text, isError } = await call(name, input);
      if (isError === true) throw new Error(text);
      return JSON.parse(text) as A;
    },
  };
};

const parentOn = async (on: Kernel, accessMode = "full-access") => {
  const turn = await on.run(
    Effect.gen(function* () {
      const { threadId } = yield* invoke<{ threadId: string }>("threads.create", {
        folder: repoOf(on),
        modelSelection: scripted,
        accessMode,
        workspace: { type: "folder" },
      });
      yield* invoke("threads.send", { threadId, text: "Plan the release" });
      return yield* nextTurn(threadId);
    }),
  );
  return { threadId: turn.threadId, turn, agent: await agentOf(turn) };
};

const threadsOn = async (on: Kernel) =>
  (await on.run(invoke<{ threads: ReadonlyArray<{ threadId: string }> }>("threads.list"))).threads;

const subagentsOf = (threadId: string) =>
  Effect.map(
    invoke<{ subagents: ReadonlyArray<Listed> }>("threads.lineage", { threadId }),
    ({ subagents }) => subagents,
  );

const runsOf = async (threadId: string) =>
  (await studio.run(invoke<{ thread: { runCount: number } }>("threads.read", { threadId }))).thread
    .runCount;

const there = (task: Task) => {
  if (task.remoteChild === undefined) throw new Error("The task runs here.");
  return task.remoteChild.threadId;
};

beforeAll(async () => {
  makeRoot("remote-tasks-");
  [here, studio, away] = await Promise.all([
    startKernel("here"),
    startKernel("studio"),
    startKernel("away"),
  ]);
  for (const kernel of [here, studio]) checkout(kernel);
  gate.target = studio.url;
  const relay = await gatedRelay(gate);
  closeRelay = relay.close;
  await link(here, studio, "full-access", relay.url);
  await link(here, away, "full-access");
}, SLOW.timeout);

beforeEach(() => openGate(gate));

afterAll(async () => {
  await Promise.all([here, studio].map(stop));
  await closeRelay?.();
  NodeFS.rmSync(root, { recursive: true, force: true });
});

describe("delegating to another machine", () => {
  it(
    "runs the task in a thread there and wakes its parent once with the answer, even when this machine restarts meanwhile",
    SLOW,
    async () => {
      const parent = await parentOn(here);
      const request = {
        task: "Write the changelog",
        title: "Changelog",
        machine: "studio",
        requestId: "changelog",
      };
      const task = await parent.agent.json<Task>("threads_delegate", request);
      const again = await parent.agent.json<Task>("threads_delegate", request);
      expect(again.taskId).toBe(task.taskId);
      expect(task).toMatchObject({ childThreadId: null, status: "running" });
      expect(task.remoteChild).toMatchObject({ label: "studio" });

      const child = await studio.run(nextTurn(there(task)));
      expect(child).toMatchObject({ accessMode: "full-access", cwd: repoOf(studio) });
      expect(child.text).toContain("Write the changelog");
      expect((await threadsOn(studio)).filter(({ threadId }) => threadId === there(task))).toEqual([
        expect.objectContaining({ title: "Changelog" }),
      ]);
      expect(await here.run(subagentsOf(parent.threadId))).toEqual([
        expect.objectContaining({
          id: task.taskId,
          status: "running",
          stoppable: true,
          remoteChild: expect.objectContaining({
            environmentId: task.remoteChild?.environmentId,
            threadId: there(task),
            label: "studio",
          }),
        }),
      ]);

      await here.run(finish(parent.turn.turn, "Delegated the changelog."));
      await here.run(wait(parent.threadId));
      await stop(here);
      await studio.run(finish(child.turn, "The changelog is written."));
      await studio.run(wait(there(task)));
      await serve(here);

      const wake = await here.run(nextTurn(parent.threadId));
      expect(wake.text).toContain("The changelog is written.");
      const woken = await agentOf(wake);
      expect(await woken.json<Task>("threads_taskStatus", { taskId: task.taskId })).toMatchObject({
        status: "completed",
        summary: "The changelog is written.",
      });
      await here.run(finish(wake.turn, "Read it."));
      expect(
        await here.run(wait(parent.threadId, { untilDelegatedWorkSettled: true })),
      ).toMatchObject({ resultRun: { status: "completed" } });
      expect(await runsOf(there(task))).toBe(1);
    },
  );

  it(
    "starts one thread and one run there however often an answer is lost, and brings the result back once the link is",
    SLOW,
    async () => {
      const known = await threadsOn(studio);
      const parent = await parentOn(here);
      const from = mark(studio);
      const lost = loseAnswers("threads.create", "threads.send");
      const task = await parent.agent.json<Task>("threads_delegate", {
        task: "Bump the version",
        machine: "studio",
      });
      const child = await studio.run(nextTurn(there(task)));
      expect((await threadsOn(studio)).length).toBe(known.length + 1);
      await inLog(studio, () => startsOf(studio, from, "threads.wait").length > 0);
      expect(lost).toEqual(["threads.create", "threads.send"]);

      gate.refuse = true;
      await studio.run(finish(child.turn, "Version 2 it is."));
      await studio.run(wait(there(task)));
      await here.run(finish(parent.turn.turn, "Delegated the bump."));
      await here.run(wait(parent.threadId));
      openGate(gate);
      const wake = await here.run(nextTurn(parent.threadId));
      expect(wake.text).toContain("Version 2 it is.");
      await here.run(finish(wake.turn, "Read it."));
      expect(await runsOf(there(task))).toBe(1);
    },
  );

  it(
    "answers a parent that waits in the same turn, says when it waits on a person there, and lets no task there delegate past two levels",
    SLOW,
    async () => {
      const parent = await parentOn(here);
      const known = new Set((await threadsOn(studio)).map(({ threadId }) => threadId));
      const waiting = parent.agent.json<Task>("threads_delegate", {
        task: "Count the files",
        machine: "studio",
        mode: "wait",
        timeoutSeconds: 45,
      });
      const child = await studio.run(invoke<Turn>("scripted.next-turn"));
      expect(known.has(child.threadId)).toBe(false);

      const onStudio = await agentOf(child);
      const nested = await onStudio.json<Task>("threads_delegate", { task: "Count the folders" });
      const grandchild = await studio.run(nextTurn(nested.childThreadId ?? ""));
      const deeper = await (await agentOf(grandchild)).call("threads_delegate", { task: "Again" });
      expect(deeper.text).toContain("2 levels below");
      const onward = await onStudio.call("threads_delegate", { task: "Pass on", machine: "attic" });
      expect(onward.text).toContain("links don't chain");
      await studio.run(finish(grandchild.turn, "2 folders."));
      await studio.run(finish(child.turn, "Counting."));
      const wake = await studio.run(nextTurn(child.threadId));
      await studio.run(finish(wake.turn, "There are 3 files in 2 folders."));
      expect(await waiting).toMatchObject({
        status: "completed",
        summary: "There are 3 files in 2 folders.",
        waitTimedOut: false,
      });

      const asking = await parent.agent.json<Task>("threads_delegate", {
        task: "Publish it",
        machine: "studio",
      });
      const asked = await studio.run(nextTurn(there(asking)));
      await studio.run(
        invoke("scripted.approval", {
          turn: asked.turn,
          nativeId: "question",
          question: "Which version?",
        }),
      );
      const status = await parent.agent.json<Task>("threads_taskStatus", { taskId: asking.taskId });
      expect(status).toMatchObject({ status: "running", hasPendingQuestion: true });
      expect(status.next).toContain(`on studio. Ask the user to open thread ${there(asking)}`);
      await here.run(invoke("threads.interrupt", { threadId: parent.threadId }));
      expect(await studio.run(wait(there(asking), { runId: asked.runId }))).toMatchObject({
        resultRun: { status: "interrupted" },
      });
    },
  );

  it(
    "stops the task there when its parent cancels it or a person stops the subagent",
    SLOW,
    async () => {
      const parent = await parentOn(here);
      const delegate = (task: string) =>
        parent.agent.json<Task>("threads_delegate", { task, machine: "studio" });
      const cancelled = await delegate("Rename the module");
      const stopped = await delegate("Profile it");
      await studio.run(nextTurn(there(cancelled)));
      await studio.run(nextTurn(there(stopped)));

      expect(
        await parent.agent.json("threads_taskCancel", { taskId: cancelled.taskId }),
      ).toMatchObject({ status: "cancel_requested" });
      await here.run(
        invoke("threads.stopBackground", { threadId: parent.threadId, taskId: stopped.taskId }),
      );
      for (const task of [cancelled, stopped]) {
        expect(await studio.run(wait(there(task)))).toMatchObject({ status: "interrupted" });
        expect(
          await parent.agent.json<Task>("threads_taskStatus", { taskId: task.taskId }),
        ).toMatchObject({ status: "cancelled" });
      }
    },
  );

  it(
    "starts nothing for a machine it can't reach or isn't linked to, or for work below full access",
    SLOW,
    async () => {
      await stop(away);
      const parent = await parentOn(here);
      const refused = async (agent: typeof parent.agent, name: string) => {
        const { text, isError } = await agent.call("threads_delegate", {
          task: "Try it",
          machine: name,
        });
        expect(isError).toBe(true);
        return text;
      };
      expect(await refused(parent.agent, "attic")).toContain("No machine named attic is linked");
      expect(await refused(parent.agent, "away")).toContain("away can't take this thread");
      const lower = await parentOn(here, "auto-accept-edits");
      expect(await refused(lower.agent, "studio")).toContain("Only full-access work");
      expect(await here.run(subagentsOf(parent.threadId))).toEqual([]);
      expect(await here.run(subagentsOf(lower.threadId))).toEqual([]);
    },
  );
});
