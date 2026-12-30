import { type ExtensionPoint, Store } from "@unblock/sdk";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import { type Item, Items, MAX_ITEMS, type SourceStatus, Sources, type Status } from "./model.ts";
import type * as Source from "./source.ts";

export const FOLLOWED_MS = 2 * 60 * 1_000;
export const FIRST_BACKGROUND_MS = 60 * 1_000;
export const SOURCE_TIMEOUT_MS = 60 * 1_000;
export const REFRESH_SPACING_MS = 10 * 1_000;

export type Contribution = ExtensionPoint.Contribution<Source.Descriptor, Source.Implementation>;

export interface Options {
  readonly sources: Effect.Effect<ReadonlyArray<Contribution>>;
  readonly projects: Effect.Effect<ReadonlyArray<Source.Project>, string>;
  readonly background: Effect.Effect<number>;
  readonly backgroundChanges: Stream.Stream<unknown>;
  readonly started: Effect.Effect<void>;
}

export interface Order {
  readonly rank: string | undefined;
  readonly descending: boolean;
}

export interface ItemScope {
  readonly source?: string | undefined;
  readonly account?: string | undefined;
  readonly project?: string | undefined;
}

export interface Filter extends ItemScope {
  readonly kind?: Source.Kind | undefined;
  readonly reason?: Source.Reason | undefined;
  readonly state?: Source.State | undefined;
  readonly repository?: string | undefined;
  readonly query?: string | undefined;
  readonly done?: boolean | undefined;
  readonly snoozed?: boolean | undefined;
  readonly status?: Status | undefined;
  readonly facets?: Readonly<Record<string, string>> | undefined;
  readonly order?: Order | undefined;
  readonly limit: number;
  readonly cursor?: string | undefined;
}

export type Mark =
  | { readonly _tag: "seen" }
  | { readonly _tag: "unread" }
  | { readonly _tag: "snooze"; readonly until: string }
  | { readonly _tag: "done" }
  | { readonly _tag: "reopen" };

export interface ItemChange {
  readonly previous: Item | undefined;
  readonly item: Item;
  readonly projects: ReadonlyArray<string>;
}

export class Unread extends Schema.TaggedError<Unread>()("InboxUnread", {
  reason: Schema.String,
}) {
  override get message() {
    return this.reason;
  }
}

const iso = (millis: number) => new Date(millis).toISOString();
const at = (time: string | null) => (time === null ? Number.NaN : Date.parse(time));

export const idOf = (source: string, account: string, found: Source.Found) =>
  `${source}:${account}:${found.kind === "pull_request" ? "pr" : "issue"}:${found.repository}#${found.number}`;

export const merged = (
  previous: Item | undefined,
  source: string,
  account: string,
  found: Source.Found,
): Item => {
  const updated = Date.parse(found.updatedAt);
  const changedSince = (time: string | null) => time !== null && updated > at(time);
  const reopened = previous !== undefined && changedSince(previous.doneAt);
  return {
    id: idOf(source, account, found),
    source,
    account,
    kind: found.kind,
    number: found.number,
    title: found.title,
    url: found.url,
    project: found.project ?? null,
    repository: found.repository,
    state: found.state,
    reason: found.reason,
    updatedAt: found.updatedAt,
    seenAt:
      previous === undefined || reopened || changedSince(previous.seenAt) ? null : previous.seenAt,
    snoozedUntil: reopened ? null : (previous?.snoozedUntil ?? null),
    doneAt: reopened ? null : (previous?.doneAt ?? null),
    goneAt: null,
    ...(found.author === undefined ? {} : { author: found.author }),
    ...(found.additions === undefined ? {} : { additions: found.additions }),
    ...(found.deletions === undefined ? {} : { deletions: found.deletions }),
    ...(found.checks === undefined ? {} : { checks: found.checks }),
    ...(found.facets === undefined ? {} : { facets: found.facets }),
    ...(found.ranks === undefined ? {} : { ranks: found.ranks }),
  };
};

export const statusOf = (item: Item): Status =>
  item.doneAt !== null ? "done" : item.snoozedUntil !== null ? "snoozed" : "active";

export const inScope = (item: Item, scope: ItemScope) =>
  (scope.source === undefined || item.source === scope.source) &&
  (scope.account === undefined ||
    item.account === scope.account ||
    item.account.startsWith(`${scope.account}/`));

