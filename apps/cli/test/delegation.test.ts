import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { ORCHESTRATOR_MCP_RUNNING_TASK_NEXT } from "@unblock/orchestration-contracts";
import * as KernelClient from "@unblock/client";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import { afterAll, beforeAll, describe, expect, it, onTestFinished } from "vite-plus/test";

import { connect } from "./http-mcp.ts";
import { gitIn, invoke, invokeAs, repository, scripted, start, why } from "./scripted-kernel.ts";

const SLOW = { timeout: 120_000 };

let kernel: Awaited<ReturnType<typeof start>>;
const folder = () => NodePath.join(kernel.home, "monodrive");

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
  readonly childThreadId: string;
  readonly title: string | null;
  readonly status: string;
  readonly summary: string | null;
  readonly waitTimedOut: boolean;
  readonly next?: string;
}
interface Waited {
  readonly status: string;
  readonly runId: string | null;
  readonly resultRun?: { readonly runId: string; readonly status: string };
}

const nextTurn = (threadId: string) => invoke<Turn>("scripted.next-turn", { threadId });
const taskTurnOf = (parentThreadId: string) =>
  invoke<Turn>("scripted.next-turn", { parentThreadId });
const finish = (turn: number, text: string) =>
  invoke("scripted.text", { turn, itemId: `answer-${turn}`, text, completed: true }).pipe(
    Effect.andThen(invoke("scripted.complete", { turn })),
  );
const thread = (accessMode = "full-access") =>
  Effect.map(
    invoke<{ threadId: string }>("threads.create", {
      folder: folder(),
      modelSelection: scripted,
      accessMode,
      workspace: { type: "folder" },
    }),
    ({ threadId }) => threadId,
  );
const send = (threadId: string, text: string) => invoke("threads.send", { threadId, text });
const wait = (threadId: string, extra: object = {}) =>
  invoke<Waited>("threads.wait", { threadId, timeoutSeconds: 60, ...extra });

/** The agent of a turn, calling the kernel's tools over its own MCP credential. */
const agentOf = (turn: Turn) =>
  Effect.promise(async () => {
    const session = await connect(turn.mcp?.url ?? "", turn.mcp?.authorization ?? "");
    return {
      call: (name: string, input: object) => Effect.promise(() => session.call(name, input)),
      json: <A>(name: string, input: object) =>
        Effect.flatMap(
          Effect.promise(() => session.call(name, input)),
          ({ text, isError }) =>
            isError === true ? Effect.die(new Error(text)) : Effect.succeed(JSON.parse(text) as A),
        ),
    };
  });

/** A parent thread in a turn, with its agent. */
const parentAt = (accessMode = "full-access", text = "Plan the release") =>
  Effect.gen(function* () {
    const threadId = yield* thread(accessMode);
    yield* send(threadId, text);
    const turn = yield* nextTurn(threadId);
    return { threadId, turn, agent: yield* agentOf(turn) };
  });

beforeAll(async () => {
  kernel = await start("delegation-");
  repository(folder());
}, SLOW.timeout);

afterAll(async () => {
  await kernel?.stop();
});

