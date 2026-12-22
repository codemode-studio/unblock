import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeReadline from "node:readline";
import * as NodeURL from "node:url";
import { promisify } from "node:util";

import * as KernelClient from "@unblock/client";
import type { ExtensionStatus } from "@unblock/contracts/extension";
import * as NodeSocket from "@effect/platform-node/NodeSocket";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { afterAll, afterEach, beforeAll } from "vite-plus/test";

import { socketPaths } from "../src/paths.ts";
import "./fake-claude.ts";
import "./fake-codex.ts";
import "./fake-tailscale.ts";
import { invoke } from "./scripted-kernel.ts";
import { runOptions } from "./test-signal.ts";

const REPO = NodeURL.fileURLToPath(new URL("../../../", import.meta.url));

const MAIN = NodePath.join(REPO, "apps/cli/src/main.ts");

const FIXTURES = NodeURL.fileURLToPath(new URL("./fixtures", import.meta.url));

export const SLOW = { timeout: 90_000 };

export let home: string;

export let kernel: NodeChildProcess.ChildProcess;

export const space = (id: string) => NodePath.join(home, "spaces", "default", "extensions", id);

export const log: Array<string> = [];

const logWaiters = new Set<(line: string) => void>();

/** The next line the kernel logs that has every one of `parts`. */
export const logged = (...parts: ReadonlyArray<string>) =>
  new Promise<string>((resolve) => {
    const waiter = (line: string) => {
      if (!parts.every((part) => line.includes(part))) return;
      logWaiters.delete(waiter);
      resolve(line);
    };
    logWaiters.add(waiter);
  });

/** Copies a fixture extension into the space, its manifest last. */
export const install = (fixture: string, id = fixture) => {
  const from = NodePath.join(FIXTURES, fixture);
  NodeFS.cpSync(NodePath.join(from, "src"), NodePath.join(space(id), "src"), { recursive: true });
  NodeFS.copyFileSync(
    NodePath.join(from, "extension.json"),
    NodePath.join(space(id), "extension.json"),
  );
};

export const startKernel = async () => {
  log.length = 0;
  kernel = NodeChildProcess.spawn(process.execPath, [MAIN, "serve", "--log-level", "debug"], {
    env: { ...process.env, UNBLOCK_HOME: home },
    stdio: ["ignore", "pipe", "inherit"],
  });
  const lines = NodeReadline.createInterface({ input: kernel.stdout! });
  lines.on("line", (line) => {
    log.push(line);
    for (const waiter of logWaiters) waiter(line);
  });
  await new Promise<void>((resolve, reject) => {
    lines.on("line", (line) => {
      if (line.includes("Kernel listening")) resolve();
    });
    kernel.once("exit", (code) => reject(new Error(`The kernel exited with code ${code}.`)));
  });
};

const execFile = promisify(NodeChildProcess.execFile);

export const stopKernel = async (within?: number) => {
  const closed = new Promise((resolve) => kernel.once("close", resolve));
  try {
    await execFile(process.execPath, [MAIN, "stop"], {
      env: { ...process.env, UNBLOCK_HOME: home, UNBLOCK_MACHINE: "" },
      ...(within === undefined ? {} : { timeout: within }),
    });
  } catch (cause) {
    kernel.kill("SIGKILL");
    throw new Error(`Kernel stop failed. Last kernel logs:\n${log.slice(-12).join("\n")}`, {
      cause,
    });
  } finally {
    await closed;
  }
};

export const run = <A, E>(effect: Effect.Effect<A, E, KernelClient.KernelClient | Scope.Scope>) =>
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

export const until = (predicate: (extensions: ReadonlyMap<string, ExtensionStatus>) => boolean) =>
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
      Stream.filter(predicate),
      Stream.runHead,
    );
  });

const READY = ["threads", "projects", "scripted", "automations", "workflows", "workflow-fixture"];

export const ready = until((all) => READY.every((id) => all.get(id)?.state === "active"));

