import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { StringDecoder } from "node:string_decoder";
import * as zlib from "node:zlib";

import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as KernelClient from "../../packages/client/src/index.ts";
import { active, ask, askRaw, type Kernel, launchKernel, on, stopKernel } from "./kernel.ts";
import { inSequence } from "./scenarios.ts";
import { readUpstream, type Upstream, UPSTREAM_FILES } from "./upstream.ts";

type From = "client" | "kernel";

interface Frame {
  readonly from: From;
  readonly text: string;
}

/** One measured situation: what crossed the socket, and what the client decoded from it. */
interface Measured {
  readonly frames: ReadonlyArray<Frame>;
  /** Every frame of the connection, when `frames` is a part of it, so compression starts warm. */
  readonly connection?: ReadonlyArray<Frame>;
  readonly rows?: number | undefined;
}

type Counted = "both" | "received";

interface Totals {
  readonly frameBytes: number;
  readonly items: number;
  readonly itemBytes: number;
  readonly deflatedBytes: number;
}

type Client = KernelClient.KernelClient;
type Work<A> = Effect.Effect<A, unknown, Client | Scope.Scope>;

const MODEL = { instanceId: "scripted", model: "scripted-model" };
const DEFLATE_THRESHOLD = 1_024;
const SYNC_FLUSH_TAIL = 4;

/** The opt-ins upstream's benchmark client sends, all of which `threads.thread` accepts. */
const THEIR_THREAD_OPT_INS = {
  acceptBoundedSnapshot: true,
  acceptDeferredWork: true,
  acceptDeferredTurns: true,
  acceptCompactTurnItems: true,
  acceptCompactItemBodies: true,
  acceptCompactIds: true,
  acceptDedupedBodies: true,
  acceptTextDeltas: true,
  acceptPrunedOffWindowMessages: true,
};
const APP_THREAD_OPT_INS = { acceptBoundedSnapshot: true, acceptTextDeltas: true };

const Created = Schema.Struct({ threadId: Schema.String });
const Sent = Schema.Struct({ runId: Schema.String, sequence: Schema.Number });
const Waited = Schema.Struct({ timedOut: Schema.Boolean, sequence: Schema.Number });
const NextTurn = Schema.Struct({
  turn: Schema.Number,
  instructions: Schema.String,
  mcp: Schema.optional(Schema.Struct({ url: Schema.String, authorization: Schema.String })),
});
type NextTurn = typeof NextTurn.Type;
const Empty = Schema.Struct({});
const Snapshot = Schema.Struct({
  kind: Schema.Literal("snapshot"),
  snapshotSequence: Schema.optional(Schema.Number),
  historyCursor: Schema.optional(Schema.NullOr(Schema.String)),
  rows: Schema.optional(Schema.Array(Schema.Unknown)),
  snapshot: Schema.optional(Schema.Struct({ threads: Schema.Array(Schema.Unknown) })),
  projection: Schema.optional(
    Schema.Struct({
      visibleTurnItems: Schema.optional(Schema.Array(Schema.Unknown)),
      turnItems: Schema.optional(Schema.Array(Schema.Unknown)),
    }),
  ),
});
type Snapshot = typeof Snapshot.Type;
const decodeSnapshot = Schema.decodeUnknownOption(Snapshot);
const HistoryPage = Schema.Struct({ items: Schema.Array(Schema.Unknown) });
const Rpc = Schema.Struct({
  chunk: Schema.optional(Schema.Boolean),
  method: Schema.optional(Schema.String),
  result: Schema.optional(Schema.Unknown),
  error: Schema.optional(Schema.Struct({ message: Schema.optional(Schema.String) })),
});
const decodeRpc = Schema.decodeUnknownOption(Schema.fromJsonString(Rpc));
const Chunk = Schema.Array(Schema.Struct({ item: Schema.Unknown }));
const decodeChunk = Schema.decodeUnknownOption(Chunk);
const McpTools = Schema.Struct({
  result: Schema.Struct({
    tools: Schema.Array(
      Schema.Struct({
        name: Schema.String,
        description: Schema.optional(Schema.String),
        inputSchema: Schema.Unknown,
      }),
    ),
  }),
});

const rowsOf = (snapshot: Snapshot) =>
  snapshot.rows?.length ??
  snapshot.snapshot?.threads.length ??
  snapshot.projection?.visibleTurnItems?.length ??
  snapshot.projection?.turnItems?.length;

/**
 * A Unix socket that forwards each connection to the kernel's and keeps every line that crosses
 * it, so a situation is counted as the protocol's frames rather than as re-encoded values.
 */
