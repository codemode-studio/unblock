import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import {
  ModelSelection,
  NonNegativeInt,
  PROJECT_TRACKED_FOLDERS_MAX,
  ProjectAddedFolders,
  ProjectFaviconPath,
  ProjectIconOverride,
  ProjectId,
  ProjectScript,
  RepositoryIdentity,
  ThreadEnvMode,
  ThreadId,
  TrimmedNonEmptyString,
} from "@unblock/orchestration-contracts";
import { type Caller, fenced, localPerson } from "@unblock/contracts/caller";
import * as Folders from "@unblock/extension-git/folders";
import {
  Calls,
  Command,
  Extension,
  ExtensionPoint,
  KernelHome,
  Registry,
  Setting,
} from "@unblock/sdk";
import * as Effect from "effect/Effect";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as Apps from "./apps.ts";
import * as Files from "./files.ts";
import * as ProjectFile from "./project-file.ts";
import * as Shared from "./shared.ts";
import * as Store from "./store.ts";

/** The agents `threads` lists, of which only the ids matter here. */
const AgentPoint = ExtensionPoint.make<{ readonly id: string }, never>("threads/provider");

const Folder = TrimmedNonEmptyString.annotate({ description: "An absolute path." });

const ListedProject = Schema.Struct({
  ...Store.Project.fields,
  automaticIconPath: Schema.optionalKey(Schema.NullOr(Schema.String)).annotate({
    description:
      "The icon image found in the project's folder, relative to it, for a project without a chosen one.",
  }),
});

const List = Command.make("projects.list", {
  title: "List projects",
  description:
    "The projects threads work in, pinned ones first. threads.shell streams them and each change.",
  access: "read",
  expose: ["palette", "cli", "link"],
  acceptsAutomations: true,
  input: Schema.Struct({}),
  output: Schema.Struct({ projects: Schema.Array(ListedProject) }),
});

const Get = Command.make("projects.get", {
  title: "Show a project",
  description:
    "A project with its repository identity, the repositories one folder down, and what its checked-in .un/project.json asks for. Unblock does not run those commands.",
  access: "read",
  expose: ["palette", "cli", "link"],
  input: Schema.Struct({ projectId: ProjectId }),
  output: Schema.Struct({
    project: Store.Project,
    threadCount: Schema.Int,
    checkouts: Schema.Array(
      Schema.Struct({ path: Schema.String, branch: Schema.optional(Schema.String) }),
    ),
    repository: Schema.NullOr(RepositoryIdentity),
    repositories: Schema.Array(ProjectFile.Repository),
    projectFile: Schema.NullOr(ProjectFile.ProjectFile),
  }),
});

const Add = Command.make("projects.add", {
  title: "Add a folder as a project",
  description:
    "Makes an existing folder a project, or answers with the project it already is. Threads started in it belong to it.",
  access: "write",
  expose: ["cli"],
  input: Schema.Struct({
    folder: Folder,
    title: Schema.optional(TrimmedNonEmptyString),
    repository: Schema.optional(
      Schema.String.annotate({
        description:
          "Takes up what other computers share for this repository, named as in the key of one of sync.status's offers, such as github.com/donnes/unblock. The folder must be a checkout of it.",
      }),
    ),
  }),
  output: Schema.Struct({ project: Store.Project }),
});

const Create = Command.make("projects.create", {
  title: "Create a project",
  description:
    "Makes a new folder, a Git repository in it with one empty commit, and a project of it. The folder must not exist yet, or be empty.",
  access: "write",
  expose: ["cli"],
  input: Schema.Struct({ folder: Folder, title: Schema.optional(TrimmedNonEmptyString) }),
  output: Schema.Struct({
    project: Store.Project,
    commitError: Schema.optional(Schema.String),
  }),
});

