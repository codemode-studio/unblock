import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeReadline from "node:readline";
import * as NodeURL from "node:url";

import * as KernelClient from "@unblock/client";
import type { CommandEntry } from "@unblock/contracts/command";
import { PROTOCOL_VERSION } from "@unblock/contracts/kernel";
import type { StreamItem } from "@unblock/contracts/stream";
import * as NodeSocket from "@effect/platform-node/NodeSocket";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";

import { socketPaths } from "../src/paths.ts";
import "./fake-claude.ts";
import "./fake-codex.ts";
import "./fake-tailscale.ts";
import { connect, post } from "./http-mcp.ts";
import { SYSTEM_SHELL } from "./system-shell.ts";
import { runOptions } from "./test-signal.ts";

interface Measured {
  readonly bytes?: number;
  readonly items?: number;
  readonly rows?: number;
  readonly tools?: number;
}

const FLEET = { settled: 40, active: 8 };
const MAX_THREAD_ISSUES = 20;
const MAX_THREAD_TAGS = 8;
const SIDEBAR_SNAPSHOT_ROWS = FLEET.active + 25;
const BIG_TOOL_OUTPUT_BYTES = 200 * 1024;
const LONG_THREAD_TURNS = [30, 60] as const;
const INBOX_CAP = 500;

const CEILINGS = {
  "sidebar cold": { bytes: 21_700 },
  "sidebar one change": { bytes: 540 },
  "sidebar one change, a thread at its issue cap": { bytes: 4_900 },
  "sidebar one change, a grouped thread at its tag cap": { bytes: 1_300 },
  "sidebar, nothing changed": { bytes: 19, rows: 0 },
  "thread during a plain turn": { items: 25, bytes: 32_050 },
  "thread during a 200-delta turn": { items: 26, bytes: 35_850 },
  "thread during a 2000-delta turn": { items: 26, bytes: 69_600 },
  "thread during a paced answer": { items: 26, bytes: 60_600 },
  "thread during a paced answer, live text": { items: 41, bytes: 84_500 },
  "threads.read of a long thread": { bytes: 10_300 },
  "threads.read of a full-size result": { bytes: 1_510 },
  "threads.wait of a full-size result": { bytes: 32_600 },
  "thread snapshot with a full-size result": { bytes: 47_650 },
  "threads.history page": { bytes: 145_200 },
  "big tool output in the lists": { bytes: 0 },
  "big tool output on the thread": { items: 24, bytes: 31_150 },
  "agent's MCP tools": { bytes: 142_300, tools: 224 },
  "names of the agent's MCP tools": { bytes: 4_350 },
  "what the agent is told about Unblock": { bytes: 2_300 },
  "agent's short MCP tools": { bytes: 13_700, tools: 11 },
  "agent's listing of the user's MCP tools": { bytes: 24_500 },
  "agent's tool search page": { bytes: 8_060, tools: 8 },
  "kernel.hello": { bytes: 200 },
  "threads.search of a common word": { bytes: 8_750 },
  "threads.queue of long messages": { bytes: 45_000 },
  "threads.queue of one long message": { bytes: 16_500 },
  "terminal.output snapshot": { bytes: 600 },
  "terminal.output of 30 KB": { bytes: 41_500 },
  "workflows.get of a full-size run": { bytes: 9_200 },
  "workflows.all snapshot with a full-size run": { bytes: 1_750 },
  "inbox.all snapshot at the cap": { bytes: 304_000 },
  "inbox.all one change": { bytes: 700 },
  "inbox.unread at the cap": { bytes: 40 },
} satisfies Record<string, Measured>;

type Scenario = keyof typeof CEILINGS;

/** Held per command, so adding one passes and one that says too much fails by name. */
const COMMAND_CEILINGS = {
  "command.list": { average: 290, largest: 1_600 },
  "command.list with input schemas": { average: 650, largest: 4_300 },
};

const STREAMED_TURNS = [
  {
    deltas: { count: 200 },
    plain: "thread during a 200-delta turn",
  },
  {
    deltas: { count: 2000 },
    plain: "thread during a 2000-delta turn",
  },
  {
    deltas: { count: 6, intervalMs: 450, paragraphChars: 4000 },
    plain: "thread during a paced answer",
    live: "thread during a paced answer, live text",
  },
] as const satisfies ReadonlyArray<{
  readonly deltas: object;
  readonly plain: Scenario;
  readonly live?: Scenario;
}>;

const RAISE_ON_PURPOSE = ". If you added a tool on purpose, raise the ceiling in the same change.";

