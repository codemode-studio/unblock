// Stand-in for T3 Code's apps/server/src/orchestration-v2/PullRequestWatchReactor.ts at commit b8dbec2cb908aaee156880c5237606370132cce8.
// Weighs each watched pull request with upstream's ported rules (`pullRequestWatch.ts`) and records
// what it found with upstream's `thread.pull-request-watch.sync`, which wakes the thread with a
// message. Reads go through the host's PullRequestHost, which reads each pull request once for every
// thread that watches it, on its own cadence and budget. Nothing runs while no thread watches: one
// read of the projections at start restores the watches that exist, and the sweep, a minute apart,
// stops once none is left. A new watch is read at once, as upstream reads it for its baseline, from
// what the watch command just read when that is still good, and a pull request someone acted on
// here is read again. A merge made as the account the host reads with ends a watch without waking
// its thread, as that account's own comments never wake it, whichever read sees it first. There are
// no fingerprints, wakes combined across pull requests, or merge-command detection in shells.

import {
  CommandId,
  MessageId,
  type OrchestrationV2Notification,
  type ThreadPullRequestLink,
  type ThreadPullRequestWatch,
} from "@unblock/orchestration-contracts";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as PullRequestHost from "../host/pull-request-host.ts";
import { forkParked } from "../serverActivation.ts";
import {
  normalizeThreadPullRequestKey,
  threadPullRequestKeyOf,
  visibleThreadPullRequests,
} from "../sourceControl/threadPullRequests.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProjectStore from "./ProjectStore.ts";
import {
  evaluatePullRequestWatch,
  pullRequestWatchEndMessage,
  pullRequestWatchMessage,
} from "./pullRequestWatch.ts";

/** How often watched pull requests are asked for; the host reads one only when its cadence says. */
export const SWEEP_INTERVAL = "1 minute";
/** Failed reads in a row after which a watch stops and says so. */
export const READ_FAILURE_LIMIT = 8;
const GROUP_READS = 4;

interface Target {
  readonly thread: ProjectionStore.ProjectionThreadPullRequests;
  readonly link: ThreadPullRequestLink;
  readonly watch: ThreadPullRequestWatch;
}

interface Wake {
  readonly text: string;
  readonly notification: OrchestrationV2Notification;
}

const canonical = (value: unknown): string =>
  Array.isArray(value)
    ? `[${value.map(canonical).join(",")}]`
    : typeof value === "object" && value !== null
      ? `{${Object.entries(value)
          .filter(([, each]) => each !== undefined)
          .toSorted(([left], [right]) => left.localeCompare(right))
          .map(([key, each]) => `${JSON.stringify(key)}:${canonical(each)}`)
          .join(",")}}`
      : JSON.stringify(value);

const seen = (threadId: string, link: ThreadPullRequestLink, watch: ThreadPullRequestWatch) =>
  `${threadId} ${threadPullRequestKeyOf(link)} ${watch.startedAt}`;

const endsWithoutRead = ({ thread }: Target) =>
  thread.handoff?.state === "departed" ||
  thread.settledOverride === "settled" ||
  thread.settledAt !== null ||
  thread.lineage.relationshipToParent === "subagent";

const mergedByReader = (detail: PullRequestHost.WatchDetail) =>
  detail.state === "merged" &&
  detail.viewer != null &&
  detail.mergedBy?.login.toLowerCase() === detail.viewer.toLowerCase();

const logged = (what: string, target: Target) =>
  Effect.catchCauseIf(
    (cause: Cause.Cause<unknown>) => !Cause.hasInterruptsOnly(cause),
    (cause) =>
      Effect.logDebug(what, {
        threadId: target.thread.id,
        pullRequest: threadPullRequestKeyOf(target.link),
        cause: Cause.pretty(cause),
      }),
  );

const stopped = (target: Target, why: string): Wake => ({
  text: `Unblock stopped watching pull request #${target.link.number} (${target.link.url}) because ${why} Check it yourself, and call threads_watchPullRequest only if it is still open.`,
  notification: {
    source: { kind: "monitor" },
    outcome: "failed",
    summary: `#${target.link.number}: stopped watching, could not read it`,
  },
});

