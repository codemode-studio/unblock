import {
  PullRequestActor,
  PullRequestCheck,
  PullRequestChecksState,
  PullRequestComment,
  PullRequestLabel,
  PullRequestMergeability,
  PullRequestMergeCapabilities,
  PullRequestReviewDecision,
  PullRequestReviewThread,
  PullRequestState,
  PullRequestViewerPermissions,
} from "@unblock/orchestration-contracts";
import type {
  ProviderChangeRequest,
  ProviderChangeRequestActivity,
  ProviderChangeRequestDetail,
} from "@unblock/source-control-core/server/PullRequestProvider";
import * as Schema from "effect/Schema";

const Time = Schema.NullOr(Schema.String);

/** A pull request as a listing shows it. */
export const Entry = Schema.Struct({
  number: Schema.Int,
  title: Schema.String,
  url: Schema.String,
  state: PullRequestState,
  isDraft: Schema.Boolean,
  author: Schema.NullOr(PullRequestActor),
  headBranch: Schema.String,
  baseBranch: Schema.String,
  updatedAt: Schema.String,
  reviewDecision: Schema.optional(Schema.NullOr(PullRequestReviewDecision)),
  checksState: Schema.optional(Schema.NullOr(PullRequestChecksState)),
});
export type Entry = typeof Entry.Type;

/** A pull request with its checks, reviews and review threads. */
export const Detail = Schema.Struct({
  ...Entry.fields,
  body: Schema.String,
  headSha: Schema.optional(Schema.NullOr(Schema.String)),
  mergeability: PullRequestMergeability,
  additions: Schema.Int,
  deletions: Schema.Int,
  changedFiles: Schema.Int,
  createdAt: Schema.String,
  mergedAt: Time,
  closedAt: Time,
  labels: Schema.Array(PullRequestLabel),
  reviewers: Schema.Array(PullRequestActor),
  checks: Schema.Array(PullRequestCheck),
  reviews: Schema.Array(PullRequestComment),
  comments: Schema.optional(Schema.Array(PullRequestComment)),
  reviewThreads: Schema.Array(PullRequestReviewThread),
  commentCount: Schema.Int,
  mergeCapabilities: Schema.optional(PullRequestMergeCapabilities),
  viewerPermissions: Schema.optional(PullRequestViewerPermissions),
  mergeBlocked: Schema.optional(
    Schema.String.annotate({
      description: "Why it cannot be merged now, such as failing checks. Absent when it can.",
    }),
  ),
});
export type Detail = typeof Detail.Type;

export const entryOf = (pullRequest: ProviderChangeRequest): Entry => ({
  number: pullRequest.number,
  title: pullRequest.title,
  url: pullRequest.url,
  state: pullRequest.state,
  isDraft: pullRequest.isDraft,
  author: pullRequest.author,
  headBranch: pullRequest.headBranch,
  baseBranch: pullRequest.baseBranch,
  updatedAt: pullRequest.updatedAt,
  ...(pullRequest.reviewDecision === undefined
    ? {}
    : { reviewDecision: pullRequest.reviewDecision }),
  ...(pullRequest.checksState === undefined ? {} : { checksState: pullRequest.checksState }),
});

const mergeBlockedOf = (
  detail: ProviderChangeRequestDetail,
  activity: ProviderChangeRequestActivity,
) => {
  if (detail.state === "merged") return "Merged";
  if (detail.state === "closed") return "Closed";
  if (detail.isDraft) return "Draft";
  if (detail.mergeability === "conflicting") return "Merge conflicts";
  if (detail.checksState === "failing") return "Checks failed";
  if (detail.checksState === "pending") return "Checks in progress";
  if (detail.reviewDecision === "changes-requested") return "Changes requested";
  if (activity.reviewThreads.some((thread) => !thread.isResolved && !thread.isOutdated)) {
    return "Unresolved comments";
  }
  if (detail.reviewDecision === "review-required") return "Review required";
  if (detail.viewerPermissions?.actions.includes("merge") === false) {
    return "You cannot merge into " + detail.baseBranch;
  }
  if (detail.mergeability !== "mergeable" || detail.headSha == null) {
    return "Merge status unavailable";
  }
  return undefined;
};

export const detailOf = (
  detail: ProviderChangeRequestDetail,
  activity: ProviderChangeRequestActivity,
): Detail => {
  const mergeBlocked = mergeBlockedOf(detail, activity);
  return {
    ...entryOf(detail),
    body: detail.body,
    ...(detail.headSha === undefined ? {} : { headSha: detail.headSha }),
    mergeability: detail.mergeability,
    additions: detail.additions,
    deletions: detail.deletions,
    changedFiles: detail.changedFiles,
    createdAt: detail.createdAt,
    mergedAt: detail.mergedAt,
    closedAt: detail.closedAt,
    labels: detail.labels,
    reviewers: detail.reviewers,
    checks: detail.checks.map(({ name, status, description, url, required, placeholder }) => ({
      name,
      status,
      description,
      url,
      ...(required === undefined ? {} : { required }),
      ...(placeholder === undefined ? {} : { placeholder }),
    })),
    reviews: activity.comments.filter((comment) => comment.kind === "review"),
    comments: activity.comments.filter((comment) => comment.kind === "issue-comment"),
    reviewThreads: activity.reviewThreads,
    commentCount: activity.commentCount,
    mergeCapabilities: detail.mergeCapabilities,
    viewerPermissions: detail.viewerPermissions,
    ...(mergeBlocked === undefined ? {} : { mergeBlocked }),
  };
};
