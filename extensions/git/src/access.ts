import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { rank, type Caller } from "@unblock/contracts/caller";
import * as GitVcsDriver from "@unblock/orchestration/vcs/GitVcsDriver";
import { withGitCheckoutLease } from "@unblock/orchestration/workspace/workspaceLease";
import { Command, ExtensionPoint } from "@unblock/sdk";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";

import * as Folders from "./Folders.ts";

type Driver = GitVcsDriver.GitVcsDriver["Service"];

const realPath = (folder: string) =>
  Effect.try({
    try: () => NodeFS.realpathSync(folder),
    catch: () => new Command.Failure({ reason: `There is no folder at ${folder}.` }),
  });

const isWithin = (folder: string, parent: string) =>
  folder === parent ||
  folder.startsWith(parent.endsWith(NodePath.sep) ? parent : parent + NodePath.sep);

/** A person here or on one of their own devices at full access, as at a terminal. */
const choosesAnyFolder = (caller: Caller) =>
  (caller.who ?? "person") === "person" &&
  caller.origin === undefined &&
  caller.level === "full-access";

const knownFolders = Effect.gen(function* () {
  const contributions = yield* ExtensionPoint.contributions(Folders.point);
  const listed = yield* Effect.forEach(
    contributions,
    (contribution) => contribution.implementation.folders,
    { concurrency: "unbounded" },
  );
  return listed.flat().flatMap((folder) => {
    try {
      return [NodeFS.realpathSync(folder.path)];
    } catch {
      return [];
    }
  });
});

const absolute = (folder: string) =>
  NodePath.isAbsolute(folder)
    ? realPath(folder)
    : Effect.fail(
        new Command.Failure({ reason: `Give folder as an absolute path, not ${folder}.` }),
      );

const outsideListed = (folder: string) =>
  new Command.Failure({
    reason: `${folder} is not a project folder or a thread's worktree, so Git commands cannot run there. Add it as a project first, or ask a person at full access.`,
  });

/**
 * The real path of a folder the caller may run Git in: any folder for a
 * person at full access, otherwise one an extension keeps (a project, a
 * thread's worktree) or a folder inside it.
 */
export const allowed = Effect.fnUntraced(function* (folder: string, caller: Caller) {
  const real = yield* absolute(folder);
  if (choosesAnyFolder(caller)) return real;
  const known = yield* knownFolders;
  if (known.some((parent) => isWithin(real, parent))) return real;
  return yield* outsideListed(folder);
});

const notRepository = (folder: string) =>
  new Command.Failure({
    reason: `${folder} is not in a Git repository. Run git.init on it to make one.`,
  });

/** The repository Git finds from `cwd`: its top folder and its common Git folder, by real path. */
const repositoryAt = (driver: Driver, cwd: string) =>
  driver
    .execute({
      operation: "git.access",
      cwd,
      args: ["rev-parse", "--path-format=absolute", "--show-toplevel", "--git-common-dir"],
      allowNonZeroExit: true,
    })
    .pipe(
      Effect.map((result) => {
        if (result.exitCode !== 0) return null;
        const [top, common] = result.stdout.trim().split("\n");
        if (top === undefined || common === undefined) return null;
        try {
          return { root: NodeFS.realpathSync(top), common: NodeFS.realpathSync(common) };
        } catch {
          return null;
        }
      }),
      Effect.orElseSucceed(() => null),
    );

/**
 * The folder and the top folder of the repository Git finds there, or null
 * when there is none and the caller is a person at full access. A caller limited to listed folders gets only the
 * repository whose top folder is itself a listed folder: never one nested
 * inside it, nor a larger one it is only part of.
 */
export const checkout = Effect.fnUntraced(function* (
  driver: Driver,
  folder: string,
  caller: Caller,
) {
  const real = yield* absolute(folder);
  const found = yield* repositoryAt(driver, real);
  if (choosesAnyFolder(caller)) return { folder: real, root: found?.root ?? null };
  const known = yield* knownFolders;
  const listed = known
    .filter((parent) => isWithin(real, parent))
    .toSorted((a, b) => b.length - a.length)[0];
  if (listed === undefined) return yield* outsideListed(folder);
  if (found === null) return yield* notRepository(folder);
  if (!known.includes(found.root)) {
    return yield* new Command.Failure({
      reason: isWithin(listed, found.root)
        ? `${listed} is only part of the repository at ${found.root}, so Git commands there would act on that whole repository. Ask a person at full access to run it, or add ${found.root} as a project.`
        : `${folder} is in its own repository at ${found.root}, which is not a project folder or a thread's worktree, so Git commands cannot run there. Ask a person at full access.`,
    });
  }
  const own = yield* repositoryAt(driver, found.root);
  if (own === null || own.root !== found.root || own.common !== found.common) {
    return yield* new Command.Failure({
      reason: `${folder} belongs to a different repository than ${found.root}, so Git commands cannot run there. Ask a person at full access.`,
    });
  }
  return { folder: real, root: found.root };
});

