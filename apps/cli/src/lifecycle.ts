import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import * as KernelClient from "@unblock/client";
import type { ExtensionStatus } from "@unblock/contracts/extension";
import type { KernelHello, KernelInfo } from "@unblock/contracts/kernel";
import { LinkState } from "@unblock/contracts/link";
import { DeviceState, ListenStatus, PendingRequest, RouteState } from "@unblock/contracts/machine";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { DEFAULT_SPACE, InvalidSpaceId, isSpaceId, SPACE_ENV } from "./home.ts";
import { kernelClient } from "./kernel.ts";
import { atLeast, type Level } from "./log-file.ts";
import { resolvePaths, runDirectoryExists } from "./paths.ts";
import { printable } from "./printable.ts";
import {
  GAVE_UP,
  isListening,
  KernelAlreadyRunning,
  LOG_FILE_ENV,
  READY,
  STOP_LIMIT_MS,
} from "./serving.ts";

/** `un status` exits with this when no kernel runs on the home; 1 stays every other failure. */
export const NOT_RUNNING = 3;

/** How long `serve --detach` waits for the kernel to answer, and `un stop` for it to go: a little past the kernel's own limit. */
const STARTUP_MS = 60_000;
const STOP_LIMIT = `${(STOP_LIMIT_MS + 5_000) / 1000} seconds` as const;

const MAIN = NodeURL.fileURLToPath(new URL("./main.ts", import.meta.url));

export class KernelDidNotStart extends Schema.TaggedError<KernelDidNotStart>()(
  "KernelDidNotStart",
  { reason: Schema.String, log: Schema.String },
) {
  override get message() {
    return `The kernel didn't start: ${this.reason} Its log is ${this.log}.`;
  }
}

export class KernelStillRunning extends Schema.TaggedError<KernelStillRunning>()(
  "KernelStillRunning",
  { pid: Schema.Int, socket: Schema.String, log: Schema.String, waited: Schema.Boolean },
) {
  override get message() {
    if (!this.waited) {
      return `The kernel (pid ${this.pid}) closed this command's connection, yet something still answers on ${this.socket}. Run \`un status\` to see what.`;
    }
    return `The kernel (pid ${this.pid}) still answers on ${this.socket} after ${STOP_LIMIT}; it may be unloading an extension. See ${this.log}, and run \`un stop\` again.`;
  }
}

export class KernelGaveUp extends Schema.TaggedError<KernelGaveUp>()("KernelGaveUp", {
  pid: Schema.Int,
  said: Schema.String,
  log: Schema.String,
}) {
  override get message() {
    return `The kernel (pid ${this.pid}) did not finish stopping and exited: ${this.said} Its log is ${this.log}.`;
  }
}

export class NoLog extends Schema.TaggedError<NoLog>()("NoLog", { log: Schema.String }) {
  override get message() {
    return `There is no log at ${this.log}. A kernel started with \`un serve --detach\` writes one; \`un serve\` prints to its terminal.`;
  }
}

const running = (space?: string) =>
  Effect.gen(function* () {
    const { runDirectory, socket } = resolvePaths(space);
    return (yield* runDirectoryExists(runDirectory)) && (yield* isListening(socket));
  });

const labelOf = (home: string, space: string) =>
  space === DEFAULT_SPACE ? home : `${home} (space ${space})`;

const LOGFMT_MESSAGE = /(?:^|\s)message="((?:[^"\\]|\\.)*)"/;

const logSize = (log: string) => NodeFS.statSync(log, { throwIfNoEntry: false })?.size ?? 0;

/** What the kernel said as it gave up on a stop, in its log after `offset`. */
const gaveUpAfter = (log: string, offset: number) => {
  if (logSize(log) <= offset) return undefined;
  const line = NodeFS.readFileSync(log)
    .subarray(offset)
    .toString("utf8")
    .split("\n")
    .findLast((each) => each.includes(`message="${GAVE_UP}`));
  const message = line === undefined ? undefined : LOGFMT_MESSAGE.exec(line)?.[1];
  return message === undefined ? undefined : (JSON.parse(`"${message}"`) as string);
};