const makeRelay = async (target: string, at: string, normalize: (text: string) => string) => {
  const waiting: Array<(connection: Promise<ReadonlyArray<Frame>>) => void> = [];
  const server = net.createServer((client) => {
    const frames: Array<Frame> = [];
    const kernel = net.createConnection(target);
    const splitter = (from: From) => {
      const decoder = new StringDecoder("utf8");
      let rest = "";
      return (chunk: Buffer) => {
        rest += decoder.write(chunk);
        const parts = rest.split("\n");
        rest = parts.pop() ?? "";
        for (const part of parts) frames.push({ from, text: normalize(part) });
      };
    };
    const fromClient = splitter("client");
    const fromKernel = splitter("kernel");
    client.on("data", (chunk: Buffer) => {
      fromClient(chunk);
      kernel.write(chunk);
    });
    kernel.on("data", (chunk: Buffer) => {
      fromKernel(chunk);
      client.write(chunk);
    });
    const closed = Promise.all([
      new Promise((resolve) => client.once("close", resolve)),
      new Promise((resolve) => kernel.once("close", resolve)),
    ]).then(() => frames);
    client.on("end", () => kernel.end());
    kernel.on("end", () => client.end());
    client.on("error", () => kernel.destroy());
    kernel.on("error", () => client.destroy());
    waiting.shift()?.(closed);
  });
  await new Promise<void>((resolve) => server.listen(at, resolve));
  return {
    socket: at,
    /** The frames of the next connection, once it closed. */
    next: () =>
      new Promise<ReadonlyArray<Frame>>((resolve) =>
        waiting.push((closed) => void closed.then(resolve)),
      ),
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
};
type Relay = Awaited<ReturnType<typeof makeRelay>>;

const frameHeaderBytes = (length: number, masked: boolean) =>
  2 + (length > 65_535 ? 8 : length > 125 ? 2 : 0) + (masked ? 4 : 0);

const flushed = (deflate: zlib.DeflateRaw, payload: Buffer) =>
  new Promise<Buffer>((resolve) => {
    const chunks: Array<Buffer> = [];
    const collect = (chunk: Buffer) => chunks.push(chunk);
    deflate.on("data", collect);
    deflate.write(payload);
    deflate.flush(zlib.constants.Z_SYNC_FLUSH, () => {
      deflate.off("data", collect);
      resolve(Buffer.concat(chunks));
    });
  });

/**
 * Each frame's size as a WebSocket message with permessage-deflate as the `ws` package sends it
 * by default: one raw deflate context per direction kept across messages, a sync flush per
 * message without its last four bytes, messages under 1 KiB left as they are, and the frame
 * header, masked from the client.
 */
const deflatedSizes = async (frames: ReadonlyArray<Frame>) => {
  const sizes = new Map<Frame, number>();
  await inSequence(["client", "kernel"] as const, async (from) => {
    const deflate = zlib.createDeflateRaw({ windowBits: 15, memLevel: 8 });
    await inSequence(
      frames.filter((each) => each.from === from),
      async (frame) => {
        const payload = Buffer.from(frame.text);
        const length =
          payload.length < DEFLATE_THRESHOLD
            ? payload.length
            : (await flushed(deflate, payload)).length - SYNC_FLUSH_TAIL;
        sizes.set(frame, length + frameHeaderBytes(length, from === "client"));
      },
    );
    deflate.close();
  });
  return sizes;
};

/** The values the kernel sent in a frame: a stream chunk's items, or a command's answer. */
const valuesOf = (frame: Frame): ReadonlyArray<unknown> => {
  if (frame.from !== "kernel") return [];
  const message = decodeRpc(frame.text);
  if (message._tag === "None" || message.value.result === undefined) return [];
  if (message.value.chunk !== true) return [message.value.result];
  const chunk = decodeChunk(message.value.result);
  return chunk._tag === "Some" ? chunk.value.map(({ item }) => item) : [];
};

/** Closing a subscription: the client's interrupt and the kernel's answer to it. */
const isTeardown = (frame: Frame) => {
  const message = decodeRpc(frame.text);
  if (message._tag === "None") return false;
  return frame.from === "client"
    ? message.value.method === "@effect/rpc/Interrupt"
    : message.value.error?.message?.includes('"_tag":"Interrupt"') === true;
};

const totalsOf = (
  measured: Measured,
  deflated: ReadonlyMap<Frame, number>,
  counted: Counted,
): Totals => {
  const frames = measured.frames.filter(
    (frame) => !isTeardown(frame) && (counted === "both" || frame.from === "kernel"),
  );
  const values = frames.flatMap(valuesOf);
  return {
    frameBytes: frames.reduce((sum, frame) => sum + Buffer.byteLength(frame.text), 0),
    items: values.length,
    itemBytes: values.reduce<number>(
      (sum, value) => sum + Buffer.byteLength(JSON.stringify(value)),
      0,
    ),
    deflatedBytes: frames.reduce((sum, frame) => sum + (deflated.get(frame) ?? 0), 0),
  };
};

/** The frames after the first kernel frame `after` matches, through the first `until` matches. */
const between = (
  frames: ReadonlyArray<Frame>,
  window: {
    readonly after?: (text: string) => boolean;
    readonly until?: (text: string) => boolean;
  },
) => {
  const start =
    window.after === undefined
      ? 0
      : frames.findIndex((frame) => frame.from === "kernel" && window.after?.(frame.text)) + 1;
  const rest = frames.slice(start);
  const end =
    window.until === undefined
      ? rest.length
      : rest.findIndex((frame) => frame.from === "kernel" && window.until?.(frame.text)) + 1;
  return rest.slice(0, end === 0 ? rest.length : end);
};

const hasSequence = (sequence: number) => (text: string) =>
  text.includes(`"sequence":${sequence},`) || text.includes(`"sequence":${sequence}}`);

const lines = (count: number, line: (index: number) => string) =>
  Array.from({ length: count }, (_, index) => line(index)).join("\n");

/** Log-like text of `bytes` bytes whose digests compress about as real tool output does. */
const diagnostic = (seed: string, bytes: number) => {
  const modules = ["session.ts", "protocol.ts", "threads.ts", "http.ts", "store.ts", "server.ts"];
  let text = "";
  for (let line = 0; text.length < bytes; line++) {
    const digest = crypto.createHash("sha256").update(`${seed}:${line}`).digest("hex");
    text += `${String(line + 1).padStart(6, "0")} src/${modules[line % modules.length]} operation=${seed}-${line} cursor=${Number.parseInt(digest.slice(32, 40), 16)} digest=${digest.slice(0, 32)} status=completed\n`;
  }
  return text.slice(0, bytes);
};

type Item =
  | {
      readonly kind: "assistant";
      readonly itemId: string;
      readonly text: string;
      readonly completed: boolean;
    }
  | {
      readonly kind: "reasoning";
      readonly itemId: string;
      readonly title?: string;
      readonly text: string;
      readonly completed: boolean;
    }
  | {
      readonly kind: "command";
      readonly itemId: string;
      readonly title?: string;
      readonly command: string;
      readonly output: string;
    }
  | {
      readonly kind: "tool";
      readonly itemId: string;
      readonly title?: string;
      readonly toolName: string;
      readonly input: unknown;
      readonly output: unknown;
    }
  | {
      readonly kind: "subagent";
      readonly itemId: string;
      readonly title?: string;
      readonly prompt: string;
      readonly result: string;
    }
  | {
      readonly kind: "file";
      readonly itemId: string;
      readonly title?: string;
      readonly fileName: string;
      readonly additions: number;
      readonly deletions: number;
      readonly diff: string;
    };

/** A turn of upstream's rich multi-turn audit thread: reasoning, a command, a subagent or a reply per step. */
const auditTurn = (thread: string, turn: number, steps: number, finished: boolean): Array<Item> => {
  const items: Array<Item> = [];
  for (let step = 0; step < steps; step++) {
    const id = `${thread}-${turn}-${step}`;
    items.push(
      {
        kind: "reasoning",
        itemId: `${id}-reasoning`,
        title: "Reasoning",
        completed: true,
        text: [
          `## Step ${step + 1} analysis for turn ${turn + 1}`,
          `Inspecting socket payload framing, schema defaults, and projection joins for segment ${step + 1}.`,
          lines(
            10,
            (line) =>
              `- Observation ${turn}.${step}.${line}: field repetition across turn items and snapshots contributes measurable serialized overhead on both compressed and raw transports.`,
          ),
        ].join("\n"),
      },
      {
        kind: "command",
        itemId: `${id}-command`,
        title: `Inspect module ${step + 1}`,
        command: `rg -n "serialize|encode" apps/server/src/module-${step + 1}.ts`,
        output: `apps/server/src/module-${step + 1}.ts:42: encodeWirePayload\n`.repeat(30),
      },
    );
    if (step % 2 === 0) {
      items.push({
        kind: "subagent",
        itemId: `${id}-subagent`,
        title: `Wire auditor ${turn + 1}.${step + 1}`,
        prompt: `Audit wire serialization overhead in package slice ${step + 1}.`,
        result: [
          `Subagent audit ${turn + 1}.${step + 1} completed across 14 source modules.`,
          lines(
            12,
            (row) =>
              `Finding ${turn}.${step}.${row}: apps/server/src/area-${row}.ts emits verbose default properties and repeated object metadata.`,
          ),
        ].join("\n"),
      });
    } else {
      items.push({
        kind: "assistant",
        itemId: `${id}-progress`,
        completed: true,
        text: `Intermediate progress update ${turn + 1}.${step + 1}: completed pass over batch ${step + 1}. Found duplicated fields across projection snapshots, message lists, and turn item payloads that can be omitted or compacted. Continuing to the next subsystem before finalizing the turn summary.`,
      });
    }
  }
  if (finished) {
    items.push({
      kind: "assistant",
      itemId: `${thread}-${turn}-final`,
      completed: true,
      text: `Completed turn ${turn + 1}: audited ${steps} slices, recorded checkpoints, and verified wire invariants across HTTP and WebSocket routes.`,
    });
  }
  return items;
};

const AUDIT_STEPS = { earlier: 16, lastFinished: 90, running: 175 };

const transferAnswer = (index: number) =>
  `Completed scripted inspection ${index}. ${"The projection preserves transcript text and bounds tool output. ".repeat(60)}`;

/** A turn of upstream's transfer thread: commands of 4 KiB, one MCP search, and the answer. */
const transferTurn = (index: number, tools: number, mcpBytes: number): Array<Item> => [
  ...Array.from({ length: tools }, (_, tool): Item => ({
    kind: "command",
    itemId: `transfer-${index}-${tool}`,
    title: `Inspect source ${tool}`,
    command: `cat src/module-${tool}.ts`,
    output: diagnostic(`transfer-${index}-${tool}`, 4_096),
  })),
  {
    kind: "tool",
    itemId: `transfer-${index}-mcp`,
    title: "MCP search",
    toolName: "mcp__test__search",
    input: { query: "transfer" },
    output: { text: diagnostic(`transfer-${index}-mcp`, mcpBytes) },
  },
  {
    kind: "assistant",
    itemId: `transfer-${index}-answer`,
    completed: true,
    text: transferAnswer(index),
  },
];

const LONG_TURN_ROWS = 900;

/** A turn of upstream's long-turn thread: a mix of the item kinds a long agent run produces. */
const longTurn = (index: number, rows: number): Array<Item> => {
  const text = (row: number, bytes: number) => diagnostic(`long-${index}-${row}`, bytes);
  const items = Array.from({ length: rows }, (_, row): ReadonlyArray<Item> => {
    const itemId = `long-${index}-${row}`;
    if (row % 100 === 50) return [];
    if (row % 100 === 99) {
      return [
        {
          kind: "subagent",
          itemId,
          title: "Subagent",
          prompt: text(row, 2_048),
          result: text(row + 1, 3_072),
        },
      ];
    }
    switch (row % 8) {
      case 0:
      case 7:
        return [
          {
            kind: "reasoning",
            itemId,
            title: "Reasoning",
            completed: true,
            text: text(row, 1_536),
          },
        ];
      case 3:
        return [
          {
            kind: "file",
            itemId,
            title: `Edit module ${row}`,
            fileName: `src/feature/module-${row}.ts`,
            additions: 12,
            deletions: 4,
            diff: text(row, 2_048),
          },
        ];
      case 4:
        return [
          {
            kind: "tool",
            itemId,
            title: "MCP search",
            toolName: "mcp__test__search",
            input: { query: `module ${row}` },
            output: { text: text(row, 6_144) },
          },
        ];
      case 5:
        return [{ kind: "assistant", itemId, completed: true, text: text(row, 1_500) }];
      default:
        return [
          {
            kind: "command",
            itemId,
            title: `Run check ${row}`,
            command: `vp test run src/feature/module-${row}.test.ts`,
            output: text(row, 4_096),
          },
        ];
    }
  });
  return items.flat();
};

const createIn = (folder: string, title: string) =>
  Effect.map(
    ask(
      "threads.create",
      { folder, modelSelection: MODEL, accessMode: "full-access", title },
      Created,
    ),
    ({ threadId }) => threadId,
  );

/** Sends `text`, plays `items` as the agent, and leaves the turn running. */
const startTurn = (threadId: string, text: string, items: ReadonlyArray<Item>) =>
  Effect.gen(function* () {
    const sent = yield* ask("threads.send", { threadId, text }, Sent);
    const next = yield* ask("scripted.next-turn", {}, NextTurn);
    if (items.length > 0) yield* ask("scripted.items", { turn: next.turn, items }, Empty);
    return { sent, next };
  });

/** Ends a turn and returns the thread's sequence once its run ended. */
const endTurn = (threadId: string, sent: typeof Sent.Type, next: NextTurn) =>
  Effect.gen(function* () {
    const waiting = yield* Effect.forkChild(
      ask("threads.wait", { threadId, afterSequence: sent.sequence, timeoutSeconds: 120 }, Waited),
    );
    yield* ask("scripted.complete", { turn: next.turn }, Empty);
    const waited = yield* Fiber.join(waiting);
    if (waited.timedOut) return yield* Effect.die(`The run on ${threadId} did not end.`);
    return waited.sequence;
  });

const turn = (threadId: string, text: string, items: ReadonlyArray<Item>) =>
  Effect.flatMap(startTurn(threadId, text, items), ({ sent, next }) =>
    endTurn(threadId, sent, next),
  );

const turns = (
  threadId: string,
  count: number,
  play: (index: number) => readonly [string, ReadonlyArray<Item>],
) =>
  Effect.forEach(
    Array.from({ length: count }, (_, index) => play(index)),
    ([text, items]) => turn(threadId, text, items),
    { discard: true },
  );

const userText = (index: number) =>
  `Turn ${index + 1}: inspect the transport layer, isolate repeated serialization work, and verify compression ratios across routes.`;
const renamed = (step: number) => `Streaming turn benchmark step ${step}`;
const longText = (index: number) => `Continue the feature work, step ${index}.`;
const longAnswer = (index: number): Item => ({
  kind: "assistant",
  itemId: `long-${index}-answer`,
  completed: true,
  text: diagnostic(`long-${index}-answer`, 1_200),
});

interface Followed {
  readonly snapshot: Snapshot | undefined;
  readonly lastSequence: number | undefined;
}

/** Reads a stream until an item matches `until`, calling `ready` once its first item arrived. */
const follow = (
  id: string,
  input: object,
  until: (text: string) => boolean,
  options: { readonly after?: number; readonly ready?: Effect.Effect<void, unknown, Client> } = {},
) =>
  Effect.gen(function* () {
    const client = yield* KernelClient.KernelClient;
    let snapshot: Snapshot | undefined;
    let lastSequence: number | undefined;
    let first = true;
    yield* client["stream.subscribe"]({
      id,
      input,
      ...(options.after === undefined ? {} : { after: options.after }),
    }).pipe(
      Stream.mapEffect(({ sequence, item }) =>
        Effect.gen(function* () {
          const decoded = decodeSnapshot(item);
          if (decoded._tag === "Some") snapshot ??= decoded.value;
          lastSequence = sequence;
          if (first && options.ready !== undefined) {
            first = false;
            yield* options.ready;
          }
          return JSON.stringify(item);
        }),
      ),
      Stream.takeUntil(until),
      Stream.runDrain,
      Effect.timeout("300 seconds"),
    );
    return { snapshot, lastSequence } satisfies Followed;
  });

const always = () => true;

/** Waits until the thread's store holds an item whose JSON has `marker`, as a full snapshot shows it. */
const ingested = (threadId: string, marker: string) =>
  follow("threads.thread", { threadId }, (text) => text.includes(marker));

const messageOf = async (response: Response) => {
  const body = await response.text();
  return response.headers.get("content-type")?.includes("text/event-stream")
    ? (body
        .split("\n")
        .find((line) => line.startsWith("data:"))
        ?.slice(5) ?? "")
    : body;
};

const listTools = async (url: string, authorization: string) => {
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
  await messageOf(initialized);
  const session = {
    authorization,
    "mcp-session-id": initialized.headers.get("mcp-session-id") ?? "",
    "mcp-protocol-version": "2025-06-18",
  };
  await (await post(session, { jsonrpc: "2.0", method: "notifications/initialized" })).text();
  const listed = await post(session, { jsonrpc: "2.0", id: 1, method: "tools/list" });
  return Schema.decodeUnknownSync(Schema.fromJsonString(McpTools))(await messageOf(listed)).result
    .tools;
};

type Ours = Readonly<Record<string, Measured>>;

const upTo = (frames: ReadonlyArray<Frame>, marker: (text: string) => boolean) => {
  const at = frames.findIndex((frame) => frame.from === "kernel" && marker(frame.text));
  return at === -1 ? frames : frames.slice(0, at);
};

const rowsIn = (followed: Followed) =>
  followed.snapshot === undefined ? undefined : rowsOf(followed.snapshot);

const isSnapshot = (text: string) => text.includes('"kind":"snapshot"');
const runCompleted = (text: string) =>
  text.includes('"type":"run.updated"') && text.includes('"status":"completed"');

/** Builds upstream's fixtures on a scripted kernel and measures each situation through `relay`. */
const measureAll = async (kernel: Kernel, relay: Relay, work: string): Promise<Ours> => {
  const direct = <A>(effect: Work<A>) => on(kernel, effect);
  const measured = async <A>(effect: Work<A>) => {
    const frames = relay.next();
    const value = await on({ ...kernel, socket: relay.socket }, effect);
    return { value, frames: await frames };
  };
  const folder = path.join(work, "projects", "bench");
  fs.mkdirSync(folder, { recursive: true });
  const ours: Record<string, Measured> = {};
  const open = async (threadId: string, optIns: object) => {
    const opened = await measured(follow("threads.thread", { threadId, ...optIns }, isSnapshot));
    return { frames: opened.frames, rows: rowsIn(opened.value), snapshot: opened.value.snapshot };
  };
  const history = async (threadId: string, cursor: string | null | undefined) => {
    const page = await measured(
      Effect.flatMap(
        askRaw("threads.history", { threadId, ...(cursor == null ? {} : { cursor }) }),
        Schema.decodeUnknownEffect(HistoryPage),
      ),
    );
    return { frames: page.frames, rows: page.value.items.length };
  };

  console.error("  building the audit threads");
  const folded = await direct(createIn(folder, "Folded multi-turn audit"));
  await direct(
    turns(folded, 4, (index) => [
      userText(index),
      auditTurn(
        "folded",
        index,
        index === 3 ? AUDIT_STEPS.lastFinished : AUDIT_STEPS.earlier,
        true,
      ),
    ]),
  );
  const running = await direct(createIn(folder, "Long running audit"));
  await direct(
    turns(running, 3, (index) => [
      userText(index),
      auditTurn("running", index, AUDIT_STEPS.earlier, true),
    ]),
  );
  const runningTurn = await direct(
    startTurn(running, userText(3), auditTurn("running", 3, AUDIT_STEPS.running, false)),
  );
  await direct(ingested(running, `running-3-${AUDIT_STEPS.running - 1}-subagent`));
  const stream = await direct(createIn(folder, "Streaming turn benchmark"));
  await direct(turn(stream, "Inspect transfer 0", transferTurn(0, 5, 900_000)));
  await direct(createIn(folder, "Terminal session benchmark"));

  console.error("  building the fleet");
  await direct(
    Effect.gen(function* () {
      for (let index = 0; index < 100; index++) {
        const threadId = yield* createIn(folder, `Settled thread ${index}`);
        yield* askRaw("threads.settle", { threadId });
      }
    }),
  );

  console.error("  measuring the thread list");
  const sidebarCold = await measured(follow("threads.sidebar", {}, isSnapshot));
  ours.sidebarCold = { frames: sidebarCold.frames, rows: rowsIn(sidebarCold.value) };
  const shellCold = await measured(
    follow(
      "threads.shell",
      { compactShell: true, compactIds: true, acceptShellDeltas: true },
      isSnapshot,
    ),
  );
  ours.shellCold = { frames: shellCold.frames, rows: rowsIn(shellCold.value) };
  const sidebarLive = await measured(
    follow("threads.sidebar", {}, (text) => text.includes(renamed(5)), {
      ready: Effect.promise(() =>
        direct(
          Effect.forEach(
            [1, 2, 3, 4, 5],
            (step) => askRaw("threads.rename", { threadId: stream, title: renamed(step) }),
            { discard: true },
          ),
        ),
      ),
    }),
  );
  ours.sidebarLive = {
    connection: sidebarLive.frames,
    frames: between(sidebarLive.frames, {
      after: isSnapshot,
      until: (text) => text.includes(renamed(5)),
    }),
  };
  const resumeFrom = sidebarLive.value.lastSequence;
  const sidebarResume = await measured(
    follow(
      "threads.sidebar",
      {},
      (text) => text.includes('"kind":"resumed"') || isSnapshot(text),
      resumeFrom === undefined ? {} : { after: resumeFrom },
    ),
  );
  ours.sidebarResume = {
    frames: sidebarResume.frames,
    rows: sidebarResume.value.snapshot === undefined ? 0 : rowsIn(sidebarResume.value),
  };

  console.error("  measuring thread opens and resumes");
  const foldedOpen = await open(folded, THEIR_THREAD_OPT_INS);
  ours.foldedOpen = foldedOpen;
  ours.foldedOpenApp = await open(folded, APP_THREAD_OPT_INS);
  const marker = "Folded multi-turn audit, renamed";
  const after = foldedOpen.snapshot?.snapshotSequence;
  const idleResume = await measured(
    follow(
      "threads.thread",
      { threadId: folded, ...THEIR_THREAD_OPT_INS },
      (text) => text.includes(marker),
      {
        ...(after === undefined ? {} : { after }),
        ready: Effect.void,
      },
    ).pipe(
      Effect.forkChild,
      Effect.tap(() =>
        Effect.promise(() => direct(askRaw("threads.rename", { threadId: folded, title: marker }))),
      ),
      Effect.flatMap(Fiber.join),
    ),
  );
  ours.idleResume = { frames: upTo(idleResume.frames, (text) => text.includes(marker)) };

  const runningOpen = await open(running, THEIR_THREAD_OPT_INS);
  ours.runningOpen = runningOpen;
  ours.runningOpenApp = await open(running, APP_THREAD_OPT_INS);
  ours.runningHistory = await history(running, runningOpen.snapshot?.historyCursor);
  await direct(
    Effect.gen(function* () {
      yield* ask(
        "scripted.items",
        {
          turn: runningTurn.next.turn,
          items: [{ kind: "assistant", itemId: "running-3-final", completed: true, text: "Done." }],
        },
        Empty,
      );
      return yield* endTurn(running, runningTurn.sent, runningTurn.next);
    }),
  );

  console.error("  measuring a send and a streamed turn");
  let sendFrames: Promise<ReadonlyArray<Frame>> | undefined;
  let sent: typeof Sent.Type | undefined;
  const lastChunk = "Detail 25:";
  const streamed = await measured(
    follow(
      "threads.thread",
      { threadId: stream, ...THEIR_THREAD_OPT_INS },
      (text) => text.includes(lastChunk),
      {
        ready: Effect.promise(async () => {
          sendFrames = relay.next();
          const started = await on(
            { ...kernel, socket: relay.socket },
            ask("threads.send", { threadId: stream, text: "Audit the wire overhead." }, Sent),
          );
          sent = started;
          await direct(
            Effect.gen(function* () {
              const next = yield* ask("scripted.next-turn", {}, NextTurn);
              const play = (item: Item) =>
                ask("scripted.items", { turn: next.turn, items: [item] }, Empty);
              let reasoning = "Analyzing transport framing and compression headroom.";
              yield* play({
                kind: "reasoning",
                itemId: "live-reasoning",
                title: "Reasoning",
                completed: false,
                text: reasoning,
              });
              for (let chunk = 0; chunk < 25; chunk++) {
                reasoning += ` Chunk ${chunk + 1}: checking repeated schema fields, RPC ack frames, and progressive delta growth across streaming items.`;
                yield* play({
                  kind: "reasoning",
                  itemId: "live-reasoning",
                  title: "Reasoning",
                  completed: chunk === 24,
                  text: reasoning,
                });
              }
              let answer = "Summary of measured wire bottlenecks:";
              yield* play({
                kind: "assistant",
                itemId: "live-answer",
                completed: false,
                text: answer,
              });
              for (let chunk = 0; chunk < 25; chunk++) {
                answer += ` Detail ${chunk + 1}: sending full accumulated text on every token update causes quadratic growth across long assistant turns.`;
                yield* play({
                  kind: "assistant",
                  itemId: "live-answer",
                  completed: chunk === 24,
                  text: answer,
                });
              }
              yield* endTurn(stream, started, next);
            }),
          );
        }),
      },
    ),
  );
  const sendOnly = (await sendFrames) ?? [];
  const dispatched = sent === undefined ? always : hasSequence(sent.sequence);
  ours.send = { frames: sendOnly };
  ours.dispatch = {
    connection: [...sendOnly, ...streamed.frames],
    frames: [...sendOnly, ...between(streamed.frames, { after: isSnapshot, until: dispatched })],
  };
  ours.streaming = {
    connection: streamed.frames,
    frames: between(between(streamed.frames, { after: isSnapshot }), {
      after: dispatched,
      until: (text) => text.includes(lastChunk),
    }),
  };

  console.error("  building the transfer thread");
  const transfer = await direct(createIn(folder, "Transfer budget"));
  await direct(
    turns(transfer, 10, (index) => [`Inspect transfer ${index}`, transferTurn(index, 5, 900_000)]),
  );
  ours.transferOpen = await open(transfer, {});
  let measuredEnd = 0;
  const watched = await measured(
    follow("threads.thread", { threadId: transfer, ...THEIR_THREAD_OPT_INS }, runCompleted, {
      ready: Effect.promise(async () => {
        measuredEnd = await direct(
          turn(transfer, "Inspect transfer 10", transferTurn(10, 20, 1_100_000)),
        );
      }),
    }),
  );
  ours.measuredTurn = {
    connection: watched.frames,
    frames: between(watched.frames, { after: isSnapshot, until: runCompleted }),
  };
  const shortEnd = await direct(
    turn(transfer, "Inspect transfer 11", transferTurn(11, 5, 900_000)),
  );
  const shortResume = await measured(
    follow(
      "threads.thread",
      { threadId: transfer, ...THEIR_THREAD_OPT_INS },
      (text) => hasSequence(shortEnd)(text) || isSnapshot(text),
      { after: measuredEnd },
    ),
  );
  ours.shortResume = {
    frames: shortResume.frames,
    rows: shortResume.value.snapshot === undefined ? 0 : rowsIn(shortResume.value),
  };

  console.error("  building the long-turn thread");
  const long = await direct(createIn(folder, "Long turn"));
  await direct(
    turns(long, 3, (index) => [longText(index), [...longTurn(index, 4), longAnswer(index)]]),
  );
  const longRunning = await direct(startTurn(long, longText(3), longTurn(3, LONG_TURN_ROWS)));
  await direct(ingested(long, `long-3-${LONG_TURN_ROWS - 1}`));
  const longOpen = await open(long, THEIR_THREAD_OPT_INS);
  ours.longRunningOpen = longOpen;
  ours.longHistory = await history(long, longOpen.snapshot?.historyCursor);
  await direct(
    Effect.gen(function* () {
      yield* ask("scripted.items", { turn: longRunning.next.turn, items: [longAnswer(3)] }, Empty);
      return yield* endTurn(long, longRunning.sent, longRunning.next);
    }),
  );
  ours.longFinishedOpen = await open(long, THEIR_THREAD_OPT_INS);

  console.error("  measuring what an agent and a live command cost");
  const agent = await direct(createIn(folder, "Agent context"));
  const agentTurn = await direct(startTurn(agent, "List your tools.", []));
  const { mcp, instructions } = agentTurn.next;
  const tools = mcp === undefined ? [] : await listTools(mcp.url, mcp.authorization);
  ours.mcpTools = {
    frames: [
      {
        from: "kernel",
        text: JSON.stringify(
          tools.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })),
        ),
      },
    ],
    rows: tools.length,
  };
  ours.instructions = { frames: [{ from: "kernel", text: instructions }] };
  await direct(endTurn(agent, agentTurn.sent, agentTurn.next));

  const commandThread = await direct(createIn(folder, "Command output"));
  const commandId = "live-command-8k";
  const watchedCommand = await measured(
    follow(
      "threads.thread",
      { threadId: commandThread, ...APP_THREAD_OPT_INS },
      (text) => text.includes(commandId) && text.includes('"command_execution"'),
      {
        ready: Effect.promise(() =>
          direct(
            turn(commandThread, "Run the suite.", [
              {
                kind: "command",
                itemId: commandId,
                title: "Command 0",
                command: "cmd-0",
                output: "x".repeat(8_192),
              },
            ]),
          ),
        ),
      },
    ),
  );
  const commandEvent = watchedCommand.frames.flatMap(valuesOf).find((value) => {
    const text = JSON.stringify(value);
    return text.includes(commandId) && text.includes('"command_execution"');
  });
  ours.liveCommand = {
    frames: [
      {
        from: "kernel",
        text: JSON.stringify({ _tag: "Chunk", requestId: 0, values: [commandEvent] }),
      },
    ],
  };
  return ours;
};