describe("delegation", () => {
  it(
    "starts a task that goes on, and wakes its parent with the result after the parent's run ended",
    SLOW,
    async () => {
      const result = await kernel.run(
        Effect.gen(function* () {
          const parent = yield* parentAt();
          const delegated = yield* parent.agent.json<Task>("threads_delegate", {
            task: "Write the changelog",
            title: "Changelog",
          });
          const child = yield* nextTurn(delegated.childThreadId);
          yield* finish(parent.turn.turn, "Delegated the changelog.");
          const parentEnded = yield* wait(parent.threadId);
          yield* finish(child.turn, "The changelog is written.");
          const wake = yield* nextTurn(parent.threadId);
          const woken = yield* agentOf(wake);
          const status = yield* woken.json<Task>("threads_taskStatus", {
            taskId: delegated.taskId,
          });
          yield* finish(wake.turn, "Read it.");
          const settled = yield* wait(parent.threadId, { untilDelegatedWorkSettled: true });
          const read = yield* invoke<{
            thread: { tasks?: ReadonlyArray<object>; taskCount?: number };
          }>("threads.read", { threadId: parent.threadId });
          const childRead = yield* invoke<{ thread: { parentThreadId?: string } }>("threads.read", {
            threadId: delegated.childThreadId,
          });
          return {
            delegated: {
              status: delegated.status,
              next: delegated.next,
              title: delegated.title,
            },
            child: { text: child.text, accessMode: child.accessMode, cwd: child.cwd },
            parentEnded: { status: parentEnded.status, runId: parentEnded.runId },
            wake: {
              isNewRun: wake.runId !== parent.turn.runId,
              hasResult: wake.text.includes("The changelog is written."),
            },
            status: { status: status.status, summary: status.summary, next: status.next },
            settled: settled.resultRun,
            wakeRunId: wake.runId,
            parentRunId: parent.turn.runId,
            parentCwd: parent.turn.cwd,
            tasks: read.thread.tasks,
            taskCount: read.thread.taskCount,
            childParent: childRead.thread.parentThreadId,
            parentThreadId: parent.threadId,
            taskId: delegated.taskId,
            childThreadId: delegated.childThreadId,
          };
        }),
      );
      expect(result).toEqual({
        ...result,
        delegated: {
          status: expect.stringMatching(/^(starting|running)$/),
          next: ORCHESTRATOR_MCP_RUNNING_TASK_NEXT,
          title: "Changelog",
        },
        child: {
          text: expect.stringMatching(
            /sent this message, not the user\.\]\n\nWrite the changelog$/,
          ),
          accessMode: "full-access",
          cwd: result.parentCwd,
        },
        parentEnded: { status: "completed", runId: result.parentRunId },
        wake: { isNewRun: true, hasResult: true },
        status: { status: "completed", summary: "The changelog is written.", next: undefined },
        settled: { runId: result.wakeRunId, status: "completed" },
        tasks: [
          {
            taskId: result.taskId,
            childThreadId: result.childThreadId,
            title: "Changelog",
            status: "completed",
          },
        ],
        taskCount: 1,
        childParent: result.parentThreadId,
      });
    },
  );

  it(
    "gives a parent that waits the result in the same run, and wakes it later when the wait times out",
    SLOW,
    async () => {
      const result = await kernel.run(
        Effect.gen(function* () {
          const parent = yield* parentAt();
          const waiting = yield* Effect.forkScoped(
            parent.agent.json<Task>("threads_delegate", {
              task: "Count the files",
              mode: "wait",
            }),
          );
          const child = yield* taskTurnOf(parent.threadId);
          yield* finish(child.turn, "There are 3 files.");
          const waited = yield* Fiber.join(waiting);
          const timedOut = yield* parent.agent.json<Task>("threads_delegate", {
            task: "Count the lines",
            mode: "wait",
            timeoutSeconds: 0.001,
          });
          const slow = yield* nextTurn(timedOut.childThreadId);
          yield* finish(parent.turn.turn, "Waited.");
          yield* wait(parent.threadId);
          yield* finish(slow.turn, "There are 40 lines.");
          const wake = yield* nextTurn(parent.threadId);
          yield* finish(wake.turn, "Got the lines.");
          const settled = yield* wait(parent.threadId, { untilDelegatedWorkSettled: true });
          return {
            waited: {
              status: waited.status,
              summary: waited.summary,
              waitTimedOut: waited.waitTimedOut,
              next: waited.next,
            },
            timedOut: {
              status: timedOut.status,
              waitTimedOut: timedOut.waitTimedOut,
              next: timedOut.next,
            },
            wake: { isNewRun: wake.runId !== parent.turn.runId, text: wake.text },
            settled: settled.resultRun?.runId === wake.runId,
          };
        }),
      );
      expect(result).toEqual({
        waited: {
          status: "completed",
          summary: "There are 3 files.",
          waitTimedOut: false,
          next: undefined,
        },
        timedOut: {
          status: expect.stringMatching(/^(starting|running)$/),
          waitTimedOut: true,
          next: ORCHESTRATOR_MCP_RUNNING_TASK_NEXT,
        },
        wake: { isNewRun: true, text: expect.stringContaining("There are 40 lines.") },
        settled: true,
      });
    },
  );

  it("cancels a running task, and keeps the result of one that already ended", SLOW, async () => {
    const result = await kernel.run(
      Effect.gen(function* () {
        const parent = yield* parentAt();
        const running = yield* parent.agent.json<Task>("threads_delegate", {
          task: "Rename the module",
        });
        yield* nextTurn(running.childThreadId);
        const cancel = yield* parent.agent.json<{ status: string }>("threads_taskCancel", {
          taskId: running.taskId,
        });
        const childEnded = yield* wait(running.childThreadId);
        const cancelled = yield* parent.agent.json<Task>("threads_taskStatus", {
          taskId: running.taskId,
        });
        const finishing = yield* Effect.forkScoped(
          parent.agent.json<Task>("threads_delegate", { task: "Lint", mode: "wait" }),
        );
        const linting = yield* taskTurnOf(parent.threadId);
        yield* finish(linting.turn, "No lint errors.");
        const finished = yield* Fiber.join(finishing);
        const late = yield* parent.agent.json<{ status: string }>("threads_taskCancel", {
          taskId: finished.taskId,
        });
        const kept = yield* parent.agent.json<Task>("threads_taskStatus", {
          taskId: finished.taskId,
        });
        yield* finish(parent.turn.turn, "Done.");
        const settled = yield* wait(parent.threadId, { untilDelegatedWorkSettled: true });
        return {
          cancel: cancel.status,
          childEnded: childEnded.status,
          cancelled: cancelled.status,
          late: late.status,
          kept: { status: kept.status, summary: kept.summary },
          settled: settled.resultRun?.runId === parent.turn.runId,
        };
      }),
    );
    expect(result).toEqual({
      cancel: "cancel_requested",
      childEnded: "interrupted",
      cancelled: expect.stringMatching(/^(cancelled|interrupted)$/),
      late: "completed",
      kept: { status: "completed", summary: "No lint errors." },
      settled: true,
    });
  });

  it("stops a parent's tasks when the parent is stopped", SLOW, async () => {
    const result = await kernel.run(
      Effect.gen(function* () {
        const parent = yield* parentAt();
        const task = yield* parent.agent.json<Task>("threads_delegate", { task: "Profile it" });
        yield* nextTurn(task.childThreadId);
        yield* invoke("threads.interrupt", { threadId: parent.threadId });
        const parentEnded = yield* wait(parent.threadId);
        const childEnded = yield* wait(task.childThreadId);
        return { parent: parentEnded.status, child: childEnded.status };
      }),
    );
    expect(result).toEqual({ parent: "interrupted", child: "interrupted" });
  });

  it(
    "deletes a parent's tasks with it, their own worktrees included, and gives a task in a worktree its own folder",
    SLOW,
    async () => {
      const result = await kernel.run(
        Effect.gen(function* () {
          const { threadId: parentId } = yield* invoke<{ threadId: string }>("threads.create", {
            folder: folder(),
            modelSelection: scripted,
            accessMode: "full-access",
          });
          yield* send(parentId, "Split the work");
          const turn = yield* nextTurn(parentId);
          const agent = yield* agentOf(turn);
          const task = yield* agent.json<Task>("threads_delegate", {
            task: "Try the refactor",
            isolation: "worktree",
          });
          const child = yield* nextTurn(task.childThreadId);
          const childAgent = yield* agentOf(child);
          const subtask = yield* childAgent.json<Task>("threads_delegate", {
            task: "Try it another way",
            isolation: "worktree",
          });
          const grandchild = yield* nextTurn(subtask.childThreadId);
          const folders = [child.cwd, grandchild.cwd].flatMap((cwd) => (cwd === null ? [] : [cwd]));
          const foldersExisted = folders.map((cwd) => NodeFS.existsSync(cwd));
          if (!turn.cwd) throw new Error("Expected the parent's checkout");
          NodeFS.writeFileSync(NodePath.join(turn.cwd, "parent.md"), "edits");
          const check = invoke<{ discardWorktree?: { worktreePath: string; branch: string } }>(
            "threads.checkDelete",
            { threadId: parentId },
          );
          const { discardWorktree } = yield* check;
          expect(discardWorktree?.worktreePath).toBe(turn.cwd);
          for (const cwd of folders) NodeFS.writeFileSync(NodePath.join(cwd, "draft.md"), "wip");
          const refused = yield* why(invoke("threads.delete", { threadId: parentId }));
          expect((yield* check).discardWorktree).toBeUndefined();
          const blocked = yield* why(
            invoke("threads.delete", { threadId: parentId, discardWorktree }),
          );
          for (const id of [task.childThreadId, subtask.childThreadId])
            expect(blocked).toContain(id);
          for (const cwd of folders)
            expect(NodeFS.readFileSync(NodePath.join(cwd, "draft.md"), "utf8")).toBe("wip");
          const deleted = yield* invoke<{ worktree: { removed: boolean } | null }>(
            "threads.delete",
            { threadId: parentId, discardChanges: true },
          );
          const childGone = yield* why(invoke("threads.read", { threadId: task.childThreadId }));
          return {
            separate: new Set([turn.cwd, child.cwd, grandchild.cwd]).size === 3,
            idsKeepTheirLength: subtask.childThreadId.length === task.childThreadId.length,
            foldersExisted,
            refusedNames: [task.childThreadId, subtask.childThreadId].map((id) =>
              refused.includes(id),
            ),
            foldersRemoved: folders.map((cwd) => !NodeFS.existsSync(cwd)),
            branchesLeft: gitIn(folder(), "for-each-ref", "--format=%(refname)", "refs/heads/un")
              .split("\n")
              .filter(Boolean),
            parentWorktreeRemoved: deleted.worktree?.removed,
            childGone,
            childThreadId: task.childThreadId,
          };
        }),
      );
      expect(result).toEqual({
        ...result,
        separate: true,
        idsKeepTheirLength: true,
        foldersExisted: [true, true],
        refusedNames: [true, true],
        foldersRemoved: [true, true],
        branchesLeft: [],
        parentWorktreeRemoved: true,
        childGone: `threads.read failed: There is no thread ${result.childThreadId}.`,
      });
    },
  );

  it(
    "starts at most eight tasks at once from one thread, however many calls arrive together",
    SLOW,
    async () => {
      const result = await kernel.run(
        Effect.gen(function* () {
          const parent = yield* parentAt();
          const calls = yield* Effect.all(
            Array.from({ length: 12 }, (_, index) =>
              parent.agent.call("threads_delegate", {
                task: `Check package ${index}`,
                requestId: `check-${index}`,
              }),
            ),
            { concurrency: "unbounded" },
          );
          const started = calls.flatMap(({ text, isError }) =>
            isError === true ? [] : [JSON.parse(text) as Task],
          );
          for (const task of started) yield* nextTurn(task.childThreadId);
          const firstIndex = calls.findIndex(({ isError }) => isError !== true);
          const retried = yield* parent.agent.json<Task>("threads_delegate", {
            task: `Check package ${firstIndex}`,
            requestId: `check-${firstIndex}`,
          });
          for (const task of started) {
            yield* parent.agent.json("threads_taskCancel", { taskId: task.taskId });
            yield* wait(task.childThreadId);
          }
          yield* finish(parent.turn.turn, "Checked.");
          yield* wait(parent.threadId, { untilDelegatedWorkSettled: true });
          return {
            started: started.length,
            retried: retried.taskId === started[0]?.taskId,
            refused: [
              ...new Set(calls.filter(({ isError }) => isError === true).map(({ text }) => text)),
            ],
          };
        }),
      );
      expect(result).toEqual({
        started: 8,
        retried: true,
        refused: [
          "threads.delegate failed: This thread already has 8 tasks running, the most it may. Wait for one to end, or cancel one with threads.taskCancel.",
        ],
      });
    },
  );

  it(
    "lets an agent answer its task's question, never its approval, and wakes it with the question",
    SLOW,
    async () => {
      const result = await kernel.run(
        Effect.gen(function* () {
          const parent = yield* parentAt();
          const task = yield* parent.agent.json<Task>("threads_delegate", { task: "Name it" });
          const child = yield* nextTurn(task.childThreadId);
          const approval = yield* invoke<{ requestId: string }>("scripted.approval", {
            turn: child.turn,
            nativeId: "approve-rename",
          });
          yield* wait(task.childThreadId);
          const approve = { threadId: task.childThreadId, requestId: approval.requestId };
          const byDecision = yield* parent.agent.call("threads_respond", {
            ...approve,
            decision: "accept",
          });
          const byAnswers = yield* parent.agent.call("threads_respond", {
            ...approve,
            answers: { question: "yes" },
          });
          yield* invoke("threads.respond", { ...approve, decision: "accept" });
          yield* invoke("scripted.next-response", {});
          yield* finish(parent.turn.turn, "Waiting for the name.");
          yield* wait(parent.threadId);
          const question = yield* invoke<{ requestId: string }>("scripted.approval", {
            turn: child.turn,
            nativeId: "ask-name",
            question: "Which name?",
          });
          const wake = yield* nextTurn(parent.threadId);
          const woken = yield* agentOf(wake);
          const answered = yield* woken.call("threads_respond", {
            threadId: task.childThreadId,
            requestId: question.requestId,
            answers: { question: "Bolt" },
          });
          const response = yield* invoke<{ answers?: object }>("scripted.next-response", {});
          yield* finish(wake.turn, "Answered.");
          yield* wait(parent.threadId);
          yield* finish(child.turn, "Named it Bolt.");
          const reported = yield* nextTurn(parent.threadId);
          yield* finish(reported.turn, "Done.");
          yield* wait(parent.threadId, { untilDelegatedWorkSettled: true });
          return {
            byDecision,
            byAnswers,
            wake: wake.text.includes(question.requestId) && wake.text.includes(task.childThreadId),
            answered: answered.isError,
            answers: response.answers,
          };
        }),
      );
      const refused = {
        text: "threads.respond failed: An agent answers only the questions of a task it delegated, never an approval; the person using Unblock approves it.",
        isError: true,
      };
      expect(result).toEqual({
        byDecision: refused,
        byAnswers: refused,
        wake: true,
        answered: false,
        answers: { question: "Bolt" },
      });
    },
  );

  it("says which threads a task descends from and what each one started", SLOW, async () => {
    const result = await kernel.run(
      Effect.gen(function* () {
        interface Lineage {
          readonly parents: ReadonlyArray<{ readonly threadId: string; readonly title: string }>;
          readonly subagents: ReadonlyArray<Record<string, unknown>>;
          readonly total: number;
        }
        const lineage = (threadId: string) => invoke<Lineage>("threads.lineage", { threadId });
        const parent = yield* parentAt();
        const task = yield* parent.agent.json<Task>("threads_delegate", {
          task: "Audit it",
          title: "Audit",
        });
        const child = yield* nextTurn(task.childThreadId);
        const childAgent = yield* agentOf(child);
        const subtask = yield* childAgent.json<Task>("threads_delegate", {
          task: "Audit the tests",
          title: "Tests",
        });
        const grandchild = yield* nextTurn(subtask.childThreadId);
        const working = yield* lineage(parent.threadId);
        const deepest = yield* lineage(subtask.childThreadId);
        yield* finish(child.turn, "Delegated the tests.");
        yield* finish(grandchild.turn, "x".repeat(5_000));
        yield* nextTurn(task.childThreadId);
        const ended = yield* lineage(task.childThreadId);
        yield* invoke("threads.interrupt", { threadId: parent.threadId });
        yield* wait(parent.threadId);
        yield* wait(task.childThreadId);
        return {
          working,
          deepest: { ...deepest, parents: deepest.parents.map(({ threadId }) => threadId) },
          ended,
          expected: [parent.threadId, task.childThreadId],
          subtask,
        };
      }),
    );
    expect(result.working).toMatchObject({
      parents: [],
      subagents: [
        {
          id: expect.any(String),
          childThreadId: result.expected[1],
          title: "Audit",
          status: "running",
          providerInstanceId: scripted.instanceId,
          modelSelection: scripted,
          result: null,
        },
      ],
      total: 1,
    });
    expect(result.deepest).toEqual({ parents: result.expected, subagents: [], total: 0 });
    expect(result.ended.parents.map(({ threadId }) => threadId)).toEqual([result.expected[0]]);
    expect(result.ended.subagents).toMatchObject([
      { childThreadId: result.subtask.childThreadId, status: "completed", result: "x".repeat(280) },
    ]);
  });

  it("follows every subagent under a thread, and stops one from there", SLOW, async () => {
    const result = await kernel.run(
      Effect.gen(function* () {
        interface Subagent {
          readonly id: string;
          readonly threadId: string;
          readonly childThreadId: string;
          readonly status: string;
          readonly stoppable: boolean;
        }
        interface Item {
          readonly parents?: ReadonlyArray<{ readonly threadId: string }>;
          readonly subagents: ReadonlyArray<Subagent>;
        }
        const client = yield* KernelClient.KernelClient;
        const follow = (threadId: string) =>
          Effect.gen(function* () {
            const items = yield* Queue.unbounded<Item>();
            yield* client["stream.subscribe"]({
              id: "threads.subagents",
              input: { threadId },
            }).pipe(
              Stream.runForEach(({ item }) =>
                // `threads.subagents` declares this item's Schema.
                Queue.offer(items, item as Item),
              ),
              Effect.forkScoped,
            );
            const first = yield* Queue.take(items);
            const changed = (childThreadId: string, status: string) =>
              Queue.take(items).pipe(
                Effect.map(({ subagents }) =>
                  subagents.find(
                    (each) => each.childThreadId === childThreadId && each.status === status,
                  ),
                ),
                Effect.repeat({ until: (found) => found !== undefined }),
              );
            return { first, changed };
          });
        const parent = yield* parentAt();
        const top = yield* follow(parent.threadId);
        const task = yield* parent.agent.json<Task>("threads_delegate", { task: "Audit it" });
        const started = yield* top.changed(task.childThreadId, "running");
        const child = yield* nextTurn(task.childThreadId);
        const subtask = yield* (yield* agentOf(child)).json<Task>("threads_delegate", {
          task: "Audit the tests",
        });
        yield* nextTurn(subtask.childThreadId);
        const nested = yield* top.changed(subtask.childThreadId, "running");
        const again = yield* follow(parent.threadId);
        const deepest = yield* follow(subtask.childThreadId);
        yield* invoke("threads.stopBackground", {
          threadId: task.childThreadId,
          taskId: subtask.taskId,
        });
        const stopped = yield* top.changed(subtask.childThreadId, "interrupted");
        const own = yield* deepest.changed(subtask.childThreadId, "interrupted");
        yield* invokeAs({ who: "automation", level: "full-access" }, "threads.stopBackground", {
          threadId: parent.threadId,
          taskId: task.taskId,
        });
        yield* top.changed(task.childThreadId, "interrupted");
        const [byAutomation, byPerson] = yield* Effect.all(
          [task, subtask].map(({ childThreadId }) =>
            Effect.map(
              invoke("threads.read", { threadId: childThreadId, view: "activity" }),
              JSON.stringify,
            ),
          ),
        );
        yield* invoke("threads.interrupt", { threadId: parent.threadId });
        yield* wait(parent.threadId);
        yield* wait(task.childThreadId);
        const ids = ({ subagents }: typeof top.first) => subagents.map(({ id }) => id).toSorted();
        return {
          empty: top.first.subagents,
          started,
          nested,
          again: ids(again.first),
          deepest: ids(deepest.first),
          parents: deepest.first.parents?.map(({ threadId }) => threadId),
          stopped,
          own,
          byAutomation,
          byPerson,
          runId: parent.turn.runId,
          parent: parent.threadId,
          task,
          subtask,
        };
      }),
    );
    const { parent, task, subtask } = result;
    expect(result).toMatchObject({
      empty: [],
      started: { id: task.taskId, threadId: parent, runId: result.runId, stoppable: true },
      nested: { id: subtask.taskId, threadId: task.childThreadId, stoppable: true },
      again: [task.taskId, subtask.taskId].toSorted(),
      deepest: [subtask.taskId],
      parents: [parent, task.childThreadId],
      stopped: { id: subtask.taskId, stoppable: false },
      own: { id: subtask.taskId },
      byAutomation: expect.stringContaining("Stopped by an automation."),
      byPerson: expect.stringContaining("Stopped by user"),
    });
  });

  it("marks the subagents of undone turns, at once and when read again", SLOW, async () => {
    const result = await kernel.run(
      Effect.gen(function* () {
        interface Item {
          readonly subagents: ReadonlyArray<{ readonly id: string; readonly undone?: boolean }>;
        }
        const client = yield* KernelClient.KernelClient;
        const follow = (threadId: string) =>
          Effect.gen(function* () {
            const items = yield* Queue.unbounded<Item>();
            yield* client["stream.subscribe"]({
              id: "threads.subagents",
              input: { threadId },
            }).pipe(
              Stream.runForEach(({ item }) =>
                // `threads.subagents` declares this item's Schema.
                Queue.offer(items, item as Item),
              ),
              Effect.forkScoped,
            );
            return items;
          });
        const undoneIn = ({ subagents }: Item) =>
          subagents.filter(({ undone }) => undone).map(({ id }) => id);
        const root = yield* parentAt();
        const kept = yield* root.agent.json<Task>("threads_delegate", { task: "Keep it" });
        yield* finish((yield* nextTurn(kept.childThreadId)).turn, "Kept.");
        const task = yield* root.agent.json<Task>("threads_delegate", { task: "Audit it" });
        const child = yield* nextTurn(task.childThreadId);
        const subtask = yield* (yield* agentOf(child)).json<Task>("threads_delegate", {
          task: "Audit the tests",
        });
        const deepest = yield* nextTurn(subtask.childThreadId);
        yield* finish(child.turn, "Delegated the tests.");
        yield* wait(task.childThreadId);
        yield* finish(deepest.turn, "Audited.");
        yield* finish((yield* nextTurn(task.childThreadId)).turn, "Audited them all.");
        yield* wait(task.childThreadId, { untilDelegatedWorkSettled: true });
        const items = yield* follow(root.threadId);
        const before = undoneIn(yield* Queue.take(items));
        yield* invoke("threads.rollback", {
          threadId: task.childThreadId,
          turn: 0,
          restoreFiles: false,
        });
        const live = yield* Queue.take(items).pipe(
          Effect.map(undoneIn),
          Effect.repeat({ until: (ids) => ids.length > 0 }),
        );
        const again = undoneIn(yield* Queue.take(yield* follow(root.threadId)));
        yield* invoke("threads.interrupt", { threadId: root.threadId });
        return { before, live, again, subtask: subtask.taskId };
      }),
    );
    expect(result).toEqual({
      before: [],
      live: [result.subtask],
      again: [result.subtask],
      subtask: result.subtask,
    });
  });

  it("lowers a parent's tasks with it, and raises none", SLOW, async () => {
    const result = await kernel.run(
      Effect.gen(function* () {
        const parent = yield* parentAt();
        const task = yield* parent.agent.json<Task>("threads_delegate", { task: "Audit it" });
        const child = yield* nextTurn(task.childThreadId);
        const childAgent = yield* agentOf(child);
        const subtask = yield* childAgent.json<Task>("threads_delegate", {
          task: "Audit the tests",
          accessMode: "auto-accept-edits",
        });
        yield* nextTurn(subtask.childThreadId);
        const modes = Effect.all(
          [task.childThreadId, subtask.childThreadId].map((threadId) =>
            Effect.map(
              invoke<{ thread: { accessMode: string } }>("threads.read", { threadId }),
              (read) => read.thread.accessMode,
            ),
          ),
        );
        const set = (accessMode: string) =>
          invoke("threads.setAccessMode", { threadId: parent.threadId, accessMode });
        yield* set("approval-required");
        const lowered = yield* modes;
        yield* set("full-access");
        const raised = yield* modes;
        yield* parent.agent.json("threads_taskCancel", { taskId: task.taskId });
        yield* wait(task.childThreadId);
        yield* wait(subtask.childThreadId);
        yield* finish(parent.turn.turn, "Audited.");
        yield* wait(parent.threadId, { untilDelegatedWorkSettled: true });
        return { lowered, raised };
      }),
    );
    expect(result).toEqual({
      lowered: ["approval-required", "approval-required"],
      raised: ["approval-required", "approval-required"],
    });
  });

  it("answers fast calls on one session while a slow one waits there", SLOW, async () => {
    const result = await kernel.run(
      Effect.gen(function* () {
        const parent = yield* parentAt();
        const waiting = yield* Effect.forkScoped(
          parent.agent.json<Task>("threads_delegate", { task: "Bisect it", mode: "wait" }),
        );
        const child = yield* taskTurnOf(parent.threadId);
        const reads = yield* Effect.all(
          [1, 2, 3].map(() =>
            parent.agent.json<{ thread: { threadId: string } }>("threads_read", {}),
          ),
          { concurrency: "unbounded" },
        );
        yield* finish(child.turn, "Commit 3 broke it.");
        const waited = yield* Fiber.join(waiting);
        yield* finish(parent.turn.turn, "Found it.");
        yield* wait(parent.threadId, { untilDelegatedWorkSettled: true });
        return {
          reads: reads.map((read) => read.thread.threadId === parent.threadId),
          waited: waited.summary,
        };
      }),
    );
    expect(result).toEqual({ reads: [true, true, true], waited: "Commit 3 broke it." });
  });

  it(
    "refuses a person, a task above its parent, another thread's agent and a task too deep",
    SLOW,
    async () => {
      const result = await kernel.run(
        Effect.gen(function* () {
          const person = yield* why(invoke("threads.delegate", { task: "Anything" }));
          const narrow = yield* parentAt("auto-accept-edits", "Narrow work");
          const above = yield* narrow.agent.call("threads_delegate", {
            task: "Deploy",
            accessMode: "full-access",
          });
          const parent = yield* parentAt();
          const delegating = yield* Effect.forkScoped(
            parent.agent.json<Task>("threads_delegate", {
              task: "Investigate the crash",
              mode: "wait",
              timeoutSeconds: 45,
            }),
          );
          const child = yield* taskTurnOf(parent.threadId);
          const childAgent = yield* agentOf(child);
          const subDelegating = yield* Effect.forkScoped(
            childAgent.json<Task>("threads_delegate", { task: "Read the logs", mode: "wait" }),
          );
          const grandchild = yield* taskTurnOf(child.threadId);
          const grandAgent = yield* agentOf(grandchild);
          const tooDeep = yield* grandAgent.call("threads_delegate", { task: "Go deeper" });
          yield* finish(grandchild.turn, "The logs show a timeout.");
          const sub = yield* Fiber.join(subDelegating);
          const parentRead = yield* parent.agent.json<{
            thread: { tasks?: ReadonlyArray<object> };
          }>("threads_read", {});
          const childThreadId = (yield* invoke<{
            thread: { tasks: ReadonlyArray<{ childThreadId: string; taskId: string }> };
          }>("threads.read", { threadId: parent.threadId })).thread.tasks[0]!;
          const notTheirs = yield* narrow.agent.call("threads_send", {
            threadId: childThreadId.childThreadId,
            text: "Hello",
          });
          const notTheirTask = yield* narrow.agent.call("threads_taskStatus", {
            taskId: childThreadId.taskId,
          });
          const toOwnChild = yield* parent.agent.call("threads_send", {
            threadId: childThreadId.childThreadId,
            text: "Also check the config",
            mode: "steer",
          });
          yield* finish(child.turn, "A timeout in the config.");
          const delegated = yield* Fiber.join(delegating);
          yield* finish(parent.turn.turn, "Found it.");
          yield* finish(narrow.turn.turn, "Nothing to do.");
          yield* wait(parent.threadId, { untilDelegatedWorkSettled: true });
          yield* wait(narrow.threadId);
          return {
            person,
            above,
            tooDeep,
            sub: sub.summary,
            parentTasks: parentRead.thread.tasks?.length,
            notTheirs,
            notTheirTask,
            toOwnChild: toOwnChild.isError,
            delegated: delegated.summary,
            narrowThread: narrow.threadId,
            parentThread: parent.threadId,
            childThreadId: childThreadId.childThreadId,
            taskId: childThreadId.taskId,
          };
        }),
      );
      expect(result).toEqual({
        ...result,
        person:
          "threads.delegate failed: Only a thread's agent delegates a task, from a turn in progress. To start work yourself, use threads.create and threads.send.",
        above: {
          text: "threads.delegate failed: Child runtime mode full-access is broader than parent mode auto-accept-edits.",
          isError: true,
        },
        tooDeep: {
          text: "threads.delegate failed: This thread is a task 2 levels below the thread that started the work, and a task that deep can't delegate further. Do the work yourself.",
          isError: true,
        },
        sub: "The logs show a timeout.",
        parentTasks: 1,
        notTheirs: {
          text: `threads.send failed: The agent of thread ${result.narrowThread} can act only on its own thread and the tasks it delegated, not on ${result.childThreadId}.`,
          isError: true,
        },
        notTheirTask: {
          text: `threads.taskStatus failed: Delegated task ${result.taskId} belongs to thread ${result.parentThread}, not thread ${result.narrowThread}. Only the thread that delegated a task can check or cancel it.`,
          isError: true,
        },
        toOwnChild: false,
        delegated: "A timeout in the config.",
      });
    },
  );

  it(
    "ends a task's worktree setup when its agent's call goes away or the kernel stops, leaving no worktree or branch and the task failed",
    SLOW,
    async () => {
      const scratch = NodeFS.mkdtempSync(NodePath.join(kernel.home, "..", "delegation-slow-"));
      const reached = NodePath.join(scratch, "reached");
      NodeChildProcess.execFileSync("mkfifo", [reached]);
      const groups = NodePath.join(scratch, "groups");
      const ssh = NodePath.join(scratch, "ssh");
      NodeFS.writeFileSync(
        ssh,
        `#!/bin/sh\nps -o pgid= $$ >> '${groups}'\necho reached > '${reached}'\nexec cat\n`,
        { mode: 0o755 },
      );
      const repo = repository(NodePath.join(scratch, "monodrive"));
      const lib = repository(NodePath.join(scratch, "lib"));
      gitIn(repo, "-c", "protocol.file.allow=always", "submodule", "add", "-q", lib, "lib");
      gitIn(repo, "config", "-f", ".gitmodules", "submodule.lib.url", "ssh://slow.invalid/lib.git");
      gitIn(repo, "config", "--remove-section", "submodule.lib");
      NodeFS.rmSync(NodePath.join(repo, ".git", "modules"), { recursive: true });
      gitIn(repo, "add", ".gitmodules");
      gitIn(repo, "commit", "-q", "-m", "lib");
      const own = await start("delegation-stop-", { GIT_SSH_COMMAND: ssh });
      onTestFinished(() => {
        own.kill();
        const started = NodeFS.existsSync(groups) ? NodeFS.readFileSync(groups, "utf8") : "";
        for (const group of started.split("\n").filter((line) => line.trim() !== "")) {
          try {
            process.kill(-Number(group), "SIGKILL");
          } catch {}
        }
        NodeFS.rmSync(scratch, { recursive: true, force: true });
      });
      const setupReached = Effect.promise(() => NodeFS.promises.readFile(reached, "utf8"));
      const left = () => ({
        worktrees: gitIn(repo, "worktree", "list", "--porcelain")
          .split("\n")
          .filter((line) => line.startsWith("worktree ")).length,
        branches: gitIn(repo, "for-each-ref", "--format=%(refname)", "refs/heads/un")
          .split("\n")
          .filter(Boolean),
      });

      const result = await own.run(
        Effect.gen(function* () {
          yield* invoke("settings.set", { id: "threads.worktreeSubmodules", value: "top-level" });
          const { threadId } = yield* invoke<{ threadId: string }>("threads.create", {
            folder: repo,
            modelSelection: scripted,
            accessMode: "full-access",
            workspace: { type: "folder" },
          });
          yield* send(threadId, "Split the work");
          const turn = yield* invoke<Turn>("scripted.next-turn", { threadId });
          const session = yield* Effect.promise(() =>
            connect(turn.mcp?.url ?? "", turn.mcp?.authorization ?? ""),
          );
          const abort = new AbortController();
          const call = session
            .call(
              "threads_delegate",
              { task: "Try the refactor", isolation: "worktree" },
              {},
              abort.signal,
            )
            .catch(() => undefined);
          yield* setupReached;
          abort.abort();
          yield* Effect.promise(() => call);
          const read = yield* invoke<{
            thread: { tasks?: ReadonlyArray<{ childThreadId: string }> };
          }>("threads.read", { threadId });
          const tasks = read.thread.tasks ?? [];
          const ended = yield* wait(tasks[0]?.childThreadId ?? "");
          const afterCut = { tasks: tasks.length, child: ended.status, ...left() };
          yield* Effect.forkChild(
            invokeAs({ who: "agent", level: "full-access", thread: threadId }, "threads.delegate", {
              task: "Try it another way",
              isolation: "worktree",
            }).pipe(Effect.ignore),
          );
          yield* setupReached;
          const stopped = yield* Effect.promise(() => own.stop());
          return { afterCut, stopped };
        }),
      );

      expect({ ...result, afterStop: left() }, own.log.slice(-12).join("\n")).toEqual({
        afterCut: { tasks: 1, child: "failed", worktrees: 1, branches: [] },
        stopped: 130,
        afterStop: { worktrees: 1, branches: [] },
      });
    },
  );
});
