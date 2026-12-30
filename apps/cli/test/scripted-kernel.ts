import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeReadline from "node:readline";
import * as NodeURL from "node:url";

import * as KernelClient from "@unblock/client";
import type { Caller } from "@unblock/contracts/caller";
import type { ExtensionStatus } from "@unblock/contracts/extension";
import * as NodeSocket from "@effect/platform-node/NodeSocket";
import * as Effect from "effect/Effect";
import type * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";
import type * as Socket from "effect/socket/Socket";
import * as Stream from "effect/Stream";

import { socketPaths } from "../src/paths.ts";
import "./fake-claude.ts";
import "./fake-codex.ts";
import "./fake-tailscale.ts";
import { runOptions } from "./test-signal.ts";

const REPO = NodeURL.fileURLToPath(new URL("../../../", import.meta.url));
const MAIN = NodePath.join(REPO, "apps/cli/src/main.ts");
const SCRIPTED = NodeURL.fileURLToPath(new URL("./fixtures/scripted", import.meta.url));

export type Client = KernelClient.KernelClient | Scope.Scope;

/**
 * A kernel on a scratch home with the scripted agent and `env` added to its
 * environment, waited for until `threads`, `projects` and `scripted` are active.
 */
export interface ScriptedKernel {
  readonly home: string;
  readonly pid: number | undefined;
  /** The lines the kernel printed, which a kernel started at `debug` logs every command in. */
  readonly log: ReadonlyArray<string>;
  /** Resolves with the first line the kernel printed, or prints next, that has every one of `parts`. */
  readonly logged: (...parts: ReadonlyArray<string>) => Promise<string>;
  readonly run: <A, E>(effect: Effect.Effect<A, E, Client>) => Promise<A>;
  readonly fork: <A, E>(
    effect: Effect.Effect<A, E, Client>,
  ) => Fiber.Fiber<A, E | Socket.SocketError>;
  readonly stop: () => Promise<number | null>;
  readonly kill: () => void;
  readonly restart: () => Promise<ScriptedKernel>;
}

const running = (child: NodeChildProcess.ChildProcess) =>
  child.exitCode === null && child.signalCode === null;

export const start = async (
  prefix: string,
  env: Record<string, string> = {},
): Promise<ScriptedKernel> => {
  const scratch = NodePath.join(REPO, ".scratch", "tmp");
  NodeFS.mkdirSync(scratch, { recursive: true });
  const home = NodeFS.mkdtempSync(NodePath.join(scratch, prefix));
  const target = NodePath.join(home, "spaces", "default", "extensions", "scripted");
  NodeFS.cpSync(NodePath.join(SCRIPTED, "src"), NodePath.join(target, "src"), { recursive: true });
  NodeFS.copyFileSync(
    NodePath.join(SCRIPTED, "extension.json"),
    NodePath.join(target, "extension.json"),
  );
  let kernel: NodeChildProcess.ChildProcess | undefined;
  const log: Array<string> = [];
  const logWaiters = new Set<(line: string) => void>();
  /** Stops the current kernel with SIGTERM and answers its exit code. */
  const halt = async () => {
    const child = kernel;
    if (child === undefined) return null;
    return running(child)
      ? await new Promise<number | null>((resolve) => {
          child.once("exit", resolve);
          child.kill();
        })
      : child.exitCode;
  };
  const connected = <A, E>(effect: Effect.Effect<A, E, Client>) =>
    effect.pipe(
      Effect.provide(
        KernelClient.layerLocalSocket.pipe(
          Layer.provide(NodeSocket.layerNet({ path: socketPaths(home).socket })),
        ),
      ),
      Effect.scoped,
    );
  const run = <A, E>(effect: Effect.Effect<A, E, Client>) =>
    Effect.runPromise(connected(effect), runOptions());
  const launch = async () => {
    const child = NodeChildProcess.spawn(process.execPath, [MAIN, "serve"], {
      env: { ...process.env, ...env, UNBLOCK_HOME: home },
      stdio: ["ignore", "pipe", "inherit"],
    });
    kernel = child;
    const lines = NodeReadline.createInterface({ input: child.stdout! });
    await new Promise<void>((resolve, reject) => {
      lines.on("line", (line) => {
        log.push(line);
        for (const waiter of logWaiters) waiter(line);
        if (line.includes("Kernel listening")) resolve();
      });
      child.once("exit", (code) => reject(new Error(`The kernel exited with code ${code}.`)));
    });
    await run(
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
          Stream.drop(1),
          Stream.filter((all) =>
            ["threads", "projects", "scripted"].every((id) => all.get(id)?.state === "active"),
          ),
          Stream.runHead,
        );
      }),
    );
  };
  const handle: ScriptedKernel = {
    home,
    log,
    logged: (...parts) => {
      const matches = (line: string) => parts.every((part) => line.includes(part));
      return new Promise((resolve) => {
        const found = log.find(matches);
        if (found !== undefined) return resolve(found);
        const waiter = (line: string) => {
          if (!matches(line)) return;
          logWaiters.delete(waiter);
          resolve(line);
        };
        logWaiters.add(waiter);
      });
    },
    get pid() {
      return kernel?.pid;
    },
    run,
    /** Runs `effect` on a connection of its own, which interrupting the fiber closes. */
    fork: (effect) => Effect.runFork(connected(effect)),
    /** Stops the current kernel with SIGTERM, removes its home and answers its exit code. */
    stop: async () => {
      const code = await halt();
      NodeFS.rmSync(home, { recursive: true, force: true });
      return code;
    },
    /** Kills a kernel that did not stop, as a test that timed out leaves it. */
    kill: () => {
      if (kernel !== undefined && running(kernel)) kernel.kill("SIGKILL");
    },
    /** Stops the kernel as `un stop` does and starts a new one on the same home, in this handle. */
    restart: async () => {
      await halt();
      await launch();
      return handle;
    },
  };
  try {
    await launch();
  } catch (error) {
    handle.kill();
    throw error;
  }
  return handle;
};

