// Stand-in for T3 Code's apps/server/src/provider/CodexManagedRuntime.ts at commit b8dbec2cb908aaee156880c5237606370132cce8.
// Only the runtime shape the Codex adapter and its text generation name; managed ChatGPT accounts are not in this build.

import type { CodexSettings } from "@unblock/orchestration-contracts";

export interface CodexEffectiveRuntime {
  readonly config: CodexSettings;
  readonly environment: NodeJS.ProcessEnv;
  readonly revision: string;
}
