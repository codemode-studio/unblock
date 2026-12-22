// Stand-in for T3 Code's apps/server/src/provider/CodexManagedRuntime.ts at commit 2623dbd0db00159e7a35cfc05083456140dd3a5b.
// Only the runtime shape the Codex adapter and its text generation name; managed ChatGPT accounts are not in this build.

import type { CodexSettings } from "@unblock/orchestration-contracts";

export interface CodexEffectiveRuntime {
  readonly config: CodexSettings;
  readonly environment: NodeJS.ProcessEnv;
  readonly revision: string;
}
