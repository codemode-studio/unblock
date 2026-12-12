import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import type { Caller } from "@unblock/contracts/caller";
import { THREAD_CREDENTIAL_ENV, THREAD_SOCKET_ENV } from "@unblock/contracts/kernel";
import * as Workspaces from "@unblock/extension-threads/Workspaces";
import { Command, Credentials, ExtensionPoint, Registry } from "@unblock/sdk";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as Daemon from "./daemon.ts";
import * as Run from "./run.ts";

export const Cols = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 1000 }));
export const Rows = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 500 }));
export const TerminalId = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1));
export const AttachmentId = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_.:-]{1,128}$/));

/** What a terminal reports about itself. */
export const Terminal = Schema.Struct({
  threadId: Schema.String,
  terminalId: Schema.Int,
  cwd: Schema.String,
  status: Schema.Literals(["running", "exited", "failed"]),
  pid: Schema.NullOr(Schema.Int),
  exitCode: Schema.NullOr(Schema.Int),
  title: Schema.String,
  foregroundProcess: Schema.NullOr(Schema.String),
  cols: Schema.Int,
  rows: Schema.Int,
  openedBy: Schema.Literals(["person", "agent"]),
});
export type Terminal = typeof Terminal.Type;

/**
 * One terminal's output: a redraw of its screen, then the bytes after it, in
 * base64. Each item's sequence is the byte offset the terminal's output has
 * reached with it.
 */
export const Item = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("snapshot"),
    terminal: Terminal,
    attachmentId: Schema.String,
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
/** The most bytes one `terminal.write` carries, as T3 Code's `TERMINAL_WRITE_MAX_LENGTH`. */
export const WRITE_MOST = 65_536;

/**
 * What a shell never inherits from the kernel: the multiplexer pane and ports
 * it was started from, as T3 Code leaves out, and Unblock's own variables but
 * the home, so `un` in the terminal reaches this kernel as the person.
 */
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
      if (name.startsWith("UNBLOCK_") && name !== "UNBLOCK_HOME") return [];
      return [[key, value]];
    }),
  );

/** What each shell gets on top of what it inherits, as T3 Code gives it. */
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

/** The folder the daemon makes its socket folder in: short, as the kernel's own socket's is. */
const socketFolder = () => {
  const name = `un-${NodeOS.userInfo().uid}`;
  const socketIn = (base: string) =>
    NodePath.join(base, name, `opencode-pty-${NodeOS.userInfo().uid}`, `${"0".repeat(32)}.sock`);
  const runtime = process.env.XDG_RUNTIME_DIR;
  const base =
    runtime !== undefined && runtime !== ""
      ? runtime
      : Buffer.byteLength(socketIn(NodeOS.tmpdir())) <= SOCKET_PATH_MOST
        ? NodeOS.tmpdir()
        : "/tmp";
  return NodePath.join(base, name);
};

const binary = async () => {
  const { binaryPath } = await import("@opencode/pty");
  if (binaryPath === undefined) {
    throw new Error(`The terminal has no program for ${process.platform} on ${process.arch}.`);
  }
  return binaryPath;
};

const fail = (reason: string) => Effect.fail(new Command.Failure({ reason }));

const explain = (error: Daemon.DaemonError) =>
  new Command.Failure({ reason: `The terminal daemon refused: ${error.message}` });

/** A thread's agent reaches only its own thread's terminals. */
const reach = (caller: Caller, threadId: string) =>
  caller.thread !== undefined && caller.thread !== threadId
    ? fail(
        `Thread ${caller.thread}'s agent can reach only its own thread's terminals, not thread ${threadId}'s.`,
      )
    : Effect.void;

/** What the daemon replayed on attaching, as one output item. */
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
}