const violations = (scenario: Scenario, observed: Measured) => {
  const ceiling: Measured = CEILINGS[scenario];
  return (["bytes", "items", "rows", "tools"] as const).flatMap((metric) => {
    const value = observed[metric];
    const limit = ceiling[metric];
    if (value === undefined || limit === undefined || value <= limit) return [];
    const advice =
      scenario === "agent's MCP tools" || scenario === "agent's short MCP tools"
        ? RAISE_ON_PURPOSE
        : "";
    return [`${scenario}: ${metric} ${value} exceeded ceiling ${limit}${advice}`];
  });
};

const REPO = NodeURL.fileURLToPath(new URL("../../../", import.meta.url));
const MAIN = NodePath.join(REPO, "apps/cli/src/main.ts");
const SCRIPTED = NodeURL.fileURLToPath(new URL("./fixtures/scripted", import.meta.url));
const FAKE_MCP = NodeURL.fileURLToPath(new URL("./fixtures/fake-mcp/server.mjs", import.meta.url));
const SLOW = { timeout: 120_000 };
const MODEL = { instanceId: "scripted", model: "scripted-model" };

let home: string;
let kernel: NodeChildProcess.ChildProcess;

const bytesOf = (value: unknown) =>
  Buffer.byteLength(
    JSON.stringify(value)
      .replaceAll(home, "<home>")
      .replaceAll(REPO, "<repo>/")
      .replaceAll(NodeOS.hostname(), "<host>"),
  );

const commandViolations = (
  list: keyof typeof COMMAND_CEILINGS,
  commands: ReadonlyArray<CommandEntry>,
) => {
  const { average, largest } = COMMAND_CEILINGS[list];
  const observed = Math.ceil(bytesOf(commands) / commands.length);
  return [
    ...(observed > average
      ? [`${list}: ${observed} bytes a command on average exceeded ceiling ${average}`]
      : []),
    ...commands.flatMap((command) => {
      const bytes = bytesOf(command);
      return bytes > largest
        ? [`${list}: ${command.id} takes ${bytes} bytes, over the ceiling of ${largest}`]
        : [];
    }),
  ];
};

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
    runOptions(),
  );

const invoke = <A>(id: string, input: object, output: Schema.Codec<A, unknown>) =>
  Effect.gen(function* () {
    const client = yield* KernelClient.KernelClient;
    const answer = yield* client["command.invoke"]({ id, input });
    return yield* Schema.decodeUnknownEffect(output)(answer);
  });

const invokeRaw = (id: string, input: object) =>
  Effect.flatMap(KernelClient.KernelClient, (client) => client["command.invoke"]({ id, input }));

const Empty = Schema.Struct({});
const Created = Schema.Struct({ threadId: Schema.String });
const Sent = Schema.Struct({ runId: Schema.String });
const NextTurn = Schema.Struct({
  turn: Schema.Number,
  instructions: Schema.String,
  mcp: Schema.optional(Schema.Struct({ url: Schema.String, authorization: Schema.String })),
});
type NextTurn = typeof NextTurn.Type;
const Row = Schema.Struct({
  threadId: Schema.String,
  title: Schema.String,
  working: Schema.Boolean,
  tags: Schema.optional(Schema.Array(Schema.String)),
});
const Item = Schema.Struct({
  kind: Schema.String,
  row: Schema.optional(Row),
  rows: Schema.optional(Schema.Array(Row)),
  event: Schema.optional(
    Schema.Struct({
      type: Schema.String,
      payload: Schema.Struct({
        id: Schema.optional(Schema.String),
        status: Schema.optional(Schema.String),
        checkpointId: Schema.optional(Schema.NullOr(Schema.String)),
      }),
    }),
  ),
});
type Item = typeof Item.Type;
const decodeItem = Schema.decodeUnknownOption(Item);

interface Received {
  readonly sequence: number;
  readonly item: Item;
  readonly bytes: number;
}

const follow = (id: string, input: object, after?: number) =>
  Effect.gen(function* () {
    const client = yield* KernelClient.KernelClient;
    const items = yield* Queue.unbounded<StreamItem>();
    yield* client["stream.subscribe"]({
      id,
      input,
      ...(after === undefined ? {} : { after }),
    }).pipe(
      Stream.runForEach((item) => Queue.offer(items, item)),
      Effect.forkScoped,
    );
    const next = Effect.map(Queue.take(items), ({ sequence, item }): Received => ({
      sequence,
      item: Option.getOrElse(decodeItem(item), () => ({ kind: "undecoded" })),
      bytes: bytesOf(item),
    }));
    const until = (done: (item: Item) => boolean) =>
      Effect.gen(function* () {
        const received: Array<Received> = [];
        while (true) {
          const entry = yield* next;
          received.push(entry);
          if (done(entry.item)) return received;
        }
      });
    return { next, until };
  });
