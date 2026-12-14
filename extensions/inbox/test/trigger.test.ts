import type * as AutomationsTrigger from "@unblock/extension-automations/trigger";
import { ExtensionId } from "@unblock/contracts/extension";
import { Store } from "@unblock/sdk";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as TestClock from "effect/testing/TestClock";
import { describe, expect, it } from "vite-plus/test";

import * as Engine from "../src/engine.ts";
import { MAX_ITEMS } from "../src/model.ts";
import type * as Source from "../src/source.ts";
import * as InboxTrigger from "../src/trigger.ts";

const settle = Effect.forEach(Array.from({ length: 50 }), () => Effect.yieldNow, {
  discard: true,
});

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

const fakeSource = (id: string, account = "github.com/donnes") => {
  let answer: Source.Read = { accounts: [], unplaced: [] };
  const contribution: Engine.Contribution = {
    extensionId: ExtensionId.make(id),
    descriptor: { title: id },
    implementation: {
      read: () => Effect.sync(() => answer),
    },
  };
  return {
    contribution,
    set: (read: Source.Read) => {
      answer = read;
    },
    account,
  };
};

const makeEngine = (source: Engine.Contribution) =>
  Engine.make({
    sources: Effect.succeed([source]),
    projects: Effect.succeed([]),
    background: Effect.succeed(0),
    backgroundChanges: Stream.empty,
    started: Effect.void,
  });

const summarize = (list: ReadonlyArray<AutomationsTrigger.Firing>) =>
  list.map((each) => ({
    automationId: each.automationId,
    eventKey: each.eventKey,
    event: (each.data as { event?: string })?.event,
    ref: (each.data as { ref?: string })?.ref,
    project: (each.data as { project?: string | null })?.project,
  }));

