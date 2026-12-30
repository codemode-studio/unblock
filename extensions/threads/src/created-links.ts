import {
  CommandId,
  isOrchestrationV2WorkActive,
  isProviderNativeSubagentThread,
  type OrchestrationV2AppThread,
  type OrchestrationV2TurnItem,
  ThreadId,
} from "@unblock/orchestration-contracts";
import {
  normalizeThreadPullRequestKey,
  threadPullRequestKeyOf,
  threadPullRequestKeysEqual,
  threadPullRequestsOf,
  visibleThreadPullRequests,
} from "@unblock/orchestration/sourceControl/threadPullRequests";
import * as ThreadFolders from "@unblock/orchestration/host/thread-folders";
import { readsSignedOut } from "@unblock/orchestration/host/pull-request-host";
import * as Orchestrator from "@unblock/orchestration/orchestration/Orchestrator";
import { Command, ExtensionPoint, Registry } from "@unblock/sdk";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

import { type Drive, newId } from "./commands.ts";
import { MAX_ISSUES } from "./issue-links.ts";
import * as Issues from "./issues.ts";
import { MAX_PULL_REQUESTS } from "./pull-request-links.ts";
import * as PullRequests from "./pull-requests.ts";
import type { ToolCall } from "./tool-calls.ts";

type Opened = Pick<PullRequests.Named, "host" | "repository" | "number" | "url">;

const LinkCreated = Command.make("threads.linkCreated", {
  title: "Link what a thread opened",
  description:
    "Ties what a thread's agent just opened to it and the threads it works for. Extensions call it.",
  access: "write",
  expose: [],
  input: Schema.Struct({
    threadId: ThreadId,
    pullRequest: Schema.optional(
      Schema.Struct({
        host: Schema.String,
        repository: Schema.String,
        number: Schema.Int,
        url: Schema.String,
      }),
    ),
    issue: Schema.optional(Issues.Issue),
  }),
  output: Schema.Struct({}),
});

const finishedCall = (item: OrchestrationV2TurnItem): ToolCall | undefined => {
  if (item.type !== "command_execution" && item.type !== "dynamic_tool") return undefined;
  if (isOrchestrationV2WorkActive(item.status) || item.startedAt === null) return undefined;
  if (item.output === undefined) return undefined;
  const call = { startedAt: DateTime.toEpochMillis(item.startedAt), output: item.output };
  return item.type === "command_execution"
    ? { ...call, type: "shell", command: item.input }
    : item.toolName === null
      ? undefined
      : { ...call, type: "tool", name: item.toolName, input: item.input };
};

