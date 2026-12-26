import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import type { Caller } from "@unblock/contracts/caller";
import { ExtensionPoint } from "@unblock/sdk";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

/** An extension that keeps working folders, such as projects and threads' worktrees. */
export const Descriptor = Schema.Struct({ title: Schema.String });
export type Descriptor = typeof Descriptor.Type;

/** A folder people and agents work in. Git commands take the repository whose top folder it is, from it or a folder inside it. */
export const Folder = Schema.Struct({
  path: Schema.String,
  kind: Schema.Literals(["project", "worktree"]),
});
export type Folder = typeof Folder.Type;

/** Work running in a checkout, which a branch switch there would pull the files out from under. */
export const Work = Schema.Struct({
  thread: Schema.String,
  title: Schema.String,
});
export type Work = typeof Work.Type;

/** Reading a folder's files, or changing them. */
export type Use = "read" | "write";

export interface Implementation {
  /** The folders this extension keeps, as absolute paths. */
  readonly folders: Effect.Effect<ReadonlyArray<Folder>>;
  /** The work running now in `checkout`, a repository's top folder, or in a folder inside it. */
  readonly running: (checkout: string) => Effect.Effect<ReadonlyArray<Work>>;
  /**
   * The absolute paths `caller` is held to for `use`, when it is held to fewer
   * than `folders`, such as a thread's agent to its own thread's folders;
   * undefined when it is not.
   */
  readonly heldTo?: (caller: Caller, use: Use) => Effect.Effect<ReadonlyArray<string> | undefined>;
  /** Whether a path is Unblock's own, such as a bot's memory, so only full access works in it. */
  readonly isPrivate?: (path: string) => boolean;
}

export const point = ExtensionPoint.make<Descriptor, Implementation>("git/folders");

export const PRIVATE =
  "This folder is Unblock's own: its home, an extension or an extension's data. Only full access works in it.";

export const isWithin = (folder: string, parent: string) =>
  folder === parent ||
  folder.startsWith(parent.endsWith(NodePath.sep) ? parent : parent + NodePath.sep);

/** A person here or on one of their own devices at full access, as at a terminal. */
export const choosesAnyFolder = (caller: Caller) =>
  (caller.who ?? "person") === "person" &&
  caller.origin === undefined &&
  caller.level === "full-access";

const realPaths = (folders: ReadonlyArray<string>) =>
  folders.flatMap((folder) => {
    try {
      return [NodeFS.realpathSync(folder)];
    } catch {
      return [];
    }
  });

/** What an extension that keeps working folders says about them, for the rule below. */
export type Keeper = Pick<Implementation, "folders" | "heldTo" | "isPrivate">;

/**
 * The real paths of the folders `caller` may work in, or "any" for a person
 * at full access: those `keepers` keep, or with `use`, once any keeper holds
 * the caller to fewer, only the folders the keepers hold it to. Git and the
 * projects' files both decide by it.
 */
export const reachable = (caller: Caller, keepers: ReadonlyArray<Keeper>, use?: Use) =>
  Effect.gen(function* () {
    if (choosesAnyFolder(caller)) return "any" as const;
    const held =
      use === undefined
        ? []
        : yield* Effect.forEach(
            keepers,
            (keeper) =>
              keeper.heldTo === undefined ? Effect.undefined : keeper.heldTo(caller, use),
            { concurrency: "unbounded" },
          );
    if (held.some((folders) => folders !== undefined)) {
      return realPaths(held.flatMap((folders) => folders ?? []));
    }
    const listed = yield* Effect.forEach(keepers, (keeper) => keeper.folders, {
      concurrency: "unbounded",
    });
    const paths = realPaths(listed.flat().map((folder) => folder.path));
    return caller.level === "full-access"
      ? paths
      : paths.filter((path) => !keepers.some((keeper) => keeper.isPrivate?.(path) === true));
  });
