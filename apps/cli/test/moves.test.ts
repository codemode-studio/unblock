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
import * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";

import { socketPaths } from "../src/paths.ts";
import "./fake-claude.ts";
import "./fake-codex.ts";
import "./fake-tailscale.ts";
import { connect } from "./http-mcp.ts";

const REPO = NodeURL.fileURLToPath(new URL("../../../", import.meta.url));
const MAIN = NodePath.join(REPO, "apps/cli/src/main.ts");
const SCRATCH = NodePath.join(REPO, ".scratch", "tmp");
const SCRIPTED = NodeURL.fileURLToPath(new URL("./fixtures/scripted", import.meta.url));
const SLOW = { timeout: 180_000 };
const REMOTE = "https://git.example.invalid/donnes/monodrive.git";

const children: Array<NodeChildProcess.ChildProcess> = [];
let root: string;

afterAll(async () => {
  await Promise.all(
    children.splice(0).map((child) => {
      if (child.exitCode !== null || child.signalCode !== null) return undefined;
      const exited = new Promise((resolve) => child.once("exit", resolve));
      child.kill();
      return exited;
    }),
  );
  NodeFS.rmSync(root, { recursive: true, force: true });
});

const invoke = <A>(id: string, input: unknown = {}) =>
  Effect.gen(function* () {
    const client = yield* KernelClient.KernelClient;
    // The command's output Schema decided this shape on the kernel's side.
    return (yield* client["command.invoke"]({ id, input })) as A;
  });

const why = <A, E extends { readonly message: string }, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.map(Effect.flip(effect), (error) =>
    "reason" in error && typeof error.reason === "string" ? error.reason : error.message,
  );

const active = (ids: ReadonlyArray<string>) =>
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

const gitIn = (cwd: string, ...args: Array<string>) =>
  NodeChildProcess.execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

/** A kernel on its own home with the scripted agent, listening on 127.0.0.1 and named `name`. */
const startKernel = async (name: string) => {
  const home = NodePath.join(root, name);
  const scripted = NodePath.join(home, "spaces", "default", "extensions", "scripted");
  NodeFS.cpSync(NodePath.join(SCRIPTED, "src"), NodePath.join(scripted, "src"), {
    recursive: true,
  });
  NodeFS.copyFileSync(
    NodePath.join(SCRIPTED, "extension.json"),
    NodePath.join(scripted, "extension.json"),
  );
  const child = NodeChildProcess.spawn(process.execPath, [MAIN, "serve"], {
    env: { ...process.env, UNBLOCK_HOME: home },
    stdio: ["ignore", "pipe", "inherit"],
  });
  children.push(child);
  const lines = NodeReadline.createInterface({ input: child.stdout! });
  await new Promise<void>((resolve, reject) => {
    lines.on("line", (line) => {
      if (line.includes("Kernel listening")) resolve();
    });
    child.once("exit", (code) => reject(new Error(`The kernel exited with code ${code}.`)));
  });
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
  const url = await run(
    Effect.gen(function* () {
      yield* active(["threads", "scripted", "machines"]);
      yield* invoke("settings.set", { id: "machines.name", value: name });
      yield* invoke("settings.set", {
        id: "machines.listen",
        value: { enabled: true, host: "127.0.0.1", port: 0 },
      });
      const { listen } = yield* invoke<{ listen: { url?: string } }>("machines.status");
      return listen.url ?? "";
    }),
  );
  return { name, home, url, run };
};

type Kernel = Awaited<ReturnType<typeof startKernel>>;

const un = (home: string, args: ReadonlyArray<string>, input?: string) =>
  new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) => {
    const child = NodeChildProcess.spawn(process.execPath, [MAIN, ...args], {
      env: { ...process.env, UNBLOCK_HOME: home, UNBLOCK_MACHINE: "", UNBLOCK_LOG_LEVEL: "" },
      stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
    });
    if (input !== undefined) child.stdin!.end(input);
    let stdout = "";
    let stderr = "";
    child.stdout!.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
    child.stderr!.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
    child.once("close", (code) => resolve({ code, stdout, stderr }));
  });

