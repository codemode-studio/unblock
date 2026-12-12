import {
  PullRequestActor,
  PullRequestCheck,
  PullRequestChecksState,
  PullRequestComment,
  PullRequestLabel,
  PullRequestMergeability,
  PullRequestReviewDecision,
  PullRequestReviewThread,
  PullRequestState,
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
  author: Schema.NullOr(Schema.String),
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
  author: Schema.NullOr(PullRequestActor),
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
  reviewThreads: Schema.Array(PullRequestReviewThread),
  comments: Schema.Int,
});
export type Detail = typeof Detail.Type;

export const entryOf = (pullRequest: ProviderChangeRequest): Entry => ({
  number: pullRequest.number,
  title: pullRequest.title,
  url: pullRequest.url,
  state: pullRequest.state,
  isDraft: pullRequest.isDraft,
  author: pullRequest.author?.login ?? null,
  headBranch: pullRequest.headBranch,
  baseBranch: pullRequest.baseBranch,
  updatedAt: pullRequest.updatedAt,
  ...(pullRequest.reviewDecision === undefined
    ? {}
    : { reviewDecision: pullRequest.reviewDecision }),
  ...(pullRequest.checksState === undefined ? {} : { checksState: pullRequest.checksState }),
});

export const detailOf = (
  detail: ProviderChangeRequestDetail,
  activity: ProviderChangeRequestActivity,
): Detail => ({
  ...entryOf(detail),
  author: detail.author,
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
  reviewThreads: activity.reviewThreads,
  comments: activity.commentCount,
});
