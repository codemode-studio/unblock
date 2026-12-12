import type { PullRequestState } from "@unblock/orchestration-contracts";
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

export class PullRequestHostError extends Schema.TaggedError<PullRequestHostError>()(
  "PullRequestHostError",
  { detail: Schema.String },
) {
  override get message() {
    return this.detail;
  }
}

/**
 * How the orchestrator reaches the code hosts that hold its threads' pull
 * requests. The host decides how often it asks a code host: a read it answers
 * from what it read recently is as good as a new one, unless `fresh` says the
 * caller has reason to think it changed.
 */
export class PullRequestHost extends Context.Service<
  PullRequestHost,
  {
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
  }
>()("un/orchestration/host/PullRequestHost") {}

const none = new PullRequestHostError({ detail: "No code host is available to this kernel." });

/** No code host: no branch has a pull request, and reading one fails. */
export const layerNone = Layer.succeed(PullRequestHost, {
  branch: () => Effect.succeed(null),
  read: () => Effect.fail(none),
  changes: Stream.empty,
});
