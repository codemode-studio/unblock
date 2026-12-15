import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { DatabaseSync } from "node:sqlite";

import * as Effect from "effect/Effect";
import * as Semaphore from "effect/Semaphore";

const inProcessLocks = new Map<string, Semaphore.Semaphore>();

const processGateFor = (lockFile: string) => {
  let gate = inProcessLocks.get(lockFile);
  if (gate === undefined) {
    gate = Semaphore.makeUnsafe(1);
    inProcessLocks.set(lockFile, gate);
  }
  return gate;
};

export const locksDir = (home: string) => NodePath.join(home, "spaces", ".locks");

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
 * (`BEGIN EXCLUSIVE`) on `lockFile`, combined with an in-process semaphore so
 * same-process callers never close a second descriptor on the same inode.
 * Uses `busy_timeout = 0` with cooperative retries so waiting never blocks the
 * Node event loop. Crashes and `SIGKILL` release the OS lock automatically.
 */
export const withFileLock = <A, E, R>(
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
                return yield* Effect.fail("another process holds the lock.");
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
