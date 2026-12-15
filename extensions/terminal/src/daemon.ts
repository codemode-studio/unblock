// Ported from OpenCode (https://github.com/anomalyco/opencode), packages/core/src/persistent-pty/daemon.ts
// at commit 491b0b8f6c63e8b9c17f70cb5c3f5806ff251878.
// Copyright (c) 2025 opencode. MIT License: see extensions/terminal/LICENSE-OPENCODE.
// Changed for Unblock: one daemon this transport spawned and owns, never one it found running, in a
// runtime folder and socket folder it is given; no restart handoff, pipe processes or wait; its startup waits on
// its registration file; and a subscription is a scoped Stream.

import * as NodeChildProcess from "node:child_process";
import * as NodeFSSync from "node:fs";
import * as NodeFS from "node:fs/promises";
import * as NodeNet from "node:net";
import * as NodePath from "node:path";

import * as Data from "effect/Data";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

const ProtocolVersion = 9;
const MaxFrameBytes = 8 * 1024 * 1024;

const Lifecycle = Schema.Union([
  Schema.Struct({ status: Schema.Literal("running") }),
  Schema.Struct({
    status: Schema.Literal("exited"),
    exit_code: Schema.NullOr(Schema.Number),
    signal: Schema.optional(Schema.NullOr(Schema.String)),
  }),
  Schema.Struct({ status: Schema.Literal("failed"), message: Schema.String }),
]);

const PtyInfo = Schema.Struct({
  title: Schema.String,
  user_title: Schema.NullOr(Schema.String),
  foreground_process: Schema.NullOr(Schema.String),
  cols: Schema.Number,
  rows: Schema.Number,
});

export const ProcessInfo = Schema.Struct({
  id: Schema.Number,
  mode: Schema.Literals(["pty", "pipe"]),
  pid: Schema.NullOr(Schema.Number),
  command: Schema.Array(Schema.String),
  cwd: Schema.String,
  group_id: Schema.String,
  lifecycle: Lifecycle,
  output_head: Schema.Number,
  output_tail: Schema.Number,
  started_at: Schema.Number,
  exited_at: Schema.optional(Schema.NullOr(Schema.Number)),
  pty: Schema.optional(Schema.NullOr(PtyInfo)),
});
export type ProcessInfo = typeof ProcessInfo.Type;

const Registration = Schema.Struct({
  instance_id: Schema.String,
  pid: Schema.Number,
  protocol: Schema.Number,
  socket: Schema.String,
  token: Schema.String,
  features: Schema.Array(Schema.String),
});
type Registration = typeof Registration.Type;

export const WireResponse = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("pong"),
    instance_id: Schema.String,
    pid: Schema.Number,
    protocol: Schema.Number,
    features: Schema.Array(Schema.String),
  }),
  Schema.Struct({ type: Schema.Literal("created"), process: ProcessInfo }),
  Schema.Struct({ type: Schema.Literal("processes"), processes: Schema.Array(ProcessInfo) }),
  Schema.Struct({ type: Schema.Literal("process"), process: ProcessInfo }),
  Schema.Struct({ type: Schema.Literal("ok") }),
  Schema.Struct({ type: Schema.Literal("owned") }),
  Schema.Struct({
    type: Schema.Literal("snapshot"),
    process: ProcessInfo,
    text: Schema.String,
    checkpoint_base64: Schema.String,
    cursor_x: Schema.Number,
    cursor_y: Schema.Number,
  }),
  Schema.Struct({
    type: Schema.Literal("rows"),
    process: ProcessInfo,
    lines: Schema.Array(Schema.String),
    cursor_x: Schema.Number,
    cursor_y: Schema.Number,
  }),
  Schema.Struct({
    type: Schema.Literal("attached"),
    process: ProcessInfo,
    role: Schema.Literals(["controller", "observer"]),
    generation: Schema.Number,
    requested_offset: Schema.Number,
    available_offset: Schema.Number,
    end_offset: Schema.Number,
    truncated: Schema.Boolean,
    replay_base64: Schema.String,
  }),
  Schema.Struct({
    type: Schema.Literal("resized"),
    cols: Schema.Number,
    rows: Schema.Number,
    generation: Schema.Number,
    checkpoint_base64: Schema.String,
  }),
  Schema.Struct({
    type: Schema.Literal("exited"),
    exit_code: Schema.NullOr(Schema.Number),
    signal: Schema.optional(Schema.NullOr(Schema.String)),
    final_offset: Schema.Number,
    exited_at: Schema.Number,
  }),
  Schema.Struct({
    type: Schema.Literal("controller_changed"),
    attachment_id: Schema.NullOr(Schema.String),
    generation: Schema.Number,
  }),
  Schema.Struct({ type: Schema.Literal("title_changed"), title: Schema.String }),
  Schema.Struct({
    type: Schema.Literal("foreground_process_changed"),
    process: Schema.NullOr(Schema.String),
  }),
  Schema.Struct({ type: Schema.Literal("error"), message: Schema.String }),
]);
export type WireResponse = typeof WireResponse.Type;
export type Attached = Extract<WireResponse, { type: "attached" }>;

