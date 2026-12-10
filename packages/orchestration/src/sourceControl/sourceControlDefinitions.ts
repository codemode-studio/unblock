// Stand-in for T3 Code's apps/server/src/sourceControl/sourceControlDefinitions.ts at commit c3c0c17bf48d490379badcf65b8960048fc29136.
// No code host is registered in this build, so a remote's repository key is its normalized URL.

import { normalizeGitRemoteUrl } from "@ade/orchestration-shared/git";

export const sourceControlDefinitions = {
  repositoryKeyFromRemote: (remoteUrl: string) => normalizeGitRemoteUrl(remoteUrl),
};
