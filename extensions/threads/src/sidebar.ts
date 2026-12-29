import {
  type EnvironmentId,
  isOlderSettledThreadShell,
  NonNegativeInt,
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

import { Row, rows } from "./sidebar-rows.ts";

export const Input = Schema.Struct({
  activityFor: Schema.optionalKey(Schema.NonEmptyString),
  olderSettledLimit: Schema.optionalKey(NonNegativeInt),
  settledSince: Schema.optionalKey(Schema.DateTimeUtcFromString),
});
export type Input = typeof Input.Type;

export const Project = OrchestrationProjectShell.mapFields(
  Struct.pick(["id", "title", "workspaceRoot", "faviconPath", "projectIcon"]),
);
export type Project = typeof Project.Type;

const OlderSettled = Schema.Array(OrchestrationV2OlderSettledCount).annotate({
  description:
    "Per project, how many settled threads are older than the rows; threads.olderSettled lists them.",
});
type OlderSettled = typeof OlderSettled.Type;

const Activity = Schema.Record(Schema.String, Schema.Literals(["working", "needsYou"]));
export const Item = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("activity"), activity: Activity }),
  Schema.Struct({
    kind: Schema.Literal("snapshot"),
    rows: Schema.Array(Row),
    activity: Schema.optionalKey(Activity),
    projects: Schema.Array(Project),
    olderSettled: OlderSettled,
  }),
  Schema.Struct({ kind: Schema.Literal("row.updated"), row: Row }),
  Schema.Struct({ kind: Schema.Literal("row.removed"), threadId: ThreadId }),
  Schema.Struct({ kind: Schema.Literal("project.updated"), project: Project }),
  Schema.Struct({ kind: Schema.Literal("project.removed"), projectId: ProjectId }),
  Schema.Struct({ kind: Schema.Literal("olderSettled"), olderSettled: OlderSettled }),
  Schema.Struct({ kind: Schema.Literal("resumed") }).annotate({
    description:
      "Ends a resume: with the changes sent before it, the client's rows are current again.",
  }),
]);
export type Item = typeof Item.Type;

/** What a subscription had applied of the shell when it sent a state, so another can go on from there. */
interface Applied {
  readonly window: string;
  readonly sequence: number;
  readonly shells: ReadonlyMap<string, OrchestrationV2ThreadShell>;
  readonly projects: ReadonlyMap<string, OrchestrationProjectShell>;
  readonly cut: Cut | undefined;
}

interface Cut {
  readonly before: string;
  readonly beforeMs: number;
}

interface State {
  readonly activity: typeof Activity.Type;
  readonly rows: ReadonlyMap<string, Row>;
  readonly projects: ReadonlyMap<string, Project>;
  readonly olderSettled: OlderSettled;
  readonly applied?: Applied | undefined;
}

/** What each subscription sent, by the sequence of its last item, so a client can resume from it. */
export interface Journal {
  readonly next: () => number;
  readonly record: (sequence: number, state: State) => void;
  readonly at: (sequence: number) => State | undefined;
}

const JOURNAL_STATES = 256;

/**
 * Sequences count up from the clock in microseconds, so a kernel that restarts never gives out
 * one an earlier kernel gave, and a resume from a sequence it doesn't hold gets a snapshot.
 */
export const makeJournal = Effect.map(Clock.currentTimeMillis, (nowMs): Journal => {
  let last = nowMs * 1000;
  const states = new Map<number, State>();
  return {
    next: () => ++last,
    record: (sequence, state) => {
      states.set(sequence, state);
      for (const oldest of states.keys()) {
        if (states.size <= JOURNAL_STATES) break;
        states.delete(oldest);
      }
    },
    at: (sequence) => states.get(sequence),
  };
});

/** The shell has sent everything up to when the subscription began: what follows is live. */
export const CAUGHT_UP = { kind: "caught-up" } as const;
export type ShellItem = OrchestrationV2ShellStreamItem | typeof CAUGHT_UP;

export interface Sources<E> {
  readonly environmentId: EnvironmentId;
  readonly activityFor?: string | undefined;
  /** The input the shell's snapshot is cut by: a resume goes on only from a state of the same one. */
  readonly window: string;
  /** The settled threads older than `before`, counted per project. */
  readonly countOlderSettled: (before: string) => Effect.Effect<OlderSettled, E>;
  readonly journal: Journal;
}

