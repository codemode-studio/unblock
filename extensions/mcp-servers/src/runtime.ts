import * as NodeFS from "node:fs";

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
import * as Fiber from "effect/Fiber";
import * as FiberMap from "effect/FiberMap";
import * as FiberSet from "effect/FiberSet";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Scope from "effect/Scope";

import { AdvisedFailure, scrub } from "./servers.ts";

/**
 * Server processes and HTTP sessions open at once across the kernel; past it the least recently
 * used idle one stops.
 */
export const RUNNING_MOST = 16;
/** A process nobody called for this long stops. */
export const IDLE = Duration.minutes(10);
/** One message from a server; a longer one ends it. */
const MESSAGE_MOST = 1024 * 1024;
/** The tools of one server that are read. */
const TOOLS_MOST = 500;
/** What a tool's result gives the agent. */
export const RESULT_MOST = 32_000;

/** The variable that tells a server which folder its thread works in. */
export const THREAD_FOLDER = "UNBLOCK_THREAD_FOLDER";

const fail = (reason: string) => new Command.Failure({ reason });

export interface Program {
  readonly kind: "program";
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly env: Readonly<Record<string, string>>;
  /** The server's own folder, which it starts in. */
  readonly folder: string;
  /** The folder the thread works in, or outside one the server's own, given to it only as `THREAD_FOLDER`. */
  readonly threadFolder: string;
}

/** Signs the requests of a server a person can sign in to. */
export interface Authorization {
  /** The token to send now, renewed when it is about to end, if a person signed in. */
  readonly token: Effect.Effect<string | undefined, Command.Failure>;
  /**
   * After a refusal: a token to try once more, nothing if the refusal is not about signing in, or
   * a failure that says a person has to.
   */
  readonly refused: (refusal: {
    readonly status: number;
    readonly challenge: string | undefined;
    readonly sent: string | undefined;
    readonly isRetry: boolean;
  }) => Effect.Effect<string | undefined, Command.Failure>;
}

export interface Remote {
  readonly kind: "http";
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly authorization?: Authorization | undefined;
}

export interface Spec {
  readonly server: string;
  readonly threadId: string;
  /** The server's configuration generation this was read at; an older one never starts. */
  readonly generation: number;
  readonly transport: Program | Remote;
  /** The values of the server's secrets and the tokens it has now, replaced in all it says. */
  readonly secrets: () => ReadonlyArray<string>;
}

/** Why a request was not sent or its answer not taken, for whoever made the call. */
export class Halted {
  readonly reason: string;
  constructor(reason: string) {
    this.reason = reason;
  }
}

const haltedBy = (cause: unknown): string | undefined => {
  for (let current = cause, depth = 0; current !== undefined && depth < 4; depth += 1) {
    if (current instanceof Halted) return current.reason;
    current =
      typeof current === "object" && current !== null && "reason" in current
        ? current.reason
        : typeof current === "object" && current !== null && "cause" in current
          ? current.cause
          : undefined;
  }
  return undefined;
};

/** The user's environment without the kernel's own variables, a thread's credential among them. */
const inherited = (env: NodeJS.ProcessEnv) =>
  Object.fromEntries(
    Object.entries(env).flatMap(([name, value]) =>
      value === undefined || name.toUpperCase().startsWith("UNBLOCK_") ? [] : [[name, value]],
    ),
  );

interface Running {
  readonly server: string;
  readonly threadId: string;
  readonly scope: Scope.Closeable;
  readonly client: McpClient.McpClient;
  tools: ReadonlyArray<McpSchema.Tool>;
  busy: number;
  lastUsed: number;
}

interface Starting {
  readonly server: string;
  readonly threadId: string;
  readonly started: Deferred.Deferred<Running, Command.Failure>;
}

const keyOf = (server: string, threadId: string) => `${server}\u0000${threadId}`;

const cut = (text: string, most: number) =>
  text.length <= most ? text : `${text.slice(0, most - 1)}…`;

const causeOf = (cause: unknown) =>
  cause instanceof Error ? cause.message : typeof cause === "string" ? cause : "unknown reason";

