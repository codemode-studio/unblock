import type { Calls } from "@unblock/sdk";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as Trigger from "./trigger.ts";

const Lineage = Schema.Struct({
  parentThreadId: Schema.NullOr(Schema.String),
  rootThreadId: Schema.String,
  sideChat: Schema.optionalKey(Schema.Boolean),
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

/** Whether `now` is a run that ended and that `before` had not already seen end. A side chat isn't a thread of its own. */
const justEnded = (before: Shell | undefined, now: Shell) =>
  ENDED.has(now.status) &&
  now.lineage?.sideChat !== true &&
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

const FIRST_RETRY_MS = 1_000;
const LAST_RETRY_MS = 300_000;

const ProjectList = Schema.Struct({
  projects: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      title: Schema.String,
      workspaceRoot: Schema.String,
    }),
  ),
});
const decodeProjectList = Schema.decodeUnknownOption(ProjectList);

/**
 * `calls` subscribes to `threads.shell`; `shellListed` says, now and at each
 * change, whether that stream is registered, so a follow that lost it waits
 * for `threads` to come back instead of retrying on a timer.
 */
export const make = (
  calls: Calls.Calls["Service"],
  shellListed: Stream.Stream<boolean>,
): {
  readonly descriptor: Trigger.Descriptor;
  readonly implementation: Trigger.Implementation;
} => ({
  descriptor: {
    kind: "thread-finished",
    title: "A thread finishes",
    when: "When a thread finishes",
    description:
      "When a run of a thread in the project ends. A thread an automation's run started fires it once more at most, and one an agent or another extension started never does.",
    icon: "comment",
    fields: [
      {
        name: "projectId",
        label: "Project",
        kind: "select",
        required: true,
        emptyLabel: "Choose a project",
        placeholder: "Search projects",
        dynamicOptions: true,
        allowCustom: true,
      },
    ],
  },
  implementation: {
    check: checked,
    options: ({ field, query }) =>
      field !== "projectId"
        ? Effect.succeed({ options: [] })
        : calls.run("projects.list", {}, { who: "automation", level: "read-only" }).pipe(
            Effect.map((raw) => {
              const decoded = decodeProjectList(raw);
              if (Option.isNone(decoded)) return { options: [] };
              const needle = query?.trim().toLowerCase() ?? "";
              const options = decoded.value.projects
                .filter(
                  (project) =>
                    needle === "" ||
                    project.title.toLowerCase().includes(needle) ||
                    project.workspaceRoot.toLowerCase().includes(needle) ||
                    project.id.toLowerCase().includes(needle),
                )
                .map((project) => ({
                  value: project.id,
                  label: project.title,
                  description: project.workspaceRoot,
                }));
              return {
                options,
                ...(options.length === 0 && needle === ""
                  ? { note: "No projects added yet." }
                  : {}),
              };
            }),
            Effect.catch(() =>
              Effect.succeed({ options: [], note: "Could not load projects right now." }),
            ),
          ),
    follow: (armed, fire) =>
      Effect.gen(function* () {
        const current = yield* Ref.make<ReadonlyArray<Trigger.Armed>>([]);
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
                startedByAgent: thread.createdBy === "agent" || thread.createdBy === "system",
              });
            }
          });

        /** Follows the shell stream, reconnecting, for as long as an automation has one armed. */
        const following = Effect.gen(function* () {
          const threads = new Map<string, Shell>();
          let primed = false;
          let retryMs = FIRST_RETRY_MS;
          const seen = (thread: Shell) =>
            Effect.suspend(() => {
              const before = threads.get(thread.id);
              threads.set(thread.id, thread);
              return justEnded(before, thread) ? ended(thread) : Effect.void;
            });
          const snapshot = (all: ReadonlyArray<Shell>) =>
            Effect.gen(function* () {
              if (primed) {
                for (const thread of all) yield* seen(thread);
              }
              threads.clear();
              for (const thread of all) threads.set(thread.id, thread);
              primed = true;
              retryMs = FIRST_RETRY_MS;
              yield* Effect.logDebug("Following threads for automations");
            });
          const once = calls
            .watch("threads.shell", {}, { who: "automation", level: "read-only" })
            .pipe(
              Stream.runForEach(({ item }) => {
                const decoded = decodeItem(item);
                if (Option.isNone(decoded)) return Effect.void;
                const value = decoded.value;
                switch (value.kind) {
                  case "snapshot":
                    return snapshot(value.snapshot.threads);
                  case "thread.updated":
                    return seen(value.thread);
                  case "thread.patched": {
                    const before = threads.get(value.threadId);
                    return before === undefined ? Effect.void : seen({ ...before, ...value.patch });
                  }
                }
              }),
              Effect.catch((error) =>
                Effect.logDebug("Lost threads.shell for automations", error.message),
              ),
            );
          /** Waits until `threads.shell` is listed: at once while it is, after a backoff. */
          const untilListed = Effect.gen(function* () {
            const changes = yield* Stream.toPull(shellListed);
            const [listedNow] = yield* changes;
            if (listedNow === true) {
              yield* Effect.sleep(retryMs);
              retryMs = Math.min(retryMs * 2, LAST_RETRY_MS);
              return;
            }
            while (true) {
              const next = yield* changes;
              if (next.includes(true)) return;
            }
          }).pipe(
            Effect.scoped,
            Effect.orElseSucceed(() => undefined),
          );
          while (true) {
            yield* once;
            yield* untilListed;
          }
        });

        yield* armed.pipe(
          Stream.tap((list) => Ref.set(current, list)),
          Stream.map((list) => list.length > 0),
          Stream.changes,
          Stream.switchMap((any) => (any ? Stream.fromEffect(following) : Stream.empty)),
          Stream.runDrain,
          Effect.forkScoped,
        );
      }),
  },
});
