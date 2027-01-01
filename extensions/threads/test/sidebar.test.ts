import { assert, describe, it } from "@effect/vitest";
import { gen, property } from "@anomaly/tear/pbt";
import { createVitestPropTest } from "@anomaly/tear/pbt/vitest";
import {
  EnvironmentId,
  type OrchestrationProjectShell,
  type OrchestrationV2ShellStreamItem,
  type OrchestrationV2ThreadShell,
  ProjectId,
  ProviderInstanceId,
  RunId,
  RuntimeRequestId,
  ThreadId,
} from "@unblock/orchestration-contracts";
import {
  type EnvironmentThreadShell,
  presentThreadShell,
} from "@unblock/orchestration-client-runtime/state/models";
import {
  inboxActiveOrder,
  sortWorkingThreadsBySend,
} from "@unblock/orchestration-client-runtime/state/threadInbox";
import {
  sortActiveThreadsByOrderKey,
  sortPinnedThreadsByOrderKey,
  sortSettledThreads,
  toSortableTimestamp,
} from "@unblock/orchestration-client-runtime/state/threadSort";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { expect, it as vitestIt } from "vite-plus/test";

import { orderKeyBetween } from "../src/order.ts";
import * as Sidebar from "../src/sidebar.ts";
import { type Row, rows } from "../src/sidebar-rows.ts";

const propTest = createVitestPropTest(vitestIt);
const environmentId = EnvironmentId.make("environment-1");
const NOW = "2026-06-02T00:00:00.000Z";
const nowMs = Date.parse(NOW);
const at = (iso: string) => DateTime.makeUnsafe(Date.parse(iso));
const minutes = (count: number) => DateTime.makeUnsafe(nowMs + count * 60_000);

const shell = (
  id: string,
  overrides: Partial<OrchestrationV2ThreadShell> = {},
): OrchestrationV2ThreadShell => ({
  id: ThreadId.make(id),
  projectId: ProjectId.make("project-a"),
  title: id,
  providerInstanceId: ProviderInstanceId.make("scripted"),
  modelSelection: { instanceId: ProviderInstanceId.make("scripted"), model: "scripted-model" },
  runtimeMode: "full-access",
  interactionMode: "default",
  worktreePath: null,
  activeProviderThreadId: null,
  lineage: { rootThreadId: ThreadId.make(id), parentThreadId: null, relationshipToParent: null },
  forkedFrom: null,
  createdBy: "user",
  creationSource: "web",
  activeRunId: null,
  latestVisibleMessage: null,
  hasActionableProposedPlan: false,
  itemCount: 0,
  visibleItemCount: 0,
  branch: null,
  status: "idle",
  pendingRuntimeRequest: null,
  pendingBackgroundTasks: [],
  latestRunId: null,
  latestUserMessageAt: null,
  createdAt: at("2026-06-01T00:00:00.000Z"),
  updatedAt: at("2026-06-01T00:00:00.000Z"),
  archivedAt: null,
  settledOverride: null,
  settledAt: null,
  deletedAt: null,
  lastVisitedAt: null,
  ...overrides,
});

const completedRun = (completedAt: string, status: "completed" | "failed" = "completed") => ({
  latestRunId: RunId.make(`run-${completedAt}`),
  status,
  latestRunRequestedAt: at(completedAt),
  latestRunStartedAt: at(completedAt),
  latestRunCompletedAt: at(completedAt),
});

const placed = (shells: ReadonlyArray<OrchestrationV2ThreadShell>, now = nowMs) =>
  new Map(rows(environmentId, shells, now).rows.map((row) => [row.threadId as string, row]));

const ordered = (all: ReadonlyMap<string, Row>, section: Row["section"]) =>
  [...all.values()]
    .filter((row) => row.section === section)
    .toSorted(
      (left, right) =>
        (left.orderKey < right.orderKey ? -1 : left.orderKey > right.orderKey ? 1 : 0) ||
        (left.threadId < right.threadId ? -1 : left.threadId > right.threadId ? 1 : 0),
    )
    .map((row) => row.threadId as string);

describe("sections, from upstream's getThreadListV2OrderedSection case", () => {
  const threads = [
    shell("active-later", { activeOrderKey: "t" }),
    shell("active-first", { activeOrderKey: "f" }),
    shell("active-new"),
    shell("pinned-later", { pinnedAt: at(NOW), pinOrderKey: "t", activeOrderKey: "f" }),
    shell("pinned-first", { pinnedAt: at(NOW), pinOrderKey: "f", activeOrderKey: "t" }),
    shell("settled", { settledOverride: "settled", settledAt: at(NOW) }),
    shell("archived", { archivedAt: at(NOW) }),
    shell("snoozed", { snoozedUntil: at("2026-06-03T10:00:00.000Z"), snoozedAt: at(NOW) }),
    shell("pinned-snoozed", {
      pinnedAt: at(NOW),
      snoozedUntil: at("2026-06-03T10:00:00.000Z"),
      snoozedAt: at(NOW),
    }),
  ];

  it("excludes settled, snoozed and archived rows from active and pinned, and keeps the pin order", () => {
    const all = placed(threads);
    assert.isFalse(all.has("archived"));
    assert.deepStrictEqual(ordered(all, "pinned"), ["pinned-first", "pinned-later"]);
    assert.deepStrictEqual(ordered(all, "active").toSorted(), [
      "active-first",
      "active-later",
      "active-new",
    ]);
    assert.deepStrictEqual(ordered(all, "snoozed"), ["snoozed", "pinned-snoozed"].toSorted());
    assert.deepStrictEqual(ordered(all, "settled"), ["settled"]);
  });
});

