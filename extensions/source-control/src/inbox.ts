import * as InboxSource from "@unblock/extension-inbox/source";
import { ExtensionPoint } from "@unblock/sdk";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";

import type { IssueTrackerApi } from "@unblock/source-control-core/server/IssueTracker";
import type { PullRequestProviderApi } from "@unblock/source-control-core/server/PullRequestProvider";
import * as PullRequestReads from "./pull-request-reads.ts";

const REPOSITORIES_PER_SEARCH = 100;
const ROWS_PER_SEARCH = 100;
const DIFF_SIZES_PER_REQUEST = 25;
const RECHECK_UNREADABLE_MS = 60 * 60 * 1_000;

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

export interface Account {
  readonly host: string;
  readonly login: string;
  readonly token: Effect.Effect<unknown, { readonly reason: string }>;
}

export interface Searches {
  readonly pullRequests: Pick<
    PullRequestProviderApi,
    "listChangeRequests" | "listChangeRequestsAcross" | "listChangeRequestStats"
  >;
  readonly issues?: Pick<IssueTrackerApi, "listIssues" | "listIssuesAcross"> | undefined;
}

export interface Options<P, A extends Account> {
  readonly remoteAt: (root: string) => Effect.Effect<Remote | null, unknown>;
  readonly providerFor: (
    kind: string | undefined,
    host: string,
  ) => Effect.Effect<P, { readonly reason: string }>;
  readonly accountFor: (
    provider: P,
    host: string,
    key: string,
  ) => Effect.Effect<A, { readonly reason: string }>;
  readonly connectionFor: (
    provider: P,
    account: A,
  ) => Effect.Effect<Searches, { readonly reason: string }>;
  /** What the host calls each of `repositories` now, asked again when `fresh`. */
  readonly currentNames: (
    provider: P,
    account: A,
    repositories: ReadonlyArray<string>,
    fresh: boolean,
  ) => Effect.Effect<(repository: string) => string>;
  readonly accounts: PullRequestReads.Accounts;
  readonly repositories?: (query?: string) => Effect.Effect<InboxSource.RepositoryOptionsResult>;
}

interface Placed {
  readonly root: string;
  readonly repository: string;
  readonly projects: Array<string>;
}

interface Group<P = unknown, A extends Account = Account> {
  readonly provider: P;
  readonly host: string;
  readonly account: A;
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

const underCurrentNames = (
  repositories: ReadonlyArray<Placed>,
  nameOf: (repository: string) => string,
) => {
  const named = new Map<string, Placed>();
  for (const each of repositories) {
    const repository = nameOf(each.repository);
    const known = named.get(lower(repository));
    named.set(
      lower(repository),
      known === undefined
        ? { ...each, repository }
        : { ...known, projects: [...known.projects, ...each.projects] },
    );
  }
  return [...named.values()];
};

const whyRefused = (error: Refused) => error.detail ?? error.reason;

const accountWide = (error: Refused) =>
  error.reason === "rate-limited" || error.reason === "unauthenticated";

export const filters: ReadonlyArray<InboxSource.Filter> = [
  { id: "author", title: "Author", icon: "account" },
  { id: "labels", title: "Labels", icon: "hash" },
  {
    id: "review",
    title: "Review",
    icon: "eye",
    values: [
      { value: "approved", title: "Approved" },
      { value: "changes-requested", title: "Changes requested" },
      { value: "review-required", title: "Review required" },
    ],
  },
  {
    id: "checks",
    title: "Checks",
    icon: "passed",
    values: [
      { value: "passing", title: "Passing" },
      { value: "failing", title: "Failing" },
      { value: "pending", title: "Pending" },
    ],
  },
];

export const sorts: ReadonlyArray<InboxSource.Sort> = [
  { id: "readiness", title: "Merge readiness", icon: "merge", rank: "readiness", descending: true },
  { id: "blocked", title: "Blocked on me", icon: "blocked", rank: "blocked", descending: true },
];

const facetsOf = (entries: Record<string, ReadonlyArray<string | null | undefined>>) =>
  Object.fromEntries(
    Object.entries(entries).flatMap(([id, values]) => {
      const present = values.filter((value): value is string => typeof value === "string");
      return present.length === 0 ? [] : [[id, present]];
    }),
  );

const readinessOf = (item: {
  readonly isDraft: boolean;
  readonly reviewDecision?: string | null | undefined;
  readonly checksState?: string | null | undefined;
  readonly mergeability?: string | undefined;
}) => {
  if (
    item.isDraft ||
    item.reviewDecision === "changes-requested" ||
    item.checksState === "failing" ||
    item.mergeability === "conflicting"
  ) {
    return 0;
  }
  if (item.reviewDecision !== "approved") return 1;
  return item.checksState === "pending" ? 2 : 3;
};

interface Actor {
  readonly login: string;
  readonly avatarUrl?: string | null | undefined;
}

const authorOf = (author: Actor | null | undefined) =>
  author == null
    ? {}
    : {
        author: {
          login: author.login,
          ...(author.avatarUrl == null ? {} : { avatarUrl: author.avatarUrl }),
        },
      };

const pullRequestRow = (
  item: {
    readonly number: number;
    readonly title: string;
    readonly url: string;
    readonly state: "open" | "closed" | "merged";
    readonly isDraft: boolean;
    readonly updatedAt: string;
    readonly author?: Actor | null | undefined;
    readonly labels?: ReadonlyArray<{ readonly name: string }> | undefined;
    readonly reviewDecision?: string | null | undefined;
    readonly checksState?: InboxSource.Checks | null | undefined;
    readonly mergeability?: string | undefined;
  },
  repository: string,
  involvement: "reviewing" | "authored",
): Involved => {
  const readiness = readinessOf(item);
  const awaitsAuthor =
    item.reviewDecision === "changes-requested" ||
    item.checksState === "failing" ||
    item.mergeability === "conflicting";
  return {
    kind: "pull_request",
    repository,
    number: item.number,
    title: item.title,
    url: item.url,
    state: item.isDraft && item.state === "open" ? "draft" : item.state,
    reason: involvement === "reviewing" ? "review_requested" : "authored",
    updatedAt: item.updatedAt,
    ...authorOf(item.author),
    ...(item.checksState == null ? {} : { checks: item.checksState }),
    facets: facetsOf({
      author: [item.author?.login],
      labels: (item.labels ?? []).map((label) => label.name),
      review: [item.reviewDecision],
      checks: [item.checksState],
    }),
    ranks: {
      readiness,
      blocked: involvement === "reviewing" || awaitsAuthor ? 2 : 0,
    },
  };
};

const pullRequests = (
  connection: Searches,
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
    readonly author?: Actor | null | undefined;
    readonly labels?: ReadonlyArray<{ readonly name: string }> | undefined;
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
  ...authorOf(item.author),
  facets: facetsOf({
    author: [item.author?.login],
    labels: (item.labels ?? []).map((label) => label.name),
  }),
  ranks: { blocked: involvement === "assigned" ? 1 : 0 },
});

