// Stand-in for T3 Code's apps/server/src/git/GitManager.ts at commit c3c0c17bf48d490379badcf65b8960048fc29136.
// Git management (branches, commits, worktrees) is not in this build; the service has no methods yet.

import * as Context from "effect/Context";
import * as Layer from "effect/Layer";

export class GitManager extends Context.Service<GitManager, Record<never, never>>()(
  "ade/git/GitManager",
) {}

export const layer = Layer.succeed(GitManager, {});