interface Ceiling {
  readonly decoded?: number | undefined;
  readonly wire?: number | undefined;
  readonly count?: number | undefined;
}

interface Pairing {
  readonly situation: string;
  readonly ours: string;
  readonly source: string;
  readonly fixture: string;
  readonly ceiling: (upstream: Upstream) => Ceiling | undefined;
  readonly pair: "equivalent" | "close";
  /** What their decoded bytes count here: both directions, or only what the client received. */
  readonly counted: Counted;
  /** Their count is messages, so ours is the kernel's frames rather than rows. */
  readonly countsFrames?: true;
  readonly note?: string;
}

const wireCeiling = (id: string) => (upstream: Upstream) => upstream.wire[id];
const transferCeiling = (name: string) => (upstream: Upstream) => {
  const fields = upstream.transfer[name];
  return fields === undefined
    ? undefined
    : { decoded: fields.decodedBytes, count: fields.rows ?? fields.messages };
};

const PAIRINGS: ReadonlyArray<Pairing> = [
  {
    situation: "Thread list, first snapshot (`threads.sidebar`)",
    ours: "sidebarCold",
    source: "wire `shell-snapshot-cold`",
    fixture: "4 open threads, 100 settled, 40 idle subagents",
    ceiling: wireCeiling("shell-snapshot-cold"),
    counted: "received",
    pair: "equivalent",
    note: "theirs over HTTP; their 40 idle subagent threads, which their opt-in leaves out, are not built",
  },
  {
    situation: "Thread list, first snapshot (`threads.sidebar`)",
    ours: "sidebarCold",
    source: "transfer `FLEET_SHELL_BUDGET`",
    fixture: "2 threads, 100 settled, 40 idle subagents",
    ceiling: transferCeiling("FLEET_SHELL_BUDGET"),
    counted: "received",
    pair: "equivalent",
    note: "rows: theirs counts 2 open threads, ours 4",
  },
  {
    situation: "Thread list, first snapshot (`threads.shell`, the ported stream)",
    ours: "shellCold",
    source: "wire `shell-snapshot-cold`",
    fixture: "4 open threads, 100 settled, 40 idle subagents",
    ceiling: wireCeiling("shell-snapshot-cold"),
    counted: "received",
    pair: "equivalent",
    note: "theirs over HTTP",
  },
  {
    situation: "Thread list, 5 renames",
    ours: "sidebarLive",
    source: "wire `shell-live-updates`",
    fixture: "5 title changes of one thread",
    ceiling: wireCeiling("shell-live-updates"),
    counted: "both",
    pair: "equivalent",
  },
  {
    situation: "Thread list, resume with nothing changed",
    ours: "sidebarResume",
    source: "transfer `SOCKET_BUDGETS.fleetShellSubscribe`",
    fixture: "subscribe from the snapshot's cursor",
    ceiling: transferCeiling("SOCKET_BUDGETS.fleetShellSubscribe"),
    counted: "received",
    pair: "equivalent",
  },
  {
    situation: "Thread list, resume with nothing changed",
    ours: "sidebarResume",
    source: "wire `shell-resume-check`",
    fixture: "HTTP `resumeFrom` check",
    ceiling: wireCeiling("shell-resume-check"),
    counted: "received",
    pair: "close",
    note: "theirs is an HTTP request answering `resumable`, ours a stream subscribe answering `resumed`",
  },
  {
    situation: "Thread list, resume with nothing changed",
    ours: "sidebarResume",
    source: "transfer `FLEET_SHELL_RESUME_BUDGET`",
    fixture: "HTTP `resumeFrom` check",
    ceiling: transferCeiling("FLEET_SHELL_RESUME_BUDGET"),
    counted: "received",
    pair: "close",
    note: "as above",
  },
  {
    situation: "Open a settled thread, their opt-ins",
    ours: "foldedOpen",
    source: "wire `thread-folded-socket-open`",
    fixture: "4 finished turns of 16, 16, 16 and 90 steps",
    ceiling: wireCeiling("thread-folded-socket-open"),
    counted: "both",
    pair: "equivalent",
    note: "their 2 checkpoint items per turn are not built",
  },
  {
    situation: "Open a settled thread, their opt-ins",
    ours: "foldedOpen",
    source: "wire `thread-folded-cold-open`",
    fixture: "as above",
    ceiling: wireCeiling("thread-folded-cold-open"),
    counted: "received",
    pair: "equivalent",
    note: "theirs over HTTP",
  },
  {
    situation: "Open a settled thread, the app's opt-ins",
    ours: "foldedOpenApp",
    source: "wire `thread-folded-socket-open`",
    fixture: "as above",
    ceiling: wireCeiling("thread-folded-socket-open"),
    counted: "both",
    pair: "close",
    note: "ours with only `acceptBoundedSnapshot` and `acceptTextDeltas`",
  },
  {
    situation: "Open a running thread, their opt-ins",
    ours: "runningOpen",
    source: "wire `thread-running-cold-open`",
    fixture: "3 finished turns of 16 steps, 1 running of 175",
    ceiling: wireCeiling("thread-running-cold-open"),
    counted: "received",
    pair: "equivalent",
    note: "theirs over HTTP",
  },
  {
    situation: "Open a running thread, the app's opt-ins",
    ours: "runningOpenApp",
    source: "wire `thread-running-cold-open`",
    fixture: "as above",
    ceiling: wireCeiling("thread-running-cold-open"),
    counted: "received",
    pair: "close",
    note: "ours with only `acceptBoundedSnapshot` and `acceptTextDeltas`",
  },
  {
    situation: "Older history page of the running thread",
    ours: "runningHistory",
    source: "wire `thread-history-page`",
    fixture: "the page before the running thread's snapshot",
    ceiling: wireCeiling("thread-history-page"),
    counted: "received",
    pair: "equivalent",
    note: "`threads.history` takes no opt-ins; theirs over HTTP",
  },
  {
    situation: "Send a message (request and answer)",
    ours: "send",
    source: "send `MAX_CURRENT_SEND_RPC_JSON_BYTES`",
    fixture: "a thread holding 600 rows of 8 KiB",
    ceiling: (upstream) => ({ decoded: upstream.send }),
    counted: "both",
    pair: "equivalent",
    note: "ours on a thread holding one turn with a 900 KB tool result",
  },
  {
    situation: "Send a message, and the run's start on the thread",
    ours: "dispatch",
    source: "wire `message-dispatch-tx`",
    fixture: "dispatch on a thread with one turn",
    ceiling: wireCeiling("message-dispatch-tx"),
    counted: "both",
    pair: "close",
    note: "their dispatch is a stand-in that writes fixed events; ours starts a real run",
  },
  {
    situation: "Streamed turn: 25 reasoning and 25 answer chunks",
    ours: "streaming",
    source: "wire `turn-streaming-chunks`",
    fixture: "each chunk the whole text so far",
    ceiling: wireCeiling("turn-streaming-chunks"),
    counted: "both",
    pair: "close",
    note: "theirs writes each chunk to the store and sends it; ours passes chunks through the 400 ms paragraph filter, and these have no paragraph break",
  },
  {
    situation: "Resume an idle thread",
    ours: "idleResume",
    source: "wire `resume-idle-thread`",
    fixture: "the settled 4-turn thread",
    ceiling: wireCeiling("resume-idle-thread"),
    counted: "both",
    pair: "equivalent",
    note: "theirs ends with a completion marker; ours sends nothing",
  },
  {
    situation: "Resume an idle thread",
    ours: "idleResume",
    source: "transfer `SOCKET_BUDGETS.idleThreadResume`",
    fixture: "the long-turn thread",
    ceiling: transferCeiling("SOCKET_BUDGETS.idleThreadResume"),
    counted: "received",
    pair: "equivalent",
    note: "ours on the settled 4-turn thread",
  },
  {
    situation: "Resume after one ordinary turn",
    ours: "shortResume",
    source: "wire `resume-short-turn`",
    fixture: "5 commands of 4 KiB, a 900 KB MCP result, a 3.9 KB answer",
    ceiling: wireCeiling("resume-short-turn"),
    counted: "both",
    pair: "equivalent",
    note: "their turn is 10 written events; ours replays a real run's, counted in our items",
  },
  {
    situation: "Resume after one ordinary turn",
    ours: "shortResume",
    source: "transfer `SOCKET_BUDGETS.shortTurnResume`",
    fixture: "as above",
    ceiling: transferCeiling("SOCKET_BUDGETS.shortTurnResume"),
    counted: "received",
    pair: "equivalent",
    note: "as above",
  },
  {
    situation: "Watch one turn of 20 commands and a 1.1 MB MCP result",
    ours: "measuredTurn",
    source: "transfer `TRANSFER_BUDGET` (measured turn)",
    fixture: "a thread of 10 such turns with 5 commands",
    ceiling: (upstream) => {
      const fields = upstream.transfer.TRANSFER_BUDGET;
      return fields === undefined
        ? undefined
        : {
            decoded: fields.measuredTurnWebSocketDecodedBytes,
            wire: fields.measuredTurnWebSocketWireBytes,
            count: fields.measuredTurnWebSocketMessages,
          };
    },
    counted: "received",
    countsFrames: true,
    pair: "equivalent",
    note: "count is their messages, ours frames; their turn is 24 written events, ours a real run with its lifecycle and node events, one frame each",
  },
  {
    situation: "Open that 10-turn thread without opt-ins",
    ours: "transferOpen",
    source: "transfer `TRANSFER_BUDGET` (thread snapshot)",
    fixture: "10 turns of 5 commands and a 900 KB MCP result",
    ceiling: (upstream) => ({ wire: upstream.transfer.TRANSFER_BUDGET?.threadSnapshotWireBytes }),
    counted: "received",
    pair: "close",
    note: "theirs is a full HTTP snapshot, gzipped; only a wire ceiling",
  },
  {
    situation: "Open the long-turn thread while it runs",
    ours: "longRunningOpen",
    source: "transfer `LONG_TURN_RUNNING_BUDGET`",
    fixture: "3 short turns, then one of 900 work rows",
    ceiling: transferCeiling("LONG_TURN_RUNNING_BUDGET"),
    counted: "received",
    pair: "equivalent",
    note: "theirs over HTTP; its 9 checkpoint rows are not built",
  },
  {
    situation: "Older history page of the long turn",
    ours: "longHistory",
    source: "transfer `LONG_TURN_PAGE_BUDGET`",
    fixture: "as above",
    ceiling: transferCeiling("LONG_TURN_PAGE_BUDGET"),
    counted: "received",
    pair: "equivalent",
    note: "`threads.history` takes no opt-ins",
  },
  {
    situation: "Open the long-turn thread once finished",
    ours: "longFinishedOpen",
    source: "transfer `LONG_TURN_FINISHED_BUDGET`",
    fixture: "as above, finished",
    ceiling: transferCeiling("LONG_TURN_FINISHED_BUDGET"),
    counted: "received",
    pair: "equivalent",
  },
  {
    situation: "A finished command with 8 KiB of output, as one stream chunk",
    ours: "liveCommand",
    source: "transport `MAX_PROJECTED_COMMAND_EVENT_RPC_JSON_BYTES`",
    fixture: "one command item",
    ceiling: (upstream) => ({ decoded: upstream.liveCommandEvent }),
    counted: "received",
    pair: "equivalent",
    note: "ours with the app's opt-ins; their fixture's ids are short strings, ours the composite ids a real run stores",
  },
  {
    situation: "An agent's MCP tool list (name, description, input schema)",
    ours: "mcpTools",
    source: "agent context `mcpToolListJsonBytes`",
    fixture: "their tool set",
    ceiling: (upstream) => ({ decoded: upstream.agentContext.mcpToolListJsonBytes }),
    counted: "received",
    pair: "close",
    note: "different tool sets; count is our tools",
  },
  {
    situation: "An agent's instructions beside its prompt",
    ours: "instructions",
    source: "agent context `claudeSystemAppendBytes`",
    fixture: "the Claude system append",
    ceiling: (upstream) => ({ decoded: upstream.agentContext.claudeSystemAppendBytes }),
    counted: "received",
    pair: "close",
    note: "ours is the scripted agent's instructions",
  },
];

