// Stand-in for T3 Code's apps/server/src/provider/claudeResetCredits.ts at commit 21ac11ad4208a8f314f0a03a0fb1349bc3569169.
// Unblock never reads what Claude's sign-in saves, so no Claude account is known and no reset credit is read or spent.

import * as HostProcess from "@unblock/orchestration-shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";

export const readClaudeOauthAccount = (_accountConfigPath: string) =>
  Effect.succeed<
    { readonly organizationUuid?: string | undefined; readonly accountUuid?: unknown } | undefined
  >(undefined);

export const claudeAccountConfigPath = Effect.fn("claudeAccountConfigPath")(function* (
  configDir: string | undefined,
) {
  const path = yield* Path.Path;
  return configDir
    ? path.join(configDir, ".claude.json")
    : path.join(yield* HostProcess.HomeDirectory, ".claude.json");
});
