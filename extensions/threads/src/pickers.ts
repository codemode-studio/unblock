import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { type Caller, fenced } from "@unblock/contracts/caller";
import { ProjectId, TrimmedNonEmptyString } from "@unblock/orchestration-contracts";
import * as ThreadWorkspaces from "@unblock/orchestration/host/ThreadWorkspaces";
import * as ProjectStore from "@unblock/orchestration/orchestration-v2/ProjectStore";
import * as ThreadManagementService from "@unblock/orchestration/orchestration-v2/ThreadManagementService";
import { Command } from "@unblock/sdk";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { type Drive, insideAny, realFolder, realOrNothing } from "./commands.ts";
import * as Fence from "./fence.ts";

export const BRANCHES_MAX = 100;
export const BROWSE_MAX = 500;
export const RECENT_MAX = 20;

const Branches = Command.make("threads.branches", {
  title: "List a repository's branches",
  description: `The current branch of the Git repository a folder is in, its default branch, and up to ${BRANCHES_MAX} of its local and remote-tracking branches, the current and default ones first, then the most recently committed to. Pass one as baseBranch to threads.create. Work from a link sees only local branches.`,
  access: "write",
  expose: ["palette", "cli", "agent"],
  acceptsLinks: true,
  input: Schema.Struct({ folder: TrimmedNonEmptyString }),
  output: ThreadWorkspaces.Branches,
});

const Entry = Schema.Struct({
  name: Schema.String,
  path: Schema.String,
  isRepository: Schema.Boolean,
});

const Browse = Command.make("threads.browse", {
  title: "Browse folders",
  description: `The folders in path, or in the home folder when it is left out, up to ${BROWSE_MAX}, hidden ones last, each with whether it is a Git repository; a symbolic link to a folder is listed under its own path, except to work from a link. recent lists up to ${RECENT_MAX} project folders threads already work in, most recently used first. For choosing the folder of a new thread.`,
  access: "write",
  expose: ["palette", "cli", "agent"],
  acceptsLinks: true,
  input: Schema.Struct({ path: Schema.optional(TrimmedNonEmptyString) }),
  output: Schema.Struct({
    /** The real folder listed; null for work from a link that named none, which gets its folders. */
    path: Schema.NullOr(Schema.String),
    parent: Schema.NullOr(Schema.String),
    entries: Schema.Array(Entry),
    truncated: Schema.Boolean,
    recent: Schema.Array(
      Schema.Struct({
        projectId: ProjectId,
        title: Schema.String,
        path: Schema.String,
        isRepository: Schema.Boolean,
      }),
    ),
  }),
});

const explain = (error: { readonly message: string }) =>
  new Command.Failure({ reason: error.message });

const isRepository = (folder: string) =>
  NodeFS.promises.access(NodePath.join(folder, ".git")).then(
    () => true,
    () => false,
  );

const entryOf = async (folder: string) => ({
  name: NodePath.basename(folder) || folder,
  path: folder,
  isRepository: await isRepository(folder),
});

const byName = (left: string, right: string) =>
  left.localeCompare(right, undefined, { numeric: true });

const isFolder = async (entry: NodeFS.Dirent, folder: string, followLinks: boolean) =>
  entry.isDirectory() ||
  (followLinks &&
    entry.isSymbolicLink() &&
    (await NodeFS.promises.stat(NodePath.join(folder, entry.name)).then(
      (stats) => stats.isDirectory(),
      () => false,
    )));

const subfolders = (folder: string, followLinks: boolean) =>
  Effect.tryPromise(async () => {
    const found: Array<string> = [];
    for await (const entry of await NodeFS.promises.opendir(folder)) {
      if (await isFolder(entry, folder, followLinks)) found.push(entry.name);
      if (found.length > BROWSE_MAX) break;
    }
    const kept = found
      .toSorted(
        (left, right) =>
          Number(left.startsWith(".")) - Number(right.startsWith(".")) || byName(left, right),
      )
      .slice(0, BROWSE_MAX);
    return {
      entries: await Promise.all(kept.map((name) => entryOf(NodePath.join(folder, name)))),
      truncated: found.length > BROWSE_MAX,
    };
  }).pipe(Effect.orElseSucceed(() => ({ entries: [], truncated: false })));

export const register = Effect.fnUntraced(function* (
  { linkFolder, linkRepository }: Drive,
  linkFolders: Effect.Effect<ReadonlyArray<string>>,
) {
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const workspaces = yield* ThreadWorkspaces.ThreadWorkspaces;
  const projects = yield* ProjectStore.ProjectStoreV2;

  const recentFor = (caller: Caller, allowed: (folder: string) => boolean) =>
    Effect.gen(function* () {
      const shells = yield* threads.getShellSnapshot({ location: "active" }).pipe(
        Effect.map((snapshot) => snapshot.threads),
        Effect.orElseSucceed(() => []),
      );
      const lastUsed = new Map<string, number>();
      for (const shell of shells) {
        if (!Fence.sees(caller, shell)) continue;
        const at = DateTime.toEpochMillis(shell.updatedAt);
        lastUsed.set(shell.projectId, Math.max(at, lastUsed.get(shell.projectId) ?? 0));
      }
      const recent = (yield* projects.listShells().pipe(Effect.orElseSucceed(() => [])))
        .filter(
          (project) =>
            lastUsed.has(project.id) &&
            (project.archivedAt ?? null) === null &&
            allowed(project.workspaceRoot),
        )
        .toSorted((left, right) => (lastUsed.get(right.id) ?? 0) - (lastUsed.get(left.id) ?? 0))
        .slice(0, RECENT_MAX);
      return yield* Effect.promise(() =>
        Promise.all(
          recent.map(async (project) => ({
            projectId: project.id,
            title: project.title,
            path: project.workspaceRoot,
            isRepository: await isRepository(project.workspaceRoot),
          })),
        ),
      );
    });

  yield* Command.handle(Branches, ({ folder }, caller) =>
    Effect.gen(function* () {
      const real = fenced(caller) ? yield* linkRepository(folder) : yield* realFolder(folder);
      return yield* workspaces
        .branches(real, { remote: !fenced(caller), limit: BRANCHES_MAX })
        .pipe(Effect.mapError(explain));
    }),
  );

  yield* Command.handle(Browse, ({ path }, caller) =>
    Effect.gen(function* () {
      if (!fenced(caller)) {
        const real = yield* realFolder(path ?? NodeOS.homedir());
        const parent = NodePath.dirname(real);
        return {
          path: real,
          parent: parent === real ? null : parent,
          ...(yield* subfolders(real, true)),
          recent: yield* recentFor(caller, () => true),
        };
      }
      const listed = (yield* linkFolders).flatMap(realOrNothing);
      const allowed = (folder: string) => insideAny(folder, listed);
      const recent = yield* recentFor(caller, allowed);
      if (path === undefined) {
        const entries = yield* Effect.promise(() =>
          Promise.all([...new Set(listed)].toSorted(byName).map(entryOf)),
        );
        return { path: null, parent: null, entries, truncated: false, recent };
      }
      const real = yield* linkFolder(path);
      const parent = NodePath.dirname(real);
      return {
        path: real,
        parent: parent !== real && allowed(parent) ? parent : null,
        ...(yield* subfolders(real, false)),
        recent,
      };
    }),
  );
});