it("says a thread is empty until it shows an item or runs, a fork's inherited items included", () => {
  const all = placed([
    shell("untouched"),
    shell("forked", { visibleItemCount: 3 }),
    shell("ran", completedRun(NOW)),
  ]);
  assert.deepStrictEqual(
    [...all.values()].filter((row) => row.empty).map((row) => row.threadId as string),
    ["untouched"],
  );
});

describe("filterVisibleThreadListThreads, from upstream's case in one environment", () => {
  it("lists a moved thread once, where it continues, and keeps the copy when its continuation is not listed", () => {
    const departed = (id: string, continuesAs: string) =>
      shell(id, {
        handoff: {
          state: "departed",
          environmentId,
          handoffId: `handoff-${id}`,
          label: "Here",
          threadId: ThreadId.make(continuesAs),
        },
      });
    assert.deepStrictEqual(
      [...placed([departed("left-behind", "continues"), shell("continues")]).keys()],
      ["continues"],
    );
    assert.deepStrictEqual(
      [
        ...placed([
          departed("left", "archived-there"),
          shell("archived-there", { archivedAt: at(NOW) }),
        ]).keys(),
      ],
      ["left"],
    );
  });
});

const ids = (list: ReadonlyArray<{ readonly id: string }>) => list.map((thread) => thread.id);

/**
 * Upstream's active order for a client that never saw a group's first member return before the
 * group formed: the rows' keys depend on stored data alone, so this is the order they follow.
 */
const activeOrder = {
  ...inboxActiveOrder<EnvironmentThreadShell>(),
  originAt: (thread: EnvironmentThreadShell, formedAt: number) => {
    const run = [thread.latestRun?.requestedAt, thread.latestRun?.completedAt].map(
      (moment) => toSortableTimestamp(moment ?? undefined) ?? 0,
    );
    return run.some((moment) => moment > formedAt) ? formedAt : Math.max(...run);
  },
};

/** Upstream's adjacentGroupMembers (client-runtime/src/state/threadGroups.ts at fc9d1b57c). */
const adjacentGroupMembers = <
  T extends { readonly id: string; readonly group?: { readonly id: string } | null | undefined },
>(
  threads: ReadonlyArray<T>,
  groupsFirst = false,
): ReadonlyArray<T> => {
  const groups = new Map<string, Array<T>>();
  for (const thread of threads) {
    if (thread.group) groups.set(thread.group.id, [...(groups.get(thread.group.id) ?? []), thread]);
  }
  if (groups.size === 0) return threads;
  if (groupsFirst) return [...[...groups.values()].flat(), ...threads.filter((t) => !t.group)];
  const result: Array<T> = [];
  for (const thread of threads) {
    if (!thread.group) result.push(thread);
    else {
      result.push(...(groups.get(thread.group.id) ?? []));
      groups.delete(thread.group.id);
    }
  }
  return result;
};

/** Upstream's sortSnoozedThreads: by wake, ties in the order the threads came. */
const sortSnoozed = (threads: ReadonlyArray<EnvironmentThreadShell>) =>
  threads.toSorted(
    (left, right) =>
      (toSortableTimestamp(left.snoozedUntil ?? undefined) ?? 0) -
      (toSortableTimestamp(right.snoozedUntil ?? undefined) ?? 0),
  );

/** Every section in upstream's client order, over the sections our rows put the threads in. */
const upstreamOrder = (
  threads: ReadonlyArray<OrchestrationV2ThreadShell>,
  all: ReadonlyMap<string, Row>,
) => {
  const presented = threads.map((thread) => presentThreadShell(environmentId, thread));
  const inSection = (section: Row["section"]) =>
    presented.filter((thread) => all.get(thread.id)?.section === section);
  return {
    pinned: ids(adjacentGroupMembers(sortPinnedThreadsByOrderKey(inSection("pinned")))),
    active: ids(
      adjacentGroupMembers(
        sortActiveThreadsByOrderKey(inSection("active"), activeOrder, presented),
        true,
      ),
    ),
    working: ids(adjacentGroupMembers(sortWorkingThreadsBySend(inSection("working")), true)),
    snoozed: ids(adjacentGroupMembers(sortSnoozed(inSection("snoozed")), true)),
    settled: ids(adjacentGroupMembers(sortSettledThreads(inSection("settled")))),
  };
};

const ourOrder = (all: ReadonlyMap<string, Row>) => ({
  pinned: ordered(all, "pinned"),
  active: ordered(all, "active"),
  working: ordered(all, "working"),
  snoozed: ordered(all, "snoozed"),
  settled: ordered(all, "settled"),
});

const iso = (hours: number) =>
  new Date(Date.parse("2026-06-01T00:00:00.000Z") + hours * 3_600_000).toISOString();
