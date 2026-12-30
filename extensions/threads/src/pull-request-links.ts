import {
  CommandId,
  linkOriginIsFenced,
  type OrchestrationV2AppThread,
  PullRequestState,
  PullRequestWatchUntil,
  ThreadId,
  ThreadPullRequestLinkSource,
  type ThreadPullRequestLink,
  TrimmedNonEmptyString,
} from "@unblock/orchestration-contracts";
import {
  normalizeThreadPullRequestKey,
  threadPullRequestKeysEqual,
  threadPullRequestsOf,
  visibleThreadPullRequests,
} from "@unblock/orchestration/sourceControl/threadPullRequests";
import * as ThreadFolders from "@unblock/orchestration/host/thread-folders";
import type { Caller } from "@unblock/contracts/caller";
import { Command, ExtensionPoint, Registry } from "@unblock/sdk";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { type Drive, linkedPerson, newId, notMoved, refuse, threadOf } from "./commands.ts";
import * as PullRequests from "./pull-requests.ts";

export const MAX_PULL_REQUESTS = 20;

const PullRequestName = TrimmedNonEmptyString.check(Schema.isMaxLength(2_048)).annotate({
  description: "Its number in the thread's repository, such as 12, or its URL.",
});

const Target = Schema.Struct({
  threadId: Schema.optional(ThreadId.annotate({ description: "Omit for your own thread." })),
  pullRequest: PullRequestName,
});

const Named = Schema.Struct({
  host: Schema.String,
  repository: Schema.String,
  number: Schema.Int,
  url: Schema.String,
});

const Link = Command.make("threads.linkPullRequest", {
  title: "Link a pull request to a thread",
  description:
    "Ties a pull request of the thread's repository to it; threads.list with pullRequest finds its threads.",
  access: "write",
  expose: ["palette", "cli", "agent"],
  input: Target,
  output: Schema.Struct({ pullRequest: Named, alreadyLinked: Schema.Boolean }),
});

const Unlink = Command.make("threads.unlinkPullRequest", {
  title: "Unlink a pull request from a thread",
  description: "Removes a pull request's link and watch from a thread.",
  access: "write",
  expose: ["palette", "cli", "agent"],
  input: Target,
  output: Schema.Struct({ wasLinked: Schema.Boolean }),
});

const List = Command.make("threads.pullRequests", {
  title: "List a thread's pull requests",
  description: "A thread's pull requests, their last known state, and which it watches.",
  access: "read",
  expose: ["palette", "cli", "agent"],
  acceptsLinks: true,
  input: Schema.Struct({
    threadId: Schema.optional(ThreadId.annotate({ description: "Omit for your own thread." })),
  }),
  output: Schema.Struct({
    pullRequests: Schema.Array(
      Schema.Struct({
        ...Named.fields,
        source: ThreadPullRequestLinkSource,
        watching: Schema.Boolean,
        state: Schema.NullOr(PullRequestState),
        title: Schema.NullOr(Schema.String),
        isDraft: Schema.NullOr(Schema.Boolean),
        headBranch: Schema.NullOr(Schema.String),
        baseBranch: Schema.NullOr(Schema.String),
      }),
    ),
  }),
});

const Watch = Command.make("threads.watchPullRequest", {
  title: "Watch a pull request for a thread",
  description:
    "Wakes the thread when its pull request's checks finish, a review or comment arrives, or it merges or closes; links it first. End your turn after. watching false stops.",
  access: "write",
  expose: ["palette", "cli", "agent", "link"],
  input: Schema.Struct({
    ...Target.fields,
    watching: Schema.optional(Schema.Boolean.annotate({ description: "Default true." })),
    until: Schema.optional(
      PullRequestWatchUntil.annotate({
        description: "How long the thread stays working: checks (default) or merged.",
      }),
    ),
  }),
  output: Schema.Struct({
    pullRequest: Named,
    watching: Schema.Boolean,
    wasWatching: Schema.Boolean,
    state: Schema.optional(
      Schema.Literals(["merged", "closed"]).annotate({
        description: "It already ended, so nothing is watched.",
      }),
    ),
  }),
});

const pageOf = (url: string) => {
  const parsed = URL.parse(url);
  if (parsed === null) return null;
  parsed.hash = "";
  parsed.search = "";
  parsed.pathname = parsed.pathname.replace(/\/+$/, "");
  return parsed.href;
};

