import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { DatabaseSync } from "node:sqlite";

import * as KernelClient from "@unblock/client";
import type { AccessLevel } from "@unblock/contracts/caller";
import type { ExtensionStatus } from "@unblock/contracts/extension";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";

import * as Identity from "../src/identity.ts";
import * as Remote from "../src/remote.ts";
import { connect } from "./http-mcp.ts";
import { gitIn, invoke, repository, scripted, start, why } from "./scripted-kernel.ts";

const SLOW = { timeout: 120_000 };

let kernel: Awaited<ReturnType<typeof start>>;
let gitConfigFolder: string | undefined;
const repos = () => NodePath.join(kernel.home, "repos");
let repoCount = 0;
/** A repository of its own for each case, so one case's worktrees and branches never meet another's. */
const freshRepo = () => {
  repoCount += 1;
  return repository(NodePath.join(repos(), `vorea-${repoCount}`));
};

interface Turn {
  readonly turn: number;
  readonly threadId: string;
  readonly runId: string;
  readonly text: string;
  readonly instanceId: string;
  readonly model: string;
  readonly cwd: string | null;
  readonly forkedFrom: string | null;
  readonly mcp?: { readonly url: string; readonly authorization: string };
}
interface Created {
  readonly threadId: string;
  readonly worktreePath: string | null;
  readonly branch: string | null;
  readonly agentFolder: string;
}
interface Forked extends Created {
  readonly forkOf: { readonly threadId: string; readonly runId: string };
  readonly files?: string;
  readonly next: string;
}
interface Listed {
  readonly threads: ReadonlyArray<{
    readonly threadId: string;
    readonly forkOf?: { readonly threadId: string; readonly runId: string | null };
  }>;
}
interface Read {
  readonly thread: {
    readonly providerInstanceId: string;
    readonly forkOf?: { readonly threadId: string; readonly runId: string | null };
  };
  readonly items: ReadonlyArray<{ readonly text?: string }>;
}

/**
 * Each worktree and branch the kernel's stored events give the thread, in order: every stream,
 * projection and restart is built from them.
 */
const workspacesRecorded = (threadId: string) => {
  const database = new DatabaseSync(
    NodePath.join(kernel.home, "spaces/default/data/threads/userdata/statev2.sqlite"),
  );
  try {
    return database
      .prepare(
        `SELECT json_extract(payload_json, '$.worktreePath') AS worktreePath,
                json_extract(payload_json, '$.branch') AS branch
         FROM orchestration_events
         WHERE stream_id = ? AND json_type(payload_json, '$.worktreePath') IS NOT NULL
         ORDER BY sequence`,
      )
      .all(threadId)
      .map(({ worktreePath, branch }) => ({ worktreePath, branch }));
  } finally {
    database.close();
  }
};

const nextTurn = (threadId: string) => invoke<Turn>("scripted.next-turn", { threadId });
const answer = (turn: number, text: string) =>
  invoke("scripted.text", { turn, itemId: `answer-${turn}`, text, completed: true }).pipe(
    Effect.andThen(invoke("scripted.complete", { turn })),
  );
const send = (threadId: string, text: string) => invoke("threads.send", { threadId, text });
const wait = (threadId: string) =>
  invoke<{ status: string }>("threads.wait", { threadId, timeoutSeconds: 60 });
const create = (folder: string, accessMode = "full-access") =>
  invoke<Created>("threads.create", { folder, modelSelection: scripted, accessMode });
const read = (threadId: string) => invoke<Read>("threads.read", { threadId, limit: 50 });
const textsOf = (got: Read) =>
  got.items.flatMap((item) => (item.text === undefined ? [] : [item.text]));

interface StreamItem {
  readonly kind: string;
  readonly projection?: {
    readonly checkpoints?: ReadonlyArray<{ appRunOrdinal: number | null; status: string }>;
  };
  readonly event?: {
    readonly type: string;
    readonly payload: { appRunOrdinal?: number | null; status?: string };
  };
}

