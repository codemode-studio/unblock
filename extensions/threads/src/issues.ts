import { ThreadIssueKey, TrimmedNonEmptyString } from "@unblock/orchestration-contracts";
import { ExtensionPoint } from "@unblock/sdk";
import type * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import type { ToolCall } from "./tool-calls.ts";

/** An extension that names issues for threads, from the trackers it reaches. */
export const Descriptor = Schema.Struct({ title: Schema.String });
export type Descriptor = typeof Descriptor.Type;

/** An issue as a thread's link keeps it: where it lives, and how its tracker named it when linked. */
export const Issue = Schema.Struct({
  ...ThreadIssueKey.fields,
  url: TrimmedNonEmptyString,
  displayKey: TrimmedNonEmptyString,
  title: TrimmedNonEmptyString,
});
export type Issue = typeof Issue.Type;

/** Why an issue could not be named, in words the user can act on. */
export class Unavailable extends Schema.TaggedError<Unavailable>()("ThreadIssueUnavailable", {
  reason: Schema.String,
}) {
  override get message() {
    return this.reason;
  }
}

export interface Implementation {
  /**
   * The issue `issue` names for a thread working in `folder`: its key in the tracker of the
   * folder's repository, or its URL. Null when this extension does not know where it lives.
   */
  readonly name: (input: {
    readonly folder: string;
    readonly issue: string;
  }) => Effect.Effect<Issue | null, Unavailable>;
  /** The issues a finished tool call of a thread working in `folder` opened. */
  readonly created?: (input: {
    readonly folder: string;
    readonly call: ToolCall;
  }) => Effect.Effect<ReadonlyArray<Issue>, Unavailable>;
}

export const point = ExtensionPoint.make<Descriptor, Implementation>("threads/issues");
