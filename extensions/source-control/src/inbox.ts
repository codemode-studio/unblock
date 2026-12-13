import * as InboxSource from "@unblock/extension-inbox/source";
import { ExtensionPoint } from "@unblock/sdk";
import * as Effect from "effect/Effect";

import type * as Accounts from "./accounts.ts";
import type * as Provider from "./provider.ts";
import * as PullRequestReads from "./pull-request-reads.ts";

const REPOSITORIES_PER_SEARCH = 100;
const ROWS_PER_SEARCH = 100;
const SEARCHES_PER_SLICE = 5;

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
  readonly remoteAt: (root: string) => Effect.Effect<Remote | null, unknown>;
  readonly providerFor: (
    kind: string | undefined,
    host: string,
  ) => Effect.Effect<Accounts.ProviderContribution, { readonly reason: string }>;
  readonly accountFor: (
    provider: Accounts.ProviderContribution,
    host: string,
    key: string,
  ) => Effect.Effect<Accounts.Chosen, { readonly reason: string }>;
  readonly connectionFor: (
    provider: Accounts.ProviderContribution,
    account: Provider.Account,
  ) => Effect.Effect<Provider.Connection, { readonly reason: string }>;
  readonly accounts: PullRequestReads.Accounts;
}

interface Placed {
  readonly root: string;
  readonly repository: string;
  readonly projects: Array<string>;
}

interface Group {
  readonly provider: Accounts.ProviderContribution;
  readonly host: string;
  readonly account: Accounts.Chosen;
  readonly repositories: Array<Placed>;
}

interface Refused {
  readonly reason: string;
  readonly detail?: string;
  readonly retryAt?: number | undefined;
}

type Involved = Omit<InboxSource.Found, "project">;

interface Search {
  readonly repositories: ReadonlyArray<string>;
  readonly items: ReadonlyArray<Involved>;
  readonly truncated: boolean;
}

const slicesOf = <A>(all: ReadonlyArray<A>) =>
  Array.from({ length: Math.ceil(all.length / REPOSITORIES_PER_SEARCH) }, (_, index) =>
    all.slice(index * REPOSITORIES_PER_SEARCH, (index + 1) * REPOSITORIES_PER_SEARCH),
  );

const lower = (repository: string) => repository.toLowerCase();

const whyRefused = (error: Refused) => error.detail ?? error.reason;

const accountWide = (error: Refused) =>
  error.reason === "rate-limited" || error.reason === "unauthenticated";

const pullRequestRow = (
  item: {
    readonly number: number;
    readonly title: string;
    readonly url: string;
    readonly state: "open" | "closed" | "merged";
    readonly isDraft: boolean;
    readonly updatedAt: string;
  },
  repository: string,
  involvement: "reviewing" | "authored",
): Involved => ({
  kind: "pull_request",
  repository,
  number: item.number,
  title: item.title,
  url: item.url,
  state: item.isDraft && item.state === "open" ? "draft" : item.state,
  reason: involvement === "reviewing" ? "review_requested" : "authored",
  updatedAt: item.updatedAt,
});

const pullRequests = (
  connection: Provider.Connection,
  group: Group,
  slice: ReadonlyArray<Placed>,
  involvement: "reviewing" | "authored",
): Effect.Effect<ReadonlyArray<Search>, Refused> => {
  const api = connection.pullRequests;
  const across = api.listChangeRequestsAcross;
  const input = {
    cwd: slice[0]!.root,
    host: group.host,
    state: "open" as const,
    involvement,
    viewer: group.account.login,
    limit: ROWS_PER_SEARCH,
  };
  return across === undefined
    ? Effect.forEach(slice, (each) =>
        api.listChangeRequests({ ...input, repository: each.repository }).pipe(
          Effect.map((page) => ({
            repositories: [each.repository],
            items: page.items.map((item) => pullRequestRow(item, each.repository, involvement)),
            truncated: page.truncated,
          })),
        ),
      )
    : across({
        ...input,
        repositories: slice.map((each) => each.repository),
        rowsOnly: true,
      }).pipe(
        Effect.map((page) => [
          {
            repositories: slice.map((each) => each.repository),
            items: page.items.map((item) => pullRequestRow(item, item.repository, involvement)),
            truncated: page.truncated,
          },
        ]),
      );
};