/** Waits until the checkpoint after the thread's `ordinal`th run is ready, as the snapshot or an event says. */
const checkpointed = (threadId: string, ordinal: number) =>
  Effect.gen(function* () {
    const client = yield* KernelClient.KernelClient;
    yield* client["stream.subscribe"]({ id: "threads.thread", input: { threadId } }).pipe(
      Stream.filter(({ item }) => {
        // `threads.thread` declares this item's Schema.
        const { kind, projection, event } = item as StreamItem;
        return kind === "snapshot"
          ? (projection?.checkpoints ?? []).some(
              (checkpoint) => checkpoint.appRunOrdinal === ordinal && checkpoint.status === "ready",
            )
          : event?.type === "checkpoint.captured" &&
              event.payload.appRunOrdinal === ordinal &&
              event.payload.status === "ready";
      }),
      Stream.runHead,
    );
  });

/** A thread with `turns` answered runs, each checkpointed, and what each run was. */
const threadWith = (folder: string, turns: ReadonlyArray<readonly [string, string]>) =>
  Effect.gen(function* () {
    const created = yield* create(folder);
    const runs: Array<string> = [];
    for (const [index, [message, reply]] of turns.entries()) {
      yield* send(created.threadId, message);
      const turn = yield* nextTurn(created.threadId);
      yield* answer(turn.turn, reply);
      yield* wait(created.threadId);
      yield* checkpointed(created.threadId, index + 1);
      runs.push(turn.runId);
    }
    return { ...created, runs };
  });

const agentOf = (turn: Turn) =>
  Effect.promise(async () => {
    const session = await connect(turn.mcp?.url ?? "", turn.mcp?.authorization ?? "");
    return {
      call: (name: string, input: object) => Effect.promise(() => session.call(name, input)),
    };
  });

const waitForActive = (ids: ReadonlyArray<string>) =>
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
      Stream.filter((all) => ids.every((id) => all.get(id)?.state === "active")),
      Stream.runHead,
    );
  });

/** A link at `level` redeemed over the channel; what it runs comes from that link, as `name`. */
const linkAs = (url: string, name: string, level: AccessLevel) =>
  Effect.gen(function* () {
    const { code } = yield* invoke<{ code: string }>("machines.pair", { kind: "link", level });
    const key = yield* Effect.orDie(
      Identity.load(NodePath.join(kernel.home, "links", `${name}.key`)),
    );
    const linked = yield* Effect.orDie(
      Remote.connect({
        url,
        key,
        pin: { _tag: "Code", fingerprint: code.split("-")[1] ?? "" },
        open: { _tag: "Redeem", code, name },
      }),
    );
    const client = Context.get(linked.client, KernelClient.KernelClient);
    const call = <A>(id: string, input: object) =>
      // The command's output Schema decided this shape on the kernel's side.
      client["command.invoke"]({ id, input }) as Effect.Effect<
        A,
        Effect.Error<ReturnType<(typeof client)["command.invoke"]>>
      >;
    return { id: key.id, call };
  });

/** The link a thread's work came through, as its record says; null for local work. */
const originOf = (threadId: string) =>
  Effect.map(
    invoke<{
      projection: { thread: { linkOrigin?: { sessionId: string } | null } };
    }>("threads.get", { threadId }),
    (got) => got.projection.thread.linkOrigin?.sessionId ?? null,
  );

const exists = (path: string) => NodeFS.existsSync(path);
const branchesOf = (repo: string) => gitIn(repo, "branch", "--format=%(refname:short)");

beforeAll(async () => {
  const scratch = NodePath.join(import.meta.dirname, "..", "..", "..", ".scratch", "tmp");
  NodeFS.mkdirSync(scratch, { recursive: true });
  gitConfigFolder = NodeFS.mkdtempSync(NodePath.join(scratch, "fork-git-"));
  const allowingLocalSubmodules = NodePath.join(gitConfigFolder, "gitconfig");
  NodeFS.writeFileSync(
    allowingLocalSubmodules,
    `[include]\n\tpath = ${process.env.GIT_CONFIG_GLOBAL}\n[protocol "file"]\n\tallow = always\n`,
  );
  kernel = await start("fork-", { GIT_CONFIG_GLOBAL: allowingLocalSubmodules });
  NodeFS.mkdirSync(repos(), { recursive: true });
}, SLOW.timeout);

afterAll(async () => {
  await kernel?.stop();
  if (gitConfigFolder !== undefined) NodeFS.rmSync(gitConfigFolder, { recursive: true });
});

