import {
  CommandId,
  ThreadId,
  type ThreadIssueLink,
  threadIssueKeysEqual,
  TrimmedNonEmptyString,
} from "@unblock/orchestration-contracts";
import * as ThreadFolders from "@unblock/orchestration/host/thread-folders";
import { Command, ExtensionPoint, Registry } from "@unblock/sdk";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { type Drive, newId, refuse, threadOf } from "./commands.ts";
import * as Issues from "./issues.ts";

export const MAX_ISSUES = 20;

const IssueName = TrimmedNonEmptyString.check(Schema.isMaxLength(2_048)).annotate({
  description: "The issue's key in the thread's repository, such as 12, or its URL.",
});

const Target = Schema.Struct({
  threadId: Schema.optional(ThreadId.annotate({ description: "Omit for your own thread." })),
  issue: IssueName,
});

const Link = Command.make("threads.linkIssue", {
  title: "Link an issue to a thread",
  description:
    "Ties an issue to a thread, which then shows it; threads.list with issue finds the issue's threads.",
  access: "write",
  expose: ["palette", "cli", "agent"],
  input: Target,
  output: Schema.Struct({ issue: Issues.Issue, alreadyLinked: Schema.Boolean }),
});

const Unlink = Command.make("threads.unlinkIssue", {
  title: "Unlink an issue from a thread",
  description: "Removes an issue's link from a thread. The issue itself is not changed.",
  access: "write",
  expose: ["palette", "cli", "agent"],
  input: Target,
  output: Schema.Struct({ wasLinked: Schema.Boolean }),
});

const pageOf = (url: string) => {
  const parsed = URL.parse(url);
  if (parsed === null) return null;
  parsed.hash = "";
  parsed.pathname = parsed.pathname.replace(/\/+$/, "");
  return parsed.href;
};

/** The thread's link `issue` names without asking a tracker: by URL, key or display key. */
const linkNamed = (links: ReadonlyArray<ThreadIssueLink>, issue: string) => {
  const page = pageOf(issue);
  const found = links.filter(
    (link) =>
      link.key === issue ||
      link.displayKey === issue ||
      (page !== null && pageOf(link.url) === page),
  );
  return found.length > 1
    ? refuse(`${issue} names more than one of the thread's issues. Name it by its URL.`)
    : Effect.succeed(found[0]);
};

export const register = Effect.fnUntraced(function* ({ mayDrive, dispatch }: Drive) {
  const registry = yield* Registry;
  const sql = yield* SqlClient.SqlClient;

  const named = Effect.fnUntraced(function* (folder: string, issue: string) {
    const trackers = yield* ExtensionPoint.contributions(Issues.point).pipe(
      Effect.provideService(Registry, registry),
    );
    for (const tracker of trackers) {
      const found = yield* tracker.implementation
        .name({ folder, issue })
        .pipe(
          Effect.mapError((unavailable) => new Command.Failure({ reason: unavailable.reason })),
        );
      if (found !== null) return found;
    }
    return yield* refuse(
      trackers.length === 0
        ? "No extension reads issues. Turn on source-control."
        : `No issue tracker Unblock reaches knows ${issue}.`,
    );
  });

  yield* Command.handle(Link, (input, caller) =>
    Effect.gen(function* () {
      const threadId = yield* threadOf(caller, input.threadId);
      const thread = yield* mayDrive(caller, threadId, "linking an issue to it");
      if ((thread.issues?.length ?? 0) >= MAX_ISSUES) {
        return yield* refuse(
          `Thread ${threadId} is tied to ${MAX_ISSUES} issues, the most a thread can have. Unlink one first.`,
        );
      }
      const [folder] = yield* ThreadFolders.ofThread(threadId).pipe(
        Effect.provideService(SqlClient.SqlClient, sql),
        Effect.orElseSucceed((): ReadonlyArray<string> => []),
      );
      if (folder === undefined) return yield* refuse(`Thread ${threadId} has no folder.`);
      const issue = yield* named(folder, input.issue);
      if ((thread.issues ?? []).some((link) => threadIssueKeysEqual(link, issue))) {
        return { issue, alreadyLinked: true };
      }
      yield* dispatch({
        type: "thread.issue.link",
        commandId: CommandId.make(newId("command")),
        threadId,
        projectId: thread.projectId,
        ...issue,
        source: caller.who === "agent" ? "agent" : "manual",
      });
      return { issue, alreadyLinked: false };
    }),
  );

  yield* Command.handle(Unlink, (input, caller) =>
    Effect.gen(function* () {
      const threadId = yield* threadOf(caller, input.threadId);
      const thread = yield* mayDrive(caller, threadId, "unlinking an issue from it");
      const link = yield* linkNamed(thread.issues ?? [], input.issue);
      if (link === undefined) return { wasLinked: false };
      yield* dispatch({
        type: "thread.issue.unlink",
        commandId: CommandId.make(newId("command")),
        threadId,
        tracker: link.tracker,
        host: link.host,
        scope: link.scope,
        key: link.key,
      });
      return { wasLinked: true };
    }),
  );
});