const Update = Command.make("projects.update", {
  title: "Change a project",
  description:
    "Changes a project's title, icon, default model, where new threads work (local folder or worktree), added folders, scripts or pin. What is left out stays as it is.",
  access: "write",
  expose: ["cli", "link"],
  input: Schema.Struct({
    projectId: ProjectId,
    title: Schema.optionalKey(TrimmedNonEmptyString),
    faviconPath: Schema.optionalKey(Schema.NullOr(ProjectFaviconPath)),
    projectIcon: Schema.optionalKey(Schema.NullOr(ProjectIconOverride)),
    defaultModelSelection: Schema.optionalKey(Schema.NullOr(ModelSelection)),
    defaultThreadEnvMode: Schema.optionalKey(Schema.NullOr(ThreadEnvMode)),
    addedFolders: Schema.optionalKey(ProjectAddedFolders),
    scripts: Schema.optionalKey(Schema.Array(ProjectScript)),
    pinned: Schema.optionalKey(Schema.Boolean),
  }),
  output: Schema.Struct({ project: Store.Project }),
});

const CheckRemove = Command.make("projects.checkRemove", {
  title: "Check a project before removal",
  description: "The threads whose unsaved work projects.remove would lose with deleteThreads.",
  access: "read",
  expose: ["cli", "link"],
  input: Schema.Struct({ projectId: ProjectId }),
  output: Schema.Struct({
    losses: Schema.Array(
      Schema.Struct({ threadId: ThreadId, title: Schema.String, reason: Schema.String }),
    ),
  }),
});

const Remove = Command.make("projects.remove", {
  title: "Remove a project",
  description:
    "Forgets a project; its folder is never touched. deleteThreads deletes its threads first, as threads.delete does. Losing the work projects.checkRemove lists needs discardChanges.",
  access: "destructive",
  expose: ["cli", "link"],
  input: Schema.Struct({
    projectId: ProjectId,
    deleteThreads: Schema.optional(Schema.Boolean),
    discardChanges: Schema.optional(Schema.Boolean),
  }),
  output: Schema.Struct({
    removed: Schema.Boolean,
    threadsDeleted: Schema.optional(Schema.Int),
  }),
});

const Cwd = TrimmedNonEmptyString.annotate({
  description:
    "A project's folder or a thread's worktree, or a folder inside one, as an absolute path.",
});
const RelativePath = Schema.NonEmptyString.check(Schema.isMaxLength(4096)).annotate({
  description: "A path relative to cwd.",
});
const Entries = Schema.Struct({
  entries: Schema.Array(Files.Entry),
  truncated: Schema.Boolean,
  nextCursor: Schema.optional(Schema.String),
});
const PageCursor = Schema.optional(
  Schema.String.annotate({ description: "nextCursor of the last page." }),
);

const ListEntries = Command.make("projects.listEntries", {
  title: "List a folder's files",
  description: `The files and folders in cwd, or in directoryPath inside it, folders first, ${Files.LIST_MAX_ENTRIES} to a page, each marked ignored when Git ignores it.`,
  access: "read",
  expose: ["palette", "cli", "agent"],
  acceptsLinks: true,
  input: Schema.Struct({
    cwd: Cwd,
    directoryPath: Schema.optional(RelativePath),
    cursor: PageCursor,
  }),
  output: Entries,
});

const SearchEntries = Command.make("projects.searchEntries", {
  title: "Find files",
  description: `The files and folders in cwd whose path best matches query, best first, limit to a page (default 50, up to ${Files.SEARCH_MAX_LIMIT}). Files Git ignores are left out, and the first ${Files.INDEX_MAX_ENTRIES} entries are searched.`,
  access: "read",
  expose: ["palette", "cli", "agent"],
  acceptsLinks: true,
  input: Schema.Struct({
    cwd: Cwd,
    query: Schema.String.check(Schema.isMaxLength(256)),
    limit: Schema.optional(
      Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: Files.SEARCH_MAX_LIMIT })),
    ),
    kind: Schema.optional(Files.EntryKind),
    cursor: PageCursor,
  }),
  output: Entries,
});

const ReadFile = Command.make("projects.readFile", {
  title: "Read a file",
  description: `A file's text, ${Files.READ_MAX_BYTES / 1024 / 1024} MiB from byte offset on, with nextOffset when there is more; a modifiedAt unlike the last part's means the file changed. A binary file gives only its size, with binary true.`,
  access: "read",
  expose: ["palette", "cli", "agent"],
  acceptsLinks: true,
  input: Schema.Struct({
    cwd: Cwd,
    relativePath: RelativePath,
    offset: Schema.optional(NonNegativeInt),
  }),
  output: Schema.Struct({
    relativePath: Schema.String,
    byteLength: Schema.Number,
    modifiedAt: Schema.Number,
    binary: Schema.Boolean,
    truncated: Schema.Boolean,
    nextOffset: Schema.optional(NonNegativeInt),
    contents: Schema.optional(Schema.String),
  }),
});

