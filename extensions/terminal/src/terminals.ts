import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { type Caller, linkConnection, localPerson, rank } from "@unblock/contracts/caller";
import {
  THREAD_CREDENTIAL_ENV,
  THREAD_HOME_ENV,
  THREAD_SOCKET_ENV,
} from "@unblock/contracts/kernel";
import * as Workspaces from "@unblock/extension-threads/workspaces";
import { Command, Credentials, ExtensionPoint, Registry } from "@unblock/sdk";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as Daemon from "./daemon.ts";
import * as Foreground from "./foreground.ts";
import * as Run from "./run.ts";

export const Cols = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 1000 }));
export const Rows = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 500 }));
export const TerminalId = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1));
export const AttachmentId = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_.:-]{1,128}$/));

export const Terminal = Schema.Struct({
  threadId: Schema.String,
  terminalId: Schema.Int,
  cwd: Schema.String,
  status: Schema.Literals(["running", "exited", "failed"]),
  pid: Schema.NullOr(Schema.Int),
  exitCode: Schema.NullOr(Schema.Int),
  title: Schema.String,
  foregroundProcess: Schema.NullOr(Schema.String),
  busy: Schema.optionalKey(Schema.Boolean),
  cols: Schema.Int,
  rows: Schema.Int,
  openedBy: Schema.Literals(["person", "agent"]),
});
export type Terminal = typeof Terminal.Type;

export const Item = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("snapshot"),
    terminal: Terminal,
    attachmentId: Schema.String,
    role: Schema.optionalKey(Schema.Literals(["controller", "observer"])),
    screen: Schema.String,
  }),
  Schema.Struct({ type: Schema.Literal("output"), data: Schema.String }),
  Schema.Struct({
    type: Schema.Literal("resized"),
    cols: Schema.Int,
    rows: Schema.Int,
    screen: Schema.String,
  }),
  Schema.Struct({ type: Schema.Literal("controller"), attachmentId: Schema.NullOr(Schema.String) }),
  Schema.Struct({ type: Schema.Literal("title"), title: Schema.String }),
  Schema.Struct({ type: Schema.Literal("exited"), exitCode: Schema.NullOr(Schema.Int) }),
]);
export type Item = typeof Item.Type;

const DEFAULT_COLS = 120;
const DEFAULT_ROWS = 30;
export const WRITE_MOST = 65_536;

const BLOCKED = new Set([
  "PORT",
  "ELECTRON_RENDERER_PORT",
  "ELECTRON_RUN_AS_NODE",
  "TMUX",
  "TMUX_PANE",
  "STY",
  "WINDOW",
  "ZELLIJ",
  "ZELLIJ_SESSION_NAME",
  "ZELLIJ_PANE_ID",
]);

const inherited = (env: NodeJS.ProcessEnv) =>
  Object.fromEntries(
    Object.entries(env).flatMap(([key, value]) => {
      const name = key.toUpperCase();
      if (value === undefined || BLOCKED.has(name) || name.startsWith("VITE_")) return [];
      if (name.startsWith("UNBLOCK_") && name !== "UNBLOCK_HOME" && name !== "UNBLOCK_SPACE") {
        return [];
      }
      return [[key, value]];
    }),
  );

const shellEnvironment = (env: Record<string, string>) => {
  const features = env.fish_features;
  return {
    TERM_PROGRAM: "unblock",
    fish_features: features?.includes("query-term")
      ? features
      : features
        ? `${features},no-query-term`
        : "no-query-term",
    ...(process.platform === "darwin" && !env.LC_ALL && !env.LC_CTYPE && !env.LANG
      ? { LC_CTYPE: "en_US.UTF-8" }
      : {}),
  };
};

const SOCKET_PATH_MOST = process.platform === "darwin" ? 103 : 107;
const SOCKET_DIR_ENV = "OPENCODE_PTY_SOCKET_DIR";

const socketFolder = Effect.suspend(() => {
  const uid = NodeOS.userInfo().uid;
  const under = (base: string) => NodePath.join(base, `un-${uid}`);
  const socketIn = (base: string) =>
    NodePath.join(under(base), `opencode-pty-${uid}`, `${"0".repeat(32)}.sock`);
  const fits = (base: string) => Buffer.byteLength(socketIn(base)) <= SOCKET_PATH_MOST;
  const runtime = process.env.XDG_RUNTIME_DIR;
  const base =
    runtime !== undefined && runtime !== ""
      ? runtime
      : fits(NodeOS.tmpdir())
        ? NodeOS.tmpdir()
        : "/tmp";
  if (fits(base)) return Effect.succeed(under(base));
  const socket = socketIn(base);
  return Effect.fail(
    new Daemon.DaemonError({
      kind: "spawn",
      message: `its socket would be ${socket}, ${Buffer.byteLength(socket)} bytes, over the ${SOCKET_PATH_MOST} this system allows. Set XDG_RUNTIME_DIR to a shorter folder.`,
    }),
  );
});