export const valuesOf = (
  item: Item,
  id: string,
  projectsOf: (item: Item) => ReadonlyArray<string>,
): ReadonlyArray<string> => {
  switch (id) {
    case "kind":
      return [item.kind];
    case "state":
      return [item.state];
    case "reason":
      return [item.reason];
    case "project":
      return projectsOf(item);
    default:
      return item.facets?.[id] ?? [];
  }
};

const matchesQuery = (item: Item, query: string | undefined) => {
  const needle = query?.trim().toLowerCase();
  if (!needle) return true;
  return [
    item.title,
    item.repository,
    `#${item.number}`,
    ...(item.facets?.author ?? []),
    ...(item.facets?.labels ?? []),
  ].some((text) => text.toLowerCase().includes(needle));
};

const matchesBase = (
  item: Item,
  filter: Filter,
  projectsOf: (item: Item) => ReadonlyArray<string>,
) =>
  inScope(item, filter) &&
  matchesQuery(item, filter.query) &&
  (filter.kind === undefined || item.kind === filter.kind) &&
  (filter.reason === undefined || item.reason === filter.reason) &&
  (filter.state === undefined || item.state === filter.state) &&
  (filter.repository === undefined ||
    item.repository.toLowerCase() === filter.repository.toLowerCase()) &&
  (filter.project === undefined || projectsOf(item).includes(filter.project)) &&
  Object.entries(filter.facets ?? {}).every(([id, value]) =>
    valuesOf(item, id, projectsOf).includes(value),
  );

const isUnread = (item: Item) =>
  item.seenAt === null &&
  item.snoozedUntil === null &&
  item.doneAt === null &&
  item.goneAt === null;

const newestFirst = (a: Item, b: Item) =>
  b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id);

interface Position {
  readonly rank: number | undefined;
  readonly updatedAt: string;
  readonly id: string;
}

const positionOf = (item: Item, order: Order | undefined): Position => ({
  rank:
    order?.rank === undefined
      ? undefined
      : order.rank === "updated"
        ? Date.parse(item.updatedAt)
        : item.ranks?.[order.rank],
  updatedAt: item.updatedAt,
  id: item.id,
});

const compareBy =
  (order: Order | undefined) =>
  (a: Position, b: Position): number => {
    if (a.rank !== b.rank) {
      if (a.rank === undefined) return 1;
      if (b.rank === undefined) return -1;
      return order?.descending === false ? a.rank - b.rank : b.rank - a.rank;
    }
    return b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id);
  };

const cursorOf = (position: Position, order: Order | undefined) =>
  `${order?.rank === undefined ? "" : `${position.rank ?? ""}|`}${position.updatedAt}|${position.id}`;

const afterCursor = (cursor: string | undefined, order: Order | undefined) => {
  if (cursor === undefined) return () => true;
  let rest = cursor;
  let rank: number | undefined;
  if (order?.rank !== undefined) {
    const split = rest.indexOf("|");
    const raw = rest.slice(0, split);
    rank = raw === "" ? undefined : Number(raw);
    rest = rest.slice(split + 1);
  }
  const split = rest.indexOf("|");
  const pivot = { rank, updatedAt: rest.slice(0, split), id: rest.slice(split + 1) };
  const compare = compareBy(order);
  return (item: Item) => compare(positionOf(item, order), pivot) > 0;
};

const marked = (item: Item, mark: Mark, now: string): Item => {
  switch (mark._tag) {
    case "seen":
      return { ...item, seenAt: now };
    case "unread":
      return { ...item, seenAt: null };
    case "snooze":
      return { ...item, snoozedUntil: mark.until };
    case "done":
      return { ...item, doneAt: now };
    case "reopen":
      return item.doneAt === null
        ? { ...item, snoozedUntil: null, goneAt: null }
        : { ...item, doneAt: null, goneAt: null };
  }
};

const markRank = (item: Item) =>
  item.goneAt !== null
    ? 0
    : item.doneAt !== null || item.snoozedUntil !== null
      ? 3
      : item.seenAt !== null
        ? 2
        : 1;

export const overCap = (all: ReadonlyArray<Item>, cap = MAX_ITEMS) =>
  all
    .toSorted(
      (a, b) =>
        markRank(a) - markRank(b) ||
        (a.goneAt ?? "").localeCompare(b.goneAt ?? "") ||
        at(a.updatedAt) - at(b.updatedAt) ||
        a.id.localeCompare(b.id),
    )
    .slice(0, Math.max(0, all.length - cap));

