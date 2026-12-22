// Stand-in for T3 Code's apps/server/src/sourceControl/threadPullRequests.ts at commit 2623dbd0db00159e7a35cfc05083456140dd3a5b.
// Thread pull request keys with no code host registered: no link URL is recognized, so keys come from the stored fields.

import type {
  OrchestrationV2AppThread,
  ThreadLinkedPullRequest,
  ThreadPullRequestKey,
  ThreadPullRequestLink,
} from "@unblock/orchestration-contracts";
import { makeSourceControlDefinitionRegistry } from "@unblock/source-control-core/shared/definition";
import { makeThreadPullRequests } from "@unblock/source-control-core/shared/threadPullRequests";

export { visibleThreadPullRequests } from "@unblock/orchestration-shared/threadPullRequests";

export const { resolveThreadPullRequestChains } = makeThreadPullRequests(
  makeSourceControlDefinitionRegistry([]),
);

type ThreadPullRequestKeySource = ThreadPullRequestKey & {
  readonly authority?: string;
  readonly url?: string;
};

export function normalizeThreadPullRequestKey(
  key: ThreadPullRequestKeySource,
): ThreadPullRequestKey {
  return {
    host: (key.authority ?? key.host).trim().toLowerCase(),
    repository: key.repository.trim().toLowerCase(),
    number: key.number,
  };
}

export function legacyThreadPullRequestKey(
  linked: Pick<ThreadLinkedPullRequest, "repository" | "number" | "url">,
  fallbackHost?: string,
): ThreadPullRequestKey {
  let host = fallbackHost;
  if (host === undefined) {
    try {
      host = new URL(linked.url).hostname;
    } catch {
      host = "unknown";
    }
  }
  return {
    host: host.trim().toLowerCase() || "unknown",
    repository: linked.repository.trim().toLowerCase(),
    number: linked.number,
  };
}

export const threadPullRequestKeyOf = (key: ThreadPullRequestKeySource) => {
  const normalized = normalizeThreadPullRequestKey(key);
  return `${normalized.host}/${normalized.repository}#${normalized.number}`;
};

export const threadPullRequestKeysEqual = (
  left: ThreadPullRequestKeySource,
  right: ThreadPullRequestKeySource,
) => threadPullRequestKeyOf(left) === threadPullRequestKeyOf(right);

export function threadPullRequestsOf(thread: {
  readonly pullRequests?: ReadonlyArray<ThreadPullRequestLink> | undefined;
  readonly linkedPullRequest?: ThreadLinkedPullRequest | null | undefined;
}): ReadonlyArray<ThreadPullRequestLink> {
  if (thread.pullRequests !== undefined) return thread.pullRequests;
  const linked = thread.linkedPullRequest;
  return linked == null
    ? []
    : [
        {
          ...legacyThreadPullRequestKey(linked),
          url: linked.url,
          source: "manual",
          linkedAt: "1970-01-01T00:00:00.000Z",
          snapshot: null,
          stack: null,
        },
      ];
}

export function applyThreadPullRequestLinkUpdate(
  thread: OrchestrationV2AppThread,
  updated: ThreadPullRequestLink,
): OrchestrationV2AppThread {
  let replaced = false;
  return {
    ...thread,
    pullRequests: threadPullRequestsOf(thread).flatMap((link) => {
      if (!threadPullRequestKeysEqual(link, updated)) return [link];
      if (replaced) return [];
      replaced = true;
      return [updated];
    }),
  };
}
