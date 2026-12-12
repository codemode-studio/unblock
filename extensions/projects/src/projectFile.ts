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

/** `.un/project.json` in `root`, or null when there is none. */
export const read = (root: string) =>
  Effect.promise(async (): Promise<ProjectFile | null> => {
    const path = NodePath.join(root, PROJECT_FILE);
    const contents = await NodeFS.promises
      .readFile(path, "utf8")
      .catch((error: NodeJS.ErrnoException) => (error.code === "ENOENT" ? null : error));
    if (contents === null) return null;
    const empty = { path, setup: [], settle: [], ignoreRepositories: [] };
    if (contents instanceof Error)
      return { ...empty, error: `It could not be read: ${contents.message}` };
    const file = parseUnblockProjectFile(contents);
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