describe("the inbox.item automation trigger", () => {
  it("validates filter fields and rejects unknown or malformed values", async () => {
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const source = fakeSource("source-control");
        const engine = yield* makeEngine(source.contribution);
        const kind = InboxTrigger.make(engine.subscribeChanges);
        const check = (trigger: AutomationsTrigger.Trigger) =>
          kind.implementation.check(trigger).pipe(
            Effect.match({
              onSuccess: (kept) => ({ ok: true as const, kept }),
              onFailure: (error) => ({ ok: false as const, message: error.message }),
            }),
          );

        return {
          minimal: yield* check({ id: "trig-1", kind: "inbox.item" }),
          full: yield* check({
            id: "trig-2",
            kind: "inbox.item",
            itemKind: "issue",
            reason: "assigned",
            state: "open",
            repository: "donnes/unblock",
            project: "project-unblock",
            on: "any",
          }),
          unknownField: yield* check({
            id: "trig-3",
            kind: "inbox.item",
            repo: "donnes/unblock",
          }),
          badItemKind: yield* check({ id: "trig-4", kind: "inbox.item", itemKind: "commit" }),
          badReason: yield* check({ id: "trig-5", kind: "inbox.item", reason: "subscribed" }),
          badState: yield* check({ id: "trig-6", kind: "inbox.item", state: "archived" }),
          badOn: yield* check({ id: "trig-7", kind: "inbox.item", on: "closed" }),
          badRepoSpace: yield* check({ id: "trig-8", kind: "inbox.item", repository: "donnes/ a" }),
          badRepoEmpty: yield* check({ id: "trig-9", kind: "inbox.item", repository: "" }),
          badProject: yield* check({ id: "trig-10", kind: "inbox.item", project: "  " }),
        };
      }).pipe(
        Effect.scoped,
        Effect.provideService(Store.Storage, memoryStorage()),
        Effect.provide(TestClock.layer()),
      ),
    );

    expect(result.minimal).toEqual({ ok: true, kept: { id: "trig-1", kind: "inbox.item" } });
    expect(result.full).toEqual({
      ok: true,
      kept: {
        id: "trig-2",
        kind: "inbox.item",
        itemKind: "issue",
        reason: "assigned",
        state: "open",
        repository: "donnes/unblock",
        project: "project-unblock",
        on: "any",
      },
    });
    expect(result.unknownField).toMatchObject({
      ok: false,
      message: expect.stringContaining("repo"),
    });
    expect(result.badItemKind).toMatchObject({
      ok: false,
      message: expect.stringContaining("itemKind"),
    });
    expect(result.badReason).toMatchObject({
      ok: false,
      message: expect.stringContaining("reason"),
    });
    expect(result.badState).toMatchObject({ ok: false, message: expect.stringContaining("state") });
    expect(result.badOn).toMatchObject({ ok: false, message: expect.stringContaining("on") });
    expect(result.badRepoSpace).toMatchObject({
      ok: false,
      message: expect.stringContaining("repository"),
    });
    expect(result.badRepoEmpty).toMatchObject({
      ok: false,
      message: expect.stringContaining("repository"),
    });
    expect(result.badProject).toMatchObject({
      ok: false,
      message: expect.stringContaining("project"),
    });
  });

  it("fires on arrival, update modes, filter transitions, shared repositories, and returns after close-out, never on marks or identical reads", async () => {
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse("2026-12-14T12:00:00Z"));
        const source = fakeSource("source-control");
        const engine = yield* makeEngine(source.contribution);
        yield* engine.start;
        const kind = InboxTrigger.make(engine.subscribeChanges);

        const armed = yield* SubscriptionRef.make<ReadonlyArray<AutomationsTrigger.Armed>>([
          {
            automationId: "automation-arrived",
            projectId: "project-unblock",
            trigger: {
              id: "trig-1",
              kind: "inbox.item",
              itemKind: "pull_request",
              reason: "review_requested",
            },
          },
          {
            automationId: "automation-updated",
            projectId: "project-unblock",
            trigger: { id: "trig-2", kind: "inbox.item", on: "updated" },
          },
          {
            automationId: "automation-shared",
            projectId: "project-unblock-second",
            trigger: { id: "trig-3", kind: "inbox.item", on: "any" },
          },
          {
            automationId: "automation-repo-only",
            projectId: "project-unrelated",
            trigger: { id: "trig-4", kind: "inbox.item", repository: "DONNES/FSEARCH" },
          },
        ]);

        const fired: Array<AutomationsTrigger.Firing> = [];
        yield* kind.implementation.follow!(SubscriptionRef.changes(armed), (firing) =>
          Effect.sync(() => void fired.push(firing)),
        );
        yield* settle;

        const readItems = (
          unblockItems: ReadonlyArray<Source.Found>,
          fsearchItems: ReadonlyArray<Source.Found> = [],
        ) =>
          Effect.gen(function* () {
            source.set({
              accounts: [
                {
                  account: source.account,
                  repositories: [
                    {
                      repository: "donnes/unblock",
                      projects: ["project-unblock", "project-unblock-second"],
                      items: unblockItems,
                      reachedBack: null,
                    },
                    {
                      repository: "donnes/fsearch",
                      projects: ["project-fsearch"],
                      items: fsearchItems,
                      reachedBack: null,
                    },
                  ],
                },
              ],
              unplaced: [],
            });
            yield* engine.read(true);
            yield* settle;
          });

        // 1. First read: PR #1 (authored -> doesn't match review_requested yet), PR #2 (review_requested), fsearch issue #9.
        yield* readItems(
          [
            found(1, "2026-12-14T10:00:00Z", { reason: "authored" }),
            found(2, "2026-12-14T11:00:00Z", { reason: "review_requested" }),
          ],
          [
            found(9, "2026-12-14T11:30:00Z", {
              kind: "issue",
              repository: "donnes/fsearch",
              url: "https://github.com/donnes/fsearch/issues/9",
              project: "project-fsearch",
              reason: "assigned",
            }),
          ],
        );
        const afterFirst = fired.splice(0);

        // 2. Identical read -> zero firings.
        yield* readItems(
          [
            found(1, "2026-12-14T10:00:00Z", { reason: "authored" }),
            found(2, "2026-12-14T11:00:00Z", { reason: "review_requested" }),
          ],
          [
            found(9, "2026-12-14T11:30:00Z", {
              kind: "issue",
              repository: "donnes/fsearch",
              url: "https://github.com/donnes/fsearch/issues/9",
              project: "project-fsearch",
              reason: "assigned",
            }),
          ],
        );
        const afterIdentical = fired.splice(0);

        // 3. Local marks (seen, snooze, snooze expiry, done, reopen) -> zero firings.
        const pr2Id = Engine.idOf(
          "source-control",
          source.account,
          found(2, "2026-12-14T11:00:00Z"),
        );
        yield* engine.mark([pr2Id], { _tag: "seen" });
        yield* engine.mark([pr2Id], { _tag: "snooze", until: "2026-12-14T12:05:00Z" });
        yield* TestClock.adjust("6 minutes");
        yield* settle;
        yield* engine.mark([pr2Id], { _tag: "done" });
        yield* settle;
        const afterMarks = fired.splice(0);

        // 4. PR #1 transitions reason authored -> review_requested (newly matches automation-arrived!).
        //    PR #2 gets an upstream comment update (does NOT re-fire automation-arrived, DOES fire automation-updated and automation-shared).
        yield* readItems([
          found(1, "2026-12-14T12:10:00Z", { reason: "review_requested" }),
          found(2, "2026-12-14T12:15:00Z", { reason: "review_requested" }),
        ]);
        const afterTransition = fired.splice(0);

        // 5. Mark PR #2 done, close it out (absent from read -> goneAt set -> zero firings), then bring it back upstream -> arrived!
        yield* engine.mark([pr2Id], { _tag: "done" });
        yield* readItems([found(1, "2026-12-14T12:10:00Z", { reason: "review_requested" })]);
        const afterClosedOut = fired.splice(0);

        yield* readItems([
          found(1, "2026-12-14T12:10:00Z", { reason: "review_requested" }),
          found(2, "2026-12-14T12:30:00Z", { reason: "review_requested" }),
        ]);
        const afterReturned = fired.splice(0);

        return {
          afterFirst,
          afterIdentical,
          afterMarks,
          afterTransition,
          afterClosedOut,
          afterReturned,
        };
      }).pipe(
        Effect.scoped,
        Effect.provideService(Store.Storage, memoryStorage()),
        Effect.provide(TestClock.layer()),
      ),
    );

    expect(summarize(result.afterFirst)).toEqual([
      {
        automationId: "automation-repo-only",
        eventKey:
          "source-control:github.com/donnes:issue:donnes/fsearch#9@2026-12-14T11:30:00Z:assigned:open",
        event: "arrived",
        ref: "fsearch#9",
        project: "project-fsearch",
      },
      {
        automationId: "automation-arrived",
        eventKey:
          "source-control:github.com/donnes:pr:donnes/unblock#2@2026-12-14T11:00:00Z:review_requested:open",
        event: "arrived",
        ref: "unblock#2",
        project: "project-unblock",
      },
      {
        automationId: "automation-shared",
        eventKey:
          "source-control:github.com/donnes:pr:donnes/unblock#2@2026-12-14T11:00:00Z:review_requested:open",
        event: "arrived",
        ref: "unblock#2",
        project: "project-unblock-second",
      },
      {
        automationId: "automation-shared",
        eventKey:
          "source-control:github.com/donnes:pr:donnes/unblock#1@2026-12-14T10:00:00Z:authored:open",
        event: "arrived",
        ref: "unblock#1",
        project: "project-unblock-second",
      },
    ]);
    expect(result.afterIdentical).toEqual([]);
    expect(result.afterMarks).toEqual([]);
    expect(summarize(result.afterTransition)).toEqual([
      {
        automationId: "automation-updated",
        eventKey:
          "source-control:github.com/donnes:pr:donnes/unblock#2@2026-12-14T12:15:00Z:review_requested:open",
        event: "updated",
        ref: "unblock#2",
        project: "project-unblock",
      },
      {
        automationId: "automation-shared",
        eventKey:
          "source-control:github.com/donnes:pr:donnes/unblock#2@2026-12-14T12:15:00Z:review_requested:open",
        event: "updated",
        ref: "unblock#2",
        project: "project-unblock-second",
      },
      {
        automationId: "automation-arrived",
        eventKey:
          "source-control:github.com/donnes:pr:donnes/unblock#1@2026-12-14T12:10:00Z:review_requested:open",
        event: "arrived",
        ref: "unblock#1",
        project: "project-unblock",
      },
      {
        automationId: "automation-updated",
        eventKey:
          "source-control:github.com/donnes:pr:donnes/unblock#1@2026-12-14T12:10:00Z:review_requested:open",
        event: "updated",
        ref: "unblock#1",
        project: "project-unblock",
      },
      {
        automationId: "automation-shared",
        eventKey:
          "source-control:github.com/donnes:pr:donnes/unblock#1@2026-12-14T12:10:00Z:review_requested:open",
        event: "updated",
        ref: "unblock#1",
        project: "project-unblock-second",
      },
    ]);
    expect(result.afterClosedOut).toEqual([]);
    expect(summarize(result.afterReturned)).toEqual([
      {
        automationId: "automation-arrived",
        eventKey:
          "source-control:github.com/donnes:pr:donnes/unblock#2@2026-12-14T12:30:00Z:review_requested:open",
        event: "arrived",
        ref: "unblock#2",
        project: "project-unblock",
      },
      {
        automationId: "automation-shared",
        eventKey:
          "source-control:github.com/donnes:pr:donnes/unblock#2@2026-12-14T12:30:00Z:review_requested:open",
        event: "arrived",
        ref: "unblock#2",
        project: "project-unblock-second",
      },
    ]);
  });

  it("never fires for items already stored before an automation is created, nor for items evicted past the cap", async () => {
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse("2026-12-14T12:00:00Z"));
        const source = fakeSource("source-control");
        const engine = yield* makeEngine(source.contribution);
        yield* engine.start;
        const kind = InboxTrigger.make(engine.subscribeChanges);

        const existing = Array.from({ length: MAX_ITEMS }, (_, index) =>
          found(
            index + 1,
            new Date(Date.parse("2026-12-14T00:00:00Z") + (index + 1) * 60_000).toISOString(),
          ),
        );
        source.set({
          accounts: [
            {
              account: source.account,
              repositories: [
                {
                  repository: "donnes/unblock",
                  projects: ["project-unblock"],
                  items: existing,
                  reachedBack: null,
                },
              ],
            },
          ],
          unplaced: [],
        });
        yield* engine.read(true);

        const armed = yield* SubscriptionRef.make<ReadonlyArray<AutomationsTrigger.Armed>>([
          {
            automationId: "automation-1",
            projectId: "project-unblock",
            trigger: { id: "t1", kind: "inbox.item" },
          },
        ]);
        const fired: Array<AutomationsTrigger.Firing> = [];
        yield* kind.implementation.follow!(SubscriptionRef.changes(armed), (firing) =>
          Effect.sync(() => void fired.push(firing)),
        );
        yield* settle;

        // Re-read the existing 500 items plus one older item that is immediately evicted past MAX_ITEMS.
        const evictedOld = found(999, "2026-12-13T00:00:00Z");
        source.set({
          accounts: [
            {
              account: source.account,
              repositories: [
                {
                  repository: "donnes/unblock",
                  projects: ["project-unblock"],
                  items: [...existing, evictedOld],
                  reachedBack: null,
                },
              ],
            },
          ],
          unplaced: [],
        });
        yield* engine.read(true);
        yield* settle;
        return fired;
      }).pipe(
        Effect.scoped,
        Effect.provideService(Store.Storage, memoryStorage()),
        Effect.provide(TestClock.layer()),
      ),
    );

    expect(result).toEqual([]);
  });
});