const binary = async () => {
  const where = `${process.platform} on ${process.arch}`;
  const loaded = await import("@opencode/pty").catch((error: unknown) => {
    const missing =
      error instanceof Error ? /@opencode\/pty-[\w-]+/.exec(error.message)?.[0] : undefined;
    throw new Error(
      `${missing ?? "the package"} with its program for ${where} is not installed. Install Unblock's dependencies again.`,
    );
  });
  if (loaded.binaryPath === undefined) {
    throw new Error(`there is no terminal program for ${where}.`);
  }
  return loaded.binaryPath;
};

/** Runs `command` without the variables in `unset`, or the daemon's own. */
const launch = (command: ReadonlyArray<string>, unset: ReadonlyArray<string> = []) => {
  const own = process.env[SOCKET_DIR_ENV];
  const names = own === undefined ? [...unset, SOCKET_DIR_ENV] : unset;
  return {
    program: "/usr/bin/env",
    args: [...names.flatMap((name) => ["-u", name]), ...command],
    env: own === undefined ? {} : { [SOCKET_DIR_ENV]: own },
  };
};

const SIGN_IN = "sign-in:";
const isSignIn = (group: string) => group.startsWith(SIGN_IN);

const maySignIn = (caller: Caller) =>
  caller.level === "full-access" &&
  caller.thread === undefined &&
  (linkConnection(caller) || (caller.who ?? "person") === "person");

// The daemon reads a terminal's foreground process from /proc, so only on Linux.
const DAEMON_KNOWS_FOREGROUND = process.platform === "linux";

const shellOf = (process: Daemon.ProcessInfo) => NodePath.basename(process.command.at(-1) ?? "");

const fail = (reason: string) => Effect.fail(new Command.Failure({ reason }));

const ended = (process: Daemon.ProcessInfo) => {
  const { lifecycle } = process;
  if (lifecycle.status === "running") return undefined;
  if (lifecycle.status === "failed")
    return `Terminal ${process.id}'s shell failed: ${lifecycle.message}`;
  const how =
    lifecycle.exit_code !== null
      ? ` with code ${lifecycle.exit_code}`
      : lifecycle.signal
        ? ` on ${lifecycle.signal}`
        : "";
  return `Terminal ${process.id}'s shell exited${how}.`;
};

const explain = (error: Daemon.DaemonError) =>
  new Command.Failure({
    reason:
      error.kind === "spawn"
        ? `The terminal daemon could not start: ${error.message}`
        : error.kind === "connect"
          ? `The terminal daemon could not be reached: ${error.message}`
          : `The terminal daemon refused: ${error.message}`,
  });

const ownerOf = (caller: Caller) =>
  JSON.stringify([
    caller.who ?? "person",
    caller.thread ?? null,
    caller.device ?? null,
    caller.origin?.link ?? null,
    caller.space ?? null,
    rank(caller.level) >= rank("auto"),
  ]);

const ownAgent = (caller: Caller, threadId: string) =>
  caller.who === "agent" && caller.thread === threadId;

const reach = (caller: Caller, threadId: string) =>
  isSignIn(threadId) && !maySignIn(caller)
    ? fail("Only a person with full access can use the terminal an agent signs in from.")
    : caller.thread !== undefined && caller.thread !== threadId
      ? fail(
          `Thread ${caller.thread}'s agent can reach only its own thread's terminals, not thread ${threadId}'s.`,
        )
      : Effect.void;

const replayed = (attached: Daemon.Attached) =>
  attached.replay_base64 === ""
    ? Stream.empty
    : Stream.make({
        sequence: attached.end_offset,
        item: { type: "output" as const, data: attached.replay_base64 },
      });

interface Opened {
  readonly openedBy: "person" | "agent";
  readonly scope: Scope.Closeable;
  readonly token?: string;
}

interface Attachment {
  readonly terminalId: number;
  readonly owner: string;
  streams: number;
}

/** Watchers whose stream ended that can still resume by their id; past it the oldest is forgotten. */
const ENDED_WATCHERS_MOST = 256;

type Ran =
  | { readonly kind: "finished"; readonly result: Run.Finished }
  | { readonly kind: "taken" };