export type StreamEvent =
  | {
      readonly type: "output";
      readonly start: number;
      readonly end: number;
      readonly data: Uint8Array;
    }
  | {
      readonly type: "resized";
      readonly cols: number;
      readonly rows: number;
      readonly checkpoint: Uint8Array;
    }
  | { readonly type: "exited"; readonly exitCode: number | null; readonly finalOffset: number }
  | { readonly type: "controller_changed"; readonly attachmentId: string | null }
  | { readonly type: "title_changed"; readonly title: string }
  | { readonly type: "foreground_process_changed"; readonly process: string | null };

export interface SubscribeInput {
  readonly offset: number;
  readonly attachmentId: string;
  readonly claimIfFree?: boolean | undefined;
}

export class DaemonError extends Data.TaggedError("TerminalDaemonError")<{
  readonly kind: "connect" | "response" | "protocol" | "spawn" | "request";
  readonly message: string;
}> {}

export interface Options {
  readonly binary: () => Promise<string>;
  readonly runtimeRoot: string;
  readonly socketDir: Effect.Effect<string, DaemonError>;
  readonly env: Readonly<Record<string, string>>;
}

export interface Transport {
  readonly request: (value: object, start?: boolean) => Effect.Effect<WireResponse, DaemonError>;
  readonly requestIfRunning: (
    value: object,
  ) => Effect.Effect<WireResponse | undefined, DaemonError>;
  readonly shutdown: Effect.Effect<void>;
  readonly subscribe: (
    id: number,
    input: SubscribeInput,
  ) => Effect.Effect<
    { readonly attached: Attached; readonly events: Stream.Stream<StreamEvent, DaemonError> },
    DaemonError,
    Scope.Scope
  >;
}

interface Running {
  readonly registration: Registration;
  readonly child: NodeChildProcess.ChildProcess;
  readonly exited: Deferred.Deferred<void>;
  readonly owner: NodeNet.Socket;
}