const hour = (hours: number) => at(iso(hours));
const GROUPS = [
  "4d1c2a9e-0b7f-4c3e-9a51-2f6d8e1b7c40",
  "9e3b5f21-6a8d-4f0c-b2e7-1c4a7d9e3f58",
  "c07a1e64-3d2b-4e9f-8f15-6b0c2d4a8e93",
];
const fleet = gen.array(
  gen.record({
    rank: gen.int(0, 7),
    created: gen.int(0, 4),
    group: gen.constantFrom(null, null, 0, 1, 2),
    kind: gen.constantFrom("active", "pinned", "working", "snoozed", "settled"),
    pinKey: gen.constantFrom(null, null, "c", "m", "t"),
    activeKey: gen.constantFrom(null, null, "b", "n"),
    orderedAt: gen.int(0, 10),
    run: gen.constantFrom(null, 0, 1, 3, 6),
    settledAt: gen.constantFrom(null, 2, 5),
    snooze: gen.constantFrom(30, 90),
    unsettled: gen.constantFrom(null, null, 2, 7),
  }),
  { maxLength: 14 },
);

describe("orderKey", () => {
  it("lists each section in the order upstream's sorters give", () => {
    const threads = [
      shell("pin-keyed-b", { pinnedAt: at(NOW), pinOrderKey: "m" }),
      shell("pin-keyed-a", { pinnedAt: at(NOW), pinOrderKey: "c" }),
      shell("pin-old", { pinnedAt: at(NOW), createdAt: at("2026-05-01T00:00:00.000Z") }),
      shell("pin-new", { pinnedAt: at(NOW), createdAt: at("2026-05-20T00:00:00.000Z") }),
      shell("active-arranged", {
        activeOrderKey: "b",
        activeOrderAt: at("2026-06-01T12:00:00.000Z"),
      }),
      shell("active-returned", completedRun("2026-06-01T18:00:00.000Z")),
      shell("active-quiet", { createdAt: at("2026-05-10T00:00:00.000Z") }),
      shell("work-early", {
        status: "running",
        latestRunId: RunId.make("run-early"),
        activeRunId: RunId.make("run-early"),
        latestRunRequestedAt: at("2026-06-01T01:00:00.000Z"),
      }),
      shell("work-late", {
        status: "running",
        latestRunId: RunId.make("run-late"),
        activeRunId: RunId.make("run-late"),
        latestRunRequestedAt: at("2026-06-01T05:00:00.000Z"),
      }),
      shell("snooze-late", { snoozedUntil: minutes(90), snoozedAt: at(NOW) }),
      shell("snooze-soon", { snoozedUntil: minutes(30), snoozedAt: at(NOW) }),
      shell("settle-old", {
        settledOverride: "settled",
        settledAt: at("2026-05-02T00:00:00.000Z"),
      }),
      shell("settle-new", {
        settledOverride: "settled",
        settledAt: at("2026-05-30T00:00:00.000Z"),
      }),
    ];
    const all = placed(threads);
    assert.deepStrictEqual(ourOrder(all), upstreamOrder(threads, all));
    assert.deepStrictEqual(ordered(all, "snoozed"), ["snooze-soon", "snooze-late"]);
  });

  propTest(
    "lists every section of a generated fleet as upstream's client does, groups and ties included",
    property(fleet, (drawn) => {
      const threads = drawn
        .map((spec, index) => {
          const id = `thread:${spec.rank.toString(16).padStart(4, "0")}-${index.toString(16).padStart(4, "0")}`;
          const ran = spec.run === null ? null : spec.created + spec.run;
          return shell(id, {
            createdAt: hour(spec.created),
            updatedAt: hour(spec.created),
            group:
              spec.group === null ? null : { id: GROUPS[spec.group]!, name: `Group ${spec.group}` },
            ...(spec.activeKey === null || spec.kind === "working"
              ? {}
              : { activeOrderKey: spec.activeKey, activeOrderAt: hour(spec.orderedAt) }),
            ...(spec.unsettled === null
              ? {}
              : { unsettledAt: hour(spec.created + spec.unsettled) }),
            ...(ran === null || spec.kind === "working" ? {} : completedRun(iso(ran))),
            ...(spec.kind === "pinned" ? { pinnedAt: at(NOW), pinOrderKey: spec.pinKey } : {}),
            ...(spec.kind === "working"
              ? {
                  status: "running",
                  latestRunId: RunId.make(`run-${id}`),
                  activeRunId: RunId.make(`run-${id}`),
                  latestRunRequestedAt: hour(ran ?? spec.created),
                }
              : {}),
            ...(spec.kind === "snoozed"
              ? { snoozedUntil: minutes(spec.snooze), snoozedAt: hour(spec.created) }
              : {}),
            ...(spec.kind === "settled"
              ? {
                  settledOverride: "settled",
                  settledAt: spec.settledAt === null ? null : hour(spec.created + spec.settledAt),
                }
              : {}),
          });
        })
        .toSorted((left, right) => (left.id < right.id ? -1 : 1));
      const all = placed(threads);
      expect(ourOrder(all)).toEqual(upstreamOrder(threads, all));
    }).example([
      ([0, null, 0, 2] as const).map((group, rank) => ({
        rank,
        created: rank,
        group,
        kind: "pinned" as const,
        pinKey: null,
        activeKey: null,
        orderedAt: 0,
        run: null,
        settledAt: null,
        snooze: 30,
        unsettled: null,
      })),
    ]),
  );
});

