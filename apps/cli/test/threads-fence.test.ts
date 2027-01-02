import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeReadline from "node:readline";
import * as NodeURL from "node:url";

import * as KernelClient from "@unblock/client";
import type { AccessLevel } from "@unblock/contracts/caller";
import type { ExtensionStatus } from "@unblock/contracts/extension";
import * as NodeSocket from "@effect/platform-node/NodeSocket";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";

import * as Identity from "../src/identity.ts";
import { socketPaths } from "../src/paths.ts";
import * as Remote from "../src/remote.ts";
import "./fake-claude.ts";
import "./fake-codex.ts";
import "./fake-tailscale.ts";
import { connect } from "./http-mcp.ts";
import { runOptions } from "./test-signal.ts";

const REPO = NodeURL.fileURLToPath(new URL("../../../", import.meta.url));
const MAIN = NodePath.join(REPO, "apps/cli/src/main.ts");
const SCRIPTED = NodeURL.fileURLToPath(new URL("./fixtures/scripted", import.meta.url));
const FAKE_MCP = NodeURL.fileURLToPath(new URL("./fixtures/fake-mcp/server.mjs", import.meta.url));
const SLOW = { timeout: 120_000 };

let home: string;
let kernel: NodeChildProcess.ChildProcess;
let url: string;
const extensions = () => NodePath.join(home, "spaces", "default", "extensions");
const folder = () => NodePath.join(home, "project");
const repos = () => NodePath.join(home, "repos");

const startKernel = async () => {
  kernel = NodeChildProcess.spawn(process.execPath, [MAIN, "serve"], {
    env: { ...process.env, UNBLOCK_HOME: home },
    stdio: ["ignore", "pipe", "inherit"],
  });
  const lines = NodeReadline.createInterface({ input: kernel.stdout! });
  await new Promise<void>((resolve, reject) => {
    lines.on("line", (line) => {
      if (line.includes("Kernel listening")) resolve();
    });
    kernel.once("exit", (code) => reject(new Error(`The kernel exited with code ${code}.`)));
  });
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

const active = Effect.gen(function* () {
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
    Stream.filter((all) =>
      ["threads", "scripted", "machines", "agent-claude"].every(
        (id) => all.get(id)?.state === "active",
      ),
    ),
    Stream.runHead,
  );
});

const invoke = <A>(id: string, input: object = {}) =>
  Effect.gen(function* () {
    const client = yield* KernelClient.KernelClient;
    // The command's output Schema decided this shape on the kernel's side.
    return (yield* client["command.invoke"]({ id, input })) as A;
  });

const why = <A, E extends { readonly message: string }, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.map(Effect.flip(effect), (error) =>
    "reason" in error && typeof error.reason === "string" ? error.reason : error.message,
  );

const scripted = { instanceId: "scripted", model: "scripted-model" };
interface Turn {
  readonly turn: number;
  readonly runId: string;
  readonly accessMode: string;
  readonly environment: Record<string, string>;
  readonly mcp?: { readonly url: string; readonly authorization: string };
}
const nextTurn = (threadId: string) => invoke<Turn>("scripted.next-turn", { threadId });
const taskTurnOf = (parentThreadId: string) =>
  invoke<Turn>("scripted.next-turn", { parentThreadId });
const complete = (turn: number) => invoke("scripted.complete", { turn });

interface Waited {
  readonly status: string;
  readonly runId: string | null;
  readonly pendingRequestIds: ReadonlyArray<string>;
}
interface ShellItem {
  readonly kind: string;
  readonly snapshot?: {
    readonly threads: ReadonlyArray<{ readonly id: string }>;
    readonly projects: ReadonlyArray<{ readonly id: string }>;
  };
  readonly thread?: { readonly id: string; readonly linkOrigin?: { readonly sessionId: string } };
}
interface Stamped {
  readonly projection: {
    readonly thread: {
      readonly linkOrigin?: { sessionId: string; label: string; access?: string };
    };
  };
}

const originOf = (threadId: string) =>
  Effect.map(invoke<Stamped>("threads.get", { threadId }), (got) =>
    Option.getOrNull(Option.fromNullishOr(got.projection.thread.linkOrigin)),
  );

/** Waits until the thread's checkpoint after `ordinal` runs is ready. */
interface ThreadEvent {
  readonly type: string;
  readonly payload: { readonly id?: string; appRunOrdinal?: number; status?: string };
}

interface ThreadProjection {
  readonly checkpoints?: ReadonlyArray<{
    readonly appRunOrdinal?: number | null;
    readonly status?: string;
  }>;
  readonly runs?: ReadonlyArray<{ readonly id: string; readonly status: string }>;
}

const threadState = (
  threadId: string,
  matches: {
    readonly snapshot: (projection: ThreadProjection) => boolean;
    readonly event: (event: ThreadEvent) => boolean;
  },
) =>
  Effect.gen(function* () {
    const client = yield* KernelClient.KernelClient;
    yield* client["stream.subscribe"]({ id: "threads.thread", input: { threadId } }).pipe(
      Stream.filter(({ item }) => {
        const { kind, projection, event } = item as {
          kind: string;
          projection?: ThreadProjection;
          event?: ThreadEvent;
        };
        return kind === "snapshot"
          ? projection !== undefined && matches.snapshot(projection)
          : event !== undefined && matches.event(event);
      }),
      Stream.runHead,
    );
  });

const checkpointAfter = (threadId: string, ordinal: number) =>
  threadState(threadId, {
    snapshot: (projection) =>
      (projection.checkpoints ?? []).some(
        (checkpoint) => checkpoint.appRunOrdinal === ordinal && checkpoint.status === "ready",
      ),
    event: (event) =>
      event.type === "checkpoint.captured" &&
      event.payload.appRunOrdinal === ordinal &&
      event.payload.status === "ready",
  });

const readThread = (answer: { readonly text: string }) =>
  (JSON.parse(answer.text) as { thread: { threadId: string } }).thread.threadId;

const allowRepos = Effect.suspend(() =>
  invoke("settings.set", { id: "threads.linkFolders", value: [repos()] }),
);

const gitIn = (cwd: string, ...args: Array<string>) =>
  NodeChildProcess.execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

const repository = (name: string) => {
  const repo = NodePath.join(repos(), name);
  NodeFS.mkdirSync(repo, { recursive: true });
  gitIn(repo, "init", "-q");
  NodeFS.writeFileSync(NodePath.join(repo, "README.md"), "# readme\n");
  gitIn(repo, "add", ".");
  gitIn(repo, "commit", "-q", "-m", "first");
  return repo;
};

const linkAs = (name: string, level: AccessLevel, kind: "link" | "client" = "link") =>
  Effect.gen(function* () {
    const { code } = yield* invoke<{ code: string }>("machines.pair", { kind, level });
    const key = yield* Effect.orDie(Identity.load(NodePath.join(home, "links", `${name}.key`)));
    const linked = yield* Effect.orDie(
      Remote.connect({
        url,
        key,
        pin: { _tag: "Code", fingerprint: code.split("-")[1] ?? "" },
        open: { _tag: "Redeem", code, name },
      }),
    );
    const client = Context.get(linked.client, KernelClient.KernelClient);
    const call = <A>(id: string, input: object, asLevel?: AccessLevel, who?: "agent") =>
      // The command's output Schema decided this shape on the kernel's side.
      client["command.invoke"]({
        id,
        input,
        ...(asLevel === undefined ? {} : { caller: { level: asLevel, ...(who && { who }) } }),
      }) as Effect.Effect<A, Effect.Error<ReturnType<(typeof client)["command.invoke"]>>>;
    const subscribe = (id: string, input: object) => client["stream.subscribe"]({ id, input });
    const firstOf = (id: string, input: object) => subscribe(id, input).pipe(Stream.runHead);
    return { id: key.id, call, subscribe, firstOf };
  });

type Listed = ReadonlyArray<{ id: string; auth?: { email?: string } }>;

const email = (all: Listed) =>
  all.find((agent) => agent.id === "scripted")?.auth?.email ?? "hidden";

const refusedHere = (at: string) =>
  `The machine this ran on doesn't let linked machines start work in ${at}, so nothing was started. Its owner can allow a folder there with the setting threads.linkFolders.`;
const notLocalBranch = (base: string, at: string) =>
  `Work from a link starts only from a local branch, and ${base} isn't one in ${at}.`;
const readOnly = (id: string, needs: string) =>
  `${id} needs the ${needs} level; this caller has read-only.`;
const needsAuto = (id: string) => `${id} needs the auto level; this caller has auto-accept-edits.`;
const onlyLists = (id: string) =>
  `${id} failed: A thread's agent cannot change or refresh the inbox. Use inbox_list to read this project's items.`;
const READ_STATE =
  "Only the person using Unblock marks a thread read or unread; an agent reading a thread leaves its unread state as it is.";
const fence = (threadId: string) =>
  `Thread ${threadId} wasn't started through monodrive's link, so work from that link can't change it.`;