describe("forks", () => {
  it(
    "continues a thread's conversation from the run it forked, in a worktree of its own with that run's files, while the thread goes on",
    SLOW,
    async () => {
      const repo = freshRepo();
      const result = await kernel.run(
        Effect.gen(function* () {
          const parent = yield* create(repo);
          yield* send(parent.threadId, "Remember the marker monodrive-17");
          const first = yield* nextTurn(parent.threadId);
          NodeFS.writeFileSync(NodePath.join(parent.agentFolder, "notes.txt"), "first\n");
          yield* answer(first.turn, "Stored monodrive-17.");
          yield* wait(parent.threadId);
          yield* checkpointed(parent.threadId, 1);
          yield* send(parent.threadId, "Now write later.txt");
          const second = yield* nextTurn(parent.threadId);
          NodeFS.writeFileSync(NodePath.join(parent.agentFolder, "later.txt"), "second\n");
          yield* answer(second.turn, "Wrote later.txt.");
          yield* wait(parent.threadId);
          yield* checkpointed(parent.threadId, 2);

          const fork = yield* invoke<Forked>("threads.fork", {
            threadId: parent.threadId,
            runId: first.runId,
          });
          const forkRead = yield* read(fork.threadId);
          yield* send(fork.threadId, "What was the marker?");
          const forkTurn = yield* nextTurn(fork.threadId);
          yield* answer(forkTurn.turn, "It was monodrive-17.");
          yield* send(parent.threadId, "Carry on");
          const parentTurn = yield* nextTurn(parent.threadId);
          yield* answer(parentTurn.turn, "Carried on.");
          yield* wait(fork.threadId);
          yield* wait(parent.threadId);
          const forks = yield* invoke<Listed>("threads.list", { forksOf: parent.threadId });
          return {
            fork: {
              forkOf: fork.forkOf,
              files: fork.files,
              ownWorktree: fork.worktreePath !== null && fork.worktreePath !== parent.worktreePath,
              ownBranch: fork.branch !== null && fork.branch !== parent.branch,
              notes: NodeFS.readFileSync(NodePath.join(fork.agentFolder, "notes.txt"), "utf8"),
              later: exists(NodePath.join(fork.agentFolder, "later.txt")),
            },
            forkRead: {
              forkOf: forkRead.thread.forkOf,
              inherited: textsOf(forkRead),
            },
            forkTurn: {
              forkedFrom: forkTurn.forkedFrom,
              cwd: forkTurn.cwd === fork.agentFolder,
              instanceId: forkTurn.instanceId,
            },
            parentTurn: {
              cwd: parentTurn.cwd === parent.agentFolder,
              forkedFrom: parentTurn.forkedFrom,
            },
            parentFiles: exists(NodePath.join(parent.agentFolder, "later.txt")),
            listed: forks.threads.map((thread) => thread.threadId === fork.threadId),
            parentForkOf: (yield* read(parent.threadId)).thread.forkOf ?? null,
          };
        }),
      );

      expect(result).toEqual({
        fork: {
          forkOf: { threadId: expect.any(String), runId: expect.any(String) },
          files: "checkpoint",
          ownWorktree: true,
          ownBranch: true,
          notes: "first\n",
          later: false,
        },
        forkRead: {
          forkOf: result.fork.forkOf,
          inherited: expect.arrayContaining([
            "Remember the marker monodrive-17",
            "Stored monodrive-17.",
          ]),
        },
        forkTurn: {
          forkedFrom: expect.any(String),
          cwd: true,
          instanceId: "scripted",
        },
        parentTurn: { cwd: true, forkedFrom: null },
        parentFiles: true,
        listed: [true],
        parentForkOf: null,
      });
      expect(result.forkRead.inherited).not.toContain("Wrote later.txt.");
    },
  );

  it(
    "records a fork in its own worktree from its first event, so nothing ever sees it in its source's",
    SLOW,
    async () => {
      const repo = freshRepo();
      const result = await kernel.run(
        Effect.gen(function* () {
          const parent = yield* threadWith(repo, [["Start", "Started."]]);
          const fork = yield* invoke<Forked>("threads.fork", { threadId: parent.threadId });
          return {
            fork: { worktreePath: fork.worktreePath, branch: fork.branch },
            recorded: workspacesRecorded(fork.threadId),
          };
        }),
      );

      expect(result.recorded).toEqual([result.fork]);
    },
  );

  it("forks from a run's checkpoint when the thread's own worktree is gone", SLOW, async () => {
    const repo = freshRepo();
    const result = await kernel.run(
      Effect.gen(function* () {
        const parent = yield* create(repo);
        yield* send(parent.threadId, "Write the notes");
        const turn = yield* nextTurn(parent.threadId);
        NodeFS.writeFileSync(NodePath.join(parent.agentFolder, "notes.txt"), "kept\n");
        yield* answer(turn.turn, "Wrote them.");
        yield* wait(parent.threadId);
        yield* checkpointed(parent.threadId, 1);
        NodeFS.rmSync(parent.worktreePath ?? "", { recursive: true, force: true });
        const fork = yield* invoke<Forked>("threads.fork", { threadId: parent.threadId });
        return {
          files: fork.files,
          notes: NodeFS.readFileSync(NodePath.join(fork.agentFolder, "notes.txt"), "utf8"),
        };
      }),
    );

    expect(result).toEqual({ files: "checkpoint", notes: "kept\n" });
  });

  it(
    "forks from the thread's last commit, without the run's files, when the run's checkpoint is gone",
    SLOW,
    async () => {
      const repo = freshRepo();
      const result = await kernel.run(
        Effect.gen(function* () {
          const parent = yield* create(repo);
          yield* send(parent.threadId, "Write the notes");
          const turn = yield* nextTurn(parent.threadId);
          NodeFS.writeFileSync(NodePath.join(parent.agentFolder, "notes.txt"), "lost\n");
          yield* answer(turn.turn, "Wrote them.");
          yield* wait(parent.threadId);
          yield* checkpointed(parent.threadId, 1);
          const checkpoints = gitIn(repo, "for-each-ref", "--format=%(refname)")
            .split("\n")
            .filter((ref) => ref.includes("/ordinal/"));
          for (const ref of checkpoints) gitIn(repo, "update-ref", "-d", ref);
          const fork = yield* invoke<Forked>("threads.fork", { threadId: parent.threadId });
          return {
            removed: checkpoints.length > 0,
            files: fork.files,
            notes: exists(NodePath.join(fork.agentFolder, "notes.txt")),
            readme: exists(NodePath.join(fork.agentFolder, "README.md")),
          };
        }),
      );

      expect(result).toEqual({ removed: true, files: "head", notes: false, readme: true });
    },
  );

  it(
    "checks out a fork's submodules as threads.worktreeSubmodules asks when it forks",
    SLOW,
    async () => {
      const library = freshRepo();
      const upstream = freshRepo();
      gitIn(upstream, "-c", "protocol.file.allow=always", "submodule", "add", "-q", library, "lib");
      gitIn(upstream, "commit", "-q", "-m", "a submodule");
      const repo = NodePath.join(repos(), `bot-box-${repoCount}`);
      gitIn(repos(), "clone", "-q", upstream, repo);
      const result = await kernel.run(
        Effect.gen(function* () {
          const parent = yield* threadWith(repo, [["Start", "Started."]]);
          yield* invoke("settings.set", { id: "threads.worktreeSubmodules", value: "top-level" });
          const fork = yield* invoke<Forked & { submodules: { status: string } | null }>(
            "threads.fork",
            { threadId: parent.threadId },
          ).pipe(
            Effect.ensuring(
              invoke("settings.reset", { id: "threads.worktreeSubmodules" }).pipe(Effect.orDie),
            ),
          );
          return {
            files: fork.files,
            submodules: fork.submodules?.status,
            lib: exists(NodePath.join(fork.agentFolder, "lib", "README.md")),
          };
        }),
      );

      expect(result).toEqual({ files: "checkpoint", submodules: "initialized", lib: true });
    },
  );

  it(
    "merges a fork back as context for its parent's next turn, refused with nothing to fork or merge, while the parent runs or for a thread that is no fork",
    SLOW,
    async () => {
      const repo = freshRepo();
      const result = await kernel.run(
        Effect.gen(function* () {
          const empty = yield* create(repo);
          const nothingToFork = yield* why(invoke("threads.fork", { threadId: empty.threadId }));
          const parent = yield* threadWith(repo, [["Plan the release", "Planned."]]);
          const fork = yield* invoke<Forked>("threads.fork", { threadId: parent.threadId });
          const nothingToMerge = yield* why(
            invoke("threads.mergeBack", { threadId: fork.threadId }),
          );
          yield* send(fork.threadId, "Try the risky approach");
          const forkTurn = yield* nextTurn(fork.threadId);
          yield* answer(forkTurn.turn, "The risky approach works: use fsearch-cache.");
          yield* wait(fork.threadId);
          yield* checkpointed(fork.threadId, 1);

          yield* send(parent.threadId, "Keep going");
          const busy = yield* nextTurn(parent.threadId);
          const whileRunning = yield* why(invoke("threads.mergeBack", { threadId: fork.threadId }));
          yield* answer(busy.turn, "Kept going.");
          yield* wait(parent.threadId);
          yield* checkpointed(parent.threadId, 2);

          const notAFork = yield* why(invoke("threads.mergeBack", { threadId: parent.threadId }));
          const merged = yield* invoke<{ parentThreadId: string; next: string }>(
            "threads.mergeBack",
            { threadId: fork.threadId },
          );
          yield* send(parent.threadId, "What did the fork find?");
          const after = yield* nextTurn(parent.threadId);
          yield* answer(after.turn, "It found fsearch-cache.");
          yield* wait(parent.threadId);
          return {
            nothingToFork,
            nothingToMerge,
            whileRunning,
            notAFork,
            merged: merged.parentThreadId === parent.threadId,
            next: merged.next,
            carriesFork: after.text.includes("use fsearch-cache"),
            askedFor: after.text.includes("What did the fork find?"),
            forkFilesStay: exists(NodePath.join(parent.agentFolder, "fsearch-cache")),
          };
        }),
      );

      expect(result).toEqual({
        nothingToFork: expect.stringContaining("Wait for its first reply, then fork it."),
        nothingToMerge: expect.stringContaining(
          "Send it a message and wait for the reply, then merge it back.",
        ),
        whileRunning: expect.stringContaining(
          "Wait for it to finish, or stop it and clear its queue, then merge back.",
        ),
        notAFork: expect.stringContaining("isn't a fork"),
        merged: true,
        next: expect.stringContaining("send it a message with threads.send"),
        carriesFork: true,
        askedFor: true,
        forkFilesStay: false,
      });
    },
  );

  it(
    "lets a thread's agent fork its own thread from its last completed run, and never another thread",
    SLOW,
    async () => {
      const repo = freshRepo();
      const result = await kernel.run(
        Effect.gen(function* () {
          const own = yield* threadWith(repo, [["Draft the notes", "Drafted."]]);
          const other = yield* create(repo);
          yield* send(own.threadId, "Fork yourself");
          const turn = yield* nextTurn(own.threadId);
          const agent = yield* agentOf(turn);
          const forked = yield* agent.call("threads_fork", { threadId: own.threadId });
          const refused = yield* agent.call("threads_fork", { threadId: other.threadId });
          yield* answer(turn.turn, "Forked.");
          yield* wait(own.threadId);
          const fork = JSON.parse(forked.text) as Forked;
          return {
            forked: forked.isError === true ? forked.text : fork.forkOf,
            refused: refused.isError === true ? refused.text : "allowed",
          };
        }),
      );

      expect(result.forked).toEqual({ threadId: expect.any(String), runId: expect.any(String) });
      expect(result.refused).toContain("can act only on its own thread");
    },
  );

  it(
    "refuses a fork's own agent merging it back into a parent that runs at a higher access mode",
    SLOW,
    async () => {
      const repo = freshRepo();
      const result = await kernel.run(
        Effect.gen(function* () {
          const parent = yield* threadWith(repo, [["Plan it", "Planned."]]);
          const fork = yield* invoke<Forked>("threads.fork", { threadId: parent.threadId });
          yield* invoke("threads.setAccessMode", {
            threadId: fork.threadId,
            accessMode: "auto-accept-edits",
          });
          yield* send(fork.threadId, "Merge yourself back");
          const turn = yield* nextTurn(fork.threadId);
          const agent = yield* agentOf(turn);
          const refused = yield* agent.call("threads_mergeBack", { threadId: fork.threadId });
          yield* answer(turn.turn, "Tried.");
          yield* wait(fork.threadId);
          return refused.isError === true ? refused.text : "allowed";
        }),
      );

      expect(result).toContain("runs at full-access, so merging a fork into it");
    },
  );

  it(
    "deletes a fork with its own worktree and branch, and a parent with forks leaves each fork its own",
    SLOW,
    async () => {
      const repo = freshRepo();
      const result = await kernel.run(
        Effect.gen(function* () {
          const parent = yield* threadWith(repo, [["Start", "Started."]]);
          const kept = yield* invoke<Forked>("threads.fork", { threadId: parent.threadId });
          const gone = yield* invoke<Forked>("threads.fork", { threadId: parent.threadId });
          const goneDeleted = yield* invoke<{ worktree: { removed: boolean } | null }>(
            "threads.delete",
            { threadId: gone.threadId },
          );
          const parentDeleted = yield* invoke<{ worktree: { removed: boolean } | null }>(
            "threads.delete",
            { threadId: parent.threadId },
          );
          yield* send(kept.threadId, "Still here?");
          const turn = yield* nextTurn(kept.threadId);
          yield* answer(turn.turn, "Still here.");
          yield* wait(kept.threadId);
          const mergeIntoDeleted = yield* why(
            invoke("threads.mergeBack", { threadId: kept.threadId }),
          );
          return {
            gone: {
              removed: goneDeleted.worktree?.removed,
              folder: exists(gone.worktreePath ?? ""),
              branch: branchesOf(repo)
                .split("\n")
                .includes(gone.branch ?? ""),
            },
            parent: {
              removed: parentDeleted.worktree?.removed,
              folder: exists(parent.worktreePath ?? ""),
            },
            kept: {
              folder: exists(kept.worktreePath ?? ""),
              branch: branchesOf(repo)
                .split("\n")
                .includes(kept.branch ?? ""),
              ranIn: turn.cwd === kept.agentFolder,
              forkOf: (yield* read(kept.threadId)).thread.forkOf?.threadId === parent.threadId,
            },
            mergeIntoDeleted,
          };
        }),
      );

      expect(result).toEqual({
        gone: { removed: true, folder: false, branch: false },
        parent: { removed: true, folder: false },
        kept: { folder: true, branch: true, ranIn: true, forkOf: true },
        mergeIntoDeleted: expect.stringContaining("was deleted"),
      });
    },
  );

  it("refuses forking a delegated task or a step of an extension's run", SLOW, async () => {
    const repo = freshRepo();
    const result = await kernel.run(
      Effect.gen(function* () {
        const step = yield* invoke<Created>("scripted.call", {
          command: "threads.create",
          input: {
            folder: repo,
            modelSelection: scripted,
            accessMode: "auto-accept-edits",
            owner: { extension: "scripted", reference: "release-run" },
          },
          who: "bot",
          level: "auto-accept-edits",
        });
        const parent = yield* create(repo);
        yield* send(parent.threadId, "Delegate the changelog");
        const turn = yield* nextTurn(parent.threadId);
        const agent = yield* agentOf(turn);
        const delegated = JSON.parse(
          (yield* agent.call("threads_delegate", { task: "Write the changelog" })).text,
        ) as { childThreadId: string };
        const refused = {
          step: yield* why(invoke("threads.fork", { threadId: step.threadId })),
          task: yield* why(invoke("threads.fork", { threadId: delegated.childThreadId })),
        };
        const taskTurn = yield* nextTurn(delegated.childThreadId);
        yield* answer(taskTurn.turn, "Written.");
        yield* answer(turn.turn, "Delegated.");
        yield* wait(parent.threadId);
        return refused;
      }),
    );

    expect(result).toEqual({
      step: expect.stringContaining("is a step of scripted's run release-run"),
      task: expect.stringContaining("Fork the thread that delegated it."),
    });
  });

  it(
    "lets work from a link fork or side chat only a thread its link started, which stays that link's, and a full one side chat any",
    SLOW,
    async () => {
      const repo = freshRepo();
      const result = await kernel.run(
        Effect.gen(function* () {
          yield* waitForActive(["machines"]);
          yield* invoke("settings.set", {
            id: "machines.listen",
            value: { enabled: true, host: "127.0.0.1", port: 0 },
          });
          yield* invoke("settings.set", { id: "threads.linkFolders", value: [repos()] });
          const { listen } = yield* invoke<{ listen: { url?: string } }>("machines.status", {});
          const link = yield* linkAs(listen.url ?? "", "fsearch", "auto-accept-edits");
          const local = yield* threadWith(repo, [["Local work", "Done here."]]);
          const linked = yield* link.call<Created>("threads.create", {
            folder: repo,
            modelSelection: scripted,
            accessMode: "auto-accept-edits",
          });
          yield* send(linked.threadId, "Linked work");
          const turn = yield* nextTurn(linked.threadId);
          yield* answer(turn.turn, "Done there.");
          yield* wait(linked.threadId);
          yield* checkpointed(linked.threadId, 1);
          const refused = yield* why(link.call("threads.fork", { threadId: local.threadId }));
          const fork = yield* link.call<Forked>("threads.fork", { threadId: linked.threadId });
          const full = yield* linkAs(listen.url ?? "", "bot-box", "full-access");
          const fullRefused = yield* why(full.call("threads.fork", { threadId: local.threadId }));
          const chatRefused = yield* why(
            link.call("threads.sideChat", { threadId: local.threadId, text: "What is this?" }),
          );
          const chat = yield* link.call<Created>("threads.sideChat", {
            threadId: linked.threadId,
          });
          const fullChat = yield* full.call<Created>("threads.sideChat", {
            threadId: local.threadId,
          });
          yield* invoke("settings.set", { id: "threads.linkFolders", value: [] });
          const unlisted = yield* why(
            link.call("threads.fork", { threadId: linked.threadId }),
          ).pipe(
            Effect.ensuring(
              Effect.ignore(
                invoke("settings.set", { id: "threads.linkFolders", value: [repos()] }),
              ),
            ),
          );
          return {
            refused,
            fullRefused,
            unlisted,
            forkOrigin: (yield* originOf(fork.threadId)) === (yield* originOf(linked.threadId)),
            chatRefused,
            chatOrigin: (yield* originOf(chat.threadId)) === (yield* originOf(linked.threadId)),
            fullChatOrigin: yield* originOf(fullChat.threadId),
            linkedOrigin: (yield* originOf(linked.threadId)) !== null,
          };
        }),
      );

      expect(result).toEqual({
        refused: expect.stringContaining("wasn't started through fsearch's link"),
        fullRefused: expect.stringContaining("wasn't started through bot-box's link"),
        unlisted: expect.stringContaining("doesn't let linked machines start work in"),
        forkOrigin: true,
        chatRefused: expect.stringContaining("wasn't started through fsearch's link"),
        chatOrigin: true,
        fullChatOrigin: null,
        linkedOrigin: true,
      });
    },
  );
});