export const make = Effect.fn("TerminalDaemon.make")(function* (options: Options) {
  const context = yield* Effect.context<never>();
  const startup = Semaphore.makeUnsafe(1);
  let running: Running | undefined;
  let closed = false;

  const discover = Effect.fn("TerminalDaemon.discover")(function* (directory: string, pid: number) {
    const value = yield* Effect.tryPromise({
      try: () => NodeFS.readFile(NodePath.join(directory, "service.json"), "utf8"),
      catch: (cause) => failure("connect", cause),
    });
    const decoded = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Registration))(
      value,
    ).pipe(Effect.mapError((cause) => failure("protocol", cause)));
    if (decoded.pid !== pid) {
      return yield* new DaemonError({
        kind: "protocol",
        message: `the terminal daemon's registration names process ${decoded.pid}, not the ${pid} Unblock started`,
      });
    }
    if (decoded.protocol !== ProtocolVersion) {
      return yield* new DaemonError({
        kind: "protocol",
        message: `the terminal daemon speaks protocol ${decoded.protocol}, and Unblock speaks ${ProtocolVersion}`,
      });
    }
    const response = yield* oneShot(decoded, { op: "ping" });
    if (
      response.type !== "pong" ||
      response.instance_id !== decoded.instance_id ||
      response.pid !== decoded.pid
    ) {
      return yield* new DaemonError({
        kind: "protocol",
        message: "the terminal daemon answered for another registration",
      });
    }
    return decoded;
  });

  const spawnDaemon = Effect.fn("TerminalDaemon.spawn")(function* () {
    const socketDir = yield* options.socketDir;
    const executable = yield* Effect.tryPromise({
      try: options.binary,
      catch: (cause) => failure("spawn", cause),
    });
    const directory = NodePath.join(options.runtimeRoot, crypto.randomUUID());
    yield* Effect.tryPromise({
      try: async () => {
        await NodeFS.mkdir(options.runtimeRoot, { recursive: true, mode: 0o700 });
        await NodeFS.mkdir(socketDir, { recursive: true, mode: 0o700 });
        await NodeFS.mkdir(directory, { mode: 0o700 });
      },
      catch: (cause) => failure("spawn", cause),
    });
    return yield* launch(executable, directory, socketDir).pipe(
      Effect.onError(() =>
        Effect.promise(() => NodeFS.rm(directory, { recursive: true, force: true })),
      ),
    );
  });

  const launch = Effect.fnUntraced(function* (
    executable: string,
    directory: string,
    socketDir: string,
  ) {
    const exited = yield* Deferred.make<void>();
    const said = { text: "" };
    const child = yield* Effect.tryPromise({
      try: () =>
        new Promise<NodeChildProcess.ChildProcess>((resolve, reject) => {
          const spawned = NodeChildProcess.spawn(
            executable,
            [
              "daemon",
              "--runtime-dir",
              options.runtimeRoot,
              "--name",
              NodePath.basename(directory),
            ],
            {
              detached: true,
              stdio: ["ignore", "ignore", "pipe"],
              env: { ...options.env, OPENCODE_PTY_SOCKET_DIR: socketDir },
            },
          );
          spawned.once("spawn", () => resolve(spawned));
          spawned.once("error", reject);
          spawned.once("exit", () => Deferred.doneUnsafe(exited, Effect.void));
        }),
      catch: (cause) => failure("spawn", cause),
    });
    const pid = child.pid;
    if (pid === undefined) {
      return yield* new DaemonError({ kind: "spawn", message: "the terminal daemon has no pid" });
    }
    yield* Effect.logDebug(`Started the terminal daemon, process ${pid}`);
    followStderr(child, said, (line) =>
      Effect.runForkWith(context)(Effect.logDebug(`Terminal daemon: ${line}`)),
    );
    return yield* Effect.gen(function* () {
      yield* registered(directory, child, said).pipe(
        Effect.timeoutOrElse({
          duration: Duration.seconds(5),
          orElse: () =>
            Effect.fail(
              new DaemonError({
                kind: "spawn",
                message: "the terminal daemon did not register in 5 seconds",
              }),
            ),
        }),
      );
      const registration = yield* discover(directory, pid);
      const owner = yield* Effect.tryPromise({
        try: (signal) => openOwner(registration, signal),
        catch: (cause) => failure("connect", cause),
      }).pipe(
        Effect.timeoutOrElse({
          duration: Duration.seconds(5),
          orElse: () =>
            Effect.fail(
              new DaemonError({
                kind: "connect",
                message: "claiming the terminal daemon timed out",
              }),
            ),
        }),
      );
      const started: Running = { registration, child, exited, owner };
      owner.once("close", () => {
        if (running === started) running = undefined;
      });
      return started;
    }).pipe(
      Effect.onError(() =>
        Effect.andThen(
          Effect.sync(() => child.kill("SIGKILL")),
          Deferred.await(exited),
        ),
      ),
    );
  });

  const connect = (start: boolean) =>
    Effect.suspend(() => {
      if (closed) {
        return Effect.fail(
          new DaemonError({ kind: "connect", message: "the terminal extension is stopping" }),
        );
      }
      if (running) return Effect.succeed(running);
      if (!start) return Effect.succeed(undefined);
      return startup.withPermit(
        Effect.suspend(() => {
          if (running) return Effect.succeed(running);
          return Effect.tap(spawnDaemon(), (started) =>
            Effect.sync(() => {
              running = started;
            }),
          );
        }),
      );
    });

  const request = (value: object, start = false) =>
    Effect.flatMap(connect(start), (current) =>
      current === undefined
        ? Effect.fail(
            new DaemonError({ kind: "connect", message: "the terminal daemon is not running" }),
          )
        : oneShot(current.registration, value),
    );

  const requestIfRunning = (value: object) =>
    Effect.flatMap(connect(false), (current) =>
      current === undefined ? Effect.undefined : oneShot(current.registration, value),
    );

  const shutdown = Effect.gen(function* () {
    closed = true;
    yield* startup.withPermit(Effect.void);
    const current = running;
    if (current === undefined) return;
    yield* oneShot(current.registration, { op: "shutdown" }).pipe(Effect.ignore);
    yield* Deferred.await(current.exited).pipe(
      Effect.timeoutOrElse({
        duration: Duration.seconds(5),
        orElse: () =>
          Effect.andThen(
            Effect.sync(() => current.child.kill("SIGKILL")),
            Deferred.await(current.exited),
          ),
      }),
    );
    current.owner.destroy();
    running = undefined;
  });

  yield* Effect.addFinalizer(() => shutdown);

  const subscribe = (id: number, input: SubscribeInput) =>
    Effect.flatMap(connect(false), (current) =>
      current === undefined
        ? Effect.fail(
            new DaemonError({ kind: "connect", message: "the terminal daemon is not running" }),
          )
        : Effect.acquireRelease(
            Effect.tryPromise({
              try: () => openSubscription(current.registration, id, input),
              catch: (cause) => (cause instanceof DaemonError ? cause : failure("connect", cause)),
            }),
            (subscription) => Effect.sync(() => subscription.socket.destroy()),
          ).pipe(
            Effect.map(({ attached, frames }) => ({
              attached,
              events: Stream.fromAsyncIterable(events(frames), (cause) =>
                cause instanceof DaemonError ? cause : failure("response", cause),
              ),
            })),
          ),
    );

  return { request, requestIfRunning, shutdown, subscribe } satisfies Transport;
});

