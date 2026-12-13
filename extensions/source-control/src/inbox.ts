import * as InboxSource from "@unblock/extension-inbox/source";
import { ExtensionPoint } from "@unblock/sdk";
import * as Effect from "effect/Effect";

import type * as Accounts from "./accounts.ts";
import type * as Provider from "./provider.ts";
import * as PullRequestReads from "./pull-request-reads.ts";

/** Repositories one search names at most, as upstream's listing does. */
const CHUNK = 100;
/** Rows one search returns, the newest changed first. */
const ROWS = 100;

const STRENGTH: ReadonlyArray<InboxSource.Reason> = [
  "review_requested",
  "assigned",
  "mentioned",
  "authored",
];

interface Remote {
  readonly root: string;
  readonly host: string;
  readonly key: string;
  readonly repository: string;
  readonly kind: string | undefined;
}

export interface Options {
  /** The code host remote of a checkout, or null when it has none. */
  readonly remoteAt: (root: string) => Effect.Effect<Remote | null, unknown>;
  readonly providerFor: (
    kind: string | undefined,
    host: string,
  ) => Effect.Effect<Accounts.ProviderContribution, unknown>;
  readonly accountFor: (
    provider: Accounts.ProviderContribution,
    host: string,
    key: string,
  ) => Effect.Effect<Accounts.Chosen, { readonly reason: string }>;
  readonly connectionFor: (
    provider: Accounts.ProviderContribution,
    account: Provider.Account,
  ) => Effect.Effect<Provider.Connection, { readonly reason: string }>;
  /** The per-account pause and budget every read of the code hosts shares. */
  readonly accounts: PullRequestReads.Accounts;
}

interface Repository {
  readonly root: string;
  readonly repository: string;
  readonly project: string;
}

interface Group {
  readonly provider: Accounts.ProviderContribution;
  readonly host: string;
  readonly account: Accounts.Chosen;
  readonly repositories: Array<Repository>;
}

const chunks = <A>(all: ReadonlyArray<A>) =>
  Array.from({ length: Math.ceil(all.length / CHUNK) }, (_, index) =>
    all.slice(index * CHUNK, (index + 1) * CHUNK),
  );

/** Why a code host or an account refused a read: a provider's or a tracker's error, or a command's. */
interface Refused {
  readonly reason: string;
  readonly detail?: string;
  readonly retryAt?: number | undefined;
}

const pullRequests = (
  connection: Provider.Connection,
  group: Group,
  slice: ReadonlyArray<Repository>,
  involvement: "reviewing" | "authored",
) => {
  const api = connection.pullRequests;
  const across = api.listChangeRequestsAcross;
  const input = {
    cwd: slice[0]!.root,
    host: group.host,
    state: "open" as const,
    involvement,
    viewer: group.account.login,
    limit: ROWS,
  };
  const rows =
    across === undefined
      ? Effect.forEach(slice, (each) =>
          api
            .listChangeRequests({ ...input, repository: each.repository })
            .pipe(
              Effect.map((page) =>
                page.items.map((item) => ({ ...item, repository: each.repository })),
              ),
            ),
        ).pipe(Effect.map((pages) => pages.flat()))
      : across({ ...input, repositories: slice.map((each) => each.repository) }).pipe(
          Effect.map((page) => page.items),
        );
  return rows.pipe(
    Effect.map((items) =>
      items.map((item) => ({
        kind: "pull_request" as const,
        repository: item.repository,
        number: item.number,
        title: item.title,
        url: item.url,
        state: item.isDraft && item.state === "open" ? ("draft" as const) : item.state,
        reason: involvement === "reviewing" ? ("review_requested" as const) : ("authored" as const),
        updatedAt: item.updatedAt,
      })),
    ),
  );
};

const issues = (
  connection: Provider.Connection,
  group: Group,
  slice: ReadonlyArray<Repository>,
  involvement: "assigned" | "authored" | "mentioned",
) => {
  const tracker = connection.issues;
  if (tracker === undefined) return Effect.succeed([]);
  const input = {
    cwd: slice[0]!.root,
    host: group.host,
    involvement,
    viewer: group.account.login,
    state: "open" as const,
    limit: ROWS,
  };
  const across = tracker.listIssuesAcross;
  const rows =
    across === undefined
      ? Effect.forEach(slice, (each) =>
          tracker
            .listIssues({ ...input, scope: each.repository, sort: "updated" })
            .pipe(
              Effect.map((page) => page.items.map((item) => ({ ...item, scope: each.repository }))),
            ),
        ).pipe(Effect.map((pages) => pages.flat()))
      : across({ ...input, scopes: slice.map((each) => each.repository) });
  return rows.pipe(
    Effect.map((items) =>
      items.map((item) => ({
        kind: "issue" as const,
        repository: item.scope,
        number: Number(item.key),
        title: item.title,
        url: item.url,
        state: item.state.category === "closed" ? ("closed" as const) : ("open" as const),
        reason: involvement,
        updatedAt: item.updatedAt,
      })),
    ),
  );
};