/** The last line the kernel wrote to its log after `offset`: its startup error, as `un serve` prints it. */
const lastLineAfter = (log: string, offset: number) => {
  const text = NodeFS.readFileSync(log, "utf8").slice(offset);
  const last = text
    .split("\n")
    .map((line) => line.trim())
    .findLast((line) => line !== "");
  if (last === undefined) return "it exited without saying why.";
  const message = LOGFMT_MESSAGE.exec(last)?.[1];
  return message === undefined ? last : (JSON.parse(`"${message}"`) as string);
};

interface LaunchOptions {
  readonly level: Level;
  readonly version: string;
  readonly space?: string | undefined;
}

export const ensure = (options: LaunchOptions) =>
  Effect.gen(function* () {
    const paths = resolvePaths(options.space);
    const { home, space } = paths;
    if (!isSpaceId(space)) return yield* new InvalidSpaceId({ space });
    const {
      withExclusiveFileLock,
      SpaceLocked,
      spaceExists,
      SpaceNotFound,
      spaceLockPath,
      LOCK_BUSY,
    } = yield* Effect.promise(() => import("./space-lock.ts"));
    if (!spaceExists(paths)) return yield* new SpaceNotFound({ home, space });
    const launch = Effect.gen(function* () {
      const { socket } = resolvePaths(space);
      const deadline = Date.now() + STARTUP_MS;
      const available = withExclusiveFileLock(
        spaceLockPath(home, space),
        0,
        Effect.succeed(true),
      ).pipe(
        Effect.catch((reason) =>
          reason === LOCK_BUSY && Date.now() < deadline
            ? Effect.succeed(false)
            : Effect.fail(new SpaceLocked({ space, reason })),
        ),
      );
      while (!(yield* running(space))) {
        if (yield* available) {
          if (
            process.env.UNBLOCK_TEST_KERNEL !== "1" &&
            NodePath.basename(home) === "home" &&
            NodeFS.existsSync(NodePath.join(home, "..", "scratch.json"))
          )
            return yield* new KernelDidNotStart({
              reason: "Restore the scratch environment printed by `vp run scratch up` first.",
              log: paths.log,
            });
          const result = yield* Effect.result(detach(options));
          if (result._tag === "Success") return;
          if (yield* running(space)) break;
          if (yield* available) return yield* Effect.fail(result.failure);
        }
        yield* Effect.sleep("20 millis");
      }
      yield* Console.log(JSON.stringify({ home, space, socket }));
    });
    return yield* withExclusiveFileLock(
      NodePath.join(home, "spaces", ".locks", `launch-${space}.lock.db`),
      2 * STARTUP_MS,
      launch,
    ).pipe(
      Effect.mapError((reason) =>
        typeof reason === "string" ? new SpaceLocked({ space, reason }) : reason,
      ),
    );
  });

export const detach = (options: LaunchOptions) =>
  Effect.gen(function* () {
    const paths = resolvePaths(options.space);
    if (!isSpaceId(paths.space)) return yield* new InvalidSpaceId({ space: paths.space });
    if (yield* running(paths.space))
      return yield* new KernelAlreadyRunning({ socket: paths.socket });
    NodeFS.mkdirSync(NodePath.dirname(paths.log), { recursive: true, mode: 0o700 });
    const fd = NodeFS.openSync(paths.log, "a", 0o600);
    const offset = NodeFS.fstatSync(fd).size;
    const failed = (reason: string) => new KernelDidNotStart({ reason, log: paths.log });

    const pid = yield* Effect.callback<number, KernelDidNotStart>((resume) => {
      const child = NodeChildProcess.spawn(
        process.execPath,
        [...process.execArgv, MAIN, "serve", "--log-level", options.level, "--space", paths.space],
        {
          detached: true,
          stdio: ["ignore", fd, fd, "ipc"],
          env: {
            ...process.env,
            UNBLOCK_HOME: paths.home,
            [SPACE_ENV]: paths.space,
            [LOG_FILE_ENV]: paths.log,
          },
        },
      );
      NodeFS.closeSync(fd);
      let ready = false;
      child.on("message", (message) => {
        if (message !== READY) return;
        ready = true;
        child.disconnect();
        child.unref();
        resume(Effect.succeed(child.pid ?? 0));
      });
      child.once("error", (error) => resume(Effect.fail(failed(error.message))));
      child.once("exit", (code, signal) => {
        if (ready) return;
        const said = lastLineAfter(paths.log, offset);
        resume(Effect.fail(failed(code === null ? `it was killed by ${signal}. ${said}` : said)));
      });
      return Effect.sync(() => {
        if (!ready) child.kill();
      });
    }).pipe(
      Effect.timeoutOrElse({
        duration: STARTUP_MS,
        orElse: () =>
          Effect.fail(
            failed(
              `it didn't finish starting within ${STARTUP_MS / 1000} seconds, so it was stopped.`,
            ),
          ),
      }),
    );
    yield* Console.log(
      JSON.stringify({
        pid,
        home: paths.home,
        space: paths.space,
        socket: paths.socket,
        log: paths.log,
        version: options.version,
      }),
    );
  });

