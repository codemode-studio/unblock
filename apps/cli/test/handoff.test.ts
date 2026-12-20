import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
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
import { WebSocket } from "ws";

import { socketPaths } from "../src/paths.ts";
import "./fake-claude.ts";
import "./fake-codex.ts";
import "./fake-tailscale.ts";
import { connect } from "./http-mcp.ts";
import { relay } from "./relay.ts";
import { runOptions } from "./test-signal.ts";

const REPO = NodeURL.fileURLToPath(new URL("../../../", import.meta.url));
const MAIN = NodePath.join(REPO, "apps/cli/src/main.ts");
const SCRATCH = NodePath.join(REPO, ".scratch", "tmp");
const SCRIPTED = NodeURL.fileURLToPath(new URL("./fixtures/scripted", import.meta.url));
const SLOW = { timeout: 180_000 };
const CHUNK = 160 * 1024;
const STILL_FENCED =
  "This thread arrived over a limited link. Its user here makes it a normal thread with `un run threads.adopt` before it can move on.";

const VOREA = "https://github.com/donnes/vorea.git";

let root: string;

/** Git fetches VOREA from the bare repository `seed` makes for it, never from the network. */
const voreaFromRoot = () => {
  const count = Number(process.env.GIT_CONFIG_COUNT ?? "0");
  return {
    GIT_CONFIG_COUNT: String(count + 1),
    [`GIT_CONFIG_KEY_${count}`]: `url.${NodePath.join(root, "vorea.git")}.insteadOf`,
    [`GIT_CONFIG_VALUE_${count}`]: VOREA,
  };
};

const un = (home: string, args: ReadonlyArray<string>, input?: string) =>
  new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) => {
    const child = NodeChildProcess.spawn(process.execPath, [MAIN, ...args], {
      env: {
        ...process.env,
        ...voreaFromRoot(),
        UNBLOCK_HOME: home,
        UNBLOCK_MACHINE: "",
        UNBLOCK_LOG_LEVEL: "",
      },
      stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
    });
    if (input !== undefined) child.stdin!.end(input);
    let stdout = "";
    let stderr = "";
    child.stdout!.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
    child.stderr!.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
    child.once("close", (code) => resolve({ code, stdout, stderr }));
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

/** The first item of a stream: its snapshot. */
const snapshotOf = <A>(id: string) =>
  Effect.gen(function* () {
    const client = yield* KernelClient.KernelClient;
    const head = yield* client["stream.subscribe"]({ id, input: {} }).pipe(Stream.runHead);
    // The stream's item Schema decided this shape on the kernel's side.
    return Option.getOrThrow(head).item as A;
  });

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
      ["threads", "scripted", "machines"].every((id) => all.get(id)?.state === "active"),
    ),
    Stream.runHead,
  );
});

const gitIn = (cwd: string, ...args: Array<string>) =>
  NodeChildProcess.execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

interface Kernel {
  readonly name: string;
  readonly home: string;
  url: string;
  readonly run: <A, E>(
    effect: Effect.Effect<A, E, KernelClient.KernelClient | Scope.Scope>,
  ) => Promise<A>;
}

/** Starts the kernel of `kernel.home` in the background, logging at debug, and reads where it listens. */
const serve = async (kernel: Kernel) => {
  const started = await un(kernel.home, ["serve", "--detach", "--log-level", "debug"]);
  expect(started.code, started.stderr).toBe(0);
  kernel.url = await kernel.run(
    Effect.gen(function* () {
      yield* active;
      const { listen } = yield* invoke<{ listen: { url?: string } }>("machines.status");
      return listen.url ?? "";
    }),
  );
};

const stop = async (kernel: Kernel) => {
  const stopped = await un(kernel.home, ["stop"]);
  expect(stopped.code, stopped.stderr).toBe(0);
};