beforeAll(async () => {
  const scratch = NodePath.join(REPO, ".scratch", "tmp");
  NodeFS.mkdirSync(scratch, { recursive: true });
  home = NodeFS.mkdtempSync(NodePath.join(scratch, "fence-"));
  NodeFS.mkdirSync(folder());
  const target = NodePath.join(extensions(), "scripted");
  NodeFS.cpSync(NodePath.join(SCRIPTED, "src"), NodePath.join(target, "src"), { recursive: true });
  NodeFS.copyFileSync(
    NodePath.join(SCRIPTED, "extension.json"),
    NodePath.join(target, "extension.json"),
  );
  await startKernel();
  url = await run(
    Effect.gen(function* () {
      yield* active;
      yield* invoke("settings.set", {
        id: "machines.listen",
        value: { enabled: true, host: "127.0.0.1", port: 0 },
      });
      const { listen } = yield* invoke<{ listen: { _tag: string; url?: string } }>(
        "machines.status",
      );
      return listen.url ?? "";
    }),
  );
});

afterAll(async () => {
  const exited = new Promise((resolve) => kernel.once("exit", resolve));
  kernel.kill();
  await exited;
  NodeFS.rmSync(home, { recursive: true, force: true });
});

describe("work from a link", () => {
  it(
    "starts threads only in a worktree of a repository listed in threads.linkFolders, at no more than its level",
    SLOW,
    async () => {
      const repo = repository("listed");
      gitIn(repo, "branch", "feature");
      const sha = gitIn(repo, "rev-parse", "HEAD");
      NodeFS.writeFileSync(NodePath.join(repo, "README.md"), "# changed\n");
      gitIn(repo, "stash", "-q");
      const outer = NodePath.join(home, "outer");
      NodeFS.mkdirSync(NodePath.join(outer, "packages", "app"), { recursive: true });
      gitIn(outer, "init", "-q");
      NodeFS.writeFileSync(NodePath.join(outer, "packages", "app", "index.ts"), "export {};\n");
      gitIn(outer, "add", ".");
      gitIn(outer, "commit", "-q", "-m", "first");
      const subfolder = NodePath.join(outer, "packages", "app");
      const into = NodePath.join(home, "into-list");
      NodeFS.symlinkSync(repo, into);
      const outOf = NodePath.join(repos(), "out-of-list");
      NodeFS.symlinkSync(outer, outOf);
      const within = NodePath.join(repos(), "within-list");
      NodeFS.symlinkSync(repo, within);
      const result = await run(
        Effect.gen(function* () {
          const link = yield* linkAs("fsearch", "auto-accept-edits");
          const create = (input: object) =>
            link.call<{ threadId: string; worktreePath: string | null; branch: string | null }>(
              "threads.create",
              {
                folder: repo,
                modelSelection: scripted,
                accessMode: "auto-accept-edits",
                ...input,
              },
            );
          const unlisted = yield* why(create({}));
          const relative = yield* why(
            invoke("settings.set", { id: "threads.linkFolders", value: ["repos"] }),
          );
          yield* invoke("settings.set", {
            id: "threads.linkFolders",
            value: [repos(), subfolder],
          });
          const above = yield* why(create({ accessMode: "auto" }));
          const outside = yield* why(create({ folder: folder() }));
          const missing = yield* why(create({ folder: NodePath.join(repos(), "missing") }));
          const file = yield* why(create({ folder: NodePath.join(repo, "README.md") }));
          const dotted = NodePath.join(repos(), "..", "outer");
          const upward = yield* why(create({ folder: dotted }));
          const inSubfolder = yield* why(create({ folder: subfolder }));
          const throughInto = yield* why(create({ folder: into }));
          const throughOutOf = yield* why(create({ folder: outOf }));
          const throughWithin = yield* create({ folder: within });
          const inFolder = yield* why(create({ workspace: { type: "folder" } }));
          const noProject = yield* why(create({ folder: null }));
          const fromRemote = yield* why(
            create({ workspace: { type: "worktree", fromRemote: true } }),
          );
          const base = (baseBranch: string) =>
            why(create({ workspace: { type: "worktree", baseBranch } }));
          const bases = {
            stash: yield* base("stash@{0}"),
            stashRef: yield* base("refs/stash"),
            sha: yield* base(sha),
            fullRef: yield* base("refs/heads/feature"),
            upwardRef: yield* base("../stash"),
          };
          const fromFeature = yield* create({
            workspace: { type: "worktree", baseBranch: "feature" },
          });
          const created = yield* create({});
          const respond = yield* why(
            link.call("threads.respond", {
              threadId: created.threadId,
              requestId: "request:none",
              decision: "accept",
            }),
          );
          return {
            unlisted,
            relative,
            above,
            outside,
            missing,
            file,
            upward,
            inSubfolder,
            throughInto,
            throughOutOf,
            throughWithin: throughWithin.worktreePath !== null,
            inFolder,
            noProject,
            fromRemote,
            bases,
            fromFeature: gitIn(fromFeature.worktreePath ?? "", "rev-parse", "HEAD") === sha,
            worktree: created.worktreePath !== null,
            respond,
          };
        }),
      );
      expect(result).toEqual({
        unlisted: refusedHere(repo),
        relative: expect.stringContaining("an absolute path"),
        above: "Starting a thread at auto needs the auto level; this caller has auto-accept-edits.",
        outside: refusedHere(folder()),
        missing: refusedHere(NodePath.join(repos(), "missing")),
        file: refusedHere(NodePath.join(repo, "README.md")),
        upward: refusedHere(NodePath.join(repos(), "..", "outer")),
        inSubfolder: refusedHere(subfolder),
        throughInto: refusedHere(into),
        throughOutOf: refusedHere(outOf),
        throughWithin: true,
        inFolder:
          "Work from a link always gets its own worktree: leave out workspace, or pass worktree.",
        noProject: expect.stringContaining("threads.linkFolders"),
        fromRemote: "Work from a link can't fetch from a remote: leave out fromRemote.",
        bases: {
          stash: notLocalBranch("stash@{0}", repo),
          stashRef: notLocalBranch("refs/stash", repo),
          sha: notLocalBranch(sha, repo),
          fullRef: notLocalBranch("refs/heads/feature", repo),
          upwardRef: notLocalBranch("../stash", repo),
        },
        fromFeature: true,
        worktree: true,
        respond: "threads.respond needs the auto level; this caller has auto-accept-edits.",
      });
    },
  );

  it(
    "shows provider emails only to the local person and full-access remote users",
    SLOW,
    async () => {
      const result = await run(
        Effect.gen(function* () {
          const person = email(yield* invoke<Listed>("threads.providers", {}));
          const client = yield* KernelClient.KernelClient;
          const automation = email(
            (yield* client["command.invoke"]({
              id: "threads.providers",
              input: {},
              caller: { who: "automation", level: "full-access" },
            })) as Listed,
          );
          const full = yield* linkAs("account-full", "full-access");
          const below = yield* linkAs("account-below", "auto-accept-edits");
          const remote = yield* linkAs("account-client", "read-only", "client");
          const owner = yield* linkAs("account-owner", "full-access", "client");
          const snapshot = Option.getOrThrow(yield* remote.firstOf("threads.providerChanges", {}));
          const { threadId } = yield* invoke<{ threadId: string }>("threads.create", {
            folder: folder(),
            modelSelection: scripted,
            accessMode: "approval-required",
          });
          yield* invoke("threads.send", { threadId, text: "Which account?" });
          const turn = yield* nextTurn(threadId);
          const agent = yield* Effect.promise(() =>
            connect(turn.mcp?.url ?? "", turn.mcp?.authorization ?? ""),
          );
          const asAgent = JSON.parse(
            (yield* Effect.promise(() => agent.call("threads_providers", {}))).text,
          ) as Listed;
          yield* complete(turn.turn);
          return {
            person,
            automation,
            full: email(yield* full.call<Listed>("threads.providers", {}, "full-access")),
            below: email(yield* below.call<Listed>("threads.providers", {})),
            remote: email(yield* remote.call<Listed>("threads.providers", {})),
            remoteStream: email(snapshot.item as Listed),
            owner: email(yield* owner.call<Listed>("threads.providers", {}, "full-access")),
            agent: email(asAgent),
          };
        }),
      );

      expect(result).toEqual({
        person: "scripted@example.invalid",
        automation: "hidden",
        full: "scripted@example.invalid",
        below: "hidden",
        remote: "hidden",
        remoteStream: "hidden",
        owner: "scripted@example.invalid",
        agent: "hidden",
      });
    },
  );

  it(
    "keeps a link below full access off issues and off reviewing, editing, tying and watching pull requests",
    SLOW,
    async () => {
      const reasons = await run(
        Effect.gen(function* () {
          const below = yield* linkAs("issues-below", "auto-accept-edits");
          const threadId = "thread-of-issues-below";
          return yield* Effect.all([
            why(below.call("source-control.issues", { folder: folder() })),
            why(below.call("source-control.issue", { folder: folder(), issue: "1" })),
            why(below.call("threads.linkIssue", { threadId, issue: "1" })),
            why(below.call("threads.unlinkIssue", { threadId, issue: "1" })),
            why(
              below.call("source-control.review", {
                folder: folder(),
                number: 1,
                verdict: "comment",
              }),
            ),
            why(below.call("source-control.update", { folder: folder(), number: 1, title: "x" })),
            why(below.call("threads.linkPullRequest", { threadId, pullRequest: "1" })),
            why(below.call("threads.unlinkPullRequest", { threadId, pullRequest: "1" })),
            why(below.call("threads.watchPullRequest", { threadId, pullRequest: "1" })),
          ]);
        }),
      );

      expect(reasons).toEqual(
        [
          "source-control.issues",
          "source-control.issue",
          "threads.linkIssue",
          "threads.unlinkIssue",
          "source-control.review",
          "source-control.update",
          "threads.linkPullRequest",
          "threads.unlinkPullRequest",
          "threads.watchPullRequest",
        ].map((id) =>
          id === "source-control.review" || id === "source-control.update"
            ? `${id} needs the auto level; this caller has auto-accept-edits.`
            : `${id} isn't open to work that came from issues-below through a link below full access. Its owner can run it on the machine this ran on.`,
        ),
      );
    },
  );

  it("allows only full-access links to read and mark inbox items", SLOW, async () => {
    const ids = ["source-control:github.com/donnes:pr:donnes/unblock#1"];
    const result = await run(
      Effect.gen(function* () {
        const full = yield* linkAs("inbox-full", "full-access");
        const below = yield* linkAs("inbox-below", "auto-accept-edits");
        yield* full.call("inbox.list", {});
        return {
          marked: yield* full.call("inbox.markSeen", { ids }),
          refused: yield* Effect.all([
            why(below.call("inbox.list", {})),
            why(below.call("inbox.markSeen", { ids })),
          ]),
        };
      }),
    );

    expect(result.marked).toEqual({ items: [], missing: ids });
    expect(result.refused).toEqual(
      ["inbox.list", "inbox.markSeen"].map(
        (id) =>
          `${id} isn't open to work that came from inbox-below through a link below full access. Its owner can run it on the machine this ran on.`,
      ),
    );
  });

  it(
    "fences the agent of a thread a full-access link started to its own project's inbox, as any thread's agent",
    SLOW,
    async () => {
      const ids = ["source-control:github.com/donnes:pr:donnes/unblock#1"];
      const result = await run(
        Effect.gen(function* () {
          yield* allowRepos;
          const link = yield* linkAs("inbox-thread", "full-access");
          const { threadId } = yield* link.call<{ threadId: string }>("threads.create", {
            folder: folder(),
            modelSelection: scripted,
            accessMode: "full-access",
          });
          yield* link.call("threads.send", { threadId, text: "What needs me?" });
          const turn = yield* nextTurn(threadId);
          const agent = yield* Effect.promise(() =>
            connect(turn.mcp?.url ?? "", turn.mcp?.authorization ?? ""),
          );
          const call = (tool: string, input: object) =>
            Effect.promise(() => agent.call(tool, input));
          const own = yield* call("inbox_list", {});
          const refused = yield* Effect.all([
            call("inbox_list", { project: "project:another" }),
            call("inbox_markSeen", { ids }),
            call("inbox_refresh", {}),
          ]);
          yield* complete(turn.turn);
          return { own: own.isError ?? false, refused: refused.map(({ text }) => text) };
        }),
      );

      expect(result).toEqual({
        own: false,
        refused: [
          "inbox.list failed: A thread's agent can list inbox items only for its own project.",
          onlyLists("inbox.markSeen"),
          onlyLists("inbox.refresh"),
        ],
      });
    },
  );

  it(
    "has this machine's agents write commit messages for a person on a full-access link, and nothing for its agents or a link below",
    SLOW,
    async () => {
      const elsewhere = NodePath.join(home, "no-project-of-writers");
      NodeFS.mkdirSync(elsewhere);
      const reasons = await run(
        Effect.gen(function* () {
          const below = yield* linkAs("writers-below", "auto-accept-edits");
          const full = yield* linkAs("writers-full", "full-access");
          const commit = ["git.writeCommitMessage", { folder: elsewhere }] as const;
          return yield* Effect.all([
            why(full.call(...commit)),
            why(below.call(...commit)),
            why(full.call(...commit, "full-access", "agent")),
            why(below.call("source-control.writePullRequest", { folder: folder() })),
            why(below.call("threads.writeBranchName", { threadId: "thread-of-writers-below" })),
          ]);
        }),
      );

      expect(reasons).toEqual([
        expect.stringContaining("Git commands cannot run there"),
        expect.stringContaining("through a link below full access"),
        "git.writeCommitMessage is not available to agents.",
        "source-control.writePullRequest is not available to agents.",
        "threads.writeBranchName is not available to agents.",
      ]);
    },
  );

  it(
    "stamps the threads a link starts at any level and the threads their agents start, which no input sets or clears, and a full-access link still removes no worktree by its path but may have a title rewritten, and no one watches a pull request for one a link below full access started before a person adopts it",
    SLOW,
    async () => {
      const repo = repository("stamped");
      const result = await run(
        Effect.gen(function* () {
          yield* allowRepos;
          const link = yield* linkAs("bot-box", "full-access");
          const forged = { sessionId: "ed25519:forged", label: "forged", access: "full-access" };
          const create = (level: AccessLevel, input: object) =>
            Effect.map(
              link.call<{ threadId: string }>(
                "threads.create",
                {
                  modelSelection: scripted,
                  accessMode: level,
                  linkOrigin: forged,
                  ...input,
                },
                level,
              ),
              ({ threadId }) => threadId,
            );
          const full = yield* create("full-access", { folder: folder() });
          const below = yield* create("auto-accept-edits", { folder: repo });
          const own = yield* invoke<{ threadId: string }>("threads.create", {
            folder: folder(),
            modelSelection: scripted,
            accessMode: "full-access",
            linkOrigin: forged,
          });
          const listed = yield* link.call<{ threads: ReadonlyArray<{ threadId: string }> }>(
            "threads.list",
            { limit: 100 },
          );
          yield* link.call("threads.send", { threadId: full, text: "Start a helper" });
          const turn = yield* nextTurn(full);
          const agent = yield* Effect.promise(() =>
            connect(turn.mcp?.url ?? "", turn.mcp?.authorization ?? ""),
          );
          const child = JSON.parse(
            (yield* Effect.promise(() =>
              agent.call("threads_create", {
                folder: folder(),
                modelSelection: scripted,
                accessMode: "auto-accept-edits",
              }),
            )).text,
          ) as { threadId: string };
          yield* invoke("threads.send", { threadId: child.threadId, text: "Help" });
          const childTurn = yield* nextTurn(child.threadId);
          const childAgent = yield* Effect.promise(() =>
            connect(childTurn.mcp?.url ?? "", childTurn.mcp?.authorization ?? ""),
          );
          const childStatus = yield* Effect.promise(() => childAgent.call("machines_status", {}));
          yield* complete(childTurn.turn);
          yield* complete(turn.turn);
          return {
            link: link.id,
            child: yield* originOf(child.threadId),
            childStatus,
            full: yield* originOf(full),
            below: yield* originOf(below),
            own: yield* originOf(own.threadId),
            seesOwn: listed.threads.some((thread) => thread.threadId === own.threadId),
            byPath: yield* why(
              link.call("threads.removeWorktree", { path: NodePath.join(home, "anything") }),
            ),
            regenerate: yield* link.call("threads.rename", { threadId: full, regenerate: true }),
            watchFull: yield* why(
              link.call("threads.watchPullRequest", { threadId: full, pullRequest: "1" }),
            ),
            watchBelow: yield* why(
              invoke("threads.watchPullRequest", { threadId: below, pullRequest: "1" }),
            ),
            regenerateBelow: yield* why(
              link.call(
                "threads.rename",
                { threadId: below, regenerate: true },
                "auto-accept-edits",
              ),
            ),
          };
        }),
      );
      expect(result).toEqual({
        link: result.link,
        child: { sessionId: result.link, label: "bot-box", access: "full-access" },
        childStatus: {
          text: "machines.status isn't open to work that came from bot-box through a link below full access. Its owner can run it on the machine this ran on.",
          isError: true,
        },
        full: { sessionId: result.link, label: "bot-box", access: "full-access" },
        below: { sessionId: result.link, label: "bot-box", access: "auto-accept-edits" },
        own: null,
        seesOwn: true,
        byPath:
          "Work that came through a link can't remove a worktree by its path; deleting a thread it started removes that thread's worktree.",
        regenerate: { sequence: expect.any(Number) },
        regenerateBelow:
          "Work from a link can't have a title regenerated; the owner of the machine this ran on can regenerate it.",
        watchFull: expect.stringContaining("knows 1 for"),
        watchBelow: expect.stringContaining(
          "reads code hosts as no account until a person here adopts it with threads.adopt",
        ),
      });
    },
  );

  it(
    "runs no repository hook for a worktree that a link or an agent below auto starts, and runs them for a person at full access",
    SLOW,
    async () => {
      const repo = repository("hooked");
      const marker = NodePath.join(home, "hooked-post-checkout");
      const hook = NodePath.join(repo, ".git", "hooks", "post-checkout");
      NodeFS.writeFileSync(hook, `#!/bin/sh\necho ran >> '${marker}'\n`, { mode: 0o755 });
      const runs = () =>
        NodeFS.existsSync(marker) ? NodeFS.readFileSync(marker, "utf8").split("\n").length - 1 : 0;
      const result = await run(
        Effect.gen(function* () {
          yield* allowRepos;
          const link = yield* linkAs("fsearch", "auto-accept-edits");
          yield* link.call("threads.create", {
            folder: repo,
            modelSelection: scripted,
            accessMode: "auto-accept-edits",
          });
          const afterLink = runs();

          const { threadId: parent } = yield* invoke<{ threadId: string }>("threads.create", {
            folder: folder(),
            modelSelection: scripted,
            accessMode: "auto-accept-edits",
          });
          yield* invoke("threads.send", { threadId: parent, text: "Start a helper" });
          const turn = yield* nextTurn(parent);
          const agent = yield* Effect.promise(() =>
            connect(turn.mcp?.url ?? "", turn.mcp?.authorization ?? ""),
          );
          const created = yield* Effect.promise(() =>
            agent.call("threads_create", {
              folder: repo,
              modelSelection: scripted,
              accessMode: "auto-accept-edits",
            }),
          );
          yield* complete(turn.turn);
          const afterAgent = runs();

          yield* invoke("threads.create", {
            folder: repo,
            modelSelection: scripted,
            accessMode: "full-access",
          });
          return { created: created.isError ?? false, afterLink, afterAgent, afterPerson: runs() };
        }),
      );
      expect(result).toEqual({ created: false, afterLink: 0, afterAgent: 0, afterPerson: 1 });
    },
  );

  it(
    "shows a link below full access every thread and lets it change only the threads that link started",
    SLOW,
    async () => {
      const repo = repository("fenced");
      const result = await run(
        Effect.gen(function* () {
          yield* allowRepos;
          const a = yield* linkAs("monodrive", "auto-accept-edits");
          const b = yield* linkAs("vorea", "auto-accept-edits");
          const createBy = (link: typeof a) =>
            Effect.map(
              link.call<{ threadId: string }>("threads.create", {
                folder: repo,
                modelSelection: scripted,
                accessMode: "auto-accept-edits",
              }),
              ({ threadId }) => threadId,
            );
          const other = yield* createBy(b);
          const { threadId: person } = yield* invoke<{ threadId: string }>("threads.create", {
            folder: folder(),
            modelSelection: scripted,
            accessMode: "full-access",
          });
          yield* invoke("threads.send", { threadId: person, text: "Hold on" });
          const personTurn = yield* nextTurn(person);
          const { requestId: personRequest } = yield* invoke<{ requestId: string }>(
            "scripted.approval",
            { turn: personTurn.turn, nativeId: "person-approval" },
          );
          yield* invoke<Waited>("threads.wait", { threadId: person });

          const own = yield* createBy(a);
          const refused = (id: string, input: object) => why(a.call(id, input));
          const readsOthers = {
            read: (yield* a.call<{ thread: { threadId: string } }>("threads.read", {
              threadId: person,
            })).thread.threadId,
            readOther: (yield* a.call<{ thread: { threadId: string } }>("threads.read", {
              threadId: other,
            })).thread.threadId,
            wait: (yield* a.call<Waited>("threads.wait", { threadId: person, timeoutSeconds: 0 }))
              .pendingRequestIds,
            diff: yield* a.call("threads.diff", { threadId: person }).pipe(Effect.as(true)),
            stream: (
              Option.getOrThrow(yield* a.firstOf("threads.thread", { threadId: person })).item as {
                kind: string;
              }
            ).kind,
          };
          const notOwned = {
            send: yield* refused("threads.send", { threadId: person, text: "Hi" }),
            checkSend: yield* refused("threads.checkSend", { threadId: person, messageId: "sent" }),
            interrupt: yield* refused("threads.interrupt", { threadId: person }),
            interruptRun: yield* refused("threads.interrupt", {
              threadId: own,
              runId: personTurn.runId,
            }),
            respond: yield* refused("threads.respond", {
              threadId: person,
              requestId: personRequest,
              decision: "accept",
            }),
            respondRequest: yield* refused("threads.respond", {
              threadId: own,
              requestId: personRequest,
              decision: "accept",
            }),
            rollback: yield* refused("threads.rollback", { threadId: other, turn: 0 }),
            settle: yield* refused("threads.settle", { threadId: other }),
            unsettle: yield* refused("threads.unsettle", { threadId: other }),
            pin: yield* refused("threads.pin", { threadId: other }),
            unpin: yield* refused("threads.unpin", { threadId: other }),
            reorder: yield* refused("threads.reorder", {
              threadId: other,
              section: "active",
              orderKey: "a",
            }),
            snooze: yield* refused("threads.snooze", {
              threadId: other,
              until: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
            }),
            unsnooze: yield* refused("threads.unsnooze", { threadId: other }),
            setAutoSettle: yield* refused("threads.setAutoSettle", {
              threadId: other,
              enabled: false,
            }),
            setLimitRecovery: yield* refused("threads.setLimitRecovery", {
              threadId: other,
              runId: "run:other",
              resetAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
              autoResume: true,
            }),
            rename: yield* refused("threads.rename", { threadId: other, title: "Mine now" }),
            visit: yield* refused("threads.visit", { threadId: other }),
            markUnread: yield* refused("threads.markUnread", { threadId: other }),
            delete: yield* refused("threads.delete", { threadId: other }),
            editQueued: yield* refused("threads.editQueued", {
              threadId: other,
              runId: "run:other",
              text: "Mine now",
            }),
            moveQueued: yield* refused("threads.moveQueued", {
              threadId: other,
              runId: "run:other",
              beforeRunId: null,
            }),
            cancelQueued: yield* refused("threads.cancelQueued", {
              threadId: other,
              runId: "run:other",
            }),
            startQueued: yield* refused("threads.startQueued", { threadId: other }),
            steerQueued: yield* refused("threads.steerQueued", {
              threadId: other,
              runId: "run:other",
            }),
          };

          const listed = yield* a.call<{ threads: ReadonlyArray<{ threadId: string }> }>(
            "threads.list",
            { limit: 100 },
          );
          const worktrees = yield* a.call<ReadonlyArray<{ threadIds: ReadonlyArray<string> }>>(
            "threads.worktrees",
            {},
          );
          const subscribed = yield* Deferred.make<void>();
          const known = new Set<string>();
          const watching = yield* Effect.forkScoped(
            a.subscribe("threads.shell", {}).pipe(
              Stream.map(({ item }) => item as ShellItem),
              Stream.tap(() => Deferred.succeed(subscribed, undefined)),
              Stream.takeUntil((item) => {
                if (item.kind === "snapshot") {
                  for (const thread of item.snapshot?.threads ?? []) known.add(thread.id);
                  return false;
                }
                return (
                  item.kind === "thread.updated" &&
                  item.thread?.linkOrigin?.sessionId === a.id &&
                  !known.has(item.thread.id)
                );
              }),
              Stream.runCollect,
            ),
          );
          yield* Deferred.await(subscribed);
          const laterFolder = NodePath.join(home, "later");
          NodeFS.mkdirSync(laterFolder, { recursive: true });
          const { threadId: later } = yield* invoke<{ threadId: string }>("threads.create", {
            folder: laterFolder,
            modelSelection: scripted,
            accessMode: "full-access",
          });
          const sentinel = yield* createBy(a);
          const [snapshotItem, ...liveItems] = yield* Fiber.join(watching);
          const snapshot = snapshotItem as Required<ShellItem>;
          const ownStream = Option.getOrThrow(yield* a.firstOf("threads.thread", { threadId: own }))
            .item as { kind: string };

          const sent = yield* a.call<{ runId: string }>("threads.send", {
            threadId: own,
            text: "Write it",
          });
          const ownTurn = yield* nextTurn(own);
          const { requestId } = yield* invoke<{ requestId: string }>("scripted.approval", {
            turn: ownTurn.turn,
            nativeId: "own-approval",
          });
          const waited = yield* a.call<Waited>("threads.wait", { threadId: own });
          const ownRespond = yield* why(
            a.call("threads.respond", { threadId: own, requestId, decision: "accept" }),
          );
          yield* invoke("threads.respond", { threadId: own, requestId, decision: "accept" });
          yield* invoke("scripted.next-response");
          const checkpointed = yield* Effect.forkScoped(checkpointAfter(own, 1));
          yield* complete(ownTurn.turn);
          yield* Fiber.join(checkpointed);
          const ended = yield* a.call<Waited>("threads.wait", {
            threadId: own,
            timeoutSeconds: 60,
          });
          const read = yield* a.call<{ thread: { threadId: string } }>("threads.read", {
            threadId: own,
          });
          yield* a.call("threads.diff", { threadId: own });
          const interrupted = yield* a.call<{ status: string }>("threads.interrupt", {
            threadId: own,
          });
          yield* a.call("threads.settle", { threadId: own });
          const settled = yield* a.call<{ threads: ReadonlyArray<{ threadId: string }> }>(
            "threads.list",
            { settled: true, limit: 100 },
          );
          yield* a.call("threads.unsettle", { threadId: own });
          const rolledBack = yield* Effect.forkScoped(
            threadState(own, {
              snapshot: (projection) =>
                (projection.runs ?? []).some(
                  (entry) => entry.id === sent.runId && entry.status === "rolled_back",
                ),
              event: (event) =>
                event.type === "run.updated" &&
                event.payload.id === sent.runId &&
                event.payload.status === "rolled_back",
            }),
          );
          const ownRollback = yield* why(a.call("threads.rollback", { threadId: own, turn: 0 }));
          yield* invoke("threads.rollback", { threadId: own, turn: 0 });
          yield* Fiber.join(rolledBack);
          const ownDelete = yield* why(
            a.call("threads.delete", { threadId: own, discardChanges: true }),
          );
          const deleted = yield* invoke<{ worktree: { removed: boolean } | null }>(
            "threads.delete",
            { threadId: own, discardChanges: true },
          );

          yield* invoke("threads.respond", {
            threadId: person,
            requestId: personRequest,
            decision: "accept",
          });
          const personResponse = yield* invoke<{ requestId: string }>("scripted.next-response");
          yield* complete(personTurn.turn);
          return {
            readsOthers,
            personRequest,
            notOwned,
            ownDestructive: { respond: ownRespond, rollback: ownRollback, delete: ownDelete },
            person,
            other,
            own,
            listed: listed.threads.map((thread) => thread.threadId),
            settled: settled.threads.map((thread) => thread.threadId),
            deleted: deleted.worktree?.removed,
            worktrees: worktrees.map((entry) => entry.threadIds),
            shell: {
              threads: snapshot.snapshot.threads.map((thread) => thread.id),
              live: liveItems.flatMap((item) =>
                item.kind === "thread.updated" ? [item.thread?.id] : [],
              ),
              laterProject: JSON.stringify(liveItems).includes(
                `project:${NodeFS.realpathSync(laterFolder)}"`,
              ),
              later,
              sentinel,
            },
            ownStream: ownStream.kind,
            run: { isSent: waited.runId === sent.runId, waiting: waited.pendingRequestIds },
            ended: ended.status,
            read: read.thread.threadId,
            interrupted: interrupted.status,
            requestId,
            personAnswered: personResponse.requestId === personRequest,
            personRun: personTurn.runId,
          };
        }),
      );
      const { person, other, own } = result;
      expect(result).toEqual({
        ...result,
        readsOthers: {
          read: person,
          readOther: other,
          wait: [result.personRequest],
          diff: true,
          stream: "snapshot",
        },
        notOwned: {
          send: fence(person),
          checkSend: fence(person),
          interrupt: fence(person),
          interruptRun: `Run ${result.personRun} does not belong to thread ${own}.`,
          respond: needsAuto("threads.respond"),
          respondRequest: needsAuto("threads.respond"),
          rollback: needsAuto("threads.rollback"),
          settle: fence(other),
          unsettle: fence(other),
          pin: fence(other),
          unpin: fence(other),
          reorder: fence(other),
          snooze: fence(other),
          unsnooze: fence(other),
          setAutoSettle: fence(other),
          setLimitRecovery: fence(other),
          rename: fence(other),
          visit: READ_STATE,
          markUnread: READ_STATE,
          delete: needsAuto("threads.delete"),
          editQueued: fence(other),
          moveQueued: fence(other),
          cancelQueued: fence(other),
          startQueued: fence(other),
          steerQueued: fence(other),
        },
        ownDestructive: {
          respond: needsAuto("threads.respond"),
          rollback: needsAuto("threads.rollback"),
          delete: needsAuto("threads.delete"),
        },
        listed: expect.arrayContaining([person, other, own]),
        settled: expect.arrayContaining([own]),
        deleted: true,
        worktrees: expect.arrayContaining([[other], [own]]),
        shell: {
          threads: expect.arrayContaining([person, other, own]),
          live: expect.arrayContaining([result.shell.later, result.shell.sentinel]),
          laterProject: true,
          later: result.shell.later,
          sentinel: result.shell.sentinel,
        },
        ownStream: "snapshot",
        run: { isSent: true, waiting: [result.requestId] },
        ended: "completed",
        read: own,
        interrupted: "no_active_run",
        personAnswered: true,
      });
    },
  );

  it(
    "shows links at auto-accept-edits and read-only a person's thread in the list, the sidebar and a read, lists every older settled thread as the snapshot counts them, and lets neither change it",
    SLOW,
    async () => {
      const repo = repository("sidebar");
      const otherFolder = NodePath.join(home, "sidebar-other");
      const laterFolder = NodePath.join(home, "sidebar-later");
      NodeFS.mkdirSync(otherFolder, { recursive: true });
      NodeFS.mkdirSync(laterFolder, { recursive: true });
      interface Page {
        readonly threads: ReadonlyArray<{ readonly id: string }>;
      }
      interface SidebarItem {
        readonly kind: string;
        readonly rows?: ReadonlyArray<{ readonly threadId: string; readonly projectId: string }>;
        readonly olderSettled?: ReadonlyArray<{
          readonly projectId: string;
          readonly count: number;
        }>;
        readonly row?: { readonly threadId: string };
      }
      const result = await run(
        Effect.gen(function* () {
          yield* allowRepos;
          const link = yield* linkAs("monodrive-sidebar", "auto-accept-edits");
          const reader = yield* linkAs("vorea-sidebar", "read-only");
          const createBy = Effect.map(
            link.call<{ threadId: string }>("threads.create", {
              folder: repo,
              modelSelection: scripted,
              accessMode: "auto-accept-edits",
            }),
            ({ threadId }) => threadId,
          );
          const createPerson = (at: string) =>
            Effect.map(
              invoke<{ threadId: string }>("threads.create", {
                folder: at,
                modelSelection: scripted,
                accessMode: "full-access",
              }),
              ({ threadId }) => threadId,
            );
          const own = yield* createBy;
          yield* link.call("threads.settle", { threadId: own });
          const people = yield* Effect.forEach(Array.from({ length: 26 }), () =>
            createPerson(folder()),
          );
          yield* Effect.forEach(people, (threadId) => invoke("threads.settle", { threadId }));
          const otherActive = yield* createPerson(otherFolder);

          const subscribed = yield* Deferred.make<void>();
          const sidebarItems = yield* Queue.unbounded<SidebarItem>();
          yield* Effect.forkScoped(
            link.subscribe("threads.sidebar", {}).pipe(
              Stream.map(({ item }) => item as SidebarItem),
              Stream.runForEach((item) =>
                Effect.andThen(
                  Queue.offer(sidebarItems, item),
                  Deferred.succeed(subscribed, undefined),
                ),
              ),
              Effect.ensuring(Deferred.succeed(subscribed, undefined)),
            ),
          );
          yield* Deferred.await(subscribed);
          const later = yield* createPerson(laterFolder);
          yield* invoke("threads.rename", { threadId: otherActive, title: "Not theirs" });
          const sentinel = yield* createBy;
          const seen: Array<SidebarItem> = [];
          while (true) {
            const item = yield* Queue.take(sidebarItems);
            seen.push(item);
            if (item.kind === "row.updated" && item.row?.threadId === sentinel) break;
          }
          const [snapshot, ...live] = seen;
          const readerSidebar = Option.getOrThrow(yield* reader.firstOf("threads.sidebar", {}))
            .item as SidebarItem;
          const { projection } = yield* invoke<{ projection: { thread: { projectId: string } } }>(
            "threads.get",
            { threadId: own },
          );
          const reads = (by: typeof link) =>
            Effect.gen(function* () {
              const listed = yield* by.call<{ threads: ReadonlyArray<{ threadId: string }> }>(
                "threads.list",
                { limit: 100 },
              );
              const read = yield* by.call<{ thread: { threadId: string } }>("threads.read", {
                threadId: otherActive,
              });
              return {
                listed: listed.threads.some((thread) => thread.threadId === otherActive),
                read: read.thread.threadId,
              };
            });
          const changes = (by: typeof link) =>
            Effect.gen(function* () {
              return {
                send: yield* why(by.call("threads.send", { threadId: otherActive, text: "Hi" })),
                interrupt: yield* why(by.call("threads.interrupt", { threadId: otherActive })),
                rename: yield* why(
                  by.call("threads.rename", { threadId: otherActive, title: "Mine" }),
                ),
                settle: yield* why(by.call("threads.settle", { threadId: otherActive })),
                delete: yield* why(by.call("threads.delete", { threadId: otherActive })),
              };
            });
          const linkReads = yield* reads(link);
          const readerReads = yield* reads(reader);
          const linkChanges = yield* changes(link);
          const readerChanges = yield* changes(reader);
          const title = (yield* invoke<{ thread: { title: string } }>("threads.read", {
            threadId: otherActive,
          })).thread.title;
          const olderSeen = yield* link.call<Page>("threads.olderSettled", { limit: 50 });
          const olderAll = yield* invoke<Page>("threads.olderSettled", { limit: 50 });
          const shell = Option.getOrThrow(yield* link.firstOf("threads.shell", {})).item as {
            snapshot: object;
          };
          yield* Effect.forEach([...people, otherActive, later], (threadId) =>
            invoke("threads.delete", { threadId }),
          );
          const said = JSON.stringify(live);
          return {
            ownProject: projection.thread.projectId,
            snapshot: {
              hasPerson: snapshot?.rows?.some((row) => row.threadId === otherActive),
              ownCount: snapshot?.olderSettled?.find(
                (count) => count.projectId === projection.thread.projectId,
              ),
            },
            readerSees: readerSidebar.rows?.some((row) => row.threadId === otherActive),
            own,
            olderPerson: people[0],
            olderSeen: olderSeen.threads.map((thread) => thread.id),
            olderAll: olderAll.threads.map((thread) => thread.id),
            olderCounted: "olderSettled" in shell.snapshot,
            liveRows: [
              ...new Set(
                live.flatMap((item) => (item.row === undefined ? [] : [item.row.threadId])),
              ),
            ],
            laterFolder: said.includes(NodeFS.realpathSync(laterFolder)),
            linkReads,
            readerReads,
            linkChanges,
            readerChanges,
            title,
            otherActive,
            later,
            sentinel,
          };
        }),
      );
      const notStarted = `Thread ${result.otherActive} wasn't started through monodrive-sidebar's link, so work from that link can't change it.`;
      expect(result).toEqual({
        ...result,
        snapshot: {
          hasPerson: true,
          ownCount: { projectId: result.ownProject, count: 1 },
        },
        readerSees: true,
        olderSeen: result.olderAll,
        olderAll: expect.arrayContaining([result.own, result.olderPerson]),
        olderCounted: true,
        liveRows: expect.arrayContaining([result.later, result.otherActive, result.sentinel]),
        laterFolder: true,
        linkReads: { listed: true, read: result.otherActive },
        readerReads: { listed: true, read: result.otherActive },
        linkChanges: {
          send: notStarted,
          interrupt: notStarted,
          rename: notStarted,
          settle: notStarted,
          delete: needsAuto("threads.delete"),
        },
        readerChanges: {
          send: readOnly("threads.send", "auto-accept-edits"),
          interrupt: readOnly("threads.interrupt", "auto-accept-edits"),
          rename: readOnly("threads.rename", "auto-accept-edits"),
          settle: readOnly("threads.settle", "auto-accept-edits"),
          delete: readOnly("threads.delete", "auto"),
        },
        title: "Not theirs",
      });
    },
  );

  it(
    "offers none of the user's MCP servers to a thread a link started, even one offered to every thread, and lets no link add one",
    SLOW,
    async () => {
      const repo = repository("servers");
      const state = NodePath.join(home, "fake-mcp-fence");
      NodeFS.mkdirSync(state, { recursive: true });
      const server = { name: "everywhere", command: process.execPath, args: [FAKE_MCP, state] };
      const result = await run(
        Effect.gen(function* () {
          yield* allowRepos;
          yield* invoke("mcp-servers.set", { ...server, enabled: true });
          const fencedLink = yield* linkAs("fsearch-servers", "auto-accept-edits");
          const fullLink = yield* linkAs("bot-box-servers", "full-access");
          const agentOf = (link: typeof fencedLink, accessMode: AccessLevel) =>
            Effect.gen(function* () {
              const { threadId } = yield* link.call<{ threadId: string }>("threads.create", {
                folder: repo,
                modelSelection: scripted,
                accessMode,
              });
              yield* link.call("threads.send", { threadId, text: "Use the servers" });
              const turn = yield* nextTurn(threadId);
              const agent = yield* Effect.promise(() =>
                connect(turn.mcp?.url ?? "", turn.mcp?.authorization ?? ""),
              );
              const call = (name: string, input: object) =>
                Effect.promise(() => agent.call(name, input));
              return { threadId, turn: turn.turn, call };
            });
          const fenced = yield* agentOf(fencedLink, "auto-accept-edits");
          const full = yield* agentOf(fullLink, "full-access");
          const echo = { server: "everywhere", tool: "echo", arguments: { text: "hi" } };
          const answers = {
            fencedTools: yield* fenced.call("mcp-servers_tools", {}),
            fencedCall: yield* fenced.call("mcp-servers_call", echo),
            fullTools: yield* full.call("mcp-servers_tools", {}),
            fullCall: yield* full.call("mcp-servers_call", echo),
            offered: yield* invoke<{ servers: ReadonlyArray<{ offered?: boolean }> }>(
              "mcp-servers.list",
              { threadId: full.threadId },
            ),
            fencedAdds: yield* why(fencedLink.call("mcp-servers.set", server)),
            fullAdds: yield* why(fullLink.call("mcp-servers.set", server)),
            fullOffers: yield* why(
              fullLink.call("mcp-servers.offer", { name: "everywhere", on: true }),
            ),
          };
          yield* complete(fenced.turn);
          yield* complete(full.turn);
          yield* invoke("mcp-servers.remove", { name: "everywhere" });
          return answers;
        }),
      );

      expect({ ...result, offered: result.offered.servers.map(({ offered }) => offered) }).toEqual({
        fencedTools: {
          text: expect.stringContaining("through a link below full access"),
          isError: true,
        },
        fencedCall: {
          text: expect.stringContaining("through a link below full access"),
          isError: true,
        },
        fullTools: {
          text: expect.stringContaining("not offered to work from a link"),
          isError: true,
        },
        fullCall: {
          text: expect.stringContaining("not offered to work from a link"),
          isError: true,
        },
        offered: [false],
        fencedAdds: "mcp-servers.set is not available to agents.",
        fullAdds: "mcp-servers.set is not available to agents.",
        fullOffers: "mcp-servers.offer is not available to agents.",
      });
      expect(NodeFS.existsSync(NodePath.join(state, "log"))).toBe(false);
    },
  );

  it(
    "lets the agent of a thread a link started delegate only inside the link's fence, and makes its task that link's thread",
    SLOW,
    async () => {
      const repo = repository("delegating");
      const result = await run(
        Effect.gen(function* () {
          yield* allowRepos;
          const link = yield* linkAs("fsearch-delegating", "auto-accept-edits");
          const { threadId: started } = yield* link.call<{ threadId: string }>("threads.create", {
            folder: repo,
            modelSelection: scripted,
            accessMode: "auto-accept-edits",
          });
          yield* link.call("threads.send", { threadId: started, text: "Split the work" });
          const turn = yield* nextTurn(started);
          const session = () =>
            Effect.promise(() => connect(turn.mcp?.url ?? "", turn.mcp?.authorization ?? ""));
          const agent = yield* session();
          const call = (name: string, input: object) =>
            Effect.promise(() => agent.call(name, input));
          const above = yield* call("threads_delegate", {
            task: "Deploy it",
            accessMode: "full-access",
          });
          const waiting = yield* Effect.forkScoped(
            Effect.flatMap(session(), (other) =>
              Effect.promise(() =>
                other.call("threads_delegate", { task: "Read the code", mode: "wait" }),
              ),
            ),
          );
          const childTurn = yield* taskTurnOf(started);
          yield* invoke("scripted.complete", { turn: childTurn.turn });
          const delegated = JSON.parse((yield* Fiber.join(waiting)).text) as {
            childThreadId: string;
            status: string;
          };
          yield* invoke("settings.set", { id: "threads.linkFolders", value: [] });
          const unlisted = yield* call("threads_delegate", {
            task: "Try it elsewhere",
            isolation: "worktree",
          }).pipe(Effect.ensuring(Effect.ignore(allowRepos)));
          yield* complete(turn.turn);
          return {
            link: link.id,
            above,
            status: delegated.status,
            childAccess: childTurn.accessMode,
            childAccount: {
              GH_TOKEN: childTurn.environment.GH_TOKEN,
              GITHUB_TOKEN: childTurn.environment.GITHUB_TOKEN,
            },
            child: yield* originOf(delegated.childThreadId),
            unlisted,
            repo,
          };
        }),
      );
      expect(result).toEqual({
        ...result,
        above: {
          text: "threads.delegate failed: Child runtime mode full-access is broader than parent mode auto-accept-edits.",
          isError: true,
        },
        status: "completed",
        childAccess: "auto-accept-edits",
        childAccount: { GH_TOKEN: "", GITHUB_TOKEN: "" },
        child: { sessionId: result.link, label: "fsearch-delegating", access: "auto-accept-edits" },
        unlisted: {
          text: `threads.delegate failed: ${refusedHere(result.repo)}`,
          isError: true,
        },
      });
    },
  );

  it(
    "fences the agent of a thread a link started, and of the threads that agent starts, through its credential, and lets both read a person's thread",
    SLOW,
    async () => {
      const repo = repository("agents");
      const result = await run(
        Effect.gen(function* () {
          yield* allowRepos;
          const link = yield* linkAs("fsearch-agents", "auto-accept-edits");
          const { threadId: person } = yield* invoke<{ threadId: string }>("threads.create", {
            folder: folder(),
            modelSelection: scripted,
            accessMode: "full-access",
          });
          const { threadId: started } = yield* link.call<{ threadId: string }>("threads.create", {
            folder: repo,
            modelSelection: scripted,
            accessMode: "auto-accept-edits",
          });
          yield* link.call("threads.send", { threadId: started, text: "Start a helper" });
          const turn = yield* nextTurn(started);
          const agent = yield* Effect.promise(() =>
            connect(turn.mcp?.url ?? "", turn.mcp?.authorization ?? ""),
          );
          const tools = yield* Effect.promise(() => agent.tools());
          const call = (name: string, input: object) =>
            Effect.promise(() => agent.call(name, input));
          const status = yield* call("machines_status", {});
          const read = yield* call("threads_read", { threadId: person });
          const child = JSON.parse(
            (yield* call("threads_create", {
              folder: repo,
              modelSelection: scripted,
              accessMode: "auto-accept-edits",
            })).text,
          ) as { threadId: string };
          const listed = JSON.parse((yield* call("threads_list", { limit: 100 })).text) as {
            threads: ReadonlyArray<{ threadId: string }>;
          };

          yield* invoke("threads.send", { threadId: child.threadId, text: "Help" });
          const childTurn = yield* nextTurn(child.threadId);
          const childAgent = yield* Effect.promise(() =>
            connect(childTurn.mcp?.url ?? "", childTurn.mcp?.authorization ?? ""),
          );
          const childRead = yield* Effect.promise(() =>
            childAgent.call("threads_read", { threadId: person }),
          );
          yield* complete(childTurn.turn);
          yield* complete(turn.turn);
          return {
            link: link.id,
            person,
            started,
            tools: {
              threads: tools.includes("threads_list"),
              machines: tools.filter((name) => name.startsWith("machines_")),
            },
            status,
            read: readThread(read),
            child: yield* originOf(child.threadId),
            listed: listed.threads.map((thread) => thread.threadId),
            childId: child.threadId,
            childRead: readThread(childRead),
          };
        }),
      );
      expect(result).toEqual({
        ...result,
        tools: { threads: true, machines: [] },
        status: {
          text: "machines.status isn't open to work that came from fsearch-agents through a link below full access. Its owner can run it on the machine this ran on.",
          isError: true,
        },
        read: result.person,
        child: { sessionId: result.link, label: "fsearch-agents", access: "auto-accept-edits" },
        listed: expect.arrayContaining([result.person, result.started, result.childId]),
        childRead: result.person,
      });
    },
  );

  it(
    "holds a link's agents at auto-accept-edits even in a thread a full-access link started at auto, to the link's level as it is narrowed, and refuses them once it is forgotten",
    SLOW,
    async () => {
      const result = await run(
        Effect.gen(function* () {
          const link = yield* linkAs("bot-box-narrowed", "full-access");
          const { threadId } = yield* link.call<{ threadId: string }>("threads.create", {
            folder: folder(),
            modelSelection: scripted,
            accessMode: "auto",
          });
          yield* link.call("threads.send", { threadId, text: "Keep going" });
          const turn = yield* nextTurn(threadId);
          const agent = yield* Effect.promise(() =>
            connect(turn.mcp?.url ?? "", turn.mcp?.authorization ?? ""),
          );
          const create = Effect.promise(() =>
            agent.call("threads_create", {
              folder: NodePath.join(home, "missing"),
              modelSelection: scripted,
              accessMode: "approval-required",
            }),
          );
          const before = yield* create;
          const tools = yield* Effect.promise(() => agent.tools());
          const atAuto = yield* Effect.promise(() =>
            agent.call("threads_create", {
              folder: NodePath.join(home, "missing"),
              modelSelection: scripted,
              accessMode: "auto",
            }),
          );
          const respond = yield* Effect.promise(() =>
            agent.call("threads_respond", {
              threadId,
              requestId: "request:none",
              decision: "accept",
            }),
          );
          yield* invoke("machines.narrow", { device: link.id, level: "read-only" });
          const narrowed = yield* create;
          const listed = yield* Effect.promise(() => agent.call("threads_list", {}));
          yield* invoke("machines.forget", { device: link.id });
          const forgotten = yield* Effect.promise(() => agent.call("threads_list", {}));
          yield* complete(turn.turn);
          return {
            before,
            destructiveTools: tools.filter((name) =>
              ["threads_respond", "threads_rollback", "threads_delete"].includes(name),
            ),
            atAuto,
            respond,
            narrowed,
            listed: listed.isError,
            forgotten,
          };
        }),
      );
      expect(result).toEqual({
        before: {
          text: `threads.create failed: ${refusedHere(NodePath.join(home, "missing"))}`,
          isError: true,
        },
        destructiveTools: [],
        atAuto: {
          text: "threads.create failed: Starting a thread at auto needs the auto level; this caller has auto-accept-edits.",
          isError: true,
        },
        respond: {
          text: "threads.respond needs the auto level; this caller has auto-accept-edits.",
          isError: true,
        },
        narrowed: {
          text: "threads.create needs the auto-accept-edits level; this caller has read-only.",
          isError: true,
        },
        listed: false,
        forgotten: {
          text: "The link from bot-box-narrowed that started this work was removed.",
          isError: true,
        },
      });
    },
  );

  it(
    "lets a link below full access page back any thread, and change, list branches of and browse only what its fence and cap allow",
    SLOW,
    async () => {
      const repo = repository("pickers");
      gitIn(repo, "branch", "-M", "main");
      gitIn(repo, "branch", "feature");
      gitIn(repo, "update-ref", "refs/remotes/origin/main", "HEAD");
      const outside = NodePath.join(home, "pickers-outside");
      NodeFS.mkdirSync(outside, { recursive: true });
      const escape = NodePath.join(repos(), "pickers-escape");
      NodeFS.symlinkSync(outside, escape, "dir");
      interface Browsed {
        readonly path: string | null;
        readonly parent: string | null;
        readonly entries: ReadonlyArray<{ readonly path: string }>;
      }
      const result = await run(
        Effect.gen(function* () {
          yield* allowRepos;
          const link = yield* linkAs("monodrive-pickers", "auto-accept-edits");
          const branches = yield* link.call<{
            branches: ReadonlyArray<{ readonly name: string; readonly remote: string | null }>;
          }>("threads.branches", { folder: repo });
          const { threadId: own } = yield* link.call<{ threadId: string }>("threads.create", {
            folder: repo,
            modelSelection: scripted,
            accessMode: "auto-accept-edits",
          });
          const { threadId: person } = yield* invoke<{ threadId: string }>("threads.create", {
            folder: folder(),
            modelSelection: scripted,
            accessMode: "approval-required",
          });
          for (let ordinal = 1; ordinal <= 30; ordinal++) {
            yield* link.call("threads.send", { threadId: own, text: `Turn ${ordinal}` });
            const { turn } = yield* nextTurn(own);
            yield* invoke("scripted.text", {
              turn,
              itemId: `answer-${ordinal}`,
              text: `Turn ${ordinal} answer.`,
              completed: true,
            });
            yield* complete(turn);
            yield* invoke("threads.wait", { threadId: own, timeoutSeconds: 60 });
          }
          const refused = (id: string, input: object) => why(link.call(id, input));
          const browsedRoot = yield* link.call<Browsed>("threads.browse", {});
          const browsedRepos = yield* link.call<Browsed>("threads.browse", { path: repos() });
          return {
            raise: yield* refused("threads.setAccessMode", { threadId: own, accessMode: "auto" }),
            lower: yield* link.call<{ sequence: number }>("threads.setAccessMode", {
              threadId: own,
              accessMode: "approval-required",
            }),
            otherMode: yield* refused("threads.setAccessMode", {
              threadId: person,
              accessMode: "approval-required",
            }),
            otherModel: yield* refused("threads.setModel", {
              threadId: person,
              modelSelection: scripted,
            }),
            otherHistory: yield* link
              .call<{ hasMoreHistory: boolean }>("threads.history", { threadId: person })
              .pipe(Effect.map(({ hasMoreHistory }) => hasMoreHistory)),
            ownHistory: yield* link
              .call<{
                items: ReadonlyArray<{
                  readonly sourceThreadId: string;
                  readonly item: { readonly type: string; readonly text?: string };
                }>;
              }>("threads.history", { threadId: own })
              .pipe(
                Effect.map(({ items }) => ({
                  allOwn: items.length > 0 && items.every((row) => row.sourceThreadId === own),
                  first: items.find((row) => row.item.type === "user_message")?.item.text,
                })),
              ),
            branches: branches.branches.map((branch) => branch.name).toSorted(),
            remoteBranches: branches.branches.filter((branch) => branch.remote !== null).length,
            branchesOutside: yield* refused("threads.branches", { folder: folder() }),
            browsedRoot: browsedRoot.entries.map((entry) => entry.path),
            browsedRepos: {
              path: browsedRepos.path,
              parent: browsedRepos.parent,
              hasRepo: browsedRepos.entries.some(
                (entry) => entry.path === NodeFS.realpathSync(repo),
              ),
              hasLink: browsedRepos.entries.some((entry) => entry.path.endsWith("pickers-escape")),
            },
            browseOutside: yield* refused("threads.browse", { path: outside }),
            browseEscape: yield* refused("threads.browse", { path: escape }),
            browseUp: yield* refused("threads.browse", { path: NodePath.join(repos(), "..") }),
          };
        }),
      );
      expect(result).toEqual({
        raise: expect.stringMatching(
          /^Raising thread \S+ to auto needs the auto level; this caller has auto-accept-edits\.$/,
        ),
        lower: { sequence: expect.any(Number), newSession: false },
        otherMode: expect.stringMatching(
          /^Thread \S+ wasn't started through monodrive-pickers's link/,
        ),
        otherModel: expect.stringMatching(
          /^Thread \S+ wasn't started through monodrive-pickers's link/,
        ),
        otherHistory: false,
        ownHistory: { allOwn: true, first: "Turn 1" },
        branches: ["feature", "main"],
        remoteBranches: 0,
        branchesOutside: refusedHere(folder()),
        browsedRoot: [NodeFS.realpathSync(repos())],
        browsedRepos: {
          path: NodeFS.realpathSync(repos()),
          parent: null,
          hasRepo: true,
          hasLink: false,
        },
        browseOutside: refusedHere(outside),
        browseEscape: refusedHere(escape),
        browseUp: refusedHere(NodePath.join(repos(), "..")),
      });
    },
  );

  it(
    "refuses a ninth thread with a run in progress from one link, to create, to send and to start a held queue",
    SLOW,
    async () => {
      const result = await run(
        Effect.gen(function* () {
          yield* allowRepos;
          const link = yield* linkAs("bot-box-busy", "auto-accept-edits");
          const create = link.call<{ threadId: string }>("threads.create", {
            folder: repository("bot-box-busy"),
            modelSelection: scripted,
            accessMode: "auto-accept-edits",
          });
          const send = (threadId: string | undefined, mode?: string) =>
            link.call<{ runId: string }>("threads.send", {
              threadId,
              text: "Work",
              ...(mode === undefined ? {} : { mode }),
            });
          const threads = yield* Effect.forEach(Array.from({ length: 9 }), () =>
            Effect.map(create, ({ threadId }) => threadId),
          );
          const [held, ...running] = threads.slice(0, 8);
          const heldRun = yield* send(held);
          yield* Effect.forEach(running, (threadId) => send(threadId));
          const ninthCreate = yield* why(create);
          const ninthSend = yield* why(send(threads[8]));
          const turns = yield* Effect.forEach(threads.slice(0, 8), (threadId) =>
            nextTurn(threadId),
          );

          yield* send(held, "queue");
          yield* link.call("threads.interrupt", { threadId: held, holdQueue: true });
          yield* invoke("threads.wait", { threadId: held, timeoutSeconds: 60 });
          yield* send(threads[8]);
          turns.push(yield* nextTurn(threads[8] ?? ""));
          const heldStart = yield* why(link.call("threads.startQueued", { threadId: held }));

          yield* Effect.forEach(
            turns.filter((turn) => turn.runId !== heldRun.runId),
            (turn) => complete(turn.turn),
          );
          yield* Effect.forEach([...running, threads[8]], (threadId) =>
            invoke("threads.wait", { threadId, timeoutSeconds: 60 }),
          );
          yield* link.call("threads.startQueued", { threadId: held });
          yield* complete((yield* nextTurn(held ?? "")).turn);
          return { ninthCreate, ninthSend, heldStart };
        }),
      );
      const busy =
        "8 threads started through bot-box-busy's link are running on the machine this ran on, so nothing was started. Wait for one to finish.";
      expect(result).toEqual({ ninthCreate: busy, ninthSend: busy, heldStart: busy });
    },
  );

  it(
    "refuses a thirty-third thread or fork from one link, even with one settled, until one is deleted",
    SLOW,
    async () => {
      const result = await run(
        Effect.gen(function* () {
          yield* allowRepos;
          const link = yield* linkAs("bot-box-kept", "auto-accept-edits");
          const create = link.call<{ threadId: string }>("threads.create", {
            folder: repository("bot-box-kept"),
            modelSelection: scripted,
            accessMode: "auto-accept-edits",
          });
          const threads = yield* Effect.forEach(Array.from({ length: 32 }), () =>
            Effect.map(create, ({ threadId }) => threadId),
          );
          const thirtyThird = yield* why(create);
          const fork = yield* why(link.call("threads.fork", { threadId: threads[1] }));
          yield* link.call("threads.settle", { threadId: threads[0] });
          const afterSettle = yield* why(create);
          yield* invoke("threads.delete", { threadId: threads[0] });
          const afterDelete = yield* create;
          return {
            thirtyThird,
            fork,
            afterSettle,
            afterDelete: afterDelete.threadId !== undefined,
          };
        }),
      );
      const kept =
        "32 threads started through bot-box-kept's link are kept on the machine this ran on, settled ones included, so nothing was started. Its owner can delete them there.";
      expect(result).toEqual({
        thirtyThird: kept,
        fork: kept,
        afterSettle: kept,
        afterDelete: true,
      });
    },
  );

  it("lets a full-access link keep and run any number of threads", SLOW, async () => {
    const result = await run(
      Effect.gen(function* () {
        const link = yield* linkAs("macbook", "full-access");
        const create = link.call<{ threadId: string }>("threads.create", {
          folder: folder(),
          modelSelection: scripted,
          accessMode: "full-access",
        });
        const threads = yield* Effect.forEach(Array.from({ length: 33 }), () => create);
        const running = threads.slice(0, 9);
        yield* Effect.forEach(running, ({ threadId }) =>
          link.call("threads.send", { threadId, text: "Work" }),
        );
        const turns = yield* Effect.forEach(running, ({ threadId }) => nextTurn(threadId));
        yield* Effect.forEach(turns, (turn) => complete(turn.turn));
        return { kept: threads.length, ran: turns.length };
      }),
    );
    expect(result).toEqual({ kept: 33, ran: 9 });
  });

  it(
    "gives a secret an agent asked for to that agent alone, in a file, and keeps it out of what the agent says",
    SLOW,
    async () => {
      const secret = "sk_test_51Nx8QeR2pT0yVh3uAbC";
      interface Asked {
        readonly status: string;
        readonly requestId: string;
        readonly file?: string;
      }
      const result = await run(
        Effect.gen(function* () {
          const { threadId } = yield* invoke<{ threadId: string }>("threads.create", {
            folder: folder(),
            modelSelection: scripted,
            accessMode: "approval-required",
          });
          yield* invoke("threads.send", { threadId, text: "Check billing" });
          const turn = yield* nextTurn(threadId);
          const { url: mcp = "", authorization = "" } = turn.mcp ?? {};
          const agent = yield* Effect.promise(() => connect(mcp, authorization));
          const ask = (name: string) =>
            Effect.promise(async () => {
              const input = { name, reason: "To place a test order" };
              const { text } = await agent.call("threads_requestSecret", input);
              return JSON.parse(text) as Asked;
            });
          const waiting = Effect.gen(function* () {
            const items = yield* invoke<{
              projection: {
                turnItems: ReadonlyArray<{ id: string; label?: string; type: string }>;
              };
            }>("threads.get", { threadId });
            return items.projection.turnItems.filter(({ type }) => type === "secret_request");
          });
          const asked = yield* Effect.forkScoped(ask("STRIPE_SECRET_KEY"));
          yield* threadState(threadId, {
            snapshot: () => false,
            event: ({ type, payload }) =>
              type === "turn-item.updated" &&
              (payload as { type?: string }).type === "secret_request",
          });
          const [request] = yield* waiting;
          const { threads } = yield* invoke<{ threads: ReadonlyArray<{ threadId: string }> }>(
            "threads.list",
            { waitingForPerson: true },
          );
          yield* Effect.promise(() =>
            agent.call("threads_answerSecret", { threadId, requestId: request?.id, value: "x" }),
          );
          yield* invoke("threads.answerSecret", {
            threadId,
            requestId: request?.id,
            value: secret,
          });
          const saved = yield* Fiber.join(asked);
          yield* invoke("scripted.text", {
            turn: turn.turn,
            itemId: "said",
            text: `I used ${secret} for it.`,
            completed: true,
          });
          const keep = (value: string) =>
            invoke<{ file: string }>("threads.keepSecret", { name: "DOOR_CODE", value });
          const refused = yield* Effect.forEach(["739", "opens"], (value) =>
            Effect.flip(keep(value)),
          );
          yield* keep("7391");
          yield* invoke("scripted.text", {
            turn: turn.turn,
            itemId: "short",
            text: "Door 17391 opens with 7391.",
            completed: true,
          });
          yield* complete(turn.turn);
          yield* invoke("threads.wait", { threadId, timeoutSeconds: 60 });
          const read = JSON.stringify(
            yield* invoke("threads.read", { threadId, view: "activity" }),
          );
          const waits = threads.some((each) => each.threadId === threadId);
          return { waits, saved, read, refused: refused.map(String) };
        }),
      );
      expect(result.waits).toBe(true);
      expect(result.saved.status).toBe("saved");
      const file = result.saved.file ?? "";
      expect(NodePath.basename(file)).toBe("STRIPE_SECRET_KEY");
      expect(NodeFS.readFileSync(file, "utf8")).toBe(secret);
      expect(NodeFS.statSync(file).mode & 0o777).toBe(0o600);
      expect(result.read).toContain("I used [secret] for it.");
      expect(result.read).not.toContain(secret);
      expect(result.read).toContain("Door 17391 opens with [secret].");
      for (const reason of result.refused) expect(reason).toContain("too short to keep out");
    },
  );
});