export const make = (options: { readonly data: string; readonly shell: Effect.Effect<string> }) =>
  Effect.gen(function* () {
    const credentials = yield* Credentials.Credentials;
    const registry = yield* Registry;
    const env = inherited(process.env);
    const daemon = yield* Daemon.make({
      binary,
      runtimeRoot: NodePath.join(options.data, "daemon"),
      socketDir: socketFolder(),
      env,
    });
    const opened = new Map<number, Opened>();
    yield* Effect.addFinalizer(() =>
      Effect.forEach(opened.values(), (terminal) => Scope.close(terminal.scope, Exit.void), {
        discard: true,
      }),
    );

    const workspace = (threadId: string) =>
      Effect.gen(function* () {
        const [offer] = yield* ExtensionPoint.contributions(Workspaces.point);
        const found =
          offer === undefined ? undefined : yield* offer.implementation.thread(threadId);
        if (found === undefined) {
          return yield* fail(
            offer === undefined
              ? "Threads is turned off, so no thread has a terminal."
              : `There is no thread ${threadId}.`,
          );
        }
        return found;
      }).pipe(Effect.provideService(Registry, registry));

    const toTerminal = (process: Daemon.ProcessInfo): Terminal => ({
      threadId: process.group_id,
      terminalId: process.id,
      cwd: process.cwd,
      status: process.lifecycle.status,
      pid: process.pid,
      exitCode: process.lifecycle.status === "exited" ? process.lifecycle.exit_code : null,
      title: process.pty?.title ?? "",
      foregroundProcess: process.pty?.foreground_process ?? null,
      cols: process.pty?.cols ?? DEFAULT_COLS,
      rows: process.pty?.rows ?? DEFAULT_ROWS,
      openedBy: opened.get(process.id)?.openedBy ?? "person",
    });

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
        return response.process;
      });

    const list = (threadId: string, caller: Caller) =>
      Effect.gen(function* () {
        yield* reach(caller, threadId);
        const response = yield* daemon
          .requestIfRunning({ op: "list", mode: "pty" })
          .pipe(Effect.mapError(explain));
        if (response === undefined || response.type !== "processes") return [];
        return response.processes
          .filter((process) => process.group_id === threadId)
          .map(toTerminal);
      });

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
        const credential = byAgent
          ? yield* credentials
              .issue(Effect.map(workspace(input.threadId), (found) => found.agent))
              .pipe(Scope.provide(scope), Effect.orDie)
          : undefined;
        const shell = yield* options.shell;
        const created = yield* daemon
          .request(
            {
              op: "create_pty",
              program: shell,
              args: [],
              cwd: folder,
              env: {
                ...shellEnvironment(env),
                ...(credential === undefined
                  ? {}
                  : {
                      [THREAD_CREDENTIAL_ENV]: credential.token,
                      [THREAD_SOCKET_ENV]: credential.socket,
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
        opened.set(created.process.id, {
          openedBy: byAgent ? "agent" : "person",
          scope,
        });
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
        const terminal = opened.get(input.terminalId);
        opened.delete(input.terminalId);
        if (terminal !== undefined) yield* Scope.close(terminal.scope, Exit.void);
      });

    /** Writes as `attachmentId` when it controls the terminal, or else takes control for the write and hands it back. */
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
        const data = Buffer.from(input.data).toString("base64");
        if (input.attachmentId !== undefined) {
          return yield* daemon
            .request({
              op: "write",
              id: input.terminalId,
              attachment_id: input.attachmentId,
              data_base64: data,
            })
            .pipe(
              Effect.mapError((error) =>
                error.message.includes("is not the terminal controller")
                  ? new Command.Failure({
                      reason: `${input.attachmentId} does not control terminal ${input.terminalId}. Take control with terminal.control first.`,
                    })
                  : explain(error),
              ),
              Effect.asVoid,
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
                role: "observer",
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
        yield* ok({
          op: "control",
          id: input.terminalId,
          attachment_id: input.attachmentId,
          cols: input.cols,
          rows: input.rows,
        });
      });

    /** The thread's terminal `terminalId`, or its last one that runs. */
    const chosen = (threadId: string, terminalId: number | undefined, caller: Caller) =>
      terminalId !== undefined
        ? Effect.map(find(threadId, terminalId), toTerminal)
        : Effect.map(list(threadId, caller), (terminals) =>
            terminals.findLast((terminal) => terminal.status === "running"),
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
        return {
          terminal: toTerminal(response.process),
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
    ) =>
      Effect.gen(function* () {
        yield* reach(caller, input.threadId);
        const terminal =
          (yield* chosen(input.threadId, input.terminalId, caller)) ??
          (yield* open({ threadId: input.threadId }, caller));
        if (terminal.status !== "running") {
          return yield* fail(`Terminal ${terminal.terminalId}'s shell has exited.`);
        }
        const process = yield* find(input.threadId, terminal.terminalId);
        const shell = process.command[0] ?? "";
        const busy = process.pty?.foreground_process;
        if (busy && busy !== NodePath.basename(shell)) {
          return yield* fail(
            `Terminal ${terminal.terminalId} is running ${busy}. Wait for it to end, or read it with terminal.read.`,
          );
        }
        const nonce = NodeCrypto.randomBytes(8).toString("hex");
        const follow = Run.follower(nonce);
        const decoder = new TextDecoder();
        const finished = yield* Effect.scoped(
          Effect.gen(function* () {
            const attachmentId = `run-${nonce}`;
            const { events } = yield* daemon
              .subscribe(terminal.terminalId, {
                offset: process.output_tail,
                attachmentId,
                role: "observer",
              })
              .pipe(Effect.mapError(explain));
            yield* ok({
              op: "input",
              id: terminal.terminalId,
              attachment_id: attachmentId,
              cols: terminal.cols,
              rows: terminal.rows,
              data_base64: Buffer.from(Run.commandLine(shell, nonce, input.command)).toString(
                "base64",
              ),
            });
            return yield* events.pipe(
              Stream.mapEffect((event) =>
                event.type === "output"
                  ? Effect.succeed(follow.push(decoder.decode(event.data, { stream: true })))
                  : event.type === "exited"
                    ? fail(`Terminal ${terminal.terminalId}'s shell exited during the command.`)
                    : Effect.undefined,
              ),
              Stream.filter((result) => result !== undefined),
              Stream.runHead,
              Effect.mapError((error) =>
                error instanceof Command.Failure ? error : explain(error),
              ),
            );
          }),
        ).pipe(Effect.timeoutOption(Duration.seconds(input.timeoutSeconds ?? 30)));
        const result =
          finished._tag === "Some" && finished.value._tag === "Some"
            ? finished.value.value
            : undefined;
        if (result === undefined) {
          return {
            terminalId: terminal.terminalId,
            exitCode: null,
            timedOut: finished._tag === "None",
            ...follow.sofar(),
          };
        }
        return { terminalId: terminal.terminalId, timedOut: false, ...result };
      });

    /**
     * The terminal's output for one watcher: a redraw of the screen and what
     * follows it, or, resuming after an offset the daemon still holds, only
     * what came after it.
     */
    const watch = (
      input: { threadId: string; terminalId: number; attachmentId?: string | undefined },
      after: number | undefined,
      caller: Caller,
    ): Stream.Stream<{ sequence: number; item: Item }, Command.Failure> =>
      Stream.unwrap(
        Effect.gen(function* () {
          yield* reach(caller, input.threadId);
          const current = yield* find(input.threadId, input.terminalId);
          const attachmentId = input.attachmentId ?? `watch-${NodeCrypto.randomUUID()}`;
          const attach = (offset: number) =>
            daemon
              .subscribe(input.terminalId, { offset, attachmentId, role: "observer" })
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
          if (after !== undefined && after >= current.output_head && after <= current.output_tail) {
            const resumed = yield* attach(after);
            return Stream.concat(
              replayed(resumed.attached),
              live(resumed.attached.end_offset, resumed.events),
            );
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
      close,
      write,
      resize,
      control,
      read,
      run,
      watch,
      daemonPid: daemon.pid,
    };
  });