export interface WorkflowRun {
  readonly runId: string;
  readonly endedAt: string | null;
  readonly workflow: string;
  readonly title: string;
  readonly status: string;
  readonly detail: string | null;
  readonly result: unknown;
  readonly retired: boolean;
}

interface Step {
  readonly name: string;
  readonly kind: string;
  readonly status: string;
  readonly attempts: number;
  readonly threadId: string | null;
  readonly result: unknown;
}

/** Waits, on the workflows' own stream, until `runId` satisfies `predicate`. */
export const untilRun = (runId: string, predicate: (run: WorkflowRun) => boolean) =>
  Effect.gen(function* () {
    const client = yield* KernelClient.KernelClient;
    const known = new Map<string, WorkflowRun>();
    return yield* client["stream.subscribe"]({ id: "workflows.all", input: {} }).pipe(
      Stream.map(({ item }) => {
        // `workflows.all` declares this item's Schema.
        const change = item as
          | { _tag: "snapshot"; runs: ReadonlyArray<WorkflowRun> }
          | { _tag: "run"; run: WorkflowRun };
        if (change._tag === "snapshot") for (const each of change.runs) known.set(each.runId, each);
        else known.set(change.run.runId, change.run);
        return known.get(runId);
      }),
      Stream.filter((found): found is WorkflowRun => found !== undefined && predicate(found)),
      Stream.runHead,
      Effect.map(Option.getOrThrow),
    );
  });

export const start = (workflow: string, input: object) =>
  Effect.map(invoke<{ runId: string }>("workflows.start", { workflow, input }), (out) => out.runId);

export const get = (runId: string) =>
  invoke<{
    run: WorkflowRun;
    steps: ReadonlyArray<Step>;
    questions: ReadonlyArray<{ name: string }>;
    startedBy: { who: string; thread?: string } | null;
  }>("workflows.get", { runId });

export const counted = (name: string) => NodePath.join(home, `${name}.count`);

export const countOf = (name: string) =>
  NodeFS.existsSync(counted(name))
    ? NodeFS.readFileSync(counted(name), "utf8").trim().split("\n")
    : [];

export const useWorkflowKernel = () => {
  beforeAll(async () => {
    const scratch = NodePath.join(REPO, ".scratch", "tmp");
    NodeFS.mkdirSync(scratch, { recursive: true });
    home = NodeFS.mkdtempSync(NodePath.join(scratch, "workflows-"));
    install("scripted");
    install("workflow-fixture");
    await startKernel();
    await run(ready);
  }, 60_000);

  afterEach(async () => {
    const stopped = kernel.exitCode !== null || kernel.signalCode !== null;
    let needsReady = false;
    if (stopped) {
      await startKernel();
      needsReady = true;
    }
    for (const parked of ["parked-fixture", "parked-relay"]) {
      NodeFS.rmSync(NodePath.join(home, parked), { recursive: true, force: true });
    }
    for (const temporary of ["badly", "drift"]) {
      NodeFS.rmSync(space(temporary), { recursive: true, force: true });
    }
    if (!NodeFS.existsSync(NodePath.join(space("workflow-fixture"), "extension.json"))) {
      install("workflow-fixture");
      needsReady = true;
    }
    await run(
      Effect.gen(function* () {
        if (needsReady) yield* ready;
        const listed = yield* invoke<{ engine: string }>("workflows.list", {});
        if (listed.engine === "unloaded") return;
        const { runs } = yield* invoke<{ runs: ReadonlyArray<WorkflowRun> }>("workflows.runs", {
          limit: 200,
        });
        for (const each of runs) {
          if (each.endedAt === null && !each.retired) {
            yield* Effect.ignore(invoke("workflows.cancel", { runId: each.runId }));
          }
        }
      }),
    );
    if (stopped) throw new Error("The kernel was not running when this test ended.");
  });

  afterAll(async () => {
    try {
      if (kernel.exitCode === null && kernel.signalCode === null) await stopKernel();
    } finally {
      NodeFS.rmSync(home, { recursive: true, force: true });
    }
  });
};
