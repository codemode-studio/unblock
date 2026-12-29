import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import * as KernelClient from "@unblock/client";
import type { ExtensionStatus } from "@unblock/contracts/extension";
import * as NodeSocket from "@effect/platform-node/NodeSocket";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { afterAll, beforeAll, expect } from "vite-plus/test";
import { WebSocket } from "ws";

import { socketPaths } from "../src/paths.ts";
import "./fake-claude.ts";
import "./fake-codex.ts";
import "./fake-tailscale.ts";
import { relay } from "./relay.ts";
import { runOptions } from "./test-signal.ts";

const REPO = NodeURL.fileURLToPath(new URL("../../../", import.meta.url));

const MAIN = NodePath.join(REPO, "apps/cli/src/main.ts");

const SCRATCH = NodePath.join(REPO, ".scratch", "tmp");

const SCRIPTED = NodeURL.fileURLToPath(new URL("./fixtures/scripted", import.meta.url));

export const SLOW = { timeout: 180_000 };

export const VOREA = "https://github.com/donnes/vorea.git";

export let root: string;

/** Git fetches VOREA from the bare repository `seed` makes for it, never from the network. */
const voreaFromRoot = () => {
  const count = Number(process.env.GIT_CONFIG_COUNT ?? "0");
  return {
    GIT_CONFIG_COUNT: String(count + 1),
    [`GIT_CONFIG_KEY_${count}`]: `url.${NodePath.join(root, "vorea.git")}.insteadOf`,
    [`GIT_CONFIG_VALUE_${count}`]: VOREA,
  };
};

export const un = (home: string, args: ReadonlyArray<string>, input?: string) =>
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

export const invoke = <A>(id: string, input: unknown = {}) =>
  Effect.gen(function* () {
    const client = yield* KernelClient.KernelClient;
    // The command's output Schema decided this shape on the kernel's side.
    return (yield* client["command.invoke"]({ id, input })) as A;
  });

export const why = <A, E extends { readonly message: string }, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.map(Effect.flip(effect), (error) =>
    "reason" in error && typeof error.reason === "string" ? error.reason : error.message,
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
      ["threads", "scripted", "machines"].every((id) => all.get(id)?.state === "active"),
    ),
    Stream.runHead,
  );
});

export const gitIn = (cwd: string, ...args: Array<string>) =>
  NodeChildProcess.execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

export interface Kernel {
  readonly name: string;
  readonly home: string;
  url: string;
  readonly run: <A, E>(
    effect: Effect.Effect<A, E, KernelClient.KernelClient | Scope.Scope>,
  ) => Promise<A>;
}

/** Starts the kernel of `kernel.home` in the background, logging at debug, and reads where it listens. */
export const serve = async (kernel: Kernel) => {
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

export const link = async (from: Kernel, to: Kernel, level: string, url = to.url) => {
  const linked = await un(from.home, ["link", url, "--as", to.name], await linkCode(to, level));
  expect(linked.code, linked.stderr).toBe(0);
  return linked.stdout.split("\n")[0];
};

export const logLines = (kernel: Kernel) => {
  const file = NodePath.join(kernel.home, "logs", "kernel.log");
  return NodeFS.existsSync(file) ? NodeFS.readFileSync(file, "utf8").split("\n") : [];
};

/** Where the kernel's log ends now, to read only what it logs after. */
export const mark = (kernel: Kernel) => logLines(kernel).length;

export const loggedSince = (kernel: Kernel, from: number, ...parts: ReadonlyArray<string>) =>
  logLines(kernel)
    .slice(from)
    .filter((line) => parts.every((part) => line.includes(part)));

const loggedOf = (message: string) => (kernel: Kernel, from: number, command: string) =>
  loggedSince(kernel, from, `message="${message}"`).filter((line) =>
    new RegExp(`command=${command.replaceAll(".", "\\.")}(?:\\s|$)`).test(line),
  );

/** Each time the kernel began running `command` after `from`. */
export const startsOf = loggedOf("Command started");

/** Each time the kernel finished running `command` after `from`, logged before it answers. */
export const endsOf = loggedOf("Command ended");

/**
 * What the relay in front of bot-box does: refuses fsearch, on the connections it opens and those it
 * has open, passes nothing more from fsearch on one from a message it holds, or cuts one instead of
 * passing on a message bot-box sent on it.
 */
export const gate = {
  target: "",
  refuse: false,
  hold: () => false,
  cut: () => false,
};

export const open = () => {
  gate.refuse = false;
  gate.hold = () => false;
  gate.cut = () => false;
};

export const scripted = { instanceId: "scripted", model: "scripted-model" };

export const nextTurn = (threadId: string) =>
  invoke<{
    turn: number;
    runId: string;
    text: string;
    accessMode: string;
    cwd: string | null;
    mcp?: { url: string; authorization: string };
  }>("scripted.next-turn", { threadId });

export const complete = (turn: number) => invoke("scripted.complete", { turn });

export interface Move {
  readonly state: string;
  readonly machine: string;
  readonly threadId?: string;
  readonly error?: string;
}

export interface Read {
  readonly thread: {
    readonly latestRunId: string | null;
    readonly worktreePath: string | null;
    readonly move?: Move;
  };
}

export interface Moved {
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

export const seed = (name: string) => {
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

export let fsearch: Kernel;

export let botBox: Kernel;

let here: string;

export let there: string;

let close: () => Promise<void>;

export let relayUrl: string;

export let ownThread: string;

export const newThread = (folder = here, extra: object = {}) =>
  fsearch.run(
    invoke<{ threadId: string; worktreePath: string }>("threads.create", {
      folder,
      modelSelection: scripted,
      accessMode: "full-access",
      ...extra,
    }),
  );

export const handoff = (threadId: string, timeoutSeconds = 120) =>
  fsearch.run(invoke<Moved>("threads.handoff", { threadId, machine: "bot-box", timeoutSeconds }));

export const read = (kernel: Kernel, threadId: string) =>
  kernel.run(invoke<Read>("threads.read", { threadId }));

/** Completes every scripted turn up to the one of the thread's latest run, then waits on it. */
export const finishRun = (kernel: Kernel, threadId: string) =>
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

export const movedHere = (kernel: Kernel) =>
  kernel.run(
    Effect.map(
      invoke<{ threads: ReadonlyArray<{ threadId: string }> }>("threads.list", { limit: 100 }),
      ({ threads }) =>
        threads.map((thread) => thread.threadId).filter((id) => id.startsWith("thread:import:")),
    ),
  );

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
      if (gate.refuse) return device.terminate();
      const early: Array<Buffer> = [];
      let held = false;
      device.on("message", (data: Buffer) => {
        if (gate.refuse) return device.terminate();
        held ||= gate.hold();
        if (held) return;
        if (kernel.readyState === WebSocket.OPEN) kernel.send(data);
        else early.push(Buffer.from(data));
      });
      kernel.once("open", () => {
        for (const message of early.splice(0)) kernel.send(message);
      });
      kernel.on("message", (data: Buffer) => {
        if (gate.refuse || gate.cut()) return device.terminate();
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