const closedOut = (item: Item, now: string): Item | undefined =>
  item.doneAt === null && item.snoozedUntil === null
    ? undefined
    : { ...item, goneAt: item.goneAt ?? now };

const repositoryKey = (account: string, repository: string) =>
  `${account}\n${repository.toLowerCase()}`;

const projectsKey = (source: string, account: string, repository: string) =>
  `${source}\n${repositoryKey(account, repository)}`;

export const afterRead = (
  held: ReadonlyArray<Item>,
  source: string,
  read: Source.Read,
  now: string,
): ReadonlyMap<string, Item> => {
  const failedAccounts = new Set<string>();
  const repositories = new Map<string, Source.RepositoryRead>();
  const next = new Map<string, Item>();
  const before = new Map(held.map((item) => [item.id, item]));
  for (const account of read.accounts) {
    if ("error" in account) {
      failedAccounts.add(account.account);
      continue;
    }
    for (const repository of account.repositories) {
      repositories.set(repositoryKey(account.account, repository.repository), repository);
      if ("error" in repository) continue;
      for (const found of repository.items) {
        const id = idOf(source, account.account, found);
        if (!next.has(id)) next.set(id, merged(before.get(id), source, account.account, found));
      }
    }
  }
  const unchanged = (item: Item) => {
    const repository = repositories.get(repositoryKey(item.account, item.repository));
    if (repository === undefined) {
      return failedAccounts.has(item.account) || read.unplaced.length > 0;
    }
    if ("error" in repository) return true;
    return repository.reachedBack !== null && at(item.updatedAt) <= at(repository.reachedBack);
  };
  for (const item of held) {
    if (next.has(item.id)) continue;
    const kept = unchanged(item) ? item : closedOut(item, now);
    if (kept !== undefined) next.set(item.id, kept);
  }
  return next;
};

