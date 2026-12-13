import { assert, describe, it } from "@effect/vitest";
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
import { presentThreadShell } from "@unblock/orchestration-client-runtime/state/models";
import {
  sortInboxThreadsByReturn,
  sortWorkingThreadsBySend,
} from "@unblock/orchestration-client-runtime/state/threadInbox";
import {
  sortPinnedThreadsByOrderKey,
  sortSettledThreads,
} from "@unblock/orchestration-client-runtime/state/threadSort";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as Sidebar from "../src/sidebar.ts";
import { type Row, rows } from "../src/sidebar-rows.ts";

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
    const presented = threads.map((thread) => presentThreadShell(environmentId, thread));
    const inSection = (section: Row["section"]) =>
      presented.filter((thread) => all.get(thread.id)?.section === section);

    assert.deepStrictEqual(
      ordered(all, "pinned"),
      ids(sortPinnedThreadsByOrderKey(inSection("pinned"))),
    );
    assert.deepStrictEqual(
      ordered(all, "active"),
      ids(sortInboxThreadsByReturn(inSection("active"), undefined, presented)),
    );
    assert.deepStrictEqual(
      ordered(all, "working"),
      ids(sortWorkingThreadsBySend(inSection("working"))),
    );
    assert.deepStrictEqual(ordered(all, "snoozed"), ["snooze-soon", "snooze-late"]);
    assert.deepStrictEqual(ordered(all, "settled"), ids(sortSettledThreads(inSection("settled"))));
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
}) =>
  Effect.gen(function* () {
    const shellItems = yield* Queue.unbounded<OrchestrationV2ShellStreamItem>();
    const out = yield* Queue.unbounded<{
      readonly sequence: number;
      readonly item: Sidebar.Item;
    }>();
    yield* Sidebar.fromShell(
      Stream.fromQueue(shellItems),
      {
        environmentId,
        countOlderSettled: () => Effect.sync(() => options.counts?.() ?? []),
        journal: options.journal ?? (yield* Sidebar.makeJournal),
      },
      options.after,
    ).pipe(
      Stream.runForEach((sequenced) => Queue.offer(out, sequenced)),
      Effect.forkScoped,
    );
    const offer = (item: OrchestrationV2ShellStreamItem) => Queue.offer(shellItems, item);
    const takeSequenced = Queue.take(out);
    const take = Effect.map(takeSequenced, ({ item }) => item);
    const idle = Effect.map(Queue.poll(out), (next) => next._tag === "None");
    return { offer, take, takeSequenced, idle };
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
      const moved = yield* sidebar.take;
      assert.strictEqual(moved.kind, "row.updated");
      assert.strictEqual(moved.kind === "row.updated" ? moved.row.section : null, "pinned");
      yield* Effect.yieldNow;
      assert.isTrue(yield* sidebar.idle);

      yield* sidebar.offer({
        kind: "thread.removed",
        location: "active",
        sequence: 3,
        threadId: ThreadId.make("first"),
      });
      assert.deepStrictEqual(yield* sidebar.take, {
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
});
