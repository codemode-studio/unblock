import { gen, property } from "@anomaly/tear/pbt";
import { createVitestPropTest } from "@anomaly/tear/pbt/vitest";
import { ExtensionId } from "@unblock/contracts/extension";
import { Store } from "@unblock/sdk";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { describe, expect, it } from "vite-plus/test";

import * as Engine from "../src/engine.ts";
import { MAX_ITEMS } from "../src/model.ts";
import type * as Source from "../src/source.ts";

const MINUTE = 60_000;

const memoryStorage = (): Store.Storage["Service"] => {
  const collections = new Map<string, Map<string, unknown>>();
  const values = new Map<string, unknown>();
  const of = (name: string) => {
    const found = collections.get(name) ?? new Map<string, unknown>();
    collections.set(name, found);
    return found;
  };
  return {
    declare: () => Effect.void,
    get: (name, key) => Effect.sync(() => of(name).get(key)),
    put: (name, key, _version, document) => Effect.sync(() => void of(name).set(key, document)),
    delete: (name, key) => Effect.sync(() => void of(name).delete(key)),
    query: (name, where) =>
      Effect.sync(() =>
        [...of(name).values()].filter((document) =>
          Object.entries(where).every(
            ([field, value]) => (document as Record<string, unknown>)[field] === value,
          ),
        ),
      ),
    watch: () => Stream.die("not used"),
    getValue: (key) => Effect.sync(() => values.get(key)),
    setValue: (key, value) => Effect.sync(() => void values.set(key, value)),
    deleteValue: (key) => Effect.sync(() => void values.delete(key)),
  };
};

const found = (
  number: number,
  updatedAt: string,
  extra: Partial<Source.Found> = {},
): Source.Found => ({
  kind: "pull_request",
  repository: "donnes/unblock",
  number,
  title: `Pull request ${number}`,
  url: `https://github.com/donnes/unblock/pull/${number}`,
  state: "open",
  reason: "review_requested",
  updatedAt,
  project: "project-unblock",
  ...extra,
});

const REPOSITORIES = ["donnes/unblock", "donnes/fsearch"];

/** Every repository of `repositories` read well, listing `items`. */
const goodRead = (
  account: string,
  items: ReadonlyArray<Source.Found>,
  repositories = REPOSITORIES,
): Source.AccountRead => ({
  account,
  repositories: repositories.map((repository) => ({
    repository,
    projects: [`project-${repository.split("/")[1]}`],
    items: items.filter((item) => item.repository === repository),
    reachedBack: null,
  })),
});

/** A source whose answer the test sets, and that counts its reads. */
const fakeSource = (id: string, account = "github.com/donnes") => {
  let answer: Effect.Effect<Source.Read> = Effect.succeed({
    accounts: [goodRead(account, [])],
    unplaced: [],
  });
  const reads: Array<{ readonly fresh: boolean }> = [];
  const contribution: Engine.Contribution = {
    extensionId: ExtensionId.make(id),
    descriptor: { title: id },
    implementation: {
      read: ({ fresh }) =>
        Effect.suspend(() => {
          reads.push({ fresh });
          return answer;
        }),
    },
  };
  return {
    contribution,
    reads,
    lists: (items: ReadonlyArray<Source.Found>) => {
      answer = Effect.succeed({ accounts: [goodRead(account, items)], unplaced: [] });
    },
    answers: (next: Effect.Effect<Source.Read>) => {
      answer = next;
    },
  };
};

const hostAccount = (host: string): Source.AccountRead => ({
  account: host + "/donnes",
  repositories: [
    {
      repository: "donnes/unblock",
      projects: [host],
      items: [found(1, "2026-01-01T00:00:00Z", { project: host })],
      reachedBack: null,
    },
  ],
});