const realpathOrResolve = (target: string) => {
  try {
    return NodeFS.realpathSync(target);
  } catch {
    return NodePath.resolve(target);
  }
};

export const make = (options: {
  readonly data: string;
  readonly home: string;
  readonly shell: Effect.Effect<string>;
}) =>
  Effect.gen(function* () {
    const credentials = yield* Credentials.Credentials;
    const registry = yield* Registry;
    const env = inherited(process.env);
    const daemon = yield* Daemon.make({
      binary,
      runtimeRoot: NodePath.join(options.data, "daemon"),
      socketDir: socketFolder,
      env,
    });
    const opened = new Map<number, Opened>();
    const attachments = new Map<string, Attachment>();
    yield* Effect.addFinalizer(() =>
      Effect.forEach(opened.values(), (terminal) => Scope.close(terminal.scope, Exit.void), {
        discard: true,
      }),
    );

    const offers = ExtensionPoint.contributions(Workspaces.point).pipe(
      Effect.provideService(Registry, registry),
    );

    const keepOut = (threads: Workspaces.Implementation, terminal: Opened) =>
      terminal.token === undefined || threads.keepOut === undefined
        ? Effect.void
        : Scope.provide(threads.keepOut(terminal.token), terminal.scope);

    const workspace = (threadId: string) =>
      Effect.gen(function* () {
        const [offer] = yield* offers;
        if (!offer) return yield* fail("Threads is turned off, so no thread has a terminal.");
        const found = yield* offer.implementation.thread(threadId);
        if (!found) return yield* fail(`There is no thread ${threadId}.`);
        return { ...found, projectScript: offer.implementation.projectScript };
      });

    const toTerminal = (process: Daemon.ProcessInfo): Terminal => ({
      threadId: process.group_id,
      terminalId: process.id,
      cwd: process.cwd,
      status: process.lifecycle.status,
      pid: process.pid,
      exitCode: process.lifecycle.status === "exited" ? process.lifecycle.exit_code : null,
      title: process.pty?.title ?? "",
      foregroundProcess: process.pty?.foreground_process ?? null,
      ...(process.pty?.foreground_process
        ? { busy: process.pty.foreground_process !== shellOf(process) }
        : {}),
      cols: process.pty?.cols ?? DEFAULT_COLS,
      rows: process.pty?.rows ?? DEFAULT_ROWS,
      openedBy: opened.get(process.id)?.openedBy ?? "person",
    });

    const withForeground = (processes: ReadonlyArray<Daemon.ProcessInfo>) =>
      Effect.gen(function* () {
        const shells = processes.flatMap(({ pid, lifecycle }) =>
          pid !== null && lifecycle.status === "running" ? [pid] : [],
        );
        const foreground = yield* Foreground.read(shells);
        return processes.map((each): Terminal => {
          const terminal = toTerminal(each);
          const found = each.pid === null ? undefined : foreground.get(each.pid);
          if (found === undefined) return terminal;
          const name = found.name ?? terminal.foregroundProcess;
          return {
            ...terminal,
            foregroundProcess: name,
            busy: found.group !== each.pid || name !== shellOf(each),
          };
        });
      });

    const settle = (processes: ReadonlyArray<Daemon.ProcessInfo>) =>
      Effect.forEach(
        processes,
        (process) => {
          const terminal = opened.get(process.id);
          return terminal === undefined || process.lifecycle.status === "running"
            ? Effect.void
            : Scope.close(terminal.scope, Exit.void);
        },
        { discard: true },
      );

    const find = (threadId: string, terminalId: number) =>
      Effect.gen(function* () {
        const response = yield* daemon.requestIfRunning({ op: "get", id: terminalId }).pipe(
          Effect.catchIf(
            (error) => error.kind === "request",
            () => Effect.undefined,
          ),
          Effect.mapError(explain),
        );
        if (
          response === undefined ||
          response.type !== "process" ||
          response.process.mode !== "pty" ||
          response.process.group_id !== threadId
        ) {
          return yield* fail(`Thread ${threadId} has no terminal ${terminalId}.`);
        }
        yield* settle([response.process]);
        return response.process;
      });

    const processesOf = (threadId: string, caller: Caller) =>
      Effect.gen(function* () {
        yield* reach(caller, threadId);
        const response = yield* daemon
          .requestIfRunning({ op: "list", mode: "pty" })
          .pipe(Effect.mapError(explain));
        if (response === undefined || response.type !== "processes") return [];
        yield* settle(response.processes);
        return response.processes.filter((process) => process.group_id === threadId);
      });

    const list = (threadId: string, caller: Caller) =>
      Effect.flatMap(processesOf(threadId, caller), withForeground);

    const open = (
      input: { threadId: string; cols?: number | undefined; rows?: number | undefined },
      caller: Caller,
    ) =>
      Effect.gen(function* () {
        yield* reach(caller, input.threadId);
        const { folder } = yield* workspace(input.threadId);
        if (!NodeFS.statSync(folder, { throwIfNoEntry: false })?.isDirectory()) {
          return yield* fail(`Thread ${input.threadId}'s folder ${folder} is gone.`);
        }
        const byAgent = caller.who === "agent" && caller.thread === input.threadId;
        const scope = yield* Scope.make();
        const issuedFor: { terminalId?: number } = {};
        const credential = byAgent
          ? yield* credentials
              .issue(
                Effect.gen(function* () {
                  if (issuedFor.terminalId !== undefined) {
                    const process = yield* find(input.threadId, issuedFor.terminalId);
                    if (process.lifecycle.status !== "running") {
                      return yield* fail(`Terminal ${issuedFor.terminalId}'s shell has exited.`);
                    }
                  }
                  return (yield* workspace(input.threadId)).agent;
                }),
              )
              .pipe(Scope.provide(scope), Effect.orDie)
          : undefined;
        const shell = yield* options.shell;
        const command = launch([shell]);
        const created = yield* daemon
          .request(
            {
              op: "create_pty",
              program: command.program,
              args: command.args,
              cwd: folder,
              env: {
                ...shellEnvironment(env),
                ...command.env,
                ...(credential === undefined
                  ? {}
                  : {
                      [THREAD_CREDENTIAL_ENV]: credential.token,
                      [THREAD_SOCKET_ENV]: credential.socket,
                      [THREAD_HOME_ENV]: realpathOrResolve(options.home),
                    }),
              },
              group_id: input.threadId,
              title: NodePath.basename(shell),
              cols: input.cols ?? DEFAULT_COLS,
              rows: input.rows ?? DEFAULT_ROWS,
            },
            true,
          )
          .pipe(
            Effect.mapError(explain),
            Effect.onError(() => Scope.close(scope, Exit.void)),
          );
        if (created.type !== "created") {
          yield* Scope.close(scope, Exit.void);
          return yield* fail(`The terminal daemon answered ${created.type}.`);
        }
        const terminalId = created.process.id;
        issuedFor.terminalId = terminalId;
        const terminal: Opened = {
          openedBy: byAgent ? "agent" : "person",
          scope,
          ...(credential === undefined ? {} : { token: credential.token }),
        };
        opened.set(terminalId, terminal);
        const [offer] = yield* offers;
        if (offer !== undefined) yield* keepOut(offer.implementation, terminal);
        return toTerminal(created.process);
      });

    const openSignIn = (
      input: {
        instanceId: string;
        methodId?: string | undefined;
        cols?: number | undefined;
        rows?: number | undefined;
      },
      caller: Caller,
    ) =>
      Effect.gen(function* () {
        const group = SIGN_IN + input.instanceId;
        yield* reach(caller, group);
        const [offer] = yield* offers;
        if (!offer?.implementation.signIn) {
          return yield* fail("Threads is turned off, so no agent can sign in.");
        }
        const signIn = yield* offer.implementation
          .signIn(input.instanceId, input.methodId)
          .pipe(Effect.mapError((reason) => new Command.Failure({ reason })));
        const wanted = inherited(signIn.env);
        const command = launch(
          [signIn.program, ...signIn.args],
          Object.keys(env).filter((name) => !(name in wanted)),
        );
        yield* closeThread(group);
        const created = yield* daemon
          .request(
            {
              op: "create_pty",
              program: command.program,
              args: command.args,
              cwd: NodeOS.homedir(),
              env: {
                ...shellEnvironment(env),
                ...Object.fromEntries(
                  Object.entries(wanted).filter(([name, value]) => env[name] !== value),
                ),
                ...command.env,
              },
              group_id: group,
              title: "Sign in",
              cols: input.cols ?? DEFAULT_COLS,
              rows: input.rows ?? DEFAULT_ROWS,
            },
            true,
          )
          .pipe(Effect.mapError(explain));
        if (created.type !== "created") {
          return yield* fail(`The terminal daemon answered ${created.type}.`);
        }
        return toTerminal(created.process);
      });

    const ok = (value: object) =>
      daemon.request(value).pipe(
        Effect.mapError(explain),
        Effect.flatMap((response) =>
          response.type === "ok"
            ? Effect.void
            : fail(`The terminal daemon answered ${response.type}.`),
        ),
      );

    const close = (input: { threadId: string; terminalId: number }, caller: Caller) =>
      Effect.gen(function* () {
        yield* reach(caller, input.threadId);
        yield* find(input.threadId, input.terminalId);
        yield* ok({ op: "terminate", id: input.terminalId });
        yield* forget(input.terminalId);
      });

    const forget = (terminalId: number) =>
      Effect.suspend(() => {
        const terminal = opened.get(terminalId);
        opened.delete(terminalId);
        for (const [id, attachment] of attachments) {
          if (attachment.terminalId === terminalId) attachments.delete(id);
        }
        return terminal === undefined ? Effect.void : Scope.close(terminal.scope, Exit.void);
      });

    const running = daemon.requestIfRunning({ op: "list", mode: "pty" }).pipe(
      Effect.map((response) =>
        response === undefined || response.type !== "processes" ? [] : response.processes,
      ),
      Effect.orElseSucceed((): ReadonlyArray<Daemon.ProcessInfo> => []),
    );

    const closeThread = (threadId: string) =>
      Effect.flatMap(running, (processes) =>
        Effect.forEach(
          processes.filter((process) => process.group_id === threadId),
          (process) =>
            daemon
              .request({ op: "terminate", id: process.id })
              .pipe(Effect.ignore, Effect.andThen(forget(process.id))),
          { discard: true },
        ),
      );

    yield* ExtensionPoint.watch(Workspaces.point).pipe(
      Stream.tap(([offer]) =>
        offer === undefined
          ? Effect.void
          : Effect.forEach(opened.values(), (terminal) => keepOut(offer.implementation, terminal), {
              discard: true,
            }),
      ),
      Stream.switchMap(([offer]) =>
        offer === undefined
          ? Stream.empty
          : Stream.unwrap(
              Effect.map(running, (processes) =>
                offer.implementation.removed([
                  ...new Set(
                    processes.map(({ group_id }) => group_id).filter((group) => !isSignIn(group)),
                  ),
                ]),
              ),
            ),
      ),
      Stream.runForEach(closeThread),
      Effect.provideService(Registry, registry),
      Effect.forkScoped,
    );

    const endWatch = (attachmentId: string, attachment: Attachment) => {
      attachment.streams -= 1;
      if (attachment.streams > 0 || attachments.get(attachmentId) !== attachment) return;
      attachments.delete(attachmentId);
      attachments.set(attachmentId, attachment);
      const resumable = [...attachments].filter(([, each]) => each.streams === 0);
      for (const [id] of resumable.slice(0, -ENDED_WATCHERS_MOST)) attachments.delete(id);
    };

    const yours = (caller: Caller, terminalId: number, attachmentId: string) => {
      const attachment = attachments.get(attachmentId);
      return attachment !== undefined &&
        attachment.terminalId === terminalId &&
        attachment.owner === ownerOf(caller)
        ? Effect.void
        : fail(
            `${attachmentId} is not a watcher terminal.output gave you on terminal ${terminalId}. Watch it without an attachmentId to get one.`,
          );
    };

    const write = (
      input: {
        threadId: string;
        terminalId: number;
        data: string;
        attachmentId?: string | undefined;
      },
      caller: Caller,
    ) =>
      Effect.gen(function* () {
        yield* reach(caller, input.threadId);
        const process = yield* find(input.threadId, input.terminalId);
        const watcher = input.attachmentId;
        if (watcher !== undefined) yield* yours(caller, input.terminalId, watcher);
        const endedBefore = ended(process);
        if (endedBefore !== undefined) return yield* fail(endedBefore);
        const data = Buffer.from(input.data).toString("base64");
        if (watcher !== undefined) {
          return yield* daemon
            .request({
              op: "write",
              id: input.terminalId,
              attachment_id: watcher,
              data_base64: data,
            })
            .pipe(
              Effect.asVoid,
              Effect.catch((error) =>
                error.message.includes("is not the terminal controller")
                  ? Effect.flatMap(find(input.threadId, input.terminalId), (now) =>
                      fail(
                        ended(now) ??
                          `${watcher} does not control terminal ${input.terminalId}. Take control with terminal.control first.`,
                      ),
                    )
                  : Effect.fail(explain(error)),
              ),
            );
        }
        const controlled = yield* daemon
          .request({ op: "write", id: input.terminalId, attachment_id: null, data_base64: data })
          .pipe(
            Effect.as(false),
            Effect.catchIf(
              (error) => error.message.includes("requires the active controller"),
              () => Effect.succeed(true),
            ),
            Effect.mapError(explain),
          );
        if (!controlled) return;
        yield* Effect.scoped(
          Effect.gen(function* () {
            const attachmentId = `write-${NodeCrypto.randomUUID()}`;
            yield* daemon
              .subscribe(input.terminalId, {
                offset: process.output_tail,
                attachmentId,
              })
              .pipe(Effect.mapError(explain));
            yield* ok({
              op: "input",
              id: input.terminalId,
              attachment_id: attachmentId,
              cols: process.pty?.cols ?? DEFAULT_COLS,
              rows: process.pty?.rows ?? DEFAULT_ROWS,
              data_base64: data,
            });
          }),
        );
      });

    const resize = (
      input: {
        threadId: string;
        terminalId: number;
        cols: number;
        rows: number;
        attachmentId?: string | undefined;
      },
      caller: Caller,
    ) =>
      Effect.gen(function* () {
        yield* reach(caller, input.threadId);
        yield* find(input.threadId, input.terminalId);
        if (input.attachmentId !== undefined) {
          yield* yours(caller, input.terminalId, input.attachmentId);
        }
        yield* ok({
          op: "resize",
          id: input.terminalId,
          attachment_id: input.attachmentId ?? null,
          cols: input.cols,
          rows: input.rows,
        });
      });

    const control = (
      input: {
        threadId: string;
        terminalId: number;
        attachmentId: string;
        cols: number;
        rows: number;
      },
      caller: Caller,
    ) =>
      Effect.gen(function* () {
        yield* reach(caller, input.threadId);
        yield* find(input.threadId, input.terminalId);
        yield* yours(caller, input.terminalId, input.attachmentId);
        yield* ok({
          op: "control",
          id: input.terminalId,
          attachment_id: input.attachmentId,
          cols: input.cols,
          rows: input.rows,
        });
      });

    const chosen = (threadId: string, terminalId: number | undefined, caller: Caller) =>
      terminalId !== undefined
        ? Effect.map(find(threadId, terminalId), toTerminal)
        : Effect.map(processesOf(threadId, caller), (processes) =>
            processes.map(toTerminal).findLast((terminal) => terminal.status === "running"),
          );

    const read = (
      input: { threadId: string; terminalId?: number | undefined; rows?: number | undefined },
      caller: Caller,
    ) =>
      Effect.gen(function* () {
        yield* reach(caller, input.threadId);
        const terminal = yield* chosen(input.threadId, input.terminalId, caller);
        if (terminal === undefined) {
          return yield* fail(`Thread ${input.threadId} has no terminal open.`);
        }
        const height = terminal.rows;
        const want = input.rows ?? height;
        const response = yield* daemon
          .request({ op: "read_rows", id: terminal.terminalId, rows: want + height })
          .pipe(Effect.mapError(explain));
        if (response.type !== "rows") {
          return yield* fail(`The terminal daemon answered ${response.type}.`);
        }
        const below = Math.max(0, (response.process.pty?.rows ?? height) - 1 - response.cursor_y);
        const kept = response.lines.length - below;
        const lines = response.lines.slice(kept).every((line) => line === "")
          ? response.lines.slice(0, kept)
          : response.lines;
        const [described = toTerminal(response.process)] = yield* withForeground([
          response.process,
        ]);
        return {
          terminal: described,
          text: lines.slice(-want).join("\n"),
          cursor: { x: response.cursor_x, y: response.cursor_y },
        };
      });

    const run = (
      input: {
        threadId: string;
        terminalId?: number | undefined;
        command: string;
        timeoutSeconds?: number | undefined;
      },
      caller: Caller,
      scriptFolder?: string,
    ) =>
      Effect.gen(function* () {
        yield* reach(caller, input.threadId);
        const found =
          input.terminalId !== undefined
            ? toTerminal(yield* find(input.threadId, input.terminalId))
            : (yield* processesOf(input.threadId, caller))
                .map(toTerminal)
                .findLast(
                  (terminal) =>
                    terminal.status === "running" &&
                    (!ownAgent(caller, input.threadId) || terminal.openedBy === "agent"),
                );
        const terminal = found ?? (yield* open({ threadId: input.threadId }, caller));
        const openedHere = found === undefined;
        if (terminal.status !== "running") {
          return yield* fail(`Terminal ${terminal.terminalId}'s shell has exited.`);
        }
        const process = yield* find(input.threadId, terminal.terminalId);
        const waitForReady = openedHere || process.output_tail === 0;
        const shell = shellOf(process);
        const nonce = NodeCrypto.randomBytes(8).toString("hex");
        const attachmentId = `run-${nonce}`;
        const follow = Run.follower(nonce);
        const decoder = new TextDecoder();
        const seconds = input.timeoutSeconds ?? 30;
        let typed = false;
        const ran = yield* Effect.scoped(
          Effect.gen(function* () {
            const { attached, events } = yield* daemon
              .subscribe(terminal.terminalId, {
                offset: waitForReady ? process.output_head : process.output_tail,
                attachmentId,
              })
              .pipe(Effect.mapError(explain));
            let foreground = attached.process.pty?.foreground_process ?? null;
            let printed = attached.replay_base64 !== "";
            let held = false;
            const typeWhenReady = Effect.gen(function* () {
              if (waitForReady) {
                if (!printed) return;
                if (DAEMON_KNOWS_FOREGROUND && foreground !== shell) {
                  const current = yield* find(input.threadId, terminal.terminalId);
                  foreground = current.pty?.foreground_process ?? null;
                  if (foreground !== shell) return;
                }
              }
              if (foreground && foreground !== shell) {
                return yield* fail(
                  `Terminal ${terminal.terminalId} is running ${foreground}. Wait for it to end, or read it with terminal.read.`,
                );
              }
              yield* ok({
                op: "input",
                id: terminal.terminalId,
                attachment_id: attachmentId,
                cols: terminal.cols,
                rows: terminal.rows,
                data_base64: Buffer.from(
                  Run.commandLine(shell, nonce, input.command, scriptFolder),
                ).toString("base64"),
              });
              typed = true;
            });
            yield* typeWhenReady;
            const step = (
              event: Daemon.StreamEvent,
            ): Effect.Effect<Ran | undefined, Command.Failure> => {
              switch (event.type) {
                case "output": {
                  printed = true;
                  const result = follow.push(decoder.decode(event.data, { stream: true }));
                  if (result !== undefined) return Effect.succeed({ kind: "finished", result });
                  break;
                }
                case "foreground_process_changed":
                  foreground = event.process;
                  break;
                case "controller_changed":
                  if (event.attachmentId === attachmentId) held = true;
                  else if (held) return Effect.succeed({ kind: "taken" });
                  break;
                case "exited":
                  return fail(`Terminal ${terminal.terminalId}'s shell exited during the command.`);
              }
              if (typed || (event.type !== "output" && foreground !== shell))
                return Effect.undefined;
              return Effect.as(typeWhenReady, undefined);
            };
            return yield* events.pipe(
              Stream.mapError(explain),
              Stream.mapEffect(step),
              Stream.filter((outcome) => outcome !== undefined),
              Stream.runHead,
            );
          }),
        ).pipe(Effect.timeoutOption(Duration.seconds(seconds)));
        if (ran._tag === "None" && !typed) {
          return yield* fail(
            `Terminal ${terminal.terminalId}'s shell was not ready for a command within ${seconds} seconds.`,
          );
        }
        if (ran._tag === "Some" && ran.value._tag === "None") {
          return yield* fail(
            `Stopped following terminal ${terminal.terminalId}'s output before the command ended. Read it with terminal.read.`,
          );
        }
        const outcome = ran._tag === "Some" ? Option.getOrUndefined(ran.value) : undefined;
        const base = { terminalId: terminal.terminalId, controlTaken: false, timedOut: false };
        if (outcome?.kind === "finished") return { ...base, ...outcome.result };
        return {
          ...base,
          exitCode: null,
          timedOut: outcome === undefined,
          controlTaken: outcome?.kind === "taken",
          ...follow.sofar(),
        };
      });

    const resolveScript = (threadId: string, scriptId: string) =>
      Effect.gen(function* () {
        const { folder, projectId, projectScript } = yield* workspace(threadId);
        if (!projectScript) return yield* fail("Threads does not provide saved project scripts.");
        const script = yield* projectScript(projectId, scriptId);
        if (script === undefined) {
          return yield* fail(`Thread ${threadId}'s project has no saved script ${scriptId}.`);
        }
        if (script.command.trim() === "") {
          return yield* fail(`Saved script ${script.id} has an empty command.`);
        }
        if (script.command.length > WRITE_MOST / 2) {
          return yield* fail(
            `Saved script ${script.id} is too long to run in a terminal (at most ${WRITE_MOST / 2} characters).`,
          );
        }
        return { script, folder };
      });

    const runScript = (
      input: {
        threadId: string;
        scriptId: string;
        terminalId?: number | undefined;
        timeoutSeconds?: number | undefined;
      },
      caller: Caller,
    ) =>
      Effect.gen(function* () {
        yield* reach(caller, input.threadId);
        const { script, folder } = yield* resolveScript(input.threadId, input.scriptId);
        const ran = yield* run(
          {
            threadId: input.threadId,
            terminalId: input.terminalId,
            command: script.command,
            timeoutSeconds: input.timeoutSeconds,
          },
          caller,
          folder,
        );
        return {
          ...ran,
          scriptId: script.id,
          scriptName: script.name,
        };
      });

    const watch = (
      input: {
        threadId: string;
        terminalId: number;
        attachmentId?: string | undefined;
        claimIfFree?: boolean | undefined;
      },
      after: number | undefined,
      caller: Caller,
    ): Stream.Stream<{ sequence: number; item: Item }, Command.Failure> =>
      Stream.unwrap(
        Effect.gen(function* () {
          yield* reach(caller, input.threadId);
          if (input.claimIfFree) {
            if (!localPerson(caller) && !linkConnection(caller))
              return yield* fail(
                "Only a person with full access can claim terminal input on open.",
              );
            if (input.attachmentId !== undefined || after !== undefined)
              return yield* fail(
                "Use claimIfFree on a new watch without an attachmentId or offset.",
              );
          }
          const current = yield* find(input.threadId, input.terminalId);
          if (input.attachmentId !== undefined) {
            yield* yours(caller, input.terminalId, input.attachmentId);
          }
          const attachmentId = input.attachmentId ?? `watch-${NodeCrypto.randomUUID()}`;
          yield* Effect.acquireRelease(
            Effect.sync(() => {
              const attachment = attachments.get(attachmentId) ?? {
                terminalId: input.terminalId,
                owner: ownerOf(caller),
                streams: 0,
              };
              attachment.streams += 1;
              attachments.set(attachmentId, attachment);
              return attachment;
            }),
            (attachment) => Effect.sync(() => endWatch(attachmentId, attachment)),
          );
          const attach = (offset: number) =>
            daemon
              .subscribe(input.terminalId, { offset, attachmentId, claimIfFree: input.claimIfFree })
              .pipe(Effect.mapError(explain));
          const live = (
            start: number,
            events: Stream.Stream<Daemon.StreamEvent, Daemon.DaemonError>,
          ) => {
            let offset = start;
            return events.pipe(
              Stream.mapError(explain),
              Stream.map((event): { sequence: number; item: Item } | undefined => {
                switch (event.type) {
                  case "output":
                    offset = event.end;
                    return {
                      sequence: offset,
                      item: { type: "output", data: Buffer.from(event.data).toString("base64") },
                    };
                  case "resized":
                    return {
                      sequence: offset,
                      item: {
                        type: "resized",
                        cols: event.cols,
                        rows: event.rows,
                        screen: Buffer.from(event.checkpoint).toString("base64"),
                      },
                    };
                  case "controller_changed":
                    return {
                      sequence: offset,
                      item: { type: "controller", attachmentId: event.attachmentId },
                    };
                  case "title_changed":
                    return { sequence: offset, item: { type: "title", title: event.title } };
                  case "exited":
                    return { sequence: offset, item: { type: "exited", exitCode: event.exitCode } };
                  case "foreground_process_changed":
                    return undefined;
                }
              }),
              Stream.filter((item) => item !== undefined),
            );
          };
          if (after !== undefined && after >= 0 && after <= current.output_tail) {
            const scope = yield* Scope.make();
            const resumed = yield* attach(after).pipe(
              Scope.provide(scope),
              Effect.onError(() => Scope.close(scope, Exit.void)),
            );
            if (!resumed.attached.truncated) {
              yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void));
              return Stream.concat(
                replayed(resumed.attached),
                live(resumed.attached.end_offset, resumed.events),
              );
            }
            yield* Scope.close(scope, Exit.void);
          }
          const snapshot = yield* daemon
            .request({ op: "snapshot", id: input.terminalId })
            .pipe(Effect.mapError(explain));
          if (snapshot.type !== "snapshot") {
            return yield* fail(`The terminal daemon answered ${snapshot.type}.`);
          }
          const { attached, events } = yield* attach(snapshot.process.output_tail);
          return Stream.make({
            sequence: snapshot.process.output_tail,
            item: {
              type: "snapshot" as const,
              terminal: toTerminal(snapshot.process),
              attachmentId,
              ...(input.claimIfFree ? { role: attached.role } : {}),
              screen: snapshot.checkpoint_base64,
            },
          }).pipe(
            Stream.concat(replayed(attached)),
            Stream.concat(live(attached.end_offset, events)),
          );
        }),
      );

    return {
      list,
      open,
      openSignIn,
      close,
      write,
      resize,
      control,
      read,
      run,
      runScript,
      watch,
    };
  });
