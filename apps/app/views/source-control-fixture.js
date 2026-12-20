function mergeStatus(request) {
  if (request.state === "merged") return "Merged";
  if (request.state === "closed") return "Closed";
  if (request.isDraft) return "Draft";
  if (request.mergeability === "conflicting") return "Merge conflicts";
  if (request.checksState === "failing") return "Checks failed";
  if (request.checksState === "pending") return "Checks in progress";
  if (request.reviewDecision === "changes-requested") return "Changes requested";
  if (request.reviewThreads.some((thread) => !thread.isResolved && !thread.isOutdated))
    return "Unresolved comments";
  if (request.reviewDecision === "review-required") return "Review required";
  if (request.mergeability !== "mergeable") return "Merge status unavailable";
}

function revert(items, request, now) {
  const root = request.url.slice(0, request.url.lastIndexOf("/") + 1);
  let number = request.number + 1;
  while (Object.values(items).some((item) => item.pullRequest?.url === root + number)) number++;
  const url = root + number;
  const pullRequest = {
    ...request,
    number,
    url,
    state: "open",
    title: 'Revert "' + request.title + '"',
    body: "Reverts #" + request.number + ".",
    headBranch: "revert-" + request.number,
    additions: request.deletions,
    deletions: request.additions,
    reviewDecision: "review-required",
    checksState: "pending",
    createdAt: now,
    updatedAt: now,
    closedAt: null,
    mergedAt: null,
    reviews: [],
    reviewThreads: [],
    commentCount: 0,
    checks: request.checks.map((check) => ({
      ...check,
      description: "In progress",
      status: "pending",
      url: null,
    })),
  };
  items[url] = { pullRequest, issues: [] };
  return pullRequest;
}

function fixture(items, { threadId, tab, now }, getGit, notify) {
  const current = items[threadId];
  const syncLinked = () => {
    if (!notify) return;
    const hasPullRequest = Boolean(current?.pullRequest && !current?.unlinked);
    const activeIssues = (current?.issues ?? []).filter(
      (issue) => !current?.unlinkedIssues?.has(issue.url),
    );
    notify({ hasPullRequest, hasLinkedItems: hasPullRequest || activeIssues.length > 0 });
  };
  const issues = (current?.issues ?? []).filter((issue) => !current.unlinkedIssues?.has(issue.url));
  const related = new Map();
  for (const issue of issues) {
    for (const ref of issue.linkedPullRequests) {
      if (ref.url !== current?.pullRequest?.url) related.set(ref.url, ref);
    }
  }
  const owner =
    tab.kind === "pull-request" && tab.url
      ? Object.keys(items).find((id) => items[id].pullRequest?.url === tab.url)
      : threadId;
  const data = items[owner];
  const git = getGit(owner);
  const request = !tab.url && data?.unlinked ? undefined : data?.pullRequest;
  return {
    request,
    detached: current?.unlinked,
    refreshed: data?.refreshed,
    reverted: data?.reverted,
    issues,
    issue: current?.issues?.find((issue) => issue.url === tab.url),
    refreshedIssue: current?.refreshedIssue,
    refreshIssue(issue) {
      current.refreshedIssue = issue.url;
    },
    setIssueLinked(issue, linked) {
      const unlinked = (current.unlinkedIssues ??= new Set());
      if (linked) unlinked.delete(issue.url);
      else unlinked.add(issue.url);
      syncLinked();
    },
    related: Array.from(related.values()),
    primary: current === data && !current?.unlinked,
    logs: data?.checkLogs,
    blocked: request && mergeStatus(request),
    unlink() {
      current.unlinked = git.pullRequest;
      git.pullRequest = null;
      syncLinked();
    },
    relink() {
      git.pullRequest = current.unlinked;
      current.unlinked = null;
      syncLinked();
    },
    refresh() {
      data.refreshed = now;
      if (request.checksState !== "pending") return;
      for (const check of request.checks) {
        if (check.status === "pending") {
          check.status = "success";
          check.description = "Passed";
        }
      }
      request.checksState = "passing";
      const summary = data.unlinked ?? git?.pullRequest;
      if (summary) summary.checks = "passed";
    },
    revert() {
      return (data.reverted ??= revert(items, request, now));
    },
    reply(thread, body, done) {
      thread.comments.push({
        id: thread.id + "-reply-" + thread.comments.length,
        author: { login: "donnes", name: "Donald", avatarUrl: null },
        body,
        createdAt: now,
        url: null,
        canEdit: true,
      });
      request.commentCount++;
      done();
    },
    resolve(thread) {
      thread.isResolved = !thread.isResolved;
    },
    merge() {
      if (mergeStatus(request)) return;
      request.state = "merged";
      const summary = data.unlinked ?? git?.pullRequest;
      if (summary) summary.state = "merged";
      request.closedAt = now;
      request.mergedAt = now;
      for (const item of Object.values(items)) {
        for (const issue of item.issues) {
          for (const ref of issue.linkedPullRequests) {
            if (ref.url === request.url) ref.state = request.state;
          }
        }
      }
    },
  };
}

module.exports = fixture;