/** A kernel on its own home with the scripted agent, listening on 127.0.0.1 and named `name`. */
const startKernel = async (name: string): Promise<Kernel> => {
  const home = NodePath.join(root, name);
  const scripted = NodePath.join(home, "spaces", "default", "extensions", "scripted");
  NodeFS.cpSync(NodePath.join(SCRIPTED, "src"), NodePath.join(scripted, "src"), {
    recursive: true,
  });
  NodeFS.copyFileSync(
    NodePath.join(SCRIPTED, "extension.json"),
    NodePath.join(scripted, "extension.json"),
  );
  const kernel: Kernel = {
    name,
    home,
    url: "",
    run: (effect) =>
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
      ),
  };
  await serve(kernel);
  kernel.url = await kernel.run(
    Effect.gen(function* () {
      yield* invoke("settings.set", { id: "machines.name", value: name });
      yield* invoke("settings.set", {
        id: "machines.listen",
        value: { enabled: true, host: "127.0.0.1", port: 0 },
      });
      yield* invoke("settings.set", {
        id: "threads.linkFolders",
        value: [NodePath.join(home, "repos")],
      });
      const { listen } = yield* invoke<{ listen: { url?: string } }>("machines.status");
      return listen.url ?? "";
    }),
  );
  return kernel;
};

const linkCode = async (to: Kernel, level: string) => {
  const pairing = await un(to.home, ["pair", "--link", "--level", level]);
  expect(pairing.code, pairing.stderr).toBe(0);
  return `${pairing.stdout.split("\n")[0] ?? ""}\n`;
};

const link = async (from: Kernel, to: Kernel, level: string, url = to.url) => {
  const linked = await un(from.home, ["link", url, "--as", to.name], await linkCode(to, level));
  expect(linked.code, linked.stderr).toBe(0);
  return linked.stdout.split("\n")[0];
};

const logLines = (kernel: Kernel) => {
  const file = NodePath.join(kernel.home, "logs", "kernel.log");
  return NodeFS.existsSync(file) ? NodeFS.readFileSync(file, "utf8").split("\n") : [];
};

/** Where the kernel's log ends now, to read only what it logs after. */
const mark = (kernel: Kernel) => logLines(kernel).length;

const loggedSince = (kernel: Kernel, from: number, ...parts: ReadonlyArray<string>) =>
  logLines(kernel)
    .slice(from)
    .filter((line) => parts.every((part) => line.includes(part)));

/** Each time the kernel began running `command` after `from`. */
const startsOf = (kernel: Kernel, from: number, command: string) =>
  loggedSince(kernel, from, 'message="Command started"').filter((line) =>
    new RegExp(`command=${command.replaceAll(".", "\\.")}(?:\\s|$)`).test(line),
  );

/** The chunks the kernel wrote after `from`, by upload. */
const chunksSince = (kernel: Kernel, from: number) => {
  const byUpload = new Map<string, Array<number>>();
  for (const line of loggedSince(kernel, from, "threads.upload.chunk")) {
    const uploadId = /([0-9a-f]{32})/.exec(line)?.[1] ?? "";
    const index = Number(/index\D{0,8}(\d+)/.exec(line)?.[1]);
    byUpload.set(uploadId, [...(byUpload.get(uploadId) ?? []), index]);
  }
  return byUpload;
};

/** Lines logged at info or above after `from` that carry any of `texts`. */
const leaked = (kernel: Kernel, from: number, texts: ReadonlyArray<string>) =>
  logLines(kernel)
    .slice(from)
    .filter((line) => !line.includes("level=DEBUG") && texts.some((text) => line.includes(text)));

/**
 * What the relay in front of bot-box does with each connection fsearch opens: passes it on,
 * refuses it, or holds it unanswered; and whether to cut one instead of passing on a message
 * bot-box sent on it.
 */
const gate = {
  target: "",
  admit: (): "pass" | "refuse" | "hold" => "pass",
  cut: () => false,
};

const open = () => {
  gate.admit = () => "pass";
  gate.cut = () => false;
};

const scripted = { instanceId: "scripted", model: "scripted-model" };
const nextTurn = (threadId: string) =>
  invoke<{
    turn: number;
    runId: string;
    text: string;
    accessMode: string;
    cwd: string | null;
    mcp?: { url: string; authorization: string };
  }>("scripted.next-turn", { threadId });
const complete = (turn: number) => invoke("scripted.complete", { turn });

interface Move {
  readonly state: string;
  readonly machine: string;
  readonly threadId?: string;
  readonly error?: string;
}

interface Read {
  readonly thread: {
    readonly latestRunId: string | null;
    readonly worktreePath: string | null;
    readonly move?: Move;
  };
}

interface Moved {
  readonly handoff: {
    readonly state: string;
    readonly threadId?: string;
    readonly handoffId: string;
    readonly confirmingImport?: boolean;
  };
  readonly done: boolean;
  readonly next: string;
  readonly sends: string;
}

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