const setup = (options: {
  readonly sources: ReadonlyArray<Engine.Contribution>;
  readonly background?: number;
  readonly storage?: Store.Storage["Service"];
}) =>
  Effect.gen(function* () {
    let background = options.background ?? 300;
    const changes = yield* Queue.unbounded<void>();
    const started = yield* Deferred.make<void>();
    const engine = yield* Engine.make({
      sources: Effect.sync(() => options.sources),
      projects: Effect.succeed([{ projectId: "project-unblock", folder: "/work/unblock" }]),
      background: Effect.sync(() => background),
      backgroundChanges: Stream.fromQueue(changes),
      started: Deferred.await(started),
    }).pipe(Effect.provideService(Store.Storage, options.storage ?? memoryStorage()));
    yield* engine.start;
    yield* Deferred.succeed(started, undefined);
    yield* TestClock.adjust(0);
    return {
      engine,
      setBackground: (seconds: number) => {
        background = seconds;
        return Queue.offer(changes, undefined);
      },
      all: engine
        .list({ limit: 10 * MAX_ITEMS, done: true, snoozed: true })
        .pipe(Effect.map(({ items }) => items)),
      follow: Effect.gen(function* () {
        const following = yield* Deferred.make<void>();
        return yield* engine
          .followed(Stream.fromEffect(Deferred.await(following)))
          .pipe(Stream.runDrain, Effect.forkScoped);
      }),
    };
  });

const run = <A, E>(effect: Effect.Effect<A, E, Scope.Scope>) =>
  Effect.runPromise(effect.pipe(Effect.scoped, Effect.provide(TestClock.layer())));

const advance = (millis: number) => TestClock.adjust(millis);

