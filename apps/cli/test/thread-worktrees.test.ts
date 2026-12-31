import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as KernelClient from "@unblock/client";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import { describe, expect, it } from "vite-plus/test";

import { connect } from "./http-mcp.ts";
import {
  MAIN,
  SLOW,
  home,
  folder,
  startKernel,
  stopKernel,
  run,
  bothActive,
  invoke,
  type Payload,
  type Item,
  type ShellThread,
  type SidebarRow,
  follow,
  watchThread,
  event,
  runEnded,
  runSettled,
  createAt,
  refusal,
  createThread,
  send,
  nextTurn,
  complete,
  type Created,
  createIn,
  refusalOf,
  fileIn,
  mcpAt,
} from "./threads-kernel.ts";

/** Whether a person has not seen the thread's last completed run. */
const unread = (row: ShellThread) =>
  Date.parse(row.lastVisitedAt ?? "") < Date.parse(row.latestRunCompletedAt ?? "");

/** Runs git in a scratch repository the way the user would, with the tests' isolated Git setup. */
const gitIn = (cwd: string, ...args: Array<string>) =>
  NodeChildProcess.execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

/** A repository with two committed files, whose post-checkout hook leaves a marker. */
const scratchRepository = (name: string) => {
  const repo = NodePath.join(home, "repos", name);
  const markers = NodePath.join(home, "markers", name);
  NodeFS.mkdirSync(repo, { recursive: true });
  NodeFS.mkdirSync(markers, { recursive: true });
  gitIn(repo, "init", "-q");
  NodeFS.writeFileSync(NodePath.join(repo, "README.md"), "# readme\n");
  NodeFS.writeFileSync(NodePath.join(repo, "app.txt"), "zero\n");
  gitIn(repo, "add", ".");
  gitIn(repo, "commit", "-q", "-m", "first");
  const hook = (hookName: string) =>
    NodeFS.writeFileSync(
      NodePath.join(repo, ".git", "hooks", hookName),
      `#!/bin/sh\ntouch "${markers}/${hookName}"\n`,
      { mode: 0o755 },
    );
  hook("post-checkout");
  return {
    repo,
    hook,
    markers: () => NodeFS.readdirSync(markers).toSorted(),
    state: () => ({
      head: gitIn(repo, "rev-parse", "HEAD"),
      status: gitIn(repo, "status", "--porcelain"),
      branches: gitIn(repo, "for-each-ref", "--format=%(refname:short)", "refs/heads"),
    }),
    checkpointRefs: () =>
      gitIn(repo, "for-each-ref", "--format=%(refname)", "refs/un").split("\n").filter(Boolean),
  };
};

/** Runs one turn that writes `files` in the thread's folder, and waits for its checkpoint. */
const turnWriting = (
  thread: Effect.Success<ReturnType<typeof watchThread>>,
  threadId: string,
  ordinal: number,
  files: Readonly<Record<string, string | null>>,
) =>
  Effect.gen(function* () {
    yield* send(threadId, `Turn ${ordinal}`);
    const turn = yield* nextTurn(threadId);
    for (const [path, content] of Object.entries(files)) {
      yield* invoke("scripted.write", { turn: turn.turn, path, content });
    }
    yield* complete(turn.turn);
    const captured = yield* thread.waitFor(
      event(
        "checkpoint.captured",
        (checkpoint) => checkpoint.appRunOrdinal === ordinal && checkpoint.status === "ready",
      ),
    );
    return { ...turn, checkpoint: captured.item.event?.payload };
  });

const submoduleFiles = (created: Created) =>
  NodeFS.readdirSync(NodePath.join(created.worktreePath ?? "", "lib"))
    .filter((name) => name !== ".git")
    .toSorted();

const listed = (settled: boolean) =>
  Effect.map(
    invoke<{ threads: ReadonlyArray<{ threadId: string }> }>("threads.list", {
      ...(settled ? { settled } : {}),
      limit: 100,
    }),
    ({ threads }) => threads.map((thread) => thread.threadId),
  );

const deleteThread = (threadId: string, discardChanges?: boolean) =>
  invoke<{
    checkpointRefsDeleted: number;
    worktree: {
      worktreePath: string;
      branch: string | null;
      removed: boolean;
      kept?: string;
      branchDeleted: boolean;
      branchKept?: string;
      ignoredFiles?: { count: number; paths: ReadonlyArray<string> };
    } | null;
  }>("threads.delete", {
    threadId,
    ...(discardChanges === undefined ? {} : { discardChanges }),
  });

const removedWorktree = (created: Created, ignored: ReadonlyArray<string> = []) => ({
  worktreePath: created.worktreePath,
  branch: created.branch,
  removed: true,
  branchDeleted: true,
  ignoredFiles: { count: ignored.length, paths: ignored },
});

const removeAt = (path: string, discardChanges?: boolean) =>
  invoke("threads.removeWorktree", {
    path,
    ...(discardChanges === undefined ? {} : { discardChanges }),
  });

/** A worktree no thread uses: its thread is deleted while a thread in a folder inside it keeps it, then that one is deleted too. */
const leftoverIn = (repo: string, files: Readonly<Record<string, string>> = {}) =>
  Effect.gen(function* () {
    const created = yield* createIn(repo);
    const worktree = created.worktreePath ?? "";
    for (const [path, content] of Object.entries(files)) {
      NodeFS.writeFileSync(NodePath.join(worktree, path), content);
    }
    const inside = yield* createIn(worktree, { type: "folder" });
    yield* deleteThread(created.threadId);
    yield* deleteThread(inside.threadId);
    return created;
  });

