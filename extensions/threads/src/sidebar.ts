import {
  type EnvironmentId,
  isOlderSettledThreadShell,
  OrchestrationProjectShell,
  OrchestrationV2OlderSettledCount,
  type OrchestrationV2ShellStreamItem,
  type OrchestrationV2ThreadShell,
  ProjectId,
  ThreadId,
} from "@unblock/orchestration-contracts";
import type { Stream as UnblockStream } from "@unblock/sdk";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FiberHandle from "effect/FiberHandle";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Struct from "effect/Struct";

import { Row, rows } from "./sidebarRows.ts";

export const Project = OrchestrationProjectShell.mapFields(
  Struct.pick(["id", "title", "workspaceRoot", "faviconPath", "projectIcon"]),
);
export type Project = typeof Project.Type;

const OlderSettled = Schema.Array(OrchestrationV2OlderSettledCount).annotate({
  description:
    "Per project, how many settled threads are older than the rows; threads.olderSettled lists them.",
});
type OlderSettled = typeof OlderSettled.Type;

export const Item = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("snapshot"),
    rows: Schema.Array(Row),
    projects: Schema.Array(Project),
    olderSettled: OlderSettled,
  }),
  Schema.Struct({ kind: Schema.Literal("row.updated"), row: Row }),
  Schema.Struct({ kind: Schema.Literal("row.removed"), threadId: ThreadId }),
  Schema.Struct({ kind: Schema.Literal("project.updated"), project: Project }),
  Schema.Struct({ kind: Schema.Literal("project.removed"), projectId: ProjectId }),
  Schema.Struct({ kind: Schema.Literal("olderSettled"), olderSettled: OlderSettled }),
]);
export type Item = typeof Item.Type;

export interface Sources<E> {
  readonly environmentId: EnvironmentId;
  readonly sees: (shell: OrchestrationV2ThreadShell) => boolean;
  /** The settled threads older than `before` that the caller may see, counted per project. */
  readonly countOlderSettled: (before: string) => Effect.Effect<OlderSettled, E>;
}

interface View {
  readonly rows: ReadonlyMap<string, Row>;
  readonly projects: ReadonlyMap<string, Project>;
}

type Source =
  | { readonly kind: "shell"; readonly item: OrchestrationV2ShellStreamItem }
  | { readonly kind: "wake" };

const same = (left: unknown, right: unknown) => JSON.stringify(left) === JSON.stringify(right);

const projectOf = (project: OrchestrationProjectShell): Project => ({
  id: project.id,
  title: project.title,
  workspaceRoot: project.workspaceRoot,
  ...(project.faviconPath === undefined ? {} : { faviconPath: project.faviconPath }),
  ...(project.projectIcon === undefined ? {} : { projectIcon: project.projectIcon }),
});

/**
 * The sidebar over the shell's items, unfenced: a snapshot, then each row, project and count that
 * changed, also when a snooze ends with nothing else happening.
 */
