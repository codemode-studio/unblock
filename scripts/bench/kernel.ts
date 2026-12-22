import * as childProcess from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";

import * as NodeSocket from "@effect/platform-node/NodeSocket";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as KernelClient from "../../packages/client/src/index.ts";
import { GIT_ENV, TEST_HOME_ENV, writeGitConfig } from "../git-isolation.ts";
import { median, percentile } from "./report.ts";
import {
  indexes,
  inSequence,
  LOOP_FILE_ENV,
  type Measured,
  SAMPLER_SIGNAL,
  type Sizes,
} from "./scenarios.ts";

interface Context {
  readonly checkout: string;
  readonly work: string;
  readonly sizes: Sizes;
  readonly scenarios: ReadonlyArray<string>;
  readonly record: (measured: Measured) => void;
  readonly skip: (scenario: string, reason: string) => void;
}

export interface Kernel {
  readonly folder: string;
  readonly home: string;
  readonly env: Record<string, string>;
  readonly pid: number;
  readonly socket: string;
  readonly loopFile: string;
  readonly readyMs: number;
  readonly spawnedAt: number;
}

const SAMPLER = pathToFileURL(path.join(import.meta.dirname, "sampler.ts")).href;
const THREAD_VARIABLES = new Set(["UNBLOCK_THREAD_CREDENTIAL", "UNBLOCK_THREAD_SOCKET"]);
const OWN_VARIABLES = new Set(["NODE_OPTIONS", "NODE_COMPILE_CACHE"]);

const describe = (error: unknown) => (error instanceof Error ? error.message : String(error));

