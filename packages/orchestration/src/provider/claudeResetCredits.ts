// Stand-in for T3 Code's apps/server/src/provider/claudeResetCredits.ts at commit c3c0c17bf48d490379badcf65b8960048fc29136.
// ADE never reads what Claude's sign-in saves, so no Claude account is known and no reset credit is read or spent.

import * as HostProcess from "@ade/orchestration-shared/HostProcess";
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
