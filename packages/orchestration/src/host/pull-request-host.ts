import {
  linkOriginIsFenced,
  type OrchestrationV2LinkOrigin,
  type PullRequestComment,
  type PullRequestDetail,
  type PullRequestState,
} from "@unblock/orchestration-contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

/** A pull request as the host reads it for a thread. */
export interface PullRequest {
  readonly number: number;
  readonly title: string;
  readonly url: string;
  readonly state: PullRequestState;
  readonly isDraft: boolean;
  readonly headBranch: string;
  readonly baseBranch: string;
  readonly updatedAt: string;
  readonly closedAt: string | null;
  readonly mergedAt: string | null;
  /** The repository's identity, such as `github.com/donnes/monodrive`. */
  readonly repositoryKey: string;
}

/** A pull request someone acted on here, so a thread linked to it reads it again now. */
export interface Change {
  readonly host: string;
  readonly repository: string;
  readonly number: number;
}

/** A pull request a thread may be tied to, as its host names it. */
export interface Named {
  readonly host: string;
  /** `owner/name`, as the thread's links key it. */
  readonly repository: string;
  readonly number: number;
  readonly url: string;
  readonly title: string;
  readonly state: PullRequestState;
}

/** What a watch weighs: the pull request's state, head, checks and conflicts. */
export type WatchDetail = Pick<
  PullRequestDetail,
  | "capabilities"
  | "headSha"
  | "checks"
  | "mergeability"
  | "viewer"
  | "author"
  | "rebaseRequired"
  | "mergeQueueRemoval"
  | "state"
  | "baseBranch"
  | "mergeCommitSha"
  | "mergedBy"
>;

/** A pull request as a watch reads it: its detail, and its comments and reviews when all were read. */
export interface WatchRead {
  readonly detail: WatchDetail;
  readonly remarks: ReadonlyArray<PullRequestComment> | null;
  /** When the host was asked, so an answer kept from an earlier read is told from a new one. */
  readonly readAt: number;
}

export class PullRequestHostError extends Schema.TaggedError<PullRequestHostError>()(
  "PullRequestHostError",
  {
    detail: Schema.String,
    /** The host cannot be read as any account for this checkout, so trying again does not help. */
    signedOut: Schema.optional(Schema.Boolean),
  },
) {
  override get message() {
    return this.detail;
  }
}

/**
 * What reads code hosts as this machine's accounts. It decides how often it asks
 * one: a read it answers from what it read recently is as good as a new one,
 * unless `fresh` says the caller has reason to think it changed.
 */
export interface CodeHost {
  /** The pull request of `branch` in the repository at `cwd`, open first; null when it has none. */
  readonly branch: (input: {
    readonly cwd: string;
    readonly branch: string;
    readonly fresh: boolean;
  }) => Effect.Effect<PullRequest | null, PullRequestHostError>;
  /** Pull request `number` of `repository` (`owner/name`), reached from the checkout at `cwd`. */
  readonly read: (input: {
    readonly cwd: string;
    readonly repository: string;
    readonly number: number;
    readonly fresh: boolean;
  }) => Effect.Effect<PullRequest, PullRequestHostError>;
  readonly changes: Stream.Stream<Change>;
  /**
   * The pull request `pullRequest` names (its number, or its URL) in the repository at `cwd`,
   * read from its host; null when this host does not reach that repository.
   */
  readonly name?: (input: {
    readonly cwd: string;
    readonly pullRequest: string;
  }) => Effect.Effect<Named | null, PullRequestHostError>;
  /** Pull request `number` of `repository` as a watch weighs it, read as `read` does. */
  readonly watchRead?: (input: {
    readonly cwd: string;
    readonly repository: string;
    readonly number: number;
    readonly fresh: boolean;
  }) => Effect.Effect<WatchRead, PullRequestHostError>;
}

/** A read made for a thread, which says where the thread came from. */
type ForThread<Read> = Read extends (input: infer Input) => infer Answer
  ? (input: Input & { readonly linkOrigin: OrchestrationV2LinkOrigin | undefined }) => Answer
  : never;

/**
 * How the orchestrator reaches the code hosts that hold its threads' pull
 * requests. A thread from a link below full access reads them as no account
 * until a person here adopts it: its branch has no pull request, and reading
 * one fails as `signedOut`.
 */
export class PullRequestHost extends Context.Service<
  PullRequestHost,
  {
    readonly branch: ForThread<CodeHost["branch"]>;
    readonly read: ForThread<CodeHost["read"]>;
    readonly watchRead?: ForThread<NonNullable<CodeHost["watchRead"]>>;
    readonly changes: CodeHost["changes"];
  }
>()("un/orchestration/host/PullRequestHost") {}

/** Whether a thread came from a link below full access and nobody here adopted it. */
export const readsSignedOut = ({
  linkOrigin,
}: {
  readonly linkOrigin?: OrchestrationV2LinkOrigin | undefined;
}) => linkOrigin !== undefined && linkOriginIsFenced(linkOrigin);

const withheld = new PullRequestHostError({
  detail:
    "The thread was started through a link below full access and reads code hosts as no account until a person here adopts it.",
  signedOut: true,
});

export const layer = ({ branch, read, watchRead, changes }: CodeHost) =>
  Layer.succeed(PullRequestHost, {
    branch: ({ linkOrigin, ...input }) =>
      readsSignedOut({ linkOrigin }) ? Effect.succeed(null) : branch(input),
    read: ({ linkOrigin, ...input }) =>
      readsSignedOut({ linkOrigin }) ? Effect.fail(withheld) : read(input),
    ...(watchRead === undefined
      ? {}
      : {
          watchRead: ({ linkOrigin, ...input }) =>
            readsSignedOut({ linkOrigin }) ? Effect.fail(withheld) : watchRead(input),
        }),
    changes,
  });

const none = new PullRequestHostError({ detail: "No code host is available to this kernel." });

/** No code host: no branch has a pull request, and reading one fails. */
export const layerNone = layer({
  branch: () => Effect.succeed(null),
  read: () => Effect.fail(none),
  changes: Stream.empty,
});