const WriteFile = Command.make("projects.writeFile", {
  title: "Write a file",
  description: "Replaces a file's text, or makes the file and the folders on the way.",
  access: "write",
  expose: ["palette", "cli"],
  input: Schema.Struct({ cwd: Cwd, relativePath: RelativePath, contents: Schema.String }),
  output: Schema.Struct({ relativePath: Schema.String }),
});

const ListApps = Command.make("projects.apps", {
  title: "List the apps that open folders",
  description: "The file manager and editors on this machine, and the one used last.",
  access: "read",
  expose: ["cli"],
  input: Schema.Struct({}),
  output: Apps.Listing,
});

const OpenIn = Command.make("projects.openIn", {
  title: "Open a folder in an app",
  description: "Opens cwd in an app from projects.apps, or in the one used last.",
  access: "write",
  expose: ["cli"],
  input: Schema.Struct({ cwd: Cwd, app: Schema.optional(Schema.String) }),
  output: Schema.Struct({ app: Schema.String }),
});

const DeleteCheck = Schema.Union([
  Schema.Struct({ allowed: Schema.Literal(true) }),
  Schema.Struct({ allowed: Schema.Literal(false), reason: Schema.String }),
]);

const refuse = (reason: string) => Effect.fail(new Command.Failure({ reason }));

const explain = (error: { readonly message: string }) =>
  new Command.Failure({ reason: error.message });

const store = Effect.gen(function* () {
  const [first] = yield* ExtensionPoint.contributions(Store.point);
  if (first === undefined) {
    return yield* refuse(
      "Projects are kept by the threads extension, which is not running. Turn it on, then try again.",
    );
  }
  return first.implementation;
});

const shellOf = (projectId: ProjectId) =>
  Effect.gen(function* () {
    const project = yield* (yield* store).get(projectId).pipe(Effect.mapError(explain));
    return project ?? (yield* refuse(`There is no project ${projectId}.`));
  });

/** The folder as one real, absolute directory, so every spelling of it is one project. */
const realFolder = (folder: string) =>
  NodePath.isAbsolute(folder)
    ? Effect.promise(() =>
        NodeFS.promises.realpath(folder).then(
          async (real) => ((await NodeFS.promises.stat(real)).isDirectory() ? real : "file"),
          () => null,
        ),
      ).pipe(
        Effect.flatMap((real) =>
          real === null
            ? refuse(`There is no folder at ${folder}.`)
            : real === "file"
              ? refuse(`${folder} is a file, not a folder.`)
              : Effect.succeed(real),
        ),
      )
    : refuse(`Give the folder as an absolute path, not ${folder}.`);

const GIT_LIMIT = "15 seconds";

/** What git said when `args` failed, null when it succeeded, or `waited` when it ran past GIT_LIMIT. */
const git = (cwd: string, args: ReadonlyArray<string>, waited: string) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const handle = yield* spawner.spawn(
      ChildProcess.make("git", args, { cwd, stdin: "ignore", stdout: "ignore" }),
    );
    const [stderr, exitCode] = yield* Effect.all(
      [handle.stderr.pipe(Stream.decodeText(), Stream.mkString), handle.exitCode],
      { concurrency: "unbounded" },
    );
    return exitCode === 0 ? null : stderr.trim() || `git ${args[0]} exited with code ${exitCode}.`;
  }).pipe(
    Effect.scoped,
    Effect.catch((error) => Effect.succeed(`git ${args[0]} could not run: ${error.message}`)),
    Effect.timeoutOrElse({ duration: GIT_LIMIT, orElse: () => Effect.succeed(waited) }),
  );

/** Makes `folder`, or takes it when it is an empty folder, under a parent that exists. */
/** Keeps a caller below full access from making Unblock's own folders a project; an extension adds its own. */
const outsidePrivate = (folder: string, caller: Caller) =>
  Effect.gen(function* () {
    if (caller.level === "full-access" || caller.extension !== undefined) return;
    if ((yield* store).folders.isPrivate?.(folder) === true) return yield* refuse(Folders.PRIVATE);
  });