const onLocal =
  (space?: string) =>
  <A, E, R>(self: Effect.Effect<A, E, R>) =>
    self.pipe(Effect.provide(kernelClient(Option.none(), space)), Effect.scoped);

/** Completes when the kernel closes this connection, which it does last as it stops, once its socket no longer answers. */
const closedBy = (socket: string) =>
  Effect.callback<void>((resume) => {
    const connection = NodeNet.connect(socket);
    connection.once("close", () => resume(Effect.void));
    connection.once("error", () => undefined);
    return Effect.sync(() => connection.destroy());
  });

/**
 * Asks this home's kernel to stop, unloading its extensions as a stop signal
 * does, and returns once its socket no longer answers.
 */
export const stop = (space?: string) =>
  Effect.gen(function* () {
    const paths = resolvePaths(space);
    if (!isSpaceId(paths.space)) return yield* new InvalidSpaceId({ space: paths.space });
    const label = labelOf(paths.home, paths.space);
    if (!(yield* running(paths.space)))
      return yield* Console.log(`No kernel is running on ${label}.`);
    const offset = logSize(paths.log);
    const closed = yield* Effect.forkScoped(closedBy(paths.socket));
    const { pid } = yield* onLocal(paths.space)(
      Effect.gen(function* () {
        const kernel = yield* KernelClient.KernelClient;
        const info = yield* kernel["kernel.status"]();
        const stopped = yield* Effect.exit(kernel["kernel.stop"]({}));
        if (Exit.isFailure(stopped)) {
          const refused = stopped.cause.reasons.find(
            (reason) => reason._tag === "Fail" && reason.error._tag === "StopRefused",
          );
          if (refused?._tag === "Fail") return yield* Effect.fail(refused.error);
        }
        return info;
      }),
    );
    const still = (waited: boolean) =>
      new KernelStillRunning({ pid, socket: paths.socket, log: paths.log, waited });
    yield* Fiber.join(closed).pipe(
      Effect.timeoutOrElse({ duration: STOP_LIMIT, orElse: () => Effect.fail(still(true)) }),
    );
    if (yield* isListening(paths.socket)) return yield* still(false);
    const said = gaveUpAfter(paths.log, offset);
    if (said !== undefined) return yield* new KernelGaveUp({ pid, said, log: paths.log });
    yield* Console.log(`Stopped the kernel (pid ${pid}) on ${label}.`);
  }).pipe(Effect.scoped);

const Status = Schema.Struct({ listen: ListenStatus, routes: Schema.Array(RouteState) });
const Devices = Schema.Struct({
  devices: Schema.Array(DeviceState),
  requests: Schema.Array(PendingRequest),
});
const Links = Schema.Struct({ links: Schema.Array(LinkState) });
const ThreadPage = Schema.Struct({
  threads: Schema.Array(Schema.Struct({ status: Schema.String, waitingForInput: Schema.Boolean })),
  nextCursor: Schema.NullOr(Schema.String),
});

const StepCount = Schema.Struct({ total: Schema.Number });

const IN_PROGRESS = new Set(["preparing", "queued", "starting", "running", "waiting"]);

const ask = <A>(id: string, input: unknown, output: Schema.Codec<A, unknown>) =>
  Effect.gen(function* () {
    const kernel = yield* KernelClient.KernelClient;
    const answer = yield* kernel["command.invoke"]({ id, input });
    return yield* Schema.decodeUnknownEffect(output)(answer);
  });