/** As `checkout`, and the folder is in a Git repository. */
export const repository = Effect.fnUntraced(function* (
  driver: Driver,
  folder: string,
  caller: Caller,
) {
  const found = yield* checkout(driver, folder, caller);
  if (found.root === null) return yield* notRepository(folder);
  return { folder: found.folder, root: found.root };
});

/** `files`, given from `folder`, as paths from the repository's top folder `root`. */
export const filesFromRoot = (
  folder: string,
  root: string,
  files: ReadonlyArray<string> | undefined,
) =>
  Effect.forEach(files ?? [], (file) => {
    const relative = NodePath.relative(root, NodePath.resolve(folder, file));
    if (relative === "") return Effect.succeed(".");
    return relative === ".." ||
      relative.startsWith(".." + NodePath.sep) ||
      NodePath.isAbsolute(relative)
      ? Effect.fail(
          new Command.Failure({ reason: `${file} is not a file in the repository at ${root}.` }),
        )
      : Effect.succeed(relative);
  }).pipe(Effect.map((relative) => (files === undefined ? undefined : relative)));

/** Work a person must approve each shell command of: an agent's below `auto`. */
const approvesShell = (caller: Caller) => {
  const who = caller.who ?? "person";
  return (
    (who === "agent" || who === "bot" || who === "automation") && rank(caller.level) < rank("auto")
  );
};

/** Refuses a command that runs the repository's hooks to work whose shell commands a person approves. */
export const runsHooks = (caller: Caller, action: string, command: string) =>
  approvesShell(caller)
    ? Effect.fail(
        new Command.Failure({
          reason: `${action} runs this repository's hooks, which are shell commands, and this thread asks a person to approve those. Run \`${command}\` in your shell so the person can approve it, or ask them to raise the thread's access mode.`,
        }),
      )
    : Effect.void;

/** Runs `effect` with the repository's hooks off for work whose shell commands a person approves. */
export const withoutHooksFor =
  (caller: Caller) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    approvesShell(caller)
      ? Effect.provideService(effect, GitVcsDriver.RepositoryHooks, { _tag: "none" })
      : effect;

export const runningIn = (root: string) =>
  Effect.gen(function* () {
    const contributions = yield* ExtensionPoint.contributions(Folders.point);
    const running = yield* Effect.forEach(
      contributions,
      (contribution) => contribution.implementation.running(root),
      { concurrency: "unbounded" },
    );
    return running.flat();
  });

/**
 * Runs `effect`, which changes the checkout's files, holding the checkout's
 * lease, and refuses when work other than the caller's own thread runs there
 * once the lease is held.
 */
export const exclusive = <A, E, R, R2>(options: {
  readonly root: string;
  readonly caller: Caller;
  readonly action: string;
  readonly running: (checkout: string) => Effect.Effect<ReadonlyArray<Folders.Work>, never, R2>;
  readonly effect: Effect.Effect<A, E, R>;
}) =>
  withGitCheckoutLease(
    options.root,
    Effect.gen(function* () {
      const running = (yield* options.running(options.root)).filter(
        (work) => work.thread !== options.caller.thread,
      );
      const first = running[0];
      if (first !== undefined) {
        const others = running.length > 1 ? ` and ${running.length - 1} more` : "";
        return yield* new Command.Failure({
          reason: `Thread "${first.title}"${others} is running in ${options.root}, so ${options.action} there would change its files under it. Wait for it to finish or stop it, then try again.`,
        });
      }
      return yield* options.effect;
    }),
  );

export const REMOTE_DEADLINE = Duration.minutes(15);

/** Stops `effect`, which talks to `remote`, once it has run for `REMOTE_DEADLINE`. */
export const withDeadline =
  (action: string, remote: string) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.timeoutOrElse(effect, {
      duration: REMOTE_DEADLINE,
      orElse: () =>
        Effect.fail(
          new Command.Failure({
            reason: `${action} ${remote} did not finish in ${Duration.toMinutes(REMOTE_DEADLINE)} minutes, so Unblock stopped it. Check that its server answers and that your credentials work without a prompt (a key in your ssh agent or a credential helper), then try again.`,
          }),
        ),
    });