const followStderr = (
  child: NodeChildProcess.ChildProcess,
  said: { text: string },
  log: (line: string) => void,
) => {
  const stderr = child.stderr;
  if (stderr === null) return;
  let pending = "";
  const take = (line: string) => {
    if (line.trim() === "") return;
    said.text = line.trim();
    log(line);
  };
  stderr.setEncoding("utf8");
  stderr.on("data", (chunk: string) => {
    const parts = (pending + chunk).split("\n");
    pending = parts.pop() ?? "";
    parts.forEach(take);
  });
  stderr.once("end", () => take(pending));
};

const registered = (
  directory: string,
  child: NodeChildProcess.ChildProcess,
  said: { readonly text: string },
) =>
  Effect.callback<void, DaemonError>((resume) => {
    const file = NodePath.join(directory, "service.json");
    let watcher: NodeFSSync.FSWatcher | undefined;
    const finish = (effect: Effect.Effect<void, DaemonError>) => {
      watcher?.close();
      child.off("close", closed);
      resume(effect);
    };
    const closed = (code: number | null, signal: NodeJS.Signals | null) =>
      finish(
        Effect.fail(
          new DaemonError({
            kind: "spawn",
            message: `the terminal daemon ${code === null ? `was stopped by ${signal}` : `exited with code ${code}`} before it was ready${said.text === "" ? "" : `: ${said.text}`}`,
          }),
        ),
      );
    child.once("close", closed);
    try {
      watcher = NodeFSSync.watch(directory, () => {
        if (NodeFSSync.existsSync(file)) finish(Effect.void);
      });
      watcher.on("error", (cause) => finish(Effect.fail(failure("spawn", cause))));
    } catch (cause) {
      finish(Effect.fail(failure("spawn", cause)));
    }
    if (NodeFSSync.existsSync(file)) finish(Effect.void);
    return Effect.sync(() => {
      watcher?.close();
      child.off("close", closed);
    });
  });

