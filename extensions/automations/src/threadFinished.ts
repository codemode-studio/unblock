import type { Calls } from "@unblock/sdk";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as Trigger from "./Trigger.ts";

const Lineage = Schema.Struct({
  parentThreadId: Schema.NullOr(Schema.String),
  rootThreadId: Schema.String,
});

const Shell = Schema.Struct({
  id: Schema.String,
  projectId: Schema.String,
  status: Schema.String,
  latestRunId: Schema.NullOr(Schema.String),
  createdBy: Schema.optionalKey(Schema.String),
  lineage: Schema.optionalKey(Lineage),
});
type Shell = typeof Shell.Type;

const Item = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("snapshot"),
    snapshot: Schema.Struct({ threads: Schema.Array(Shell) }),
  }),
  Schema.Struct({ kind: Schema.Literal("thread.updated"), thread: Shell }),
  Schema.Struct({
    kind: Schema.Literal("thread.patched"),
    threadId: Schema.String,
    patch: Schema.Struct({
      projectId: Schema.optionalKey(Schema.String),
      status: Schema.optionalKey(Schema.String),
      latestRunId: Schema.optionalKey(Schema.NullOr(Schema.String)),
      createdBy: Schema.optionalKey(Schema.String),
      lineage: Schema.optionalKey(Lineage),
    }),
  }),
]);
const decodeItem = Schema.decodeUnknownOption(Item);

const ENDED = new Set(["completed", "failed", "interrupted", "cancelled"]);

/** Whether `now` is a run that ended and that `before` had not already seen end. */
const justEnded = (before: Shell | undefined, now: Shell) =>
  ENDED.has(now.status) &&
  now.latestRunId !== null &&
  !(before !== undefined && before.latestRunId === now.latestRunId && ENDED.has(before.status));

const ancestorsOf = (thread: Shell) =>
  [...new Set([thread.lineage?.parentThreadId, thread.lineage?.rootThreadId])].filter(
    (id): id is string => id !== undefined && id !== null && id !== thread.id,
  );

const checked = (trigger: Trigger.Trigger) =>
  typeof trigger.projectId === "string" && trigger.projectId.length > 0
    ? Effect.succeed({ id: trigger.id, kind: trigger.kind, projectId: trigger.projectId })
    : Effect.fail(
        new Trigger.Invalid({ message: "A thread-finished trigger names its projectId." }),
      );

export const make = (
  calls: Calls.Calls["Service"],
): {
  readonly descriptor: Trigger.Descriptor;
  readonly implementation: Trigger.Implementation;
} => ({
  descriptor: {
    kind: "thread-finished",
    title: "When a thread finishes",
    description:
      "When a run of a thread in the project ends. A thread an automation's run started fires it once more at most, and one an agent started never does.",
  },
  implementation: {
    check: checked,
    follow: (armed, fire) =>
      Effect.gen(function* () {
        const current = yield* Ref.make<ReadonlyArray<Trigger.Armed>>([]);
        const threads = new Map<string, Shell>();
        const ended = (thread: Shell) =>
          Effect.gen(function* () {
            for (const each of yield* Ref.get(current)) {
              if (each.trigger.projectId !== thread.projectId) continue;
              yield* fire({
                automationId: each.automationId,
                triggerId: each.trigger.id,
                eventKey: `${thread.id}:${thread.latestRunId}`,
                data: {
                  threadId: thread.id,
                  projectId: thread.projectId,
                  runId: thread.latestRunId,
                  status: thread.status,
                },
                thread: thread.id,
                ancestors: ancestorsOf(thread),
                startedByAgent: thread.createdBy === "agent",
              });
            }
          });
        const seen = (thread: Shell) =>
          Effect.suspend(() => {
            const before = threads.get(thread.id);
            threads.set(thread.id, thread);
            return justEnded(before, thread) ? ended(thread) : Effect.void;
          });
        const shells = calls
          .watch("threads.shell", {}, { who: "automation", level: "read-only" })
          .pipe(
            Stream.tap(({ item }) => {
              const decoded = decodeItem(item);
              if (Option.isNone(decoded)) return Effect.void;
              const value = decoded.value;
              switch (value.kind) {
                case "snapshot":
                  return Effect.sync(() => {
                    threads.clear();
                    for (const thread of value.snapshot.threads) threads.set(thread.id, thread);
                  }).pipe(Effect.andThen(Effect.logDebug("Following threads for automations")));
                case "thread.updated":
                  return seen(value.thread);
                case "thread.patched": {
                  const before = threads.get(value.threadId);
                  return before === undefined ? Effect.void : seen({ ...before, ...value.patch });
                }
              }
            }),
            Stream.retry(Schedule.spaced("10 seconds")),
          );
        yield* armed.pipe(
          Stream.tap((list) => Ref.set(current, list)),
          Stream.map((list) => list.length > 0),
          Stream.changes,
          Stream.switchMap((any) => (any ? shells : Stream.empty)),
          Stream.runDrain,
          Effect.forkScoped,
        );
      }),
  },
});