const NOT_SERVED: Readonly<Record<string, string>> = {
  "config-cold-open": "server config and its discovery stream",
  "config-late-discovery": "server config and its discovery stream",
  "config-provider-refresh": "server config and its discovery stream",
  "settings-single-field-edit": "settings stream over the server config",
  "server-lifecycle-subscribe": "server lifecycle events",
  "shell-snapshot-conditional": "no conditional (ETag) refetch",
  "thread-work-page": "no expanded work-group page; `threads.history` has no work view",
  "command-output-stream": "no live command output stream",
  "ws-control-and-activity-tx": "no probes, activity reports or visits",
  "terminal-burst-and-reattach": "no terminals",
  "vcs-status-stream": "no VCS status stream",
  "review-diff-preview": "no working-tree diff preview (`threads.diff` reads a checkpoint)",
  "projects-list-entries": "no project file listing",
  "pr-diff-http": "no pull request diffs",
  "sse-event-stream": "no SSE routes",
  "telemetry-history-poll": "no telemetry",
};

const NOT_BUILT: ReadonlyArray<string> = [
  "transfer `LONG_TURN_WORK_PAGE_BUDGET`: no expanded work-group page",
  "transfer `SOCKET_BUDGETS.staleShellResume`, `longGapShellReplay`: a cursor past the replay's caps is not built",
  "transfer `STALE_TODO_BUDGET`: the scripted agent makes no plans or todo lists",
];