const issues = (
  connection: Searches,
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

const searchesOf = (connection: Searches, group: Group, slice: ReadonlyArray<Placed>) =>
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

const requestsFor = (connection: Searches, repositories: ReadonlyArray<Placed>) => {
  const slices = slicesOf(repositories).length;
  const pullRequestSearches =
    2 *
    (connection.pullRequests.listChangeRequestsAcross === undefined ? repositories.length : slices);
  const issueSearches =
    connection.issues === undefined
      ? 0
      : 3 * (connection.issues.listIssuesAcross === undefined ? repositories.length : slices);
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

interface Refusal {
  readonly repository: string;
  readonly reason: string;
  readonly checkedAt: number;
}

interface DiffSize {
  readonly updatedAt: string;
  readonly additions: number;
  readonly deletions: number;
}

const itemKey = (item: { readonly repository: string; readonly number: number }) =>
  `${lower(item.repository)}#${item.number}`;

interface Unreadable {
  readonly fingerprint: string;
  readonly repositories: Map<string, Refusal>;
}

const unreadableReason = (account: string, refusal: Refusal) =>
  `${account} cannot search ${refusal.repository}: ${refusal.reason} It is tried again within the hour, or when the projects or their account change.`;

const notReadNow = (account: string) =>
  `${account} has read its share of the code host for now; this repository is read again later.`;

const readSlice = (
  connection: Searches,
  group: Group,
  slice: ReadonlyArray<Placed>,
): Effect.Effect<ReadonlyArray<InboxSource.RepositoryRead>, Refused> =>
  searchesOf(connection, group, slice).pipe(
    Effect.map((searches) => repositoryReads(slice, searches)),
    Effect.catch((error: Refused) =>
      accountWide(error) ? Effect.fail(error) : Effect.succeed(unreadAll(slice, whyRefused(error))),
    ),
  );

const probe = (connection: Searches, group: Group, slice: ReadonlyArray<Placed>) =>
  pullRequests(connection, group, slice, "reviewing").pipe(
    Effect.map((searches) => ({ ok: true as const, searches })),
    Effect.catch((error: Refused) =>
      accountWide(error) ? Effect.fail(error) : Effect.succeed({ ok: false as const, error }),
    ),
  );

interface Sifted {
  readonly readable: Array<Placed>;
  readonly unread: Array<Placed>;
}

const sift = (
  connection: Searches,
  group: Group,
  slice: ReadonlyArray<Placed>,
  refused: Refused,
  spend: (count: number) => Effect.Effect<string | undefined>,
  refusals: Map<string, Refusal>,
  now: number,
  sifted: Sifted,
): Effect.Effect<void, Refused> =>
  Effect.gen(function* () {
    if (slice.length === 1) {
      const repository = slice[0]!.repository;
      refusals.set(lower(repository), { repository, reason: whyRefused(refused), checkedAt: now });
      return;
    }
    const half = Math.ceil(slice.length / 2);
    for (const part of [slice.slice(0, half), slice.slice(half)]) {
      if ((yield* spend(1)) !== undefined) {
        sifted.unread.push(...part);
        continue;
      }
      const answer = yield* probe(connection, group, part);
      if (answer.ok) sifted.readable.push(...part);
      else yield* sift(connection, group, part, answer.error, spend, refusals, now, sifted);
    }
  });

const siftedRead = (
  connection: Searches,
  group: Group,
  slice: ReadonlyArray<Placed>,
  spend: (count: number) => Effect.Effect<string | undefined>,
  refusals: Map<string, Refusal>,
  now: number,
): Effect.Effect<ReadonlyArray<InboxSource.RepositoryRead>, Refused> =>
  Effect.gen(function* () {
    const account = `${group.host}/${group.account.login}`;
    const first = yield* probe(connection, group, slice);
    if (first.ok) {
      if ((yield* spend(requestsFor(connection, slice) - 1)) !== undefined) {
        return unreadAll(slice, notReadNow(account));
      }
      const rest = yield* Effect.all(
        [
          pullRequests(connection, group, slice, "authored"),
          issues(connection, group, slice, "assigned"),
          issues(connection, group, slice, "mentioned"),
          issues(connection, group, slice, "authored"),
        ],
        { concurrency: "unbounded" },
      ).pipe(Effect.result);
      if (rest._tag === "Success") {
        return repositoryReads(slice, [...first.searches, ...rest.success.flat()]);
      }
      if (accountWide(rest.failure)) return yield* Effect.fail(rest.failure);
      return unreadAll(slice, whyRefused(rest.failure));
    }
    const sifted: Sifted = { readable: [], unread: [] };
    yield* sift(connection, group, slice, first.error, spend, refusals, now, sifted);
    const readable =
      sifted.readable.length === 0
        ? []
        : (yield* spend(requestsFor(connection, sifted.readable))) !== undefined
          ? unreadAll(sifted.readable, notReadNow(account))
          : yield* readSlice(connection, group, sifted.readable);
    return [...readable, ...unreadAll(sifted.unread, notReadNow(account))];
  });

export const make = <P, A extends Account>(options: Options<P, A>): InboxSource.Implementation => {
  const groupsOf = Effect.fnUntraced(function* (projects: ReadonlyArray<InboxSource.Project>) {
    const groups = new Map<string, Group<P, A>>();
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
      const chosen = yield* options.accountFor(provider.success, host, key).pipe(Effect.result);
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

  const unreadable = new Map<string, Unreadable>();

  const unreadableOf = (account: string, group: Group) => {
    const fingerprint = group.repositories
      .map((each) => lower(each.repository))
      .toSorted()
      .join("\n");
    const known = unreadable.get(account);
    if (known === undefined || known.fingerprint !== fingerprint) {
      const listed = new Set(fingerprint.split("\n"));
      const repositories = new Map(
        [...(known?.repositories ?? new Map<string, Refusal>())].flatMap(([key, refusal]) =>
          listed.has(key)
            ? [[key, { ...refusal, checkedAt: Number.NEGATIVE_INFINITY }] as const]
            : [],
        ),
      );
      const next = { fingerprint, repositories };
      unreadable.set(account, next);
      return next.repositories;
    }
    return known.repositories;
  };

  const diffSizes = new Map<string, ReadonlyMap<string, DiffSize>>();

  const withDiffSizes = Effect.fnUntraced(function* (
    connection: Searches,
    group: Group,
    account: string,
    spend: (count: number) => Effect.Effect<string | undefined>,
    repositories: ReadonlyArray<InboxSource.RepositoryRead>,
  ) {
    const known = diffSizes.get(account);
    const listed = repositories
      .flatMap((repository) => ("error" in repository ? [] : repository.items))
      .filter((item) => item.kind === "pull_request");
    const sizes = new Map(
      listed.flatMap((item) => {
        const size = known?.get(itemKey(item));
        return size === undefined ? [] : [[itemKey(item), size] as const];
      }),
    );
    const moved = new Map(
      listed
        .filter((item) => sizes.get(itemKey(item))?.updatedAt !== item.updatedAt)
        .map((item) => [itemKey(item), item]),
    );
    const read = connection.pullRequests.listChangeRequestStats;
    if (
      read !== undefined &&
      moved.size > 0 &&
      (yield* spend(Math.ceil(moved.size / DIFF_SIZES_PER_REQUEST))) === undefined
    ) {
      const answered = yield* read({
        cwd: group.repositories[0]!.root,
        host: group.host,
        changeRequests: [...moved.values()].map(({ repository, number }) => ({
          repository,
          number,
        })),
      }).pipe(
        Effect.catch((error: Refused) =>
          Effect.as(
            error.reason === "rate-limited"
              ? PullRequestReads.pause(options.accounts, account, error.retryAt)
              : Effect.void,
            [],
          ),
        ),
      );
      for (const stat of answered) {
        const item = moved.get(itemKey(stat));
        if (item === undefined) continue;
        sizes.set(itemKey(stat), {
          updatedAt: item.updatedAt,
          additions: stat.additions,
          deletions: stat.deletions,
        });
      }
    }
    diffSizes.set(account, sizes);
    return repositories.map((repository) =>
      "error" in repository
        ? repository
        : {
            ...repository,
            items: repository.items.map((item) => {
              const size = item.kind === "pull_request" ? sizes.get(itemKey(item)) : undefined;
              return size === undefined
                ? item
                : { ...item, additions: size.additions, deletions: size.deletions };
            }),
          },
    );
  });

  const readGroup = (
    placed: Group<P, A>,
    fresh: boolean,
  ): Effect.Effect<InboxSource.AccountRead> => {
    const account = `${placed.host}/${placed.account.login}`;
    const spend = (count: number) => PullRequestReads.take(options.accounts, account, count, fresh);
    return Effect.gen(function* () {
      const token = yield* placed.account.token.pipe(Effect.result);
      if (token._tag === "Failure") return { account, error: token.failure.reason };
      const nameOf = yield* options.currentNames(
        placed.provider,
        placed.account,
        placed.repositories.map((each) => each.repository),
        fresh,
      );
      const group = {
        ...placed,
        repositories: underCurrentNames(placed.repositories, nameOf),
      };
      const connection = yield* options.connectionFor(group.provider, group.account);
      if (connection.pullRequests.listChangeRequestsAcross === undefined) {
        const refused = yield* spend(requestsFor(connection, group.repositories));
        if (refused !== undefined) return { account, error: refused };
        const each = yield* Effect.forEach(
          group.repositories,
          (repository) => readSlice(connection, group, [repository]),
          { concurrency: 1 },
        );
        return {
          account,
          repositories: yield* withDiffSizes(connection, group, account, spend, each.flat()),
        };
      }
      const refusals = unreadableOf(account, group);
      const now = yield* Clock.currentTimeMillis;
      for (const each of group.repositories) {
        const key = lower(each.repository);
        const refusal = refusals.get(key);
        if (refusal === undefined || now - refusal.checkedAt < RECHECK_UNREADABLE_MS) continue;
        if ((yield* spend(1)) !== undefined) break;
        const answer = yield* probe(connection, group, [each]);
        if (answer.ok) refusals.delete(key);
        else refusals.set(key, { ...refusal, reason: whyRefused(answer.error), checkedAt: now });
      }
      const candidates = group.repositories.filter((each) => !refusals.has(lower(each.repository)));
      const refused = yield* spend(slicesOf(candidates).length);
      if (refused !== undefined) return { account, error: refused };
      const outcome = yield* Effect.forEach(
        slicesOf(candidates),
        (slice) => siftedRead(connection, group, slice, spend, refusals, now),
        { concurrency: 1 },
      );
      const read = new Map(
        outcome.flat().map((repository) => [lower(repository.repository), repository]),
      );
      const repositories = group.repositories.map(
        (each) =>
          read.get(lower(each.repository)) ?? {
            repository: each.repository,
            projects: each.projects,
            error: unreadableReason(account, refusals.get(lower(each.repository))!),
          },
      );
      return {
        account,
        repositories: yield* withDiffSizes(connection, group, account, spend, repositories),
      };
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

  return {
    read: ({ projects, fresh }) =>
      Effect.gen(function* () {
        const { groups, unplaced } = yield* groupsOf(projects);
        const accounts = yield* Effect.forEach(groups, (group) => readGroup(group, fresh), {
          concurrency: "unbounded",
        });
        return { accounts, unplaced };
      }),
    ...(options.repositories === undefined ? {} : { repositories: options.repositories }),
  };
};

export const register = <P, A extends Account>(options: Options<P, A>) =>
  ExtensionPoint.contribute(InboxSource.point, {
    descriptor: { title: "Code hosts", filters, sorts },
    implementation: make(options),
  });