/** A clone of the shared repository under `<home>/repos`, whose origin is one remote both know. */
const checkout = (kernel: Kernel) => {
  const origin = NodePath.join(root, "origin.git");
  if (!NodeFS.existsSync(origin)) {
    const seed = NodePath.join(root, "seed");
    NodeFS.mkdirSync(NodePath.join(seed, "src"), { recursive: true });
    gitIn(root, "init", "-q", "--bare", "--initial-branch=main", origin);
    gitIn(seed, "init", "-q", "--initial-branch=main");
    NodeFS.writeFileSync(NodePath.join(seed, "src", "app.ts"), "export const version = 1;\n");
    gitIn(seed, "add", ".");
    gitIn(seed, "commit", "-q", "-m", "start");
    gitIn(seed, "push", "-q", origin, "main");
  }
  const at = NodePath.join(kernel.home, "repos", "monodrive");
  NodeFS.mkdirSync(NodePath.dirname(at), { recursive: true });
  gitIn(root, "clone", "-q", "--origin", "local", origin, at);
  gitIn(at, "remote", "add", "origin", REMOTE);
  return at;
};

const scripted = { instanceId: "scripted", model: "scripted-model" };

interface Read {
  readonly thread: {
    readonly worktreePath: string | null;
    readonly branch: string | null;
    readonly move?: {
      readonly state: string;
      readonly machine: string;
      readonly threadId?: string;
    };
  };
}

/** Resolves once `folder` holds no attachment but pending uploads, as the folder reports changes. */
const gone = (folder: string) =>
  new Promise<void>((resolve, reject) => {
    const left = () => NodeFS.readdirSync(folder).some((name) => !name.startsWith("pending-"));
    const done = () => {
      watcher.close();
      clearTimeout(timer);
      resolve();
    };
    const watcher = NodeFS.watch(folder, () => {
      if (!left()) done();
    });
    const timer = setTimeout(() => {
      watcher.close();
      reject(new Error(`Attachments stayed in ${folder}.`));
    }, 60_000);
    if (!left()) done();
  });

/** What a checkout holds that a move carries: commits, staged and unstaged changes, untracked files. */
const stateOf = (worktree: string) => ({
  status: gitIn(worktree, "status", "--porcelain"),
  staged: gitIn(worktree, "diff", "--cached"),
  unstaged: gitIn(worktree, "diff"),
  log: gitIn(worktree, "log", "--format=%s", "-3"),
  untracked: NodeFS.readFileSync(NodePath.join(worktree, "notes.md"), "utf8"),
});