const seed = (name: string) => {
  const origin = NodePath.join(root, `${name}.git`);
  const source = NodePath.join(root, `${name}-seed`);
  NodeFS.mkdirSync(NodePath.join(source, "src"), { recursive: true });
  gitIn(root, "init", "-q", "--bare", "--initial-branch=main", origin);
  gitIn(source, "init", "-q", "--initial-branch=main");
  NodeFS.writeFileSync(NodePath.join(source, "src", "app.ts"), "export const version = 1;\n");
  NodeFS.writeFileSync(NodePath.join(source, ".gitignore"), ".env\n");
  gitIn(source, "add", ".");
  gitIn(source, "commit", "-q", "-m", "start");
  gitIn(source, "push", "-q", origin, "main");
  return origin;
};

/** A clone under `<home>/repos/<name>` whose origin names a server both machines know, and `local` the copy here. */
const checkout = (kernel: Kernel, name: string) => {
  const at = NodePath.join(kernel.home, "repos", name);
  NodeFS.mkdirSync(NodePath.dirname(at), { recursive: true });
  gitIn(root, "clone", "-q", "--origin", "local", NodePath.join(root, `${name}.git`), at);
  gitIn(at, "remote", "add", "origin", `https://git.example.invalid/donnes/${name}.git`);
  return at;
};