/** The thread's link `pullRequest` names without asking a host: by number or by URL. */
const linkNamed = (links: ReadonlyArray<ThreadPullRequestLink>, pullRequest: string) => {
  const number = /^#?([1-9]\d{0,9})$/.exec(pullRequest)?.[1];
  const page = number === undefined ? pageOf(pullRequest) : null;
  const found = links.filter((link) =>
    number !== undefined
      ? link.number === Number(number)
      : page !== null && pageOf(link.url) === page,
  );
  return found.length > 1
    ? refuse(
        `${pullRequest} names more than one of the thread's pull requests. Name it by its URL.`,
      )
    : Effect.succeed(found[0]);
};

const namedOf = (link: Pick<ThreadPullRequestLink, "host" | "repository" | "number" | "url">) => ({
  ...normalizeThreadPullRequestKey(link),
  url: link.url,
});

/** A thread from a link below full access reads as no account until a person here adopts it. */
export const signedOut = ({ linkOrigin }: Pick<OrchestrationV2AppThread, "linkOrigin">) =>
  linkOrigin !== undefined && linkOriginIsFenced(linkOrigin);

const sourceOf = (caller: Caller): ThreadPullRequestLinkSource =>
  caller.who === "agent" && !linkedPerson(caller) ? "agent" : "manual";

