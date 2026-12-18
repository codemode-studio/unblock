import * as AutomationsTrigger from "@unblock/extension-automations/trigger";
import { Store } from "@unblock/sdk";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import { describe, expect, it } from "vite-plus/test";

import * as Engine from "../src/engine.ts";
import { matchesEvent, matchesPayload, matchesTopic } from "../src/match.ts";
import { STREAM_BUFFER } from "../src/model.ts";
import * as Trigger from "../src/trigger.ts";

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

describe("topic & payload matching", () => {
  it("matches exact, single-segment, trailing-prefix and multi-segment wildcards", () => {
    expect(matchesTopic("ci.failed", "ci.failed")).toBe(true);
    expect(matchesTopic("ci.failed", "ci.passed")).toBe(false);
    expect(matchesTopic("ci.*", "ci.failed")).toBe(true);
    expect(matchesTopic("ci.*", "ci.run.failed")).toBe(true);
    expect(matchesTopic("ci.*", "ci")).toBe(false);
    expect(matchesTopic("*.failed", "ci.failed")).toBe(true);
    expect(matchesTopic("*.failed", "deploy.failed")).toBe(true);
    expect(matchesTopic("*.failed", "a.b.failed")).toBe(false);
    expect(matchesTopic("bot.*.sent", "bot.message.sent")).toBe(true);
    expect(matchesTopic("bot.*.sent", "bot.a.b.sent")).toBe(false);
    expect(matchesTopic("bot.#", "bot")).toBe(true);
    expect(matchesTopic("bot.#", "bot.mentioned")).toBe(true);
    expect(matchesTopic("bot.#", "bot.message.sent")).toBe(true);
    expect(matchesTopic("bot.**", "bot.a.b.c")).toBe(true);
    expect(matchesTopic("#", "anything.at.all")).toBe(true);
    expect(matchesTopic("*", "anything.at.all")).toBe(true);
  });

  it("matches flat and dotted payload fields", () => {
    const payload = {
      repo: "donnes/monodrive",
      attempt: 2,
      flaky: false,
      run: { status: "failed" },
    };
    expect(matchesPayload(undefined, payload)).toBe(true);
    expect(matchesPayload({ repo: "donnes/monodrive", attempt: 2, flaky: false }, payload)).toBe(
      true,
    );
    expect(matchesPayload({ "run.status": "failed" }, payload)).toBe(true);
    expect(matchesPayload({ repo: "donnes/unblock" }, payload)).toBe(false);
    expect(matchesPayload({ "run.status": "passed" }, payload)).toBe(false);
    expect(
      matchesEvent({ topic: "ci.failed", payload }, "ci.*", {
        repo: "donnes/monodrive",
        "run.status": "failed",
      }),
    ).toBe(true);
  });
});

