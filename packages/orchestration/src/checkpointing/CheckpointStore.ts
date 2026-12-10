// Stand-in for T3 Code's apps/server/src/checkpointing/CheckpointStore.ts at commit c3c0c17bf48d490379badcf65b8960048fc29136.
// No folder is a Git repository in this build; every other checkpoint operation fails as unsupported.

import { type CheckpointRef, VcsUnsupportedOperationError } from "@ade/orchestration-contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import type { VcsCheckpointRange } from "../vcs/VcsDriver.ts";
import type { CheckpointStoreError } from "./Errors.ts";

export interface CaptureCheckpointInput {
  readonly cwd: string;
  readonly checkpointRef: CheckpointRef;
  readonly previousCheckpointRef?: CheckpointRef;
  readonly excludePaths?: ReadonlyArray<string>;
}

export type CheckpointRange = VcsCheckpointRange;

export interface CaptureHeadCheckpointInput {
  readonly cwd: string;
  readonly checkpointRef: CheckpointRef;
  readonly head: string;
  readonly seenAt?: number;
}

export interface RestoreCheckpointInput {
  readonly cwd: string;
  readonly checkpointRef: CheckpointRef;
  readonly fallbackToHead?: boolean;
  readonly excludePaths?: ReadonlyArray<string>;
}

export interface DiffCheckpointsInput {
  readonly cwd: string;
  readonly fromCheckpointRef: CheckpointRef;
  readonly toCheckpointRef: CheckpointRef;
  readonly fallbackFromToHead?: boolean;
  readonly ignoreWhitespace: boolean;
  readonly format?: "patch" | "numstat";
  readonly maxOutputBytes?: number;
  readonly filePaths?: ReadonlyArray<string>;
  readonly excludePaths?: ReadonlyArray<string>;
  readonly range?: VcsCheckpointRange;
}

export interface ListAuthoredPathsInput {
  readonly cwd: string;
  readonly fromCheckpointRef: CheckpointRef;
  readonly toCheckpointRef: CheckpointRef;
  readonly range?: VcsCheckpointRange;
}

export interface DeleteCheckpointRefsInput {
  readonly cwd: string;
  readonly checkpointRefs: ReadonlyArray<CheckpointRef>;
}

export class CheckpointStore extends Context.Service<
  CheckpointStore,
  {
    readonly isGitRepository: (cwd: string) => Effect.Effect<boolean, CheckpointStoreError>;
    readonly captureCheckpoint: (
      input: CaptureCheckpointInput,
    ) => Effect.Effect<VcsCheckpointRange | null, CheckpointStoreError>;
    readonly resolveCleanHead: (cwd: string) => Effect.Effect<string | null, CheckpointStoreError>;
    readonly captureHeadCheckpoint: (
      input: CaptureHeadCheckpointInput,
    ) => Effect.Effect<void, CheckpointStoreError>;
    readonly hasCheckpointRef: (
      input: Omit<RestoreCheckpointInput, "fallbackToHead">,
    ) => Effect.Effect<boolean, CheckpointStoreError>;
    readonly copyCheckpointRef: (
      input: Omit<ListAuthoredPathsInput, "range">,
    ) => Effect.Effect<boolean, CheckpointStoreError>;
    readonly copyCheckpointRefIfUnchanged: (
      input: Omit<ListAuthoredPathsInput, "range"> & {
        readonly excludePaths?: ReadonlyArray<string>;
      },
    ) => Effect.Effect<boolean, CheckpointStoreError>;
    readonly restoreCheckpoint: (
      input: RestoreCheckpointInput,
    ) => Effect.Effect<boolean, CheckpointStoreError>;
    readonly diffCheckpoints: (
      input: DiffCheckpointsInput,
    ) => Effect.Effect<string, CheckpointStoreError>;
    readonly listAuthoredPaths: (
      input: ListAuthoredPathsInput,
    ) => Effect.Effect<ReadonlySet<string> | null, CheckpointStoreError>;
    readonly deleteCheckpointRefs: (
      input: DeleteCheckpointRefsInput,
    ) => Effect.Effect<void, CheckpointStoreError>;
  }
>()("ade/checkpointing/CheckpointStore") {}

const unsupported = (operation: string) =>
  Effect.fail(
    new VcsUnsupportedOperationError({
      operation,
      kind: "unknown",
      detail: "Checkpoints are not available in this build.",
    }),
  );

export const layer = Layer.succeed(CheckpointStore, {
  isGitRepository: () => Effect.succeed(false),
  captureCheckpoint: () => unsupported("CheckpointStore.captureCheckpoint"),
  resolveCleanHead: () => unsupported("CheckpointStore.resolveCleanHead"),
  captureHeadCheckpoint: () => unsupported("CheckpointStore.captureHeadCheckpoint"),
  copyCheckpointRef: () => unsupported("CheckpointStore.copyCheckpointRef"),
  copyCheckpointRefIfUnchanged: () => unsupported("CheckpointStore.copyCheckpointRefIfUnchanged"),
  hasCheckpointRef: () => unsupported("CheckpointStore.hasCheckpointRef"),
  restoreCheckpoint: () => unsupported("CheckpointStore.restoreCheckpoint"),
  diffCheckpoints: () => unsupported("CheckpointStore.diffCheckpoints"),
  listAuthoredPaths: () => unsupported("CheckpointStore.listAuthoredPaths"),
  deleteCheckpointRefs: () => unsupported("CheckpointStore.deleteCheckpointRefs"),
});