const failureOf = ({ server, secrets }: Spec, error: McpClientError.McpClientError) => {
  const reason = error.reason;
  if (reason._tag === "TransportError" && reason.description === "Cannot spawn MCP server") {
    return new AdvisedFailure(
      scrub(`${server} could not start: ${cut(causeOf(reason.cause), 300)}.`, secrets()),
      "A person can fix its command in Settings under Tools & MCP.",
    );
  }
  if (reason._tag === "HttpError" && (reason.status === 401 || reason.status === 403)) {
    return new AdvisedFailure(
      `${server} refused the headers it was sent (${reason.status}).`,
      "A person can give new ones in Settings under Tools & MCP.",
    );
  }
  return fail(scrub(why(server, reason), secrets()));
};

const why = (server: string, reason: McpClientError.McpClientError["reason"]) => {
  const halted = reason._tag === "TransportError" ? haltedBy(reason.cause) : undefined;
  if (halted !== undefined) return halted;
  switch (reason._tag) {
    case "LimitError":
      return `${server} sent a message over ${MESSAGE_MOST / 1024 / 1024} MB, so it was stopped.`;
    case "TransportError":
    case "ClosedError":
      return `${server} stopped answering: ${cut(reason.message, 300)}. The next call starts it again.`;
    case "HttpError":
      return `${server} answered with HTTP status ${reason.status}: ${cut(reason.message, 2000)}`;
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

const resultOf = (result: McpSchema.CallToolResult, secrets: ReadonlyArray<string>) => {
  const parts = result.content.map(blockText);
  const text = scrub(
    parts.length === 0 && result.structuredContent !== undefined
      ? JSON.stringify(result.structuredContent)
      : parts.join("\n"),
    secrets,
  );
  return {
    isError: result.isError === true,
    text: cut(text, RESULT_MOST),
    ...(text.length > RESULT_MOST ? { truncated: true } : {}),
  };
};

/** `generationOf` counts the changes to a server's configuration, so a spec read before one is refused. */
export const make = Effect.fnUntraced(function* (generationOf: (server: string) => number) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const running = new Map<string, Running>();
  const starting = new Map<string, Starting>();
  const timers = yield* FiberMap.make<string>();
  const background = yield* FiberSet.make();
  let checks = 0;

  const take = (key: string) => {
    const entry = running.get(key);
    if (entry === undefined) return Effect.void;
    running.delete(key);
    return Scope.close(entry.scope, Exit.void).pipe(Effect.andThen(FiberMap.remove(timers, key)));
  };

  const stop = (key: string) => Effect.suspend(() => take(key));

  const abandon = (key: string) =>
    Effect.suspend(() =>
      Effect.asVoid(FiberSet.run(background, Effect.uninterruptible(take(key)))),
    );

  const detached = <A, E>(work: Effect.Effect<A, E>) =>
    Effect.uninterruptibleMask((restore) =>
      Effect.flatMap(FiberSet.run(background, work), (fiber) =>
        restore(Fiber.join(fiber)).pipe(
          Effect.onInterrupt(() => Effect.asVoid(FiberSet.run(background, Fiber.interrupt(fiber)))),
        ),
      ),
    );

  /** Stops what matches; a start still under way is forgotten, and stops when it ends. */
  const stopWhere = (matches: (entry: Running | Starting) => boolean) =>
    Effect.suspend(() => {
      for (const [key, entry] of starting) {
        if (matches(entry)) starting.delete(key);
      }
      return Effect.forEach(
        [...running].filter(([, entry]) => matches(entry)).map(([key]) => key),
        stop,
        { concurrency: "unbounded", discard: true },
      );
    });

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
    if (running.size + starting.size <= RUNNING_MOST) return Effect.void;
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

  const transportOf = (spec: Spec) => {
    const transport = spec.transport;
    if (transport.kind === "http") {
      return Effect.flatMap(
        Effect.promise(() => import("./http.ts")),
        (http) => http.transport(spec.server, transport, MESSAGE_MOST),
      );
    }
    return McpClient.stdio({
      command: ChildProcess.make(transport.command, [...transport.args], {
        cwd: transport.folder,
        env: {
          ...inherited(process.env),
          ...transport.env,
          [THREAD_FOLDER]: transport.threadFolder,
        },
        extendEnv: false,
      }),
      protocol: McpProtocol.v2025_06_18,
      maxMessageBytes: MESSAGE_MOST,
    }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));
  };

  const launch = (spec: Spec) =>
    Effect.gen(function* () {
      const transport = spec.transport;
      if (transport.kind === "program") {
        yield* Effect.try({
          try: () => NodeFS.mkdirSync(transport.folder, { recursive: true, mode: 0o700 }),
          catch: (cause) => fail(`${spec.server} could not start: ${causeOf(cause)}.`),
        });
      }
      const scope = yield* Scope.make();
      return yield* Effect.gen(function* () {
        const client = yield* McpClient.make({ name: "unblock", version: "0.1.0" }).pipe(
          Effect.provideService(McpClient.Transport, yield* transportOf(spec)),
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
        Effect.mapError((error) => failureOf(spec, error)),
        Effect.onExit((exit) => (Exit.isSuccess(exit) ? Effect.void : Scope.close(scope, exit))),
      );
    });

  /** The thread's process of a server, started when it first needs it. */
  const acquire = (spec: Spec): Effect.Effect<Running, Command.Failure> =>
    Effect.suspend(() => {
      const current = () => spec.generation === generationOf(spec.server);
      const changedBefore = Effect.fail(
        fail(`${spec.server} changed before it started. Call it again.`),
      );
      if (!current()) return changedBefore;
      const key = keyOf(spec.server, spec.threadId);
      const found = running.get(key);
      if (found !== undefined) return Effect.succeed(found);
      const pending = starting.get(key);
      if (pending !== undefined) return Deferred.await(pending.started);
      const mine: Starting = {
        server: spec.server,
        threadId: spec.threadId,
        started: Deferred.makeUnsafe<Running, Command.Failure>(),
      };
      starting.set(key, mine);
      const unchanged = () => starting.get(key) === mine && current();
      return makeRoom.pipe(
        Effect.andThen(Effect.suspend(() => (unchanged() ? launch(spec) : changedBefore))),
        Effect.flatMap((entry) => {
          if (unchanged()) {
            running.set(key, entry);
            return Effect.succeed(entry);
          }
          return Scope.close(entry.scope, Exit.void).pipe(
            Effect.andThen(
              Effect.fail(fail(`${spec.server} changed while it was starting. Call it again.`)),
            ),
          );
        }),
        Effect.onExit((exit) =>
          Effect.sync(() => {
            if (starting.get(key) === mine) starting.delete(key);
          }).pipe(
            Effect.andThen(
              Deferred.done(
                mine.started,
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
          (ends(error) ? abandon(key) : Effect.void).pipe(
            Effect.andThen(Effect.suspend(() => Effect.fail(failureOf(spec, error)))),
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

  const listTools = (spec: Spec) =>
    using(spec, (entry) =>
      entry.client.listTools({ limits: { maxItems: TOOLS_MOST } }).pipe(
        Effect.tap((listed) =>
          Effect.sync(() => {
            entry.tools = listed;
          }),
        ),
      ),
    );

  const call = (spec: Spec, name: string, args: Readonly<Record<string, unknown>>) =>
    Effect.gen(function* () {
      const known = (yield* acquire(spec)).tools.find((tool) => tool.name === name);
      const tool = known ?? (yield* listTools(spec)).find((each) => each.name === name);
      if (tool === undefined) {
        return yield* fail(
          `${spec.server} has no tool named ${name}. mcp-servers_tools lists its tools.`,
        );
      }
      return resultOf(
        yield* using(spec, (entry) => entry.client.callTool({ tool, arguments: args })),
        spec.secrets(),
      );
    });

  /** Lists a server's tools on a session of its own, which ends with the listing. */
  const check = (spec: Spec) =>
    Effect.suspend(() => {
      const alone = { ...spec, threadId: `check-${++checks}` };
      return Effect.ensuring(listTools(alone), stop(keyOf(alone.server, alone.threadId)));
    });

  return {
    tools: (spec: Spec) => detached(listTools(spec)),
    check: (spec: Spec) => detached(check(spec)),
    call: (spec: Spec, name: string, args: Readonly<Record<string, unknown>>) =>
      detached(call(spec, name, args)),
    hung: (server: string, threadId: string) => abandon(keyOf(server, threadId)),
    stopServer: (server: string) => stopWhere((entry) => entry.server === server),
    stopThread: (threadId: string) => stopWhere((entry) => entry.threadId === threadId),
    running: (server: string) => [...running.values()].filter((e) => e.server === server).length,
  };
});

export type Runtime = Effect.Success<ReturnType<typeof make>>;
