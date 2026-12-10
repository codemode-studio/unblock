// Stand-in for T3 Code's apps/server/src/scheduledTasks/ScheduledTaskService.ts at commit 21ac11ad4208a8f314f0a03a0fb1349bc3569169.
// Scheduled tasks are not in this build, so a thread has none to delete.

import type { ThreadId } from "@unblock/orchestration-contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

export class ScheduledTaskService extends Context.Service<
  ScheduledTaskService,
  { readonly deleteForThread: (threadId: ThreadId) => Effect.Effect<void> }
>()("un/scheduledTasks/ScheduledTaskService") {}

export const layer = Layer.succeed(ScheduledTaskService, { deleteForThread: () => Effect.void });