const formatBytes = (bytes: number | undefined) =>
  bytes === undefined ? "" : bytes.toLocaleString("en-US");

const ratio = (ours: number, theirs: number | undefined) =>
  theirs === undefined || theirs === 0 ? "" : `${(ours / theirs).toFixed(2)}`;

const TEXT_ONLY = new Set(["mcpTools", "instructions", "liveCommand"]);

const tableOf = async (ours: Ours, upstream: Upstream | undefined) => {
  const deflated = new Map<string, ReadonlyMap<Frame, number>>();
  await inSequence(Object.entries(ours), async ([key, measured]) => {
    deflated.set(key, await deflatedSizes(measured.connection ?? measured.frames));
  });
  const header = upstream
    ? [
        "| Situation | Pair | Theirs | Their fixture | Their decoded ceiling | Their wire ceiling | Their count | Counted | Our frames | Our items (bytes) | Our count | Ours deflated (computed) | Frames ÷ decoded | Note |",
        "| --- | --- | --- | --- | ---: | ---: | ---: | --- | ---: | ---: | ---: | ---: | ---: | --- |",
      ]
    : [
        "| Situation | Our frames, both ways | Our items (bytes) | Our rows | Ours deflated (computed) |",
        "| --- | ---: | ---: | ---: | ---: |",
      ];
  const seen = new Set<string>();
  const rows = PAIRINGS.flatMap((pairing) => {
    const measured = ours[pairing.ours];
    if (measured === undefined) return [];
    const total = totalsOf(
      measured,
      deflated.get(pairing.ours) ?? new Map(),
      upstream === undefined ? "both" : pairing.counted,
    );
    const frames = formatBytes(total.frameBytes);
    const textOnly = TEXT_ONLY.has(pairing.ours);
    const items = textOnly ? "" : `${total.items} (${formatBytes(total.itemBytes)})`;
    const compressed = textOnly ? "" : formatBytes(total.deflatedBytes);
    const rowCount = measured.rows === undefined ? "" : String(measured.rows);
    if (upstream === undefined) {
      if (seen.has(pairing.ours)) return [];
      seen.add(pairing.ours);
      return [`| ${pairing.situation} | ${frames} | ${items} | ${rowCount} | ${compressed} |`];
    }
    const ceiling = pairing.ceiling(upstream);
    const ourCount =
      pairing.countsFrames === true
        ? String(measured.frames.filter((frame) => frame.from === "kernel").length)
        : rowCount;
    return [
      `| ${pairing.situation} | ${pairing.pair} | ${pairing.source} | ${pairing.fixture} | ${formatBytes(ceiling?.decoded)} | ${formatBytes(ceiling?.wire)} | ${formatBytes(ceiling?.count)} | ${pairing.counted} | ${frames} | ${items} | ${ourCount} | ${compressed} | ${ratio(total.frameBytes, ceiling?.decoded)} | ${pairing.note ?? ""} |`,
    ];
  });
  const table = [...header, ...rows];
  if (upstream !== undefined) {
    const unpaired = Object.keys(upstream.wire).filter(
      (id) => !PAIRINGS.some((pairing) => pairing.source === `wire \`${id}\``),
    );
    table.push(
      "",
      "Not served here:",
      "",
      ...unpaired.map((id) => `- wire \`${id}\`: ${NOT_SERVED[id] ?? "no equivalent"}`),
      ...NOT_BUILT.map((entry) => `- ${entry}`),
    );
  }
  return table.join("\n");
};

