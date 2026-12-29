import type * as InboxSource from "@unblock/extension-inbox/source";
import { IssueTrackerKind, SourceControlProviderKind } from "@unblock/orchestration-contracts";
import { IssueTrackerError } from "@unblock/source-control-core/server/IssueTracker";
import { PullRequestProviderError } from "@unblock/source-control-core/server/PullRequestProvider";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";
import { describe, expect, it } from "vite-plus/test";

import * as Inbox from "../src/inbox.ts";
import * as PullRequestReads from "../src/pull-request-reads.ts";

const REFUSED =
  "The listed users and repositories cannot be searched either because the resources do not exist or you do not have permission to view them.";
const ACCOUNT = "github.com/donnes";
const MINUTE = 60_000;

const repositoriesNamed = (count: number) =>
  Array.from({ length: count }, (_, index) => `donnes/fsearch-${index}`);

/** A host whose searches refuse any that names a repository in `hidden`, as GitHub does, and that counts them. */
const host = (hidden: Set<string>) => {
  const searched: Array<ReadonlyArray<string>> = [];
  const refuses = (repositories: ReadonlyArray<string>) => {
    searched.push(repositories);
    return repositories.some((repository) => hidden.has(repository));
  };
  const searches: Inbox.Searches = {
    pullRequests: {
      listChangeRequests: () => Effect.die("read across"),
      listChangeRequestsAcross: (input) =>
        refuses(input.repositories)
          ? Effect.fail(
              new PullRequestProviderError({
                provider: SourceControlProviderKind.make("github"),
                operation: "listChangeRequestsAcross",
                reason: "failed",
                detail: REFUSED,
              }),
            )
          : Effect.succeed({ items: [], truncated: false }),
    },
    issues: {
      listIssues: () => Effect.die("read across"),
      listIssuesAcross: (input) =>
        refuses(input.scopes)
          ? Effect.fail(
              new IssueTrackerError({
                tracker: IssueTrackerKind.make("github"),
                operation: "listIssuesAcross",
                reason: "failed",
                detail: REFUSED,
              }),
            )
          : Effect.succeed({ items: [], truncated: false }),
    },
  };
  return { searches, searched };
};

const source = (searches: Inbox.Searches, accounts = PullRequestReads.makeAccounts()) =>
  Inbox.make({
    remoteAt: (root) =>
      Effect.succeed({
        root,
        host: "github.com",
        key: `github.com/${root.slice(1)}`,
        repository: root.slice(1),
        kind: "github",
      }),
    providerFor: () => Effect.succeed("github"),
    accountFor: () =>
      Effect.succeed({ host: "github.com", login: "donnes", token: Effect.succeed("token") }),
    connectionFor: () => Effect.succeed(searches),
    currentNames: () => Effect.succeed((repository) => repository),
    accounts,
  });

const read = (
  implementation: InboxSource.Implementation,
  repositories: ReadonlyArray<string>,
  fresh = false,
) =>
  Effect.map(
    implementation.read({
      projects: repositories.map((repository) => ({
        projectId: `project-${repository}`,
        folder: `/${repository}`,
      })),
      fresh,
    }),
    ({ accounts }) => {
      const [account] = accounts;
      if (account === undefined || "error" in account) return { error: account?.error };
      return {
        read: account.repositories.filter((each) => !("error" in each)).length,
        unread: account.repositories.flatMap((each) =>
          "error" in each ? [{ repository: each.repository, error: each.error }] : [],
        ),
      };
    },
  );

const run = <A, E>(effect: Effect.Effect<A, E>) =>
  Effect.runPromise(effect.pipe(Effect.provide(TestClock.layer())));

describe("the code hosts' inbox source", () => {
  it("finds the one repository of a hundred an account cannot search within one read's budget, and reads the rest", async () => {
    const outcome = await run(
      Effect.gen(function* () {
        const all = repositoriesNamed(100);
        const { searches, searched } = host(new Set([all[37]!]));
        const accounts = PullRequestReads.makeAccounts();
        const first = yield* read(source(searches, accounts), all);
        return {
          first,
          requests: searched.length,
          spent: accounts.spent.get(ACCOUNT)?.length,
        };
      }),
    );

    expect(outcome.first.read).toBe(99);
    expect(outcome.first.unread).toEqual([
      {
        repository: "donnes/fsearch-37",
        error: expect.stringContaining(`${ACCOUNT} cannot search donnes/fsearch-37: ${REFUSED}`),
      },
    ]);
    expect(outcome.requests).toBeLessThanOrEqual(PullRequestReads.READS_PER_MINUTE);
    expect(outcome.spent).toBe(outcome.requests);
  });

  it("leaves a repository it cannot search out of later reads, and tries it alone hourly and when the projects change", async () => {
    const outcome = await run(
      Effect.gen(function* () {
        const all = repositoriesNamed(3);
        const hidden = new Set([all[2]!]);
        const { searches, searched } = host(hidden);
        const inbox = source(searches);
        const count = <A, E>(effect: Effect.Effect<A, E>) =>
          Effect.gen(function* () {
            const before = searched.length;
            const result = yield* effect;
            return { result, requests: searched.length - before };
          });
        yield* read(inbox, all);
        yield* TestClock.adjust(5 * MINUTE);
        const next = yield* count(read(inbox, all));
        yield* TestClock.adjust(60 * MINUTE);
        const hourLater = yield* count(read(inbox, all));
        const added = yield* count(read(inbox, [...all, "donnes/bot-box"]));
        hidden.clear();
        yield* TestClock.adjust(60 * MINUTE);
        const seen = yield* count(read(inbox, [...all, "donnes/bot-box"]));
        return { next, hourLater, added, seen };
      }),
    );

    expect(outcome.next).toMatchObject({ requests: 5, result: { read: 2 } });
    expect(outcome.hourLater).toMatchObject({ requests: 6, result: { read: 2 } });
    expect(outcome.added).toMatchObject({ requests: 6, result: { read: 3 } });
    expect(outcome.seen).toMatchObject({ requests: 6, result: { read: 4, unread: [] } });
  });
});