describe("events engine", () => {
  it("persists ordered events, deduplicates by idempotencyKey, prunes past cap, and survives reload", async () => {
    const storage = memoryStorage();

    const first = await Effect.runPromise(
      Effect.gen(function* () {
        const engine = yield* Engine.make({ maxStoredEvents: 3 });
        const a = yield* engine.publish({
          topic: "ci.failed",
          source: "github",
          payload: { repo: "donnes/monodrive", sha: "abc" },
          idempotencyKey: "run-1",
        });
        const dup = yield* engine.publish({
          topic: "ci.failed",
          source: "github",
          payload: { repo: "donnes/monodrive", sha: "abc" },
          idempotencyKey: "run-1",
        });
        const b = yield* engine.publish({
          topic: "bot.mentioned",
          source: "person",
          payload: { target: "shipwright" },
        });
        const c = yield* engine.publish({
          topic: "ci.passed",
          source: "github",
          payload: { repo: "donnes/unblock" },
        });
        const d = yield* engine.publish({
          topic: "ci.failed",
          source: "github",
          payload: { repo: "donnes/vorea" },
        });
        const listed = yield* engine.list({ pattern: "ci.*" });
        const after = yield* engine.list({ afterSeq: 2 });
        return { a, dup, b, c, d, listed, after };
      }).pipe(Effect.provideService(Store.Storage, storage)),
    );

    expect(first.a.duplicate).toBe(false);
    expect(first.dup.duplicate).toBe(true);
    expect(first.dup.event.id).toBe(first.a.event.id);
    expect(first.d.event.seq).toBe(4);
    expect(first.listed.events.map((e) => e.seq)).toEqual([3, 4]);
    expect(first.after.events.map((e) => e.seq)).toEqual([3, 4]);

    const reloaded = await Effect.runPromise(
      Effect.gen(function* () {
        const engine = yield* Engine.make({ maxStoredEvents: 3 });
        const next = yield* engine.publish({
          topic: "deploy.done",
          source: "ci",
          payload: { env: "prod" },
        });
        const all = yield* engine.list();
        return { next, all };
      }).pipe(Effect.provideService(Store.Storage, storage)),
    );
    expect(reloaded.next.event.seq).toBe(5);
    expect(reloaded.all.events.map((e) => e.seq)).toEqual([3, 4, 5]);
  });

  it("holds a stream reader that stopped no more than its buffer, then gives it a fresh snapshot and the events after it", async () => {
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const engine = yield* Engine.make();
        const live = (yield* engine.subscribeLive)({ pattern: "ci.*", limit: 2, afterSeq: 0 });
        const published = STREAM_BUFFER + 4;
        for (let index = 0; index < published; index++) {
          yield* engine.publish({
            topic: index % 2 === 0 ? "ci.failed" : "bot.said",
            source: "ci",
          });
        }
        const next = Effect.map(Stream.runCollect(Stream.take(live, 1)), ([item]) =>
          item?.kind === "snapshot"
            ? { snapshot: item.events.map((event) => event.seq), latestSeq: item.latestSeq }
            : { event: item?.event.seq },
        );
        const behind = yield* next;
        yield* engine.publish({ topic: "ci.passed", source: "ci" });
        return { published, behind, after: yield* next };
      }).pipe(Effect.scoped, Effect.provideService(Store.Storage, memoryStorage())),
    );

    expect(result).toEqual({
      published: result.published,
      behind: {
        snapshot: [result.published - 3, result.published - 1],
        latestSeq: result.published,
      },
      after: { event: result.published + 1 },
    });
  });

  it("rejects oversized payloads", async () => {
    const storage = memoryStorage();
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const engine = yield* Engine.make();
        return yield* engine
          .publish({
            topic: "ci.failed",
            source: "ci",
            payload: { blob: "x".repeat(20 * 1024) },
          })
          .pipe(Effect.flip);
      }).pipe(Effect.provideService(Store.Storage, storage)),
    );
    expect(result._tag).toBe("EventRefused");
    expect(result.message).toContain("exceeding");
  });

  it("tracks durable subscriptions with deduplication per maker and removal", async () => {
    const storage = memoryStorage();
    const res = await Effect.runPromise(
      Effect.gen(function* () {
        const engine = yield* Engine.make();
        const s1 = yield* engine.subscribe({
          pattern: "ci.*",
          match: { repo: "donnes/monodrive" },
          subscriber: "shipwright",
        });
        const s1Dup = yield* engine.subscribe({
          pattern: "ci.*",
          match: { repo: "donnes/monodrive" },
          subscriber: "shipwright",
        });
        const s2 = yield* engine.subscribe({
          pattern: "bot.#",
          subscriber: "chief",
        });
        const byThread = (thread: string) =>
          engine.subscribe({
            pattern: "deploy.*",
            subscriber: "agent",
            createdBy: { who: "agent", thread },
          });
        const first = yield* byThread("thread-a");
        const second = yield* byThread("thread-b");
        const firstAgain = yield* byThread("thread-a");
        const perThread = {
          created: [first.created, second.created, firstAgain.created],
          shared: second.subscription.id === first.subscription.id,
          again: firstAgain.subscription.id === first.subscription.id,
        };
        yield* engine.unsubscribe(first.subscription.id, () => true);
        yield* engine.unsubscribe(second.subscription.id, () => true);
        const before = yield* engine.listSubscriptions();
        const onlyShipwright = yield* engine.listSubscriptions({ subscriber: "shipwright" });
        const refused = yield* Effect.flip(engine.unsubscribe(s1.subscription.id, () => false));
        const removed = yield* engine.unsubscribe(s1.subscription.id, () => true);
        const removedAgain = yield* engine.unsubscribe(s1.subscription.id, () => true);
        const after = yield* engine.listSubscriptions();
        return {
          s1,
          s1Dup,
          s2,
          perThread,
          before,
          onlyShipwright,
          refused,
          removed,
          removedAgain,
          after,
        };
      }).pipe(Effect.provideService(Store.Storage, storage)),
    );

    expect(res.s1.created).toBe(true);
    expect(res.s1Dup.created).toBe(false);
    expect(res.s1Dup.subscription.id).toBe(res.s1.subscription.id);
    expect(res.perThread).toEqual({ created: [true, true, false], shared: false, again: true });
    expect(res.before.subscriptions).toHaveLength(2);
    expect(res.onlyShipwright.subscriptions).toHaveLength(1);
    expect(res.refused.message).toContain("made by another caller");
    expect(res.removed.removed).toBe(true);
    expect(res.removedAgain.removed).toBe(false);
    expect(res.after.subscriptions.map((s) => s.id)).toEqual([res.s2.subscription.id]);
  });
});

