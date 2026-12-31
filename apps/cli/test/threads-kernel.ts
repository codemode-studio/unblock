import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeReadline from "node:readline";
import * as NodeURL from "node:url";

import * as KernelClient from "@unblock/client";
import { THREAD_CREDENTIAL_ENV } from "@unblock/contracts/kernel";
import type { ExtensionStatus } from "@unblock/contracts/extension";
import type { StreamItem } from "@unblock/contracts/stream";
import * as NodeSocket from "@effect/platform-node/NodeSocket";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { afterAll, beforeAll } from "vite-plus/test";

import { socketPaths } from "../src/paths.ts";
import "./fake-codex.ts";
import "./fake-tailscale.ts";
import { runOptions } from "./test-signal.ts";

export const REPO = NodeURL.fileURLToPath(new URL("../../../", import.meta.url));

export const MAIN = NodePath.join(REPO, "apps/cli/src/main.ts");

const SCRIPTED = NodeURL.fileURLToPath(new URL("./fixtures/scripted", import.meta.url));

export const SLOW = { timeout: 120_000 };

export let home: string;

export let kernel: NodeChildProcess.ChildProcess;

export const extensions = () => NodePath.join(home, "spaces", "default", "extensions");

export const folder = () => NodePath.join(home, "project");

/** Copies the scripted agent into the space as its own files, as a user's extension is. */
export const copyScripted = () => {
  const target = NodePath.join(extensions(), "scripted");
  NodeFS.cpSync(NodePath.join(SCRIPTED, "src"), NodePath.join(target, "src"), { recursive: true });
  NodeFS.copyFileSync(
    NodePath.join(SCRIPTED, "extension.json"),
    NodePath.join(target, "extension.json"),
  );
};

const gitConfigAllowingLocalSubmodules = () => NodePath.join(home, "gitconfig");

export const logWaiters = new Set<(line: string) => void>();

export const startKernel = async () => {
  kernel = NodeChildProcess.spawn(process.execPath, [MAIN, "serve", "--log-level", "debug"], {
    env: {
      ...process.env,
      UNBLOCK_HOME: home,
      GIT_CONFIG_GLOBAL: gitConfigAllowingLocalSubmodules(),
      [THREAD_CREDENTIAL_ENV]: "a credential in the kernel's own environment",
    },
    stdio: ["ignore", "pipe", "inherit"],
  });
  const lines = NodeReadline.createInterface({ input: kernel.stdout! });
  lines.on("line", (line) => {
    for (const waiter of logWaiters) waiter(line);
  });
  await new Promise<void>((resolve, reject) => {
    lines.on("line", (line) => {
      if (line.includes("Kernel listening")) resolve();
    });
    kernel.once("exit", (code) => reject(new Error(`The kernel exited with code ${code}.`)));
  });
};

