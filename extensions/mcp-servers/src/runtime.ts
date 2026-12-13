import { Command } from "@unblock/sdk";
import * as McpClient from "effect/ai/McpClient";
import type * as McpClientError from "effect/ai/McpClientError";
import * as McpProtocol from "effect/ai/McpProtocol";
import type * as McpSchema from "effect/ai/McpSchema";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FiberMap from "effect/FiberMap";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Scope from "effect/Scope";

/** Server processes running at once across the kernel; past it the least recently used idle one stops. */
export const RUNNING_MOST = 16;
/** A process nobody called for this long stops. */
export const IDLE = Duration.minutes(10);
/** One message from a server; a longer one ends it. */
const MESSAGE_MOST = 1024 * 1024;
/** The tools of one server that are read. */
const TOOLS_MOST = 500;
/** What a tool's result gives the agent. */
export const RESULT_MOST = 32_000;

const fail = (reason: string) => new Command.Failure({ reason });

export interface Spec {
  readonly server: string;
  readonly threadId: string;
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly env: Readonly<Record<string, string>>;
  readonly folder: string;
}

interface Running {
  readonly server: string;
  readonly threadId: string;
  readonly scope: Scope.Closeable;
  readonly client: McpClient.McpClient;
  tools: ReadonlyArray<McpSchema.Tool>;
  busy: number;
  lastUsed: number;
}

const keyOf = (server: string, threadId: string) => `${server}\u0000${threadId}`;

const cut = (text: string, most: number) =>
  text.length <= most ? text : `${text.slice(0, most - 1)}…`;

const why = (server: string, error: McpClientError.McpClientError) => {
  const reason = error.reason;
  switch (reason._tag) {
    case "LimitError":
      return `${server} sent a message over ${MESSAGE_MOST / 1024 / 1024} MB, so it was stopped.`;
    case "TransportError":
    case "ClosedError":
      return `${server} stopped answering: ${cut(reason.message, 300)}. The next call starts it again.`;
    default:
      return `${server} failed: ${cut(reason.message, 2000)}`;
  }
};

const ends = (error: McpClientError.McpClientError) =>
  ["LimitError", "TransportError", "ClosedError"].includes(error.reason._tag);

/** What one content block of a result says to an agent; bytes it cannot read are left out. */
const blockText = (block: McpSchema.ContentBlock): string => {
  switch (block.type) {
    case "text":
      return block.text;
    case "image":
    case "audio":
      return `[${block.type}, ${block.mimeType}, left out]`;
    case "resource":
      return "text" in block.resource
        ? `[resource ${block.resource.uri}]\n${block.resource.text}`
        : `[resource ${block.resource.uri}, ${block.resource.mimeType ?? "binary"}, left out]`;
    case "resource_link":
      return `[link ${block.name}: ${block.uri}]`;
  }
};

const resultOf = (result: McpSchema.CallToolResult) => {
  const parts = result.content.map(blockText);
  const text =
    parts.length === 0 && result.structuredContent !== undefined
      ? JSON.stringify(result.structuredContent)
      : parts.join("\n");
  return {
    isError: result.isError === true,
    text: cut(text, RESULT_MOST),
    ...(text.length > RESULT_MOST ? { truncated: true } : {}),
  };
};