describe("moving a thread to a linked machine", () => {
  let fsearch: Kernel;
  let botBox: Kernel;
  let threadId: string;
  let worktree: string;

  beforeAll(async () => {
    NodeFS.mkdirSync(SCRATCH, { recursive: true });
    root = NodeFS.realpathSync(NodeFS.mkdtempSync(NodePath.join(SCRATCH, "moves-")));
    [fsearch, botBox] = await Promise.all([startKernel("fsearch"), startKernel("bot-box")]);
    const here = checkout(fsearch);
    checkout(botBox);
    await botBox.run(
      invoke("settings.set", {
        id: "threads.linkFolders",
        value: [NodePath.join(botBox.home, "repos")],
      }),
    );
    const pairing = await un(botBox.home, ["pair", "--link", "--level", "auto-accept-edits"]);
    expect(pairing.code, pairing.stderr).toBe(0);
    const linked = await un(
      fsearch.home,
      ["link", botBox.url, "--as", "bot-box"],
      `${pairing.stdout.split("\n")[0] ?? ""}\n`,
    );
    expect(linked.code, linked.stderr).toBe(0);
    const created = await fsearch.run(
      Effect.gen(function* () {
        const made = yield* invoke<{ threadId: string; worktreePath: string }>("threads.create", {
          folder: here,
          modelSelection: scripted,
          accessMode: "auto",
        });
        yield* invoke("threads.send", { threadId: made.threadId, text: "Make search faster." });
        const { turn } = yield* invoke<{ turn: number }>("scripted.next-turn");
        yield* invoke("scripted.complete", { turn });
        yield* invoke("threads.wait", { threadId: made.threadId, timeoutSeconds: 60 });
        return made;
      }),
    );
    threadId = created.threadId;
    worktree = created.worktreePath;
    const app = NodePath.join(worktree, "src", "app.ts");
    NodeFS.writeFileSync(app, "export const version = 2;\n");
    gitIn(worktree, "commit", "-q", "-am", "Bump the version");
    NodeFS.writeFileSync(app, "export const version = 3;\n");
    gitIn(worktree, "add", "src/app.ts");
    NodeFS.writeFileSync(app, "export const version = 4;\n");
    NodeFS.writeFileSync(NodePath.join(worktree, "notes.md"), "Cache the index.\n");
  }, SLOW.timeout);

  it(
    "refuses the thread's own agent, and moves the work and the conversation for a person",
    SLOW,
    async () => {
      const agentThread = await fsearch.run(
        Effect.gen(function* () {
          const made = yield* invoke<{ threadId: string }>("threads.create", {
            folder: NodePath.join(fsearch.home, "repos", "monodrive"),
            modelSelection: scripted,
            accessMode: "full-access",
          });
          yield* invoke("threads.send", { threadId: made.threadId, text: "Move yourself." });
          const turn = yield* invoke<{ mcp?: { url: string; authorization: string } }>(
            "scripted.next-turn",
          );
          return { ...made, turn };
        }),
      );
      const agent = await connect(
        agentThread.turn.mcp?.url ?? "",
        agentThread.turn.mcp?.authorization ?? "",
      );
      const byAgent = await agent.call("threads_handoff", {
        threadId: agentThread.threadId,
        machine: "bot-box",
      });
      expect(byAgent.isError).toBe(true);
      expect(byAgent.text).toContain("A thread's agent can't move its own thread. Ask the user");

      const before = stateOf(worktree);
      const options = await fsearch.run(
        invoke<{
          options: ReadonlyArray<{
            usable: boolean;
            targets: ReadonlyArray<unknown>;
            sends: string;
          }>;
        }>("threads.handoffOptions", { threadId, machine: "bot-box" }),
      );
      expect(options.options[0]?.usable).toBe(true);
      expect(options.options[0]?.targets).toHaveLength(1);
      expect(options.options[0]?.sends).toContain("2 commits origin doesn't have");

      const moved = await fsearch.run(
        invoke<{ handoff: { state: string; threadId: string }; done: boolean; sends: string }>(
          "threads.handoff",
          { threadId, machine: "bot-box", timeoutSeconds: 120 },
        ),
      );
      expect(moved.done).toBe(true);
      expect(moved.handoff.state).toBe("departed");
      expect(moved.sends).toBe(options.options[0]?.sends);

      const there = await botBox.run(
        invoke<Read>("threads.read", { threadId: moved.handoff.threadId }),
      );
      expect(there.thread.worktreePath).not.toBeNull();
      expect(stateOf(there.thread.worktreePath ?? "")).toEqual(before);
      const history = await botBox.run(
        invoke<{ items: ReadonlyArray<{ text: string | null }> }>("threads.read", {
          threadId: moved.handoff.threadId,
          afterPosition: -1,
        }),
      );
      expect(history.items.some((item) => item.text === "Make search faster.")).toBe(true);

      const source = await fsearch.run(
        Effect.gen(function* () {
          const read = yield* invoke<Read>("threads.read", { threadId });
          const waited = yield* invoke<{ next: string; timedOut: boolean }>("threads.wait", {
            threadId,
            timeoutSeconds: 0,
          });
          const send = yield* why(invoke("threads.send", { threadId, text: "Still here?" }));
          const rename = yield* why(invoke("threads.rename", { threadId, title: "Elsewhere" }));
          const deletion = yield* why(invoke("threads.delete", { threadId }));
          return { read, waited, send, rename, deletion };
        }),
      );
      expect(source.read.thread.move).toEqual({
        state: "departed",
        machine: "bot-box",
        threadId: moved.handoff.threadId,
      });
      expect(source.read.thread.worktreePath).toBe(worktree);
      expect(NodeFS.existsSync(worktree)).toBe(true);
      expect(source.waited.timedOut).toBe(false);
      expect(source.waited.next).toBe(
        `This thread continues on bot-box as ${moved.handoff.threadId}: wait there with machines.call threads.wait.`,
      );
      expect(source.send).toContain("This thread moved to bot-box");
      expect(source.rename).toContain("This thread moved to bot-box");
      expect(source.deletion).toContain("This thread moved to bot-box with its work");
    },
  );
  it(
    "moves a message's attachments, which the continuation of its stopped run carries there, and deleting the thread there removes them",
    SLOW,
    async () => {
      const bytes = Buffer.from("Cache the index.\n");
      const sha256 = NodeCrypto.createHash("sha256").update(bytes).digest("hex");
      const sent = await fsearch.run(
        Effect.gen(function* () {
          const made = yield* invoke<{ threadId: string }>("threads.create", {
            folder: NodePath.join(fsearch.home, "repos", "monodrive"),
            modelSelection: scripted,
            accessMode: "auto",
          });
          const begun = yield* invoke<{ attachmentId: string }>("threads.attachmentBegin", {
            name: "plan.md",
            mimeType: "text/markdown",
            size: bytes.length,
            sha256,
          });
          yield* invoke("threads.attachmentChunk", {
            attachmentId: begun.attachmentId,
            index: 0,
            data: bytes.toString("base64"),
          });
          yield* invoke("threads.attachmentFinish", { attachmentId: begun.attachmentId });
          yield* invoke("threads.send", {
            threadId: made.threadId,
            text: "Follow the plan.",
            attachments: [begun.attachmentId],
          });
          yield* invoke("scripted.next-turn");
          yield* invoke("threads.interrupt", { threadId: made.threadId });
          yield* invoke("threads.wait", { threadId: made.threadId, timeoutSeconds: 60 });
          const options = yield* invoke<{
            options: ReadonlyArray<{ sends: string; stays: string }>;
          }>("threads.handoffOptions", { threadId: made.threadId, machine: "bot-box" });
          const moved = yield* invoke<{ handoff: { threadId: string }; done: boolean }>(
            "threads.handoff",
            { threadId: made.threadId, machine: "bot-box", timeoutSeconds: 120 },
          );
          return { options, moved };
        }),
      );
      const arrived = sent.moved.handoff.threadId;
      const attachments = NodePath.join(
        botBox.home,
        "spaces",
        "default",
        "data",
        "threads",
        "userdata",
        "attachments",
      );
      const kept = () =>
        NodeFS.existsSync(attachments)
          ? NodeFS.readdirSync(attachments).filter((name) => !name.startsWith("pending-"))
          : [];
      const there = await botBox.run(
        Effect.gen(function* () {
          const { thread } = yield* invoke<{ thread: { latestRunId: string | null } }>(
            "threads.read",
            { threadId: arrived },
          );
          for (;;) {
            const turn = yield* invoke<{
              turn: number;
              runId: string;
              attachments: ReadonlyArray<{ name: string; sha256: string | null }>;
            }>("scripted.next-turn");
            yield* invoke("scripted.complete", { turn: turn.turn });
            if (turn.runId === thread.latestRunId) return turn;
          }
        }),
      );
      const stored = kept();
      const history = await botBox.run(
        invoke<{ items: ReadonlyArray<{ text: string | null }> }>("threads.read", {
          threadId: arrived,
          afterPosition: -1,
        }),
      );
      await botBox.run(
        Effect.gen(function* () {
          yield* invoke("threads.wait", { threadId: arrived, timeoutSeconds: 60 });
          yield* invoke("threads.delete", { threadId: arrived });
        }),
      );

      expect(sent.moved.done).toBe(true);
      expect(sent.options.options[0]?.sends).toContain("with its newest attachment of 1 KiB");
      expect(sent.options.options[0]?.stays).not.toContain("attachments");
      expect(there.attachments).toEqual([{ ...there.attachments[0], name: "plan.md", sha256 }]);
      expect(
        history.items.some(
          (item) =>
            item.text?.startsWith("Follow the plan.") === true &&
            item.text.includes(`[Attached, kept on this machine at: plan.md (${attachments}/`),
        ),
      ).toBe(true);
      expect(stored).toHaveLength(1);
      await gone(attachments);
    },
  );
});
