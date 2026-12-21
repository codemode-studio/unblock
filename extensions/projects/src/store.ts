import type {
  ModelSelection,
  OrchestrationProjectShell,
  ProjectIconOverride,
  ProjectId,
  ProjectScript,
  ProjectTrackedFolder,
  RepositoryIdentity,
  ThreadEnvMode,
} from "@unblock/orchestration-contracts";
import type * as Folders from "@unblock/extension-git/folders";
import { ExtensionPoint } from "@unblock/sdk";
import type * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

/** The extension that keeps the project records, such as threads. */
export const Descriptor = Schema.Struct({ title: Schema.String });
export type Descriptor = typeof Descriptor.Type;

export class Refused extends Schema.TaggedError<Refused>()("ProjectsRefused", {
  message: Schema.String,
}) {}

export interface Changes {
  readonly title?: string;
  readonly faviconPath?: string | null;
  readonly projectIcon?: ProjectIconOverride | null;
  readonly defaultModelSelection?: ModelSelection | null;
  readonly defaultThreadEnvMode?: ThreadEnvMode | null;
  readonly trackedFolders?: ReadonlyArray<ProjectTrackedFolder>;
  readonly scripts?: ReadonlyArray<ProjectScript>;
  readonly pinned?: boolean;
  readonly archived?: boolean;
}

export interface Implementation {
  /** Every project that is not deleted, archived ones included. */
  readonly list: Effect.Effect<ReadonlyArray<OrchestrationProjectShell>, Refused>;
  readonly get: (
    projectId: ProjectId,
  ) => Effect.Effect<OrchestrationProjectShell | undefined, Refused>;
  /** The project of `folder`, a real absolute folder, made once; the one threads started there use. */
  readonly add: (folder: string) => Effect.Effect<ProjectId, Refused>;
  readonly usage: (projectId: ProjectId) => Effect.Effect<
    {
      readonly threadCount: number;
      readonly checkouts: ReadonlyArray<{ readonly path: string; readonly branch?: string }>;
    },
    Refused
  >;
  readonly update: (projectId: ProjectId, changes: Changes) => Effect.Effect<void, Refused>;
  /** Deletes the record, refused while the project keeps threads; its folder is never touched. */
  readonly remove: (projectId: ProjectId) => Effect.Effect<void, Refused>;
  /** The repository identity of `folder`, as another machine would recognise it; null outside one. */
  readonly identity: (folder: string) => Effect.Effect<RepositoryIdentity | null>;
  /** The projects' folders and the threads' worktrees, and who is held to fewer, as git is told. */
  readonly folders: Folders.Keeper;
}

export const point = ExtensionPoint.make<Descriptor, Implementation>("projects/store");
