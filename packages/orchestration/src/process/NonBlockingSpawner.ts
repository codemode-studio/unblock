// Stand-in for T3 Code's apps/server/src/process/NonBlockingSpawner.ts at commit b8dbec2cb908aaee156880c5237606370132cce8.
// Commands start through Node's own spawner, which checks no path first; only the reference launches set is kept.

import * as Context from "effect/Context";

export const InterruptiblePathChecks = Context.Reference<boolean>(
  "un/process/NonBlockingSpawner/InterruptiblePathChecks",
  { defaultValue: () => false },
);