const list = (threads: ReadonlyArray<OrchestrationV2ThreadShell>, section: Row["section"]) =>
  ordered(placed(threads), section);

const pin = (id: string, created: number, pinOrderKey: string | null = null) =>
  shell(id, { pinnedAt: at(NOW), createdAt: hour(created), pinOrderKey });

const withRun = (id: string, requested: number, completed: number | null) =>
  shell(id, {
    status: completed === null ? "running" : "completed",
    latestRunId: RunId.make(`run-${id}`),
    activeRunId: completed === null ? RunId.make(`run-${id}`) : null,
    latestRunRequestedAt: hour(requested),
    latestRunCompletedAt: completed === null ? null : hour(completed),
  });

describe("orderKeyBetween", () => {
  it("places a pin anywhere, among those nobody placed and beside a group", () => {
    const grouped = { group: { id: GROUPS[0]!, name: "Review" } };
    const pins = [
      pin("mine", 0),
      pin("newest", 9),
      { ...pin("grouped", 6), ...grouped },
      { ...pin("grouped-later", 7), ...grouped },
      pin("oldest", 3),
      pin("placed", 1, "m"),
      pin("placed-elsewhere", 2, "m"),
    ];
    const keys = placed(pins);
    const others = ordered(keys, "pinned").filter((id) => id !== "mine");
    assert.deepStrictEqual(others.slice(0, 3), ["placed", "placed-elsewhere", "newest"]);
    for (let to = 0; to <= others.length; to++) {
      const [above, below] = [others[to - 1], others[to]].map((id) => keys.get(id!)?.orderKey);
      const key = orderKeyBetween("pinned", { above, below }, nowMs);
      const after = list([{ ...pins[0]!, pinOrderKey: key }, ...pins.slice(1)], "pinned");
      const splits =
        above !== undefined && [others[to - 1], others[to]].join() === "grouped,grouped-later";
      const tied = others[to] === "placed-elsewhere";
      if (!splits) assert.strictEqual(after.indexOf("mine"), tied ? to + 1 : to, `${to}: ${after}`);
    }
  });

  it("keeps an active or working thread's place until its run ends, then lists it first", () => {
    for (const [section, others] of [
      [
        "working",
        [withRun("first", 8, null), withRun("second", 6, null), withRun("third", 4, null)],
      ],
      ["active", [withRun("first", 1, 8), withRun("second", 1, 6), withRun("third", 1, 4)]],
    ] as const) {
      const keys = placed(others);
      const place = (above: string | undefined, below: string | undefined) => ({
        activeOrderKey: orderKeyBetween(
          "active",
          { above: keys.get(above!)?.orderKey, below: keys.get(below!)?.orderKey },
          Date.parse(iso(10)),
        ),
        activeOrderAt: hour(10),
      });
      const [first, second, third] = others;
      assert.deepStrictEqual(
        list([first, second, { ...third, ...place(undefined, "first") }], section),
        ["third", "first", "second"],
      );
      const last = { ...first, ...place("third", undefined) };
      assert.deepStrictEqual(list([last, second, third], section), ["second", "third", "first"]);
      const between = { ...first, ...place("second", "third") };
      assert.deepStrictEqual(list([between, second, third], section), ["second", "first", "third"]);
      const back = {
        ...withRun("first", 8, 12),
        activeOrderKey: between.activeOrderKey,
        activeOrderAt: hour(10),
      };
      const done = { ...withRun("done", 1, 11) };
      assert.deepStrictEqual(list([back, done], "active"), ["first", "done"]);
    }
  });

  it("gives no key beside one the list did not make", () => {
    assert.strictEqual(orderKeyBetween("pinned", { above: "A1", below: "m" }, nowMs), null);
  });
});