export const register = Effect.fnUntraced(function* ({ threadRecord, mayDrive, dispatch }: Drive) {
  const registry = yield* Registry;
  const sql = yield* SqlClient.SqlClient;
  const orchestrator = yield* Orchestrator.OrchestratorV2;

  /**
   * The threads that show what `threadId`'s agent opened: its own, unless it is a provider's own
   * subagent, whose thread only shows its work, and each thread it is a task of. None at all when
   * one of them reads code hosts as no account.
   */
  const threadsShowing = Effect.fnUntraced(function* (threadId: ThreadId) {
    const showing: Array<OrchestrationV2AppThread> = [];
    let next: ThreadId | null = threadId;
    while (next !== null && !showing.some(({ id }) => id === next)) {
      const thread: OrchestrationV2AppThread = yield* threadRecord(next);
      if (readsSignedOut(thread)) return [];
      if (thread.deletedAt === null && !isProviderNativeSubagentThread(thread)) {
        showing.push(thread);
      }
      next =
        thread.lineage.relationshipToParent === "subagent" ? thread.lineage.parentThreadId : null;
    }
    return showing;
  });

  /** `source` names what opened them, so the same one never links twice. */
  const link = Effect.fnUntraced(function* (
    threadId: ThreadId,
    source: string,
    opened: {
      readonly pullRequests: ReadonlyArray<Opened>;
      readonly issues: ReadonlyArray<Issues.Issue>;
    },
  ) {
    for (const thread of yield* threadsShowing(threadId)) {
      const linked = threadPullRequestsOf(thread);
      let room = MAX_PULL_REQUESTS - visibleThreadPullRequests(linked).length;
      for (const found of opened.pullRequests) {
        const key = normalizeThreadPullRequestKey(found);
        if (linked.some((each) => threadPullRequestKeysEqual(each, key)) || room-- <= 0) continue;
        yield* dispatch({
          type: "thread.pull-request.link",
          commandId: CommandId.make(
            `server:created-link:${thread.id}:${source}:${threadPullRequestKeyOf(key)}`,
          ),
          threadId: thread.id,
          ...key,
          url: found.url,
          source: "created",
        });
      }
      room = MAX_ISSUES - (thread.issues?.length ?? 0);
      for (const issue of opened.issues) {
        if (room-- <= 0) break;
        yield* dispatch({
          type: "thread.issue.link",
          commandId: CommandId.make(`server:created-link:${thread.id}:${source}:${issue.url}`),
          threadId: thread.id,
          projectId: thread.projectId,
          ...issue,
          source: "agent",
        });
      }
    }
  });

  yield* Command.handle(LinkCreated, ({ threadId, pullRequest, issue }, caller) =>
    Effect.gen(function* () {
      yield* mayDrive(caller, threadId, "linking what it opened to it");
      yield* link(threadId, newId("command"), {
        pullRequests: pullRequest === undefined ? [] : [pullRequest],
        issues: issue === undefined ? [] : [issue],
      });
      return {};
    }),
  );

  const pullRequestsCreated = ExtensionPoint.contributions(PullRequests.point).pipe(
    Effect.map((all) => all.flatMap(({ implementation }) => implementation.created ?? [])),
    Effect.provideService(Registry, registry),
  );
  const issuesCreated = ExtensionPoint.contributions(Issues.point).pipe(
    Effect.map((all) => all.flatMap(({ implementation }) => implementation.created ?? [])),
    Effect.provideService(Registry, registry),
  );

  const openedBy = (item: OrchestrationV2TurnItem, call: ToolCall) =>
    Effect.gen(function* () {
      if ((yield* threadsShowing(item.threadId)).length === 0) return;
      const [folder] = yield* ThreadFolders.ofThread(item.threadId).pipe(
        Effect.provideService(SqlClient.SqlClient, sql),
      );
      if (folder === undefined) return;
      const opened = yield* Effect.all({
        pullRequests: Effect.flatMap(pullRequestsCreated, (all) =>
          Effect.forEach(all, (created) => created({ cwd: folder, call })),
        ),
        issues: Effect.flatMap(issuesCreated, (all) =>
          Effect.forEach(all, (created) => created({ folder, call })),
        ),
      });
      const pullRequests = opened.pullRequests.flat();
      const issues = opened.issues.flat();
      if (pullRequests.length + issues.length === 0) return;
      yield* link(item.threadId, item.id, { pullRequests, issues });
    }).pipe(
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.interrupt
          : Effect.logWarning(`Could not link what thread ${item.threadId} opened`, cause),
      ),
    );

  yield* orchestrator.streamReactorEvents("withTurnItems").pipe(
    Stream.filterMap((event) => {
      if (event.type !== "turn-item.updated") return Result.failVoid;
      const call = finishedCall(event.payload);
      return call === undefined ? Result.failVoid : Result.succeed({ item: event.payload, call });
    }),
    Stream.runForEach(({ item, call }) => openedBy(item, call)),
    Effect.catchCause((cause) =>
      Cause.hasInterruptsOnly(cause)
        ? Effect.interrupt
        : Effect.logWarning("Threads no longer link what their agents open", cause),
    ),
    Effect.forkScoped,
  );
});