describe("switching agents", () => {
  it(
    "runs a thread's next turn on another agent that is given the conversation, refused while a run is in progress or for an agent that is off",
    SLOW,
    async () => {
      const repo = freshRepo();
      const other = { instanceId: "scripted-other", model: "other-model" };
      const result = await kernel.run(
        Effect.gen(function* () {
          yield* invoke("scripted.offer-other", { unavailable: "Turn on the other agent first." });
          const { thread, off } = yield* Effect.gen(function* () {
            const started = yield* threadWith(repo, [
              ["Remember bot-box-42", "Stored bot-box-42."],
            ]);
            const unavailable = yield* why(
              invoke("threads.setModel", { threadId: started.threadId, modelSelection: other }),
            );
            return { thread: started, off: unavailable };
          }).pipe(Effect.ensuring(Effect.ignore(invoke("scripted.offer-other", {}))));
          yield* invoke("threads.send", {
            threadId: thread.threadId,
            text: "Set up a task",
            instructions: "Use automations.create.",
          });
          yield* answer((yield* nextTurn(thread.threadId)).turn, "When should it run?");
          yield* wait(thread.threadId);
          yield* invoke("threads.setModel", { threadId: thread.threadId, modelSelection: other });
          const switched = (yield* read(thread.threadId)).thread.providerInstanceId;
          yield* send(thread.threadId, "What did you store?");
          const turn = yield* nextTurn(thread.threadId);
          const back = yield* why(
            invoke("threads.setModel", { threadId: thread.threadId, modelSelection: scripted }),
          );
          yield* answer(turn.turn, "bot-box-42.");
          yield* wait(thread.threadId);
          return {
            off,
            switched,
            turn: {
              instanceId: turn.instanceId,
              model: turn.model,
              knows: turn.text.includes("Stored bot-box-42."),
              told: turn.text.includes("Use automations.create."),
              asked: turn.text.includes("What did you store?"),
            },
            back,
          };
        }),
      );

      expect(result).toEqual({
        off: expect.stringContaining("Turn on the other agent first."),
        switched: "scripted-other",
        turn: {
          instanceId: "scripted-other",
          model: "other-model",
          knows: true,
          told: true,
          asked: true,
        },
        back: expect.stringContaining("has an active turn"),
      });
    },
  );
});