const newFolder = (folder: string) =>
  Effect.gen(function* () {
    if (!NodePath.isAbsolute(folder)) {
      return yield* refuse(`Give the folder as an absolute path, not ${folder}.`);
    }
    const parent = yield* realFolder(NodePath.dirname(NodePath.resolve(folder)));
    const target = NodePath.join(parent, NodePath.basename(NodePath.resolve(folder)));
    const made = yield* Effect.promise(() =>
      NodeFS.promises.mkdir(target).then(
        () => "made" as const,
        async (error: NodeJS.ErrnoException) => {
          if (error.code !== "EEXIST") return error.message;
          const stat = await NodeFS.promises.lstat(target);
          if (!stat.isDirectory()) return `${folder} already exists and is not a folder.`;
          return (await NodeFS.promises.readdir(target)).length === 0
            ? ("empty" as const)
            : `${folder} already exists and is not empty. Add it with projects.add instead.`;
        },
      ),
    );
    return made === "made" || made === "empty" ? target : yield* refuse(made);
  });

const heldMessage = (caller: Caller, cwd: string, use: Folders.Use) =>
  caller.thread !== undefined
    ? `A thread's agent ${use === "read" ? "reads" : "changes"} files only in its own thread's folder, and ${cwd} is not in it.`
    : caller.origin !== undefined
      ? `Work from ${caller.origin.label}'s link ${use === "read" ? "reads" : "changes"} files only in the folders of the threads it started, and ${cwd} is not one.`
      : `${cwd} is not a project folder or a thread's worktree. Add it with projects.add first.`;

const readsGitFolders = (caller: Caller) => caller.thread === undefined && !fenced(caller);

/** Refuses `path` inside a `.git` folder for writing, and for reading to those who may not. */
const outsideGitFolder = (path: string, caller: Caller, use: Folders.Use) =>
  Effect.gen(function* () {
    if (use === "read" && readsGitFolders(caller)) return;
    if (yield* Files.inGitFolder(path)) {
      return yield* refuse(
        use === "write"
          ? `${path} is inside a repository's .git folder, which Unblock never changes.`
          : `${path} is inside a repository's .git folder, which a thread's agent and a link below full access do not read.`,
      );
    }
  });

/** `cwd` as a real folder the caller may `use`, by the rule git commands follow, with the kept folders it is in. */
const rootFor = (cwd: string, caller: Caller, use: Folders.Use) =>
  Effect.gen(function* () {
    const real = yield* realFolder(cwd);
    yield* outsideGitFolder(real, caller, use);
    const reached = yield* Folders.reachable(caller, [(yield* store).folders], use);
    if (reached === "any") return { root: real, holders: [] };
    const holders = reached.filter((folder) => Folders.isWithin(real, folder));
    if (holders.length === 0) return yield* refuse(heldMessage(caller, cwd, use));
    return { root: real, holders };
  });

const inside = (root: string, relativePath: string) =>
  Files.inside(root, relativePath).pipe(Effect.mapError(explain));

const relativeTo = (root: string, path: string) =>
  NodePath.relative(root, path).split(NodePath.sep).join("/");

const named = (projectId: ProjectId, title: string | undefined) =>
  title === undefined
    ? Effect.void
    : Effect.flatMap(store, (projects) =>
        projects.update(projectId, { title }).pipe(Effect.mapError(explain)),
      );

const realHome = (path: string) => {
  try {
    return NodeFS.realpathSync(path);
  } catch {
    return path;
  }
};

const threadsOf = (projectId: ProjectId) =>
  Effect.gen(function* () {
    yield* shellOf(projectId);
    return yield* (yield* store).threads(projectId).pipe(Effect.mapError(explain));
  });
const forCaller = (caller: Caller): Calls.As => ({
  who: "automation",
  level: caller.level,
  for: caller,
});

