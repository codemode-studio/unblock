// Stand-in for T3 Code's packages/client-runtime/src/threadPullRequests.ts at commit 21ac11ad4208a8f314f0a03a0fb1349bc3569169.
// Its source-control clients are not in this build: no code host fills a thread's pull requests yet.

import type { ThreadPullRequestLink } from "@unblock/orchestration-contracts";

export const threadPullRequestsOf = (thread: {
  readonly pullRequests?: ReadonlyArray<ThreadPullRequestLink> | undefined;
}): ReadonlyArray<ThreadPullRequestLink> => thread.pullRequests ?? [];

export const isThreadPullRequestDismissed = (
  links: ReadonlyArray<ThreadPullRequestLink>,
  url: string,
): boolean =>
  links.some(
    (link) => link.source === "stack-dismissed" && link.url.toLowerCase() === url.toLowerCase(),
  );