type View = Pick<State, "rows" | "projects" | "activity">;

type Source = { readonly kind: "shell"; readonly item: ShellItem } | { readonly kind: "wake" };

/** Whether two JSON values say the same, a field left out being one that is undefined. */
const same = (left: unknown, right: unknown): boolean => {
  if (left === right) return true;
  if (typeof left !== "object" || typeof right !== "object" || left === null || right === null) {
    return false;
  }
  if (Array.isArray(left) !== Array.isArray(right)) return false;
  if (Array.isArray(left) && Array.isArray(right) && left.length !== right.length) return false;
  for (const key in left) {
    if (!same(Reflect.get(left, key), Reflect.get(right, key))) return false;
  }
  for (const key in right) {
    if (!(key in left) && Reflect.get(right, key) !== undefined) return false;
  }
  return true;
};

const projectOf = (project: OrchestrationProjectShell): Project => ({
  id: project.id,
  title: project.title,
  workspaceRoot: project.workspaceRoot,
  ...(project.faviconPath === undefined ? {} : { faviconPath: project.faviconPath }),
  ...(project.projectIcon === undefined ? {} : { projectIcon: project.projectIcon }),
});

/** The items that turn `from` into `to`, and `to` keeping `from`'s rows where they are the same. */
const diff = (from: State, to: State) => {
  const items: Array<Item> = [];
  if (!same(from.activity, to.activity)) items.push({ kind: "activity", activity: to.activity });
  const keptRows = new Map<string, Row>();
  const keptProjects = new Map<string, Project>();
  for (const [id, project] of to.projects) {
    const before = from.projects.get(id);
    const kept = before !== undefined && same(before, project);
    keptProjects.set(id, kept ? before : project);
    if (!kept) items.push({ kind: "project.updated", project });
  }
  for (const [id, row] of to.rows) {
    const before = from.rows.get(id);
    const kept = before !== undefined && same(before, row);
    keptRows.set(id, kept ? before : row);
    if (!kept) items.push({ kind: "row.updated", row });
  }
  for (const id of from.rows.keys()) {
    if (!to.rows.has(id)) items.push({ kind: "row.removed", threadId: ThreadId.make(id) });
  }
  for (const id of from.projects.keys()) {
    if (!to.projects.has(id)) {
      items.push({ kind: "project.removed", projectId: ProjectId.make(id) });
    }
  }
  if (!same(from.olderSettled, to.olderSettled)) {
    items.push({ kind: "olderSettled", olderSettled: to.olderSettled });
  }
  return {
    items,
    state: {
      activity: to.activity,
      rows: keptRows,
      projects: keptProjects,
      olderSettled: to.olderSettled,
    },
  };
};

/**
 * The sidebar over the shell's items: a snapshot, then each row, project and count that
 * changed, also when a snooze ends with nothing else happening. A client resuming `after` a
 * sequence the journal holds gets what changed since then and `resumed` in place of the snapshot.
 * When that state was sent for the same window, the shell is asked only for what it sent after
 * the sequence the state had applied, and `resumed` comes once the shell has caught up.
 */
