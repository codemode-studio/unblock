import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { PROJECT_TRACKED_FOLDERS_MAX } from "@unblock/orchestration-contracts";
import { parseUnblockProjectFile } from "@unblock/orchestration-shared/unblockProjectFile";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export const PROJECT_FILE = NodePath.join(".un", "project.json");

const Script = Schema.Struct({ name: Schema.String, command: Schema.String });

/** What the repository asks of Unblock in its checked-in `.un/project.json`. Unblock never writes it. */
export const ProjectFile = Schema.Struct({
  path: Schema.String,
  /** Why the file was not read; the other fields are then empty. */
  error: Schema.optional(Schema.String),
  setup: Schema.Array(Script),
  settle: Schema.Array(Script),
  ignoreRepositories: Schema.Array(Schema.String),
  worktreeLayout: Schema.optional(
    Schema.Struct({ create: Schema.String, remove: Schema.optional(Schema.String) }),
  ),
});
export type ProjectFile = typeof ProjectFile.Type;

export const Repository = Schema.Struct({ name: Schema.String, path: Schema.String });

const MAX_BYTES = 256 * 1024;
const TOO_LARGE = `It is larger than ${MAX_BYTES / 1024} KiB.`;

/** The file's text, why it is not read, or null when there is none. */
const contentsOf = async (path: string) => {
  const stat = await NodeFS.promises.lstat(path).catch(() => null);
  if (stat === null) return null;
  if (!stat.isFile()) return { error: "It is not a regular file." };
  if (stat.size > MAX_BYTES) return { error: TOO_LARGE };
  try {
    const handle = await NodeFS.promises.open(
      path,
      NodeFS.constants.O_RDONLY | NodeFS.constants.O_NOFOLLOW | NodeFS.constants.O_NONBLOCK,
    );
    try {
      const buffer = Buffer.alloc(MAX_BYTES + 1);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
      return bytesRead > MAX_BYTES
        ? { error: TOO_LARGE }
        : { text: buffer.subarray(0, bytesRead).toString("utf8") };
    } finally {
      await handle.close();
    }
  } catch (error) {
    return { error: `It could not be read: ${(error as Error).message}` };
  }
};

/** `.un/project.json` in `root`, or null when there is none. */
export const read = (root: string) =>
  Effect.promise(async (): Promise<ProjectFile | null> => {
    const path = NodePath.join(root, PROJECT_FILE);
    const contents = await contentsOf(path);
    if (contents === null) return null;
    const empty = { path, setup: [], settle: [], ignoreRepositories: [] };
    if ("error" in contents) return { ...empty, error: contents.error };
    const file = parseUnblockProjectFile(contents.text);
    if (file === null) return { ...empty, error: "It is not a valid project file." };
    const scripts = file.scripts ?? [];
    return {
      path,
      setup: scripts.flatMap((script) =>
        script.runOnWorktreeCreate === true ? [{ name: script.name, command: script.command }] : [],
      ),
      settle: scripts.flatMap((script) =>
        script.runOnSettle === true ? [{ name: script.name, command: script.command }] : [],
      ),
      ignoreRepositories: file.ignoreRepositories ?? [],
      ...(file.worktreeLayout === undefined ? {} : { worktreeLayout: file.worktreeLayout }),
    };
  });

/** The Git repositories directly inside `root`, by name, leaving out those `ignored` names. */
export const repositoriesIn = (root: string, ignored: ReadonlyArray<string>) =>
  Effect.promise(async () => {
    const skip = new Set(ignored.map((entry) => NodePath.normalize(entry).replace(/[\\/]+$/, "")));
    const entries = await NodeFS.promises.readdir(root, { withFileTypes: true }).catch(() => []);
    const found = await Promise.all(
      entries
        .filter((entry) => entry.isDirectory() && entry.name !== ".git" && !skip.has(entry.name))
        .map(async (entry) => {
          const path = NodePath.join(root, entry.name);
          const isRepository = await NodeFS.promises.access(NodePath.join(path, ".git")).then(
            () => true,
            () => false,
          );
          return isRepository ? [{ name: entry.name, path }] : [];
        }),
    );
    return found
      .flat()
      .toSorted((a, b) => a.name.localeCompare(b.name))
      .slice(0, PROJECT_TRACKED_FOLDERS_MAX);
  });
