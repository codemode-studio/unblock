import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeReadline from "node:readline";
import * as NodeURL from "node:url";

import * as KernelClient from "@unblock/client";
import type { ExtensionStatus } from "@unblock/contracts/extension";
import * as NodeSocket from "@effect/platform-node/NodeSocket";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { afterAll, describe, expect, it } from "vite-plus/test";

import * as Identity from "../src/identity.ts";
import { socketPaths } from "../src/paths.ts";
import * as Remote from "../src/remote.ts";
import "./fakeClaude.ts";
import "./fakeTailscale.ts";

const REPO = NodeURL.fileURLToPath(new URL("../../../", import.meta.url));
const MAIN = NodePath.join(REPO, "apps/cli/src/main.ts");
const SCRATCH = NodePath.join(REPO, ".scratch", "tmp");
const SCRIPTED = NodeURL.fileURLToPath(new URL("./fixtures/scripted", import.meta.url));
const SLOW = { timeout: 120_000 };

const children: Array<NodeChildProcess.ChildProcess> = [];
const homes: Array<string> = [];

afterAll(async () => {
  await Promise.all(
    children.splice(0).map((child) => {
      if (child.exitCode !== null || child.signalCode !== null) return undefined;
      const exited = new Promise((resolve) => child.once("exit", resolve));
      child.kill();
      return exited;
    }),
  );
  for (const home of homes.splice(0)) NodeFS.rmSync(home, { recursive: true, force: true });
});

const newHome = (name: string) => {
  NodeFS.mkdirSync(SCRATCH, { recursive: true });
  const home = NodeFS.mkdtempSync(NodePath.join(SCRATCH, `links-${name}-`));
  homes.push(home);
  return home;
};

const invoke = <A>(id: string, input: unknown = {}) =>
  Effect.gen(function* () {
    const client = yield* KernelClient.KernelClient;
    // The command's output Schema decided this shape on the kernel's side.
    return (yield* client["command.invoke"]({ id, input })) as A;
  });

const why = <A, E extends { readonly message: string }, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.map(Effect.flip(effect), (error) => error.message);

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

const installScripted = (home: string) => {
  const target = NodePath.join(home, "spaces", "default", "extensions", "scripted");
  NodeFS.cpSync(NodePath.join(SCRIPTED, "src"), NodePath.join(target, "src"), { recursive: true });
  NodeFS.copyFileSync(
    NodePath.join(SCRIPTED, "extension.json"),
    NodePath.join(target, "extension.json"),
  );
};

/**
 * A kernel on a new home named `name`, logging at debug, with the scripted
 * agent, listening on 127.0.0.1 at a free port and calling itself `name`.
 */
const startKernel = async (name: string) => {
  const home = newHome(name);
  installScripted(home);
  const child = NodeChildProcess.spawn(process.execPath, [MAIN, "serve", "--log-level", "debug"], {
    env: { ...process.env, UNBLOCK_HOME: home },
    stdio: ["ignore", "pipe", "inherit"],
  });
  children.push(child);
  const log: Array<string> = [];
  const waiters = new Set<(line: string) => void>();
  const lines = NodeReadline.createInterface({ input: child.stdout! });
  lines.on("line", (line) => {
    log.push(line);
    for (const waiter of waiters) waiter(line);
  });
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
  /** The next line the kernel logs that holds every one of `parts`. */
  const logged = (...parts: ReadonlyArray<string>) =>
    new Promise<string>((resolve) => {
      const waiter = (line: string) => {
        if (!parts.every((part) => line.includes(part))) return;
        waiters.delete(waiter);
        resolve(line);
      };
      waiters.add(waiter);
    });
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
  const { machine } = await run(invoke<{ machine: string }>("machines.status"));
  return { name, home, url, machine, process: child, log, logged, run };
};

describe("Remote.connect", () => {
  it(
    "talks to the machine it dialed even where a client for this machine's own kernel was built",
    SLOW,
    async () => {
      const b = await startKernel("bot-box");
      const answered = await b.run(
        Effect.gen(function* () {
          const { code } = yield* invoke<{ code: string }>("machines.pair", {
            kind: "link",
            level: "auto-accept-edits",
          });
          const key = yield* Effect.orDie(Identity.load(NodePath.join(b.home, "fsearch.key")));
          const linked = yield* Effect.orDie(
            Remote.connect({
              url: b.url,
              key,
              pin: { _tag: "Code", fingerprint: code.split("-")[1] ?? "" },
              open: { _tag: "Redeem", code, name: "fsearch" },
            }),
          );
          const remote = Context.get(linked.client, KernelClient.KernelClient);
          return yield* why(remote["command.invoke"]({ id: "machines.status", input: {} }));
        }),
      );

      expect(answered).toBe(
        "machines.status isn't open to work that came from fsearch through a link below full access. Run it on this machine itself.",
      );
    },
  );
});
