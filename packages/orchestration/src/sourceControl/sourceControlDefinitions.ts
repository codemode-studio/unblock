// Stand-in for T3 Code's apps/server/src/sourceControl/sourceControlDefinitions.ts at commit 21ac11ad4208a8f314f0a03a0fb1349bc3569169.
// No code host is registered in this build, so a remote's repository key is its normalized URL and
// no remote is recognized. The public hosts of upstream's built-in hosts are known, so an SSH alias
// such as `github.com-personal` keys as the host it resolves to.

import type { SourceControlProviderInfo } from "@unblock/orchestration-contracts";
import { normalizeGitRemoteUrl } from "@unblock/orchestration-shared/git";

const PUBLIC_HOSTS = new Set(["github.com", "gitlab.com", "bitbucket.org", "codeberg.org"]);

export const sourceControlDefinitions = {
  repositoryKeyFromRemote: (remoteUrl: string) => normalizeGitRemoteUrl(remoteUrl),
  recognizeRemote: (_remoteUrl: string): SourceControlProviderInfo | null => null,
  findByPublicHost: (hostname: string) => {
    const publicHost = hostname.toLowerCase();
    return PUBLIC_HOSTS.has(publicHost) ? { publicHost } : undefined;
  },
};