describe("a row", () => {
  it("needs you for an approval, a question or a failure not yet seen", () => {
    const request = (kind: "command" | "user_input") => ({
      pendingRuntimeRequest: {
        id: RuntimeRequestId.make(`request-${kind}`),
        kind,
        createdAt: at(NOW),
      },
    });
    const failed = shell("failed", { ...completedRun("2026-06-01T10:00:00.000Z", "failed") });
    const all = placed([
      shell("approval", { status: "waiting", ...request("command") }),
      shell("question", { status: "waiting", ...request("user_input") }),
      failed,
      shell("seen-failure", {
        ...failed,
        id: ThreadId.make("seen-failure"),
        lastVisitedAt: at(NOW),
      }),
      shell("quiet"),
    ]);
    assert.strictEqual(all.get("approval")?.needsYou, "approval");
    assert.strictEqual(all.get("question")?.needsYou, "input");
    assert.strictEqual(all.get("failed")?.needsYou, "failed");
    assert.strictEqual(all.get("seen-failure")?.needsYou, null);
    assert.strictEqual(all.get("quiet")?.needsYou, null);
  });

  it("shows a delegated task's approval on its parents, and leaves its question to the parent's agent", () => {
    const child = (id: string, parent: string, kind: "command" | "user_input") =>
      shell(id, {
        status: "waiting",
        lineage: {
          rootThreadId: ThreadId.make("root"),
          parentThreadId: ThreadId.make(parent),
          relationshipToParent: "subagent",
        },
        createdBy: "agent",
        creationSource: "mcp",
        pendingRuntimeRequest: {
          id: RuntimeRequestId.make(`request-${id}`),
          kind,
          createdAt: at(NOW),
        },
      });
    const all = placed([
      shell("root", { status: "running" }),
      { ...child("task", "root", "user_input"), pendingRuntimeRequest: null, status: "running" },
      child("grandchild", "task", "command"),
      shell("asking", { status: "running" }),
      child("question", "asking", "user_input"),
    ]);
    assert.deepStrictEqual([...all.keys()].toSorted(), ["asking", "root"]);
    assert.strictEqual(all.get("root")?.needsYou, "approval");
    assert.strictEqual(all.get("asking")?.needsYou, null);
  });

  it("is unread when its last run completed after the thread was last visited", () => {
    const run = completedRun("2026-06-01T10:00:00.000Z");
    const all = placed([
      shell("unseen", { ...run, lastVisitedAt: at("2026-06-01T09:00:00.000Z") }),
      shell("seen", { ...run, lastVisitedAt: at("2026-06-01T11:00:00.000Z") }),
      shell("never-visited", run),
    ]);
    assert.isTrue(all.get("unseen")?.unread);
    assert.isFalse(all.get("seen")?.unread);
    assert.isFalse(all.get("never-visited")?.unread);
  });

  it("waits in the Working section since its work started, unless nothing it runs is waited on", () => {
    const run = {
      ...completedRun("2026-06-01T10:00:00.000Z"),
      latestRunStartedAt: at("2026-06-01T09:55:00.000Z"),
    };
    const suite = { taskId: "suite", kind: "command" as const };
    const all = placed([
      shell("waits", { ...run, pendingBackgroundTasks: [{ ...suite, awaited: true }] }),
      shell("serves", { ...run, pendingBackgroundTasks: [suite] }),
      shell("woke", {
        ...run,
        latestRunWorkStartedAt: at("2026-06-01T09:40:00.000Z"),
        pendingBackgroundTasks: [{ ...suite, awaited: true }],
      }),
    ]);
    assert.strictEqual(all.get("woke")?.waitingSince, "2026-06-01T09:40:00.000Z");
    const { section, working, waitingSince } = all.get("waits")!;
    assert.deepStrictEqual(
      { section, working, waitingSince },
      { section: "working", working: false, waitingSince: "2026-06-01T09:55:00.000Z" },
    );
    assert.strictEqual(all.get("serves")?.section, "active");
    assert.isUndefined(all.get("serves")?.waitingSince);
  });

  it("is working since its run started, and in the Working section", () => {
    const row = placed([
      shell("busy", {
        status: "running",
        latestRunId: RunId.make("run-busy"),
        activeRunId: RunId.make("run-busy"),
        latestRunRequestedAt: at("2026-06-01T23:00:00.000Z"),
        latestRunStartedAt: at("2026-06-01T23:00:05.000Z"),
      }),
    ]).get("busy");
    assert.strictEqual(row?.working, true);
    assert.strictEqual(row?.workingSince, "2026-06-01T23:00:05.000Z");
    assert.strictEqual(row?.section, "working");
  });
});

const project = (id: string): OrchestrationProjectShell => ({
  id: ProjectId.make(id),
  title: id,
  workspaceRoot: `/work/${id}`,
  defaultModelSelection: null,
  scripts: [],
  createdAt: NOW,
  updatedAt: NOW,
});

const snapshotOf = (
  threads: ReadonlyArray<OrchestrationV2ThreadShell>,
  projects: ReadonlyArray<OrchestrationProjectShell>,
  olderSettled?: { readonly before: string },
): OrchestrationV2ShellStreamItem => ({
  kind: "snapshot",
  snapshot: {
    schemaVersion: 2,
    snapshotSequence: 1,
    threads,
    archivedThreads: [],
    projects,
    ...(olderSettled === undefined
      ? {}
      : { olderSettled: { before: olderSettled.before, asOfSequence: 1, counts: [] } }),
  },
});

/** The sidebar over shell items a test offers, collecting what it sends. */
const sidebarOver = (options: {
  readonly counts?: () => ReadonlyArray<{ readonly projectId: ProjectId; readonly count: number }>;
  readonly journal?: Sidebar.Journal;
  readonly after?: number;
  readonly window?: string;
  readonly activityFor?: string;
}) =>
  Effect.gen(function* () {
    const shellItems = yield* Queue.unbounded<Sidebar.ShellItem>();
    const out = yield* Queue.unbounded<{
      readonly sequence: number;
      readonly item: Sidebar.Item;
    }>();
    const asked = yield* Deferred.make<number | undefined>();
    yield* Sidebar.fromShell(
      (shellAfter) =>
        Stream.unwrap(Effect.as(Deferred.succeed(asked, shellAfter), Stream.fromQueue(shellItems))),
      {
        environmentId,
        window: options.window ?? "recent",
        activityFor: options.activityFor,
        countOlderSettled: () => Effect.sync(() => options.counts?.() ?? []),
        journal: options.journal ?? (yield* Sidebar.makeJournal),
      },
      options.after,
    ).pipe(
      Stream.runForEach((sequenced) => Queue.offer(out, sequenced)),
      Effect.forkScoped,
    );
    const offer = (item: Sidebar.ShellItem) => Queue.offer(shellItems, item);
    const takeSequenced = Queue.take(out);
    const take = Effect.map(takeSequenced, ({ item }) => item);
    const idle = Effect.map(Queue.poll(out), (next) => next._tag === "None");
    /** The shell sequence the sidebar asked the shell to go on after, or undefined for a snapshot. */
    const shellAskedAfter = Deferred.await(asked);
    return { offer, take, takeSequenced, idle, shellAskedAfter };
  });