const issueRow = (
  item: {
    readonly key: string;
    readonly title: string;
    readonly url: string;
    readonly state: { readonly category: string };
    readonly updatedAt: string;
  },
  repository: string,
  involvement: "assigned" | "authored" | "mentioned",
): Involved => ({
  kind: "issue",
  repository,
  number: Number(item.key),
  title: item.title,
  url: item.url,
  state: item.state.category === "closed" ? "closed" : "open",
  reason: involvement,
  updatedAt: item.updatedAt,
});

const issues = (
  connection: Provider.Connection,
  group: Group,
  slice: ReadonlyArray<Placed>,
  involvement: "assigned" | "authored" | "mentioned",
): Effect.Effect<ReadonlyArray<Search>, Refused> => {
  const tracker = connection.issues;
  if (tracker === undefined) return Effect.succeed([]);
  const input = {
    cwd: slice[0]!.root,
    host: group.host,
    involvement,
    viewer: group.account.login,
    state: "open" as const,
    limit: ROWS_PER_SEARCH,
  };
  const across = tracker.listIssuesAcross;
  return across === undefined
    ? Effect.forEach(slice, (each) =>
        tracker.listIssues({ ...input, scope: each.repository, sort: "updated" }).pipe(
          Effect.map((page) => ({
            repositories: [each.repository],
            items: page.items.map((item) => issueRow(item, each.repository, involvement)),
            truncated: page.nextCursor !== null,
          })),
        ),
      )
    : across({ ...input, scopes: slice.map((each) => each.repository) }).pipe(
        Effect.map((page) => [
          {
            repositories: slice.map((each) => each.repository),
            items: page.items.map((item) => issueRow(item, item.scope, involvement)),
            truncated: page.truncated,
          },
        ]),
      );
};

const searchesOf = (connection: Provider.Connection, group: Group, slice: ReadonlyArray<Placed>) =>
  Effect.all(
    [
      pullRequests(connection, group, slice, "reviewing"),
      pullRequests(connection, group, slice, "authored"),
      issues(connection, group, slice, "assigned"),
      issues(connection, group, slice, "mentioned"),
      issues(connection, group, slice, "authored"),
    ],
    { concurrency: "unbounded" },
  ).pipe(Effect.map((all) => all.flat()));

const requestsFor = (connection: Provider.Connection, group: Group) => {
  const slices = slicesOf(group.repositories).length;
  const each = group.repositories.length;
  const pullRequestSearches =
    2 * (connection.pullRequests.listChangeRequestsAcross === undefined ? each : slices);
  const issueSearches =
    connection.issues === undefined
      ? 0
      : 3 * (connection.issues.listIssuesAcross === undefined ? each : slices);
  return pullRequestSearches + issueSearches;
};

const repositoryReads = (
  repositories: ReadonlyArray<Placed>,
  searches: ReadonlyArray<Search>,
): ReadonlyArray<InboxSource.RepositoryRead> => {
  const reachedBack = new Map<string, number>();
  const strongest = new Map<string, Involved>();
  for (const search of searches) {
    if (search.truncated && search.items.length > 0) {
      const oldest = Math.min(...search.items.map((item) => Date.parse(item.updatedAt)));
      for (const repository of search.repositories) {
        const key = lower(repository);
        reachedBack.set(key, Math.max(oldest, reachedBack.get(key) ?? Number.NEGATIVE_INFINITY));
      }
    }
    for (const item of search.items) {
      const key = `${item.kind}:${lower(item.repository)}#${item.number}`;
      const held = strongest.get(key);
      if (held === undefined || STRENGTH.indexOf(item.reason) < STRENGTH.indexOf(held.reason)) {
        strongest.set(key, item);
      }
    }
  }
  const byRepository = new Map<string, Array<InboxSource.Found>>();
  const placed = new Map(repositories.map((each) => [lower(each.repository), each]));
  for (const item of strongest.values()) {
    const key = lower(item.repository);
    const project = placed.get(key)?.projects[0];
    const listed = byRepository.get(key) ?? [];
    listed.push(project === undefined ? item : { ...item, project });
    byRepository.set(key, listed);
  }
  return repositories.map((each) => {
    const back = reachedBack.get(lower(each.repository));
    return {
      repository: each.repository,
      projects: each.projects,
      items: byRepository.get(lower(each.repository)) ?? [],
      reachedBack: back === undefined ? null : new Date(back).toISOString(),
    };
  });
};