export default Extension.make({
  activate: Effect.gen(function* () {
    const calls = yield* Calls.Calls;
    yield* Setting.declarePage({
      id: "projects",
      view: "projects.settings",
      titleKey: "page.projects.title",
      icon: "folder",
      navGroupKey: "navGroup.workspace",
      order: 50,
      scopes: ["project", "machine"],
    });
    const registry = yield* Registry;
    const shared = yield* Shared.make({
      agents: Effect.map(registry.descriptors(AgentPoint), (all) =>
        all.map(({ descriptor }) => descriptor.id),
      ),
    });
    yield* shared.share;
    const indexes = yield* Files.makeIndexes;
    const home = realHome((yield* KernelHome).path);
    type Reached = Effect.Success<ReturnType<typeof rootFor>>;
    const keepsHome = (caller: Caller, { holders }: Reached) =>
      caller.level !== "full-access" && !holders.some((folder) => Folders.isWithin(folder, home));
    /**
     * Refuses `path` inside the kernel's home to a caller below full access, unless a folder it
     * reaches there holds it, as threads' worktrees are kept in the home.
     */
    const outsideHome = (reached: Reached, path: string, caller: Caller) =>
      Effect.gen(function* () {
        if (keepsHome(caller, reached) && (yield* Files.isIn(path, home))) {
          return yield* refuse(
            `${path} is inside Unblock's home, which holds its keys and data and is read only at full access.`,
          );
        }
      });
    /** The entry path of the kernel's home inside `root`, left out of what a caller below full access sees. */
    const hiddenIn = (reached: Reached, caller: Caller) =>
      keepsHome(caller, reached) ? Files.entryPathOf(reached.root, home) : undefined;
    yield* Setting.declare(Apps.Preferred);
    yield* Command.handle(ListApps, () => Apps.list.pipe(Effect.mapError(explain)));
    yield* Command.handle(OpenIn, ({ cwd, app }, caller) =>
      Effect.gen(function* () {
        const { root } = yield* rootFor(cwd, caller, "read");
        return yield* Apps.open(root, app).pipe(Effect.mapError(explain));
      }),
    );
    yield* Command.handle(List, () =>
      Effect.gen(function* () {
        const keeper = yield* store;
        const all = yield* keeper.list.pipe(Effect.mapError(explain));
        const shown = all.toSorted(
          (a, b) => (a.pinnedAt == null ? 1 : 0) - (b.pinnedAt == null ? 1 : 0),
        );
        const projects = yield* Effect.forEach(
          shown,
          (project) =>
            Effect.all(
              {
                repositoryIdentity:
                  project.repositoryIdentity != null
                    ? Effect.succeed(project.repositoryIdentity)
                    : keeper.identity(project.workspaceRoot),
                automaticIconPath: keeper.icon(project.workspaceRoot),
              },
              { concurrency: "unbounded" },
            ).pipe(Effect.map((found) => ({ ...project, ...found }))),
          { concurrency: "unbounded" },
        );
        return { projects };
      }),
    );

    yield* Command.handle(Get, ({ projectId }) =>
      Effect.gen(function* () {
        const project = yield* shellOf(projectId);
        const root = project.workspaceRoot;
        const keeper = yield* store;
        const [repository, projectFile, usage] = yield* Effect.all(
          [
            keeper.identity(root),
            ProjectFile.read(root),
            keeper.usage(projectId).pipe(Effect.mapError(explain)),
          ],
          { concurrency: "unbounded" },
        );
        const repositories = yield* ProjectFile.repositoriesIn(
          root,
          projectFile?.ignoreRepositories ?? [],
        );
        return { project, repository, repositories, projectFile, ...usage };
      }),
    );

    yield* Command.handle(Add, ({ folder, title, repository }, caller) =>
      Effect.gen(function* () {
        const real = yield* realFolder(folder);
        yield* outsidePrivate(real, caller);
        if (repository !== undefined && !(yield* shared.isCheckoutOf(real, repository))) {
          return yield* refuse(
            `${folder} isn't the top folder of a checkout of ${Shared.plainId(repository)}. Choose that folder, or clone it.`,
          );
        }
        const projectId = yield* (yield* store).add(real).pipe(Effect.mapError(explain));
        yield* named(projectId, title);
        const project = yield* shellOf(projectId);
        if (repository !== undefined) {
          yield* Effect.mapError(shared.choose(repository, project), explain);
        }
        return { project };
      }),
    );

    yield* Command.handle(Create, ({ folder, title }, caller) =>
      Effect.gen(function* () {
        yield* outsidePrivate(folder, caller);
        const target = yield* newFolder(folder);
        const initError = yield* git(
          target,
          ["init", "-q"],
          `git init did not finish within ${GIT_LIMIT}. Run \`git init\` in ${target} yourself to see what it waits for, then add the folder with projects.add.`,
        );
        if (initError !== null) {
          return yield* refuse(`Git could not make a repository in ${target}: ${initError}`);
        }
        const commitError = yield* git(
          target,
          ["commit", "-q", "--allow-empty", "-m", "Initial commit"],
          `git commit did not finish within ${GIT_LIMIT}, so the repository has no first commit: commit signing or a hook may be waiting for input. Make it in a terminal with \`git commit --allow-empty -m "Initial commit"\` in ${target}.`,
        );
        const projectId = yield* (yield* store).add(target).pipe(Effect.mapError(explain));
        yield* named(projectId, title);
        return {
          project: yield* shellOf(projectId),
          ...(commitError === null ? {} : { commitError }),
        };
      }),
    );

    yield* Command.handle(Update, ({ projectId, addedFolders, faviconPath, ...changes }, caller) =>
      Effect.gen(function* () {
        if ((addedFolders || changes.scripts) && caller.level !== "full-access")
          return yield* refuse("Changing project folders or scripts requires full-access.");
        const keeper = yield* store;
        let normalizedFavicon: string | null | undefined = faviconPath;
        if (typeof faviconPath === "string") {
          const project = yield* shellOf(projectId);
          const root = yield* realFolder(project.workspaceRoot);
          const candidate = NodePath.isAbsolute(faviconPath)
            ? yield* Effect.promise(() =>
                NodeFS.promises.realpath(faviconPath).catch(() => null),
              ).pipe(
                Effect.flatMap((real) => {
                  if (real === null) return refuse(`There is no file at ${faviconPath}.`);
                  const rel = Files.entryPathOf(root, real);
                  if (rel === undefined || rel === "")
                    return refuse("Choose an icon file inside the project folder.");
                  return inside(root, rel);
                }),
              )
            : yield* inside(root, faviconPath);
          const realCandidate = yield* Effect.promise(() =>
            NodeFS.promises.realpath(candidate).catch(() => candidate),
          );
          if ((yield* Files.inGitFolder(candidate)) || (yield* Files.inGitFolder(realCandidate))) {
            return yield* refuse("Choose an icon file outside the repository's .git folder.");
          }
          const isFile = yield* Effect.promise(() =>
            NodeFS.promises
              .stat(candidate)
              .then((stat) => stat.isFile() && stat.size > 0)
              .catch(() => false),
          );
          if (!isFile)
            return yield* refuse("Choose a non-empty image file inside the project folder.");
          normalizedFavicon = relativeTo(root, candidate);
        }
        const nextChanges = {
          ...changes,
          ...(normalizedFavicon === undefined ? {} : { faviconPath: normalizedFavicon }),
        };
        if (!addedFolders) {
          yield* keeper.update(projectId, nextChanges).pipe(Effect.mapError(explain));
        } else {
          const project = yield* shellOf(projectId);
          const discovered = project.trackedFolders?.filter((entry) => entry.discovered) ?? [];
          if (discovered.length + addedFolders.length > PROJECT_TRACKED_FOLDERS_MAX)
            return yield* refuse(
              `A project can have up to ${PROJECT_TRACKED_FOLDERS_MAX} tracked folders.`,
            );
          const taken = new Set([project.workspaceRoot, ...discovered.map((entry) => entry.path)]);
          const extra = yield* Effect.forEach(addedFolders, ({ name, path }) =>
            Effect.gen(function* () {
              const real = yield* realFolder(path);
              if (taken.has(real))
                return yield* refuse("This folder already belongs to the project.");
              taken.add(real);
              return { name, path: real };
            }),
          );
          yield* keeper
            .update(projectId, { ...nextChanges, trackedFolders: [...discovered, ...extra] })
            .pipe(Effect.mapError(explain));
        }
        const project = yield* shellOf(projectId);
        if (changes.scripts && localPerson(caller) && caller.thread === undefined) {
          yield* Effect.mapError(shared.allowScripts(project), explain);
        }
        return { project };
      }).pipe(shared.alone),
    );

    /** The threads whose deletion loses work, each with what threads.checkDelete says it loses. */
    const lossesOf = (
      threads: ReadonlyArray<{ readonly threadId: ThreadId; readonly title: string }>,
      caller: Caller,
    ) =>
      Effect.forEach(
        threads,
        ({ threadId, title }) =>
          calls.run("threads.checkDelete", { threadId }, forCaller(caller)).pipe(
            Effect.flatMap(Schema.decodeUnknownEffect(DeleteCheck)),
            Effect.mapError(explain),
            Effect.map((check) =>
              check.allowed ? [] : [{ threadId, title, reason: check.reason }],
            ),
          ),
        { concurrency: 8 },
      ).pipe(Effect.map((all) => all.flat()));

    yield* Command.handle(CheckRemove, ({ projectId }, caller) =>
      Effect.gen(function* () {
        return { losses: yield* lossesOf(yield* threadsOf(projectId), caller) };
      }),
    );

    yield* Command.handle(
      Remove,
      ({ projectId, deleteThreads = false, discardChanges = false }, caller) =>
        Effect.gen(function* () {
          const threads = yield* threadsOf(projectId);
          if (deleteThreads && !discardChanges) {
            const losses = yield* lossesOf(threads, caller);
            if (losses.length > 0) {
              return yield* refuse(
                `Nothing was deleted, because this loses work: ${losses.map(({ title, reason }) => `“${title}”: ${reason}`).join(" ")} Pass discardChanges to delete it anyway.`,
              );
            }
          }
          if (deleteThreads) {
            for (const [deleted, { threadId, title }] of threads.entries()) {
              yield* calls
                .run("threads.delete", { threadId, discardChanges }, forCaller(caller))
                .pipe(
                  Effect.catch(({ message }) =>
                    refuse(
                      `The project was kept: ${deleted} of its ${threads.length} threads were deleted, then “${title}” could not be. ${message}`,
                    ),
                  ),
                );
            }
          }
          yield* (yield* store).remove(projectId).pipe(Effect.mapError(explain));
          return {
            removed: true,
            ...(deleteThreads ? { threadsDeleted: threads.length } : {}),
          };
        }),
    );
    yield* Command.handle(ListEntries, ({ cwd, directoryPath, cursor }, caller) =>
      Effect.gen(function* () {
        const reached = yield* rootFor(cwd, caller, "read");
        const { root } = reached;
        const folder = directoryPath === undefined ? root : yield* inside(root, directoryPath);
        yield* outsideGitFolder(folder, caller, "read");
        yield* outsideHome(reached, folder, caller);
        return yield* Files.list(root, folder, hiddenIn(reached, caller), cursor).pipe(
          Effect.mapError(explain),
        );
      }),
    );

    yield* Command.handle(SearchEntries, ({ cwd, query, limit = 50, kind, cursor = "0" }, caller) =>
      Effect.gen(function* () {
        const reached = yield* rootFor(cwd, caller, "read");
        const { root } = reached;
        yield* outsideHome(reached, root, caller);
        const offset = Number(cursor);
        if (!Number.isInteger(offset) || offset < 0 || offset > Files.INDEX_MAX_ENTRIES) {
          return yield* refuse("That cursor is not one projects.searchEntries gave.");
        }
        return yield* indexes.search({
          root,
          query,
          limit,
          offset,
          kind,
          hidden: hiddenIn(reached, caller),
        });
      }),
    );

    yield* Command.handle(ReadFile, ({ cwd, relativePath, offset }, caller) =>
      Effect.gen(function* () {
        const reached = yield* rootFor(cwd, caller, "read");
        const { root } = reached;
        const path = yield* inside(root, relativePath);
        yield* outsideGitFolder(path, caller, "read");
        yield* outsideHome(reached, path, caller);
        const name = relativeTo(root, path);
        const read = yield* Files.read(path, name, offset).pipe(Effect.mapError(explain));
        return { relativePath: name, ...read };
      }),
    );

    yield* Command.handle(WriteFile, ({ cwd, relativePath, contents }, caller) =>
      Effect.gen(function* () {
        const reached = yield* rootFor(cwd, caller, "write");
        const { root } = reached;
        const path = yield* inside(root, relativePath);
        yield* outsideGitFolder(path, caller, "write");
        yield* outsideHome(reached, path, caller);
        yield* Files.write(path, contents).pipe(Effect.mapError(explain));
        return { relativePath: relativeTo(root, path) };
      }),
    );
  }),
});
