import { OrchestrationProjectShell } from "@unblock/orchestration-contracts";
import type {
  ModelSelection,
  ProjectIconOverride,
  ProjectId,
  ProjectScript,
  ProjectTrackedFolder,
  RepositoryIdentity,
  ThreadEnvMode,
  ThreadId,
} from "@unblock/orchestration-contracts";
import type * as Folders from "@unblock/extension-git/folders";
import { ExtensionPoint } from "@unblock/sdk";
import type * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as Stream from "effect/Stream";
import * as Struct from "effect/Struct";

/** Upstream's project without its archive date: Unblock's projects are kept or removed. */
export const Project = OrchestrationProjectShell.mapFields(Struct.omit(["archivedAt"]));
export type Project = typeof Project.Type;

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
}

export interface Implementation {
  /** Every project of the user that is not deleted. */
  readonly list: Effect.Effect<ReadonlyArray<Project>, Refused>;
  readonly get: (projectId: ProjectId) => Effect.Effect<Project | undefined, Refused>;
  /** The project of `folder`, a real absolute folder, made once; the one threads started there use. */
  readonly add: (folder: string) => Effect.Effect<ProjectId, Refused>;
  readonly usage: (projectId: ProjectId) => Effect.Effect<
    {
      readonly threadCount: number;
      readonly checkouts: ReadonlyArray<{ readonly path: string; readonly branch?: string }>;
    },
    Refused
  >;
  /** The project's threads, settled ones included, without those deleted with their parent. */
  readonly threads: (
    projectId: ProjectId,
  ) => Effect.Effect<
    ReadonlyArray<{ readonly threadId: ThreadId; readonly title: string }>,
    Refused
  >;
  readonly update: (projectId: ProjectId, changes: Changes) => Effect.Effect<void, Refused>;
  /** Deletes the record, refused while the project keeps threads; its folder is never touched. */
  readonly remove: (projectId: ProjectId) => Effect.Effect<void, Refused>;
  /** The repository identity of `folder`, as another machine would recognise it; null outside one. */
  readonly identity: (folder: string) => Effect.Effect<RepositoryIdentity | null>;
  /** The image `folder` declares as its icon, relative to it; null when it has none. */
  readonly icon: (folder: string) => Effect.Effect<string | null>;
  /** Each time a project was made, changed or removed. */
  readonly changed?: Stream.Stream<unknown>;
  /** The projects' folders and the threads' worktrees, and who is held to fewer, as git is told. */
  readonly folders: Folders.Keeper;
}

export const point = ExtensionPoint.make<Descriptor, Implementation>("projects/store");
