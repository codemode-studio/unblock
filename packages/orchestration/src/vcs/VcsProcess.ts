// Stand-in for T3 Code's apps/server/src/vcs/VcsProcess.ts at commit c3c0c17bf48d490379badcf65b8960048fc29136.
// Git processes are not run in this build: the service has no methods, and only the index-lock message rollback compares against is kept.

import * as Context from "effect/Context";
import * as Layer from "effect/Layer";

export const GIT_INDEX_LOCKED_DETAIL =
  "Git's index is locked. Wait for other Git operations to finish, then try again.";

export class VcsProcess extends Context.Service<VcsProcess, Record<never, never>>()(
  "t3/vcs/VcsProcess",
) {}

export const layer = Layer.succeed(VcsProcess, {});
