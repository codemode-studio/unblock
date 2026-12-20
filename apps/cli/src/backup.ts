import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { DatabaseSync } from "node:sqlite";

import {
  THREAD_CREDENTIAL_ENV,
  THREAD_HOME_ENV,
  THREAD_SOCKET_ENV,
} from "@unblock/contracts/kernel";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { InvalidSpaceId, isSpaceId } from "./home.ts";
import { problemWith } from "./identity.ts";
import { resolvePaths } from "./paths.ts";
import { oneLine } from "./printable.ts";
import { acquireSpaceLock, registryLockPath, withExclusiveFileLock } from "./space-lock.ts";

const Manifest = Schema.Struct({
  version: Schema.Literal(1),
  space: Schema.String,
  createdAt: Schema.String,
  sha256: Schema.String,
});

class BackupFailed extends Schema.TaggedError<BackupFailed>()("BackupFailed", {
  message: Schema.String,
}) {}

const workflowIndex = "data/workflows/workflows.sqlite-shm";

const excluded = new Set([
  "identity",
  "access",
  "machines.json",
  "desktop-drafts.lock",
  "data.db-shm",
  "data/threads/worktrees",
  "data/threads/caches",
  "data/threads/userdata/logs",
  "data/threads/userdata/provider-processes",
  "data/threads/userdata/statev2.sqlite-shm",
]);

const exists = (path: string) => NodeFS.lstatSync(path, { throwIfNoEntry: false }) !== undefined;

const excludedFile = (relative: string, name = relative) =>
  excluded.has(relative) || name === "node_modules" || /^desktop[^/]*\.tmp$/.test(relative);

const copySpace = (source: string, target: string, restoring: boolean) => {
  const copy = (relative: string) => {
    const from = NodePath.join(source, relative);
    const to = NodePath.join(target, relative);
    const info = NodeFS.lstatSync(from);
    if (info.isDirectory()) {
      if (relative !== "") NodeFS.mkdirSync(to, { mode: 0o700 });
      for (const name of NodeFS.readdirSync(from)) {
        const child = NodePath.join(relative, name);
        if (!restoring && child === workflowIndex) continue;
        if (excludedFile(child, name)) {
          if (restoring) throw new Error("Unexpected files in the backup. Use a trusted backup.");
          continue;
        }
        copy(child);
      }
    } else if (info.isFile() && relative !== "") {
      NodeFS.copyFileSync(from, to, NodeFS.constants.COPYFILE_EXCL);
      NodeFS.chmodSync(to, info.mode & 0o100 ? 0o700 : 0o600);
    } else {
      throw new Error(`Cannot copy ${from}. Only regular files and directories are supported.`);
    }
  };
  copy("");
};

const checksum = (root: string, space: string) => {
  const hash = NodeCrypto.createHash("sha256").update(JSON.stringify(space));
  const buffer = Buffer.allocUnsafe(256 * 1024);
  const visit = (relative: string) => {
    const path = NodePath.join(root, relative);
    const info = NodeFS.lstatSync(path);
    if (info.isDirectory()) {
      hash.update(JSON.stringify([relative, "directory"]));
      for (const name of NodeFS.readdirSync(path).toSorted()) visit(NodePath.join(relative, name));
      return;
    }
    hash.update(JSON.stringify([relative, info.mode & 0o100, info.size]));
    const fd = NodeFS.openSync(path, "r");
    try {
      for (;;) {
        const count = NodeFS.readSync(fd, buffer);
        if (count === 0) break;
        hash.update(buffer.subarray(0, count));
      }
    } finally {
      NodeFS.closeSync(fd);
    }
  };
  visit("");
  return hash.digest("hex");
};

const checkDatabases = (root: string) => {
  for (const file of [
    "data.db",
    "data/threads/userdata/statev2.sqlite",
    "data/workflows/workflows.sqlite",
  ]) {
    const path = NodePath.join(root, file);
    if (file !== "data.db" && !exists(path)) continue;
    try {
      if (!NodeFS.lstatSync(path).isFile()) throw new Error();
      const db = new DatabaseSync(path);
      try {
        db.exec("PRAGMA trusted_schema = OFF");
        if (
          db.prepare("PRAGMA integrity_check").get()?.integrity_check !== "ok" ||
          !db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' LIMIT 1").get()
        ) {
          throw new Error();
        }
        db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
      } finally {
        db.close();
      }
    } catch {
      throw new Error(`Cannot verify ${file}. Check the space or use a different backup.`);
    }
  }
};

const readManifest = (directory: string) => {
  const folderInfo = NodeFS.lstatSync(directory, { throwIfNoEntry: false });
  if (folderInfo === undefined) {
    throw new Error(`Backup directory ${directory} does not exist.`);
  }
  const problem = problemWith(folderInfo, "folder");
  if (problem) throw new Error(`The backup ${problem}. Use a private backup folder (mode 700).`);
  const file = NodePath.join(directory, "manifest.json");
  const info = NodeFS.lstatSync(file, { throwIfNoEntry: false });
  if (info?.isFile() && info.size < 4096) {
    const result = Schema.decodeUnknownOption(Schema.fromJsonString(Manifest))(
      NodeFS.readFileSync(file, "utf8"),
    );
    if (Option.isSome(result) && isSpaceId(result.value.space)) return result.value;
  }
  throw new Error("Missing, invalid or unsupported backup manifest. Use a version 1 backup.");
};

