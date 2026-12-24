import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { DatabaseSync } from "node:sqlite";

export const spaceLockPath = (home: string, space: string) =>
  NodePath.join(home, "spaces", ".locks", `space-${space}.lock.db`);

/** Held while a kernel is being started for the desktop, which waits for whoever has it. */
export const launchLockPath = (home: string, space: string) =>
  NodePath.join(home, "spaces", ".locks", `launch-${space}.lock.db`);

/** Takes the exclusive SQLite lock on `lockFile`, which the system drops when this process ends. */
export const tryAcquireExclusive = (lockFile: string): DatabaseSync | "busy" => {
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