/** What the machines extension says, when it is loaded. */
const machinesSummary = Effect.gen(function* () {
  const { listen, routes } = yield* ask("machines.status", {}, Status);
  const { devices, requests } = yield* ask("machines.devices", {}, Devices);
  const links = yield* ask("machines.links", {}, Links).pipe(
    Effect.match({
      onSuccess: ({ links: all }) => ({
        count: all.length,
        expired: all.filter((link) => link.status === "expired").length,
      }),
      onFailure: (error) => ({ problem: error.message }),
    }),
  );
  return {
    listen,
    routes: routes.map((route) => ({ id: route.id, status: route.status._tag })),
    devices: {
      paired: devices.length,
      connected: devices.reduce((sum, device) => sum + device.connections, 0),
      waitingForApproval: requests.length,
    },
    links,
  };
}).pipe(Effect.option, Effect.map(Option.getOrNull));

/** Runs in progress across every thread threads.list pages through, when the threads extension is loaded. */
const threadsSummary = Effect.gen(function* () {
  let cursor: string | undefined;
  let runs = 0;
  let waitingForInput = 0;
  do {
    const page = yield* ask(
      "threads.list",
      { limit: 100, ...(cursor === undefined ? {} : { cursor }) },
      ThreadPage,
    );
    for (const thread of page.threads) {
      if (IN_PROGRESS.has(thread.status)) runs += 1;
      if (thread.waitingForInput) waitingForInput += 1;
    }
    cursor = page.nextCursor ?? undefined;
  } while (cursor !== undefined);
  const steps = yield* ask("threads.list", { owner: {}, limit: 1 }, StepCount);
  return { runsInProgress: runs, waitingForInput, steps: steps.total };
}).pipe(Effect.option, Effect.map(Option.getOrNull));

const extensionsSummary = (all: ReadonlyArray<ExtensionStatus>) => ({
  active: all
    .filter((each) => each.state === "active")
    .map((each) => each.id)
    .toSorted(),
  failed: all
    .filter((each) => each.error !== undefined)
    .map((each) => ({ id: each.id, state: each.state, error: each.error ?? "" }))
    .toSorted((a, b) => a.id.localeCompare(b.id)),
});

const duration = (seconds: number) =>
  seconds < 60
    ? `${seconds}s`
    : seconds < 3600
      ? `${Math.floor(seconds / 60)}m`
      : `${Math.floor(seconds / 3600)}h ${Math.floor((seconds % 3600) / 60)}m`;

const plural = (count: number, one: string, many = `${one}s`) =>
  `${count} ${count === 1 ? one : many}`;

type Summary = KernelInfo & {
  readonly hello: KernelHello;
  readonly extensions: ReturnType<typeof extensionsSummary>;
  readonly machines: Effect.Success<typeof machinesSummary>;
  readonly threads: Effect.Success<typeof threadsSummary>;
};

const lineFor = (home: string, log: string, summary: Summary, uptime: number) => {
  const { extensions, machines, threads } = summary;
  const parts = [
    `pid ${summary.pid}`,
    `up ${duration(uptime)}`,
    `version ${summary.version}`,
    `protocol ${summary.hello.protocol}`,
    `as ${summary.hello.caller.who} at ${summary.hello.caller.level}${summary.hello.caller.fenced ? ", fenced" : ""}`,
    summary.hello.starting === undefined
      ? `${plural(extensions.active.length, "extension")} active`
      : `starting, ${summary.hello.starting.loaded} of ${plural(summary.hello.starting.extensions, "extension")} loaded`,
    ...(extensions.failed.length === 0
      ? []
      : [
          `${extensions.failed.length} failing (${extensions.failed.map((each) => each.id).join(", ")})`,
        ]),
    ...(machines === null
      ? []
      : [
          machines.listen._tag === "Listening"
            ? `listening on ${machines.listen.url}`
            : machines.listen._tag === "Failed"
              ? `not listening: ${machines.listen.message}`
              : "not listening for devices",
          `${plural(machines.devices.connected, "device")} connected`,
        ]),
    ...(threads === null ? [] : [`${plural(threads.runsInProgress, "run")} in progress`]),
  ];
  return `Running on ${home}: ${parts.join(", ")}. Log: ${log}`;
};

