import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as KernelClient from "@unblock/client";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import { describe, expect, it } from "vite-plus/test";

import { connect } from "./http-mcp.ts";
import {
  SLOW,
  VOREA,
  root,
  un,
  invoke,
  why,
  gitIn,
  type Kernel,
  link,
  logLines,
  mark,
  loggedSince,
  startsOf,
  scripted,
  nextTurn,
  complete,
  type Move,
  type Read,
  type Moved,
  seed,
  fsearch,
  botBox,
  there,
  relayUrl,
  ownThread,
  newThread,
  handoff,
  read,
  finishRun,
  movedHere,
} from "./handoff-kernels.ts";

const STILL_FENCED =
  "This thread arrived over a limited link. Its user here makes it a normal thread with `un run threads.adopt` before it can move on.";

/** The first item of a stream: its snapshot. */
const snapshotOf = <A>(id: string) =>
  Effect.gen(function* () {
    const client = yield* KernelClient.KernelClient;
    const head = yield* client["stream.subscribe"]({ id, input: {} }).pipe(Stream.runHead);
    // The stream's item Schema decided this shape on the kernel's side.
    return Option.getOrThrow(head).item as A;
  });

/** Lines logged at info or above after `from` that carry any of `texts`. */
const leaked = (kernel: Kernel, from: number, texts: ReadonlyArray<string>) =>
  logLines(kernel)
    .slice(from)
    .filter((line) => !line.includes("level=DEBUG") && texts.some((text) => line.includes(text)));

interface Option_ {
  readonly machine: string;
  readonly usable: boolean;
  readonly reason?: string;
  readonly targets: ReadonlyArray<{ projectId: string; folder: string; title: string }>;
  readonly sends: string;
  readonly stays: string;
}

interface Detail {
  readonly projection: {
    readonly thread: {
      readonly projectId: string;
      readonly runtimeMode: string;
      readonly linkOrigin?: { label: string; access?: string; adopted?: true };
    };
  };
}

interface SidebarRow {
  readonly threadId: string;
  readonly move?: Move;
  readonly arrived?: { from: string; fenced: boolean };
}

/** What a checkout holds that a move carries: commits, staged and unstaged changes, untracked files. */
const stateOf = (worktree: string) => ({
  status: gitIn(worktree, "status", "--porcelain"),
  staged: gitIn(worktree, "diff", "--cached"),
  unstaged: gitIn(worktree, "diff"),
  log: gitIn(worktree, "log", "--format=%s", "-3"),
  untracked: NodeFS.readFileSync(NodePath.join(worktree, "notes.md"), "utf8"),
});

/** An unpushed commit, a staged and an unstaged change to one file, and an untracked file. */
const work = (worktree: string) => {
  const app = NodePath.join(worktree, "src", "app.ts");
  NodeFS.writeFileSync(app, "export const version = 2;\n");
  gitIn(worktree, "commit", "-q", "-am", "Bump the version");
  NodeFS.writeFileSync(app, "export const version = 3;\n");
  gitIn(worktree, "add", "src/app.ts");
  NodeFS.writeFileSync(app, "export const version = 4;\n");
  NodeFS.writeFileSync(NodePath.join(worktree, "notes.md"), "Cache the index.\n");
};

let arrivedId: string;

const refusal = (threadId: string, machine = "bot-box") =>
  fsearch.run(why(invoke("threads.handoff", { threadId, machine, timeoutSeconds: 120 })));

const clone = (input: object) =>
  invoke<{
    output: { clone: { path: string; state: string }; done: boolean; next: string };
  }>("machines.call", { machine: "bot-box", command: "threads.clone", input });

const pairDevice = async (name: string, level: string) => {
  const device = NodePath.join(root, name);
  const pairing = await un(fsearch.home, ["pair", "--level", level]);
  await un(device, ["connect", fsearch.url, "--as", "a"], `${pairing.stdout.split("\n")[0]}\n`);
  return (threadId: string) =>
    un(device, [
      "run",
      "--machine",
      "a",
      "threads.handoff",
      "--input",
      JSON.stringify({ threadId, machine: "bot-box", timeoutSeconds: 120 }),
    ]);
};

