import type { Caller } from "@unblock/contracts/caller";
import { ExtensionPoint } from "@unblock/sdk";
import type * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

/** Where a thread works and who its agent is, which threads offers and no other extension can supply. */
export const Descriptor = Schema.Struct({ title: Schema.String });
export type Descriptor = typeof Descriptor.Type;

export interface Workspace {
  /** The thread's worktree, or its project's root when it has none. */
  readonly folder: string;
  /** Who the thread's agent calls the kernel as now: its access mode, and the link that started it. */
  readonly agent: Caller;
}

export interface Implementation {
  /** The thread's workspace, or undefined when there is no such thread. */
  readonly thread: (threadId: string) => Effect.Effect<Workspace | undefined>;
}

export const point = ExtensionPoint.make<Descriptor, Implementation>("threads/workspaces");