const unreadAll = (
  repositories: ReadonlyArray<Placed>,
  error: string,
): ReadonlyArray<InboxSource.RepositoryRead> =>
  repositories.map((each) => ({ repository: each.repository, projects: each.projects, error }));

export const register = Effect.fnUntraced(function* (options: Options) {
  const groupsOf = Effect.fnUntraced(function* (projects: ReadonlyArray<InboxSource.Project>) {
    const groups = new Map<string, Group>();
    const placed = new Map<string, Placed>();
    const unplaced: Array<InboxSource.Unplaced> = [];
    for (const project of projects) {
      const remote = yield* options.remoteAt(project.folder).pipe(Effect.result);
      if (remote._tag === "Failure") {
        unplaced.push({
          name: project.folder,
          error: "Which repository this folder is a checkout of could not be read.",
        });
        continue;
      }
      if (remote.success === null) continue;
      const { host, key, kind, repository, root } = remote.success;
      const known = placed.get(key);
      if (known !== undefined) {
        if (!known.projects.includes(project.projectId)) known.projects.push(project.projectId);
        continue;
      }
      const provider = yield* options.providerFor(kind, host).pipe(Effect.result);
      if (provider._tag === "Failure") {
        unplaced.push({ name: host, error: provider.failure.reason });
        continue;
      }
      const chosen = yield* options
        .accountFor(provider.success, host, key)
        .pipe(Effect.result);
      if (chosen._tag === "Failure") {
        unplaced.push({ name: host, error: chosen.failure.reason });
        continue;
      }
      const account = chosen.success;
      const id = `${account.host}/${account.login}`;
      const group = groups.get(id) ?? {
        provider: provider.success,
        host,
        account,
        repositories: [],
      };
      const entry = { root, repository, projects: [project.projectId] };
      placed.set(key, entry);
      group.repositories.push(entry);
      groups.set(id, group);
    }
    return { groups: [...groups.values()], unplaced };
  });

  const readGroup = (group: Group, fresh: boolean): Effect.Effect<InboxSource.AccountRead> => {
    const account = `${group.host}/${group.account.login}`;
    return Effect.gen(function* () {
      const token = yield* group.account.token.pipe(Effect.result);
      if (token._tag === "Failure") return { account, error: token.failure.reason };
      const connection = yield* options.connectionFor(group.provider, group.account);
      const refused = yield* PullRequestReads.take(
        options.accounts,
        account,
        requestsFor(connection, group),
        fresh,
      );
      if (refused !== undefined) return { account, error: refused };
      const slices = yield* Effect.forEach(
        slicesOf(group.repositories),
        (slice) =>
          searchesOf(connection, group, slice).pipe(
            Effect.map((searches) => repositoryReads(slice, searches)),
            Effect.catch((error: Refused) =>
              accountWide(error)
                ? Effect.fail(error)
                : Effect.succeed(unreadAll(slice, whyRefused(error))),
            ),
          ),
        { concurrency: 1 },
      );
      return { account, repositories: slices.flat() };
    }).pipe(
      Effect.catch((error: Refused) =>
        Effect.gen(function* () {
          if (error.reason === "rate-limited") {
            yield* PullRequestReads.pause(options.accounts, account, error.retryAt);
          }
          return { account, error: whyRefused(error) };
        }),
      ),
    );
  };

  yield* ExtensionPoint.contribute(InboxSource.point, {
    descriptor: { title: "Code hosts" },
    implementation: {
      read: ({ projects, fresh }) =>
        Effect.gen(function* () {
          const { groups, unplaced } = yield* groupsOf(projects);
          const accounts = yield* Effect.forEach(groups, (group) => readGroup(group, fresh), {
            concurrency: "unbounded",
          });
          return { accounts, unplaced };
        }),
    },
  });
});