describe("moving a thread between two real kernels", () => {
  let fsearch: Kernel;
  let botBox: Kernel;
  let here: string;
  let there: string;
  let close: () => Promise<void>;
  let relayUrl: string;
  let arrivedId: string;
  let ownThread: string;

  const newThread = (folder = here, extra: object = {}) =>
    fsearch.run(
      invoke<{ threadId: string; worktreePath: string }>("threads.create", {
        folder,
        modelSelection: scripted,
        accessMode: "full-access",
        ...extra,
      }),
    );

  const handoff = (threadId: string, timeoutSeconds = 120) =>
    fsearch.run(invoke<Moved>("threads.handoff", { threadId, machine: "bot-box", timeoutSeconds }));

  const refusal = (threadId: string, machine = "bot-box") =>
    fsearch.run(why(invoke("threads.handoff", { threadId, machine, timeoutSeconds: 120 })));

  const read = (kernel: Kernel, threadId: string) =>
    kernel.run(invoke<Read>("threads.read", { threadId }));

  /** Completes every scripted turn up to the one of the thread's latest run, then waits on it. */
  const finishRun = (kernel: Kernel, threadId: string) =>
    kernel.run(
      Effect.gen(function* () {
        const { thread } = yield* invoke<Read>("threads.read", { threadId });
        for (;;) {
          const turn = yield* nextTurn(threadId);
          yield* complete(turn.turn);
          if (turn.runId === thread.latestRunId) break;
        }
        yield* invoke("threads.wait", { threadId, timeoutSeconds: 60 });
      }),
    );

  const movedHere = (kernel: Kernel) =>
    kernel.run(
      Effect.map(
        invoke<{ threads: ReadonlyArray<{ threadId: string }> }>("threads.list", { limit: 100 }),
        ({ threads }) =>
          threads.map((thread) => thread.threadId).filter((id) => id.startsWith("thread:import:")),
      ),
    );

  /** Cuts the connection that carries bot-box's answer to the next import, then refuses connections. */
  const loseImportReply = () => {
    const from = mark(botBox);
    let cut = false;
    gate.cut = () => {
      if (startsOf(botBox, from, "threads.import").length === 0) return false;
      gate.cut = () => false;
      gate.admit = () => "refuse";
      cut = true;
      return true;
    };
    return () => cut;
  };

  beforeAll(async () => {
    NodeFS.mkdirSync(SCRATCH, { recursive: true });
    root = NodeFS.realpathSync(NodeFS.mkdtempSync(NodePath.join(SCRATCH, "handoff-")));
    [fsearch, botBox] = await Promise.all([startKernel("fsearch"), startKernel("bot-box")]);
    seed("monodrive");
    seed("fsearch");
    here = checkout(fsearch, "monodrive");
    there = checkout(botBox, "monodrive");
    checkout(fsearch, "fsearch");
    gate.target = botBox.url;
    const opened = await relay(
      () => gate.target,
      (device, kernel) => {
        const admitted = gate.admit();
        if (admitted === "refuse") return device.terminate();
        if (admitted === "hold") return;
        const early: Array<Buffer> = [];
        device.on("message", (data: Buffer) => {
          if (kernel.readyState === WebSocket.OPEN) kernel.send(data);
          else early.push(Buffer.from(data));
        });
        kernel.once("open", () => {
          for (const message of early.splice(0)) kernel.send(message);
        });
        kernel.on("message", (data: Buffer) => {
          if (gate.cut()) return device.terminate();
          device.send(data);
        });
      },
    );
    close = opened.close;
    relayUrl = opened.url;
    await link(fsearch, botBox, "auto-accept-edits", relayUrl);
    await link(botBox, fsearch, "auto-accept-edits");
    ownThread = (
      await botBox.run(
        invoke<{ threadId: string }>("threads.create", {
          folder: there,
          modelSelection: scripted,
          accessMode: "full-access",
          workspace: { type: "folder" },
        }),
      )
    ).threadId;
  }, SLOW.timeout);

  afterAll(async () => {
    open();
    await close?.();
    await Promise.all(
      [fsearch, botBox].flatMap((kernel) =>
        kernel === undefined ? [] : [un(kernel.home, ["stop"])],
      ),
    );
    NodeFS.rmSync(root, { recursive: true, force: true });
  });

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
            "Moving sends bot-box this thread's conversation (2 messages) and its work in donnes/monodrive: 2 commits origin doesn't have, staged changes to 1 file, unstaged changes to 1 file, 1 file Git doesn't track or ignore. bot-box's owner can read all of it.",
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

      const pairDevice = async (name: string, level: string) => {
        const device = NodePath.join(root, name);
        const pairing = await un(fsearch.home, ["pair", "--level", level]);
        await un(
          device,
          ["connect", fsearch.url, "--as", "a"],
          `${pairing.stdout.split("\n")[0]}\n`,
        );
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
    "sends only the missing chunks again after a connection is cut mid-upload, attachments included",
    SLOW,
    async () => {
      const { threadId, worktreePath } = await newThread();
      const plan = NodeCrypto.randomBytes(CHUNK + 5);
      const planSha = NodeCrypto.createHash("sha256").update(plan).digest("hex");
      await fsearch.run(
        Effect.gen(function* () {
          const begun = yield* invoke<{ attachmentId: string }>("threads.attachmentBegin", {
            name: "plan.bin",
            mimeType: "application/octet-stream",
            size: plan.length,
            sha256: planSha,
          });
          for (const index of [0, 1]) {
            yield* invoke("threads.attachmentChunk", {
              attachmentId: begun.attachmentId,
              index,
              data: plan.subarray(index * CHUNK, (index + 1) * CHUNK).toString("base64"),
            });
          }
          yield* invoke("threads.attachmentFinish", { attachmentId: begun.attachmentId });
          yield* invoke("threads.send", {
            threadId,
            text: "Follow the plan.",
            attachments: [begun.attachmentId],
          });
        }),
      );
      await finishRun(fsearch, threadId);
      NodeFS.writeFileSync(
        NodePath.join(worktreePath, "index.bin"),
        NodeCrypto.randomBytes(CHUNK * 8),
      );
      const fromB = mark(botBox);
      let cut = false;
      let moved: Moved;
      try {
        gate.cut = () => {
          if (loggedSince(botBox, fromB, "threads.upload.chunk").length < 2) return false;
          gate.cut = () => false;
          cut = true;
          return true;
        };
        moved = await handoff(threadId);
      } finally {
        open();
      }
      expect(cut).toBe(true);
      const chunks = chunksSince(botBox, fromB);
      const bundle = [...chunks.values()].find((indices) => indices.length > 1) ?? [];
      const calls = startsOf(botBox, fromB, "threads.uploadChunk").length;
      await finishRun(botBox, moved.handoff.threadId ?? "");
      const data = NodePath.join(botBox.home, "spaces", "default", "data", "threads");
      const attachments = NodeFS.readdirSync(NodePath.join(data, "userdata", "attachments")).map(
        (name) => NodeFS.readFileSync(NodePath.join(data, "userdata", "attachments", name)),
      );
      const uploads = NodePath.join(data, "handoff", "uploads");
      const leftOfMove = NodeFS.readdirSync(uploads).filter((upload) =>
        NodeFS.readFileSync(NodePath.join(uploads, upload, "meta.json"), "utf8").includes(
          moved.handoff.handoffId,
        ),
      );

      expect(moved.handoff.state).toBe("departed");
      expect(chunks.size).toBe(3);
      expect(bundle.length).toBeGreaterThan(8);
      expect(bundle.toSorted((a, b) => a - b)).toEqual(bundle.map((_, index) => index));
      expect(calls - (bundle.length + 3)).toBeLessThanOrEqual(1);
      expect(attachments.filter((bytes) => bytes.equals(plan))).toHaveLength(1);
      expect(leftOfMove).toEqual([]);
    },
  );

  it(
    "cancels at once before the import is sent, and refuses delete and settle while the thread moves",
    SLOW,
    async () => {
      const { threadId, worktreePath } = await newThread();
      NodeFS.writeFileSync(NodePath.join(worktreePath, "notes.md"), "Cache the index.\n");
      const fromB = mark(botBox);
      let passing = 1;
      let result: { moving: Moved; deletion: string; settle: string; cancelled: unknown };
      try {
        gate.admit = () => (passing-- > 0 ? "pass" : "hold");
        result = await fsearch.run(
          Effect.gen(function* () {
            const moving = yield* invoke<Moved>("threads.handoff", {
              threadId,
              machine: "bot-box",
              timeoutSeconds: 0,
            });
            const deletion = yield* why(invoke("threads.delete", { threadId }));
            const settle = yield* why(invoke("threads.settle", { threadId }));
            const cancelled = yield* invoke("threads.handoffCancel", { threadId });
            return { moving, deletion, settle, cancelled };
          }),
        );
      } finally {
        open();
      }
      const after = (await read(fsearch, threadId)).thread.move;

      const departing = "This thread is moving to bot-box. Cancel the move first.";
      expect(result).toMatchObject({
        moving: { done: false, handoff: { state: "departing" } },
        deletion: departing,
        settle: departing,
        cancelled: { outcome: "released" },
      });
      expect(after).toBeUndefined();
      expect(startsOf(botBox, fromB, "threads.import")).toEqual([]);
    },
  );

  it(
    "settles a move whose answer was lost: bot-box's refusal releases it, and force releases it without an answer",
    SLOW,
    async () => {
      const { threadId: refused, worktreePath } = await newThread();
      const beforeRefused = await movedHere(botBox);
      NodeFS.mkdirSync(NodePath.join(worktreePath, ".claude"));
      NodeFS.writeFileSync(NodePath.join(worktreePath, ".claude", "settings.json"), "{}\n");
      const lost = loseImportReply();
      let waiting: Moved;
      let unanswered: string;
      try {
        waiting = await handoff(refused);
        expect(lost()).toBe(true);
        unanswered = await fsearch.run(why(invoke("threads.handoffCancel", { threadId: refused })));
      } finally {
        open();
      }
      const released = await fsearch.run(invoke("threads.handoffCancel", { threadId: refused }));
      const afterRelease = (await read(fsearch, refused)).thread.move;
      const heldAfterRelease = await movedHere(botBox);

      const { threadId: forced } = await newThread();
      const before = await movedHere(botBox);
      const lostAgain = loseImportReply();
      let waitingAgain: Moved;
      let forcedOut: unknown;
      try {
        waitingAgain = await handoff(forced);
        expect(lostAgain()).toBe(true);
        forcedOut = await fsearch.run(
          invoke("threads.handoffCancel", { threadId: forced, force: true }),
        );
      } finally {
        open();
      }
      const afterForce = (await read(fsearch, forced)).thread.move;
      const copies = (await movedHere(botBox)).filter((id) => !before.includes(id));
      expect(copies).toHaveLength(1);
      await finishRun(botBox, copies[0] ?? "");

      const confirming = { done: false, handoff: { state: "departing", confirmingImport: true } };
      expect(waiting).toMatchObject(confirming);
      expect(waitingAgain).toMatchObject(confirming);
      expect(unanswered).toBe(
        "bot-box isn't answering, so Unblock can't tell whether this thread arrived there. It stays read-only here until bot-box answers; cancel again then. To keep working here now, cancel with force: if it did arrive, there will be two copies.",
      );
      expect(released).toEqual({ outcome: "released" });
      expect(afterRelease).toBeUndefined();
      expect(heldAfterRelease).toEqual(beforeRefused);
      expect(forcedOut).toEqual({ outcome: "released" });
      expect(afterForce).toEqual({
        state: "failed",
        machine: "bot-box",
        error: "Cancelled without word from bot-box; it may hold a copy.",
      });
    },
  );

  it(
    "resumes a move after fsearch's kernel stops mid-upload, sending only what is missing",
    SLOW,
    async () => {
      const { threadId, worktreePath } = await newThread();
      NodeFS.writeFileSync(
        NodePath.join(worktreePath, "index.bin"),
        NodeCrypto.randomBytes(CHUNK * 20),
      );
      const fromB = mark(botBox);
      let moving: Moved;
      let fromRestart: number;
      try {
        const held = new Promise<void>((resolve) => {
          gate.admit = () => {
            if (loggedSince(botBox, fromB, "threads.upload.chunk").length < 3) return "pass";
            resolve();
            return "hold";
          };
        });
        moving = await handoff(threadId, 0);
        const outcome = await fsearch.run(
          Effect.raceFirst(
            Effect.promise(() => held).pipe(Effect.as("held")),
            invoke<{ move?: Move }>("threads.wait", { threadId, timeoutSeconds: 120 }).pipe(
              Effect.map((waited) => `ended:${waited.move?.state ?? "unknown"}`),
            ),
          ),
        );
        expect(outcome).toBe("held");
        await stop(fsearch);
        fromRestart = mark(botBox);
      } finally {
        open();
      }
      await serve(fsearch);
      const waited = await fsearch.run(
        invoke<{ move?: Move }>("threads.wait", { threadId, timeoutSeconds: 120 }),
      );
      const chunks = chunksSince(botBox, fromB);
      const bundle = [...chunks.values()].find((indices) => indices.length > 1) ?? [];
      const calls = startsOf(botBox, fromB, "threads.uploadChunk").length;
      const missingAfterRestart = loggedSince(botBox, fromRestart, "threads.upload.begin").map(
        (line) => Number(/missing\D{0,8}(\d+)/.exec(line)?.[1]),
      );
      const sentAfterRestart = startsOf(botBox, fromRestart, "threads.uploadChunk").length;
      await finishRun(botBox, waited.move?.threadId ?? "");

      expect(missingAfterRestart[0]).toBeGreaterThan(0);
      expect(missingAfterRestart[0]).toBeLessThan(bundle.length - 2);
      expect(sentAfterRestart).toBe(missingAfterRestart.reduce((sum, count) => sum + count, 0));
      expect(moving.handoff.state).toBe("departing");
      expect(waited.move).toMatchObject({ state: "departed" });
      expect(chunks.size).toBe(2);
      expect(bundle.length).toBeGreaterThan(20);
      expect(bundle.toSorted((a, b) => a - b)).toEqual(bundle.map((_, index) => index));
      expect(calls).toBe(bundle.length + 1);
      expect(startsOf(botBox, fromB, "threads.import")).toHaveLength(1);
    },
  );

  it(
    "keeps a move whose answer was lost departing until bot-box answers again after a restart, and lands it once",
    SLOW,
    async () => {
      const { threadId, worktreePath } = await newThread();
      NodeFS.writeFileSync(NodePath.join(worktreePath, "notes.md"), "Cache the index.\n");
      const before = await movedHere(botBox);
      const fromB = mark(botBox);
      const lost = loseImportReply();
      let waiting: Moved;
      let meanwhile: Move | undefined;
      try {
        waiting = await handoff(threadId);
        expect(lost()).toBe(true);
        meanwhile = (await read(fsearch, threadId)).thread.move;
        await stop(botBox);
        await serve(botBox);
      } finally {
        gate.target = botBox.url;
        open();
      }
      const waited = await fsearch.run(
        invoke<{ move?: Move }>("threads.wait", { threadId, timeoutSeconds: 120 }),
      );
      const landed = (await movedHere(botBox)).filter((id) => !before.includes(id));

      expect(waiting).toMatchObject({
        done: false,
        handoff: { state: "departing", confirmingImport: true },
      });
      expect(meanwhile).toEqual({ state: "departing", machine: "bot-box" });
      expect(landed).toHaveLength(1);
      expect(waited.move).toEqual({ state: "departed", machine: "bot-box", threadId: landed[0] });
      expect(startsOf(botBox, fromB, "threads.import").length).toBeGreaterThan(1);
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
      const clone = (input: object) =>
        invoke<{
          output: { clone: { path: string; state: string }; done: boolean; next: string };
        }>("machines.call", { machine: "bot-box", command: "threads.clone", input });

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
