// Stand-in for T3 Code's apps/server/src/orchestration-v2/PullRequestSyncReactor.ts at commit b8dbec2cb908aaee156880c5237606370132cce8.
// Keeps the snapshot of each pull request linked to a thread that is not settled, read through the
// host's PullRequestHost: a new link at once, a pull request the host says someone acted on at once,
// a thread's links once a run of it ends, and the rest each minute, the host deciding when a read reaches the code host. A merged pull
// request, and one closed a day ago, is not read again. A thread whose branch has a pull request is
// linked to it, as upstream links the one a thread opened. There are no watches, stacks, comment
// wake-ups or shell-command detection.

import {
  CommandId,
  type OrchestrationV2AppThread,
  type OrchestrationV2DomainEvent,
  type ThreadId,
  type ThreadPullRequestLink,
  type ThreadPullRequestSnapshot,
} from "@unblock/orchestration-contracts";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as PullRequestHost from "../host/pull-request-host.ts";
import { forkParked } from "../serverActivation.ts";
import {
  legacyThreadPullRequestKey,
  normalizeThreadPullRequestKey,
  threadPullRequestKeysEqual,
  threadPullRequestsOf,
  visibleThreadPullRequests,
} from "../sourceControl/threadPullRequests.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProjectStore from "./ProjectStore.ts";

export const QUIET_AFTER_MS = 30 * 60 * 1_000;
export const QUIET_SYNC_INTERVAL_MS = 5 * 60 * 1_000;
const CLOSED_FINAL_AFTER_MS = 24 * 60 * 60 * 1_000;
const FINISHED = new Set(["completed", "failed", "cancelled", "interrupted"]);

export class PullRequestSyncReactor extends Context.Service<
  PullRequestSyncReactor,
  { readonly start: () => Effect.Effect<void, never, Scope.Scope> }
>()("un/orchestration-v2/PullRequestSyncReactor") {}

type LinkedThread = Pick<
  OrchestrationV2AppThread,
  "id" | "projectId" | "settledOverride" | "settledAt" | "pullRequests" | "linkOrigin"
>;

const settled = (thread: LinkedThread) =>
  thread.settledOverride === "settled" || thread.settledAt !== null;

/** Whether a read can still change what is known: never for a merged one or one closed a day ago. */
const stillChanging = (link: ThreadPullRequestLink, nowMs: number) => {
  const snapshot = link.snapshot;
  if (snapshot === null || snapshot.state === "open") return true;
  if (snapshot.state === "merged") return false;
  const closedAt = Date.parse(snapshot.closedAt ?? "");
  return !Number.isFinite(closedAt) || nowMs - closedAt < CLOSED_FINAL_AFTER_MS;
};

const sameSnapshot = (
  previous: ThreadPullRequestSnapshot | null,
  next: Omit<ThreadPullRequestSnapshot, "syncedAt">,
) =>
  previous !== null &&
  previous.state === next.state &&
  previous.title === next.title &&
  previous.headBranch === next.headBranch &&
  previous.baseBranch === next.baseBranch &&
  previous.isDraft === next.isDraft &&
  previous.updatedAt === next.updatedAt &&
  (previous.closedAt ?? null) === (next.closedAt ?? null) &&
  (previous.mergedAt ?? null) === (next.mergedAt ?? null);

const logged = (what: string) =>
  Effect.catchCauseIf(
    (cause: Cause.Cause<unknown>) => !Cause.hasInterruptsOnly(cause),
    (cause) => Effect.logWarning(what, Cause.pretty(cause)),
  );