export const make = Effect.gen(function* () {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const host = yield* PullRequestHost.PullRequestHost;
  const random = yield* SecureRandom.SecureRandom;
  const passes = yield* Semaphore.make(1);
  const failures = new Map<string, number>();
  const lastReads = new Map<string, number>();
  const read = new Set<string>();
  let running = false;
  let again = false;

  const watchRead = host.watchRead;
  if (watchRead === undefined) return { start: () => Effect.void };

  const record = Effect.fnUntraced(function* (
    target: Target,
    next: ThreadPullRequestWatch | null,
    wake?: Wake,
    endedWatch?: ThreadPullRequestWatch,
  ) {
    const uuid = yield* random.uuidV4();
    yield* orchestrator.dispatch({
      type: "thread.pull-request-watch.sync",
      commandId: CommandId.make(`server:pr-watch:${target.thread.id}:${uuid}`),
      threadId: target.thread.id,
      ...normalizeThreadPullRequestKey(target.link),
      startedAt: target.watch.startedAt,
      watch: next,
      ...(target.watch.checksPending === undefined
        ? {}
        : { checksPendingBefore: target.watch.checksPending }),
      ...(endedWatch === undefined ? {} : { endedWatch }),
      ...(wake === undefined
        ? {}
        : { wake: { ...wake, messageId: MessageId.make(`message:pr-watch:${uuid}`) } }),
    });
  });

  const readGroup = Effect.fnUntraced(function* (
    key: string,
    targets: ReadonlyArray<Target>,
    fresh: boolean,
  ) {
    const first = targets[0]!;
    const project = Option.getOrUndefined(yield* projects.getShell(first.thread.projectId));
    if (project === undefined) return;
    const exit = yield* Effect.exit(
      watchRead({
        cwd: project.workspaceRoot,
        repository: first.link.repository,
        number: first.link.number,
        linkOrigin: first.thread.linkOrigin,
        fresh,
      }),
    );
    for (const target of targets) read.add(seen(target.thread.id, target.link, target.watch));
    if (Exit.isFailure(exit)) {
      const error = Option.getOrUndefined(Cause.findErrorOption(exit.cause));
      if (error === undefined) return yield* Effect.failCause(exit.cause);
      const count = (failures.get(key) ?? 0) + 1;
      failures.set(key, count);
      yield* Effect.logDebug(
        `Could not read watched pull request #${first.link.number} of ${first.link.repository} (${count} in a row): ${error.detail}`,
      );
      if (error.signedOut !== true && count < READ_FAILURE_LIMIT) return;
      failures.delete(key);
      const why =
        error.signedOut === true
          ? `this machine can no longer read its repository as any account: ${error.detail}`
          : `reading it failed ${READ_FAILURE_LIMIT} times in a row: ${error.detail}`;
      yield* Effect.forEach(
        targets,
        (target) =>
          record(target, null, stopped(target, why)).pipe(logged("watch stop failed", target)),
        { discard: true },
      );
      return;
    }
    const { detail, remarks, readAt } = exit.value;
    if (lastReads.get(key) !== readAt) {
      lastReads.set(key, readAt);
      failures.delete(key);
    }
    const now = yield* Clock.currentTimeMillis;
    yield* Effect.forEach(
      targets,
      (target) => {
        if (detail.state !== "open") {
          return record(
            target,
            null,
            mergedByReader(detail)
              ? undefined
              : pullRequestWatchEndMessage({
                  number: target.link.number,
                  url: target.link.url,
                  detail,
                }),
          );
        }
        const report = evaluatePullRequestWatch(target.watch, detail, remarks, now);
        if (report.changes.length > 0) {
          const wake = pullRequestWatchMessage({
            number: target.link.number,
            url: target.link.url,
            baseBranch: detail.baseBranch,
            headSha: report.next.headSha,
            report,
          });
          return report.exhausted
            ? record(target, null, wake, report.next)
            : record(target, report.next, wake);
        }
        return canonical(report.next) === canonical(target.watch)
          ? Effect.void
          : record(target, report.next);
      },
      { discard: true },
    ).pipe(Effect.catchCauseIf((cause) => !Cause.hasInterruptsOnly(cause), Effect.logDebug));
    yield* Effect.logDebug(
      `Read watched pull request #${first.link.number} of ${first.link.repository}${fresh ? " fresh" : ""}`,
    );
  });

  /** Reads every watch, or only pull request `only`'s; says how many watches are left. */
  const pass = (only: string | undefined, fresh: boolean) =>
    passes.withPermits(1)(
      Effect.gen(function* () {
        const threads = yield* projections.getThreadsWithPullRequests();
        const targets: Array<Target> = threads.flatMap((thread) =>
          visibleThreadPullRequests(thread.pullRequests ?? []).flatMap((link) =>
            link.watch === undefined ? [] : [{ thread, link, watch: link.watch }],
          ),
        );
        const groups = new Map<string, Array<Target>>();
        let left = 0;
        for (const target of targets) {
          if (endsWithoutRead(target)) {
            yield* record(target, null).pipe(logged("watch stop failed", target));
            continue;
          }
          left += 1;
          if (target.thread.handoff?.state === "departing") continue;
          const pullRequest = threadPullRequestKeyOf(target.link);
          if (only !== undefined && pullRequest !== only) continue;
          const key = `${target.thread.projectId} ${pullRequest} ${PullRequestHost.readsSignedOut(target.thread)}`;
          groups.set(key, [...(groups.get(key) ?? []), target]);
        }
        if (only === undefined) {
          for (const key of failures.keys()) if (!groups.has(key)) failures.delete(key);
          for (const key of lastReads.keys()) if (!groups.has(key)) lastReads.delete(key);
          const current = new Set(
            targets.map((each) => seen(each.thread.id, each.link, each.watch)),
          );
          for (const key of read) if (!current.has(key)) read.delete(key);
        }
        yield* Effect.forEach(
          groups,
          ([key, members]) =>
            readGroup(key, members, fresh).pipe(logged("watch read failed", members[0]!)),
          { concurrency: GROUP_READS, discard: true },
        );
        return left;
      }),
    );

  const readNow = (pullRequest: string, fresh: boolean) =>
    pass(pullRequest, fresh).pipe(
      Effect.catchCauseIf(
        (cause) => !Cause.hasInterruptsOnly(cause),
        (cause) => Effect.logDebug("pull request watch read failed", Cause.pretty(cause)),
      ),
    );

  const start = () =>
    Effect.gen(function* () {
      const scope = yield* Effect.scope;
      const loop = Effect.gen(function* () {
        while (true) {
          again = false;
          const left = yield* pass(undefined, false).pipe(
            Effect.catchCauseIf(
              (cause) => !Cause.hasInterruptsOnly(cause),
              (cause) =>
                Effect.logWarning("pull request watch sweep failed", Cause.pretty(cause)).pipe(
                  Effect.as(1),
                ),
            ),
          );
          if (left === 0 && !again) {
            running = false;
            return;
          }
          yield* Effect.sleep(SWEEP_INTERVAL);
        }
      });
      const ensure = Effect.suspend(() => {
        again = true;
        if (running) return Effect.void;
        running = true;
        return Effect.asVoid(Effect.forkIn(loop, scope));
      });

      const restored = yield* Deferred.make<void>();
      yield* forkParked(
        Effect.gen(function* () {
          const threads = yield* projections
            .getThreadsWithPullRequests()
            .pipe(Effect.orElseSucceed(() => []));
          if (
            threads.some((thread) =>
              (thread.pullRequests ?? []).some((link) => link.watch !== undefined),
            )
          ) {
            yield* ensure;
          }
        }).pipe(Effect.ensuring(Deferred.succeed(restored, undefined))),
      );
      yield* forkParked(
        Stream.runForEach(orchestrator.streamReactorEvents("lifecycle"), (event) => {
          if (event.type !== "thread.pull-request-synced") return Effect.void;
          const unread = visibleThreadPullRequests(event.payload.pullRequests ?? []).flatMap(
            (link) =>
              link.watch === undefined || read.has(seen(event.threadId, link, link.watch))
                ? []
                : [threadPullRequestKeyOf(link)],
          );
          if (unread.length === 0) return Effect.void;
          return ensure.pipe(
            Effect.andThen(
              Effect.forkIn(
                Effect.forEach(new Set(unread), (each) => readNow(each, false), { discard: true }),
                scope,
              ),
            ),
            Effect.asVoid,
          );
        }),
      );
      yield* forkParked(
        Stream.runForEach(host.changes, (change) =>
          Effect.andThen(
            Deferred.await(restored),
            Effect.suspend(() =>
              running
                ? Effect.asVoid(
                    Effect.forkIn(
                      readNow(threadPullRequestKeyOf(normalizeThreadPullRequestKey(change)), true),
                      scope,
                    ),
                  )
                : Effect.void,
            ),
          ),
        ),
      );
    });

  return { start };
});