const updated = (
  sequence: number,
  thread: OrchestrationV2ThreadShell,
): OrchestrationV2ShellStreamItem => ({
  kind: "thread.updated",
  sequence,
  location: "active",
  thread,
});

describe("the sidebar's changes", () => {
  it.effect("reports first runs and requests by owner without listing hidden threads", () =>
    Effect.gen(function* () {
      const sidebar = yield* sidebarOver({ activityFor: "bots" });
      const thread = shell("chat", {
        workflowRun: { environmentId, workflow: "bots", step: "review", runId: "review" },
        lineage: { ...shell("chat").lineage, workflowStep: true },
        status: "running",
        latestRunId: RunId.make("run"),
        activeRunId: RunId.make("run"),
      });
      yield* sidebar.offer(snapshotOf([thread], []));
      assert.deepStrictEqual(yield* sidebar.take, {
        kind: "snapshot",
        rows: [],
        projects: [],
        olderSettled: [],
        activity: { review: "working" },
      });
      yield* sidebar.offer(
        updated(2, {
          ...thread,
          status: "waiting",
          pendingRuntimeRequest: {
            kind: "user_input",
            id: RuntimeRequestId.make("ask"),
            createdAt: at(NOW),
          },
        }),
      );
      assert.deepStrictEqual(yield* sidebar.take, {
        kind: "activity",
        activity: { review: "needsYou" },
      });
      yield* sidebar.offer(updated(3, { ...thread, status: "idle", activeRunId: null }));
      assert.deepStrictEqual(yield* sidebar.take, { kind: "activity", activity: {} });
    }),
  );
  it.effect("moves a pinned thread as one change and removes a project with its last row", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(nowMs);
      const sidebar = yield* sidebarOver({});
      const first = shell("first");
      yield* sidebar.offer(snapshotOf([first, shell("second")], [project("project-a")]));
      const snapshot = yield* sidebar.take;
      assert.strictEqual(snapshot.kind, "snapshot");
      assert.deepStrictEqual(
        snapshot.kind === "snapshot" ? snapshot.projects.map((entry) => entry.id) : [],
        ["project-a"],
      );

      yield* sidebar.offer(updated(2, { ...first, pinnedAt: at(NOW), title: "Pinned" }));
      const moved = yield* sidebar.takeSequenced;
      assert.strictEqual(moved.item.kind, "row.updated");
      assert.strictEqual(
        moved.item.kind === "row.updated" ? moved.item.row.section : null,
        "pinned",
      );

      yield* sidebar.offer({
        kind: "thread.removed",
        location: "active",
        sequence: 3,
        threadId: ThreadId.make("first"),
      });
      const removed = yield* sidebar.takeSequenced;
      assert.strictEqual(removed.sequence, moved.sequence + 1);
      assert.deepStrictEqual(removed.item, {
        kind: "row.removed",
        threadId: ThreadId.make("first"),
      });
      yield* sidebar.offer({
        kind: "thread.removed",
        location: "active",
        sequence: 4,
        threadId: ThreadId.make("second"),
      });
      assert.strictEqual((yield* sidebar.take).kind, "row.removed");
      assert.deepStrictEqual(yield* sidebar.take, {
        kind: "project.removed",
        projectId: ProjectId.make("project-a"),
      });
    }).pipe(Effect.scoped),
  );

  it.effect("moves a snoozed thread back when its snooze ends, with nothing else happening", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(nowMs);
      const sidebar = yield* sidebarOver({});
      yield* sidebar.offer(
        snapshotOf(
          [shell("napping", { snoozedUntil: minutes(60), snoozedAt: at(NOW) })],
          [project("project-a")],
        ),
      );
      const snapshot = yield* sidebar.take;
      assert.strictEqual(
        snapshot.kind === "snapshot" ? snapshot.rows[0]?.section : null,
        "snoozed",
      );

      yield* TestClock.adjust("59 minutes");
      assert.isTrue(yield* sidebar.idle);
      yield* TestClock.adjust("1 minute");
      const woke = yield* sidebar.take;
      assert.strictEqual(woke.kind === "row.updated" ? woke.row.section : null, "active");
    }).pipe(Effect.scoped),
  );

  it.effect("counts older settled threads per project and recounts when one comes back", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(nowMs);
      let counts = [{ projectId: ProjectId.make("project-b"), count: 2 }];
      const sidebar = yield* sidebarOver({ counts: () => counts });
      yield* sidebar.offer(
        snapshotOf([shell("recent")], [project("project-a"), project("project-b")], {
          before: "2026-05-20T00:00:00.000Z",
        }),
      );
      const snapshot = yield* sidebar.take;
      assert.deepStrictEqual(snapshot.kind === "snapshot" ? snapshot.olderSettled : null, counts);
      assert.deepStrictEqual(
        snapshot.kind === "snapshot" ? snapshot.projects.map((entry) => entry.id).toSorted() : [],
        ["project-a", "project-b"],
      );

      counts = [{ projectId: ProjectId.make("project-b"), count: 1 }];
      yield* sidebar.offer(
        updated(
          2,
          shell("old", {
            projectId: ProjectId.make("project-b"),
            createdAt: at("2026-05-01T00:00:00.000Z"),
          }),
        ),
      );
      assert.strictEqual((yield* sidebar.take).kind, "row.updated");
      assert.deepStrictEqual(yield* sidebar.take, { kind: "olderSettled", olderSettled: counts });
    }).pipe(Effect.scoped),
  );

  it.effect("recounts only when a thread becomes or stops being an older settled one", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(nowMs);
      let recounts = 0;
      const sidebar = yield* sidebarOver({
        counts: () => {
          recounts++;
          return [];
        },
      });
      const early = { createdAt: at("2026-05-01T00:00:00.000Z") };
      yield* sidebar.offer(
        snapshotOf([shell("early", early)], [project("project-a")], {
          before: "2026-05-20T00:00:00.000Z",
        }),
      );
      yield* sidebar.take;
      yield* sidebar.offer(updated(2, shell("early", { ...early, title: "Renamed" })));
      yield* sidebar.take;
      yield* sidebar.offer(
        updated(3, shell("early", { ...early, title: "Renamed again", itemCount: 1 })),
      );
      yield* sidebar.take;
      const afterRenames = recounts;

      yield* sidebar.offer(
        updated(
          4,
          shell("early", {
            ...early,
            title: "Renamed again",
            itemCount: 1,
            settledOverride: "settled",
            settledAt: at("2026-05-02T00:00:00.000Z"),
          }),
        ),
      );
      yield* sidebar.take;
      assert.deepStrictEqual(
        { afterRenames, afterSettling: recounts },
        {
          afterRenames: 1,
          afterSettling: 2,
        },
      );
    }).pipe(Effect.scoped),
  );
});

