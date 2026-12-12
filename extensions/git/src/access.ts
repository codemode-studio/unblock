import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import type { Caller } from "@unblock/contracts/caller";
import type * as GitWorkflowService from "@unblock/orchestration/git/GitWorkflowService";
import { Command, ExtensionPoint } from "@unblock/sdk";
import * as Effect from "effect/Effect";

import * as Folders from "./Folders.ts";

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

/**
 * The real path of a folder the caller may run Git in: any folder for a
 * person at full access, otherwise one an extension keeps (a project, a
 * thread's worktree) or a folder inside it.
 */
export const allowed = Effect.fnUntraced(function* (folder: string, caller: Caller) {
  if (!NodePath.isAbsolute(folder)) {
    return yield* new Command.Failure({
      reason: `Give folder as an absolute path, not ${folder}.`,
    });
  }
  const real = yield* realPath(folder);
  if (choosesAnyFolder(caller)) return real;
  const known = yield* knownFolders;
  if (known.some((parent) => isWithin(real, parent))) return real;
  return yield* new Command.Failure({
    reason: `${folder} is not a project folder or a thread's worktree, so Git commands cannot run there. Add it as a project first, or ask a person at full access.`,
  });
});

/** As `allowed`, and the folder is in a Git repository; returns the folder and the repository's top folder. */
export const repository = Effect.fnUntraced(function* (
  workflow: GitWorkflowService.GitWorkflowService["Service"],
  folder: string,
  caller: Caller,
) {
  const real = yield* allowed(folder, caller);
  const root = yield* workflow.repositoryRoot(real).pipe(Effect.orElseSucceed(() => null));
  if (root === null) {
    return yield* new Command.Failure({
      reason: `${folder} is not in a Git repository. Run git.init on it to make one.`,
    });
  }
  return { folder: real, root };
});

/** Refuses when work other than the caller's own thread runs in the checkout at `root`. */
export const idle = Effect.fnUntraced(function* (root: string, caller: Caller, action: string) {
  const contributions = yield* ExtensionPoint.contributions(Folders.point);
  const running = (yield* Effect.forEach(
    contributions,
    (contribution) => contribution.implementation.running(root),
    { concurrency: "unbounded" },
  ))
    .flat()
    .filter((work) => work.thread !== caller.thread);
  const first = running[0];
  if (first === undefined) return;
  const others = running.length > 1 ? ` and ${running.length - 1} more` : "";
  return yield* new Command.Failure({
    reason: `Thread "${first.title}"${others} is running in ${root}, so ${action} there would change its files under it. Wait for it to finish or stop it, then try again.`,
  });
});
