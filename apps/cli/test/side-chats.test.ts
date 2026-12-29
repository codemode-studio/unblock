import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as KernelClient from "@unblock/client";
import type { Caller } from "@unblock/contracts/caller";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";

import { connect } from "./http-mcp.ts";
import {
  gitIn,
  invoke,
  invokeAs,
  repository,
  scripted,
  type ScriptedKernel,
  start,
  why,
} from "./scripted-kernel.ts";

const SLOW = { timeout: 120_000 };

let kernel: ScriptedKernel;
let repoCount = 0;
const freshRepo = () =>
  repository(NodePath.join(kernel.home, "repos", `monodrive-${(repoCount += 1)}`));

interface Turn {
  readonly turn: number;
  readonly runId: string;
  readonly text: string;
  readonly instanceId: string;
  readonly cwd: string | null;
  readonly runtimeMode?: string;
  readonly forkedFrom: string | null;
  readonly mcp?: { readonly url: string; readonly authorization: string };
}
interface Created {
  readonly threadId: string;
  readonly worktreePath: string | null;
  readonly agentFolder: string;
}
interface SideChat {
  readonly threadId: string;
  readonly sideChatOf: string;
  readonly runId?: string;
}
interface Listed {
  readonly threads: ReadonlyArray<{
    readonly threadId: string;
    readonly accessMode: string;
    readonly worktreePath: string | null;
    readonly sideChatOf?: string;
    readonly forkOf?: { readonly threadId: string };
  }>;
}
interface SidebarRow {
  readonly threadId: string;
  readonly sideChats?: ReadonlyArray<{ threadId: string; title: string; working: boolean }>;
}

const create = (folder: string, accessMode = "full-access") =>
  invoke<Created>("threads.create", { folder, modelSelection: scripted, accessMode });
const send = (threadId: string, text: string) => invoke("threads.send", { threadId, text });
const nextTurn = (threadId: string) => invoke<Turn>("scripted.next-turn", { threadId });
const wait = (threadId: string) => invoke("threads.wait", { threadId, timeoutSeconds: 60 });
const answer = (turn: Turn, text: string) =>
  invoke("scripted.text", {
    turn: turn.turn,
    itemId: `answer-${turn.turn}`,
    text,
    completed: true,
  }).pipe(Effect.andThen(invoke("scripted.complete", { turn: turn.turn })));
const answered = (threadId: string, text: string) =>
  Effect.gen(function* () {
    const turn = yield* nextTurn(threadId);
    yield* answer(turn, text);
    yield* wait(threadId);
    return turn;
  });
const sideChat = (threadId: string, input: object = {}) =>
  invoke<SideChat>("threads.sideChat", { threadId, ...input });
const textsOf = (threadId: string) =>
  Effect.map(
    invoke<{ items: ReadonlyArray<{ text?: string }> }>("threads.read", { threadId, limit: 50 }),
    ({ items }) => items.flatMap(({ text }) => text ?? []),
  );
const idsOf = (input: object) =>
  Effect.map(invoke<Listed>("threads.list", input), ({ threads }) =>
    threads.map(({ threadId }) => threadId),
  );
const modeOf = (threadId: string) =>
  Effect.map(
    invoke<{ thread: { accessMode: string } }>("threads.read", { threadId, limit: 1 }),
    ({ thread }) => thread.accessMode,
  );
const exists = (threadId: string) =>
  Effect.map(invoke<{ exists: boolean }>("threads.exists", { threadId }), (got) => got.exists);
const sidebar = Effect.gen(function* () {
  const client = yield* KernelClient.KernelClient;
  const first = yield* client["stream.subscribe"]({ id: "threads.sidebar", input: {} }).pipe(
    Stream.runHead,
  );
  // `threads.sidebar` declares this item's Schema.
  return first._tag === "Some"
    ? (first.value.item as { rows: ReadonlyArray<SidebarRow> }).rows
    : [];
});

beforeAll(async () => {
  kernel = await start("side-chats-");
}, SLOW.timeout);