export const make = Effect.gen(function* () {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const running = new Map<string, Running>();
  const starting = new Map<string, Deferred.Deferred<Running, Command.Failure>>();
  const timers = yield* FiberMap.make<string>();

  const stop = (key: string) =>
    Effect.suspend(() => {
      const entry = running.get(key);
      if (entry === undefined) return Effect.void;
      running.delete(key);
      return Scope.close(entry.scope, Exit.void).pipe(Effect.andThen(FiberMap.remove(timers, key)));
    });

  const stopWhere = (matches: (entry: Running) => boolean) =>
    Effect.suspend(() =>
      Effect.forEach(
        [...running].filter(([, entry]) => matches(entry)).map(([key]) => key),
        stop,
        { concurrency: "unbounded", discard: true },
      ),
    );

  yield* Effect.addFinalizer(() => stopWhere(() => true));

  const idleAfterUse = (key: string) =>
    FiberMap.run(
      timers,
      key,
      Effect.sleep(IDLE).pipe(
        Effect.andThen(
          Effect.suspend(() => (running.get(key)?.busy === 0 ? stop(key) : Effect.void)),
        ),
      ),
    );

  /** Makes room for one more process: the least recently used idle one stops. */
  const makeRoom = Effect.suspend(() => {
    if (running.size + starting.size < RUNNING_MOST) return Effect.void;
    const idle = [...running]
      .filter(([, entry]) => entry.busy === 0)
      .toSorted(([, a], [, b]) => a.lastUsed - b.lastUsed)[0];
    return idle === undefined
      ? Effect.fail(
          fail(
            `${RUNNING_MOST} MCP servers are running for threads and every one is busy. Try again when a call ends.`,
          ),
        )
      : stop(idle[0]);
  });

  const launch = (spec: Spec) =>
    Effect.gen(function* () {
      const scope = yield* Scope.make();
      return yield* Effect.gen(function* () {
        const transport = yield* McpClient.stdio({
          command: ChildProcess.make(spec.command, [...spec.args], {
            cwd: spec.folder,
            env: spec.env,
            extendEnv: true,
          }),
          protocol: McpProtocol.v2025_06_18,
          maxMessageBytes: MESSAGE_MOST,
        });
        const client = yield* McpClient.make({ name: "unblock", version: "0.1.0" }).pipe(
          Effect.provideService(McpClient.Transport, transport),
        );
        const tools = yield* client.listTools({ limits: { maxItems: TOOLS_MOST } });
        return {
          server: spec.server,
          threadId: spec.threadId,
          scope,
          client,
          tools,
          busy: 0,
          lastUsed: yield* Clock.currentTimeMillis,
        } satisfies Running;
      }).pipe(
        Scope.provide(scope),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.mapError((error) => fail(why(spec.server, error))),
        Effect.onExit((exit) => (Exit.isSuccess(exit) ? Effect.void : Scope.close(scope, exit))),
      );
    });

  /** The thread's process of a server, started when it first needs it. */
  const acquire = (spec: Spec): Effect.Effect<Running, Command.Failure> =>
    Effect.suspend(() => {
      const key = keyOf(spec.server, spec.threadId);
      const found = running.get(key);
      if (found !== undefined) return Effect.succeed(found);
      const pending = starting.get(key);
      if (pending !== undefined) return Deferred.await(pending);
      const started = Deferred.makeUnsafe<Running, Command.Failure>();
      starting.set(key, started);
      return makeRoom.pipe(
        Effect.andThen(launch(spec)),
        Effect.tap((entry) => Effect.sync(() => running.set(key, entry))),
        Effect.onExit((exit) =>
          Effect.sync(() => starting.delete(key)).pipe(
            Effect.andThen(
              Deferred.done(
                started,
                Exit.hasInterrupts(exit)
                  ? Exit.fail(fail(`${spec.server} was still starting when its caller left.`))
                  : exit,
              ),
            ),
          ),
        ),
      );
    });

  /** Runs `use` on the thread's process, which stops if `use` fails in a way that ends it or runs out of time. */
  const using = <A>(
    spec: Spec,
    use: (entry: Running) => Effect.Effect<A, McpClientError.McpClientError>,
  ) =>
    Effect.gen(function* () {
      const key = keyOf(spec.server, spec.threadId);
      const entry = yield* acquire(spec);
      entry.busy += 1;
      return yield* use(entry).pipe(
        Effect.catch((error) =>
          (ends(error) ? stop(key) : Effect.void).pipe(
            Effect.andThen(Effect.fail(fail(why(spec.server, error)))),
          ),
        ),
        Effect.ensuring(
          Effect.gen(function* () {
            entry.busy -= 1;
            entry.lastUsed = yield* Clock.currentTimeMillis;
            if (running.get(key) === entry) yield* idleAfterUse(key);
          }),
        ),
      );
    });

  const tools = (spec: Spec) =>
    using(spec, (entry) =>
      entry.client.listTools({ limits: { maxItems: TOOLS_MOST } }).pipe(
        Effect.tap((listed) =>
          Effect.sync(() => {
            entry.tools = listed;
          }),
        ),
      ),
    );

  const call = (
    spec: Spec,
    name: string,
    args: Readonly<Record<string, unknown>>,
    allowed: (tool: McpSchema.Tool) => Effect.Effect<void, Command.Failure>,
  ) =>
    Effect.gen(function* () {
      const known = (yield* acquire(spec)).tools.find((tool) => tool.name === name);
      const tool = known ?? (yield* tools(spec)).find((each) => each.name === name);
      if (tool === undefined) {
        return yield* fail(
          `${spec.server} has no tool named ${name}. mcp-servers_tools lists its tools.`,
        );
      }
      yield* allowed(tool);
      return resultOf(
        yield* using(spec, (entry) => entry.client.callTool({ tool, arguments: args })),
      );
    });

  /** Stops a thread's process of a server that hung past its caller's limit. */
  const hung = (server: string, threadId: string) => stop(keyOf(server, threadId));

  return {
    tools,
    call,
    hung,
    stopServer: (server: string) => stopWhere((entry) => entry.server === server),
    stopThread: (threadId: string) => stopWhere((entry) => entry.threadId === threadId),
    running: (server: string) => [...running.values()].filter((e) => e.server === server).length,
  };
});

export type Runtime = Effect.Success<typeof make>;