type Follower = Effect.Success<ReturnType<typeof follow>>;

const total = (received: ReadonlyArray<Received>) => ({
  items: received.length,
  bytes: received.reduce((sum, entry) => sum + entry.bytes, 0),
});

const isSnapshot = (item: Item) => item.kind === "snapshot";

const followThread = (threadId: string, acceptLiveText = false) =>
  Effect.gen(function* () {
    const thread = yield* follow("threads.thread", {
      threadId,
      acceptBoundedSnapshot: true,
      acceptTextDeltas: true,
      ...(acceptLiveText ? { acceptLiveText } : {}),
    });
    yield* thread.until(isSnapshot);
    return thread;
  });

const createIn = (name: string, title: string) =>
  Effect.gen(function* () {
    const folder = NodePath.join(home, name);
    NodeFS.mkdirSync(folder, { recursive: true });
    const { threadId } = yield* invoke(
      "threads.create",
      { folder, modelSelection: MODEL, accessMode: "full-access", title },
      Created,
    );
    return threadId;
  });

type Play = (next: NextTurn) => Effect.Effect<unknown, unknown, KernelClient.KernelClient>;

const answer: Play = (next) =>
  invoke(
    "scripted.text",
    { turn: next.turn, itemId: `answer-${next.turn}`, text: "A plain answer.", completed: true },
    Empty,
  );

const turnEnded =
  (runId: string) =>
  ({ event }: Item) =>
    event?.type === "run.updated" &&
    event.payload.id === runId &&
    event.payload.status === "completed" &&
    typeof event.payload.checkpointId === "string";

const turnOn = (thread: Follower, threadId: string, play: Play = answer, alsoOn?: Follower) =>
  Effect.gen(function* () {
    const { runId } = yield* invoke("threads.send", { threadId, text: "Go on." }, Sent);
    const next = yield* invoke("scripted.next-turn", { threadId }, NextTurn);
    yield* play(next);
    yield* invoke("scripted.complete", { turn: next.turn }, Empty);
    const received = yield* thread.until(turnEnded(runId));
    return {
      received,
      alsoReceived: alsoOn === undefined ? [] : yield* alsoOn.until(turnEnded(runId)),
    };
  });

const startKernel = async () => {
  kernel = NodeChildProcess.spawn(process.execPath, [MAIN, "serve"], {
    env: { ...process.env, UNBLOCK_HOME: home },
    stdio: ["ignore", "pipe", "inherit"],
  });
  const lines = NodeReadline.createInterface({ input: kernel.stdout! });
  await new Promise<void>((resolve, reject) => {
    lines.on("line", (line) => {
      if (line.includes("Kernel listening")) resolve();
    });
    kernel.once("exit", (code) => reject(new Error(`The kernel exited with code ${code}.`)));
  });
};

const activeExtensions = Effect.gen(function* () {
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
    Stream.filter((states) =>
      [
        "threads",
        "scripted",
        "terminal",
        "workflows",
        "workflow-fixture",
        "inbox",
        "inbox-fixture",
      ].every((id) => states.get(id) === "active"),
    ),
    Stream.runHead,
  );
});

const McpTools = Schema.fromJsonString(
  Schema.Struct({ result: Schema.Struct({ tools: Schema.Array(Schema.Unknown) }) }),
);

const messageOf = async (response: Response) => {
  const body = await response.text();
  return response.headers.get("content-type")?.includes("text/event-stream")
    ? (body
        .split("\n")
        .find((line) => line.startsWith("data:"))
        ?.slice(5) ?? "")
    : body;
};

const SHORT_LIST = { "un-tool-exposure": "deferred-proxy" };

const toolsOf = async (
  url: string,
  authorization: string,
  headers: Record<string, string> = {},
) => {
  const initialized = await post(
    url,
    { ...headers, authorization },
    {
      jsonrpc: "2.0",
      id: 0,
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "test", version: "0.0.0" },
      },
    },
  );
  await messageOf(initialized);
  const session = {
    ...headers,
    authorization,
    "mcp-session-id": initialized.headers.get("mcp-session-id") ?? "",
    "mcp-protocol-version": "2025-06-18",
  };
  await post(url, session, { jsonrpc: "2.0", method: "notifications/initialized" });
  const listed = await post(url, session, { jsonrpc: "2.0", id: 1, method: "tools/list" });
  return Schema.decodeUnknownSync(McpTools)(await messageOf(listed)).result.tools;
};

