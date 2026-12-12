import { ExtensionPoint } from "@unblock/sdk";
import type * as Effect from "effect/Effect";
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

export interface Implementation {
  /** The folders this extension keeps, as absolute paths. */
  readonly folders: Effect.Effect<ReadonlyArray<Folder>>;
  /** The work running now in `checkout`, a repository's top folder, or in a folder inside it. */
  readonly running: (checkout: string) => Effect.Effect<ReadonlyArray<Work>>;
}

export const point = ExtensionPoint.make<Descriptor, Implementation>("git/folders");