interface Client {
  readonly rows: ReadonlyMap<string, Row>;
  readonly projects: ReadonlyMap<string, Sidebar.Project>;
  readonly olderSettled: ReadonlyArray<unknown>;
}

const fold = (client: Client, item: Sidebar.Item): Client => {
  const nextRows = new Map(client.rows);
  const nextProjects = new Map(client.projects);
  switch (item.kind) {
    case "snapshot":
      return {
        rows: new Map(item.rows.map((row) => [row.threadId, row])),
        projects: new Map(item.projects.map((entry) => [entry.id, entry])),
        olderSettled: item.olderSettled,
      };
    case "row.updated":
      nextRows.set(item.row.threadId, item.row);
      break;
    case "row.removed":
      nextRows.delete(item.threadId);
      break;
    case "project.updated":
      nextProjects.set(item.project.id, item.project);
      break;
    case "project.removed":
      nextProjects.delete(item.projectId);
      break;
    case "olderSettled":
      return { rows: nextRows, projects: nextProjects, olderSettled: item.olderSettled };
    case "resumed":
      break;
  }
  return { rows: nextRows, projects: nextProjects, olderSettled: client.olderSettled };
};

const comparable = (client: Client) => ({
  rows: [...client.rows.entries()].toSorted(([left], [right]) => left.localeCompare(right)),
  projects: [...client.projects.entries()].toSorted(([left], [right]) => left.localeCompare(right)),
  olderSettled: client.olderSettled,
});