describe("inbox engine", () => {
  const steps = gen.array(
    gen.constantFrom(
      "list",
      "omit",
      "partial",
      "truncated",
      "failed",
      "timeout",
      "leave",
      "seen",
      "done",
      "advance",
      "overflow",
    ),
    { minLength: 1, maxLength: 9 },
  );

  createVitestPropTest(it)(
    "protects marks across mixed reads, caller cancellation and clock changes",
    { maxRuns: 60 },
    property(steps, (actions) =>
      run(
        Effect.gen(function* () {
          const account = "github.com/donnes";
          const source = fakeSource("source-control", account);
          const { engine, all } = yield* setup({ sources: [source.contribution], background: 0 });
          const now = Effect.map(Clock.currentTimeMillis, (time) => new Date(time).toISOString());
          source.lists([found(1, yield* now)]);
          yield* engine.read(false);
          const id = (yield* all)[0]!.id;
          yield* engine.mark([id], { _tag: "seen" });
          yield* engine.mark([id], { _tag: "done" });

          for (const action of actions) {
            if (action === "advance") {
              yield* advance(MINUTE);
              continue;
            }
            if (action === "seen" || action === "done") {
              yield* engine.mark([id], { _tag: action });
              continue;
            }
            const held = yield* all;
            const previous = held.find((item) => item.id === id);
            const time = yield* now;
            if (action === "timeout" || action === "leave") {
              source.answers(Effect.never);
              const caller = yield* Effect.forkScoped(engine.read(false));
              yield* advance(0);
              if (action === "leave") yield* Fiber.interrupt(caller);
              yield* advance(Engine.SOURCE_TIMEOUT_MS);
              if (action === "timeout") yield* Fiber.join(caller);
              expect(yield* all).toEqual(held);
              source.lists([found(1, yield* now)]);
              const count = source.reads.length;
              const later = yield* Effect.forkScoped(engine.read(false));
              yield* advance(0);
              expect(source.reads).toHaveLength(count + 1);
              yield* Fiber.join(later);
              continue;
            }

            if (action === "failed") {
              source.answers(
                Effect.succeed({ accounts: [{ account, error: "Unavailable" }], unplaced: [] }),
              );
            } else if (action === "partial") {
              source.answers(
                Effect.succeed({
                  accounts: [goodRead(account, [], ["donnes/fsearch"])],
                  unplaced: [{ name: "unblock", error: "No repository" }],
                }),
              );
            } else if (action === "truncated") {
              source.answers(
                Effect.succeed({
                  accounts: [
                    {
                      account,
                      repositories: [
                        {
                          repository: "donnes/unblock",
                          projects: [],
                          items: [],
                          reachedBack: time,
                        },
                      ],
                    },
                  ],
                  unplaced: [],
                }),
              );
            } else {
              const count = action === "omit" ? 0 : action === "overflow" ? MAX_ITEMS + 1 : 1;
              source.lists(Array.from({ length: count }, (_, i) => found(i + 1, time)));
            }

            yield* engine.read(false);
            const first = yield* all;
            expect(first.length).toBeLessThanOrEqual(MAX_ITEMS);
            const item = first.find((each) => each.id === id);
            if (action === "omit") {
              expect((yield* engine.list({ limit: MAX_ITEMS })).items).toHaveLength(0);
            } else if (action === "overflow") {
              expect(first).toHaveLength(MAX_ITEMS);
            } else if (action === "list") {
              const done = previous?.doneAt ?? null;
              const seen = previous?.seenAt ?? null;
              const reopened = done !== null && time > done;
              expect(item?.doneAt).toBe(reopened ? null : done);
              expect(item?.seenAt).toBe(reopened || (seen !== null && time > seen) ? null : seen);
            } else {
              expect(item).toEqual(previous);
            }
            yield* engine.read(false);
            expect(yield* all).toEqual(first);
          }
        }),
      ),
    ),
  );

  it("reads a minute after start, then every five minutes, every two while followed, and five again once nobody follows", () =>
    run(
      Effect.gen(function* () {
        const source = fakeSource("source-control");
        const { follow } = yield* setup({ sources: [source.contribution] });
        expect(source.reads).toHaveLength(0);
        yield* advance(MINUTE);
        expect(source.reads).toHaveLength(1);
        yield* advance(5 * MINUTE - 1);
        expect(source.reads).toHaveLength(1);
        yield* advance(1);
        expect(source.reads).toHaveLength(2);
        const follower = yield* follow;
        yield* advance(0);
        expect(source.reads).toHaveLength(2);
        yield* advance(2 * MINUTE);
        expect(source.reads).toHaveLength(3);
        yield* advance(2 * MINUTE);
        expect(source.reads).toHaveLength(4);
        yield* Fiber.interrupt(follower);
        yield* advance(2 * MINUTE);
        expect(source.reads).toHaveLength(4);
        yield* advance(3 * MINUTE);
        expect(source.reads).toHaveLength(5);
        expect(source.reads.every((each) => !each.fresh)).toBe(true);
      }),
    ));

  it("reads nothing in the background with polling off, while a follower and a refresh still read", () =>
    run(
      Effect.gen(function* () {
        const source = fakeSource("source-control");
        const { engine, follow, setBackground } = yield* setup({
          sources: [source.contribution],
          background: 0,
        });
        yield* advance(60 * MINUTE);
        expect(source.reads).toHaveLength(0);
        const follower = yield* follow;
        yield* advance(0);
        expect(source.reads).toHaveLength(1);
        yield* advance(2 * MINUTE);
        expect(source.reads).toHaveLength(2);
        yield* Fiber.interrupt(follower);
        yield* advance(60 * MINUTE);
        expect(source.reads).toHaveLength(2);
        yield* engine.refresh(true);
        expect(source.reads.at(-1)).toEqual({ fresh: true });
        expect((yield* engine.refresh(true)).read).toBe(false);
        expect(source.reads).toHaveLength(3);
        yield* setBackground(300);
        yield* advance(0);
        expect(source.reads).toHaveLength(3);
        yield* advance(5 * MINUTE);
        expect(source.reads).toHaveLength(4);
      }),
    ));

  it("brings a snoozed item back unseen when its time comes, and drops a snoozed one its source no longer lists", () =>
    run(
      Effect.gen(function* () {
        const source = fakeSource("source-control");
        source.lists([found(1, "2026-01-01T00:00:00.000Z"), found(2, "2026-01-01T00:00:00.000Z")]);
        const { engine, all } = yield* setup({ sources: [source.contribution], background: 0 });
        yield* TestClock.setTime(Date.parse("2026-02-01T00:00:00.000Z"));
        yield* engine.refresh(true);
        const ids = (yield* all).map((item) => item.id).toSorted();
        yield* engine.mark(ids, { _tag: "seen" });
        const now = yield* Clock.currentTimeMillis;
        yield* engine.mark(ids, {
          _tag: "snooze",
          until: new Date(now + 30 * MINUTE).toISOString(),
        });
        expect((yield* engine.list({ limit: 10 })).items).toEqual([]);
        source.lists([found(1, "2026-01-01T00:00:00.000Z")]);
        yield* advance(MINUTE);
        yield* engine.refresh(true);
        yield* advance(29 * MINUTE - 1);
        expect(yield* engine.list({ limit: 10 })).toMatchObject({
          items: [],
          unread: 0,
          counts: { active: 0, snoozed: 2, done: 0 },
        });
        yield* advance(1);
        expect(yield* engine.list({ limit: 10 })).toMatchObject({
          unread: 1,
          counts: { active: 1, snoozed: 0, done: 0 },
        });
        const back = (yield* all).map(({ number, seenAt, snoozedUntil }) => ({
          number,
          seenAt,
          snoozedUntil,
        }));
        expect(back).toEqual([{ number: 1, seenAt: null, snoozedUntil: null }]);
      }),
    ));

  it("brings back active a snoozed item marked done whose snooze ended, or that changed upstream, before the undo", () =>
    run(
      Effect.gen(function* () {
        const source = fakeSource("source-control");
        source.lists([found(1, "2026-01-01T00:00:00.000Z"), found(2, "2026-01-01T00:00:00.000Z")]);
        const { engine, all } = yield* setup({ sources: [source.contribution], background: 0 });
        yield* TestClock.setTime(Date.parse("2026-02-01T00:00:00.000Z"));
        yield* engine.refresh(true);
        const ids = new Map((yield* all).map((item) => [item.number, item.id]));
        const now = yield* Clock.currentTimeMillis;
        for (const [number, minutes] of [
          [1, 30],
          [2, 90],
        ] as const) {
          yield* engine.mark([ids.get(number)!], {
            _tag: "snooze",
            until: new Date(now + minutes * MINUTE).toISOString(),
          });
        }
        yield* engine.mark([...ids.values()], { _tag: "done" });
        yield* advance(30 * MINUTE);
        expect((yield* engine.list({ limit: 10 })).counts).toEqual({
          active: 0,
          snoozed: 0,
          done: 2,
        });
        yield* engine.mark([ids.get(1)!], { _tag: "reopen" });
        source.lists([
          found(1, "2026-01-01T00:00:00.000Z"),
          found(2, new Date(now + 20 * MINUTE).toISOString()),
        ]);
        yield* engine.refresh(true);
        expect(yield* engine.list({ limit: 10 })).toMatchObject({
          unread: 2,
          counts: { active: 2, snoozed: 0, done: 0 },
        });
      }),
    ));

  it("brings a done item back unseen when it changes upstream, keeps a done one that left its source, and drops the rest", () =>
    run(
      Effect.gen(function* () {
        const source = fakeSource("source-control");
        source.lists([
          found(1, "2026-01-01T00:00:00.000Z"),
          found(2, "2026-01-01T00:00:00.000Z"),
          found(3, "2026-01-01T00:00:00.000Z"),
        ]);
        const { engine, all } = yield* setup({ sources: [source.contribution], background: 0 });
        yield* TestClock.setTime(Date.parse("2026-02-01T00:00:00.000Z"));
        yield* engine.refresh(true);
        const byNumber = new Map((yield* all).map((item) => [item.number, item.id]));
        yield* engine.mark([byNumber.get(1)!, byNumber.get(2)!], { _tag: "done" });
        source.lists([found(1, "2026-03-01T00:00:00.000Z")]);
        yield* advance(MINUTE);
        yield* engine.refresh(true);
        const after = (yield* all).map(({ number, doneAt, seenAt, goneAt }) => ({
          number,
          done: doneAt !== null,
          seenAt,
          gone: goneAt !== null,
        }));
        expect(after.toSorted((a, b) => a.number - b.number)).toEqual([
          { number: 1, done: false, seenAt: null, gone: false },
          { number: 2, done: true, seenAt: null, gone: true },
        ]);
      }),
    ));

  it("keeps at most the cap, giving up gone items first and then the least recently updated", () =>
    run(
      Effect.gen(function* () {
        const source = fakeSource("source-control");
        source.lists([found(1, "2026-06-01T00:00:00.000Z")]);
        const { engine, all } = yield* setup({ sources: [source.contribution], background: 0 });
        yield* engine.refresh(true);
        yield* engine.mark([(yield* all)[0]!.id], { _tag: "done" });
        source.lists(
          Array.from({ length: MAX_ITEMS }, (_, index) =>
            found(100 + index, new Date(Date.UTC(2026, 0, 1, 0, index)).toISOString()),
          ),
        );
        yield* advance(MINUTE);
        yield* engine.refresh(true);
        const kept = yield* all;
        expect(kept).toHaveLength(MAX_ITEMS);
        expect(kept.some((item) => item.number === 1)).toBe(false);
        source.lists(
          Array.from({ length: MAX_ITEMS + 1 }, (_, index) =>
            found(100 + index, new Date(Date.UTC(2026, 0, 1, 0, index)).toISOString()),
          ),
        );
        yield* advance(MINUTE);
        yield* engine.refresh(true);
        const numbers = (yield* all).map((item) => item.number);
        expect(numbers).toHaveLength(MAX_ITEMS);
        expect(numbers).not.toContain(100);
      }),
    ));

  it("gives up gone, then unmarked, then seen items before done or snoozed ones, never writing one it gives up", () =>
    run(
      Effect.gen(function* () {
        const storage = memoryStorage();
        const writes: Array<string> = [];
        const counted: Store.Storage["Service"] = {
          ...storage,
          put: (name, key, version, document) => {
            if (name === "items") writes.push(`put ${key}`);
            return storage.put(name, key, version, document);
          },
          delete: (name, key) => {
            if (name === "items") writes.push(`delete ${key}`);
            return storage.delete(name, key);
          },
        };
        const source = fakeSource("source-control");
        const oldest = found(1, "2025-01-01T00:00:00.000Z");
        const older = found(2, "2025-01-02T00:00:00.000Z");
        source.lists([oldest, older]);
        const { engine, all } = yield* setup({
          sources: [source.contribution],
          background: 0,
          storage: counted,
        });
        yield* TestClock.setTime(Date.parse("2026-02-01T00:00:00.000Z"));
        yield* engine.refresh(true);
        const ids = (yield* all).map((item) => item.id).toSorted();
        yield* engine.mark([ids[0]!], { _tag: "done" });
        yield* engine.mark([ids[1]!], { _tag: "seen" });
        const newer = Array.from({ length: MAX_ITEMS }, (_, index) =>
          found(100 + index, new Date(Date.UTC(2026, 0, 1, 0, index)).toISOString()),
        );
        source.lists([oldest, older, ...newer]);
        yield* advance(MINUTE);
        writes.length = 0;
        yield* engine.refresh(true);
        const firstWrites = [...writes];
        const kept = new Set((yield* all).map((item) => item.number));
        writes.length = 0;
        yield* advance(MINUTE);
        yield* engine.refresh(true);

        expect(kept.size).toBe(MAX_ITEMS);
        expect([...kept].filter((number) => number < 102).toSorted()).toEqual([1, 2]);
        expect(firstWrites.filter((write) => write.startsWith("delete"))).toEqual([]);
        expect(firstWrites).toHaveLength(MAX_ITEMS - 2);
        expect(writes).toEqual([]);
      }),
    ));

  it("stores one source's items while another hangs, then reports the hung one and keeps what it had", () =>
    run(
      Effect.gen(function* () {
        const hung = fakeSource("slow-host", "slow.example/donnes");
        hung.lists([found(7, "2026-01-01T00:00:00.000Z", { repository: "donnes/fsearch" })]);
        const quick = fakeSource("source-control");
        const { engine, all } = yield* setup({
          sources: [hung.contribution, quick.contribution],
          background: 0,
        });
        yield* engine.refresh(true);
        hung.answers(Effect.never);
        quick.lists([found(1, "2026-01-02T00:00:00.000Z")]);
        yield* advance(MINUTE);
        const reading = yield* Effect.forkScoped(engine.refresh(true));
        yield* advance(0);
        expect((yield* all).map((item) => item.number).toSorted()).toEqual([1, 7]);
        yield* advance(Engine.SOURCE_TIMEOUT_MS);
        const { sources } = yield* Fiber.join(reading);
        expect(sources.map(({ source, error }) => ({ source, failed: error !== null }))).toEqual([
          { source: "slow-host", failed: true },
          { source: "source-control", failed: false },
        ]);
        expect((yield* all).map((item) => item.number).toSorted()).toEqual([1, 7]);
      }),
    ));

  it("reads again on its cadence after a refresh whose caller left while a source hung", () =>
    run(
      Effect.gen(function* () {
        const source = fakeSource("source-control");
        const { engine } = yield* setup({ sources: [source.contribution] });
        source.answers(Effect.never);
        const leaving = yield* Effect.forkScoped(engine.refresh(true));
        yield* advance(0);
        expect(source.reads).toHaveLength(1);
        yield* Fiber.interrupt(leaving);
        source.lists([]);
        yield* advance(10 * MINUTE);
        expect(source.reads.length).toBeGreaterThan(1);
      }),
    ));

  it("counts a stored last read in the future, as after the clock moved back, as made now", () =>
    run(
      Effect.gen(function* () {
        const source = fakeSource("source-control");
        const storage = memoryStorage();
        yield* storage.setValue("lastRead", Date.parse("2026-12-14T00:00:00.000Z"));
        yield* TestClock.setTime(Date.parse("2026-12-13T00:00:00.000Z"));
        yield* setup({ sources: [source.contribution], storage });
        yield* advance(5 * MINUTE - 1);
        expect(source.reads).toHaveLength(0);
        yield* advance(1);
        expect(source.reads).toHaveLength(1);
      }),
    ));

  it("reads on a refresh only when the last read began ten seconds ago or more", () =>
    run(
      Effect.gen(function* () {
        const source = fakeSource("source-control");
        const { engine } = yield* setup({ sources: [source.contribution], background: 0 });
        expect((yield* engine.refresh(true)).read).toBe(true);
        yield* advance(Engine.REFRESH_SPACING_MS - 1);
        expect((yield* engine.refresh(true)).read).toBe(false);
        yield* advance(1);
        expect((yield* engine.refresh(true)).read).toBe(true);
        expect(source.reads).toHaveLength(2);
      }),
    ));

  it("closes out an item only when a good read of its own repository no longer lists it", () =>
    run(
      Effect.gen(function* () {
        const source = fakeSource("source-control");
        const other = "github.com/donnes-work";
        source.answers(
          Effect.succeed({
            accounts: [
              goodRead("github.com/donnes", [
                found(1, "2026-01-01T00:00:00.000Z"),
                found(2, "2026-01-01T00:00:00.000Z", { repository: "donnes/fsearch" }),
              ]),
              goodRead(other, [found(3, "2026-01-01T00:00:00.000Z")]),
            ],
            unplaced: [],
          }),
        );
        const { engine, all } = yield* setup({ sources: [source.contribution], background: 0 });
        yield* engine.refresh(true);
        const numbers = Effect.map(all, (items) => items.map((item) => item.number).toSorted());
        expect(yield* numbers).toEqual([1, 2, 3]);

        source.answers(
          Effect.succeed({
            accounts: [
              {
                account: "github.com/donnes",
                repositories: [
                  { repository: "donnes/unblock", projects: [], error: "GitHub refused it." },
                ],
              },
            ],
            unplaced: [{ name: "github.com", error: "gh did not answer in time." }],
          }),
        );
        yield* advance(MINUTE);
        const partial = yield* engine.refresh(true);
        const afterPartial = yield* numbers;

        source.answers(
          Effect.succeed({ accounts: [goodRead("github.com/donnes", [])], unplaced: [] }),
        );
        yield* advance(MINUTE);
        yield* engine.refresh(true);

        expect(afterPartial).toEqual([1, 2, 3]);
        expect(
          partial.sources.map(({ account, error, unread }) => ({ account, error, unread })),
        ).toEqual([
          { account: "github.com", error: "gh did not answer in time.", unread: [] },
          {
            account: "github.com/donnes",
            error: null,
            unread: [{ repository: "donnes/unblock", error: "GitHub refused it." }],
          },
        ]);
        expect(yield* numbers).toEqual([]);
      }),
    ));

  it("keeps an item a cut search could not reach, and closes out one it could", () =>
    run(
      Effect.gen(function* () {
        const source = fakeSource("source-control");
        source.lists([
          found(1, "2026-01-01T00:00:00.000Z"),
          found(2, "2026-01-05T00:00:00.000Z"),
          found(3, "2026-01-09T00:00:00.000Z"),
        ]);
        const { engine, all } = yield* setup({ sources: [source.contribution], background: 0 });
        yield* engine.refresh(true);
        source.answers(
          Effect.succeed({
            accounts: [
              {
                account: "github.com/donnes",
                repositories: [
                  {
                    repository: "donnes/unblock",
                    projects: [],
                    items: [found(3, "2026-01-09T00:00:00.000Z")],
                    reachedBack: "2026-01-05T00:00:00Z",
                  },
                ],
              },
            ],
            unplaced: [],
          }),
        );
        yield* advance(MINUTE);
        yield* engine.refresh(true);
        expect((yield* all).map((item) => item.number).toSorted()).toEqual([1, 2, 3]);
        source.answers(
          Effect.succeed({
            accounts: [
              {
                account: "github.com/donnes",
                repositories: [
                  {
                    repository: "donnes/unblock",
                    projects: [],
                    items: [found(2, "2026-01-05T00:00:00.000Z")],
                    reachedBack: "2026-01-05T00:00:00Z",
                  },
                ],
              },
            ],
            unplaced: [],
          }),
        );
        yield* advance(MINUTE);
        yield* engine.refresh(true);
        expect((yield* all).map((item) => item.number).toSorted()).toEqual([1, 2]);
      }),
    ));

  createVitestPropTest(it)(
    "pages through a sort once each, ranked items first in its order, then by newest change",
    { maxRuns: 80 },
    property(
      gen.array(gen.tuple(gen.constantFrom(null, 0, 1, 2), gen.int(0, 3)), {
        minLength: 1,
        maxLength: 12,
      }),
      gen.constantFrom<Engine.Order | undefined>(
        undefined,
        { rank: "readiness", descending: true },
        { rank: "readiness", descending: false },
        { rank: "updated", descending: false },
      ),
      gen.int(1, 4),
      (rows, order, limit) =>
        run(
          Effect.gen(function* () {
            const source = fakeSource("source-control");
            source.lists(
              rows.map(([rank, hour], index) =>
                found(
                  index + 1,
                  `2026-01-01T0${hour}:00:00Z`,
                  rank === null ? {} : { ranks: { readiness: rank } },
                ),
              ),
            );
            const { engine } = yield* setup({ sources: [source.contribution], background: 0 });
            yield* engine.read(false);
            const paged: Array<number> = [];
            let cursor: string | undefined;
            do {
              const page = yield* engine.list({ order, limit, cursor });
              paged.push(...page.items.map((item) => item.number));
              cursor = page.next ?? undefined;
            } while (cursor !== undefined);
            const keyOf = (number: number) => {
              const [rank, hour] = rows[number - 1]!;
              const ranked = order?.rank === "updated" ? hour : ((order && rank) ?? null);
              return { ranked, hour, id: `${number}` };
            };
            const expected = rows
              .map((_, index) => index + 1)
              .toSorted((a, b) => {
                const x = keyOf(a);
                const y = keyOf(b);
                if (x.ranked !== y.ranked) {
                  if (x.ranked === null) return 1;
                  if (y.ranked === null) return -1;
                  return order?.descending === false ? x.ranked - y.ranked : y.ranked - x.ranked;
                }
                return y.hour - x.hour || x.id.localeCompare(y.id);
              });
            expect(paged).toEqual(expected);
          }),
        ),
    ),
  );

  it("keeps same-named repositories on different hosts apart when listing a project", () =>
    run(
      Effect.gen(function* () {
        const source = fakeSource("source-control");
        source.answers(
          Effect.succeed({
            accounts: [hostAccount("github.com"), hostAccount("git.example")],
            unplaced: [],
          }),
        );
        const { engine } = yield* setup({ sources: [source.contribution], background: 0 });
        yield* engine.read(false);
        const { items } = yield* engine.list({ project: "git.example", limit: 10 });
        expect(items.map((item) => item.account)).toEqual(["git.example/donnes"]);
        yield* engine.mark([items[0]!.id], { _tag: "done" });
        source.answers(Effect.succeed({ accounts: [hostAccount("github.com")], unplaced: [] }));
        yield* engine.read(false);
        const removed = yield* engine.list({ project: "git.example", done: true, limit: 10 });
        expect(removed.items).toHaveLength(0);
      }),
    ));

  it("filters by query across title, number and facets, and toggles unread back on", () =>
    run(
      Effect.gen(function* () {
        const source = fakeSource("source-control");
        source.lists([
          found(11, "2026-12-15T10:00:00Z", {
            title: "Fix macOS tooltip alignment",
            facets: { labels: ["ui"], review: ["review-required"] },
          }),
          found(22, "2026-12-15T09:00:00Z", {
            title: "Upgrade database pool",
            facets: { labels: ["backend"] },
          }),
        ]);
        const { engine } = yield* setup({ sources: [source.contribution], background: 0 });
        yield* engine.read(false);
        const byTitle = yield* engine.list({ query: "tooltip", limit: 10 });
        expect(byTitle.items.map((item) => item.number)).toEqual([11]);
        const byFacet = yield* engine.list({ query: "backend", limit: 10 });
        expect(byFacet.items.map((item) => item.number)).toEqual([22]);
        const byNumber = yield* engine.list({ query: "#11", limit: 10 });
        expect(byNumber.items.map((item) => item.number)).toEqual([11]);
        expect((yield* engine.list({ query: "github", limit: 10 })).items).toEqual([]);
        expect((yield* engine.list({ query: "review", limit: 10 })).items).toEqual([]);

        const id = byTitle.items[0]!.id;
        yield* engine.mark([id], { _tag: "seen" });
        expect((yield* engine.list({ limit: 10 })).unread).toBe(1);
        yield* engine.mark([id], { _tag: "unread" });
        expect((yield* engine.list({ limit: 10 })).unread).toBe(2);
      }),
    ));
});
