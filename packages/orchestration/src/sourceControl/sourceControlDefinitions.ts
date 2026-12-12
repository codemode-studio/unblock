// Stand-in for T3 Code's apps/server/src/sourceControl/sourceControlDefinitions.ts at commit 21ac11ad4208a8f314f0a03a0fb1349bc3569169.
// No code host is registered in this build, so a remote's repository key is its normalized URL. As
// upstream's registry does, a remote on upstream's public hosts is recognized as that host, and one
// on any other host as an unknown host; an SSH alias such as `github.com-personal` keys as the
// public host it resolves to. No URL reads as a change request, and no command closes one. A repository
// is selected by its display name, or its owner and name, as every host but upstream's few special
// ones does.

import {
  SourceControlProviderKind,
  type SourceControlProviderInfo,
} from "@unblock/orchestration-contracts";
import { normalizeGitRemoteUrl } from "@unblock/orchestration-shared/git";
import {
  type ParsedChangeRequest,
  parseGitRemoteHost,
  type SourceControlDefinition,
  unknownRemoteProvider,
} from "@unblock/source-control-core/shared/definition";

const PUBLIC_HOSTS = new Map([
  ["github.com", { kind: "github", name: "GitHub" }],
  ["gitlab.com", { kind: "gitlab", name: "GitLab" }],
  ["bitbucket.org", { kind: "bitbucket", name: "Bitbucket" }],
  ["codeberg.org", { kind: "forgejo", name: "Forgejo" }],
]);

export const sourceControlDefinitions = {
  definitions: [] as ReadonlyArray<SourceControlDefinition>,
  parseChangeRequestUrl: (_url: string): ParsedChangeRequest | null => null,
  canonicalRepositoryKey: (key: string) => key,
  repositoryKeyFromRemote: (remoteUrl: string) => normalizeGitRemoteUrl(remoteUrl),
  recognizeRemote: (remoteUrl: string): SourceControlProviderInfo | null => {
    const remote = parseGitRemoteHost(remoteUrl);
    if (remote === null) return null;
    const known = PUBLIC_HOSTS.get(remote.hostname);
    return known === undefined
      ? unknownRemoteProvider(remote)
      : {
          kind: SourceControlProviderKind.make(known.kind),
          name: known.name,
          baseUrl: `https://${remote.host}`,
        };
  },
  repositorySelector: (
    identity:
      | {
          readonly displayName?: string | undefined;
          readonly owner?: string | undefined;
          readonly name?: string | undefined;
        }
      | null
      | undefined,
  ): string | null => {
    if (identity == null) return null;
    const selector =
      identity.displayName ??
      [identity.owner, identity.name].filter((part) => part !== undefined).join("/");
    return selector === "" ? null : selector;
  },
  findByPublicHost: (hostname: string) => {
    const publicHost = hostname.toLowerCase();
    return PUBLIC_HOSTS.has(publicHost) ? { publicHost } : undefined;
  },
};