export const fromShell = <E, R, CountE>(
  shellItems: (after: number | undefined) => Stream.Stream<ShellItem, E, R>,
  sources: Sources<CountE>,
  resumeAfter?: number,
): Stream.Stream<UnblockStream.Sequenced<Item>, E | CountE, R> =>
  Stream.unwrap(
    Effect.gen(function* () {
      const wakes = yield* Queue.unbounded<void>();
      const timer = yield* FiberHandle.make<void, never>();
      let shown = resumeAfter === undefined ? undefined : sources.journal.at(resumeAfter);
      let resuming = shown !== undefined;
      const applied = shown?.applied?.window === sources.window ? shown.applied : undefined;
      let shells = new Map(applied?.shells);
      let projects = new Map(applied?.projects);
      let recorded = false;
      let applying = applied?.sequence;
      let cut = applied?.cut;
      let counts: OlderSettled =
        applied === undefined || shown === undefined ? [] : shown.olderSettled;

      /** The journal holds the maps a state was sent with, so a change after it is made to copies. */
      const changing = () => {
        if (!recorded) return;
        shells = new Map(shells);
        projects = new Map(projects);
        recorded = false;
      };

      const recount = Effect.gen(function* () {
        if (cut === undefined) return;
        counts = yield* sources.countOlderSettled(cut.before);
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
          [...shells.values()].filter((shell) => !isOlder(shell, nowMs)),
          nowMs,
          sources.activityFor,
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
          activity: listed.activity,
          rows: new Map(listed.rows.map((row) => [row.threadId, row] as const)),
          projects: new Map(
            [...projects.values()]
              .filter((project) => referenced.has(project.id))
              .map((project) => [project.id, projectOf(project)] as const),
          ),
        };
      });

      const send = (items: ReadonlyArray<Item>, state: State) => {
        shown = state;
        const sequenced = items.map((item) => ({ sequence: sources.journal.next(), item }));
        const last = sequenced.at(-1);
        if (last === undefined) return sequenced;
        recorded = applying !== undefined;
        sources.journal.record(
          last.sequence,
          applying === undefined
            ? state
            : {
                ...state,
                applied: { window: sources.window, sequence: applying, shells, projects, cut },
              },
        );
        return sequenced;
      };

      /** `current` says the shell has nothing older left to send, which ends a resume. */
      const sendChanges = Effect.fnUntraced(function* (current: boolean) {
        const next: State = { ...(yield* view), olderSettled: counts };
        if (shown === undefined) {
          const snapshot: Item = {
            kind: "snapshot",
            rows: [...next.rows.values()],
            ...(sources.activityFor ? { activity: next.activity } : {}),
            projects: [...next.projects.values()],
            olderSettled: next.olderSettled,
          };
          return send([snapshot], next);
        }
        const { items, state } = diff(shown, next);
        if (!resuming || !current) return send(items, state);
        resuming = false;
        return send([...items, { kind: "resumed" }], state);
      });

      const counted = (shell: OrchestrationV2ThreadShell) =>
        cut !== undefined && isOlderSettledThreadShell(shell, cut.beforeMs);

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
        if (source.kind === "shell" && source.item.kind === "caught-up") {
          return resuming ? yield* sendChanges(true) : [];
        }
        if (source.kind === "shell" && source.item.kind === "snapshot") {
          const snapshot = source.item.snapshot;
          recorded = false;
          applying = snapshot.snapshotSequence;
          shells = new Map(snapshot.threads.map((thread) => [thread.id, thread]));
          projects = new Map(snapshot.projects.map((project) => [project.id, project]));
          cut =
            snapshot.olderSettled === undefined
              ? undefined
              : {
                  before: snapshot.olderSettled.before,
                  beforeMs: Date.parse(snapshot.olderSettled.before),
                };
          counts = [];
          yield* recount;
          return yield* sendChanges(true);
        }
        if (source.kind === "shell") {
          const item = source.item;
          switch (item.kind) {
            case "thread.updated": {
              const before = shells.get(item.thread.id);
              changing();
              shells.set(item.thread.id, item.thread);
              applying = item.sequence;
              if (mayChangeCounts(before, item.thread)) yield* recount;
              break;
            }
            case "thread.removed": {
              const removed = shells.get(item.threadId);
              changing();
              shells.delete(item.threadId);
              applying = item.sequence;
              if (mayChangeCounts(removed, undefined)) yield* recount;
              break;
            }
            case "project.updated":
              changing();
              projects.set(item.project.id, item.project);
              applying = item.sequence;
              break;
            case "project.removed":
              changing();
              projects.delete(item.projectId);
              applying = item.sequence;
              break;
            default:
              return [];
          }
        }
        return yield* sendChanges(false);
      });

      return Stream.merge(
        Stream.map(shellItems(applied?.sequence), (item): Source => ({ kind: "shell", item })),
        Stream.map(Stream.fromQueue(wakes), (): Source => ({ kind: "wake" })),
        { haltStrategy: "left" },
      ).pipe(
        Stream.mapEffect(step),
        Stream.flatMap((items) => Stream.fromIterable(items)),
      );
    }),
  );
