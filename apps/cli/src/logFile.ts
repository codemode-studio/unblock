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

/**
 * Appends each entry to `file` as one logfmt line. Once the file passes
 * `LOG_CAP_BYTES` it is copied to `<file>.1` and emptied in place, so the
 * kernel's stdout and stderr, opened on the same file to append, follow it.
 */
export const fileLogger = (file: string) =>
  Effect.acquireRelease(
    Effect.sync(() => NodeFS.openSync(file, "a", 0o600)),
    (fd) => Effect.sync(() => NodeFS.closeSync(fd)),
  ).pipe(
    Effect.map((fd) =>
      Logger.map(Logger.formatLogFmt, (line) => {
        NodeFS.writeSync(fd, `${line}\n`);
        if (NodeFS.fstatSync(fd).size > LOG_CAP_BYTES) {
          NodeFS.copyFileSync(file, `${file}.1`);
          NodeFS.ftruncateSync(fd, 0);
        }
      }),
    ),
  );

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