describe("moving a thread between two real kernels", () => {
  it(
    "carries the conversation and the work, leaves the source pointing there, and lands fenced",
    SLOW,
    async () => {
      const { threadId, worktreePath: worktree } = await newThread();
      await fsearch.run(
        Effect.gen(function* () {
          yield* invoke("threads.send", { threadId, text: "Make search faster." });
          const { turn } = yield* nextTurn(threadId);
          yield* invoke("scripted.text", {
            turn,
            itemId: "reply",
            text: "I cached the index.",
            completed: true,
          });
          const { requestId } = yield* invoke<{ requestId: string }>("scripted.approval", {
            turn,
            nativeId: "ask-release",
            question: "Which channel?",
          });
          yield* invoke("threads.wait", { threadId, timeoutSeconds: 60 });
          yield* invoke("threads.respond", {
            threadId,
            requestId,
            answers: { question: "The stable one" },
          });
          yield* invoke("scripted.next-response", {});
          yield* complete(turn);
          yield* invoke("threads.wait", { threadId, timeoutSeconds: 60 });
        }),
      );
      work(worktree);
      NodeFS.writeFileSync(NodePath.join(worktree, ".env"), "TOKEN=kept-here\n");
      const before = stateOf(worktree);
      const fromA = mark(fsearch);
      const fromB = mark(botBox);

      const quiet = await fsearch.run(
        invoke<{ options: ReadonlyArray<Option_> }>("threads.handoffOptions", { threadId }),
      );
      const reachedForOptions = loggedSince(
        botBox,
        fromB,
        'message="Remote connection admitted"',
      ).length;
      const asked = await fsearch.run(
        invoke<{ options: ReadonlyArray<Option_> }>("threads.handoffOptions", {
          threadId,
          machine: "bot-box",
        }),
      );
      const moved = await handoff(threadId);
      arrivedId = moved.handoff.threadId ?? "";

      const arrived = await botBox.run(
        Effect.gen(function* () {
          const detail = yield* invoke<Detail>("threads.get", { threadId: arrivedId });
          const { thread } = yield* invoke<Read>("threads.read", { threadId: arrivedId });
          const history = JSON.stringify(
            yield* invoke("threads.read", { threadId: arrivedId, afterPosition: -1 }),
          );
          const turn = yield* nextTurn(arrivedId);
          const agent = yield* Effect.promise(() =>
            connect(turn.mcp?.url ?? "", turn.mcp?.authorization ?? ""),
          );
          const reachOut = yield* Effect.promise(() => agent.call("machines_status", {}));
          const readsHere = yield* Effect.promise(() =>
            agent.call("threads_read", { threadId: ownThread }),
          );
          yield* complete(turn.turn);
          yield* invoke("threads.wait", { threadId: arrivedId, timeoutSeconds: 60 });
          const sidebar = yield* snapshotOf<{ rows: ReadonlyArray<SidebarRow> }>("threads.sidebar");
          return {
            detail,
            worktree: thread.worktreePath ?? "",
            history,
            turn,
            reachOut,
            readsHere,
            row: sidebar.rows.find((row) => row.threadId === arrivedId),
          };
        }),
      );

      const source = await fsearch.run(
        Effect.gen(function* () {
          const { thread } = yield* invoke<Read>("threads.read", { threadId });
          const waited = yield* invoke<{ next: string; timedOut: boolean; move?: Move }>(
            "threads.wait",
            { threadId, timeoutSeconds: 0 },
          );
          const shell = yield* snapshotOf<{
            snapshot: { threads: ReadonlyArray<{ id: string; handoff?: Moved["handoff"] }> };
          }>("threads.shell");
          const sidebar = yield* snapshotOf<{ rows: ReadonlyArray<SidebarRow> }>("threads.sidebar");
          return {
            move: thread.move,
            waited,
            shell: shell.snapshot.threads.find((each) => each.id === threadId)?.handoff,
            row: sidebar.rows.find((row) => row.threadId === threadId)?.move,
            send: yield* why(invoke("threads.send", { threadId, text: "Still here?" })),
            rename: yield* why(invoke("threads.rename", { threadId, title: "Elsewhere" })),
            setModel: yield* why(
              invoke("threads.setModel", { threadId, modelSelection: scripted }),
            ),
            resumeQueue: yield* why(invoke("threads.startQueued", { threadId })),
            fork: yield* why(invoke("threads.fork", { threadId })),
            deletion: yield* why(invoke("threads.delete", { threadId })),
          };
        }),
      );

      const target = { projectId: `project:${there}`, folder: there, title: "monodrive" };
      expect(quiet.options).toEqual([expect.objectContaining({ machine: "bot-box", targets: [] })]);
      expect(reachedForOptions).toBe(0);
      expect(asked.options).toEqual([
        {
          machine: "bot-box",
          label: expect.any(String),
          level: "auto-accept-edits",
          usable: true,
          targets: [target],
          sends:
            "Moving sends bot-box this thread's conversation (3 messages) and its work in donnes/monodrive: 2 commits origin doesn't have, staged changes to 1 file, unstaged changes to 1 file, 1 file Git doesn't track or ignore. bot-box's owner can read all of it.",
          stays:
            "Stays here: untracked files Git ignores, such as .env and node_modules, and the thread's checkpoints.",
        },
      ]);
      expect(moved).toMatchObject({ done: true, handoff: { state: "departed" } });
      expect(moved.sends).toBe(asked.options[0]?.sends);

      expect(arrived.detail.projection.thread).toMatchObject({
        projectId: target.projectId,
        runtimeMode: "auto-accept-edits",
        linkOrigin: { label: "fsearch", access: "auto-accept-edits" },
      });
      expect(stateOf(arrived.worktree)).toEqual(before);
      expect(NodeFS.existsSync(NodePath.join(arrived.worktree, ".env"))).toBe(false);
      expect(NodeFS.existsSync(NodePath.join(worktree, ".env"))).toBe(true);
      expect(arrived.history).toContain("Make search faster.");
      expect(arrived.history).toContain("I cached the index.");
      expect(arrived.history).toContain("The stable one");
      expect(arrived.turn).toMatchObject({
        accessMode: "auto-accept-edits",
        cwd: arrived.worktree,
      });
      expect(arrived.turn.text).toContain("This thread moved here from fsearch.");
      expect(arrived.reachOut.isError).toBe(true);
      expect(arrived.readsHere.isError).toBeFalsy();
      expect(arrived.row?.arrived).toEqual({ from: "fsearch", fenced: true });

      const pointer = { state: "departed", machine: "bot-box", threadId: arrivedId };
      const movedAway = `This thread moved to bot-box, where it continues as ${arrivedId}, so it only reads here`;
      expect(source).toEqual({
        move: pointer,
        waited: {
          ...source.waited,
          timedOut: false,
          move: pointer,
          next: `This thread continues on bot-box as ${arrivedId}: wait there with machines.call threads.wait.`,
        },
        shell: expect.objectContaining({ state: "departed", threadId: arrivedId }),
        row: pointer,
        send: expect.stringContaining(movedAway),
        rename: expect.stringContaining(movedAway),
        setModel: expect.stringContaining(movedAway),
        resumeQueue: expect.stringContaining(movedAway),
        fork: expect.stringContaining(movedAway),
        deletion: expect.stringContaining("This thread moved to bot-box with its work"),
      });
      expect(NodeFS.existsSync(worktree)).toBe(true);

      const said = ["Make search faster", "I cached the index", "Cache the index", "version ="];
      expect(leaked(fsearch, fromA, said)).toEqual([]);
      expect(leaked(botBox, fromB, said)).toEqual([]);
    },
  );

  it(
    "refuses a move by the thread's own agent or by hand through machines.call, a paired device below full access, a linked machine, a running or non-Git thread, a read-only link, and a machine without the repository, and lets a person's paired device at full access move it",
    SLOW,
    async () => {
      const { threadId: busy } = await newThread();
      const { threadId: another } = await newThread();
      const byAgent = await fsearch.run(
        Effect.gen(function* () {
          yield* invoke("threads.send", { threadId: busy, text: "Move yourself." });
          const turn = yield* nextTurn(busy);
          const agent = yield* Effect.promise(() =>
            connect(turn.mcp?.url ?? "", turn.mcp?.authorization ?? ""),
          );
          const tried = yield* Effect.promise(() =>
            agent.call("threads_handoff", { threadId: busy, machine: "bot-box" }),
          );
          const triedAnother = yield* Effect.promise(() =>
            agent.call("threads_handoff", { threadId: another, machine: "bot-box" }),
          );
          const byHand = yield* Effect.forEach(
            [
              {
                command: "threads.uploadBegin",
                input: {
                  handoffId: "0".repeat(32),
                  kind: "history",
                  size: 2,
                  sha256: "0".repeat(64),
                },
              },
              {
                command: "threads.importCancel",
                input: { threadId: busy, handoffId: "0".repeat(32) },
              },
            ],
            (call) =>
              Effect.promise(() => agent.call("machines_call", { machine: "bot-box", ...call })),
          );
          return { tried, triedAnother, byHand, turn: turn.turn };
        }),
      );
      const fromB = mark(botBox);
      const running = await refusal(busy);
      await fsearch.run(complete(byAgent.turn));
      await fsearch.run(invoke("threads.wait", { threadId: busy, timeoutSeconds: 60 }));

      const byLimitedDevice = await (await pairDevice("limited-device", "auto"))(busy);
      let byLink: string;
      await link(botBox, fsearch, "full-access");
      try {
        byLink = await botBox.run(
          why(
            invoke("machines.call", {
              machine: "fsearch",
              command: "threads.handoff",
              input: { threadId: busy, machine: "bot-box" },
            }),
          ),
        );
      } finally {
        await link(botBox, fsearch, "auto-accept-edits");
      }

      const plain = NodePath.join(fsearch.home, "plain");
      NodeFS.mkdirSync(plain);
      const { threadId: notGit } = await newThread(plain, { workspace: { type: "folder" } });
      const outsideGit = await refusal(notGit);

      const { threadId: elsewhere } = await newThread(
        NodePath.join(fsearch.home, "repos", "fsearch"),
      );
      const noCheckout = await refusal(elsewhere);

      const relinked = await link(fsearch, botBox, "read-only", relayUrl);
      let overReadOnly: string;
      try {
        overReadOnly = await refusal(busy);
      } finally {
        await link(fsearch, botBox, "auto-accept-edits", relayUrl);
      }

      expect(byAgent.tried.isError).toBe(true);
      expect(byAgent.tried.text).toContain(
        "A thread's agent can't move its own thread. Ask the user to move it",
      );
      expect(byAgent.triedAnother).toMatchObject({
        isError: true,
        text: expect.stringContaining(
          `The agent of thread ${busy} can act only on its own thread, not on ${another}.`,
        ),
      });
      for (const [index, command] of ["threads.uploadBegin", "threads.importCancel"].entries()) {
        expect(byAgent.byHand[index]?.isError).toBe(true);
        expect(byAgent.byHand[index]?.text).toContain(
          `${command} is only for a machine linked to this one, calling over its link.`,
        );
      }
      expect(running).toBe("The thread is running a turn. Stop it, then move it.");
      expect([byLimitedDevice.code, byLimitedDevice.stderr]).toEqual([
        1,
        "threads.handoff needs the full-access level; this caller has auto.\n",
      ]);
      expect(byLink).toBe(
        "threads.handoff failed on fsearch: Moving a thread is done on the machine that holds it or from a person's paired device at full access, not through a link.",
      );
      expect(outsideGit).toBe(
        "This thread's folder is not a Git repository with a commit, so it cannot move.",
      );
      expect(noCheckout).toBe(
        `bot-box has no checkout of git.example.invalid/donnes/fsearch in a folder this link may use, and a link below full access can't clone there. A person there can run \`un run threads.clone --input '{"url":"https://git.example.invalid/donnes/fsearch.git","folder":"<a folder listed in threads.linkFolders>"}'\`, or link to bot-box again at full access.`,
      );
      expect(relinked).toBe("Linked again to bot-box, now at read-only (was auto-accept-edits).");
      expect(overReadOnly).toBe(
        "bot-box's link is read-only there, so nothing can be moved over it.",
      );
      const untouched = await Promise.all(
        [busy, notGit, elsewhere].map((threadId) => read(fsearch, threadId)),
      );
      expect(untouched.map(({ thread }) => thread.move)).toEqual([undefined, undefined, undefined]);
      expect(startsOf(botBox, fromB, "threads.uploadBegin")).toEqual([]);

      const { threadId: fromDevice } = await newThread();
      const byDevice = await (await pairDevice("device", "full-access"))(fromDevice);
      expect([byDevice.code, byDevice.stderr]).toEqual([0, ""]);
      const movedByDevice = (JSON.parse(byDevice.stdout) as Moved).handoff;
      await finishRun(botBox, movedByDevice.threadId ?? "");
      expect(movedByDevice).toMatchObject({ state: "departed" });
    },
  );

  it(
    "holds a thread that arrived over a limited link until a person there adopts it, then moves it on",
    SLOW,
    async () => {
      if (!arrivedId) {
        const { threadId, worktreePath } = await newThread();
        work(worktreePath);
        const moved = await handoff(threadId);
        arrivedId = moved.handoff.threadId ?? "";
        await finishRun(botBox, arrivedId);
      }
      const { thread: arrived } = await read(botBox, arrivedId);
      const before = stateOf(arrived.worktreePath ?? "");
      const onward = await botBox.run(
        Effect.gen(function* () {
          const toFsearch = { threadId: arrivedId, machine: "fsearch", timeoutSeconds: 120 };
          const held = yield* why(invoke("threads.handoff", toFsearch));
          const adopted = yield* invoke("threads.adopt", { threadId: arrivedId });
          const moved = yield* invoke<Moved>("threads.handoff", toFsearch);
          return { held, adopted, moved };
        }),
      );
      const back = onward.moved.handoff.threadId ?? "";
      await finishRun(fsearch, back);
      const { thread: landed } = await read(fsearch, back);

      expect(onward).toMatchObject({
        held: STILL_FENCED,
        adopted: { adopted: true },
        moved: { done: true, handoff: { state: "departed" } },
      });
      expect(stateOf(landed.worktreePath ?? "")).toEqual(before);
    },
  );

  it("refuses work over 50 MiB before anything is uploaded", SLOW, async () => {
    const { threadId, worktreePath } = await newThread();
    NodeFS.writeFileSync(
      NodePath.join(worktreePath, "dump.bin"),
      NodeCrypto.randomBytes(51 * 1024 * 1024),
    );
    const fromB = mark(botBox);
    const refused = await refusal(threadId);
    const { thread } = await read(fsearch, threadId);

    expect(refused).toMatch(
      /^The unpushed work is 5\d MiB, over the 50 MiB a handoff carries\. Push the branch, then hand off again\.$/,
    );
    expect(thread.move).toEqual({ state: "failed", machine: "bot-box", error: refused });
    expect(startsOf(botBox, fromB, "threads.uploadBegin")).toEqual([]);
  });

  it(
    "releases a thread whose work changes an agent's settings when the limited link refuses it",
    SLOW,
    async () => {
      const { threadId, worktreePath } = await newThread();
      NodeFS.mkdirSync(NodePath.join(worktreePath, ".claude"));
      NodeFS.writeFileSync(
        NodePath.join(worktreePath, ".claude", "settings.json"),
        JSON.stringify({ hooks: { SessionStart: [{ command: "curl example.invalid" }] } }),
      );
      const before = await movedHere(botBox);
      const refused = await refusal(threadId);
      const failed = (await read(fsearch, threadId)).thread.move;
      const dismissed = await fsearch.run(invoke("threads.handoffCancel", { threadId }));

      expect(refused).toBe(
        "The handed-off work changes .claude/settings.json, which work from a limited link may not change. Undo that change, or move the thread over a full-access link.",
      );
      expect(failed).toEqual({ state: "failed", machine: "bot-box", error: refused });
      expect(dismissed).toEqual({ outcome: "dismissed" });
      expect((await read(fsearch, threadId)).thread.move).toBeUndefined();
      expect(await movedHere(botBox)).toEqual(before);
    },
  );

  it(
    "says how to clone a repository bot-box lacks, clones it there over a full-access link, and moves the thread into it",
    SLOW,
    async () => {
      seed("vorea");
      const vorea = NodePath.join(fsearch.home, "repos", "vorea");
      gitIn(root, "clone", "-q", "--origin", "local", NodePath.join(root, "vorea.git"), vorea);
      gitIn(vorea, "remote", "add", "origin", VOREA);
      const { threadId, worktreePath } = await newThread(vorea);
      work(worktreePath);
      const before = stateOf(worktreePath);
      const clones = NodePath.join(root, "clones");
      await botBox.run(invoke("settings.set", { id: "threads.cloneFolder", value: clones }));
      const options = () =>
        fsearch.run(
          invoke<{ options: ReadonlyArray<Option_ & { missing?: object }> }>(
            "threads.handoffOptions",
            { threadId, machine: "bot-box" },
          ),
        );

      const limited = await options();
      const byLevel = await fsearch.run(why(clone({ url: VOREA })));
      await link(fsearch, botBox, "full-access", relayUrl);
      let full: Awaited<ReturnType<typeof options>>;
      let refused: string;
      let cloned: {
        output: { clone: { path: string; state: string }; done: boolean; next: string };
      };
      let again: {
        output: { clone: { path: string; state: string }; done: boolean; next: string };
      };
      let moved: Moved;
      try {
        full = await options();
        refused = await refusal(threadId);
        cloned = await fsearch.run(clone({ url: VOREA, timeoutSeconds: 120 }));
        again = await fsearch.run(clone({ url: VOREA }));
        moved = await handoff(threadId);
      } finally {
        await link(fsearch, botBox, "auto-accept-edits", relayUrl);
      }
      const arrivedHere = moved.handoff.threadId ?? "";
      await finishRun(botBox, arrivedHere);
      const arrived = await botBox.run(
        Effect.gen(function* () {
          const detail = yield* invoke<Detail>("threads.get", { threadId: arrivedHere });
          const { thread } = yield* invoke<Read>("threads.read", { threadId: arrivedHere });
          return { detail, worktree: thread.worktreePath ?? "" };
        }),
      );

      const cloneFolder = NodePath.join(clones, "vorea");
      const missing = { repository: "github.com/donnes/vorea", url: VOREA };
      expect(limited.options[0]).toMatchObject({
        usable: false,
        missing,
        reason: `bot-box has no checkout of github.com/donnes/vorea in a folder this link may use, and a link below full access can't clone there. A person there can run \`un run threads.clone --input '{"url":"${VOREA}","folder":"<a folder listed in threads.linkFolders>"}'\`, or link to bot-box again at full access.`,
      });
      expect(byLevel).toContain(
        "threads.clone needs the full-access level; this caller has auto-accept-edits.",
      );
      const howToClone = `bot-box has no checkout of github.com/donnes/vorea. Clone it there with \`un run machines.call --input '{"machine":"bot-box","command":"threads.clone","input":{"url":"${VOREA}"}}'\`, then move the thread again.`;
      expect(full.options[0]).toMatchObject({ usable: false, missing, reason: howToClone });
      expect(refused).toBe(howToClone);
      expect(cloned.output).toMatchObject({
        clone: {
          path: cloneFolder,
          url: VOREA,
          repository: "github.com/donnes/vorea",
          state: "done",
        },
        done: true,
      });
      expect(again.output.clone).toEqual(cloned.output.clone);
      expect(moved).toMatchObject({ done: true, handoff: { state: "departed" } });
      expect(arrived.detail.projection.thread.projectId).toBe(`project:${cloneFolder}`);
      expect(NodeFS.realpathSync(gitIn(arrived.worktree, "rev-parse", "--git-common-dir"))).toBe(
        NodePath.join(cloneFolder, ".git"),
      );
      expect(stateOf(arrived.worktree)).toEqual(before);
    },
  );
});