export const ran = (
  program: string,
  args: ReadonlyArray<string>,
  options: { readonly env: Record<string, string>; readonly cwd?: string; readonly stdin?: string },
) =>
  new Promise<{ readonly status: number | null; readonly stdout: string; readonly stderr: string }>(
    (resolve, reject) => {
      const child = childProcess.spawn(program, args, {
        env: options.env,
        cwd: options.cwd,
        stdio: ["pipe", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
      child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
      child.once("error", reject);
      child.once("close", (status) => resolve({ status, stdout, stderr }));
      child.stdin.end(options.stdin ?? "");
    },
  );

const timed = async <A>(work: () => Promise<A>) => {
  const started = performance.now();
  const value = await work();
  return { value, ms: performance.now() - started };
};

const elapsed = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const started = performance.now();
    const value = yield* effect;
    return { value, ms: performance.now() - started };
  });

export const clientOf = (socket: string) =>
  KernelClient.layerSocket.pipe(Layer.provide(NodeSocket.layerNet({ path: socket })));

export const on = <A, E>(
  kernel: Kernel,
  effect: Effect.Effect<A, E, KernelClient.KernelClient | Scope.Scope>,
) => Effect.runPromise(effect.pipe(Effect.provide(clientOf(kernel.socket)), Effect.scoped));

export const ask = <A>(id: string, input: unknown, output: Schema.Codec<A, unknown>) =>
  Effect.gen(function* () {
    const client = yield* KernelClient.KernelClient;
    const answer = yield* client["command.invoke"]({ id, input });
    return yield* Schema.decodeUnknownEffect(output)(answer);
  });

export const askRaw = (id: string, input: unknown) =>
  Effect.flatMap(KernelClient.KernelClient, (client) => client["command.invoke"]({ id, input }));

const bytesOf = (value: unknown) => Buffer.byteLength(JSON.stringify(value));

const Created = Schema.Struct({ threadId: Schema.String });
const Sent = Schema.Struct({ runId: Schema.String, sequence: Schema.Number });
const NextTurn = Schema.Struct({
  turn: Schema.Number,
  mcp: Schema.optional(Schema.Struct({ url: Schema.String, authorization: Schema.String })),
});
const Waited = Schema.Struct({
  status: Schema.String,
  timedOut: Schema.Boolean,
  sequence: Schema.Number,
});
const MachinesStatus = Schema.Struct({
  listen: Schema.Struct({ _tag: Schema.String, url: Schema.optional(Schema.String) }),
});
const Empty = Schema.Struct({});
const Item = Schema.Struct({
  kind: Schema.String,
  done: Schema.optional(Schema.Boolean),
  event: Schema.optional(
    Schema.Struct({
      type: Schema.String,
      payload: Schema.optional(
        Schema.Struct({
          role: Schema.optional(Schema.String),
          streaming: Schema.optional(Schema.Boolean),
        }),
      ),
    }),
  ),
});

const MODEL = { instanceId: "scripted", model: "scripted-model" };

export const active = (kernel: Kernel, ids: ReadonlyArray<string>) =>
  on(
    kernel,
    Effect.gen(function* () {
      const client = yield* KernelClient.KernelClient;
      yield* client["extension.watch"]().pipe(
        Stream.scan(
          (): ReadonlyMap<string, string> => new Map(),
          (states, event) => {
            if (event._tag === "Snapshot") {
              return new Map(event.extensions.map((status) => [status.id, status.state]));
            }
            const next = new Map(states);
            if (event._tag === "Removed") next.delete(event.id);
            else next.set(event.status.id, event.status.state);
            return next;
          },
        ),
        Stream.filter((states) => ids.every((id) => states.get(id) === "active")),
        Stream.runHead,
        Effect.timeout("60 seconds"),
      );
    }),
  );

const createIn = (folder: string) =>
  ask("threads.create", { folder, modelSelection: MODEL, accessMode: "full-access" }, Created);

/** One scripted turn that answers with `text`: send, play the agent, wait for the run to end. */
const turn = (
  threadId: string,
  text: string,
  during?: (
    next: typeof NextTurn.Type,
  ) => Effect.Effect<void, unknown, KernelClient.KernelClient | Scope.Scope>,
) =>
  Effect.gen(function* () {
    const sent = yield* ask("threads.send", { threadId, text }, Sent);
    const started = performance.now();
    const waiting = yield* Effect.forkChild(
      ask("threads.wait", { threadId, afterSequence: sent.sequence, timeoutSeconds: 60 }, Waited),
    );
    const next = yield* ask("scripted.next-turn", {}, NextTurn);
    if (during !== undefined) yield* during(next);
    yield* ask(
      "scripted.text",
      {
        turn: next.turn,
        itemId: `answer-${next.turn}`,
        text: `Answer ${next.turn}.`,
        completed: true,
      },
      Empty,
    );
    yield* ask("scripted.complete", { turn: next.turn }, Empty);
    const waited = yield* Fiber.join(waiting);
    if (waited.timedOut) return yield* Effect.die(`The run on ${threadId} did not end.`);
    return performance.now() - started;
  });

const PACED_PARAGRAPHS = 12;
const PACED_INTERVAL_MS = 450;
const PACED_PARAGRAPH_CHARS = 8_000;

/** The threads database's pages, WAL included, and the assistant text events stored for one thread. */
const textWrites = (target: Kernel, threadId: string) => {
  const database = path.join(
    target.home,
    "spaces",
    "default",
    "data",
    "threads",
    "userdata",
    "statev2.sqlite",
  );
  const now = () => {
    const db = new DatabaseSync(database, { readOnly: true });
    try {
      const row = db
        .prepare(
          `SELECT COUNT(*) AS rows, COALESCE(SUM(LENGTH(payload_json)), 0) AS bytes
           FROM orchestration_events
           WHERE stream_id = ?
             AND ((event_type = 'message.updated' AND json_extract(payload_json, '$.role') = 'assistant')
               OR (event_type = 'turn-item.updated'
                 AND json_extract(payload_json, '$.type') IN ('assistant_message', 'reasoning')))`,
        )
        .get(threadId);
      const pages = db.prepare("PRAGMA page_count").get();
      const pageSize = db.prepare("PRAGMA page_size").get();
      return {
        dbBytes: Number(pages?.page_count ?? 0) * Number(pageSize?.page_size ?? 0),
        eventRows: Number(row?.rows ?? 0),
        eventBytes: Number(row?.bytes ?? 0),
      };
    } finally {
      db.close();
    }
  };
  return {
    now,
    since: (before: ReturnType<typeof now>) => {
      const after = now();
      return {
        dbBytes: after.dbBytes - before.dbBytes,
        eventRows: after.eventRows - before.eventRows,
        eventBytes: after.eventBytes - before.eventBytes,
      };
    },
  };
};

/**
 * V8's memory reducer collects a process's heap in full about 30 and 39 seconds after it starts,
 * whatever the process does (a plain Node script shows the same). The bench's kernels run without
 * it, and the idle scenario asks for that collection instead of waiting for it.
 */
const KERNEL_FLAGS = ["--no-memory-reducer"];
const SETTLE_MS = 1_000;

/**
 * The loop delay is read over one window with the loop sampler on; then the sampler is stopped,
 * since its 10 ms timer is CPU the kernel would not spend, and the CPU is read over a second
 * window: on Linux from every thread's run time in nanoseconds, so one 10 ms clock tick is not
 * what a short window reads.
 */
async function idle(target: Kernel, seconds: number): Promise<Measured> {
  const cpuSeconds = () =>
    fs
      .readdirSync(`/proc/${target.pid}/task`)
      .reduce(
        (sum, task) =>
          sum +
          Number(
            fs.readFileSync(`/proc/${target.pid}/task/${task}/schedstat`, "utf8").split(" ")[0],
          ) /
            1e9,
        0,
      );
  const rssMB = () => {
    const status = fs.readFileSync(`/proc/${target.pid}/status`, "utf8");
    return Number(/VmRSS:\s+(\d+)/.exec(status)?.[1] ?? 0) / 1024;
  };
  const psSample = async () => {
    const ps = await ran("ps", ["-o", "rss=,cputime=", "-p", String(target.pid)], {
      env: target.env,
    });
    const [rss = "0", time = "0:0"] = ps.stdout.trim().split(/\s+/);
    const parts = time.split(/[-:]/).map(Number).toReversed();
    return {
      rssMB: Number(rss) / 1024,
      cpu:
        (parts[0] ?? 0) + (parts[1] ?? 0) * 60 + (parts[2] ?? 0) * 3600 + (parts[3] ?? 0) * 86400,
    };
  };
  const sample = async () =>
    process.platform === "linux" ? { rssMB: rssMB(), cpu: cpuSeconds() } : psSample();
  if (fs.existsSync(target.loopFile)) await samplerSays(target, "collectedAt");
  await new Promise((resolve) => setTimeout(resolve, SETTLE_MS));
  const windowStart = Date.now();
  await new Promise((resolve) => setTimeout(resolve, seconds * 1_000));
  const windowEnd = Date.now();
  const lines = () =>
    fs.existsSync(target.loopFile)
      ? fs.readFileSync(target.loopFile, "utf8").trim().split("\n")
      : [];
  const loop = lines().flatMap((line) => {
    const parsed = Schema.decodeUnknownOption(
      Schema.fromJsonString(Schema.Struct({ at: Schema.Number, p99Ms: Schema.Number })),
    )(line);
    return Option.isSome(parsed) &&
      parsed.value.at - 1_000 >= windowStart &&
      parsed.value.at <= windowEnd
      ? [parsed.value.p99Ms]
      : [];
  });
  if (fs.existsSync(target.loopFile)) await samplerSays(target, "stoppedAt");
  const before = await sample();
  const startedAt = performance.now();
  await new Promise((resolve) => setTimeout(resolve, seconds * 1_000));
  const after = await sample();
  const wall = (performance.now() - startedAt) / 1_000;
  return {
    "idle.rssMB": after.rssMB,
    "idle.cpuPct": ((after.cpu - before.cpu) / wall) * 100,
    ...(loop.length > 0 ? { "idle.loopDelayP99Ms": Math.max(...loop) } : {}),
  };
}

/** Signals the kernel's loop sampler and resolves once it says it did what the signal asks for. */
const samplerSays = (target: Kernel, answer: "collectedAt" | "stoppedAt") =>
  new Promise<void>((resolve, reject) => {
    const answered = () => fs.readFileSync(target.loopFile, "utf8").includes(`"${answer}"`);
    const watcher = fs.watch(target.loopFile, () => {
      if (answered()) finish();
    });
    const timer = setTimeout(() => {
      watcher.close();
      reject(new Error(`The kernel's loop sampler never said "${answer}".`));
    }, 10_000);
    const finish = () => {
      watcher.close();
      clearTimeout(timer);
      resolve();
    };
    process.kill(target.pid, SAMPLER_SIGNAL);
    if (answered()) finish();
  });

const kernelEnv = (checkout: string, folder: string, home: string): Record<string, string> => {
  const fixtures = path.join(checkout, "apps", "cli", "test", "fixtures");
  return {
    ...Object.fromEntries(
      Object.entries(process.env).flatMap(([key, value]) =>
        value === undefined || THREAD_VARIABLES.has(key) || OWN_VARIABLES.has(key)
          ? []
          : [[key, value]],
      ),
    ),
    ...GIT_ENV,
    UNBLOCK_HOME: home,
    PATH: [
      path.join(fixtures, "fake-claude"),
      path.join(fixtures, "fake-codex"),
      path.join(fixtures, "fake-tailscale"),
      path.join(fixtures, "fake-acp"),
      path.join(fixtures, "fake-gh"),
      process.env.PATH ?? "",
    ].join(path.delimiter),
    FAKE_CLAUDE_STATE: path.join(folder, "fake-claude"),
    CLAUDE_CONFIG_DIR: path.join(folder, "claude"),
    FAKE_CODEX_STATE: path.join(folder, "fake-codex"),
    CODEX_HOME: path.join(folder, "codex"),
    FAKE_ACP_STATE: path.join(folder, "fake-acp"),
  };
};

export const unOn = (
  checkout: string,
  kernel: { readonly env: Record<string, string> },
  args: ReadonlyArray<string>,
  stdin?: string,
) =>
  ran(process.execPath, [path.join(checkout, "apps", "cli", "src", "main.ts"), ...args], {
    env: kernel.env,
    ...(stdin === undefined ? {} : { stdin }),
  });

/** Starts a kernel with `un serve --detach` in `<folder>/home`, with the scripted agent when asked. */
export const launchKernel = async (options: {
  readonly checkout: string;
  readonly folder: string;
  readonly scripted: boolean;
  readonly env?: (folder: string) => Record<string, string>;
}): Promise<Kernel> => {
  const { checkout, folder } = options;
  const fixtures = path.join(checkout, "apps", "cli", "test", "fixtures");
  const home = path.join(folder, "home");
  fs.mkdirSync(path.join(folder, "clones"), { recursive: true });
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(
    path.join(home, "settings.json"),
    JSON.stringify({
      "threads.cloneFolder": path.join(folder, "clones"),
      "github.apiUrl": "http://127.0.0.1:9",
    }),
  );
  if (options.scripted) {
    const target = path.join(home, "spaces", "default", "extensions", "scripted");
    fs.cpSync(path.join(fixtures, "scripted", "src"), path.join(target, "src"), {
      recursive: true,
    });
    fs.copyFileSync(
      path.join(fixtures, "scripted", "extension.json"),
      path.join(target, "extension.json"),
    );
  }
  const env = kernelEnv(checkout, folder, home);
  const loopFile = path.join(folder, "loop.ndjson");
  const spawnedAt = performance.now();
  const started = await ran(
    process.execPath,
    [...KERNEL_FLAGS, path.join(checkout, "apps", "cli", "src", "main.ts"), "serve", "--detach"],
    { env: { ...env, ...options.env?.(folder) } },
  );
  const readyMs = performance.now() - spawnedAt;
  if (started.status !== 0) throw new Error(`The kernel did not start: ${started.stderr.trim()}`);
  const line = started.stdout.trim().split("\n").at(-1) ?? "";
  const { pid, socket } = Schema.decodeUnknownSync(
    Schema.fromJsonString(Schema.Struct({ pid: Schema.Number, socket: Schema.String })),
  )(line);
  return { folder, home, env, pid, socket, loopFile, readyMs, spawnedAt };
};

export const stopKernel = async (checkout: string, kernel: Kernel) => {
  const stopped = await unOn(checkout, kernel, ["stop"]);
  if (stopped.status !== 0) throw new Error(`un stop failed: ${stopped.stderr.trim()}`);
};

export const runOnKernel = async (context: Context) => {
  const { checkout, work, sizes } = context;
  const wanted = (name: string) => context.scenarios.includes(name);
  writeGitConfig();

  const start = (name: string, scripted: boolean) =>
    launchKernel({
      checkout,
      folder: path.join(work, name),
      scripted,
      env: (folder) => ({
        NODE_OPTIONS: `--expose-gc --import=${SAMPLER}`,
        [LOOP_FILE_ENV]: path.join(folder, "loop.ndjson"),
      }),
    });

  const un = (
    kernel: { readonly env: Record<string, string> },
    args: ReadonlyArray<string>,
    stdin?: string,
  ) => unOn(checkout, kernel, args, stdin);

  const stop = (kernel: Kernel) => stopKernel(checkout, kernel);

  const measure = async (name: string, measured: () => Promise<Measured>) => {
    if (!wanted(name)) return;
    console.error(`  ${name}`);
    try {
      context.record(await measured());
    } catch (error) {
      context.skip(name, describe(error));
    }
  };

  const plain = path.join(work, "plain");
  fs.mkdirSync(plain, { recursive: true });

  const firstStart = async () => {
    if (!wanted("startup")) return start("a", true);
    const cold = await start("a", true);
    await active(cold, ["threads", "scripted"]);
    context.record({
      "startup.coldReadyMs": cold.readyMs,
      "startup.coldExtensionsMs": performance.now() - cold.spawnedAt,
    });
    await stop(cold);
    return start("a", true);
  };

  const kernel = await firstStart();
  try {
    if (wanted("startup")) context.record({ "startup.readyMs": kernel.readyMs });
    await active(kernel, ["threads", "scripted"]);
    if (wanted("startup")) {
      context.record({ "startup.extensionsMs": performance.now() - kernel.spawnedAt });
    }

    await measure("rpc", () =>
      on(
        kernel,
        Effect.gen(function* () {
          const client = yield* KernelClient.KernelClient;
          for (let n = 0; n < 200; n++) yield* client["kernel.status"]();
          const each: number[] = [];
          for (let n = 0; n < sizes.rpcCalls; n++) {
            each.push((yield* elapsed(client["kernel.status"]())).ms * 1_000);
          }
          const fresh: number[] = [];
          for (let n = 0; n < sizes.rpcConnections; n++) {
            const { ms } = yield* elapsed(
              Effect.flatMap(KernelClient.KernelClient, (one) => one["kernel.status"]()).pipe(
                Effect.provide(clientOf(kernel.socket)),
                Effect.scoped,
              ),
            );
            fresh.push(ms * 1_000);
          }
          return {
            "rpc.statusUs.median": median(each),
            "rpc.statusUs.p99": percentile(each, 99),
            "rpc.newConnectionUs": median(fresh),
          };
        }),
      ),
    );

    await measure("cli", async () => {
      const each: number[] = [];
      await inSequence(indexes(sizes.cliRuns), async () => {
        const { value, ms } = await timed(() => un(kernel, ["run", "themes.list"]));
        if (value.status !== 0)
          throw new Error(`un run themes.list failed: ${value.stderr.trim()}`);
        each.push(ms);
      });
      return { "cli.runMs": median(each) };
    });

    await measure("mcp", () =>
      on(
        kernel,
        Effect.gen(function* () {
          const { threadId } = yield* createIn(plain);
          let measured: Measured = {};
          yield* turn(threadId, "List your tools.", (next) =>
            Effect.promise(async () => {
              if (next.mcp === undefined) throw new Error("The scripted turn got no MCP endpoint.");
              measured = await listTools(next.mcp.url, next.mcp.authorization, sizes.mcpLists);
            }),
          );
          return measured;
        }),
      ),
    );

    await measure("threads", () =>
      on(
        kernel,
        Effect.gen(function* () {
          const repo = path.join(work, "repo");
          yield* Effect.promise(() => makeRepo(repo));
          const inFolder: number[] = [];
          const inRepo: number[] = [];
          for (let n = 0; n < sizes.threadsCreated; n++) {
            inFolder.push((yield* elapsed(createIn(plain))).ms);
            inRepo.push((yield* elapsed(createIn(repo))).ms);
          }
          return {
            "threads.createMs": median(inFolder),
            "threads.createWorktreeMs": median(inRepo),
          };
        }),
      ),
    );

    await measure("turn", () =>
      on(
        kernel,
        Effect.gen(function* () {
          const { threadId } = yield* createIn(plain);
          for (let n = 0; n < 2; n++) yield* turn(threadId, `Warm up ${n}.`);
          const each: number[] = [];
          for (let n = 0; n < sizes.turns; n++) each.push(yield* turn(threadId, `Turn ${n}.`));
          return { "turn.runMs.median": median(each), "turn.runMs.p99": percentile(each, 99) };
        }),
      ),
    );

    await measure("streaming", () =>
      on(
        kernel,
        Effect.gen(function* () {
          const client = yield* KernelClient.KernelClient;
          const { threadId } = yield* createIn(plain);
          yield* turn(threadId, "Warm up.");
          let started = 0;
          let finished = 0;
          let received = 0;
          let sidebarItems = 0;
          const threadReady = Promise.withResolvers<void>();
          const deltas = yield* client["stream.subscribe"]({
            id: "threads.thread",
            input: { threadId, acceptBoundedSnapshot: true, acceptTextDeltas: true },
          }).pipe(
            Stream.tap(() => Effect.sync(() => threadReady.resolve())),
            Stream.map(({ item }) => Schema.decodeUnknownOption(Item)(item)),
            Stream.takeUntil((decoded) => {
              if (Option.isNone(decoded) || started === 0) return false;
              const item = decoded.value;
              if (item.kind === "text-delta") received += 1;
              const done =
                (item.kind === "text-delta" && item.done === true) ||
                (item.event?.type === "message.updated" &&
                  item.event.payload?.role === "assistant" &&
                  item.event.payload.streaming === false);
              if (done) finished = performance.now();
              return done;
            }),
            Stream.runDrain,
            Effect.timeout("120 seconds"),
            Effect.forkChild,
          );
          const sidebarReady = Promise.withResolvers<void>();
          yield* client["stream.subscribe"]({ id: "threads.sidebar", input: {} }).pipe(
            Stream.runForEach(() =>
              Effect.sync(() => {
                if (started > 0 && finished === 0) sidebarItems += 1;
                sidebarReady.resolve();
              }),
            ),
            Effect.forkScoped,
          );
          yield* Effect.promise(() => Promise.all([threadReady.promise, sidebarReady.promise]));
          const written = textWrites(kernel, threadId);
          const beforeBurst = written.now();
          yield* turn(threadId, "Stream a long answer.", (next) =>
            Effect.gen(function* () {
              started = performance.now();
              yield* askRaw("scripted.text-deltas", {
                turn: next.turn,
                itemId: `deltas-${next.turn}`,
                count: sizes.deltas,
              });
              yield* Fiber.join(deltas);
            }),
          );
          const ms = finished - started;
          const burstWrote = written.since(beforeBurst);
          const beforePaced = written.now();
          yield* turn(threadId, "Stream a paced answer.", (next) =>
            askRaw("scripted.text-deltas", {
              turn: next.turn,
              itemId: `paced-${next.turn}`,
              count: PACED_PARAGRAPHS,
              intervalMs: PACED_INTERVAL_MS,
              paragraphChars: PACED_PARAGRAPH_CHARS,
            }),
          );
          const pacedWrote = written.since(beforePaced);
          return {
            "streaming.burstMs": ms,
            "streaming.deltasPerSec": ms > 0 ? (sizes.deltas / ms) * 1_000 : 0,
            "streaming.receivedCount": received,
            "streaming.sidebarItemsCount": sidebarItems,
            "streaming.dbBytes": burstWrote.dbBytes,
            "streaming.eventRows": burstWrote.eventRows,
            "streaming.eventBytes": burstWrote.eventBytes,
            "streaming.paced.dbBytes": pacedWrote.dbBytes,
            "streaming.paced.eventRows": pacedWrote.eventRows,
            "streaming.paced.eventBytes": pacedWrote.eventBytes,
          };
        }),
      ),
    );

    if (wanted("fleet") || wanted("idle")) {
      try {
        const setup = await timed(() => buildFleet(kernel));
        const { longThread } = setup.value;
        await measure("fleet", () =>
          on(
            kernel,
            Effect.gen(function* () {
              const client = yield* KernelClient.KernelClient;
              const sidebar: number[] = [];
              const resume: number[] = [];
              const list: number[] = [];
              const read: number[] = [];
              const history: number[] = [];
              const search: number[] = [];
              const find: number[] = [];
              const bytes = {
                sidebar: 0,
                resume: 0,
                list: 0,
                read: 0,
                history: 0,
                search: 0,
                find: 0,
              };
              const searched = (
                id: string,
                input: object,
                into: number[],
                key: "search" | "find",
              ) =>
                elapsed(askRaw(id, input)).pipe(
                  Effect.tap((done) =>
                    Effect.sync(() => {
                      into.push(done.ms);
                      bytes[key] = bytesOf(done.value);
                    }),
                  ),
                  Effect.catchTag("CommandNotFound", () => Effect.void),
                );
              for (let n = 0; n < sizes.fleetReads; n++) {
                const snapshot = yield* elapsed(
                  client["stream.subscribe"]({ id: "threads.sidebar", input: {} }).pipe(
                    Stream.runHead,
                  ),
                );
                sidebar.push(snapshot.ms);
                bytes.sidebar = bytesOf(Option.getOrUndefined(snapshot.value));
                const after = Option.getOrUndefined(snapshot.value)?.sequence;
                const resumed = yield* elapsed(
                  client["stream.subscribe"]({
                    id: "threads.sidebar",
                    input: {},
                    ...(after === undefined ? {} : { after }),
                  }).pipe(Stream.runHead),
                );
                resume.push(resumed.ms);
                bytes.resume = bytesOf(Option.getOrUndefined(resumed.value));
                const listed = yield* elapsed(askRaw("threads.list", {}));
                list.push(listed.ms);
                bytes.list = bytesOf(listed.value);
                const opened = yield* elapsed(askRaw("threads.read", { threadId: longThread }));
                read.push(opened.ms);
                bytes.read = bytesOf(opened.value);
                const paged = yield* elapsed(askRaw("threads.history", { threadId: longThread }));
                history.push(paged.ms);
                bytes.history = bytesOf(paged.value);
                yield* searched("threads.search", { query: "Question 42" }, search, "search");
                yield* searched(
                  "threads.find",
                  { threadId: longThread, query: "Question 42" },
                  find,
                  "find",
                );
              }
              return {
                "fleet.setupMs": setup.ms,
                "fleet.sidebarMs": median(sidebar),
                "fleet.sidebarBytes": bytes.sidebar,
                "fleet.sidebarResumeMs": median(resume),
                "fleet.sidebarResumeBytes": bytes.resume,
                "fleet.listMs": median(list),
                "fleet.listBytes": bytes.list,
                "fleet.readMs": median(read),
                "fleet.readBytes": bytes.read,
                "fleet.historyMs": median(history),
                "fleet.historyBytes": bytes.history,
                ...(search.length === 0
                  ? {}
                  : { "fleet.searchMs": median(search), "fleet.searchBytes": bytes.search }),
                ...(find.length === 0
                  ? {}
                  : { "fleet.findMs": median(find), "fleet.findBytes": bytes.find }),
              };
            }),
          ),
        );
        await measure("idle", () => idle(kernel, sizes.idleSeconds));
      } catch (error) {
        for (const name of ["fleet", "idle"]) {
          if (wanted(name)) context.skip(name, `building the fleet failed: ${describe(error)}`);
        }
      }
    }

    await measure("remote", () => remote(kernel));
  } finally {
    await stop(kernel);
  }

  async function makeRepo(repo: string) {
    fs.mkdirSync(repo, { recursive: true });
    const env = { ...kernel.env, ...TEST_HOME_ENV };
    const git = async (...args: string[]) => {
      const result = await ran("git", args, { env, cwd: repo });
      if (result.status !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr.trim()}`);
    };
    await git("init", "-q");
    fs.writeFileSync(path.join(repo, "README.md"), "# Bench\n");
    await git("add", "README.md");
    await git("commit", "-q", "-m", "Start");
  }

  function buildFleet(target: Kernel) {
    return on(
      target,
      Effect.gen(function* () {
        const projects = Array.from({ length: 5 }, (_, n) =>
          path.join(work, "fleet", `project-${n}`),
        );
        for (const project of projects) fs.mkdirSync(project, { recursive: true });
        const keepOpen = Math.min(20, sizes.fleetThreads);
        for (let n = 0; n < sizes.fleetThreads; n++) {
          const { threadId } = yield* createIn(projects[n % projects.length] ?? plain);
          if (n >= keepOpen) yield* askRaw("threads.settle", { threadId });
        }
        const { threadId } = yield* createIn(plain);
        for (let n = 0; n < sizes.fleetTurns; n++) yield* turn(threadId, `Question ${n}.`);
        return { longThread: threadId };
      }),
    );
  }

  async function remote(target: Kernel): Promise<Measured> {
    await on(
      target,
      ask(
        "settings.set",
        { id: "machines.listen", value: { enabled: true, host: "127.0.0.1", port: 0 } },
        Schema.Unknown,
      ),
    );
    const url = await on(
      target,
      Effect.gen(function* () {
        for (let tries = 0; tries < 100; tries++) {
          const { listen } = yield* ask("machines.status", {}, MachinesStatus);
          if (listen.url !== undefined) return listen.url;
          yield* Effect.sleep("50 millis");
        }
        return yield* Effect.die("The kernel did not start listening.");
      }),
    );
    const other = await start("b", false);
    try {
      await active(other, ["machines"]);
      const code = async (args: ReadonlyArray<string>) => {
        const paired = await un(target, ["pair", ...args]);
        if (paired.status !== 0) throw new Error(`un pair failed: ${paired.stderr.trim()}`);
        return `${paired.stdout.trim().split("\n")[0] ?? ""}\n`;
      };
      const connected = await un(
        other,
        ["connect", url, "--as", "a"],
        await code(["--level", "read-only"]),
      );
      if (connected.status !== 0) throw new Error(`un connect failed: ${connected.stderr.trim()}`);
      const linked = await un(
        other,
        ["link", url, "--as", "a"],
        await code(["--link", "--level", "full-access"]),
      );
      if (linked.status !== 0) throw new Error(`un link failed: ${linked.stderr.trim()}`);

      const { kernelClient } = await import("../../apps/cli/src/kernel.ts");
      const home = process.env.UNBLOCK_HOME;
      process.env.UNBLOCK_HOME = other.home;
      const channel = await Effect.runPromise(
        Effect.gen(function* () {
          const client = yield* KernelClient.KernelClient;
          for (let n = 0; n < 50; n++) yield* client["kernel.status"]();
          const each: number[] = [];
          for (let n = 0; n < sizes.remoteCalls; n++) {
            each.push((yield* elapsed(client["kernel.status"]())).ms * 1_000);
          }
          return each;
        }).pipe(Effect.provide(kernelClient(Option.some("a"))), Effect.scoped),
      ).finally(() => {
        if (home === undefined) delete process.env.UNBLOCK_HOME;
        else process.env.UNBLOCK_HOME = home;
      });
      const calls = await on(
        other,
        Effect.gen(function* () {
          const each: number[] = [];
          const call = askRaw("machines.call", { machine: "a", command: "themes.list", input: {} });
          yield* call;
          for (let n = 0; n < sizes.machinesCalls; n++) each.push((yield* elapsed(call)).ms);
          return each;
        }),
      );
      return {
        "remote.statusUs.median": median(channel),
        "remote.statusUs.p99": percentile(channel, 99),
        "remote.machinesCallMs": median(calls),
      };
    } finally {
      await stop(other);
    }
  }
};

/** Lists the tools of the MCP server at `url` as a thread's agent does, `times` times on one session. */
const listTools = async (url: string, authorization: string, times: number): Promise<Measured> => {
  const post = (headers: Record<string, string>, body: object) =>
    fetch(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        ...headers,
      },
      body: JSON.stringify(body),
    });
  const initialized = await post(
    { authorization },
    {
      jsonrpc: "2.0",
      id: 0,
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "bench", version: "0.0.0" },
      },
    },
  );
  await initialized.text();
  const session = {
    authorization,
    "mcp-session-id": initialized.headers.get("mcp-session-id") ?? "",
    "mcp-protocol-version": "2025-06-18",
  };
  await (await post(session, { jsonrpc: "2.0", method: "notifications/initialized" })).text();
  const each: number[] = [];
  let bytes = 0;
  await inSequence(indexes(times), async (index) => {
    const id = index + 1;
    const { value, ms } = await timed(async () => {
      const response = await post(session, {
        jsonrpc: "2.0",
        id,
        method: "tools/list",
        params: {},
      });
      return response.text();
    });
    if (!value.includes('"tools"')) throw new Error(`tools/list answered ${value.slice(0, 200)}`);
    each.push(ms);
    bytes = Buffer.byteLength(value);
  });
  return { "mcp.toolsMs": median(each), "mcp.toolsBytes": bytes };
};