beforeAll(async () => {
  const scratch = NodePath.join(REPO, ".scratch", "tmp");
  NodeFS.mkdirSync(scratch, { recursive: true });
  home = NodeFS.mkdtempSync(NodePath.join(scratch, "budgets-"));
  const target = NodePath.join(home, "spaces", "default", "extensions", "scripted");
  NodeFS.cpSync(NodePath.join(SCRIPTED, "src"), NodePath.join(target, "src"), { recursive: true });
  NodeFS.copyFileSync(
    NodePath.join(SCRIPTED, "extension.json"),
    NodePath.join(target, "extension.json"),
  );
  const fixture = NodePath.join(REPO, "apps/cli/test/fixtures/workflow-fixture");
  const workflows = NodePath.join(home, "spaces", "default", "extensions", "workflow-fixture");
  NodeFS.cpSync(NodePath.join(fixture, "src"), NodePath.join(workflows, "src"), {
    recursive: true,
  });
  NodeFS.copyFileSync(
    NodePath.join(fixture, "extension.json"),
    NodePath.join(workflows, "extension.json"),
  );
  const inbox = NodePath.join(REPO, "apps/cli/test/fixtures/inbox-fixture");
  const source = NodePath.join(home, "spaces", "default", "extensions", "inbox-fixture");
  NodeFS.cpSync(NodePath.join(inbox, "src"), NodePath.join(source, "src"), { recursive: true });
  NodeFS.copyFileSync(
    NodePath.join(inbox, "extension.json"),
    NodePath.join(source, "extension.json"),
  );
  await startKernel();
  await run(activeExtensions);
});

afterAll(async () => {
  const exited = new Promise((resolve) => kernel.once("exit", resolve));
  kernel.kill();
  await exited;
  NodeFS.rmSync(home, { recursive: true, force: true });
});

