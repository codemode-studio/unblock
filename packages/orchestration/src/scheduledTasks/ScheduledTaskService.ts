// Stand-in for T3 Code's apps/server/src/scheduledTasks/ScheduledTaskService.ts at commit fc9d1b57cf517bac7375d82b9d6fffec1985aef0.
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