async function openOwner(registration: Registration, signal: AbortSignal) {
  const socket = NodeNet.createConnection({ path: registration.socket });
  const frames = decoder(socket);
  const abort = () => socket.destroy();
  signal.addEventListener("abort", abort, { once: true });
  try {
    await new Promise<void>((resolve, reject) => {
      socket.once("connect", resolve);
      socket.once("error", reject);
      socket.once("close", () =>
        reject(new Error("the terminal daemon closed its owner connection")),
      );
    });
    socket.write(
      encode({
        token: registration.token,
        request: { op: "own", instance_id: registration.instance_id, ticket: null },
      }),
    );
    const frame = await frames.next();
    if (frame.done) throw new Error("the terminal daemon closed its owner connection");
    const response = decode(frame.value);
    if (response.type === "error") throw new Error(response.message);
    if (response.type !== "owned") throw new Error("the terminal daemon refused ownership");
    socket.on("error", () => {});
    socket.unref();
    return socket;
  } catch (error) {
    socket.destroy();
    throw error;
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

const oneShot = Effect.fnUntraced(function* (registration: Registration, request: object) {
  const payload = yield* Effect.try({
    try: () => encode({ token: registration.token, request }),
    catch: (cause) => failure("protocol", cause),
  });
  let dispatched = false;
  return yield* Effect.acquireUseRelease(
    Effect.tryPromise({
      try: (signal) =>
        new Promise<NodeNet.Socket>((resolve, reject) => {
          const socket = NodeNet.createConnection({ path: registration.socket, signal });
          socket.once("connect", () => resolve(socket));
          socket.once("error", reject);
        }),
      catch: (cause) => failure("connect", cause),
    }),
    (socket) =>
      Effect.gen(function* () {
        yield* Effect.try({
          try: () => {
            dispatched = true;
            socket.write(payload);
          },
          catch: (cause) => failure("response", cause),
        });
        const first = yield* Effect.tryPromise({
          try: async (signal) => {
            const frames = decoder(socket);
            const abort = () => socket.destroy();
            signal.addEventListener("abort", abort, { once: true });
            try {
              const frame = await frames.next();
              if (frame.done) throw new Error("the terminal daemon closed without a response");
              return frame.value;
            } finally {
              signal.removeEventListener("abort", abort);
            }
          },
          catch: (cause) => failure("response", cause),
        });
        const response = yield* Effect.try({
          try: () => decode(first),
          catch: (cause) => failure("response", cause),
        });
        if (response.type === "error") {
          return yield* new DaemonError({ kind: "request", message: response.message });
        }
        return response;
      }),
    (socket) => Effect.sync(() => socket.destroy()),
  ).pipe(
    Effect.timeoutOrElse({
      duration: Duration.seconds(5),
      orElse: () =>
        Effect.fail(
          new DaemonError({
            kind: dispatched ? "response" : "connect",
            message: "the terminal daemon did not answer in 5 seconds",
          }),
        ),
    }),
  );
});

async function openSubscription(registration: Registration, id: number, input: SubscribeInput) {
  if (input.claimIfFree) {
    const claimed = await attach(registration, id, input, "controller");
    if (claimed) return claimed;
  }
  const observer = await attach(registration, id, input, "observer");
  if (!observer) throw new Error("the terminal daemon closed before attaching");
  return observer;
}

async function attach(
  registration: Registration,
  id: number,
  input: SubscribeInput,
  role: Attached["role"],
) {
  const socket = NodeNet.createConnection(registration.socket);
  const frames = decoder(socket);
  try {
    await new Promise<void>((resolve, reject) => {
      socket.once("connect", resolve);
      socket.once("error", reject);
    });
    socket.on("error", () => {});
    socket.write(
      encode({
        token: registration.token,
        request: {
          op: "subscribe",
          id,
          offset: input.offset,
          attachment_id: input.attachmentId,
          role,
          takeover: false,
        },
      }),
    );
    const initial = await frames.next();
    // Protocol 9 closes the subscription without a frame when another client holds control.
    if (initial.done) {
      socket.destroy();
      return;
    }
    const response = decode(initial.value);
    if (response.type === "error") {
      throw new DaemonError({ kind: "request", message: response.message });
    }
    if (response.type !== "attached") {
      throw new Error(`unexpected terminal daemon response: ${response.type}`);
    }
    return { socket, attached: response, frames };
  } catch (error) {
    socket.destroy();
    throw error;
  }
}

async function* events(frames: AsyncGenerator<Buffer>): AsyncGenerator<StreamEvent> {
  for await (const frame of frames) {
    if (frame[0] === 0) {
      if (frame.length < 17) throw new Error("invalid terminal daemon output frame");
      yield {
        type: "output",
        start: Number(frame.readBigUInt64BE(1)),
        end: Number(frame.readBigUInt64BE(9)),
        data: Uint8Array.from(frame.subarray(17)),
      };
      continue;
    }
    const event = decode(frame);
    if (event.type === "resized") {
      yield {
        type: "resized",
        cols: event.cols,
        rows: event.rows,
        checkpoint: Buffer.from(event.checkpoint_base64, "base64"),
      };
    }
    if (event.type === "controller_changed") {
      yield { type: "controller_changed", attachmentId: event.attachment_id };
    }
    if (event.type === "title_changed") yield { type: "title_changed", title: event.title };
    if (event.type === "foreground_process_changed") {
      yield { type: "foreground_process_changed", process: event.process };
    }
    if (event.type === "exited") {
      yield { type: "exited", exitCode: event.exit_code, finalOffset: event.final_offset };
      return;
    }
  }
}

function encode(value: unknown) {
  const payload = Buffer.from(JSON.stringify(value));
  if (payload.length > MaxFrameBytes) throw new Error("terminal daemon frame too large");
  const output = Buffer.allocUnsafe(payload.length + 4);
  output.writeUInt32BE(payload.length);
  payload.copy(output, 4);
  return output;
}

async function* decoder(socket: NodeNet.Socket) {
  let pending = Buffer.alloc(0);
  for await (const value of socket) {
    const chunk = Buffer.isBuffer(value) ? value : Buffer.from(value);
    pending = pending.length === 0 ? chunk : Buffer.concat([pending, chunk]);
    while (pending.length >= 4) {
      const length = pending.readUInt32BE(0);
      if (length > MaxFrameBytes) throw new Error("terminal daemon frame too large");
      if (pending.length < length + 4) break;
      yield pending.subarray(4, length + 4);
      pending = pending.subarray(length + 4);
    }
  }
  if (pending.length !== 0) throw new Error("terminal daemon truncated frame");
}

const decodeWireResponse = Schema.decodeUnknownSync(Schema.fromJsonString(WireResponse));

function decode(payload: Uint8Array) {
  return decodeWireResponse(Buffer.from(payload).toString("utf8"));
}

function failure(kind: DaemonError["kind"], cause: unknown) {
  return new DaemonError({
    kind,
    message: cause instanceof Error ? cause.message : String(cause),
  });
}
