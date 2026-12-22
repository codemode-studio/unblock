import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import * as KernelClient from "@unblock/client";
import * as NodeSocket from "@effect/platform-node/NodeSocket";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";
import { expect } from "vite-plus/test";

import { socketPaths } from "../src/paths.ts";
import "./fake-claude.ts";
import "./fake-codex.ts";
import "./fake-tailscale.ts";

export const REPO = NodeURL.fileURLToPath(new URL("../../../", import.meta.url));

export const MAIN = NodePath.join(REPO, "apps/cli/src/main.ts");

export const SCRATCH = NodePath.join(REPO, ".scratch", "tmp");

interface Ran {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

const homes: Array<string> = [];

/** An empty home under `.scratch/tmp`, its kernel stopped and the folder removed after the test. */
export const newHome = (name: string) => {
  NodeFS.mkdirSync(SCRATCH, { recursive: true });
  const home = NodeFS.mkdtempSync(NodePath.join(SCRATCH, `lifecycle-${name}-`));
  homes.push(home);
  return home;
};

export const spawnUn = (home: string, args: ReadonlyArray<string>, input?: string) => {
  const child = NodeChildProcess.spawn(process.execPath, [MAIN, ...args], {
    env: {
      ...process.env,
      UNBLOCK_HOME: home,
      UNBLOCK_SPACE: undefined,
      UNBLOCK_THREAD_CREDENTIAL: undefined,
      UNBLOCK_THREAD_SOCKET: undefined,
      UNBLOCK_THREAD_HOME: undefined,
      UNBLOCK_TEST_KERNEL: undefined,
      UNBLOCK_MACHINE: "",
      UNBLOCK_LOG_LEVEL: "",
    },
    stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
  });
  if (input !== undefined) child.stdin!.end(input);
  return child;
};

export const un = (home: string, ...args: ReadonlyArray<string>) =>
  unWith(home, undefined, ...args);

export const unWith = (home: string, input: string | undefined, ...args: ReadonlyArray<string>) =>
  new Promise<Ran>((resolve) => {
    const child = spawnUn(home, args, input);
    let stdout = "";
    let stderr = "";
    child.stdout!.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
    child.stderr!.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
    child.once("close", (code) => resolve({ code, stdout, stderr }));
  });

/** Kernels a test started as its own children, each with the promise of its exit code. */
const attachedKernels: Array<{
  readonly kernel: NodeChildProcess.ChildProcess;
  readonly exited: Promise<number | null>;
}> = [];

export const stopAll = async () => {
  await Promise.all(
    attachedKernels.splice(0).map(({ kernel, exited }) => {
      if (kernel.exitCode === null && kernel.signalCode === null) kernel.kill("SIGKILL");
      return exited;
    }),
  );
  await Promise.all(
    homes.splice(0).map(async (home) => {
      const stopped = await un(home, "stop");
      expect(stopped.code, stopped.stderr).toBe(0);
      NodeFS.rmSync(home, { recursive: true, force: true });
    }),
  );
};

interface Detached {
  readonly pid: number;
  readonly home: string;
  readonly socket: string;
  readonly log: string;
}

export const detach = async (home: string, ...flags: ReadonlyArray<string>) => {
  const started = await un(home, "serve", "--detach", ...flags);
  expect(started.code, started.stderr).toBe(0);
  return JSON.parse(started.stdout) as Detached;
};

/** `home`'s kernel as a child of this process, writing to its log, once it answers. */
export const attached = async (home: string) => {
  const log = NodePath.join(home, "logs", "kernel.log");
  NodeFS.mkdirSync(NodePath.dirname(log), { recursive: true });
  const fd = NodeFS.openSync(log, "a", 0o600);
  const kernel = NodeChildProcess.spawn(process.execPath, [MAIN, "serve"], {
    env: { ...process.env, UNBLOCK_HOME: home, UNBLOCK_LOG_FILE: log, UNBLOCK_LOG_LEVEL: "" },
    stdio: ["ignore", fd, fd, "ipc"],
  });
  NodeFS.closeSync(fd);
  const exited = new Promise<number | null>((resolve) => kernel.once("exit", resolve));
  await new Promise<void>((resolve) => kernel.once("message", () => resolve()));
  attachedKernels.push({ kernel, exited });
  return { exited };
};

export const writeExtension = (
  home: string,
  id: string,
  source: string,
  capabilities?: string[],
) => {
  const root = NodePath.join(home, "spaces", "default", "extensions", id);
  NodeFS.mkdirSync(NodePath.join(root, "src"), { recursive: true });
  NodeFS.writeFileSync(NodePath.join(root, "src", "index.ts"), source);
  NodeFS.writeFileSync(
    NodePath.join(root, "extension.json"),
    JSON.stringify({ name: id, version: "0.1.0", ...(capabilities && { capabilities }) }),
  );
};

export const run = <A, E>(
  home: string,
  effect: Effect.Effect<A, E, KernelClient.KernelClient | Scope.Scope>,
) =>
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
