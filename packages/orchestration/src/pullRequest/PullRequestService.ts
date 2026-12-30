// Stand-in for T3 Code's apps/server/src/pullRequest/PullRequestService.ts at commit b8dbec2cb908aaee156880c5237606370132cce8.
// A pull request's summary is what the host's PullRequestHost reads from the project's checkout, at the
// cadence the host keeps; nothing else of upstream's service is here. Refreshing after a turn and the
// linked-threads notice do nothing, and no merge or refresh is announced: the host's changes reach
// linked threads through the pull request sync instead.

import {
  type OrchestrationV2LinkOrigin,
  type ProjectId,
  PullRequestOperationError,
  type PullRequestRef,
  type PullRequestSummary,
  SourceControlProviderKind,
} from "@unblock/orchestration-contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as PullRequestHost from "../host/pull-request-host.ts";
import * as ProjectStore from "../orchestration/ProjectStore.ts";
import { sourceControlDefinitions } from "../sourceControl/sourceControlDefinitions.ts";

export interface PullRequestMergeEvent extends PullRequestRef {
  readonly mergedAt: string;
}

export class PullRequestService extends Context.Service<
  PullRequestService,
  {
    readonly summary: (
      input: PullRequestRef & { readonly linkOrigin: OrchestrationV2LinkOrigin | undefined },
      options?: {
        readonly recoverTransientFailure?: boolean;
        readonly bypassCache?: boolean;
      },
    ) => Effect.Effect<PullRequestSummary, PullRequestOperationError>;
    readonly subscribeMerges: Effect.Effect<
      Stream.Stream<PullRequestMergeEvent>,
      never,
      Scope.Scope
    >;
    readonly subscribeRefreshes: Stream.Stream<number>;
    readonly notifyLinkedThreadsChanged: Effect.Effect<void>;
    readonly refreshAfterTurn: (
      projectId: ProjectId,
      options?: { readonly pushed?: boolean },
    ) => Effect.Effect<void>;
  }
>()("un/pullRequest/PullRequestService") {}

const failed = (detail: string) => new PullRequestOperationError({ operation: "summary", detail });

export const layer = Layer.effect(
  PullRequestService,
  Effect.gen(function* () {
    const host = yield* PullRequestHost.PullRequestHost;
    const projects = yield* ProjectStore.ProjectStoreV2;
    return PullRequestService.of({
      summary: (input, options) =>
        Effect.gen(function* () {
          const project = yield* projects.getShell(input.projectId).pipe(
            Effect.mapError((error) => failed(error.message)),
            Effect.map(Option.getOrUndefined),
          );
          if (project === undefined) return yield* failed("The project is gone.");
          const read = yield* host
            .read({
              cwd: project.workspaceRoot,
              repository: input.repository,
              number: input.number,
              linkOrigin: input.linkOrigin,
              fresh: options?.bypassCache === true,
            })
            .pipe(Effect.mapError((error) => failed(error.detail)));
          return {
            provider:
              sourceControlDefinitions.recognizeRemote(`https://${read.repositoryKey}`)?.kind ??
              SourceControlProviderKind.make("unknown"),
            projectId: input.projectId,
            repository: input.repository,
            number: read.number,
            title: read.title,
            url: read.url,
            state: read.state,
            isDraft: read.isDraft,
            headBranch: read.headBranch,
            baseBranch: read.baseBranch,
            closedAt: read.closedAt,
            mergedAt: read.mergedAt,
            updatedAt: read.updatedAt,
          } satisfies PullRequestSummary;
        }),
      subscribeMerges: Effect.succeed(Stream.empty),
      subscribeRefreshes: Stream.empty,
      notifyLinkedThreadsChanged: Effect.void,
      refreshAfterTurn: () => Effect.void,
    });
  }),
);