describe("events.topic automation trigger", () => {
  it("validates fields and fires only matching armed triggers", async () => {
    const storage = memoryStorage();
    const result = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const engine = yield* Engine.make();
          const trigger = Trigger.make(engine.subscribePubSub);

          const badTopic = yield* trigger.implementation
            .check({ id: "t1", kind: "events.topic", topic: "BAD TOPIC" })
            .pipe(Effect.flip);
          const badField = yield* trigger.implementation
            .check({ id: "t1", kind: "events.topic", topic: "ci.*", extra: true })
            .pipe(Effect.flip);
          const valid = yield* trigger.implementation.check({
            id: "t1",
            kind: "events.topic",
            topic: "ci.*",
            match: { repo: "donnes/monodrive" },
          });

          const firings = yield* Queue.unbounded<AutomationsTrigger.Firing>();
          const armedGate = yield* Deferred.make<void>();
          const armedStream = Stream.fromEffect(
            Effect.succeed<ReadonlyArray<AutomationsTrigger.Armed>>([
              {
                automationId: "auto-1",
                projectId: "proj-1",
                trigger: valid,
              },
            ]).pipe(Effect.tap(() => Deferred.succeed(armedGate, undefined))),
          );

          yield* trigger.implementation.follow!(armedStream, (firing) =>
            Queue.offer(firings, firing).pipe(Effect.asVoid),
          );
          yield* Deferred.await(armedGate);

          yield* engine.publish({
            topic: "ci.failed",
            source: "github",
            payload: { repo: "donnes/other" },
          });
          yield* engine.publish({
            topic: "deploy.done",
            source: "ci",
            payload: { repo: "donnes/monodrive" },
          });
          const matched = yield* engine.publish({
            topic: "ci.failed",
            source: "github",
            payload: { repo: "donnes/monodrive", runId: 42 },
            level: "auto-accept-edits",
            thread: "thread-monodrive",
            runDepth: 1,
          });

          const fired = yield* Queue.take(firings);
          return { badTopic, badField, valid, matched, fired };
        }).pipe(Effect.provideService(Store.Storage, storage)),
      ),
    );

    expect(result.badTopic._tag).toBe("TriggerInvalid");
    expect(result.badField._tag).toBe("TriggerInvalid");
    expect(result.fired.automationId).toBe("auto-1");
    expect(result.fired.triggerId).toBe("t1");
    expect(result.fired.eventKey).toBe(result.matched.event.id);
    expect(result.fired).toMatchObject({
      level: "auto-accept-edits",
      thread: "thread-monodrive",
      runDepth: 1,
    });
    expect(result.fired.data).toMatchObject({
      topic: "ci.failed",
      source: "github",
      payload: { repo: "donnes/monodrive", runId: 42 },
    });
  });
});