export const fromShell = <E, R, CountE>(
  shellItems: Stream.Stream<OrchestrationV2ShellStreamItem, E, R>,
  sources: Sources<CountE>,
): Stream.Stream<UnblockStream.Sequenced<Item>, E | CountE, R> =>
  Stream.unwrap(
    Effect.gen(function* () {
      const wakes = yield* Queue.unbounded<void>();
      const timer = yield* FiberHandle.make<void, never>();
      const shells = new Map<string, OrchestrationV2ThreadShell>();
      const projects = new Map<string, OrchestrationProjectShell>();
      let cut: { readonly before: string; readonly beforeMs: number } | undefined;
      let counts: OlderSettled = [];
      let shownRows: View["rows"] = new Map();
      let shownProjects: View["projects"] = new Map();
      let sequence = 0;

      const recount = Effect.gen(function* () {
        if (cut === undefined) return false;
        const next = yield* sources.countOlderSettled(cut.before);
        const changed = !same(next, counts);
        counts = next;
        return changed;
      });

      const isOlder = (shell: OrchestrationV2ThreadShell, nowMs: number) =>
        cut !== undefined &&
        isOlderSettledThreadShell(shell, cut.beforeMs) &&
        shell.pinnedAt == null &&
        (shell.snoozedUntil == null || DateTime.toEpochMillis(shell.snoozedUntil) <= nowMs);

      const view: Effect.Effect<View> = Effect.gen(function* () {
        const nowMs = yield* Clock.currentTimeMillis;
        const listed = rows(
          sources.environmentId,
          [...shells.values()].filter((shell) => sources.sees(shell) && !isOlder(shell, nowMs)),
          nowMs,
        );
        yield* listed.nextWakeAt === null
          ? FiberHandle.clear(timer)
          : FiberHandle.run(
              timer,
              Effect.andThen(
                Effect.sleep(Duration.millis(listed.nextWakeAt - nowMs)),
                Queue.offer(wakes, undefined),
              ),
            );
        const referenced = new Set<string>([
          ...listed.rows.map((row) => row.projectId),
          ...counts.flatMap((count) => (count.count > 0 ? [count.projectId] : [])),
        ]);
        return {
          rows: new Map(listed.rows.map((row) => [row.threadId, row] as const)),
          projects: new Map(
            [...projects.values()]
              .filter((project) => referenced.has(project.id))
              .map((project) => [project.id, projectOf(project)] as const),
          ),
        };
      });

      const changes = (next: View, countsChanged: boolean): ReadonlyArray<Item> => {
        const items: Array<Item> = [];
        for (const [id, project] of next.projects) {
          if (!same(shownProjects.get(id), project))
            items.push({ kind: "project.updated", project });
        }
        for (const [id, row] of next.rows) {
          if (!same(shownRows.get(id), row)) items.push({ kind: "row.updated", row });
        }
        for (const id of shownRows.keys()) {
          if (!next.rows.has(id)) items.push({ kind: "row.removed", threadId: ThreadId.make(id) });
        }
        for (const id of shownProjects.keys()) {
          if (!next.projects.has(id)) {
            items.push({ kind: "project.removed", projectId: ProjectId.make(id) });
          }
        }
        if (countsChanged) items.push({ kind: "olderSettled", olderSettled: counts });
        return items;
      };

      const show = (next: View) => {
        shownRows = next.rows;
        shownProjects = next.projects;
      };

      const counted = (shell: OrchestrationV2ThreadShell) =>
        cut !== undefined && sources.sees(shell) && isOlderSettledThreadShell(shell, cut.beforeMs);

      const mayChangeCounts = (
        before: OrchestrationV2ThreadShell | undefined,
        after: OrchestrationV2ThreadShell | undefined,
      ) =>
        cut !== undefined &&
        (before === undefined
          ? after === undefined ||
            counted(after) ||
            DateTime.toEpochMillis(after.createdAt) < cut.beforeMs
          : counted(before) || (after !== undefined && counted(after)));

      const step = Effect.fnUntraced(function* (source: Source) {
        if (source.kind === "shell" && source.item.kind === "snapshot") {
          const snapshot = source.item.snapshot;
          sequence = snapshot.snapshotSequence;
          shells.clear();
          projects.clear();
          for (const thread of snapshot.threads) shells.set(thread.id, thread);
          for (const project of snapshot.projects) projects.set(project.id, project);
          cut =
            snapshot.olderSettled === undefined
              ? undefined
              : {
                  before: snapshot.olderSettled.before,
                  beforeMs: Date.parse(snapshot.olderSettled.before),
                };
          counts = [];
          yield* recount;
          const next = yield* view;
          show(next);
          const item: Item = {
            kind: "snapshot",
            rows: [...next.rows.values()],
            projects: [...next.projects.values()],
            olderSettled: counts,
          };
          return [{ sequence, item }];
        }
        let countsChanged = false;
        if (source.kind === "shell") {
          const item = source.item;
          switch (item.kind) {
            case "thread.updated": {
              const before = shells.get(item.thread.id);
              shells.set(item.thread.id, item.thread);
              if (mayChangeCounts(before, item.thread)) countsChanged = yield* recount;
              break;
            }
            case "thread.removed": {
              const removed = shells.get(item.threadId);
              shells.delete(item.threadId);
              if (mayChangeCounts(removed, undefined)) countsChanged = yield* recount;
              break;
            }
            case "project.updated":
              projects.set(item.project.id, item.project);
              break;
            case "project.removed":
              projects.delete(item.projectId);
              break;
            default:
              return [];
          }
          sequence = item.sequence;
        }
        const next = yield* view;
        const items = changes(next, countsChanged);
        show(next);
        return items.map((item) => ({ sequence, item }));
      });

      return Stream.merge(
        Stream.map(shellItems, (item): Source => ({ kind: "shell", item })),
        Stream.map(Stream.fromQueue(wakes), (): Source => ({ kind: "wake" })),
        { haltStrategy: "left" },
      ).pipe(
        Stream.mapEffect(step),
        Stream.flatMap((items) => Stream.fromIterable(items)),
      );
    }),
  );
