import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeReadline from "node:readline";
import * as NodeURL from "node:url";

import * as KernelClient from "@unblock/client";
import type { Caller } from "@unblock/contracts/caller";
import * as NodeSocket from "@effect/platform-node/NodeSocket";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { afterEach } from "vite-plus/test";

import { socketPaths } from "../src/paths.ts";
import "./fake-claude.ts";
import "./fake-codex.ts";
import "./fake-tailscale.ts";

const REPO = NodeURL.fileURLToPath(new URL("../../../", import.meta.url));

const MAIN = NodePath.join(REPO, "apps/cli/src/main.ts");

const SCRATCH = NodePath.join(REPO, ".scratch", "tmp");

const children: Array<NodeChildProcess.ChildProcess> = [];

const cleanups: Array<() => void> = [];

afterEach(async () => {
  await Promise.all(
    children.splice(0).map((child) => {
      if (child.exitCode !== null || child.signalCode !== null) return undefined;
      const exited = new Promise((resolve) => child.once("exit", resolve));
      child.kill();
      return exited;
    }),
  );
  for (const cleanup of cleanups.splice(0)) cleanup();
});

/** An empty home under `.scratch/tmp`, removed after the test. */
export const newHome = (name: string, beforeRemove?: () => void) => {
  NodeFS.mkdirSync(SCRATCH, { recursive: true });
  const home = NodeFS.mkdtempSync(NodePath.join(SCRATCH, `machines-${name}-`));
  cleanups.push(() => {
    beforeRemove?.();
    NodeFS.rmSync(home, { recursive: true, force: true });
  });
  return home;
};

/** A kernel on `home`, stopped after the test. */
export const startKernel = async (name: string, home = newHome(name)) => {
  const kernel = NodeChildProcess.spawn(process.execPath, [MAIN, "serve"], {
    env: { ...process.env, UNBLOCK_HOME: home },
    stdio: ["ignore", "pipe", "inherit"],
  });
  children.push(kernel);
  const lines = NodeReadline.createInterface({ input: kernel.stdout! });
  await new Promise<void>((resolve, reject) => {
    lines.on("line", (line) => {
      if (line.includes("Kernel listening")) resolve();
    });
    kernel.once("exit", (code) => reject(new Error(`The kernel exited with code ${code}.`)));
  });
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
    );
  return { home, process: kernel, run };
};

export const invoke = (id: string, input: unknown = {}, caller?: Caller) =>
  Effect.gen(function* () {
    const client = yield* KernelClient.KernelClient;
    return yield* client["command.invoke"]({ id, input, caller });
  });

export interface Status {
  readonly machine: string;
  readonly name: string;
  readonly listen:
    | { readonly _tag: "Off" }
    | { readonly _tag: "Listening"; readonly url: string }
    | { readonly _tag: "Failed"; readonly reason: string; readonly message: string };
}

export const status = Effect.map(invoke("machines.status"), (output) => output as Status);

export const listenOn = (port: number, enabled = true) =>
  invoke("settings.set", {
    id: "machines.listen",
    value: { enabled, host: "127.0.0.1", port },
  });

export const portOf = (url: string) => Number(new URL(url).port);

export interface Ran {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

/**
 * Starts `un` on `home`, with `input` on its stdin when given, which is
 * otherwise empty, or a pipe held open and never written to with `holdStdin`.
 */
export const spawnUnblock = (
  home: string,
  args: ReadonlyArray<string>,
  options: {
    readonly input?: string;
    readonly holdStdin?: boolean;
    readonly env?: Record<string, string>;
  } = {},
) => {
  const child = NodeChildProcess.spawn(process.execPath, [MAIN, ...args], {
    env: { ...process.env, UNBLOCK_HOME: home, UNBLOCK_MACHINE: "", ...options.env },
    stdio: [
      options.input === undefined && options.holdStdin !== true ? "ignore" : "pipe",
      "pipe",
      "pipe",
    ],
  });
  if (options.input !== undefined) child.stdin!.end(options.input);
  children.push(child);
  return child;
};

/** How `child` ended, and all it printed. */
export const finished = (child: NodeChildProcess.ChildProcess) =>
  new Promise<Ran>((resolve) => {
    let stdout = "";
    let stderr = "";
    child.stdout!.on("data", (chunk) => {
      stdout += String(chunk);
    });
    child.stderr!.on("data", (chunk) => {
      stderr += String(chunk);
    });
    child.once("close", (code) => resolve({ code, stdout, stderr }));
  });

/** Runs `un` on `home` to its end. */
export const un = (home: string, ...args: ReadonlyArray<string>) =>
  finished(spawnUnblock(home, args));

/** Pairs `home` with the machine at `url`, piping `code` in as a person would paste it. */
export const connectWith = (
  home: string,
  url: string,
  code: string,
  ...args: ReadonlyArray<string>
) => finished(spawnUnblock(home, ["connect", url, ...args], { input: `${code}\n` }));

/** The lines a stream prints, each read once, in order. */
const linesOf = (stream: NodeJS.ReadableStream) => {
  const lines: Array<string> = [];
  const waiting: Array<(line: string) => void> = [];
  NodeReadline.createInterface({ input: stream }).on("line", (line) => {
    const next = waiting.shift();
    if (next === undefined) lines.push(line);
    else next(line);
  });
  return () =>
    new Promise<string>((resolve) => {
      const line = lines.shift();
      if (line === undefined) waiting.push(resolve);
      else resolve(line);
    });
};

/** Starts `un` on `home`, to read its lines while it runs and its exit with what it said last. */
export const running = (home: string, ...args: ReadonlyArray<string>) => {
  const child = spawnUnblock(home, args);
  const stdout = linesOf(child.stdout!);
  const stderr = linesOf(child.stderr!);
  const exited = new Promise<number | null>((resolve) => child.once("close", resolve));
  return { child, stdout, stderr, exited };
};

/** Kernel `a` listening, and a home `b` paired with it as `a` at `level`. */
export const pairedKernels = async (level: string) => {
  const a = await startKernel("a");
  await a.run(listenOn(0));
  const pairing = await un(a.home, "pair", "--level", level);
  const [code = "", , ready = ""] = pairing.stdout.trim().split("\n");
  const url = ready.split(" ").at(-1) ?? "";
  const b = newHome("b");
  const connected = await connectWith(b, url, code, "--as", "a");
  return { a, b, url, code, pairing, connected };
};

export const firstAccess = Effect.gen(function* () {
  const client = yield* KernelClient.KernelClient;
  return yield* client["stream.subscribe"]({ id: "machines.access", input: {} }).pipe(
    Stream.runHead,
  );
});

export const PHRASE = "[A-Z2-7]{4}-[A-Z2-7]{4}-[A-Z2-7]{4}-[A-Z2-7]";