/** Says whether this home's kernel runs and what it holds, as one line or one JSON document. */
export const status = (json: boolean, space?: string) =>
  Effect.gen(function* () {
    const paths = resolvePaths(space);
    if (!isSpaceId(paths.space)) return yield* new InvalidSpaceId({ space: paths.space });
    const label = labelOf(paths.home, paths.space);
    const where = { home: paths.home, space: paths.space, socket: paths.socket, log: paths.log };
    if (!(yield* running(paths.space))) {
      yield* Console.log(
        json ? JSON.stringify({ running: false, ...where }) : `No kernel is running on ${label}.`,
      );
      return yield* Effect.sync(() => {
        process.exitCode = NOT_RUNNING;
      });
    }
    const summary = yield* onLocal(paths.space)(
      Effect.gen(function* () {
        const kernel = yield* KernelClient.KernelClient;
        const hello = yield* KernelClient.hello();
        const info = yield* kernel["kernel.status"]();
        const extensions = extensionsSummary(yield* kernel["extension.list"]());
        const active = new Set<string>(hello.starting === undefined ? extensions.active : []);
        const machines = active.has("machines") ? yield* machinesSummary : null;
        const threads = active.has("threads") ? yield* threadsSummary : null;
        return { ...info, hello, extensions, machines, threads };
      }),
    );
    const uptime = Math.max(0, Math.round((Date.now() - summary.startedAt) / 1000));
    yield* Console.log(
      json
        ? JSON.stringify({
            running: true,
            ...where,
            pid: summary.pid,
            version: summary.version,
            protocol: summary.hello.protocol,
            caller: summary.hello.caller,
            startedAt: new Date(summary.startedAt).toISOString(),
            uptimeSeconds: uptime,
            ...(summary.hello.starting === undefined ? {} : { starting: summary.hello.starting }),
            extensions: summary.extensions,
            machines: summary.machines,
            threads: summary.threads,
          })
        : printable(lineFor(label, paths.log, summary, uptime)),
    );
  });

const readLines = (file: string) =>
  NodeFS.existsSync(file)
    ? NodeFS.readFileSync(file, "utf8")
        .split("\n")
        .filter((line) => line !== "")
    : [];

/** Prints new lines of `file` as they are written, from `offset`, until interrupted. */
const follow = (file: string, offset: number, keep: (line: string) => boolean) =>
  Effect.callback<never>(() => {
    let position = offset;
    let partial = "";
    const readNew = () => {
      let size: number;
      try {
        size = NodeFS.statSync(file).size;
      } catch {
        return;
      }
      if (size < position) {
        position = 0;
        partial = "";
      }
      if (size === position) return;
      const fd = NodeFS.openSync(file, "r");
      const buffer = Buffer.alloc(size - position);
      NodeFS.readSync(fd, buffer, 0, buffer.length, position);
      NodeFS.closeSync(fd);
      position = size;
      const lines = (partial + buffer.toString("utf8")).split("\n");
      partial = lines.pop() ?? "";
      for (const line of lines) if (line !== "" && keep(line)) process.stdout.write(`${line}\n`);
    };
    const watcher = NodeFS.watch(file, readNew);
    readNew();
    return Effect.sync(() => watcher.close());
  });

/** Prints the end of this home's kernel log, and with `follow`, what it writes next. */
export const logs = (options: {
  readonly lines: number;
  readonly follow: boolean;
  readonly level: Level;
  readonly space?: string | undefined;
}) =>
  Effect.gen(function* () {
    const paths = resolvePaths(options.space);
    if (!isSpaceId(paths.space)) return yield* new InvalidSpaceId({ space: paths.space });
    const { log } = paths;
    if (!NodeFS.existsSync(log)) return yield* new NoLog({ log });
    const keep = atLeast(options.level);
    const offset = NodeFS.statSync(log).size;
    const tail = [...readLines(`${log}.1`), ...readLines(log)].filter(keep);
    const last = options.lines <= 0 ? [] : tail.slice(-options.lines);
    for (const line of last) yield* Console.log(line);
    if (options.follow) yield* follow(log, offset, keep);
  });
