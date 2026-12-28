import { ExtensionPoint } from "@unblock/sdk";
import type * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export const AccessMode = Schema.Literals([
  "approval-required",
  "auto-accept-edits",
  "auto",
  "full-access",
]);
export type AccessMode = typeof AccessMode.Type;

export const ModelSelection = Schema.Struct({
  instanceId: Schema.String,
  model: Schema.String,
});
export type ModelSelection = typeof ModelSelection.Type;

export const Descriptor = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  description: Schema.String,
});
export type Descriptor = typeof Descriptor.Type;

export class SourceError extends Schema.TaggedError<SourceError>()("ImportSourceError", {
  message: Schema.String,
}) {}

export const SourceProject = Schema.Struct({
  sourceId: Schema.String,
  title: Schema.String,
  folder: Schema.String,
  pinned: Schema.Boolean,
  exists: Schema.Boolean,
  /** Where the source keeps threads without a project. They import into No project. */
  noProject: Schema.optional(Schema.Literal(true)),
});
export type SourceProject = typeof SourceProject.Type;

export const SourceMessage = Schema.Struct({
  role: Schema.Literals(["user", "assistant"]),
  text: Schema.String,
  createdAt: Schema.String,
});
export type SourceMessage = typeof SourceMessage.Type;

export const SourceThreadSummary = Schema.Struct({
  sourceId: Schema.String,
  projectSourceId: Schema.String,
  title: Schema.String,
  modelSelection: ModelSelection,
  accessMode: AccessMode,
  pinned: Schema.Boolean,
  settled: Schema.Boolean,
  messageCount: Schema.Int,
});
export type SourceThreadSummary = typeof SourceThreadSummary.Type;

export interface SourceThread extends SourceThreadSummary {
  readonly messages: ReadonlyArray<SourceMessage>;
}

export const SourceSchedule = Schema.Struct({
  sourceId: Schema.String,
  projectSourceId: Schema.String,
  title: Schema.String,
  prompt: Schema.String,
  trigger: Schema.Record(Schema.String, Schema.Json),
  modelSelection: ModelSelection,
  accessMode: AccessMode,
  workspace: Schema.Literals(["worktree", "folder"]),
});
export type SourceSchedule = typeof SourceSchedule.Type;

export const Preview = Schema.Struct({
  from: Schema.String,
  projects: Schema.Array(SourceProject),
  threads: Schema.Array(SourceThreadSummary),
  schedules: Schema.Array(SourceSchedule),
  warnings: Schema.Array(Schema.String),
});
export type Preview = typeof Preview.Type;

export interface Payload {
  readonly from: string;
  readonly projects: ReadonlyArray<SourceProject>;
  readonly threads: ReadonlyArray<SourceThread>;
  readonly schedules: ReadonlyArray<SourceSchedule>;
  readonly warnings: ReadonlyArray<string>;
}

export interface Implementation {
  readonly inspect: (input: {
    readonly from?: string | undefined;
  }) => Effect.Effect<Preview, SourceError>;
  readonly read: (input: {
    readonly from?: string | undefined;
    readonly projectIds?: ReadonlyArray<string> | undefined;
    readonly threadIds?: ReadonlyArray<string> | undefined;
    readonly includeSchedules?: boolean | undefined;
  }) => Effect.Effect<Payload, SourceError>;
}

export const point = ExtensionPoint.make<Descriptor, Implementation>("import/source");
