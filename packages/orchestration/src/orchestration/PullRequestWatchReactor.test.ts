import {
  ProjectId,
  ThreadId,
  type ThreadPullRequestLink,
  type ThreadPullRequestWatch,
} from "@unblock/orchestration-contracts";
import { assert, it } from "@effect/vitest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as PullRequestHost from "../host/pull-request-host.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as PullRequestWatchReactor from "./PullRequestWatchReactor.ts";

const STARTED = "2026-12-13T12:00:00.000Z";
const projectId = ProjectId.make("project:vorea");
const threadId = ThreadId.make("thread:vorea");

const watch: ThreadPullRequestWatch = {
  startedAt: STARTED,
  headSha: "aaaaaaaaaa",
  failedChecks: [],
  passed: false,
  passedChecks: [],
  remarksThrough: STARTED,
  remarkIds: [],
  conflicting: false,
  wakes: 0,
};

const link: ThreadPullRequestLink = {
  host: "github.com",
  repository: "donnes/vorea",
  number: 7,
  url: "https://github.com/donnes/vorea/pull/7",
  source: "agent",
  linkedAt: STARTED,
  snapshot: null,
  stack: null,
  watch,
};

const read = (readAt: number): PullRequestHost.WatchRead => ({
  detail: {
    capabilities: {
      diff: true,
      comment: true,
      actions: [],
      mergeMethods: [],
      search: false,
      review: { inlineComment: false, reply: false, resolve: false, verdicts: [] },
      reviewers: { request: false, listCandidates: false },
    },
    headSha: "aaaaaaaaaa",
    checks: [],
    mergeability: "mergeable",
    author: { login: "donnes-work", name: null, avatarUrl: null },
    viewer: "donnes",
    state: "open",
    baseBranch: "main",
  },
  remarks: [],
  readAt,
});

const failed = (signedOut?: boolean) =>
  new PullRequestHost.PullRequestHostError({
    detail: "GitHub did not answer.",
    ...(signedOut === undefined ? {} : { signedOut }),
  });

type Answer = PullRequestHost.WatchRead | PullRequestHost.PullRequestHostError;

/**
 * Runs the reactor over one watching thread whose host answers each read with the next of
 * `answers`, a sweep a minute apart, and returns whether each watch it ended woke the thread.
 */
const sweep = (answers: ReadonlyArray<Answer>) =>
  Effect.gen(function* () {
    let watching = true;
    let next = 0;
    const ended: Array<{ readonly woke: boolean }> = [];
    let dispatched = 0;
    const layer = Layer.mergeAll(
      Layer.mock(Orchestrator.OrchestratorV2)({
        streamDomainEvents: Stream.never,
        dispatch: (command) =>
          Effect.sync(() => {
            dispatched += 1;
            if (command.type === "thread.pull-request-watch.sync" && command.watch === null) {
              ended.push({ woke: command.wake !== undefined });
              watching = false;
            }
            return { sequence: dispatched, storedEvents: [] };
          }),
      }),
      Layer.mock(ProjectionStore.ProjectionStoreV2)({
        getThreadsWithPullRequests: () =>
          Effect.sync(() => [
            {
              id: threadId,
              projectId,
              lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
              linkOrigin: undefined,
              settledOverride: null,
              settledAt: null,
              pullRequests: [watching ? link : { ...link, watch: undefined }],
            },
          ]),
      }),
      Layer.mock(ProjectStore.ProjectStoreV2)({
        getShell: () =>
          Effect.succeed(
            Option.some({
              id: projectId,
              title: "vorea",
              workspaceRoot: "/work/vorea",
              defaultModelSelection: null,
              scripts: [],
              createdAt: STARTED,
              updatedAt: STARTED,
            }),
          ),
      }),
      Layer.succeed(PullRequestHost.PullRequestHost, {
        branch: () => Effect.succeed(null),
        read: () => Effect.fail(failed()),
        changes: Stream.never,
        watchRead: () =>
          Effect.suspend(() => {
            const answer = answers[Math.min(next++, answers.length - 1)]!;
            return answer instanceof PullRequestHost.PullRequestHostError
              ? Effect.fail(answer)
              : Effect.succeed(answer);
          }),
      }),
      Layer.mock(SecureRandom.SecureRandom)({
        uuidV4: () => Effect.sync(() => `uuid-${dispatched}`),
      }),
    );
    yield* Effect.scoped(
      Effect.gen(function* () {
        const reactor = yield* PullRequestWatchReactor.make;
        yield* reactor.start();
        for (let minute = 0; minute < answers.length; minute++) {
          yield* TestClock.adjust(PullRequestWatchReactor.SWEEP_INTERVAL);
        }
      }),
    ).pipe(Effect.provide(layer));
    return ended;
  });

const failing = Array.from({ length: PullRequestWatchReactor.READ_FAILURE_LIMIT }, () => failed());

it.effect(
  "stops a watch whose reads keep failing while answers kept from its last read come between",
  () =>
    Effect.gen(function* () {
      const kept = read(1);
      const ended = yield* sweep([kept, ...failing.flatMap((each) => [each, kept])]);
      assert.deepEqual(ended, [{ woke: true }]);
    }),
);

it.effect(
  "keeps a watch through failed reads that are not final, and stops at once at a final one",
  () =>
    Effect.gen(function* () {
      const recovering = yield* sweep([...failing.slice(1), read(2), read(2)]);
      assert.deepEqual(recovering, []);
      const signedOut = yield* sweep([read(1), failed(true)]);
      assert.deepEqual(signedOut, [{ woke: true }]);
    }),
);
