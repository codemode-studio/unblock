import * as NodeFS from "node:fs";

import * as Effect from "effect/Effect";
import * as Logger from "effect/Logger";
import type * as LogLevel from "effect/LogLevel";
import * as Schema from "effect/Schema";

export const LEVELS = ["error", "warn", "info", "debug"] as const;
export type Level = (typeof LEVELS)[number];

const effectLevel: Record<Level, LogLevel.LogLevel> = {
  error: "Error",
  warn: "Warn",
  info: "Info",
  debug: "Debug",
};

export const toLogLevel = (level: Level) => effectLevel[level];

/** How large the log grows before it moves to `<log>.1`, replacing the one there. */
export const LOG_CAP_BYTES = 5 * 1024 * 1024;

export class LogLevelInvalid extends Schema.TaggedError<LogLevelInvalid>()("LogLevelInvalid", {
  given: Schema.String,
}) {
  override get message() {
    return `UNBLOCK_LOG_LEVEL is ${JSON.stringify(this.given)}; use one of ${LEVELS.join(", ")}.`;
  }
}

const isLevel = (value: string): value is Level =>
  (LEVELS as ReadonlyArray<string>).includes(value);

/** `--log-level` when given, else `UNBLOCK_LOG_LEVEL`, else info. */
export const chosenLevel = (flag: Level | undefined) =>
  Effect.suspend(() => {
    if (flag !== undefined) return Effect.succeed(flag);
    const fromEnv = process.env.UNBLOCK_LOG_LEVEL;
    if (fromEnv === undefined || fromEnv === "") return Effect.succeed<Level>("info");
    const lowered = fromEnv.toLowerCase();
    return isLevel(lowered)
      ? Effect.succeed(lowered)
      : Effect.fail(new LogLevelInvalid({ given: fromEnv }));
  });

const BATCH_BYTES = 64 * 1024;

const openWriter = (file: string) => {
  const fd = NodeFS.openSync(file, "a", 0o600);
  let waiting: Array<string> = [];
  let head = 0;
  let unconfirmed: Buffer | undefined;
  let busy = false;
  let open = true;
  let closed: PromiseWithResolvers<void> | undefined;

  const writeRest = () => {
    const rest = Buffer.concat([
      unconfirmed ?? Buffer.alloc(0),
      Buffer.from(waiting.slice(head).join("")),
    ]);
    waiting = [];
    head = 0;
    unconfirmed = undefined;
    if (rest.length > 0) NodeFS.writeSync(fd, rest);
  };
  process.on("exit", writeRest);

  const finish = () => {
    process.off("exit", writeRest);
    NodeFS.closeSync(fd);
    closed?.resolve();
  };

  const rotateThenNext = () =>
    NodeFS.fstat(fd, (statError, stats) => {
      if (statError !== null || stats.size <= LOG_CAP_BYTES) return next();
      NodeFS.copyFile(file, `${file}.1`, () => NodeFS.ftruncate(fd, 0, next));
    });

  const writeFrom = (batch: Buffer, offset: number) =>
    NodeFS.write(fd, batch, offset, batch.length - offset, null, (error, written) => {
      if (error === null && offset + written < batch.length) {
        return writeFrom(batch, offset + written);
      }
      unconfirmed = undefined;
      rotateThenNext();
    });

  const next = () => {
    if (head === waiting.length) {
      waiting = [];
      head = 0;
      busy = false;
      if (!open) finish();
      return;
    }
    busy = true;
    const start = head;
    let length = 0;
    while (head < waiting.length && length < BATCH_BYTES) length += waiting[head++]?.length ?? 0;
    const batch = Buffer.from(waiting.slice(start, head).join(""));
    if (head > 4096) {
      waiting = waiting.slice(head);
      head = 0;
    }
    unconfirmed = batch;
    writeFrom(batch, 0);
  };

  return {
    write: (line: string) => {
      if (!open) return;
      waiting.push(`${line}\n`);
      if (!busy) next();
    },
    close: () => {
      open = false;
      if (busy) {
        closed = Promise.withResolvers<void>();
        return closed.promise;
      }
      finish();
      return Promise.resolve();
    },
  };
};

/**
 * Appends each entry to `file` as one logfmt line without blocking the kernel's thread: one
 * write of up to `BATCH_BYTES` is in flight at a time, and the lines logged meanwhile go out
 * together in the next ones. Once the file passes `LOG_CAP_BYTES` it is copied to `<file>.1` and emptied in place, so the
 * kernel's stdout and stderr, opened on the same file to append, follow it. Closing waits for
 * every line to be written. A process that exits without closing it writes what is left
 * synchronously as it exits, the batch in flight included, which may then appear twice.
 */
export const fileLogger = (file: string) =>
  Effect.acquireRelease(
    Effect.sync(() => openWriter(file)),
    (writer) => Effect.promise(writer.close),
  ).pipe(Effect.map((writer) => Logger.map(Logger.formatLogFmt, writer.write)));

const LEVEL_OF_LINE = /(?:^|\s)level=([A-Z]+)/;

const rankOfLine: Record<string, number> = {
  FATAL: 0,
  ERROR: 0,
  WARN: 1,
  INFO: 2,
  DEBUG: 3,
  TRACE: 4,
};

/** Whether a log line is at `level` or more severe. A line without a level, such as a crash's output, always is. */
export const atLeast = (level: Level) => (line: string) => {
  const found = LEVEL_OF_LINE.exec(line)?.[1];
  const rank = found === undefined ? undefined : rankOfLine[found];
  return rank === undefined || rank <= LEVELS.indexOf(level);
};