export const make = Effect.gen(function* () {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const host = yield* PullRequestHost.PullRequestHost;
  const random = yield* SecureRandom.SecureRandom;

  const commandId = (kind: string, threadId: ThreadId) =>
    Effect.map(random.uuidV4(), (uuid) =>
      CommandId.make(`server:pull-request-${kind}:${threadId}:${uuid}`),
    );

  const syncLink = Effect.fnUntraced(
    function* (thread: LinkedThread, link: ThreadPullRequestLink, fresh: boolean) {
      const project = Option.getOrUndefined(yield* projects.getShell(thread.projectId));
      if (project === undefined) return;
      const read = yield* host.read({
        cwd: project.workspaceRoot,
        repository: link.repository,
        number: link.number,
        linkOrigin: thread.linkOrigin,
        fresh,
      });
      const next = {
        state: read.state,
        title: read.title,
        headBranch: read.headBranch,
        baseBranch: read.baseBranch,
        isDraft: read.isDraft,
        updatedAt: read.updatedAt,
        closedAt: read.closedAt,
        mergedAt: read.mergedAt,
      };
      if (sameSnapshot(link.snapshot, next)) return;
      yield* orchestrator.dispatch({
        type: "thread.pull-request-link.sync",
        commandId: yield* commandId("sync", thread.id),
        threadId: thread.id,
        host: link.host,
        repository: link.repository,
        number: link.number,
        ...(read.url === link.url ? {} : { url: read.url }),
        snapshot: { ...next, syncedAt: DateTime.formatIso(yield* DateTime.now) },
        stack: link.stack,
      });
    },
    (effect, thread, link) =>
      effect.pipe(
        Effect.catchCauseIf(
          (cause) => !Cause.hasInterruptsOnly(cause),
          (cause) =>
            Effect.logDebug("pull request sync skipped", {
              threadId: thread.id,
              pullRequest: `${link.repository}#${link.number}`,
              cause: Cause.pretty(cause),
            }),
        ),
      ),
  );

  const syncThread = (
    thread: LinkedThread,
    which: (link: ThreadPullRequestLink) => boolean,
    fresh: boolean,
  ) =>
    Effect.gen(function* () {
      if (settled(thread)) return;
      const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
      yield* Effect.forEach(
        visibleThreadPullRequests(threadPullRequestsOf(thread)).filter(
          (link) => which(link) && stillChanging(link, nowMs),
        ),
        (link) => syncLink(thread, link, fresh),
        { concurrency: 4, discard: true },
      );
    });

  /** Links the pull request the thread's branch has, as a thread links one it opened. */
  const linkBranchPullRequest = (
    thread: LinkedThread & Pick<OrchestrationV2AppThread, "branchPullRequest">,
  ) =>
    Effect.gen(function* () {
      const branch = thread.branchPullRequest;
      if (branch == null || settled(thread)) return;
      const key = legacyThreadPullRequestKey(branch);
      if (threadPullRequestsOf(thread).some((link) => threadPullRequestKeysEqual(link, key))) {
        return;
      }
      yield* orchestrator.dispatch({
        type: "thread.pull-request.link",
        commandId: yield* commandId("link", thread.id),
        threadId: thread.id,
        ...key,
        url: branch.url,
        source: "created",
      });
    });

  const linkedThreads = projections
    .getThreadsWithPullRequests(undefined, { includeArchived: false })
    .pipe(Effect.orElseSucceed(() => []));

  const processEvent = (event: OrchestrationV2DomainEvent) => {
    if (event.type === "run.updated" && FINISHED.has(event.payload.status)) {
      return projections.getThreadsWithPullRequests(event.threadId).pipe(
        Effect.orElseSucceed(() => []),
        Effect.flatMap((threads) =>
          Effect.forEach(threads, (thread) => syncThread(thread, () => true, true), {
            discard: true,
          }),
        ),
      );
    }
    if (event.type !== "thread.pull-request-synced") return Effect.void;
    const thread = event.payload;
    return linkBranchPullRequest(thread).pipe(
      Effect.andThen(syncThread(thread, (link) => link.snapshot === null, true)),
    );
  };

  const sweep = Effect.gen(function* () {
    const threads = yield* linkedThreads;
    yield* Effect.forEach(threads, (thread) => syncThread(thread, () => true, false), {
      concurrency: 4,
      discard: true,
    });
  });

  const changed = (change: PullRequestHost.Change) =>
    Effect.gen(function* () {
      const key = normalizeThreadPullRequestKey(change);
      const threads = yield* linkedThreads;
      yield* Effect.forEach(
        threads,
        (thread) => syncThread(thread, (link) => threadPullRequestKeysEqual(link, key), true),
        { concurrency: 4, discard: true },
      );
    });

  const start: PullRequestSyncReactor["Service"]["start"] = () =>
    Effect.gen(function* () {
      yield* forkParked(
        Stream.runForEach(orchestrator.streamReactorEvents("lifecycle"), (event) =>
          processEvent(event).pipe(logged("pull request link failed")),
        ),
      );
      yield* forkParked(
        Stream.runForEach(host.changes, (change) =>
          changed(change).pipe(logged("pull request change failed")),
        ),
      );
      yield* forkParked(
        sweep.pipe(
          logged("pull request sync sweep failed"),
          Effect.repeat(Schedule.spaced("1 minute")),
          Effect.delay("1 minute"),
          Effect.asVoid,
        ),
      );
    });

  return { start } satisfies PullRequestSyncReactor["Service"];
});