export const register = Effect.fnUntraced(function* ({ threadRecord, mayDrive, dispatch }: Drive) {
  const registry = yield* Registry;
  const sql = yield* SqlClient.SqlClient;

  const contributions = ExtensionPoint.contributions(PullRequests.point).pipe(
    Effect.provideService(Registry, registry),
  );

  const folderOf = Effect.fnUntraced(function* (threadId: ThreadId) {
    const [folder] = yield* ThreadFolders.ofThread(threadId).pipe(
      Effect.provideService(SqlClient.SqlClient, sql),
      Effect.orElseSucceed((): ReadonlyArray<string> => []),
    );
    return folder ?? (yield* refuse(`Thread ${threadId} has no folder.`));
  });

  const named = Effect.fnUntraced(function* (folder: string, pullRequest: string) {
    const hosts = (yield* contributions).flatMap(({ implementation }) =>
      implementation.name === undefined ? [] : [implementation.name],
    );
    for (const name of hosts) {
      const found = yield* name({ cwd: folder, pullRequest }).pipe(
        Effect.mapError((unavailable) => new Command.Failure({ reason: unavailable.detail })),
      );
      if (found !== null) return found;
    }
    return yield* refuse(
      hosts.length === 0
        ? "No extension reads pull requests. Turn on source-control."
        : `No code host Unblock reaches knows ${pullRequest} for ${folder}.`,
    );
  });

  const checksPending = Effect.fnUntraced(function* (folder: string, found: PullRequests.Named) {
    const readers = (yield* contributions).flatMap(({ implementation }) =>
      implementation.watchRead === undefined ? [] : [implementation.watchRead],
    );
    for (const watchRead of readers) {
      const read = yield* watchRead({
        cwd: folder,
        repository: found.repository,
        number: found.number,
        fresh: true,
      }).pipe(Effect.option);
      if (read._tag === "Some") {
        return read.value.detail.checks.some((check) => check.status === "pending");
      }
    }
    return undefined;
  });

  yield* Command.handle(Link, (input, caller) =>
    Effect.gen(function* () {
      const threadId = yield* threadOf(caller, input.threadId);
      const thread = yield* mayDrive(caller, threadId, "linking a pull request to it");
      const links = visibleThreadPullRequests(threadPullRequestsOf(thread));
      if (links.length >= MAX_PULL_REQUESTS) {
        const linked = yield* linkNamed(links, input.pullRequest);
        if (linked !== undefined) return { pullRequest: namedOf(linked), alreadyLinked: true };
        return yield* refuse(
          `Thread ${threadId} is tied to ${MAX_PULL_REQUESTS} pull requests, the most a thread can have. Unlink one first.`,
        );
      }
      const found = yield* named(yield* folderOf(threadId), input.pullRequest);
      const key = normalizeThreadPullRequestKey(found);
      const pullRequest = { ...key, url: found.url };
      if (links.some((link) => threadPullRequestKeysEqual(link, key))) {
        return { pullRequest, alreadyLinked: true };
      }
      yield* dispatch({
        type: "thread.pull-request.link",
        commandId: CommandId.make(newId("command")),
        threadId,
        ...key,
        url: found.url,
        source: sourceOf(caller),
      });
      return { pullRequest, alreadyLinked: false };
    }),
  );

  yield* Command.handle(Unlink, (input, caller) =>
    Effect.gen(function* () {
      const threadId = yield* threadOf(caller, input.threadId);
      const thread = yield* mayDrive(caller, threadId, "unlinking a pull request from it");
      const link = yield* linkNamed(
        visibleThreadPullRequests(threadPullRequestsOf(thread)),
        input.pullRequest,
      );
      if (link === undefined) return { wasLinked: false };
      yield* dispatch({
        type: "thread.pull-request.unlink",
        commandId: CommandId.make(newId("command")),
        threadId,
        ...normalizeThreadPullRequestKey(link),
      });
      return { wasLinked: true };
    }),
  );

  yield* Command.handle(List, (input, caller) =>
    Effect.gen(function* () {
      const threadId = yield* threadOf(caller, input.threadId);
      const thread = yield* threadRecord(threadId);
      if (thread.deletedAt !== null) return yield* refuse(`Thread ${threadId} was not found.`);
      return {
        pullRequests: visibleThreadPullRequests(threadPullRequestsOf(thread)).map((link) => ({
          host: link.host.toLowerCase(),
          repository: link.repository.toLowerCase(),
          number: link.number,
          url: link.url,
          source: link.source,
          watching: link.watch !== undefined,
          state: link.snapshot?.state ?? null,
          title: link.snapshot?.title ?? null,
          isDraft: link.snapshot?.isDraft ?? null,
          headBranch: link.snapshot?.headBranch ?? null,
          baseBranch: link.snapshot?.baseBranch ?? null,
        })),
      };
    }),
  );

  yield* Command.handle(Watch, (input, caller) =>
    Effect.gen(function* () {
      const watching = input.watching ?? true;
      if (caller.who === "automation" || caller.who === "bot") {
        return yield* refuse(
          "Only a person or a thread's own agent watches a pull request for it, as a watch wakes the thread with messages of its own.",
        );
      }
      const threadId = yield* threadOf(caller, input.threadId);
      const thread = yield* mayDrive(
        caller,
        threadId,
        watching ? "watching a pull request for it" : "stopping a watch",
      );
      if (thread.workflowRun !== undefined) {
        return yield* refuse(
          `Thread ${threadId} is a step of ${thread.workflowRun.workflow}'s run ${thread.workflowRun.runId}, and a step watches no pull request: its run decides what it does.`,
        );
      }
      yield* notMoved(thread, watching ? "watching a pull request for it" : "stopping a watch");
      const links = visibleThreadPullRequests(threadPullRequestsOf(thread));
      const linked = yield* linkNamed(links, input.pullRequest);
      if (!watching) {
        if (linked === undefined)
          return yield* refuse(`Thread ${threadId} has no link to ${input.pullRequest}.`);
        if (linked.watch !== undefined) {
          yield* dispatch({
            type: "thread.pull-request.watch",
            commandId: CommandId.make(newId("command")),
            threadId,
            ...normalizeThreadPullRequestKey(linked),
            watching: false,
          });
        }
        return {
          pullRequest: namedOf(linked),
          watching: false,
          wasWatching: linked.watch !== undefined,
        };
      }
      if (signedOut(thread)) {
        return yield* refuse(
          `Thread ${threadId} was started through a link and reads code hosts as no account until a person here adopts it with threads.adopt, so it cannot watch a pull request yet.`,
        );
      }
      if (linked === undefined && links.length >= MAX_PULL_REQUESTS) {
        return yield* refuse(
          `Thread ${threadId} is tied to ${MAX_PULL_REQUESTS} pull requests, the most a thread can have. Unlink one first.`,
        );
      }
      const folder = yield* folderOf(threadId);
      const found = yield* named(folder, linked?.url ?? input.pullRequest);
      const key = normalizeThreadPullRequestKey(found);
      const pullRequest = { ...key, url: found.url };
      const wasWatching = links.some(
        (link) => threadPullRequestKeysEqual(link, key) && link.watch !== undefined,
      );
      if (found.state !== "open") {
        return { pullRequest, watching: false, wasWatching, state: found.state };
      }
      const pending = wasWatching ? undefined : yield* checksPending(folder, found);
      yield* dispatch({
        type: "thread.pull-request.watch",
        commandId: CommandId.make(newId("command")),
        threadId,
        ...key,
        watching: true,
        link: { url: found.url, source: sourceOf(caller) },
        ...(input.until === undefined ? {} : { until: input.until }),
        ...(pending === undefined ? {} : { checksPending: pending }),
      });
      return { pullRequest, watching: true, wasWatching };
    }),
  );
});