export const make = Effect.fnUntraced(function* (options: Options) {
  const scope = yield* Scope.Scope;
  const items = yield* Store.collection(Items);
  const statuses = yield* Store.collection(Sources);
  const lastRead = yield* Store.value("lastRead", Schema.Number);
  const repositoryProjects = yield* Store.value(
    "repositoryProjects",
    Schema.Record(Schema.String, Schema.Array(Schema.String)),
  );
  const writing = yield* Semaphore.make(1);
  const serially = Semaphore.withPermits(writing, 1);
  const wake = yield* Queue.dropping<void>(1);
  const snoozes = yield* Queue.dropping<void>(1);
  const changes = yield* Effect.acquireRelease(PubSub.unbounded<ItemChange>(), PubSub.shutdown);
  let followers = 0;
  let reading: Deferred.Deferred<ReadonlyArray<SourceStatus>, Unread> | undefined;
  let lastStarted: number | undefined;

  const put = (before: Item | undefined, next: Item) =>
    before !== undefined && JSON.stringify(before) === JSON.stringify(next)
      ? Effect.void
      : items.put(next);

  const applyRead = (source: string, read: Source.Read) =>
    serially(
      Effect.gen(function* () {
        const now = iso(yield* Clock.currentTimeMillis);
        const stored = yield* items.query();
        const next = afterRead(
          stored.filter((item) => item.source === source),
          source,
          read,
          now,
        );
        const after = [...stored.filter((item) => item.source !== source), ...next.values()];
        const evicted = new Set(overCap(after).map((item) => item.id));
        const before = new Map(stored.map((item) => [item.id, item]));
        for (const item of stored) {
          if (evicted.has(item.id) || (item.source === source && !next.has(item.id))) {
            yield* items.delete(item.id);
          }
        }
        for (const item of next.values()) {
          if (!evicted.has(item.id)) yield* put(before.get(item.id), item);
        }
        const known = yield* statuses.query();
        const reported = new Set<string>();
        const report = (
          name: string,
          change: Pick<SourceStatus, "error" | "unread"> & { readonly readAt?: string },
        ) => {
          const id = `${source}:${name}`;
          reported.add(id);
          const previous = known.find((each) => each.id === id);
          return statuses.put({
            id,
            source,
            account: name,
            readAt: change.readAt ?? previous?.readAt ?? null,
            error: change.error,
            triedAt: now,
            unread: change.unread ?? [],
          });
        };
        for (const account of read.accounts) {
          yield* "error" in account
            ? report(account.account, { error: account.error })
            : report(account.account, {
                readAt: now,
                error: null,
                unread: account.repositories.flatMap((repository) =>
                  "error" in repository
                    ? [{ repository: repository.repository, error: repository.error }]
                    : [],
                ),
              });
        }
        for (const unplaced of read.unplaced) {
          yield* report(unplaced.name, { error: unplaced.error });
        }
        for (const status of known) {
          if (status.source === source && !reported.has(status.id)) {
            yield* statuses.delete(status.id);
          }
        }
        yield* rememberProjects(source, read);
        const projectsByRepo = new Map<string, ReadonlyArray<string>>();
        for (const account of read.accounts) {
          if ("error" in account) continue;
          for (const repository of account.repositories) {
            projectsByRepo.set(
              repositoryKey(account.account, repository.repository),
              repository.projects,
            );
          }
        }
        const emitted: Array<ItemChange> = [];
        for (const item of next.values()) {
          if (evicted.has(item.id) || item.goneAt !== null) continue;
          const previous = before.get(item.id);
          const changed =
            previous === undefined ||
            previous.goneAt !== null ||
            at(item.updatedAt) > at(previous.updatedAt) ||
            item.reason !== previous.reason ||
            item.state !== previous.state;
          if (!changed) continue;
          const projects =
            projectsByRepo.get(repositoryKey(item.account, item.repository)) ??
            (item.project === null ? [] : [item.project]);
          emitted.push({ previous, item, projects });
        }
        emitted.sort((a, b) => newestFirst(a.item, b.item));
        for (const change of emitted) yield* PubSub.publish(changes, change);
        yield* Queue.offer(snoozes, undefined);
      }),
    );

  const knownProjects = repositoryProjects.get.pipe(
    Effect.map(Option.getOrElse((): Readonly<Record<string, ReadonlyArray<string>>> => ({}))),
    Effect.orElseSucceed((): Readonly<Record<string, ReadonlyArray<string>>> => ({})),
  );

  const rememberProjects = (source: string, read: Source.Read) =>
    Effect.gen(function* () {
      const known = yield* knownProjects;
      const next: Record<string, ReadonlyArray<string>> = {};
      for (const [key, projects] of Object.entries(known)) {
        if (!key.startsWith(`${source}\n`)) next[key] = projects;
      }
      for (const account of read.accounts) {
        if ("error" in account) continue;
        for (const repository of account.repositories) {
          const key = projectsKey(source, account.account, repository.repository);
          next[key] = repository.projects;
        }
      }
      if (JSON.stringify(next) !== JSON.stringify(known)) {
        yield* repositoryProjects.set(next).pipe(Effect.ignore);
      }
    });

  const failSource = (source: string, reason: string) =>
    serially(
      Effect.gen(function* () {
        const now = iso(yield* Clock.currentTimeMillis);
        const known = (yield* statuses.query()).filter((each) => each.source === source);
        const failed = known.length === 0 ? [{ account: "", readAt: null }] : known;
        yield* Effect.forEach(
          failed,
          (status) =>
            statuses.put({
              ...status,
              id: `${source}:${status.account}`,
              source,
              error: reason,
              triedAt: now,
            }),
          { discard: true },
        );
      }),
    );

  const readSource = (
    contribution: Contribution,
    projects: ReadonlyArray<Source.Project>,
    fresh: boolean,
  ) =>
    contribution.implementation.read({ projects, fresh }).pipe(
      Effect.timeoutOrElse({
        duration: Duration.millis(SOURCE_TIMEOUT_MS),
        orElse: () =>
          Effect.fail(`${contribution.descriptor.title} took longer than a minute to answer.`),
      }),
      Effect.matchCauseEffect({
        onSuccess: (reads) => applyRead(contribution.extensionId, reads),
        onFailure: (cause) =>
          failSource(
            contribution.extensionId,
            Option.match(Cause.findErrorOption(cause), {
              onNone: () => `${contribution.descriptor.title} failed while it read.`,
              onSome: (reason) => reason,
            }),
          ),
      }),
    );

  const status = Effect.map(statuses.query(), (all) =>
    all.toSorted((a, b) => a.id.localeCompare(b.id)),
  );

  const readEverySource = (fresh: boolean) =>
    Effect.gen(function* () {
      const projects = yield* options.projects;
      const sources = yield* options.sources;
      yield* Effect.forEach(sources, (source) => readSource(source, projects, fresh), {
        concurrency: "unbounded",
        discard: true,
      });
      return yield* status.pipe(Effect.orElseSucceed(() => []));
    }).pipe(
      Effect.mapError((reason) => new Unread({ reason: `The inbox was not read: ${reason}` })),
    );

  const settle =
    (done: Deferred.Deferred<ReadonlyArray<SourceStatus>, Unread>) =>
    (exit: Exit.Exit<ReadonlyArray<SourceStatus>, Unread>) =>
      Effect.suspend(() => {
        if (reading === done) reading = undefined;
        return Deferred.done(
          done,
          Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)
            ? Exit.fail(new Unread({ reason: "The inbox read was stopped." }))
            : exit,
        );
      });

  const readInScope = (fresh: boolean) =>
    Effect.uninterruptible(
      Effect.suspend(() => {
        if (reading !== undefined) return Effect.succeed(reading);
        const done = Deferred.makeUnsafe<ReadonlyArray<SourceStatus>, Unread>();
        reading = done;
        return Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis;
          lastStarted = now;
          yield* lastRead.set(now).pipe(Effect.ignore);
          return yield* readEverySource(fresh);
        }).pipe(
          Effect.onExit(settle(done)),
          Effect.forkIn(scope, { startImmediately: true }),
          Effect.as(done),
        );
      }),
    );

  const read = (fresh: boolean): Effect.Effect<ReadonlyArray<SourceStatus>, Unread> =>
    Effect.flatMap(readInScope(fresh), Deferred.await);

  const refresh = (fresh: boolean) =>
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      if (
        reading === undefined &&
        lastStarted !== undefined &&
        now - lastStarted < REFRESH_SPACING_MS
      ) {
        return { read: false, sources: yield* status.pipe(Effect.orElseSucceed(() => [])) };
      }
      return { read: true, sources: yield* read(fresh) };
    });

  const projectsLookup = (needed: boolean) =>
    Effect.map(
      needed ? knownProjects : Effect.succeed(undefined),
      (projects) => (item: Item) =>
        projects?.[projectsKey(item.source, item.account, item.repository)] ?? [],
    );

  const list = (filter: Filter) =>
    Effect.gen(function* () {
      const projectsOf = yield* projectsLookup(
        filter.project !== undefined || filter.facets?.project !== undefined,
      );
      const base = (yield* items.query()).filter((item) => matchesBase(item, filter, projectsOf));
      const visible = base.filter((item) =>
        filter.status !== undefined
          ? statusOf(item) === filter.status
          : statusOf(item) === "active" ||
            (filter.done === true && statusOf(item) === "done") ||
            (filter.snoozed === true && statusOf(item) === "snoozed"),
      );
      let active = 0;
      let snoozed = 0;
      let done = 0;
      for (const item of base) {
        if (item.doneAt !== null) done++;
        else if (item.snoozedUntil !== null) snoozed++;
        else active++;
      }
      const compare = compareBy(filter.order);
      const matching = visible
        .filter(afterCursor(filter.cursor, filter.order))
        .map((item) => ({ item, position: positionOf(item, filter.order) }))
        .toSorted((a, b) => compare(a.position, b.position));
      const page = matching.slice(0, filter.limit);
      const last = page.at(-1);
      return {
        items: page.map(({ item }) => item),
        unread: visible.filter(isUnread).length,
        counts: { active, snoozed, done },
        next:
          matching.length > filter.limit && last !== undefined
            ? cursorOf(last.position, filter.order)
            : null,
        sources: yield* status,
      };
    });

  const scoped = (wanted: ItemScope) =>
    Effect.gen(function* () {
      const projectsOf = yield* projectsLookup(true);
      const stored = (yield* items.query()).filter(
        (item) =>
          inScope(item, wanted) &&
          (wanted.project === undefined || projectsOf(item).includes(wanted.project)),
      );
      return { items: stored, projectsOf };
    });

  const unreadCount = Stream.suspend(() => {
    const ids = new Set<string>();
    return items.watch().pipe(
      Stream.map(({ sequence, item }) => {
        switch (item._tag) {
          case "Snapshot":
            ids.clear();
            for (const row of item.documents) if (isUnread(row)) ids.add(row.id);
            break;
          case "Put":
            if (isUnread(item.document)) ids.add(item.document.id);
            else ids.delete(item.document.id);
            break;
          case "Deleted":
            ids.delete(item.key);
            break;
        }
        return { sequence, item: { count: ids.size } };
      }),
      Stream.changesWith((a, b) => a.item.count === b.item.count),
    );
  });

  const forThread = (id: string, requested?: string) =>
    serially(
      Effect.gen(function* () {
        const found = yield* items.get(id);
        if (Option.isNone(found) || found.value.goneAt !== null) return undefined;
        const item = found.value;
        const project = requested ?? item.project;
        const projects = (yield* knownProjects)[
          projectsKey(item.source, item.account, item.repository)
        ];
        if (project === null || !projects?.includes(project)) return undefined;
        return { item, project };
      }),
    );

  const mark = (ids: ReadonlyArray<string>, change: Mark) =>
    serially(
      Effect.gen(function* () {
        const now = iso(yield* Clock.currentTimeMillis);
        const changed: Array<Item> = [];
        const missing: Array<string> = [];
        for (const id of new Set(ids)) {
          const found = yield* items.get(id);
          if (Option.isNone(found)) {
            missing.push(id);
            continue;
          }
          const next = marked(found.value, change, now);
          yield* put(found.value, next);
          changed.push(next);
        }
        yield* Queue.offer(snoozes, undefined);
        return { items: changed, missing };
      }),
    );

  const endSnoozes = serially(
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      let next: number | undefined;
      for (const item of yield* items.query()) {
        if (item.snoozedUntil === null) continue;
        const until = at(item.snoozedUntil);
        if (until > now) {
          next = next === undefined ? until : Math.min(next, until);
        } else if (item.goneAt !== null && item.doneAt === null) {
          yield* items.delete(item.id);
        } else {
          yield* items.put({ ...item, snoozedUntil: null, seenAt: null });
        }
      }
      return next === undefined ? undefined : next - now;
    }),
  );

  const snoozeTimer = Effect.gen(function* () {
    while (true) {
      const wait = yield* endSnoozes.pipe(
        Effect.tapCause((cause) => Effect.logWarning("The inbox could not end a snooze.", cause)),
        Effect.orElseSucceed(() => undefined),
      );
      yield* wait === undefined
        ? Queue.take(snoozes)
        : Effect.raceFirst(Effect.sleep(Duration.millis(wait)), Queue.take(snoozes));
    }
  });

  const poller = Effect.gen(function* () {
    yield* options.started;
    const startedAt = yield* Clock.currentTimeMillis;
    while (true) {
      const seconds = yield* options.background;
      const followed = followers > 0;
      if (!followed && seconds === 0) {
        yield* Queue.take(wake);
        continue;
      }
      const now = yield* Clock.currentTimeMillis;
      const stored = Option.getOrElse(
        yield* lastRead.get.pipe(Effect.orElseSucceed(Option.none)),
        () => Number.NEGATIVE_INFINITY,
      );
      if (stored > now) yield* lastRead.set(now).pipe(Effect.ignore);
      const last = Math.min(stored, now);
      const due = followed
        ? last + FOLLOWED_MS
        : Math.max(last + seconds * 1_000, startedAt + FIRST_BACKGROUND_MS);
      if (now >= due) {
        yield* read(false).pipe(
          Effect.catchTag("InboxUnread", (unread) => Effect.logWarning(unread.reason)),
        );
        continue;
      }
      yield* Effect.raceFirst(Effect.sleep(Duration.millis(due - now)), Queue.take(wake));
    }
  });

  const nudge = Queue.offer(wake, undefined);

  const start = Effect.gen(function* () {
    yield* Effect.forkScoped(snoozeTimer);
    yield* Effect.forkScoped(poller);
    yield* options.backgroundChanges.pipe(
      Stream.runForEach(() => nudge),
      Effect.forkScoped,
    );
  });

  const followed = <A, E, R>(stream: Stream.Stream<A, E, R>) =>
    Stream.unwrap(
      Effect.sync(() => {
        followers++;
      }).pipe(
        Effect.andThen(nudge),
        Effect.as(
          stream.pipe(
            Stream.ensuring(
              Effect.suspend(() => {
                followers--;
                return nudge;
              }),
            ),
          ),
        ),
      ),
    );

  const subscribeChanges = PubSub.subscribe(changes);

  return {
    start,
    list,
    scoped,
    unreadCount,
    read,
    refresh,
    forThread,
    mark,
    status,
    followed,
    items,
    subscribeChanges,
  };
});

export type Engine = Effect.Success<ReturnType<typeof make>>;