type Paths = ReturnType<typeof resolvePaths>;

const checkSpaceExists = (paths: Paths) => {
  if (!NodeFS.lstatSync(paths.spaceDir, { throwIfNoEntry: false })?.isDirectory()) {
    throw new Error(`Space "${paths.space}" does not exist at ${paths.spaceDir}.`);
  }
};

const checkRestoreSource = (directory: string, space: string) => {
  const manifest = readManifest(directory);
  if (manifest.space !== space) {
    throw new Error(
      `This backup belongs to space "${manifest.space}". Use --space ${manifest.space}.`,
    );
  }
  const payload = NodePath.join(directory, "space");
  if (!NodeFS.lstatSync(payload, { throwIfNoEntry: false })?.isDirectory()) {
    throw new Error("Missing space data in the backup. Use a complete backup.");
  }
  if (NodeFS.readdirSync(payload).some((name) => excludedFile(name))) {
    throw new Error("Unexpected files in the backup. Use a trusted backup.");
  }
  return { manifest, payload };
};

const transfer = (
  directory: string,
  paths: Paths,
  restore: ReturnType<typeof checkRestoreSource> | undefined,
) => {
  const restoring = restore !== undefined;
  const target = restoring ? paths.spaceDir : directory;
  const parent = NodeFS.realpathSync(NodePath.dirname(target));
  const spaces = NodeFS.realpathSync(NodePath.dirname(paths.spaceDir));
  if (!restoring && (parent === spaces || parent.startsWith(spaces + NodePath.sep))) {
    throw new Error("Choose a backup directory outside the spaces folder.");
  }
  if (exists(target)) {
    throw new Error(
      `${target} already exists. ${restoring ? "Restore into a fresh UNBLOCK_HOME." : "Choose a new backup directory."}`,
    );
  }
  const stage = NodeFS.mkdtempSync(NodePath.join(parent, ".un-stage-"));
  try {
    if (restoring) {
      const { manifest, payload } = restore;
      copySpace(payload, stage, true);
      if (checksum(stage, paths.space) !== manifest.sha256) {
        throw new Error("Backup checksum mismatch. Use an intact backup.");
      }
      NodeFS.rmSync(NodePath.join(stage, workflowIndex), { force: true });
      checkDatabases(stage);
    } else {
      const payload = NodePath.join(stage, "space");
      NodeFS.mkdirSync(payload, { mode: 0o700 });
      copySpace(paths.spaceDir, payload, false);
      checkDatabases(payload);
      const manifest = {
        version: 1,
        space: paths.space,
        createdAt: new Date().toISOString(),
        sha256: checksum(payload, paths.space),
      } satisfies typeof Manifest.Type;
      NodeFS.writeFileSync(NodePath.join(stage, "manifest.json"), JSON.stringify(manifest) + "\n", {
        mode: 0o600,
      });
    }
    NodeFS.renameSync(stage, target);
  } catch (error) {
    NodeFS.rmSync(stage, { recursive: true, force: true });
    throw error;
  }
};

export const run = (action: "backup" | "restore", directory: string, space?: string) =>
  Effect.gen(function* () {
    const paths = resolvePaths(space);
    if (!isSpaceId(paths.space)) return yield* new InvalidSpaceId({ space: paths.space });
    if (
      process.env.UNBLOCK_MACHINE ||
      [THREAD_CREDENTIAL_ENV, THREAD_HOME_ENV, THREAD_SOCKET_ENV].some((name) => process.env[name])
    ) {
      return yield* new BackupFailed({
        message:
          "Run this command from a local shell outside a thread, with UNBLOCK_MACHINE unset.",
      });
    }
    const folder = NodePath.resolve(directory);
    const restore = yield* Effect.try({
      try: () => {
        if (action === "restore") return checkRestoreSource(folder, paths.space);
        checkSpaceExists(paths);
        return undefined;
      },
      catch: (error) =>
        new BackupFailed({
          message: oneLine(error instanceof Error ? error.message : String(error)),
        }),
    });
    yield* acquireSpaceLock(paths.home, paths.space).pipe(
      Effect.mapError(
        (error) =>
          new BackupFailed({
            message: `${error.message} Stop the kernel with \`un stop --space ${paths.space}\` and try again.`,
          }),
      ),
    );
    const work = Effect.try({
      try: () => transfer(folder, paths, restore),
      catch: (error) =>
        new BackupFailed({
          message: oneLine(error instanceof Error ? error.message : String(error)),
        }),
    });
    if (action === "restore") {
      yield* withExclusiveFileLock(registryLockPath(paths.home), 3_000, work).pipe(
        Effect.mapError((error) =>
          typeof error === "string"
            ? new BackupFailed({ message: `Cannot lock the spaces registry. ${error} Try again.` })
            : error,
        ),
      );
    } else {
      yield* work;
    }
    yield* Console.log(
      JSON.stringify({
        action,
        space: paths.space,
        directory: folder,
        excluded: ["userSettings", "userSecrets"],
        notice:
          action === "backup"
            ? "Space secrets are unencrypted. Home-wide settings and secrets are excluded."
            : "Home-wide settings and secrets are unchanged. When memory folders move, bots start new chats. Previous threads remain in the database.",
      }),
    );
  }).pipe(Effect.scoped);