afterAll(async () => {
  await kernel?.stop();
});

describe("side chats", () => {
  it(
    "answers with the thread's context, folder, agent and access while the thread works, and only its thread lists it",
    SLOW,
    async () => {
      const repo = freshRepo();
      const result = await kernel.run(
        Effect.gen(function* () {
          const parent = yield* create(repo, "auto-accept-edits");
          yield* send(parent.threadId, "Remember the marker monodrive-17");
          yield* answered(parent.threadId, "Stored monodrive-17.");
          yield* send(parent.threadId, "Now build it");
          const working = yield* nextTurn(parent.threadId);
          const chat = yield* sideChat(parent.threadId, { text: "What was the marker?" });
          const asked = yield* nextTurn(chat.threadId);
          const busy = (yield* sidebar).find((row) => row.threadId === parent.threadId);
          yield* answer(asked, "It was monodrive-17.");
          yield* wait(chat.threadId);
          yield* answer(working, "Built.");
          yield* wait(parent.threadId);
          const { threads } = yield* invoke<Listed>("threads.list", {
            sideChatsOf: parent.threadId,
          });
          const rows = yield* sidebar;
          return {
            parent,
            chat,
            asked: { text: asked.text, cwd: asked.cwd, instanceId: asked.instanceId },
            busy: busy?.sideChats,
            threads,
            history: yield* textsOf(parent.threadId),
            listed: yield* idsOf({}),
            forks: yield* idsOf({ forksOf: parent.threadId }),
            ownRow: rows.some((row) => row.threadId === chat.threadId),
          };
        }),
      );

      const { parent, chat } = result;
      expect(chat.sideChatOf).toBe(parent.threadId);
      expect(result.asked).toEqual({
        text: expect.stringContaining("What was the marker?"),
        cwd: parent.agentFolder,
        instanceId: "scripted",
      });
      expect(result.busy).toEqual([
        { threadId: chat.threadId, title: expect.any(String), needsYou: null, working: true },
      ]);
      expect(result.threads).toEqual([
        expect.objectContaining({
          threadId: chat.threadId,
          accessMode: "auto-accept-edits",
          worktreePath: parent.worktreePath,
          sideChatOf: parent.threadId,
        }),
      ]);
      expect(result.history).not.toContain("What was the marker?");
      expect(result.listed).toContain(parent.threadId);
      expect(result.listed).not.toContain(chat.threadId);
      expect(result.forks).toEqual([]);
      expect(result.ownRow).toBe(false);
    },
  );

  it(
    "starts one side chat and sends one message however often a request repeats",
    SLOW,
    async () => {
      const repo = freshRepo();
      const result = await kernel.run(
        Effect.gen(function* () {
          const parent = yield* create(repo);
          yield* send(parent.threadId, "Start");
          yield* answered(parent.threadId, "Started.");
          const request = { text: "Why this file?", requestId: "side-1" };
          const [first, second] = yield* Effect.all(
            [sideChat(parent.threadId, request), sideChat(parent.threadId, request)],
            { concurrency: "unbounded" },
          );
          yield* answered(first.threadId, "Because.");
          const late = yield* sideChat(parent.threadId, request);
          return {
            same: new Set([first.threadId, second.threadId, late.threadId]).size,
            chats: (yield* idsOf({ sideChatsOf: parent.threadId })).length,
            texts: yield* textsOf(first.threadId),
          };
        }),
      );

      expect(result).toEqual({ same: 1, chats: 1, texts: ["Why this file?", "Because."] });
    },
  );

  it("starts once what refused it is over, with the request that was refused", SLOW, async () => {
    const repo = freshRepo();
    const result = await kernel.run(
      Effect.gen(function* () {
        const parent = yield* create(repo);
        yield* send(parent.threadId, "Start");
        yield* answered(parent.threadId, "Started.");
        const request = { text: "Why?", requestId: "again" };
        const refused = yield* why(
          sideChat(parent.threadId, { ...request, attachments: ["missing-attachment"] }),
        );
        const chat = yield* sideChat(parent.threadId, request);
        yield* answered(chat.threadId, "Because.");
        return {
          refused: refused.length > 0,
          texts: yield* textsOf(chat.threadId),
          chats: (yield* idsOf({ sideChatsOf: parent.threadId })).length,
        };
      }),
    );

    expect(result).toEqual({ refused: true, texts: ["Why?", "Because."], chats: 1 });
  });

  it(
    "deletes an unused side chat when it closes, and the used ones with their thread, whose worktree a side chat never takes along",
    SLOW,
    async () => {
      const repo = freshRepo();
      const result = await kernel.run(
        Effect.gen(function* () {
          const parent = yield* create(repo);
          yield* send(parent.threadId, "Start");
          yield* answered(parent.threadId, "Started.");
          const unused = yield* sideChat(parent.threadId);
          const closedUnused = yield* invoke<{ deleted: boolean }>("threads.closeSideChat", {
            threadId: unused.threadId,
          });
          const used = yield* sideChat(parent.threadId, { text: "First question" });
          yield* answered(used.threadId, "First answer.");
          const closedUsed = yield* invoke<{ deleted: boolean }>("threads.closeSideChat", {
            threadId: used.threadId,
          });
          const notOne = yield* why(invoke("threads.closeSideChat", { threadId: parent.threadId }));
          yield* invoke("threads.delete", { threadId: used.threadId });
          const gone = yield* sideChat(parent.threadId, { text: "Once", requestId: "once" });
          yield* answered(gone.threadId, "Once.");
          yield* invoke("threads.delete", { threadId: gone.threadId });
          const keptFolder = NodeFS.existsSync(parent.agentFolder);
          const running = yield* sideChat(parent.threadId, { text: "Second question" });
          const delegating = yield* nextTurn(running.threadId);
          const session = yield* Effect.promise(() =>
            connect(delegating.mcp?.url ?? "", delegating.mcp?.authorization ?? ""),
          );
          const task: { childThreadId: string } = JSON.parse(
            (yield* Effect.promise(() =>
              session.call("threads_delegate", { task: "Look it up", isolation: "worktree" }),
            )).text,
          );
          const helper = yield* nextTurn(task.childThreadId);
          yield* invoke("threads.cleanup", {});
          const lateRepeat = yield* why(
            sideChat(parent.threadId, { text: "Once", requestId: "once" }),
          );
          const check = yield* invoke("threads.checkDelete", { threadId: parent.threadId });
          yield* invoke("threads.delete", { threadId: parent.threadId });
          return {
            unusedLeft: yield* exists(unused.threadId),
            closed: [closedUnused.deleted, closedUsed.deleted],
            notOne,
            lateRepeat,
            keptFolder,
            check,
            runningLeft: yield* exists(running.threadId),
            folderLeft: NodeFS.existsSync(parent.agentFolder),
            helpersFolderLeft: NodeFS.existsSync(helper.cwd ?? ""),
          };
        }),
      );

      expect(result).toEqual({
        unusedLeft: false,
        closed: [true, false],
        notOne: expect.stringContaining("isn't a side chat"),
        lateRepeat: expect.stringContaining("This side chat was deleted"),
        keptFolder: true,
        check: { allowed: true, sideChats: 1 },
        runningLeft: false,
        folderLeft: false,
        helpersFolderLeft: false,
      });
    },
  );

  it(
    "forks into a thread of its own, with its conversation and the files the thread's last run left",
    SLOW,
    async () => {
      const repo = freshRepo();
      const result = await kernel.run(
        Effect.gen(function* () {
          const parent = yield* create(repo);
          yield* send(parent.threadId, "Write the notes");
          const turn = yield* nextTurn(parent.threadId);
          NodeFS.writeFileSync(NodePath.join(parent.agentFolder, "notes.txt"), "uncommitted\n");
          yield* answer(turn, "Wrote them.");
          yield* wait(parent.threadId);
          const chat = yield* sideChat(parent.threadId, { text: "Could they be shorter?" });
          yield* answered(chat.threadId, "Yes, in one line.");
          const nested = yield* why(sideChat(chat.threadId));
          const fork = yield* invoke<Created & { files: string }>("threads.fork", {
            threadId: chat.threadId,
          });
          return {
            nested,
            files: fork.files,
            ownFolder: fork.worktreePath !== parent.worktreePath,
            notes: NodeFS.readFileSync(NodePath.join(fork.agentFolder, "notes.txt"), "utf8"),
            texts: yield* textsOf(fork.threadId),
            listed: (yield* idsOf({})).includes(fork.threadId),
            sideChats: (yield* idsOf({ sideChatsOf: parent.threadId })).length,
          };
        }),
      );

      expect(result).toEqual({
        nested: expect.stringContaining("is a side chat already"),
        files: "checkpoint",
        ownFolder: true,
        notes: "uncommitted\n",
        texts: expect.arrayContaining(["Could they be shorter?", "Yes, in one line."]),
        listed: true,
        sideChats: 1,
      });
    },
  );

  it(
    "never has more access than its thread, and only a caller with the thread's access starts, asks or raises one",
    SLOW,
    async () => {
      const repo = freshRepo();
      const limited: Caller = { who: "person", level: "auto" };
      const result = await kernel.run(
        Effect.gen(function* () {
          const parent = yield* create(repo);
          yield* send(parent.threadId, "Start");
          yield* answered(parent.threadId, "Started.");
          const other = yield* create(repo);
          const own: Caller = { who: "agent", level: "full-access", thread: parent.threadId };
          const chat = yield* sideChat(parent.threadId, { text: "Which port?" });
          yield* answered(chat.threadId, "4000.");
          const refused = {
            starting: yield* why(
              invokeAs(limited, "threads.sideChat", { threadId: parent.threadId, text: "Hi" }),
            ),
            asking: yield* why(
              invokeAs(limited, "threads.send", { threadId: chat.threadId, text: "Hi" }),
            ),
            anotherThreadsAgent: yield* why(
              invokeAs(own, "threads.sideChat", { threadId: other.threadId, text: "Hi" }),
            ),
            itsAgentOnTheThread: yield* why(
              invokeAs({ ...own, thread: chat.threadId }, "threads.send", {
                threadId: parent.threadId,
                text: "Hi",
              }),
            ),
          };
          yield* send(parent.threadId, "Ask yourself why");
          const running = yield* nextTurn(parent.threadId);
          const session = yield* Effect.promise(() =>
            connect(running.mcp?.url ?? "", running.mcp?.authorization ?? ""),
          );
          const reply = yield* Effect.promise(() =>
            session.call("threads_sideChat", { text: "And why?" }),
          );
          const byAgent: SideChat = JSON.parse(reply.text);
          const busy = yield* nextTurn(byAgent.threadId);
          yield* answer(busy, "The default.");
          yield* wait(byAgent.threadId);
          yield* answer(running, "Asked.");
          yield* wait(parent.threadId);
          yield* invoke("threads.setAccessMode", { threadId: chat.threadId, accessMode: "auto" });
          const inItsThreadsFolder = yield* why(
            invokeAs(limited, "threads.send", { threadId: chat.threadId, text: "Hi" }),
          );
          yield* invoke("threads.setAccessMode", {
            threadId: parent.threadId,
            accessMode: "auto",
          });
          const lowered = [yield* modeOf(chat.threadId), yield* modeOf(byAgent.threadId)];
          const raising = yield* why(
            invoke("threads.setAccessMode", {
              threadId: chat.threadId,
              accessMode: "full-access",
            }),
          );
          const asked = yield* invokeAs(limited, "threads.send", {
            threadId: chat.threadId,
            text: "Still there?",
          }).pipe(Effect.as("sent"));
          yield* answered(chat.threadId, "Yes.");
          return { refused, inItsThreadsFolder, lowered, raising, asked };
        }),
      );

      expect(result).toEqual({
        refused: {
          starting: expect.stringContaining("needs the full-access level"),
          asking: expect.stringContaining("needs the full-access level"),
          anotherThreadsAgent: expect.stringContaining("only on its own thread"),
          itsAgentOnTheThread: expect.stringContaining("only on its own thread"),
        },
        inItsThreadsFolder: expect.stringContaining("needs the full-access level"),
        lowered: ["auto", "auto"],
        raising: expect.stringContaining("can't have more access than its thread"),
        asked: "sent",
      });
    },
  );

  it(
    "leaves the thread's checkpoints and undo right while both change files in one folder",
    SLOW,
    async () => {
      const repo = freshRepo();
      const result = await kernel.run(
        Effect.gen(function* () {
          const parent = yield* create(repo);
          const file = (name: string) => NodePath.join(parent.agentFolder, name);
          yield* send(parent.threadId, "Write one.txt");
          const first = yield* nextTurn(parent.threadId);
          NodeFS.writeFileSync(file("one.txt"), "one\n");
          yield* answer(first, "Wrote one.txt.");
          yield* wait(parent.threadId);
          const reader = yield* sideChat(parent.threadId, { text: "Is it short?" });
          yield* answered(reader.threadId, "It is.");
          yield* send(parent.threadId, "Write two.txt");
          const second = yield* nextTurn(parent.threadId);
          NodeFS.writeFileSync(file("two.txt"), "two\n");
          yield* answer(second, "Wrote two.txt.");
          yield* wait(parent.threadId);
          yield* invoke("threads.rollback", { threadId: parent.threadId, turn: 1 });
          yield* invoke("threads.wait", { threadId: parent.threadId, timeoutSeconds: 60 });
          const rolledBack = { one: NodeFS.existsSync(file("one.txt")) };

          const writer = yield* sideChat(parent.threadId, { text: "Fix the typo" });
          const editing = yield* nextTurn(writer.threadId);
          const undoWhileItRuns = yield* why(
            invoke("threads.rollback", { threadId: parent.threadId, turn: "beforeRollback" }),
          );
          const movingWhileItRuns = yield* why(
            invoke("threads.handoff", { threadId: parent.threadId, machine: "studio" }),
          );
          yield* invoke("scripted.items", {
            turn: editing.turn,
            items: [
              { kind: "command", itemId: "edit", command: "sed -i s/one/uno/ one.txt", output: "" },
            ],
          });
          NodeFS.writeFileSync(file("one.txt"), "uno\n");
          yield* answer(editing, "Fixed.");
          yield* wait(writer.threadId);
          const undoAfterItEdited = yield* why(
            invoke("threads.rollback", { threadId: parent.threadId, turn: "beforeRollback" }),
          );
          const restore = yield* why(
            invoke("threads.rollback", { threadId: parent.threadId, turn: 0 }),
          );
          const ownFiles = yield* why(
            invoke("threads.rollback", { threadId: writer.threadId, turn: 1 }),
          );
          return {
            rolledBack,
            undoWhileItRuns,
            movingWhileItRuns,
            undoAfterItEdited,
            restore,
            ownFiles,
            kept: NodeFS.readFileSync(file("one.txt"), "utf8"),
            checkpointsOfSideChats: gitIn(repo, "for-each-ref", "--format=%(refname)")
              .split("\n")
              .filter((ref) => ref.includes(writer.threadId)).length,
          };
        }),
      );

      expect(result).toEqual({
        rolledBack: { one: true },
        undoWhileItRuns: expect.stringContaining("has a run that has not finished"),
        movingWhileItRuns: expect.stringContaining("still working in the thread's folder"),
        undoAfterItEdited: expect.stringContaining("changes from another thread or a side chat"),
        restore: expect.stringContaining("changes from another thread or a side chat"),
        ownFiles: expect.stringContaining("no checkpoint after turn 1"),
        kept: "uno\n",
        checkpointsOfSideChats: 0,
      });
    },
  );
});