export const stopKernel = async () => {
  const exited = new Promise((resolve) => kernel.once("exit", resolve));
  kernel.kill();
  await exited;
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

type Extensions = ReadonlyMap<string, ExtensionStatus>;

const none = (): Extensions => new Map();

export const until = (predicate: (extensions: Extensions) => boolean) =>
  Effect.gen(function* () {
    const client = yield* KernelClient.KernelClient;
    yield* client["extension.watch"]().pipe(
      Stream.scan(none, (current, event) => {
        if (event._tag === "Snapshot") {
          return new Map(event.extensions.map((status) => [status.id, status]));
        }
        const next = new Map(current);
        if (event._tag === "Removed") next.delete(event.id);
        else next.set(event.status.id, event.status);
        return next;
      }),
      Stream.drop(1),
      Stream.filter(predicate),
      Stream.runHead,
    );
  });

export const bothActive = until(
  (all) =>
    all.get("threads")?.state === "active" &&
    all.get("scripted")?.state === "active" &&
    all.get("agent-claude")?.state === "active",
);

export const invoke = <A>(id: string, input: object) =>
  Effect.gen(function* () {
    const client = yield* KernelClient.KernelClient;
    // The command's output Schema decided this shape on the kernel's side.
    return (yield* client["command.invoke"]({ id, input })) as A;
  });

export interface Payload {
  readonly id?: string;
  readonly type?: string;
  readonly role?: string;
  readonly text?: string;
  readonly streaming?: boolean;
  readonly status?: string;
  readonly createdBy?: string;
  readonly creationSource?: string;
  readonly failure?: { readonly message: string };
  readonly appRunOrdinal?: number | null;
  readonly checkpointId?: string | null;
  readonly files?: ReadonlyArray<{ readonly path: string }>;
  readonly pendingBackgroundTasks?: ReadonlyArray<{ readonly taskId: string }>;
}

/** The parts of `threads.thread` and `threads.shell` items these tests read. */
export interface Item {
  readonly kind: string;
  readonly sequence?: number;
  readonly event?: { readonly type: string; readonly payload: Payload };
  readonly target?: string;
  readonly id?: string;
  readonly offset?: number;
  readonly chunk?: string;
  readonly live?: boolean;
  readonly done?: boolean;
  readonly projection?: {
    readonly messages: ReadonlyArray<{ id: string; text: string; streaming: boolean }>;
  };
  readonly thread?: ShellThread;
  readonly threadId?: string;
  readonly row?: SidebarRow;
  readonly rows?: ReadonlyArray<SidebarRow>;
  readonly olderSettled?: ReadonlyArray<{ readonly projectId: string; readonly count: number }>;
  readonly snapshot?: {
    readonly threads: ReadonlyArray<ShellThread>;
    readonly olderSettled?: {
      readonly counts: ReadonlyArray<{ readonly projectId: string; readonly count: number }>;
    };
  };
}

export interface ShellThread {
  readonly id: string;
  readonly status: string;
  readonly runtimeMode?: string;
  readonly modelSelection?: { readonly instanceId: string; readonly model: string };
  readonly title?: string;
  readonly pinnedAt?: string | null;
  readonly pinOrderKey?: string | null;
  readonly activeOrderKey?: string | null;
  readonly snoozedUntil?: string | null;
  readonly autoSettleDisabledAt?: string | null;
  readonly lastVisitedAt?: string | null;
  readonly latestRunCompletedAt?: string | null;
  readonly titleRegeneration?: unknown;
  readonly lastTitleRegeneration?: { readonly status: string } | null;
}

export interface SidebarRow {
  readonly threadId: string;
  readonly title: string;
  readonly section: string;
  readonly needsYou: string | null;
  readonly working: boolean;
  readonly workingSince: string | null;
  readonly waitingSince?: string;
  readonly titling?: true;
  readonly wakesAt: string | null;
  readonly settledAt: string | null;
}

export interface Seen {
  readonly sequence: number;
  readonly item: Item;
}

/** Subscribes in the background and keeps what arrived, so a test can wait for an item. */
export const follow = (id: string, input: object, after?: number) =>
  Effect.gen(function* () {
    const client = yield* KernelClient.KernelClient;
    const items = yield* Queue.unbounded<StreamItem>();
    const ready = yield* Deferred.make<void>();
    yield* client["stream.subscribe"]({
      id,
      input,
      ...(after === undefined ? {} : { after }),
    }).pipe(
      Stream.runForEach((item) =>
        Effect.andThen(Queue.offer(items, item), Deferred.succeed(ready, undefined)),
      ),
      Effect.ensuring(Deferred.succeed(ready, undefined)),
      Effect.forkScoped,
    );
    if (after === undefined) yield* Deferred.await(ready);
    const seen: Array<Seen> = [];
    const next = Effect.map(Queue.take(items), ({ sequence, item }) => {
      // `threads.thread` and `threads.shell` declare these items' Schemas.
      const entry = { sequence, item: item as Item };
      seen.push(entry);
      return entry;
    });
    const waitFor = (predicate: (item: Item) => boolean) =>
      Effect.gen(function* () {
        while (true) {
          const entry = yield* next;
          if (predicate(entry.item)) return entry;
        }
      });
    return { seen, next, waitFor };
  });

export const watchThread = (threadId: string, after?: number) =>
  follow(
    "threads.thread",
    { threadId, acceptBoundedSnapshot: true, acceptTextDeltas: true },
    after,
  );

export const event =
  (type: string, payload: (payload: Payload) => boolean = () => true) =>
  (item: Item) =>
    item.kind === "event" && item.event?.type === type && payload(item.event.payload);

export const runEnded = (runId: string, status: string) =>
  event("run.updated", (ended) => ended.id === runId && ended.status === status);

export const runSettled = (runId: string) =>
  event(
    "run.updated",
    (updated) =>
      updated.id === runId &&
      ["completed", "failed", "interrupted", "cancelled"].includes(updated.status ?? ""),
  );

export const createAt = (path: string) =>
  invoke<{ threadId: string }>("threads.create", {
    folder: path,
    modelSelection: { instanceId: "scripted", model: "scripted-model" },
    accessMode: "full-access",
  });

export const refusal = (path: string) =>
  Effect.map(Effect.flip(createAt(path)), (error) =>
    error._tag === "CommandFailed" ? error.reason : error._tag,
  );

export const createThreadIn = (accessMode: string, title?: string) =>
  Effect.suspend(() =>
    invoke<{ threadId: string }>("threads.create", {
      folder: folder(),
      modelSelection: { instanceId: "scripted", model: "scripted-model" },
      accessMode,
      ...(title === undefined ? {} : { title }),
    }),
  ).pipe(Effect.map(({ threadId }) => threadId));

export const createThread = createThreadIn("full-access");

export interface Sent {
  readonly runId: string;
  readonly status: string;
  readonly delivery: string;
}

export const send = (threadId: string, text: string, mode?: string) =>
  invoke<Sent>("threads.send", { threadId, text, ...(mode === undefined ? {} : { mode }) });

export const nextTurn = (threadId: string) =>
  invoke<{
    turn: number;
    runId: string;
    text: string;
    accessMode: string;
    model: string;
    cwd: string | null;
    extraRoots: ReadonlyArray<string>;
    instructions: string;
    mcp?: { url: string; authorization: string; readOnlyTools: ReadonlyArray<string> };
    environment: Record<string, string>;
  }>("scripted.next-turn", { threadId });

export const complete = (turn: number) => invoke("scripted.complete", { turn });

beforeAll(async () => {
  const scratch = NodePath.join(REPO, ".scratch", "tmp");
  NodeFS.mkdirSync(scratch, { recursive: true });
  home = NodeFS.mkdtempSync(NodePath.join(scratch, "threads-"));
  NodeFS.mkdirSync(folder());
  NodeFS.mkdirSync(extensions(), { recursive: true });
  NodeFS.writeFileSync(
    gitConfigAllowingLocalSubmodules(),
    `[include]\n\tpath = ${process.env.GIT_CONFIG_GLOBAL}\n[protocol "file"]\n\tallow = always\n`,
  );
  copyScripted();
  await startKernel();
  await run(bothActive);
});

afterAll(async () => {
  await stopKernel();
  NodeFS.rmSync(home, { recursive: true, force: true });
});

export interface Created {
  readonly threadId: string;
  readonly worktreePath: string | null;
  readonly branch: string | null;
  readonly agentFolder: string;
  readonly submodules: { readonly status: string; readonly detail: string } | null;
}

export const createIn = (repo: string | null, workspace?: object) =>
  invoke<Created>("threads.create", {
    folder: repo,
    modelSelection: { instanceId: "scripted", model: "scripted-model" },
    accessMode: "full-access",
    ...(workspace === undefined ? {} : { workspace }),
  });

export const refusalText = (error: { readonly _tag: string }) =>
  "reason" in error && typeof error.reason === "string" ? error.reason : error._tag;

export const refusalOf = <A, E extends { readonly _tag: string }, R>(
  effect: Effect.Effect<A, E, R>,
) => Effect.map(Effect.flip(effect), refusalText);

interface JsonSchema {
  readonly type?: string;
  readonly description?: string;
  readonly required?: ReadonlyArray<string>;
  readonly properties?: Readonly<Record<string, JsonSchema>>;
  readonly anyOf?: ReadonlyArray<JsonSchema>;
}

interface McpReply {
  readonly id?: number;
  readonly result?: {
    readonly tools?: ReadonlyArray<{ readonly name: string; readonly inputSchema?: JsonSchema }>;
    readonly content?: ReadonlyArray<{ readonly text: string }>;
    readonly isError?: boolean;
  };
}

/** Starts `un mcp` at `level` and speaks newline-delimited JSON-RPC to it. */
export const mcpAt = async (level: string) => {
  const child = NodeChildProcess.spawn(process.execPath, [MAIN, "mcp", "--level", level], {
    env: { ...process.env, UNBLOCK_HOME: home },
    stdio: ["pipe", "pipe", "inherit"],
  });
  const replies = new Map<number, (message: McpReply) => void>();
  NodeReadline.createInterface({ input: child.stdout! }).on("line", (line) => {
    const message = JSON.parse(line) as McpReply;
    if (message.id !== undefined) replies.get(message.id)?.(message);
  });
  let nextId = 0;
  const request = (method: string, params: object = {}) =>
    new Promise<McpReply>((resolve) => {
      nextId += 1;
      replies.set(nextId, resolve);
      child.stdin!.write(`${JSON.stringify({ jsonrpc: "2.0", id: nextId, method, params })}\n`);
    });
  await request("initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "test", version: "0.0.0" },
  });
  child.stdin!.write(
    `${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`,
  );
  return {
    tools: async () => ((await request("tools/list")).result?.tools ?? []).map((tool) => tool.name),
    inputSchema: async (name: string) =>
      ((await request("tools/list")).result?.tools ?? []).find((tool) => tool.name === name)
        ?.inputSchema,
    call: async (name: string, input: object) => {
      const reply = await request("tools/call", { name, arguments: input });
      return { text: reply.result?.content?.[0]?.text ?? "", isError: reply.result?.isError };
    },
    kill: () => child.kill(),
  };
};

export const fileIn = (directory: string, file: string) =>
  NodeFS.existsSync(NodePath.join(directory, file))
    ? NodeFS.readFileSync(NodePath.join(directory, file), "utf8")
    : null;
