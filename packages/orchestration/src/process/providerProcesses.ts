// Stand-in for T3 Code's apps/server/src/process/providerProcesses.ts at commit c3c0c17bf48d490379badcf65b8960048fc29136.
// No ownership records are kept, so a provider CLI left by a host that died is not stopped on the next start.

import * as Context from "effect/Context";

export const ProviderProcesses = Context.Reference<{
  readonly register?: (pid: number) => () => void;
  readonly hasOtherLiveOwner: boolean;
}>("ade/process/ProviderProcesses", { defaultValue: () => ({ hasOtherLiveOwner: false }) });
