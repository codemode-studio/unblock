// Stand-in for T3 Code's apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.ts at commit c3c0c17bf48d490379badcf65b8960048fc29136.
// Only the two constants turn start reads; the Claude adapter itself comes with its own extension.

import { ProviderDriverKind } from "@ade/orchestration-contracts";

export const CLAUDE_PROVIDER = ProviderDriverKind.make("claudeAgent");
export const CLAUDE_QUERY_ENDED_BEFORE_TURN_DETAIL =
  "Claude provider query ended before the turn could start.";
