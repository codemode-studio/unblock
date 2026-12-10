// Stand-in for T3 Code's apps/server/src/scheduledTasks/ScheduledTaskService.ts at commit c3c0c17bf48d490379badcf65b8960048fc29136.
// Scheduled tasks are not in this build, so a thread has none to delete.

import type { ThreadId } from "@ade/orchestration-contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

export class ScheduledTaskService extends Context.Service<
  ScheduledTaskService,
  { readonly deleteForThread: (threadId: ThreadId) => Effect.Effect<void> }
>()("ade/scheduledTasks/ScheduledTaskService") {}

export const layer = Layer.succeed(ScheduledTaskService, { deleteForThread: () => Effect.void });