const preamble = (upstream: Upstream | undefined) => [
  "# What the kernel sends, beside upstream's budgets",
  "",
  upstream === undefined
    ? "No reference clone at `refs/src/t3code`; this shows our numbers alone."
    : `Upstream: \`refs/src/t3code\` at ${upstream.commit} (\`origin/main\`), from ${Object.values(
        UPSTREAM_FILES,
      )
        .map((file) => `\`${file}\``)
        .join(", ")}.`,
  "",
  "Their decoded bytes: in the wire benchmark, every WebSocket message's payload both ways after inflating, or an HTTP response's body after decompressing; in the transfer report, only what the client received. The Counted column says which a row compares. Our frames are the protocol's lines on the kernel's socket, the same RPC JSON, counted the same way, without the two frames that close a subscription. Our items are the stream items or command answers in those frames, re-serialized as JSON, as `budgets.test.ts` counts them. Paths and the host name are replaced by fixed tokens. Their wire ceiling is the remote mode's: permessage-deflate, or zstd or gzip over HTTP, with headers. Ours deflated is computed, not served: our frames as WebSocket messages under `ws`'s default permessage-deflate, with frame headers. Their count is rows or messages; ours is rows, or frames where theirs is messages. A report: it never fails on the numbers.",
  "",
];

/** Measures upstream's fixed situations on a scratch kernel in `work` and returns the report. */
export const runWire = async (options: { readonly checkout: string; readonly work: string }) => {
  const { checkout, work } = options;
  const upstream = readUpstream(checkout);
  const kernel = await launchKernel({ checkout, folder: path.join(work, "wire"), scripted: true });
  try {
    await active(kernel, ["threads", "scripted"]);
    const normalize = (text: string) =>
      text
        .replaceAll(work, "<work>")
        .replaceAll(checkout, "<repo>")
        .replaceAll(os.hostname(), "<host>");
    const relay = await makeRelay(kernel.socket, path.join(work, "relay.sock"), normalize);
    try {
      const ours = await measureAll(kernel, relay, work);
      fs.writeFileSync(
        path.join(checkout, ".scratch", "bench", "frames-debug.json"),
        JSON.stringify(ours),
      );
      return [...preamble(upstream), await tableOf(ours, upstream), ""].join("\n");
    } finally {
      await relay.close();
    }
  } finally {
    await stopKernel(checkout, kernel);
  }
};
