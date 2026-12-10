// Stand-in for T3 Code's apps/server/src/sourceControl/sourceControlDefinitions.ts at commit 21ac11ad4208a8f314f0a03a0fb1349bc3569169.
// No code host is registered in this build, so a remote's repository key is its normalized URL.

import { normalizeGitRemoteUrl } from "@unblock/orchestration-shared/git";

export const sourceControlDefinitions = {
  repositoryKeyFromRemote: (remoteUrl: string) => normalizeGitRemoteUrl(remoteUrl),
};