describe("what the kernel sends stays within its budget", () => {
  it(
    "sends a bounded sidebar snapshot, one small row for one change, and no rows to a client that resumes with nothing changed",
    SLOW,
    async () => {
      const result = await run(
        Effect.gen(function* () {
          const threadIds: Array<string> = [];
          for (let n = 0; n < FLEET.settled + FLEET.active; n++) {
            threadIds.push(yield* createIn("fleet", `Fleet thread ${String(n).padStart(2, "0")}`));
          }
          for (const threadId of threadIds.slice(0, FLEET.settled)) {
            yield* invokeRaw("threads.settle", { threadId });
          }
          for (let n = 1; n <= MAX_THREAD_ISSUES; n++) {
            yield* invokeRaw("threads.linkIssue", {
              threadId: threadIds.at(-1),
              issue: `SCR-${n}`,
            });
          }
          const sidebar = yield* follow("threads.sidebar", {});
          const [snapshot] = yield* sidebar.until(isSnapshot);
          yield* invokeRaw("threads.rename", {
            threadId: threadIds.at(-2),
            title: "Fleet thread renamed",
          });
          const change = yield* sidebar.until(({ row }) => row?.title === "Fleet thread renamed");
          yield* invokeRaw("threads.rename", {
            threadId: threadIds.at(-1),
            title: "Fleet thread with issues renamed",
          });
          const capped = yield* sidebar.until(
            ({ row }) => row?.title === "Fleet thread with issues renamed",
          );
          const last = capped.at(-1)?.sequence;
          const resumed = yield* follow("threads.sidebar", {}, last);
          const resume = yield* resumed.until(
            (item) => item.kind === "resumed" || isSnapshot(item),
          );
          const grouped = threadIds.at(-3);
          yield* invokeRaw("threads.group", { threadId: grouped, group: { name: "g".repeat(80) } });
          for (let n = 1; n <= MAX_THREAD_TAGS; n++) {
            yield* invokeRaw("threads.tag", {
              threadId: grouped,
              tag: `${n}`.padEnd(64, "t"),
              tagged: true,
            });
          }
          yield* sidebar.until(({ row }) => row?.tags?.length === MAX_THREAD_TAGS);
          yield* invokeRaw("threads.rename", { threadId: grouped, title: "Fleet thread grouped" });
          const groupedChange = yield* sidebar.until(
            ({ row }) => row?.title === "Fleet thread grouped",
          );
          return {
            rows: snapshot?.item.rows?.length,
            change: change.map(({ item }) => item.kind),
            violations: [
              ...violations("sidebar cold", { bytes: snapshot?.bytes ?? 0 }),
              ...violations("sidebar one change", total(change)),
              ...violations("sidebar one change, a thread at its issue cap", total(capped)),
              ...violations(
                "sidebar one change, a grouped thread at its tag cap",
                total(groupedChange),
              ),
              ...violations("sidebar, nothing changed", {
                bytes: total(resume).bytes,
                rows: resume.reduce(
                  (sum, { item }) =>
                    sum + (item.rows?.length ?? 0) + (item.row === undefined ? 0 : 1),
                  0,
                ),
              }),
            ],
          };
        }),
      );
      expect(result).toEqual({
        rows: SIDEBAR_SNAPSHOT_ROWS,
        change: ["row.updated"],
        violations: [],
      });
    },
  );

  it("sends a reopened thread everything it missed in one frame", SLOW, async () => {
    const { sequences, ended } = await run(
      Effect.gen(function* () {
        const threadId = yield* createIn("reopened", "Reopened");
        const thread = yield* followThread(threadId);
        const left = (yield* turnOn(thread, threadId)).received.at(-1);
        const second = (yield* turnOn(thread, threadId)).received.at(-1);
        const client = yield* KernelClient.KernelClient;
        const missed = yield* client["stream.subscribe"](
          {
            id: "threads.thread",
            input: { threadId, acceptBoundedSnapshot: true, acceptTextDeltas: true },
            after: left?.sequence,
          },
          { streamBufferSize: 256 },
        ).pipe(Stream.toPull, Effect.flatten, Effect.scoped);
        return { sequences: missed.map(({ sequence }) => sequence), ended: second?.sequence };
      }),
    );
    expect(sequences).toContain(ended);
  });

  it(
    "sends a turn in a few items, and a streamed answer in far fewer items than deltas",
    SLOW,
    async () => {
      const result = await run(
        Effect.gen(function* () {
          const threadId = yield* createIn("turns", "Turns");
          const thread = yield* followThread(threadId);
          const live = yield* followThread(threadId, true);
          yield* turnOn(thread, threadId, answer, live);
          const found = violations(
            "thread during a plain turn",
            total((yield* turnOn(thread, threadId, answer, live)).received),
          );
          for (const streamed of STREAMED_TURNS) {
            const deltas: Play = (next) =>
              invoke(
                "scripted.text-deltas",
                { turn: next.turn, itemId: `deltas-${next.turn}`, ...streamed.deltas },
                Empty,
              );
            const { received, alsoReceived } = yield* turnOn(thread, threadId, deltas, live);
            found.push(...violations(streamed.plain, total(received)));
            if ("live" in streamed) found.push(...violations(streamed.live, total(alsoReceived)));
          }
          return found;
        }),
      );
      expect(result).toEqual([]);
    },
  );

  it("answers a search and a queue read within a bound however much matches", SLOW, async () => {
    const result = await run(
      Effect.gen(function* () {
        for (let n = 0; n < 60; n++) yield* createIn("search", `Bounded search ${n}`);
        const found = yield* invokeRaw("threads.search", { query: "Bounded search", limit: 50 });
        const threadId = yield* createIn("queue", "Queue");
        yield* invoke("threads.send", { threadId, text: "Go on." }, Sent);
        yield* invoke("scripted.next-turn", { threadId }, NextTurn);
        for (let n = 0; n < 25; n++) {
          yield* invoke(
            "threads.send",
            { threadId, text: `${n} ${"x".repeat(3_000)}`, mode: "queue" },
            Sent,
          );
        }
        const queued = yield* invokeRaw("threads.queue", { threadId });
        const { runId } = yield* invoke(
          "threads.send",
          { threadId, text: "x".repeat(20_000), mode: "queue" },
          Sent,
        );
        const one = yield* invokeRaw("threads.queue", { threadId, runId });
        yield* invoke("threads.interrupt", { threadId, holdQueue: true }, Schema.Unknown);
        yield* invoke("threads.wait", { threadId, timeoutSeconds: 60 }, Schema.Unknown);
        return [
          ...violations("threads.search of a common word", { bytes: bytesOf(found) }),
          ...violations("threads.queue of long messages", { bytes: bytesOf(queued) }),
          ...violations("threads.queue of one long message", { bytes: bytesOf(one) }),
        ];
      }),
    );
    expect(result).toEqual([]);
  });

  it("reads a long thread within a bound that does not grow with its turns", SLOW, async () => {
    const result = await run(
      Effect.gen(function* () {
        const threadId = yield* createIn("long", "Long");
        const thread = yield* followThread(threadId);
        const reads: Array<number> = [];
        let turns = 0;
        for (const target of LONG_THREAD_TURNS) {
          for (; turns < target; turns++) yield* turnOn(thread, threadId);
          reads.push(bytesOf(yield* invokeRaw("threads.read", { threadId })));
        }
        const page = bytesOf(yield* invokeRaw("threads.history", { threadId }));
        return [
          ...reads.flatMap((bytes) => violations("threads.read of a long thread", { bytes })),
          ...violations("threads.history page", { bytes: page }),
        ];
      }),
    );
    expect(result).toEqual([]);
  });

  it("keeps a big tool output out of the lists and the thread's stream", SLOW, async () => {
    const result = await run(
      Effect.gen(function* () {
        const threadId = yield* createIn("tool", "Tool");
        const thread = yield* followThread(threadId);
        yield* turnOn(thread, threadId);
        const lists = Effect.gen(function* () {
          const sidebar = yield* Effect.scoped(
            Effect.flatMap(follow("threads.sidebar", {}), ({ next }) => next),
          );
          return sidebar.bytes + bytesOf(yield* invokeRaw("threads.list", {}));
        });
        const before = yield* lists;
        const { received: onThread } = yield* turnOn(thread, threadId, (next) =>
          invoke(
            "scripted.tool",
            {
              turn: next.turn,
              itemId: `tool-${next.turn}`,
              command: "cat build.log",
              output: "x".repeat(BIG_TOOL_OUTPUT_BYTES),
              completed: true,
            },
            Empty,
          ),
        );
        const after = yield* lists;
        return [
          ...violations("big tool output in the lists", { bytes: after - before }),
          ...violations("big tool output on the thread", total(onThread)),
        ];
      }),
    );
    expect(result).toEqual([]);
  });

  it(
    "sends a run's full-size result and schema once, keeping the run on threads.read",
    SLOW,
    async () => {
      const result = await run(
        Effect.gen(function* () {
          const threadId = yield* createIn("results", "A full-size result");
          const outputSchema = {
            type: "object",
            description: "x".repeat(31_900),
            properties: { text: { type: "string" } },
          };
          yield* invoke("threads.send", { threadId, text: "Report.", outputSchema }, Sent);
          const next = yield* invoke("scripted.next-turn", { threadId }, NextTurn);
          if (next.mcp === undefined) throw new Error("No MCP session.");
          const agent = yield* Effect.promise(() =>
            connect(next.mcp!.url, next.mcp!.authorization),
          );
          const json = JSON.stringify({ text: "y".repeat(31_980) });
          const submitted = yield* Effect.promise(() =>
            agent.call("threads_submitOutput", { json }),
          );
          yield* invoke("scripted.complete", { turn: next.turn }, Empty);
          const waited = yield* invokeRaw("threads.wait", { threadId, timeoutSeconds: 60 });
          const readRaw = yield* invokeRaw("threads.read", { threadId });
          const read = yield* Schema.decodeUnknownEffect(
            Schema.Struct({
              recentRuns: Schema.Array(Schema.Struct({ output: Schema.optional(Schema.Unknown) })),
              note: Schema.optional(Schema.String),
            }),
          )(readRaw);
          const thread = yield* follow("threads.thread", {
            threadId,
            acceptBoundedSnapshot: true,
            acceptTextDeltas: true,
          });
          const [snapshot] = yield* thread.until(isSnapshot);
          return {
            submitted: submitted.isError,
            runs: read.recentRuns.length,
            note: read.note,
            violations: [
              ...violations("threads.read of a full-size result", { bytes: bytesOf(readRaw) }),
              ...violations("threads.wait of a full-size result", { bytes: bytesOf(waited) }),
              ...violations("thread snapshot with a full-size result", {
                bytes: snapshot?.bytes ?? 0,
              }),
            ],
          };
        }),
      );
      expect(result).toEqual({
        submitted: false,
        runs: 1,
        note: "The newest run's output is left out to fit: threads.wait gives it.",
        violations: [],
      });
    },
  );

  it("sends a workflow run's full-size values within a bound", SLOW, async () => {
    const result = await run(
      Effect.gen(function* () {
        const client = yield* KernelClient.KernelClient;
        const full = "x".repeat(31_900);
        const { runId } = yield* Effect.flatMap(
          invokeRaw("workflows.start", { workflow: "echo", input: { text: full } }),
          Schema.decodeUnknownEffect(Schema.Struct({ runId: Schema.String })),
        );
        yield* client["stream.subscribe"]({ id: "workflows.all", input: {} }).pipe(
          Stream.filter(({ item }) => JSON.stringify(item).includes('"detail":"approve"')),
          Stream.runHead,
        );
        yield* invokeRaw("workflows.signal", { runId, wait: "later", value: full });
        const got = yield* invokeRaw("workflows.get", { runId });
        const snapshot = yield* client["stream.subscribe"]({
          id: "workflows.all",
          input: {},
        }).pipe(Stream.runHead);
        yield* invokeRaw("workflows.cancel", { runId });
        return [
          ...violations("workflows.get of a full-size run", { bytes: bytesOf(got) }),
          ...violations("workflows.all snapshot with a full-size run", {
            bytes: bytesOf(Option.getOrThrow(snapshot)),
          }),
        ];
      }),
    );
    expect(result).toEqual([]);
  });

  it("sends a bounded inbox snapshot at the cap, and one item for one change", SLOW, async () => {
    const result = await run(
      Effect.gen(function* () {
        const client = yield* KernelClient.KernelClient;
        yield* invokeRaw("inbox-fixture.set", { count: INBOX_CAP });
        yield* invokeRaw("inbox.refresh", {});
        const received = yield* Queue.unbounded<StreamItem>();
        yield* client["stream.subscribe"]({ id: "inbox.all", input: {} }).pipe(
          Stream.runForEach((item) => Queue.offer(received, item)),
          Effect.forkScoped,
        );
        const snapshot = yield* Queue.take(received);
        const { items, unread } = (yield* invokeRaw("inbox.list", { limit: 2 })) as {
          items: ReadonlyArray<{ id: string }>;
          unread: number;
        };
        const counts = yield* Queue.unbounded<StreamItem>();
        yield* client["stream.subscribe"]({ id: "inbox.unread", input: {} }).pipe(
          Stream.runForEach((item) => Queue.offer(counts, item)),
          Effect.forkScoped,
        );
        const initial = yield* Queue.take(counts);
        yield* invokeRaw("inbox.markSeen", { ids: [items[0]!.id] });
        const seen = yield* Queue.take(counts);
        yield* invokeRaw("inbox.markDone", { ids: [items[0]!.id] });
        yield* invokeRaw("inbox.markDone", { ids: [items[1]!.id] });
        const done = yield* Queue.take(counts);
        const change = yield* Queue.take(received);
        return {
          unread,
          counts: [initial.item, seen.item, done.item],
          documents: (snapshot.item as { documents: ReadonlyArray<unknown> }).documents.length,
          violations: [
            ...violations("inbox.unread at the cap", { bytes: bytesOf(initial) }),
            ...violations("inbox.all snapshot at the cap", { bytes: bytesOf(snapshot) }),
            ...violations("inbox.all one change", { bytes: bytesOf(change) }),
          ],
        };
      }),
    );
    expect(result.documents).toBe(INBOX_CAP);
    expect(result.unread).toBe(INBOX_CAP);
    expect(result.counts).toEqual([
      { count: INBOX_CAP },
      { count: INBOX_CAP - 1 },
      { count: INBOX_CAP - 2 },
    ]);
    expect(result.violations).toEqual([]);
  });

  it(
    "gives a thread's agent a tool list of bounded size, however many tools the user's MCP servers have",
    SLOW,
    async () => {
      const servers = ["files", "issues", "designs"];
      for (const name of servers) {
        const state = NodePath.join(home, `fake-mcp-${name}`);
        NodeFS.mkdirSync(state, { recursive: true });
        NodeFS.writeFileSync(
          NodePath.join(state, "tools.json"),
          JSON.stringify(
            Array.from({ length: 200 }, (_, index) => ({
              name: `${name}_tool_${index}`,
              description: `Does the ${index}th thing with ${name}. `.repeat(20),
              inputSchema: { type: "object", properties: { text: { type: "string" } } },
            })),
          ),
        );
      }
      const result = await run(
        Effect.gen(function* () {
          for (const name of servers) {
            yield* invokeRaw("mcp-servers.set", {
              name,
              command: process.execPath,
              args: [FAKE_MCP, NodePath.join(home, `fake-mcp-${name}`)],
              enabled: true,
            });
          }
          const threadId = yield* createIn("mcp", "Tools");
          const thread = yield* followThread(threadId);
          let tools: ReadonlyArray<unknown> = [];
          let names: ReadonlyArray<string> = [];
          let told = "";
          let short: ReadonlyArray<unknown> = [];
          let page: { readonly tools: ReadonlyArray<unknown> } = { tools: [] };
          let listing = "";
          yield* turnOn(thread, threadId, (next) =>
            Effect.promise(async () => {
              if (next.mcp === undefined) throw new Error("The scripted turn got no MCP endpoint.");
              tools = await toolsOf(next.mcp.url, next.mcp.authorization);
              short = await toolsOf(next.mcp.url, next.mcp.authorization, SHORT_LIST);
              names = await (await connect(next.mcp.url, next.mcp.authorization)).tools();
              told = next.instructions;
              const agent = await connect(next.mcp.url, next.mcp.authorization, SHORT_LIST);
              const found = await agent.call("searchTools", { query: "thread" });
              page = JSON.parse(found.text) as typeof page;
              listing = (await agent.call("callTool", { name: "mcp-servers_tools", arguments: {} }))
                .text;
            }),
          );
          for (const name of servers) yield* invokeRaw("mcp-servers.remove", { name });
          return [
            ...violations("agent's MCP tools", { bytes: bytesOf(tools), tools: tools.length }),
            ...violations("names of the agent's MCP tools", { bytes: bytesOf(names) }),
            ...violations("what the agent is told about Unblock", { bytes: bytesOf(told) }),
            ...violations("agent's short MCP tools", {
              bytes: bytesOf(short),
              tools: short.length,
            }),
            ...violations("agent's tool search page", {
              bytes: bytesOf(page),
              tools: page.tools.length,
            }),
            ...violations("agent's listing of the user's MCP tools", {
              bytes: Buffer.byteLength(listing),
            }),
            ...(listing.includes('"truncated":true')
              ? []
              : [`The listing was not cut: ${listing.slice(0, 200)}`]),
          ];
        }),
      );
      expect(result).toEqual([]);
    },
  );

  it("sends a terminal's redraw and its output within a bound", SLOW, async () => {
    const result = await run(
      Effect.gen(function* () {
        yield* invokeRaw("settings.set", { id: "terminal.shell", value: SYSTEM_SHELL });
        const threadId = yield* createIn("terminal", "Terminal");
        const { terminalId } = yield* invoke(
          "terminal.open",
          { threadId, cols: 120, rows: 30 },
          Schema.Struct({ terminalId: Schema.Number }),
        );
        const client = yield* KernelClient.KernelClient;
        const items = yield* Queue.unbounded<StreamItem>();
        yield* client["stream.subscribe"]({
          id: "terminal.output",
          input: { threadId, terminalId },
        }).pipe(
          Stream.runForEach((item) => Queue.offer(items, item)),
          Effect.forkScoped,
        );
        const snapshot = bytesOf((yield* Queue.take(items)).item);
        yield* invokeRaw("terminal.run", {
          threadId,
          terminalId,
          command: "head -c 30000 /dev/zero | tr '\\0' a; printf 'zz-%s\\n' end",
        });
        let output = 0;
        let text = "";
        while (!text.includes("zz-end")) {
          const { item } = yield* Queue.take(items);
          const data = Schema.decodeUnknownOption(Schema.Struct({ data: Schema.String }))(item);
          if (Option.isSome(data)) {
            output += bytesOf(item);
            text += Buffer.from(data.value.data, "base64").toString();
          }
        }
        yield* invokeRaw("terminal.close", { threadId, terminalId });
        return [
          ...violations("terminal.output snapshot", { bytes: snapshot }),
          ...violations("terminal.output of 30 KB", { bytes: output }),
        ];
      }),
    );
    expect(result).toEqual([]);
  });

  it("answers hello and the command list within a bound", SLOW, async () => {
    const result = await run(
      Effect.gen(function* () {
        const client = yield* KernelClient.KernelClient;
        const hello = yield* client["kernel.hello"]({ protocol: PROTOCOL_VERSION });
        const commands = yield* client["command.list"]();
        const withInputs = yield* client["command.list"]({ schemas: "input" });
        return [
          ...violations("kernel.hello", { bytes: bytesOf(hello) }),
          ...commandViolations("command.list", commands),
          ...commandViolations("command.list with input schemas", withInputs),
        ];
      }),
    );
    expect(result).toEqual([]);
  });
});