describe("a thread in a Git repository", () => {
  it(
    "answers a create sent again with its requestId with the thread and worktree it already made, even while making them",
    SLOW,
    async () => {
      const scratch = scratchRepository("create-again");
      const create = (requestId: string, changed: object = {}) =>
        invoke<{ threadId: string; worktreePath: string; branch: string; sequence: number }>(
          "threads.create",
          {
            folder: scratch.repo,
            modelSelection: { instanceId: "scripted", model: "scripted-model" },
            accessMode: "full-access",
            requestId,
            ...changed,
          },
        );
      const result = await run(
        Effect.gen(function* () {
          const together = yield* Effect.all([create("draft-1"), create("draft-1")], {
            concurrency: 2,
          });
          const later = yield* create("draft-1");
          const other = yield* create("draft-2");
          const reused = yield* Effect.forEach(
            [{ folder: null }, { modelSelection: { instanceId: "scripted", model: "another" } }],
            (changed) => refusalOf(create("draft-1", changed)),
          );
          yield* deleteThread(later.threadId);
          const deleted = yield* refusalOf(create("draft-1"));
          return { all: [...together, later], other, reused, deleted };
        }),
      );
      const [made] = result.all;
      const same = ({ threadId, worktreePath, branch, sequence }: NonNullable<typeof made>) => ({
        threadId,
        worktreePath,
        branch,
        sequence,
      });
      expect(result.all.map(same)).toEqual(result.all.map(() => same(made!)));
      expect(result.other.threadId).not.toBe(made?.threadId);
      expect(result.other.worktreePath).not.toBe(made?.worktreePath);
      for (const reused of result.reused) {
        expect(reused).toContain(
          "This requestId already started a thread from different input. Use a new requestId for another thread.",
        );
      }
      expect(result.deleted).toContain("The thread this request started no longer exists.");
    },
  );

  it(
    "works in its own worktree, checkpoints each turn without the repository's hooks, and reads, rolls back and deletes it with its branch and checkpoints",
    SLOW,
    async () => {
      const scratch = scratchRepository("worktree");
      const before = scratch.state();
      const result = await run(
        Effect.gen(function* () {
          const created = yield* createIn(scratch.repo);
          const worktree = created.worktreePath ?? "";
          const hooksAtCreation = scratch.markers();
          for (const hookName of ["reference-transaction", "post-index-change", "post-commit"]) {
            scratch.hook(hookName);
          }
          const thread = yield* watchThread(created.threadId);
          const first = yield* turnWriting(thread, created.threadId, 1, {
            "notes.txt": "one\n",
            "app.txt": "first turn\n",
          });
          const firstDiff = yield* invoke<{ diff: string }>("threads.diff", {
            threadId: created.threadId,
            turn: 1,
          });
          const afterFirst = {
            cwd: first.cwd,
            refs: scratch.checkpointRefs().length,
            files: (first.checkpoint?.files ?? []).map((file) => file.path).toSorted(),
            diff: ["notes.txt", "app.txt"].filter((file) => firstDiff.diff.includes(`b/${file}`)),
            // The worktree's creation may still be refreshing its index, a user operation whose hooks run.
            hooks: scratch.markers().filter((marker) => marker !== "post-index-change"),
            main: scratch.state(),
          };

          const second = yield* turnWriting(thread, created.threadId, 2, {
            "notes.txt": "two\n",
            "added.txt": "added in the second turn\n",
          });
          const sinceStart = yield* invoke<{ diff: string }>("threads.diff", {
            threadId: created.threadId,
          });
          yield* invoke("threads.rollback", { threadId: created.threadId, turn: 1 });
          yield* thread.waitFor(runEnded(second.runId, "rolled_back"));
          const rolledBack = {
            notes: fileIn(worktree, "notes.txt"),
            app: fileIn(worktree, "app.txt"),
            added: fileIn(worktree, "added.txt"),
            readme: fileIn(worktree, "README.md"),
          };

          const inFolder = yield* createIn(scratch.repo, { type: "folder" });
          const folderRollback = yield* refusalOf(
            invoke("threads.rollback", { threadId: inFolder.threadId, turn: 0 }),
          );
          const keepsChanges = yield* refusalOf(deleteThread(created.threadId));
          const removed = yield* deleteThread(created.threadId, true);
          return {
            hooksAtRemoval: scratch.markers().filter((marker) => marker !== "post-index-change"),
            created,
            hooksAtCreation,
            afterFirst,
            sinceStart: ["notes.txt", "app.txt", "added.txt"].filter((file) =>
              sinceStart.diff.includes(`b/${file}`),
            ),
            rolledBack,
            inFolder: { worktreePath: inFolder.worktreePath, branch: inFolder.branch },
            folderRollback,
            keepsChanges,
            removed,
          };
        }),
      );

      const worktreesFolder = NodePath.join(
        home,
        "spaces",
        "default",
        "data",
        "threads",
        "worktrees",
      );
      expect({
        ...result,
        created: {
          ...result.created,
          threadId: undefined,
          inWorktreesFolder: result.created.worktreePath?.startsWith(`${worktreesFolder}/`),
        },
        afterFirst: {
          ...result.afterFirst,
          cwd: result.afterFirst.cwd === result.created.worktreePath,
        },
        worktreeGone: NodeFS.existsSync(result.created.worktreePath ?? ""),
        afterRemoval: {
          main: scratch.state(),
          refs: scratch.checkpointRefs(),
          worktrees: gitIn(scratch.repo, "worktree", "list", "--porcelain")
            .split("\n")
            .filter((line) => line.startsWith("worktree ")).length,
        },
      }).toEqual({
        created: {
          threadId: undefined,
          sequence: expect.any(Number),
          worktreePath: expect.any(String),
          branch: expect.stringMatching(/^un\/[0-9a-f]{8}$/),
          agentFolder: result.created.worktreePath,
          submodules: null,
          inWorktreesFolder: true,
        },
        hooksAtCreation: ["post-checkout"],
        afterFirst: {
          cwd: true,
          refs: 2,
          files: ["app.txt", "notes.txt"],
          diff: ["notes.txt", "app.txt"],
          hooks: ["post-checkout"],
          main: {
            ...before,
            branches: [...before.branches.split("\n"), result.created.branch].toSorted().join("\n"),
          },
        },
        sinceStart: ["notes.txt", "app.txt", "added.txt"],
        rolledBack: { notes: "one\n", app: "first turn\n", added: null, readme: "# readme\n" },
        inFolder: { worktreePath: null, branch: null },
        folderRollback: expect.stringMatching(
          /^Thread thread:[0-9a-f-]+ works in its project folder, not in a worktree Unblock made for it, so its files cannot be rolled back\.$/,
        ),
        keepsChanges: expect.stringContaining("uncommitted changes"),
        removed: {
          threadId: result.created.threadId,
          sequence: expect.any(Number),
          checkpointRefsDeleted: 3,
          worktree: {
            worktreePath: result.created.worktreePath,
            branch: result.created.branch,
            removed: true,
            branchDeleted: true,
            ignoredFiles: { count: 0, paths: [] },
          },
        },
        worktreeGone: false,
        hooksAtRemoval: ["post-checkout"],
        afterRemoval: { main: before, refs: [], worktrees: 1 },
      });
    },
  );

  it(
    "keeps its threads, their history and worktrees across a restart, resumes a watch after it, and makes a worktree deleted by hand again",
    SLOW,
    async () => {
      const scratch = scratchRepository("restart");
      const { answeredId, before, created } = await run(
        Effect.gen(function* () {
          const threadId = yield* createThread;
          yield* send(threadId, "List the files");
          const answer = yield* nextTurn(threadId);
          const all = yield* watchThread(threadId);
          yield* invoke("scripted.text", {
            turn: answer.turn,
            itemId: "answer",
            text: "One file: README.md.",
            completed: true,
          });
          yield* complete(answer.turn);
          const sequence = (yield* all.waitFor(runEnded(answer.runId, "completed"))).sequence;
          const made = yield* createIn(scratch.repo);
          const thread = yield* watchThread(made.threadId);
          yield* turnWriting(thread, made.threadId, 1, { "notes.txt": "one\n" });
          return { answeredId: threadId, before: sequence, created: made };
        }),
      );
      await stopKernel();
      await startKernel();
      const worktree = created.worktreePath ?? "";
      NodeFS.rmSync(worktree, { recursive: true, force: true });

      const result = await run(
        Effect.gen(function* () {
          yield* bothActive;
          const kept = yield* invoke<{ threads: ReadonlyArray<{ threadId: string }> }>(
            "threads.list",
            { limit: 100 },
          );
          const answeredDetail = yield* invoke<{
            projection: { messages: ReadonlyArray<Payload> };
          }>("threads.get", { threadId: answeredId });
          const resumed = yield* watchThread(answeredId, before);
          yield* send(answeredId, "Still there?");
          const firstAfter = yield* resumed.next;
          yield* complete((yield* nextTurn(answeredId)).turn);

          const detail = yield* invoke<{
            projection: { thread: { worktreePath: string | null; branch: string | null } };
          }>("threads.get", { threadId: created.threadId });
          yield* send(created.threadId, "Still there?");
          const turn = yield* nextTurn(created.threadId);
          const recreated = {
            cwd: turn.cwd === worktree,
            exists: NodeFS.existsSync(NodePath.join(worktree, "README.md")),
            branch: gitIn(worktree, "branch", "--show-current"),
          };
          yield* complete(turn.turn);
          const { worktreePath, branch } = detail.projection.thread;
          return {
            listed: kept.threads.some((thread) => thread.threadId === answeredId),
            messages: answeredDetail.projection.messages.map((message) => message.text),
            firstAfter: firstAfter.item.kind,
            thread: { worktreePath, branch },
            recreated,
          };
        }),
      );

      expect(result).toEqual({
        listed: true,
        messages: ["List the files", "One file: README.md."],
        firstAfter: "event",
        thread: { worktreePath: created.worktreePath, branch: created.branch },
        recreated: { cwd: true, exists: true, branch: created.branch },
      });
    },
  );

  it(
    "forgets only its own missing worktree, never another worktree of the repository whose folder is away",
    SLOW,
    async () => {
      const scratch = scratchRepository("forget");
      const plain = NodePath.join(home, "repos", "forget-plain");
      const away = NodePath.join(home, "repos", "forget-plain-away");
      gitIn(scratch.repo, "worktree", "add", "-q", "-b", "plain", plain);
      NodeFS.writeFileSync(NodePath.join(plain, "app.txt"), "staged in the plain worktree\n");
      gitIn(plain, "add", "app.txt");
      NodeFS.renameSync(plain, away);
      const plainRecord = () =>
        NodeFS.existsSync(NodePath.join(scratch.repo, ".git", "worktrees", "forget-plain"));

      const result = await run(
        Effect.gen(function* () {
          const created = yield* createIn(scratch.repo);
          const worktree = created.worktreePath ?? "";
          const thread = yield* watchThread(created.threadId);
          yield* turnWriting(thread, created.threadId, 1, { "notes.txt": "one\n" });

          NodeFS.rmSync(worktree, { recursive: true, force: true });
          const second = yield* turnWriting(thread, created.threadId, 2, { "notes.txt": "two\n" });
          const afterRestore = plainRecord();

          NodeFS.rmSync(worktree, { recursive: true, force: true });
          yield* invoke("threads.rollback", { threadId: created.threadId, turn: 1 });
          yield* thread.waitFor(runEnded(second.runId, "rolled_back"));
          const afterRollback = { plain: plainRecord(), notes: fileIn(worktree, "notes.txt") };

          NodeFS.rmSync(worktree, { recursive: true, force: true });
          yield* deleteThread(created.threadId);
          return { afterRestore, afterRollback, afterRemoval: plainRecord() };
        }),
      );
      NodeFS.renameSync(away, plain);

      expect({
        ...result,
        plain: gitIn(plain, "status", "--porcelain"),
        worktrees: gitIn(scratch.repo, "worktree", "list", "--porcelain")
          .split("\n")
          .filter((line) => line.startsWith("worktree ")).length,
      }).toEqual({
        afterRestore: true,
        afterRollback: { plain: true, notes: "one\n" },
        afterRemoval: true,
        plain: "M  app.txt",
        worktrees: 2,
      });
    },
  );

  it(
    "starts the agent of a thread on a tracked subfolder in that folder of its worktree, keeps the whole worktree in its diff and after its worktree is made again, and refuses an untracked subfolder",
    SLOW,
    async () => {
      const scratch = scratchRepository("subfolder");
      const app = NodePath.join(scratch.repo, "packages", "app");
      NodeFS.mkdirSync(app, { recursive: true });
      NodeFS.writeFileSync(NodePath.join(app, "index.txt"), "app\n");
      gitIn(scratch.repo, "add", "packages");
      gitIn(scratch.repo, "commit", "-q", "-m", "a package");
      const untracked = NodePath.join(scratch.repo, "drafts");
      NodeFS.mkdirSync(untracked);
      NodeFS.writeFileSync(NodePath.join(untracked, "draft.txt"), "not committed\n");

      const result = await run(
        Effect.gen(function* () {
          const created = yield* createIn(app);
          const worktree = created.worktreePath ?? "";
          const thread = yield* watchThread(created.threadId);
          yield* send(created.threadId, "Turn 1");
          const first = yield* nextTurn(created.threadId);
          yield* invoke("scripted.write", { turn: first.turn, path: "local.txt", content: "in\n" });
          NodeFS.writeFileSync(NodePath.join(worktree, "root.txt"), "outside the package\n");
          yield* complete(first.turn);
          yield* thread.waitFor(
            event("checkpoint.captured", (checkpoint) => checkpoint.appRunOrdinal === 1),
          );
          const diff = yield* invoke<{ diff: string }>("threads.diff", {
            threadId: created.threadId,
          });
          const readBack = yield* invoke<{
            thread: { worktreePath: string; agentFolder: string };
          }>("threads.read", { threadId: created.threadId });
          const detail = yield* invoke<{ agentFolder: string }>("threads.get", {
            threadId: created.threadId,
          });
          NodeFS.rmSync(worktree, { recursive: true, force: true });
          yield* send(created.threadId, "Turn 2");
          const second = yield* nextTurn(created.threadId);
          yield* complete(second.turn);
          return {
            created,
            firstCwd: first.cwd,
            firstRoots: first.extraRoots,
            diff: ["root.txt", "packages/app/local.txt"].filter((file) =>
              diff.diff.includes(`b/${file}`),
            ),
            read: readBack.thread,
            detail: detail.agentFolder,
            afterRestore: {
              cwd: second.cwd,
              roots: second.extraRoots,
              index: fileIn(second.cwd ?? "", "index.txt"),
            },
            untracked: yield* refusal(untracked),
          };
        }),
      );

      const worktree = result.created.worktreePath ?? "";
      const agentFolder = NodePath.join(worktree, "packages", "app");
      expect(result).toEqual({
        created: expect.objectContaining({ agentFolder }),
        firstCwd: agentFolder,
        firstRoots: [worktree],
        diff: ["root.txt", "packages/app/local.txt"],
        read: expect.objectContaining({ worktreePath: worktree, agentFolder }),
        detail: agentFolder,
        afterRestore: { cwd: agentFolder, roots: [worktree], index: "app\n" },
        untracked: `${untracked} is not tracked in main of the Git repository at ${scratch.repo}, so a worktree would not have it. Commit the folder first, start the thread on ${scratch.repo}, or pass workspace {"type":"folder"} to work in ${untracked} itself.`,
      });
    },
  );

  it(
    "checks out submodules recursively by default, leaves the repository alone when disabled, and deletes such a worktree unless a submodule holds work",
    SLOW,
    async () => {
      const library = scratchRepository("submodule-library");
      const upstream = scratchRepository("submodules-upstream");
      gitIn(
        upstream.repo,
        "-c",
        "protocol.file.allow=always",
        "submodule",
        "add",
        "-q",
        library.repo,
        "lib",
      );
      gitIn(upstream.repo, "commit", "-q", "-m", "a submodule");
      const repo = NodePath.join(home, "repos", "submodules");
      gitIn(home, "clone", "-q", upstream.repo, repo);
      const recordsSubmodules = () =>
        NodeFS.readFileSync(NodePath.join(repo, ".git", "config"), "utf8").includes("[submodule");
      const fresh = recordsSubmodules();

      const result = await run(
        Effect.gen(function* () {
          const initial = yield* invoke("settings.get", { id: "threads.worktreeSubmodules" });
          expect(initial).toMatchObject({ value: "recursive" });
          yield* invoke("settings.set", { id: "threads.worktreeSubmodules", value: "none" });
          const off = yield* createIn(repo);
          const afterOff = recordsSubmodules();
          yield* invoke("settings.reset", { id: "threads.worktreeSubmodules" });
          const [on, holding] = yield* Effect.all([createIn(repo), createIn(repo)]).pipe(
            Effect.ensuring(
              invoke("settings.reset", { id: "threads.worktreeSubmodules" }).pipe(Effect.orDie),
            ),
          );
          const afterOn = recordsSubmodules();
          const files = { disabled: submoduleFiles(off), byDefault: submoduleFiles(on) };
          const removed = yield* deleteThread(on.threadId);
          const holdingLib = NodePath.join(holding.worktreePath ?? "", "lib");
          gitIn(holdingLib, "commit", "-q", "--allow-empty", "-m", "pushed nowhere");
          const unpushed = yield* refusalOf(deleteThread(holding.threadId));
          return { off, on, holding, afterOff, afterOn, files, removed, unpushed };
        }),
      );

      expect({
        fresh,
        afterOff: result.afterOff,
        afterOn: result.afterOn,
        submodules: [result.off.submodules?.status, result.on.submodules?.status],
        files: result.files,
        removed: result.removed.worktree?.branchDeleted,
        onGone: NodeFS.existsSync(result.on.worktreePath ?? ""),
        unpushed: result.unpushed,
        holdingKept: NodeFS.existsSync(result.holding.worktreePath ?? ""),
      }).toEqual({
        fresh: false,
        afterOff: false,
        afterOn: true,
        submodules: ["off", "initialized"],
        files: { disabled: [], byDefault: ["README.md", "app.txt"] },
        removed: true,
        onGone: false,
        unpushed: `This would erase 1 commit in ${result.holding.branch}/lib. Save a copy first.`,
        holdingKept: true,
      });
    },
  );

  it(
    "refuses to roll back a thread while a run works in its worktree, refuses to delete it for its changes before stopping the run, and never lets a thread's own agent roll back, delete or remove a worktree by path",
    SLOW,
    async () => {
      const scratch = scratchRepository("busy");
      const result = await run(
        Effect.gen(function* () {
          const left = yield* leftoverIn(scratch.repo, { "work.txt": "not committed\n" });
          const leftWorktree = left.worktreePath ?? "";
          const created = yield* createIn(scratch.repo);
          const thread = yield* watchThread(created.threadId);
          yield* turnWriting(thread, created.threadId, 1, { "notes.txt": "one\n" });
          yield* send(created.threadId, "Turn 2");
          const turn = yield* nextTurn(created.threadId);
          yield* invoke("scripted.write", { turn: turn.turn, path: "notes.txt", content: "two\n" });
          const rollback = yield* refusalOf(
            invoke("threads.rollback", { threadId: created.threadId, turn: 1 }),
          );
          const removal = yield* refusalOf(deleteThread(created.threadId));
          if (turn.mcp === undefined) throw new Error("No MCP session.");
          const { url, authorization } = turn.mcp;
          const agent = yield* Effect.promise(() => connect(url, authorization));
          const byOwnAgent = {
            rollback: yield* Effect.promise(() =>
              agent.call("threads_rollback", { threadId: created.threadId, turn: 1 }),
            ),
            removal: yield* Effect.promise(() =>
              agent.call("threads_delete", { threadId: created.threadId, discardChanges: true }),
            ),
            byPath: yield* Effect.promise(() =>
              agent.call("threads_removeWorktree", { path: leftWorktree, discardChanges: true }),
            ),
          };
          const notes = fileIn(created.worktreePath ?? "", "notes.txt");
          const leftWork = fileIn(leftWorktree, "work.txt");
          yield* complete(turn.turn);
          yield* thread.waitFor(runEnded(turn.runId, "completed"));
          return {
            threadId: created.threadId,
            branch: created.branch,
            rollback,
            removal,
            byOwnAgent,
            notes,
            leftWork,
          };
        }),
      );

      const { threadId, branch } = result;
      expect(result).toEqual({
        threadId,
        branch,
        rollback: `Thread ${threadId} has a run that has not finished. Stop it before rolling it back.`,
        removal: `The worktree for ${branch} has uncommitted changes. Commit them or move them out of the worktree first.`,
        byOwnAgent: {
          rollback: {
            text: "threads.rollback failed: A thread's agent cannot roll back its own thread; the person using Unblock does.",
            isError: true,
          },
          removal: {
            text: "threads.delete failed: A thread's agent cannot delete its own thread; the person using Unblock does.",
            isError: true,
          },
          byPath: {
            text: "threads.removeWorktree failed: A thread's agent cannot remove a worktree by its path; the person using Unblock does.",
            isError: true,
          },
        },
        notes: "two\n",
        leftWork: "not committed\n",
      });
    },
  );

  it(
    "keeps what a rollback replaced and puts it back, and keeps a worktree whose commits are on no branch until told to discard them",
    SLOW,
    async () => {
      const scratch = scratchRepository("undo");
      const result = await run(
        Effect.gen(function* () {
          const created = yield* createIn(scratch.repo);
          const worktree = created.worktreePath ?? "";
          const thread = yield* watchThread(created.threadId);
          yield* turnWriting(thread, created.threadId, 1, { "notes.txt": "one\n" });
          const second = yield* turnWriting(thread, created.threadId, 2, { "notes.txt": "two\n" });
          NodeFS.writeFileSync(NodePath.join(worktree, "notes.txt"), "edited by hand\n");
          NodeFS.writeFileSync(NodePath.join(worktree, "late.txt"), "after the last turn\n");

          const rolledBack = yield* invoke<{ beforeRollback: string }>("threads.rollback", {
            threadId: created.threadId,
            turn: 1,
          });
          yield* thread.waitFor(runEnded(second.runId, "rolled_back"));
          const afterRollback = {
            notes: fileIn(worktree, "notes.txt"),
            late: fileIn(worktree, "late.txt"),
            kept: scratch.checkpointRefs().includes(rolledBack.beforeRollback),
          };
          const restored = yield* invoke<{ beforeRollback: string }>("threads.rollback", {
            threadId: created.threadId,
            turn: "beforeRollback",
          });
          const afterRestore = {
            notes: fileIn(worktree, "notes.txt"),
            late: fileIn(worktree, "late.txt"),
            sameRef: restored.beforeRollback === rolledBack.beforeRollback,
          };

          gitIn(worktree, "checkout", "-q", "--detach");
          gitIn(worktree, "add", "-A");
          gitIn(worktree, "commit", "-q", "-m", "on no branch");
          const detached = yield* refusalOf(deleteThread(created.threadId));
          const removed = yield* deleteThread(created.threadId, true);
          return {
            branch: created.branch,
            afterRollback,
            afterRestore,
            detached,
            removed: removed.checkpointRefsDeleted,
          };
        }),
      );

      expect({ ...result, refs: scratch.checkpointRefs() }).toEqual({
        branch: result.branch,
        afterRollback: { notes: "one\n", late: null, kept: true },
        afterRestore: { notes: "edited by hand\n", late: "after the last turn\n", sameRef: true },
        detached: `This would erase 1 commit in ${result.branch}. Save a copy first.`,
        removed: 3,
        refs: [],
      });
    },
  );

  it(
    "rewinds only the conversation when told to keep files, in a worktree and in a project folder, and refuses that to the thread's own agent",
    SLOW,
    async () => {
      const scratch = scratchRepository("keep-files");
      const result = await run(
        Effect.gen(function* () {
          const worktreeThread = yield* createIn(scratch.repo);
          const worktree = worktreeThread.worktreePath ?? "";
          const watchedWorktree = yield* watchThread(worktreeThread.threadId);
          yield* turnWriting(watchedWorktree, worktreeThread.threadId, 1, {
            "notes.txt": "turn one\n",
          });
          const worktreeSecond = yield* turnWriting(watchedWorktree, worktreeThread.threadId, 2, {
            "notes.txt": "turn two\n",
            "kept.txt": "keep me\n",
          });

          const cliRaw = NodeChildProcess.execFileSync(
            process.execPath,
            [
              MAIN,
              "run",
              "threads.rollback",
              "--input",
              JSON.stringify({
                threadId: worktreeThread.threadId,
                turn: 1,
                restoreFiles: false,
              }),
            ],
            { env: { ...process.env, UNBLOCK_HOME: home }, encoding: "utf8" },
          );
          const cliRollback = JSON.parse(cliRaw) as {
            sequence?: number;
            beforeRollback: string;
          };
          yield* watchedWorktree.waitFor(runEnded(worktreeSecond.runId, "rolled_back"));

          const invalidBeforeRollback = yield* refusalOf(
            invoke("threads.rollback", {
              threadId: worktreeThread.threadId,
              turn: "beforeRollback",
              restoreFiles: false,
            }),
          );

          const folderThread = yield* createIn(scratch.repo, { type: "folder" });
          const watchedFolder = yield* watchThread(folderThread.threadId);
          yield* turnWriting(watchedFolder, folderThread.threadId, 1, {
            "folder.txt": "from folder\n",
          });
          const folderRestoreFilesRefused = yield* refusalOf(
            invoke("threads.rollback", {
              threadId: folderThread.threadId,
              turn: 0,
            }),
          );

          yield* send(folderThread.threadId, "Check MCP refusal");
          const activeTurn = yield* nextTurn(folderThread.threadId);
          if (activeTurn.mcp === undefined) throw new Error("No MCP session.");
          const agent = yield* Effect.promise(() =>
            connect(activeTurn.mcp!.url, activeTurn.mcp!.authorization),
          );
          const ownAgentKeepFiles = yield* Effect.promise(() =>
            agent.call("threads_rollback", {
              threadId: folderThread.threadId,
              turn: 0,
              restoreFiles: false,
            }),
          );
          yield* complete(activeTurn.turn);
          yield* watchedFolder.waitFor(runEnded(activeTurn.runId, "completed"));

          const folderKeepFiles = yield* invoke<{ sequence?: number; beforeRollback: string }>(
            "threads.rollback",
            {
              threadId: folderThread.threadId,
              turn: 1,
              restoreFiles: false,
            },
          );
          yield* watchedFolder.waitFor(runEnded(activeTurn.runId, "rolled_back"));

          const worktreeAfter = {
            notes: fileIn(worktree, "notes.txt"),
            kept: fileIn(worktree, "kept.txt"),
            beforeRollback: cliRollback.beforeRollback,
            hasSequence: typeof cliRollback.sequence === "number",
          };
          const folderAfter = {
            file: fileIn(scratch.repo, "folder.txt"),
            beforeRollback: folderKeepFiles.beforeRollback,
            hasSequence: typeof folderKeepFiles.sequence === "number",
          };

          yield* deleteThread(worktreeThread.threadId, true);
          yield* deleteThread(folderThread.threadId, true);
          return {
            worktreeAfter,
            invalidBeforeRollback,
            folderRestoreFilesRefused,
            ownAgentKeepFiles,
            folderAfter,
            folderThreadId: folderThread.threadId,
          };
        }),
      );

      expect(result).toEqual({
        folderThreadId: result.folderThreadId,
        worktreeAfter: {
          notes: "turn two\n",
          kept: "keep me\n",
          beforeRollback: "",
          hasSequence: true,
        },
        invalidBeforeRollback:
          "turn beforeRollback only restores files and cannot be used with restoreFiles set to false.",
        folderRestoreFilesRefused: `Thread ${result.folderThreadId} works in its project folder, not in a worktree Unblock made for it, so its files cannot be rolled back.`,
        ownAgentKeepFiles: {
          text: "threads.rollback failed: A thread's agent cannot roll back its own thread; the person using Unblock does.",
          isError: true,
        },
        folderAfter: {
          file: "from folder\n",
          beforeRollback: "",
          hasSequence: true,
        },
      });
    },
  );

  it(
    "lists a repository's branches current and default first, then the most recently committed, and browses a folder's subfolders with the projects already used",
    SLOW,
    async () => {
      const { repo } = scratchRepository("pickers");
      const commitOn = (branch: string, date: string) => {
        gitIn(repo, "checkout", "-q", "-b", branch, "main");
        NodeChildProcess.execFileSync("git", ["commit", "-q", "--allow-empty", "-m", branch], {
          cwd: repo,
          env: { ...process.env, GIT_COMMITTER_DATE: date },
        });
      };
      gitIn(repo, "branch", "-M", "main");
      commitOn("older", "2020-01-01T00:00:00Z");
      commitOn("newer", "2030-01-01T00:00:00Z");
      gitIn(repo, "update-ref", "refs/remotes/origin/main", "main");
      gitIn(repo, "update-ref", "refs/remotes/origin/topic", "older");
      gitIn(repo, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");

      const tree = NodePath.join(home, "browse");
      for (const name of ["alpha", "Beta", ".hidden", "repository"]) {
        NodeFS.mkdirSync(NodePath.join(tree, name), { recursive: true });
      }
      gitIn(NodePath.join(tree, "repository"), "init", "-q");
      NodeFS.writeFileSync(NodePath.join(tree, "notes.txt"), "notes\n");
      NodeFS.symlinkSync(repo, NodePath.join(tree, "linked"), "dir");

      const result = await run(
        Effect.gen(function* () {
          yield* createThread;
          const branches = yield* invoke<{
            current: string | null;
            defaultBranch: string | null;
            branches: ReadonlyArray<{ name: string; remote: string | null }>;
            truncated: boolean;
          }>("threads.branches", { folder: repo });
          interface Browsed {
            readonly path: string | null;
            readonly parent: string | null;
            readonly entries: ReadonlyArray<{ name: string; isRepository: boolean }>;
            readonly recent: ReadonlyArray<{ path: string }>;
          }
          const browsed = yield* invoke<Browsed>("threads.browse", { path: tree });
          const homeFolder = yield* invoke<Browsed>("threads.browse", {});
          const intoLink = yield* invoke<Browsed>("threads.browse", {
            path: NodePath.join(tree, "linked"),
          });
          return {
            branches: {
              ...branches,
              branches: branches.branches.map((branch) => `${branch.remote ?? "-"} ${branch.name}`),
            },
            notRepository: yield* refusalOf(invoke("threads.branches", { folder: tree })),
            browsed: {
              path: browsed.path,
              parent: browsed.parent,
              entries: browsed.entries,
              recent: browsed.recent.some(
                (project) => project.path === NodeFS.realpathSync(folder()),
              ),
            },
            home: homeFolder.path === NodeFS.realpathSync(NodeOS.homedir()),
            intoLink: intoLink.path,
            missing: yield* refusalOf(
              invoke("threads.browse", { path: NodePath.join(tree, "missing") }),
            ),
            relative: yield* refusalOf(invoke("threads.browse", { path: "browse" })),
          };
        }),
      );

      expect(result).toEqual({
        branches: {
          current: "newer",
          defaultBranch: "main",
          branches: ["- newer", "- main", "origin origin/main", "- older", "origin origin/topic"],
          truncated: false,
        },
        notRepository: `${NodeFS.realpathSync(tree)} is not in a Git repository.`,
        browsed: {
          path: NodeFS.realpathSync(tree),
          parent: NodeFS.realpathSync(home),
          entries: [
            {
              name: "alpha",
              path: NodePath.join(NodeFS.realpathSync(tree), "alpha"),
              isRepository: false,
            },
            {
              name: "Beta",
              path: NodePath.join(NodeFS.realpathSync(tree), "Beta"),
              isRepository: false,
            },
            {
              name: "linked",
              path: NodePath.join(NodeFS.realpathSync(tree), "linked"),
              isRepository: true,
            },
            {
              name: "repository",
              path: NodePath.join(NodeFS.realpathSync(tree), "repository"),
              isRepository: true,
            },
            {
              name: ".hidden",
              path: NodePath.join(NodeFS.realpathSync(tree), ".hidden"),
              isRepository: false,
            },
          ],
          recent: true,
        },
        home: true,
        intoLink: NodeFS.realpathSync(repo),
        missing: `There is no folder at ${NodePath.join(tree, "missing")}.`,
        relative: "The folder must be an absolute path, not browse.",
      });
    },
  );

  it(
    "settles a thread out of threads.list and unsettles it back, refusing while its run is unfinished",
    SLOW,
    async () => {
      const result = await run(
        Effect.gen(function* () {
          const threadId = yield* createThread;
          const thread = yield* watchThread(threadId);
          yield* send(threadId, "Work");
          const turn = yield* nextTurn(threadId);
          const whileRunning = yield* refusalOf(invoke("threads.settle", { threadId }));
          yield* complete(turn.turn);
          yield* thread.waitFor(runEnded(turn.runId, "completed"));
          const settledOf = Effect.map(
            invoke<{ thread: { settled: boolean } }>("threads.read", { threadId }),
            (detail) => detail.thread.settled,
          );
          const before = yield* settledOf;
          yield* invoke("threads.settle", { threadId });
          const settled = {
            active: (yield* listed(false)).includes(threadId),
            settled: (yield* listed(true)).includes(threadId),
            read: yield* settledOf,
          };
          yield* invoke("threads.unsettle", { threadId });
          const unsettled = {
            active: (yield* listed(false)).includes(threadId),
            settled: (yield* listed(true)).includes(threadId),
            read: yield* settledOf,
          };
          return { threadId, whileRunning, before, settled, unsettled };
        }),
      );

      expect(result).toEqual({
        threadId: result.threadId,
        whileRunning: `Thread ${result.threadId} is still running. Stop it before settling.`,
        before: false,
        settled: { active: false, settled: true, read: true },
        unsettled: { active: true, settled: false, read: false },
      });
    },
  );

  it(
    "pins, moves, snoozes, renames and marks a thread read and unread, each seen on the shell stream, and refuses an agent the read state",
    SLOW,
    async () => {
      const result = await run(
        Effect.gen(function* () {
          const threadId = yield* createThread;
          const thread = yield* watchThread(threadId);
          yield* send(threadId, "Work");
          const turn = yield* nextTurn(threadId);
          yield* complete(turn.turn);
          yield* thread.waitFor(runEnded(turn.runId, "completed"));
          const shell = yield* follow("threads.shell", {});
          yield* shell.waitFor((item) => item.kind === "snapshot");
          const step = (id: string, input: object, seen: (row: ShellThread) => boolean) =>
            Effect.andThen(
              invoke(id, { threadId, ...input }),
              Effect.map(
                shell.waitFor(
                  (item) =>
                    item.kind === "thread.updated" &&
                    item.thread?.id === threadId &&
                    seen(item.thread),
                ),
                ({ item }) => item.thread,
              ),
            );
          const wakeAt = new Date(Date.now() + 60 * 60 * 1000).toISOString();
          const pinned = yield* step(
            "threads.pin",
            { orderKey: "a" },
            (row) => row.pinnedAt != null,
          );
          const movedPinned = yield* step(
            "threads.reorder",
            { section: "pinned", orderKey: "b" },
            (row) => row.pinOrderKey === "b",
          );
          const placedPinned = yield* step(
            "threads.reorder",
            { section: "pinned", above: "b", below: "c" },
            (row) => row.pinOrderKey != null && row.pinOrderKey !== "b",
          );
          const nowhere = yield* refusalOf(
            invoke("threads.reorder", { threadId, section: "pinned" }),
          );
          const unpinned = yield* step("threads.unpin", {}, (row) => row.pinnedAt == null);
          const movedActive = yield* step(
            "threads.reorder",
            { section: "active", orderKey: "m" },
            (row) => row.activeOrderKey === "m",
          );
          const snoozed = yield* step(
            "threads.snooze",
            { until: wakeAt },
            (row) => row.snoozedUntil != null,
          );
          const woken = yield* step("threads.unsnooze", {}, (row) => row.snoozedUntil == null);
          const kept = yield* step(
            "threads.setAutoSettle",
            { enabled: false },
            (row) => row.autoSettleDisabledAt != null,
          );
          const released = yield* step(
            "threads.setAutoSettle",
            { enabled: true },
            (row) => row.autoSettleDisabledAt == null,
          );
          const renamed = yield* step(
            "threads.rename",
            { title: "  Tidy the sidebar  " },
            (row) => row.title === "Tidy the sidebar",
          );
          const visited = yield* step("threads.visit", {}, (row) => !unread(row));
          const markedUnread = yield* step("threads.markUnread", {}, unread);
          const agentVisit = yield* refusalOf(
            Effect.flatMap(KernelClient.KernelClient, (client) =>
              client["command.invoke"]({
                id: "threads.visit",
                input: { threadId },
                caller: { who: "agent", level: "full-access" },
              }),
            ),
          );
          const botVisit = yield* refusalOf(
            Effect.flatMap(KernelClient.KernelClient, (client) =>
              client["command.invoke"]({
                id: "threads.visit",
                input: { threadId },
                caller: { who: "bot", level: "full-access" },
              }),
            ),
          );
          const pastSnooze = yield* refusalOf(
            invoke("threads.snooze", { threadId, until: "2020-01-01T00:00:00.000Z" }),
          );
          return {
            pinned: { pinnedAt: pinned?.pinnedAt != null, pinOrderKey: pinned?.pinOrderKey },
            movedPinned: movedPinned?.pinOrderKey,
            placedPinned: placedPinned?.pinOrderKey,
            nowhere,
            unpinned: unpinned?.pinOrderKey,
            movedActive: movedActive?.activeOrderKey,
            snoozed: snoozed?.snoozedUntil === wakeAt,
            woken: woken?.snoozedUntil,
            kept: kept?.autoSettleDisabledAt != null,
            released: released?.autoSettleDisabledAt,
            renamed: renamed?.title,
            visited: visited === undefined ? undefined : unread(visited),
            markedUnread: markedUnread === undefined ? undefined : unread(markedUnread),
            agentVisit,
            botVisit,
            pastSnooze,
          };
        }),
      );

      expect(result).toEqual({
        pinned: { pinnedAt: true, pinOrderKey: "a" },
        movedPinned: "b",
        placedPinned: expect.stringMatching(/^b[a-z]+$/),
        nowhere: "Say which row the thread goes below or above.",
        unpinned: null,
        movedActive: "m",
        snoozed: true,
        woken: null,
        kept: true,
        released: null,
        renamed: "Tidy the sidebar",
        visited: false,
        markedUnread: true,
        agentVisit: "CommandNotExposed",
        botVisit:
          "Only the person using Unblock marks a thread read or unread; an agent reading a thread leaves its unread state as it is.",
        pastSnooze: expect.stringMatching(
          /snooze wake time 2020-01-01T00:00:00.000Z is not in the future/,
        ),
      });
    },
  );

  it(
    "keeps the 25 newest settled rows by default and streams older rows as the sidebar expands",
    SLOW,
    async () => {
      const settledFolder = NodePath.join(home, "settled");
      NodeFS.mkdirSync(settledFolder);
      interface Page {
        readonly threads: ReadonlyArray<{ readonly id: string }>;
        readonly nextCursor: string | null;
      }
      const result = await run(
        Effect.gen(function* () {
          const threadIds = yield* Effect.forEach(Array.from({ length: 27 }), () =>
            Effect.map(createAt(settledFolder), ({ threadId }) => threadId),
          );
          yield* Effect.forEach(threadIds, (threadId) => invoke("threads.settle", { threadId }));
          const { projection } = yield* invoke<{ projection: { thread: { projectId: string } } }>(
            "threads.get",
            { threadId: threadIds[0] },
          );
          const shell = yield* follow("threads.shell", {});
          const { snapshot } = (yield* shell.waitFor((each) => each.kind === "snapshot")).item;
          const page = (cursor?: string) =>
            invoke<Page>("threads.olderSettled", {
              projectId: projection.thread.projectId,
              limit: 1,
              ...(cursor === undefined ? {} : { cursor }),
            });
          const first = yield* page();
          const second = yield* page(first.nextCursor ?? "");
          const settled = yield* listed(true);
          const sidebar = yield* follow("threads.sidebar", { olderSettledLimit: 1 });
          const expanded = (yield* sidebar.next).item;
          const included = expanded.rows?.find((row) => row.threadId === threadIds[1]);
          expect(included?.section).toBe("settled");
          const restored = yield* follow("threads.sidebar", { settledSince: included?.settledAt });
          const reopened = (yield* restored.next).item;
          yield* invoke("threads.rename", { threadId: threadIds[1], title: "Revised schedule" });
          const renamed = yield* sidebar.waitFor((item) => item.row?.threadId === threadIds[1]);
          const oldest = invoke("threads.exists", { threadId: threadIds[0] });
          expect(yield* oldest).toMatchObject({ exists: true });
          yield* Effect.forEach(threadIds, (threadId) => invoke("threads.delete", { threadId }));
          expect(yield* oldest).toEqual({ exists: false });
          const inSnapshot = new Set(snapshot?.threads.map((thread) => thread.id));
          return {
            threadIds,
            inSnapshot: threadIds.map((threadId) => inSnapshot.has(threadId)),
            count: snapshot?.olderSettled?.counts.find(
              (count) => count.projectId === projection.thread.projectId,
            )?.count,
            pages: [first, second].map(({ threads, nextCursor }) => ({
              threads: threads.map((thread) => thread.id),
              more: nextCursor !== null,
            })),
            allSettledListed: threadIds.every((threadId) => settled.includes(threadId)),
            windows: [expanded, reopened].map((item) => ({
              visible: threadIds
                .slice(0, 2)
                .filter((id) => item.rows?.some((row) => row.threadId === id)),
              remaining: item.olderSettled?.find((p) => p.projectId === projection.thread.projectId)
                ?.count,
            })),
            updatedTitle: renamed.item.row?.title,
          };
        }),
      );

      const [oldest, secondOldest] = result.threadIds;
      expect({ ...result, threadIds: undefined }).toEqual({
        inSnapshot: [false, false, ...Array.from({ length: 25 }, () => true)],
        count: 2,
        pages: [
          { threads: [secondOldest], more: true },
          { threads: [oldest], more: false },
        ],
        allSettledListed: true,
        windows: [
          { visible: [secondOldest], remaining: 1 },
          { visible: [secondOldest], remaining: 1 },
        ],
        updatedTitle: "Revised schedule",
      });
    },
  );

  it(
    "keeps a sidebar row per thread, in its section, moved by one change each, and resumed after a sequence sends only the row changed while no one was subscribed",
    SLOW,
    async () => {
      const sidebarFolder = NodePath.join(home, "sidebar");
      NodeFS.mkdirSync(sidebarFolder);
      const result = await run(
        Effect.gen(function* () {
          const { threadId } = yield* createAt(sidebarFolder);
          const subscribed = yield* Effect.scoped(
            Effect.gen(function* () {
              const sidebar = yield* follow("threads.sidebar", {});
              const { item: snapshot } = yield* sidebar.waitFor((item) => item.kind === "snapshot");
              const about = (item: Item) =>
                item.row?.threadId === threadId || item.threadId === threadId;
              const rowWhere = (seen: (row: SidebarRow) => boolean) =>
                Effect.map(
                  sidebar.waitFor(
                    (item) => item.kind === "row.updated" && about(item) && seen(item.row!),
                  ),
                  ({ item }) => item.row!,
                );

              yield* send(threadId, "Tidy the sidebar");
              const turn = yield* nextTurn(threadId);
              const working = yield* rowWhere((row) => row.working);
              const { requestId } = yield* invoke<{ requestId: string }>("scripted.approval", {
                turn: turn.turn,
                nativeId: "approve-sidebar",
              });
              const asking = yield* rowWhere((row) => row.needsYou === "approval");
              yield* invoke("threads.respond", { threadId, requestId, decision: "accept" });
              yield* invoke("scripted.next-response", {});
              yield* complete(turn.turn);
              yield* rowWhere((row) => !row.working && row.needsYou === null);

              const move = (id: string, input: object, section: string) =>
                Effect.gen(function* () {
                  const from = sidebar.seen.length;
                  yield* invoke(id, { threadId, ...input });
                  const row = yield* rowWhere((each) => each.section === section);
                  return {
                    row,
                    kinds: [
                      ...new Set(
                        sidebar.seen
                          .slice(from)
                          .flatMap(({ item }) => (about(item) ? [item.kind] : [])),
                      ),
                    ],
                  };
                });
              const wakeAt = new Date(Date.now() + 60 * 60 * 1000).toISOString();
              const pinned = yield* move("threads.pin", {}, "pinned");
              const unpinned = yield* move("threads.unpin", {}, "active");
              const snoozed = yield* move("threads.snooze", { until: wakeAt }, "snoozed");
              const unsnoozed = yield* move("threads.unsnooze", {}, "active");
              const settled = yield* move("threads.settle", {}, "settled");
              const unsettled = yield* move("threads.unsettle", {}, "active");
              yield* invoke("threads.rename", { threadId, title: "Sidebar renamed" });
              const renamed = yield* rowWhere((row) => row.title === "Sidebar renamed");

              return {
                seen: {
                  inSnapshot: snapshot.rows?.find((row) => row.threadId === threadId)?.section,
                  working: { working: working.working, since: typeof working.workingSince },
                  asking: asking.needsYou,
                  moves: [pinned, unpinned, snoozed, unsnoozed, settled, unsettled].map(
                    ({ row, kinds }) => ({ section: row.section, kinds }),
                  ),
                  wakesAt: snoozed.row.wakesAt === wakeAt,
                  settledAt: typeof settled.row.settledAt,
                  renamed: renamed.section,
                },
                last: sidebar.seen.at(-1)!.sequence,
              };
            }),
          );

          yield* invoke("threads.pin", { threadId });
          const resumed = yield* follow("threads.sidebar", {}, subscribed.last);
          const caughtUp = yield* resumed.waitFor((item) => item.kind === "resumed");

          yield* invoke("threads.delete", { threadId });
          const removed = yield* resumed.waitFor(
            (item) => item.kind === "row.removed" && item.threadId === threadId,
          );
          return {
            ...subscribed.seen,
            resumed: resumed.seen
              .slice(0, resumed.seen.indexOf(caughtUp) + 1)
              .map(({ item }) => ({ kind: item.kind, section: item.row?.section })),
            removed: removed.item.kind,
          };
        }),
      );

      const oneChange = ["row.updated"];
      expect(result).toEqual({
        inSnapshot: "active",
        working: { working: true, since: "string" },
        asking: "approval",
        moves: [
          { section: "pinned", kinds: oneChange },
          { section: "active", kinds: oneChange },
          { section: "snoozed", kinds: oneChange },
          { section: "active", kinds: oneChange },
          { section: "settled", kinds: oneChange },
          { section: "active", kinds: oneChange },
        ],
        wakesAt: true,
        settledAt: "string",
        renamed: "active",
        resumed: [
          { kind: "row.updated", section: "pinned" },
          { kind: "resumed", section: undefined },
        ],
        removed: "row.removed",
      });
    },
  );

  it(
    "discards edits only in the confirmed checkout, refusing a stale path or branch",
    SLOW,
    async () => {
      const scratch = scratchRepository("confirmed");
      await run(
        Effect.gen(function* () {
          const { threadId, worktreePath, branch } = yield* createIn(scratch.repo);
          if (!branch || !worktreePath) throw new Error("Expected a managed checkout");
          const file = NodePath.join(worktreePath, "draft.md");
          NodeFS.writeFileSync(file, "unsaved");
          const discardWorktree = { worktreePath, branch };
          const remove = (target: typeof discardWorktree) =>
            invoke("threads.delete", { threadId, discardWorktree: target });
          const changed = expect.stringContaining("checkout changed");
          expect(yield* refusalOf(remove({ branch, worktreePath: scratch.repo }))).toEqual(changed);
          expect(yield* refusalOf(remove({ worktreePath, branch: "main" }))).toEqual(changed);
          gitIn(worktreePath, "switch", "--detach");
          expect(yield* refusalOf(remove(discardWorktree))).toEqual(changed);
          expect(NodeFS.readFileSync(file, "utf8")).toBe("unsaved");
          gitIn(worktreePath, "switch", branch);
          yield* remove(discardWorktree);
          expect(NodeFS.existsSync(worktreePath)).toBe(false);
          expect(yield* listed(false)).not.toContain(threadId);
        }),
      );
    },
  );

  it(
    "deletes a thread with its worktree, its un/ branch and its checkpoints, refusing before anything is deleted to lose changes or commits no other branch or remote has",
    SLOW,
    async () => {
      const scratch = scratchRepository("delete");
      NodeFS.writeFileSync(NodePath.join(scratch.repo, ".git", "info", "exclude"), ".env\n");
      const branches = () =>
        gitIn(scratch.repo, "for-each-ref", "--format=%(refname:short)", "refs/heads").split("\n");
      const result = await run(
        Effect.gen(function* () {
          const edited = yield* createIn(scratch.repo);
          const worktree = edited.worktreePath ?? "";
          const check = invoke("threads.checkDelete", { threadId: edited.threadId });
          const beforeEdit = yield* check;
          const thread = yield* watchThread(edited.threadId);
          yield* turnWriting(thread, edited.threadId, 1, { "notes.txt": "one\n" });
          const afterEdit = yield* check;
          const discardWorktree = { worktreePath: worktree, branch: edited.branch };
          const changes = yield* refusalOf(deleteThread(edited.threadId));
          gitIn(worktree, "add", "-A");
          gitIn(worktree, "commit", "-q", "-m", "only on the thread's branch");
          const commits = yield* refusalOf(deleteThread(edited.threadId));
          NodeFS.writeFileSync(NodePath.join(worktree, "more.txt"), "two\n");
          const withCommit = yield* check;
          const protectedCommit = yield* refusalOf(
            invoke("threads.delete", { threadId: edited.threadId, discardWorktree }),
          );
          const afterRefusals = {
            thread: (yield* listed(false)).includes(edited.threadId),
            worktree: NodeFS.existsSync(worktree),
            branch: branches().includes(edited.branch ?? ""),
            refs: scratch.checkpointRefs().length,
          };
          const discarded = yield* deleteThread(edited.threadId, true);

          const kept = yield* createIn(scratch.repo);
          gitIn(kept.worktreePath ?? "", "commit", "-q", "--allow-empty", "-m", "kept elsewhere");
          gitIn(scratch.repo, "branch", "keep", kept.branch ?? "");
          const keptDeleted = yield* deleteThread(kept.threadId);

          const clean = yield* createIn(scratch.repo);
          NodeFS.writeFileSync(NodePath.join(clean.worktreePath ?? "", ".env"), "TOKEN=1\n");
          const cleanDeleted = yield* deleteThread(clean.threadId);

          const gone = yield* createIn(scratch.repo);
          gitIn(
            gone.worktreePath ?? "",
            "commit",
            "-q",
            "--allow-empty",
            "-m",
            "only on its branch",
          );
          NodeFS.rmSync(gone.worktreePath ?? "", { recursive: true });
          const goneCommits = yield* refusalOf(deleteThread(gone.threadId));
          const goneKept = branches().includes(gone.branch ?? "");
          yield* deleteThread(gone.threadId, true);
          return {
            edited,
            beforeEdit,
            afterEdit,
            withCommit,
            protectedCommit,
            changes,
            commits,
            afterRefusals,
            discarded,
            kept,
            keptDeleted,
            clean,
            cleanDeleted,
            gone,
            goneCommits,
            goneKept,
          };
        }),
      );

      const { edited, kept, clean, gone } = result;
      expect({
        ...result,
        edited: undefined,
        kept: undefined,
        clean: undefined,
        gone: undefined,
        exists: [edited, kept, clean].map((created) =>
          NodeFS.existsSync(created.worktreePath ?? ""),
        ),
        branches: branches().toSorted(),
        refs: scratch.checkpointRefs(),
      }).toEqual({
        beforeEdit: { allowed: true },
        afterEdit: {
          allowed: false,
          reason: `This deletes the thread and permanently discards uncommitted changes in ${edited.branch}.`,
          discardWorktree: { worktreePath: edited.worktreePath, branch: edited.branch },
        },
        withCommit: { allowed: false, reason: result.commits },
        protectedCommit: result.commits,
        changes: `The worktree for ${edited.branch} has uncommitted changes. Commit them or move them out of the worktree first.`,
        commits: `This would erase 1 commit in ${edited.branch}. Save a copy first.`,
        afterRefusals: { thread: true, worktree: true, branch: true, refs: 2 },
        discarded: {
          threadId: edited.threadId,
          sequence: expect.any(Number),
          checkpointRefsDeleted: 2,
          worktree: removedWorktree(edited),
        },
        keptDeleted: expect.objectContaining({ worktree: removedWorktree(kept) }),
        cleanDeleted: expect.objectContaining({ worktree: removedWorktree(clean, [".env"]) }),
        goneCommits: `This would erase 1 commit in ${gone.branch}. Save a copy first.`,
        goneKept: true,
        exists: [false, false, false],
        branches: ["keep", "main"],
        refs: [],
      });
    },
  );

  it(
    "deletes a thread whose run is in progress once the run has stopped, with its worktree, its un/ branch and its checkpoints",
    SLOW,
    async () => {
      const scratch = scratchRepository("delete-running");
      const before = scratch.state();
      const result = await run(
        Effect.gen(function* () {
          const created = yield* createIn(scratch.repo);
          const thread = yield* watchThread(created.threadId);
          yield* turnWriting(thread, created.threadId, 1, { "notes.txt": "one\n" });
          yield* send(created.threadId, "Turn 2");
          const turn = yield* nextTurn(created.threadId);
          yield* invoke("scripted.write", { turn: turn.turn, path: "notes.txt", content: "two\n" });
          const deleted = yield* deleteThread(created.threadId, true);
          const stopped = yield* thread.waitFor(runSettled(turn.runId));
          return { created, deleted, stopped: stopped.item.event?.payload.status };
        }),
      );

      expect({
        ...result,
        created: undefined,
        worktreeGone: !NodeFS.existsSync(result.created.worktreePath ?? ""),
        main: scratch.state(),
        refs: scratch.checkpointRefs(),
      }).toEqual({
        deleted: {
          threadId: result.created.threadId,
          sequence: expect.any(Number),
          checkpointRefsDeleted: expect.any(Number),
          worktree: removedWorktree(result.created),
        },
        stopped: "interrupted",
        worktreeGone: true,
        main: before,
        refs: [],
      });
    },
  );

  it(
    "deletes a thread that works in the user's checkout without touching its folder or branch, and keeps a worktree with its branch while another thread works in it",
    SLOW,
    async () => {
      const scratch = scratchRepository("delete-kept");
      gitIn(scratch.repo, "checkout", "-q", "-b", "mine");
      gitIn(scratch.repo, "commit", "-q", "--allow-empty", "-m", "only on my branch");
      NodeFS.writeFileSync(NodePath.join(scratch.repo, "app.txt"), "mine, not committed\n");
      const result = await run(
        Effect.gen(function* () {
          const inFolder = yield* createIn(scratch.repo, { type: "folder" });
          const folderDeleted = yield* deleteThread(inFolder.threadId);
          const failed = yield* refusalOf(send(inFolder.threadId, "A message after deletion"));
          expect(failed).not.toContain(inFolder.threadId);
          expect(failed).not.toContain(scratch.repo);
          expect(failed).toMatch(/new thread/i);

          const shared = yield* createIn(scratch.repo);
          const worktree = shared.worktreePath ?? "";
          NodeFS.writeFileSync(NodePath.join(worktree, "draft.txt"), "not committed\n");
          const inside = yield* createIn(worktree, { type: "folder" });
          const sharedDeleted = yield* deleteThread(shared.threadId);
          return {
            folderDeleted,
            shared,
            inside: inside.threadId,
            sharedDeleted,
            gone: yield* refusalOf(invoke("threads.read", { threadId: shared.threadId })),
            draft: fileIn(worktree, "draft.txt"),
          };
        }),
      );

      const { shared } = result;
      expect({
        ...result,
        shared: undefined,
        checkout: {
          branch: gitIn(scratch.repo, "branch", "--show-current"),
          status: gitIn(scratch.repo, "status", "--porcelain"),
          log: gitIn(scratch.repo, "log", "-1", "--format=%s"),
        },
        branches: gitIn(scratch.repo, "for-each-ref", "--format=%(refname:short)", "refs/heads")
          .split("\n")
          .toSorted(),
      }).toEqual({
        folderDeleted: expect.objectContaining({ checkpointRefsDeleted: 0, worktree: null }),
        inside: result.inside,
        sharedDeleted: expect.objectContaining({
          worktree: {
            worktreePath: shared.worktreePath,
            branch: shared.branch,
            removed: false,
            kept: `Thread ${result.inside} works in it too, so it stays with its branch.`,
            branchDeleted: false,
          },
        }),
        gone: `There is no thread ${shared.threadId}.`,
        draft: "not committed\n",
        checkout: { branch: "mine", status: "M app.txt", log: "only on my branch" },
        branches: ["main", "mine", shared.branch].toSorted(),
      });
    },
  );

  it(
    "never lets a thread's agent delete or settle its own thread or act on another, nor anyone delete or settle a thread above their level",
    SLOW,
    async () => {
      const other = await run(createThread);
      const own = await run(
        Effect.gen(function* () {
          const threadId = yield* createThread;
          yield* send(threadId, "Tidy up");
          return { threadId, ...(yield* nextTurn(threadId)) };
        }),
      );
      if (own.mcp === undefined) throw new Error("No MCP session.");
      const ownAgent = await connect(own.mcp.url, own.mcp.authorization);
      const lower = await mcpAt("auto");
      try {
        const result = {
          ownCheck: await ownAgent.call("threads_checkDelete", { threadId: own.threadId }),
          ownDelete: await ownAgent.call("threads_delete", { threadId: own.threadId }),
          ownSettle: await ownAgent.call("threads_settle", { threadId: own.threadId }),
          otherDelete: await ownAgent.call("threads_delete", { threadId: other }),
          lowerDelete: await lower.call("threads_delete", { threadId: other }),
          lowerSettle: await lower.call("threads_settle", { threadId: other }),
          stillListed: await run(
            Effect.map(
              invoke<{ threads: ReadonlyArray<{ threadId: string }> }>("threads.list", {
                limit: 100,
              }),
              ({ threads }) =>
                [own.threadId, other].every((id) => threads.some((each) => each.threadId === id)),
            ),
          ),
        };
        await run(
          Effect.gen(function* () {
            const thread = yield* watchThread(own.threadId);
            yield* complete(own.turn);
            yield* thread.waitFor(runEnded(own.runId, "completed"));
          }),
        );

        expect(result).toEqual({
          ownCheck: {
            text: "threads.checkDelete failed: A thread's agent cannot delete its own thread; the person using Unblock does.",
            isError: true,
          },
          ownDelete: {
            text: "threads.delete failed: A thread's agent cannot delete its own thread; the person using Unblock does.",
            isError: true,
          },
          ownSettle: {
            text: "threads.settle failed: A thread's agent cannot settle its own thread; the person using Unblock does.",
            isError: true,
          },
          otherDelete: {
            text: `threads.delete failed: The agent of thread ${own.threadId} can act only on its own thread, not on ${other}.`,
            isError: true,
          },
          lowerDelete: {
            text: `threads.delete failed: Thread ${other} runs at full-access, so deleting it needs the full-access level; this caller has auto.`,
            isError: true,
          },
          lowerSettle: {
            text: `threads.settle failed: Thread ${other} runs at full-access, so settling it needs the full-access level; this caller has auto.`,
            isError: true,
          },
          stillListed: true,
        });
      } finally {
        lower.kill();
      }
    },
  );

  it(
    "lists the worktrees with the threads that use them, flags one whose thread is gone, and removes it by path only inside the worktrees folder, when no thread uses it and no work is lost",
    SLOW,
    async () => {
      const scratch = scratchRepository("orphan");
      NodeFS.writeFileSync(
        NodePath.join(scratch.repo, ".git", "info", "exclude"),
        ".env\nnode_modules/\n",
      );
      const listWorktrees = invoke<
        ReadonlyArray<{
          path: string;
          repository: string | null;
          branch: string | null;
          threadIds: ReadonlyArray<string>;
          uncommittedChanges: boolean;
          commitsOnlyHere: number;
          unused: boolean;
        }>
      >("threads.worktrees", {});
      const result = await run(
        Effect.gen(function* () {
          const orphan = yield* leftoverIn(scratch.repo, { "notes.txt": "one\n" });
          const live = yield* createIn(scratch.repo);
          const orphanPath = orphan.worktreePath ?? "";
          const livePath = live.worktreePath ?? "";
          const fresh = (yield* listWorktrees).filter((entry) =>
            [orphanPath, livePath].includes(entry.path),
          );
          const anHourAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);
          NodeFS.utimesSync(orphanPath, anHourAgo, anHourAgo);
          const later = (yield* listWorktrees).find((entry) => entry.path === orphanPath);

          const link = NodePath.join(home, "orphan-link");
          NodeFS.symlinkSync(orphanPath, link);
          NodeFS.writeFileSync(NodePath.join(orphanPath, ".env"), "TOKEN=1\n");
          NodeFS.mkdirSync(NodePath.join(orphanPath, "node_modules", "left-pad"), {
            recursive: true,
          });
          NodeFS.writeFileSync(
            NodePath.join(orphanPath, "node_modules", "left-pad", "index.js"),
            "",
          );
          gitIn(scratch.repo, "worktree", "lock", "--reason", "kept by hand", orphanPath);
          const locked = yield* refusalOf(removeAt(link, true));
          gitIn(scratch.repo, "worktree", "unlock", orphanPath);
          const refused = {
            changes: yield* refusalOf(removeAt(link)),
            live: yield* refusalOf(removeAt(livePath, true)),
            outside: yield* refusalOf(removeAt(scratch.repo, true)),
            locked,
          };
          const removed = yield* removeAt(link, true);
          const after = (yield* listWorktrees).map((entry) => entry.path);
          return { orphan, live, fresh, later, refused, removed, after };
        }),
      );

      const orphanPath = result.orphan.worktreePath ?? "";
      const livePath = result.live.worktreePath ?? "";
      const entry = {
        repository: scratch.repo,
        uncommittedChanges: false,
        commitsOnlyHere: 0,
        unused: false,
      };
      expect({
        ...result,
        orphan: undefined,
        live: undefined,
        fresh: result.fresh.toSorted((left, right) =>
          left.path === orphanPath ? -1 : right.path === orphanPath ? 1 : 0,
        ),
        gone: NodeFS.existsSync(orphanPath),
        branches: gitIn(scratch.repo, "for-each-ref", "--format=%(refname:short)", "refs/heads")
          .split("\n")
          .toSorted(),
      }).toEqual({
        fresh: [
          {
            ...entry,
            path: orphanPath,
            branch: result.orphan.branch,
            threadIds: [],
            uncommittedChanges: true,
          },
          {
            ...entry,
            path: livePath,
            branch: result.live.branch,
            threadIds: [result.live.threadId],
          },
        ],
        later: expect.objectContaining({ path: orphanPath, threadIds: [], unused: true }),
        refused: {
          changes: `The worktree at ${NodePath.join(home, "orphan-link")} has uncommitted changes. Commit them or move them out of the worktree first.`,
          live: `Thread ${result.live.threadId} works in ${livePath}. Delete the thread to remove its worktree.`,
          outside: expect.stringMatching(
            new RegExp(
              `^${scratch.repo} is not a worktree folder in Unblock's worktrees folder \\(`,
            ),
          ),
          locked: expect.stringMatching(
            /^Could not remove the worktree at .*\. Git said: cannot remove a locked working tree, lock reason: kept by hand/,
          ),
        },
        removed: {
          worktreePath: orphanPath,
          branch: result.orphan.branch,
          branchDeleted: true,
          ignoredFiles: { count: 2, paths: [".env", "node_modules/"] },
          checkpointRefsDeleted: 0,
        },
        after: expect.not.arrayContaining([orphanPath]),
        gone: false,
        branches: [result.live.branch, "main"].toSorted(),
      });
    },
  );

  it(
    "treats a worktree as in use while its thread is still being started, so it cannot be removed by path or listed as unused",
    SLOW,
    async () => {
      const scratch = scratchRepository("starting");
      const gate = NodePath.join(home, "gates", "starting");
      NodeFS.mkdirSync(gate, { recursive: true });
      const reached = NodePath.join(gate, "reached");
      const release = NodePath.join(gate, "release");
      NodeChildProcess.execFileSync("mkfifo", [reached, release]);
      // Holds the new worktree's index refresh, after Git's lock on the new worktree is released.
      NodeFS.writeFileSync(
        NodePath.join(scratch.repo, ".git", "hooks", "post-index-change"),
        `#!/bin/sh\n[ -p "${reached}" ] && [ -f .git ] || exit 0\n[ -e "$(git rev-parse --git-dir)/locked" ] && exit 0\npwd -P > "${reached}"\ncat "${release}" > /dev/null\n`,
        { mode: 0o755 },
      );
      const result = await run(
        Effect.gen(function* () {
          const creating = yield* Effect.forkScoped(createIn(scratch.repo));
          const worktree = (yield* Effect.promise(() =>
            NodeFS.promises.readFile(reached, "utf8"),
          )).trim();
          NodeFS.rmSync(reached);
          const anHourAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);
          NodeFS.utimesSync(worktree, anHourAgo, anHourAgo);
          const whileStarting = {
            removal: yield* refusalOf(
              invoke("threads.removeWorktree", { path: worktree, discardChanges: true }),
            ),
            listed: (yield* invoke<ReadonlyArray<{ path: string; unused: boolean }>>(
              "threads.worktrees",
              {},
            )).find((entry) => entry.path === worktree),
          };
          yield* Effect.promise(() => NodeFS.promises.writeFile(release, "go"));
          const created = yield* Fiber.join(creating);
          return { worktree, whileStarting, created };
        }),
      );

      expect(result).toEqual({
        worktree: result.created.worktreePath,
        whileStarting: {
          removal: `A thread is being started in ${result.worktree}. Try again once it has started.`,
          listed: { ...result.whileStarting.listed, unused: false },
        },
        created: expect.objectContaining({ branch: expect.any(String) }),
      });
      expect(NodeFS.existsSync(NodePath.join(result.worktree, "README.md"))).toBe(true);
    },
  );
});
