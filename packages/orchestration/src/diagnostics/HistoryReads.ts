// Stand-in for T3 Code's apps/server/src/diagnostics/HistoryReads.ts at commit b8dbec2cb908aaee156880c5237606370132cce8.
// History read counts are not collected in this build; the reference keeps upstream's default of none.

import type {
  OrchestrationV2ProjectedTurnItem,
  OrchestrationV2TurnItem,
  ThreadId,
  TurnItemId,
} from "@unblock/orchestration-contracts";
import * as Context from "effect/Context";

type Route =
  | "snapshot"
  | "window"
  | "history"
  | "work"
  | "detail"
  | "command"
  | "export"
  | "agentMessages"
  | "agentActivity"
  | "taskResultLookup"
  | "guestWindow"
  | "guestHistory"
  | "guestDetail"
  | "handoff";

type Observe = (
  ...args:
    | ["open", ThreadId]
    | [
        route: Route,
        rows: ReadonlyArray<
          | OrchestrationV2ProjectedTurnItem
          | OrchestrationV2TurnItem
          | { readonly skipped: true }
          | { readonly unread: true }
        >,
        selected?: ReadonlyArray<{ readonly itemId: TurnItemId }>,
      ]
) => void;

export class HistoryReads extends Context.Reference<Observe | null>("un/diagnostics/HistoryReads", {
  defaultValue: () => null,
}) {}
