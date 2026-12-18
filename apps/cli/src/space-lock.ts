import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { DatabaseSync } from "node:sqlite";

import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import { DEFAULT_SPACE } from "./home.ts";
import type { resolvePaths } from "./paths.ts";

export class SpaceLocked extends Schema.TaggedError<SpaceLocked>()("SpaceLocked", {
  space: Schema.String,
  reason: Schema.String,
}) {
  override get message() {
    return `Space "${this.space}" is busy: ${this.reason}`;
  }
}

export class SpaceNotFound extends Schema.TaggedError<SpaceNotFound>()("SpaceNotFound", {
  space: Schema.String,
  home: Schema.String,
}) {
  override get message() {
    return `Space "${this.space}" does not exist in ${this.home}. Create it first with \`un space create ${this.space}\` (or \`un run spaces.create --input '{"id":"${this.space}"}'\`).`;
  }
}

const inProcessLocks = new Map<string, Semaphore.Semaphore>();

const processGateFor = (lockFile: string) => {
  let gate = inProcessLocks.get(lockFile);
  if (gate === undefined) {
    gate = Semaphore.makeUnsafe(1);
    inProcessLocks.set(lockFile, gate);
  }
  return gate;
};

export const LOCK_BUSY = "another kernel or operation holds the lock.";

export const spaceLockPath = (home: string, space: string) =>
  NodePath.join(home, "spaces", ".locks", `space-${space}.lock.db`);

export const registryLockPath = (home: string) =>
  NodePath.join(home, "spaces", ".locks", "registry.lock.db");

export const userSettingsLockPath = (home: string) =>
  NodePath.join(home, "spaces", ".locks", "user-settings.lock.db");

export const spaceExists = (paths: ReturnType<typeof resolvePaths>) => {
  if (paths.space === DEFAULT_SPACE || NodeFS.existsSync(paths.spaceDir)) return true;
  try {
    const parsed = JSON.parse(NodeFS.readFileSync(paths.spacesRegistry, "utf8")) as {
      readonly spaces?: ReadonlyArray<{ readonly id?: unknown }>;
    };
    return parsed.spaces?.some((each) => each.id === paths.space) === true;
  } catch {
    return false;
  }
};

const tryAcquireExclusive = (lockFile: string): DatabaseSync | "busy" => {
  NodeFS.mkdirSync(NodePath.dirname(lockFile), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(lockFile);
  try {
    NodeFS.chmodSync(lockFile, 0o600);
  } catch {}
  try {
    db.exec("PRAGMA busy_timeout = 0;");
    db.exec("BEGIN EXCLUSIVE;");
    return db;
  } catch (error) {
    try {
      db.close();
    } catch {}
    if (error instanceof Error && error.message.includes("locked")) {
      return "busy";
    }
    throw error;
  }
};

/**
 * Runs `body` while holding an OS-backed exclusive SQLite file lock
 * (`BEGIN EXCLUSIVE`) on `lockFile`, with cooperative non-blocking retries up
 * to `waitMs` and an in-process semaphore so same-process callers never close a
 * second descriptor on the same inode.
 */
export const withExclusiveFileLock = <A, E, R>(
  lockFile: string,
  waitMs: number,
  body: Effect.Effect<A, E, R>,
): Effect.Effect<A, E | string, R> => {
  const gate = processGateFor(lockFile);
  return gate.withPermit(
    Effect.scoped(
      Effect.gen(function* () {
        const deadline = Date.now() + Math.max(0, Math.trunc(waitMs));
        yield* Effect.acquireRelease(
          Effect.gen(function* () {
            for (;;) {
              const attempt = yield* Effect.try({
                try: () => tryAcquireExclusive(lockFile),
                catch: (error) => (error instanceof Error ? error.message : String(error)),
              });
              if (attempt !== "busy") return attempt;
              const remaining = deadline - Date.now();
              if (remaining <= 0) {
                return yield* Effect.fail(LOCK_BUSY);
              }
              yield* Effect.sleep(`${Math.min(20, remaining)} millis`);
            }
          }),
          (db) =>
            Effect.sync(() => {
              try {
                db.exec("ROLLBACK;");
              } catch {}
              try {
                db.close();
              } catch {}
            }),
        );
        return yield* body;
      }),
    ),
  );
};

/**
 * Acquires an OS-backed exclusive SQLite file lock (`BEGIN EXCLUSIVE`) for
 * `space` and holds it until the owning scope closes. Because the OS kernel
 * owns the POSIX lock, crashes and `SIGKILL` release it automatically without
 * stale-lock reclamation races.
 */
export const acquireSpaceLock = (home: string, space: string, _socket?: string) => {
  const lockFile = spaceLockPath(home, space);
  const gate = processGateFor(lockFile);
  return Effect.acquireRelease(
    Effect.gen(function* () {
      yield* gate.take(1);
      return yield* Effect.try({
        try: () => {
          const attempt = tryAcquireExclusive(lockFile);
          if (attempt === "busy") {
            throw new Error("database is locked");
          }
          return attempt;
        },
        catch: (error) =>
          new SpaceLocked({
            space,
            reason:
              error instanceof Error && error.message.includes("locked")
                ? "another kernel or operation holds the space lock."
                : error instanceof Error
                  ? error.message
                  : String(error),
          }),
      }).pipe(Effect.onError(() => gate.release(1)));
    }),
    (db) =>
      Effect.sync(() => {
        try {
          db.exec("ROLLBACK;");
        } catch {}
        try {
          db.close();
        } catch {}
      }).pipe(Effect.andThen(gate.release(1))),
  );
};