/**
 * The code hosts' part of the inbox: over the repositories of the projects it
 * is given, read as the account each repository's choice names, the open
 * pull requests that ask the account's review or that it wrote, and the open
 * issues assigned to it, written by it or mentioning it. One search per kind
 * of involvement and per hundred repositories, counted in the account's
 * budget of reads beside threads' pull requests.
 */
export const register = Effect.fnUntraced(function* (options: Options) {
  const groupsOf = Effect.fnUntraced(function* (projects: ReadonlyArray<InboxSource.Project>) {
    const groups = new Map<string, Group>();
    const signedOut = new Map<string, string>();
    const seen = new Set<string>();
    for (const project of projects) {
      const remote = yield* options.remoteAt(project.folder).pipe(Effect.orElseSucceed(() => null));
      if (remote === null || seen.has(remote.key)) continue;
      seen.add(remote.key);
      const provider = yield* options
        .providerFor(remote.kind, remote.host)
        .pipe(Effect.orElseSucceed(() => undefined));
      if (provider === undefined) continue;
      const chosen = yield* options
        .accountFor(provider, remote.host, remote.key)
        .pipe(Effect.result);
      if (chosen._tag === "Failure") {
        signedOut.set(remote.host, chosen.failure.reason);
        continue;
      }
      const account = chosen.success;
      const id = `${account.host}/${account.login}`;
      const group = groups.get(id) ?? { provider, host: remote.host, account, repositories: [] };
      group.repositories.push({
        root: remote.root,
        repository: remote.repository,
        project: project.projectId,
      });
      groups.set(id, group);
    }
    return { groups, signedOut };
  });

  const readGroup = (group: Group, fresh: boolean): Effect.Effect<InboxSource.AccountRead> => {
    const account = `${group.host}/${group.account.login}`;
    return Effect.gen(function* () {
      const token = yield* group.account.token.pipe(Effect.result);
      if (token._tag === "Failure") return { account, error: token.failure.reason };
      const connection = yield* options.connectionFor(group.provider, group.account);
      const slices = chunks(group.repositories);
      const ifIssues = (count: number) => (connection.issues === undefined ? 0 : count);
      const reads =
        (connection.pullRequests.listChangeRequestsAcross === undefined
          ? 2 * group.repositories.length
          : 2 * slices.length) +
        (connection.issues?.listIssuesAcross === undefined
          ? ifIssues(3 * group.repositories.length)
          : ifIssues(3 * slices.length));
      const refused = yield* PullRequestReads.take(options.accounts, account, reads, fresh);
      if (refused !== undefined) return { account, error: refused };
      const found = yield* Effect.forEach(
        slices,
        (slice) =>
          Effect.all(
            [
              pullRequests(connection, group, slice, "reviewing"),
              pullRequests(connection, group, slice, "authored"),
              issues(connection, group, slice, "assigned"),
              issues(connection, group, slice, "mentioned"),
              issues(connection, group, slice, "authored"),
            ],
            { concurrency: "unbounded" },
          ),
        { concurrency: 1 },
      );
      const projectOf = new Map(
        group.repositories.map((each) => [each.repository.toLowerCase(), each.project]),
      );
      const strongest = new Map<string, InboxSource.Found>();
      for (const item of found.flat(2)) {
        const key = `${item.kind}:${item.repository.toLowerCase()}#${item.number}`;
        const held = strongest.get(key);
        if (held !== undefined && STRENGTH.indexOf(held.reason) <= STRENGTH.indexOf(item.reason))
          continue;
        const project = projectOf.get(item.repository.toLowerCase());
        strongest.set(key, { ...item, ...(project === undefined ? {} : { project }) });
      }
      return { account, items: [...strongest.values()] };
    }).pipe(
      Effect.catch((error: Refused) =>
        Effect.gen(function* () {
          if (error.reason === "rate-limited") {
            yield* PullRequestReads.pause(options.accounts, account, error.retryAt);
          }
          return { account, error: error.detail ?? error.reason };
        }),
      ),
    );
  };

  yield* ExtensionPoint.contribute(InboxSource.point, {
    descriptor: { title: "Code hosts" },
    implementation: {
      read: ({ projects, fresh }) =>
        Effect.gen(function* () {
          const { groups, signedOut } = yield* groupsOf(projects);
          const reads = yield* Effect.forEach(
            [...groups.values()],
            (group) => readGroup(group, fresh),
            {
              concurrency: "unbounded",
            },
          );
          return [...reads, ...[...signedOut].map(([host, error]) => ({ account: host, error }))];
        }),
    },
  });
});
