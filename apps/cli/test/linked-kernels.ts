import * as NodeChildProcess from "node:child_process";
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
import { expect } from "vite-plus/test";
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

const FIXTURES = NodeURL.fileURLToPath(new URL("./fixtures/", import.meta.url));

export const SLOW = { timeout: 180_000 };

export const VOREA = "https://github.com/donnes/vorea.git";

export let root: string;

/** Makes the folder the kernels of a test file live in. */
export const makeRoot = (prefix: string) => {
  NodeFS.mkdirSync(SCRATCH, { recursive: true });
  root = NodeFS.realpathSync(NodeFS.mkdtempSync(NodePath.join(SCRATCH, prefix)));
  return root;
};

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

/** The first item of a stream: its snapshot. */
export const snapshotOf = <A>(id: string) =>
  Effect.gen(function* () {
    const client = yield* KernelClient.KernelClient;
    const head = yield* client["stream.subscribe"]({ id, input: {} }).pipe(Stream.runHead);
    // The stream's item Schema decided this shape on the kernel's side.
    return Option.getOrThrow(head).item as A;
  });

export const why = <A, E extends { readonly message: string }, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.map(Effect.flip(effect), (error) =>
    "reason" in error && typeof error.reason === "string" ? error.reason : error.message,
  );

const active = Effect.fnUntraced(function* (extensions: ReadonlyArray<string>) {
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
      ["threads", "machines", ...extensions].every((id) => all.get(id)?.state === "active"),
    ),
    Stream.runHead,
  );
});

export interface Kernel {
  readonly name: string;
  readonly home: string;
  /** The fixtures it runs as space extensions. */
  readonly extensions: ReadonlyArray<string>;
  url: string;
  /** The process `serve` last started. */
  pid: number;
  readonly run: <A, E>(
    effect: Effect.Effect<A, E, KernelClient.KernelClient | Scope.Scope>,
  ) => Promise<A>;
}

/** Starts the kernel of `kernel.home` in the background, logging at debug, and reads where it listens. */
export const serve = async (kernel: Kernel) => {
  const started = await un(kernel.home, ["serve", "--detach", "--log-level", "debug"]);
  expect(started.code, started.stderr).toBe(0);
  const { pid } = JSON.parse(started.stdout) as { pid: number };
  kernel.pid = pid;
  kernel.url = await kernel.run(
    Effect.gen(function* () {
      yield* active(kernel.extensions);
      const { listen } = yield* invoke<{ listen: { url?: string } }>("machines.status");
      return listen.url ?? "";
    }),
  );
};

/** A kernel on its own home with the scripted agent, listening on 127.0.0.1 and named `name`. */
export const startKernel = async (
  name: string,
  extensions: ReadonlyArray<string> = ["scripted"],
): Promise<Kernel> => {
  const home = NodePath.join(root, name);
  for (const id of extensions) {
    NodeFS.cpSync(
      NodePath.join(FIXTURES, id),
      NodePath.join(home, "spaces", "default", "extensions", id),
      { recursive: true },
    );
  }
  const kernel: Kernel = {
    name,
    home,
    extensions,
    url: "",
    pid: 0,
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

/**
 * Resolves once the kernel's log has what `found` looks for. `tail` follows the log, because macOS
 * tells a folder's watcher nothing about a file while it stays open.
 */
export const inLog = (kernel: Kernel, found: () => boolean) =>
  new Promise<void>((resolve, reject) => {
    const log = NodePath.join(kernel.home, "logs", "kernel.log");
    const tail = NodeChildProcess.spawn("tail", ["-n", "+1", "-f", log], {
      stdio: ["ignore", "pipe", "ignore"],
      ...runOptions(),
    });
    tail.once("error", reject);
    tail.stdout.on("data", () => {
      if (!found()) return;
      tail.kill();
      resolve();
    });
  });

const loggedOf = (message: string) => (kernel: Kernel, from: number, command: string) =>
  loggedSince(kernel, from, `message="${message}"`).filter((line) =>
    new RegExp(`command=${command.replaceAll(".", "\\.")}(?:\\s|$)`).test(line),
  );

/** Each time the kernel began running `command` after `from`. */
export const startsOf = loggedOf("Command started");

/** Each time the kernel finished running `command` after `from`. Its answer can come before the line. */
export const endsOf = loggedOf("Command ended");

/**
 * What a relay in front of the kernel at `target` does: refuses devices, on the connections they
 * open and those they have open, passes nothing more from a device on one from a message it holds,
 * or cuts one instead of passing on a message the kernel sent on it.
 */
export const makeGate = () => ({
  target: "",
  refuse: false,
  hold: () => false,
  cut: (): boolean | Promise<boolean> => false,
});
export type Gate = ReturnType<typeof makeGate>;

export const openGate = (gate: Gate) => {
  gate.refuse = false;
  gate.hold = () => false;
  gate.cut = () => false;
};

export const gatedRelay = (gate: Gate) =>
  relay(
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
      let passing = Promise.resolve();
      kernel.on("message", (data: Buffer) => {
        passing = passing.then(async () => {
          if (gate.refuse || (await gate.cut())) return device.terminate();
          device.send(data);
        });
      });
    },
  );