describe("resuming the sidebar", () => {
  it.effect(
    "brings a client resuming from any sequence it saw to the rows a new subscriber gets, and sends one that is current only resumed",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(nowMs);
        const journal = yield* Sidebar.makeJournal;
        const inB = { projectId: ProjectId.make("project-b") };
        const liveCounts = [{ projectId: ProjectId.make("project-a"), count: 1 }];
        const latestCounts = [{ projectId: ProjectId.make("project-a"), count: 2 }];
        const shells = new Map(
          [
            shell("plain"),
            shell("napping", { snoozedUntil: minutes(30), snoozedAt: at(NOW) }),
            shell("old", {
              settledOverride: "settled",
              settledAt: at("2026-05-10T00:00:00.000Z"),
            }),
            shell("elsewhere", inB),
            shell("marker"),
          ].map((entry) => [entry.id as string, entry]),
        );
        const projects = [project("project-a"), project("project-b"), project("project-c")];
        const snapshotNow = (before: string) =>
          snapshotOf([...shells.values()], projects, { before });

        const live = yield* sidebarOver({ journal, counts: () => liveCounts });
        let client: Client = { rows: new Map(), projects: new Map(), olderSettled: [] };
        const points: Array<{ sequence: number; client: Client; batchEnd: boolean }> = [];
        const takeUntil = (done: (item: Sidebar.Item) => boolean) =>
          Effect.gen(function* () {
            while (true) {
              const { sequence, item } = yield* live.takeSequenced;
              client = fold(client, item);
              points.push({ sequence, client, batchEnd: done(item) });
              if (done(item)) return;
            }
          });
        let sequence = 1;
        let marks = 0;
        const change = (thread: OrchestrationV2ThreadShell) =>
          Effect.gen(function* () {
            shells.set(thread.id, thread);
            yield* live.offer(updated(++sequence, thread));
            const title = `marker ${++marks}`;
            const marker = shell("marker", { title });
            shells.set("marker", marker);
            yield* live.offer(updated(++sequence, marker));
            yield* takeUntil((item) => item.kind === "row.updated" && item.row.title === title);
          });

        yield* live.offer(snapshotNow("2026-05-20T00:00:00.000Z"));
        yield* takeUntil((item) => item.kind === "snapshot");
        yield* change(shell("plain", { title: "Renamed" }));
        yield* change(shell("plain", { title: "Renamed", pinnedAt: at(NOW) }));
        yield* change(shell("fresh", { projectId: ProjectId.make("project-c") }));
        yield* change(
          shell("settled-late", {
            settledOverride: "settled",
            settledAt: at("2026-05-22T00:00:00.000Z"),
          }),
        );
        yield* TestClock.adjust("30 minutes");
        yield* takeUntil(
          (item) =>
            item.kind === "row.updated" &&
            item.row.threadId === "napping" &&
            item.row.section === "active",
        );
        shells.delete("elsewhere");
        yield* live.offer({
          kind: "thread.removed",
          location: "active",
          sequence: ++sequence,
          threadId: ThreadId.make("elsewhere"),
        });
        yield* change(shell("fresh", { projectId: ProjectId.make("project-c"), title: "Fresh" }));

        const latest = snapshotNow("2026-05-25T00:00:00.000Z");
        const fresh = yield* sidebarOver({ journal, counts: () => latestCounts });
        yield* fresh.offer(latest);
        const expected = comparable(
          fold({ rows: new Map(), projects: new Map(), olderSettled: [] }, yield* fresh.take),
        );

        const resumes = yield* Effect.forEach(points, (point) =>
          Effect.gen(function* () {
            const resumed = yield* sidebarOver({
              journal,
              after: point.sequence,
              counts: () => latestCounts,
            });
            yield* resumed.offer(latest);
            const items: Array<Sidebar.Item> = [];
            let folded = point.client;
            while (items.at(-1)?.kind !== "resumed" && items.at(-1)?.kind !== "snapshot") {
              const item = yield* resumed.take;
              items.push(item);
              folded = fold(folded, item);
            }
            return { point, items, folded: comparable(folded) };
          }),
        );

        assert.isAbove(resumes.length, 10);
        for (const { folded } of resumes) assert.deepStrictEqual(folded, expected);
        assert.deepStrictEqual(
          resumes.flatMap(({ point, items }) =>
            point.batchEnd && items.some((item) => item.kind === "snapshot")
              ? [point.sequence]
              : [],
          ),
          [],
        );

        const current = yield* sidebarOver({
          journal,
          after: points.at(-1)!.sequence,
          counts: () => liveCounts,
        });
        yield* current.offer(snapshotNow("2026-05-20T00:00:00.000Z"));
        assert.deepStrictEqual(yield* current.take, { kind: "resumed" });
      }).pipe(Effect.scoped),
  );

  it.effect(
    "asks the shell only for what came after the state a client resumes from, and for a snapshot when that state was sent for another window",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(nowMs);
        const journal = yield* Sidebar.makeJournal;
        const projects = [project("project-a")];
        const renamed = shell("plain", { title: "Renamed" });
        const later = shell("later", { title: "Came later" });

        const live = yield* sidebarOver({ journal });
        yield* live.offer(snapshotOf([shell("plain"), shell("other")], projects));
        let client = fold(
          { rows: new Map(), projects: new Map(), olderSettled: [] },
          yield* live.take,
        );
        yield* live.offer(updated(7, renamed));
        const seen = yield* live.takeSequenced;
        client = fold(client, seen.item);

        const resumed = yield* sidebarOver({ journal, after: seen.sequence });
        const askedAfter = yield* resumed.shellAskedAfter;
        yield* resumed.offer(updated(9, later));
        const missed = yield* resumed.take;
        yield* resumed.offer(Sidebar.CAUGHT_UP);
        const end = yield* resumed.take;

        const current = yield* sidebarOver({ journal, after: seen.sequence });
        yield* current.offer(Sidebar.CAUGHT_UP);
        const onlyResumed = yield* current.take;

        const fresh = yield* sidebarOver({ journal });
        yield* fresh.offer(snapshotOf([renamed, shell("other"), later], projects));
        const expected = fold(
          { rows: new Map(), projects: new Map(), olderSettled: [] },
          yield* fresh.take,
        );

        const otherWindow = yield* sidebarOver({
          journal,
          after: seen.sequence,
          window: "everything",
        });

        assert.deepStrictEqual(
          {
            askedAfter,
            missed: missed.kind === "row.updated" ? missed.row.threadId : missed.kind,
            end,
            onlyResumed,
            otherWindowAskedAfter: yield* otherWindow.shellAskedAfter,
          },
          {
            askedAfter: 7,
            missed: "later",
            end: { kind: "resumed" },
            onlyResumed: { kind: "resumed" },
            otherWindowAskedAfter: undefined,
          },
        );
        assert.deepStrictEqual(comparable(fold(client, missed)), comparable(expected));
      }).pipe(Effect.scoped),
  );
});