export const invoke = <A>(id: string, input: object) =>
  Effect.gen(function* () {
    const client = yield* KernelClient.KernelClient;
    // The command's output Schema decided this shape on the kernel's side.
    return (yield* client["command.invoke"]({ id, input })) as A;
  });

/** As `invoke`, as another caller, which the local socket lets a test act as. */
export const invokeAs = <A>(caller: Caller, id: string, input: object) =>
  Effect.gen(function* () {
    const client = yield* KernelClient.KernelClient;
    return (yield* client["command.invoke"]({ id, input, caller })) as A;
  });

export const CHUNK_BYTES = 160 * 1024;

export interface Attachment {
  readonly type: string;
  readonly id: string;
  readonly name: string;
  readonly mimeType: string;
  readonly sizeBytes: number;
}

export const sha256 = (bytes: Buffer) =>
  NodeCrypto.createHash("sha256").update(bytes).digest("hex");

/** Uploads `bytes` in chunks as threads.attachmentBegin asks, and finishes it. */
export const upload = (
  name: string,
  mimeType: string,
  bytes: Buffer,
  caller: Caller = { who: "person", level: "full-access" },
) =>
  Effect.gen(function* () {
    const begun = yield* invokeAs<{ attachmentId: string; missing: ReadonlyArray<number> }>(
      caller,
      "threads.attachmentBegin",
      { name, mimeType, size: bytes.length, sha256: sha256(bytes) },
    );
    for (const index of begun.missing) {
      yield* invokeAs(caller, "threads.attachmentChunk", {
        attachmentId: begun.attachmentId,
        index,
        data: bytes.subarray(index * CHUNK_BYTES, (index + 1) * CHUNK_BYTES).toString("base64"),
      });
    }
    const finished = yield* invokeAs<{ attachment: Attachment; path: string }>(
      caller,
      "threads.attachmentFinish",
      { attachmentId: begun.attachmentId },
    );
    if (!NodeFS.readFileSync(finished.path).equals(bytes)) {
      throw new Error(`${finished.path} does not hold what was uploaded.`);
    }
    return finished;
  });

/** What the kernel said when it refused `effect`. */
export const why = <A, E extends { readonly message: string }, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.map(Effect.flip(effect), (error) => error.message);

export const scripted = { instanceId: "scripted", model: "scripted-model" };

export const gitIn = (cwd: string, ...args: Array<string>) =>
  NodeChildProcess.execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

/** A Git repository at `path` with one commit of `files`. */
export const repository = (
  path: string,
  files: Record<string, string> = { "README.md": "# repo\n" },
) => {
  NodeFS.mkdirSync(path, { recursive: true });
  gitIn(path, "init", "-q");
  for (const [name, contents] of Object.entries(files)) {
    NodeFS.mkdirSync(NodePath.dirname(NodePath.join(path, name)), { recursive: true });
    NodeFS.writeFileSync(NodePath.join(path, name), contents);
  }
  gitIn(path, "add", ".");
  gitIn(path, "commit", "-q", "-m", "first");
  return path;
};
