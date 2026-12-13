import { rank } from "@unblock/contracts/caller";
import type { Calls } from "@unblock/sdk";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { RunFailed, type Started, type Threads } from "./engine.ts";
import type { AccessMode, Automation, Run } from "./model.ts";

/** Threads are started by a caller with write access, at the automation's level when it is higher. */
const runLevel = (mode: AccessMode): AccessMode =>
  rank(mode) >= rank("auto-accept-edits") ? mode : "auto-accept-edits";

const Project = Schema.Struct({ project: Schema.Struct({ workspaceRoot: Schema.String }) });
const Created = Schema.Struct({ threadId: Schema.String });
const Sent = Schema.Struct({ runId: Schema.String, sequence: Schema.Number });
const Waited = Schema.Struct({
  status: Schema.String,
  timedOut: Schema.Boolean,
  runId: Schema.NullOr(Schema.String),
  pendingRequestIds: Schema.Array(Schema.String),
  sequence: Schema.Number,
});
const Followed = Schema.Struct({
  resultRun: Schema.optional(Schema.Struct({ runId: Schema.String, status: Schema.String })),
});

const Recent = Schema.Struct({
  recentRuns: Schema.Array(Schema.Struct({ runId: Schema.String, status: Schema.String })),
});

const ENDED_WELL = new Set(["completed"]);
const ENDED_BADLY = new Set(["failed", "interrupted", "cancelled", "rolled_back"]);
const WAIT_SECONDS = 300;

const ended = (status: string) =>
  ENDED_WELL.has(status)
    ? Effect.succeed(true)
    : ENDED_BADLY.has(status)
      ? Effect.fail(new RunFailed({ message: `The thread's run ended ${status}.` }))
      : Effect.succeed(false);

/**
 * `threadsListed` says, now and at each change, whether `threads.wait` is
 * registered: a run being followed when `threads` goes away, as it does
 * before `automations` when the kernel stops, waits for it to come back
 * instead of ending.
 */
export const make = (
  calls: Calls.Calls["Service"],
  threadsListed: Stream.Stream<boolean>,
): Threads => {
  const threadsListedNow = Effect.map(
    Stream.runHead(threadsListed),
    Option.getOrElse(() => false),
  );
  const threadsBack = threadsListed.pipe(Stream.filter(Boolean), Stream.runHead);

  const reach = (automation: Automation, command: string, input: unknown) =>
    calls.run(command, input, { who: "automation", level: runLevel(automation.accessMode) });

  const reachAcrossReloads = (
    automation: Automation,
    command: string,
    input: unknown,
  ): Effect.Effect<unknown, Calls.CallsNotAllowed | Calls.CallFailed> =>
    reach(automation, command, input).pipe(
      Effect.catchTag("CallFailed", (failed) =>
        Effect.flatMap(threadsListedNow, (listed) =>
          listed
            ? Effect.fail(failed)
            : Effect.andThen(threadsBack, reachAcrossReloads(automation, command, input)),
        ),
      ),
    );

  const call = <S extends Schema.Top>(
    automation: Automation,
    command: string,
    input: unknown,
    output: S,
    across: "reloads" | "once" = "once",
  ) =>
    (across === "reloads"
      ? reachAcrossReloads(automation, command, input)
      : reach(automation, command, input)
    ).pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(output)),
      Effect.mapError((error) => new RunFailed({ message: `${command}: ${error.message}` })),
      Effect.annotateLogs({ automation: automation.id }),
    );

  const newThread = (automation: Automation) =>
    Effect.gen(function* () {
      const { project } = yield* call(
        automation,
        "projects.get",
        { projectId: automation.projectId },
        Project,
      );
      const created = yield* call(
        automation,
        "threads.create",
        {
          folder: project.workspaceRoot,
          modelSelection: automation.modelSelection,
          accessMode: automation.accessMode,
          title: automation.name,
          workspace: { type: automation.workspace },
        },
        Created,
      );
      return created.threadId;
    });

  /** The automation's own thread while it still exists here. */
  const keptThread = (automation: Automation) =>
    automation.threadMode !== "continue" || automation.threadId === null
      ? Effect.succeed(null)
      : call(automation, "threads.get", { threadId: automation.threadId }, Schema.Struct({})).pipe(
          Effect.as(automation.threadId),
          Effect.orElseSucceed(() => null),
        );

  const send = (automation: Automation, run: Run, threadId: string, text: string, mode: string) =>
    Effect.map(
      call(
        automation,
        "threads.send",
        { threadId, text, mode, messageId: `automation.${run.id}` },
        Sent,
      ),
      (sent) => ({ threadId, runId: sent.runId, sequence: sent.sequence }),
    );

  /** How the run that answers for `started` ended, following the runs a restart continues it as. */
  const outcomeOf = (automation: Automation, started: Started) =>
    Effect.gen(function* () {
      while (true) {
        const followed = yield* call(
          automation,
          "threads.wait",
          { threadId: started.threadId, runId: started.runId, timeoutSeconds: WAIT_SECONDS },
          Followed,
          "reloads",
        );
        if (followed.resultRun !== undefined && (yield* ended(followed.resultRun.status))) {
          return "succeeded" as const;
        }
      }
    });

  /** How `started`'s run stands when the thread has moved past it, or null while it is still to come. */
  const statusOf = (automation: Automation, started: Started) =>
    Effect.map(
      call(
        automation,
        "threads.read",
        { threadId: started.threadId, limit: 1, runLimit: 50, maxCharsPerItem: 1 },
        Recent,
        "reloads",
      ),
      (read) => read.recentRuns.find((each) => each.runId === started.runId)?.status ?? null,
    );

  return {
    start: (automation, run, text, created) =>
      Effect.gen(function* () {
        const kept = yield* keptThread(automation);
        const threadId = kept ?? (yield* newThread(automation));
        yield* created(threadId);
        return yield* send(automation, run, threadId, text, kept === null ? "auto" : "queue");
      }),
    resume: (automation, run, text) =>
      send(
        automation,
        run,
        run.threadId,
        text,
        automation.threadMode === "continue" ? "queue" : "auto",
      ),
    finish: (automation: Automation, started: Started) =>
      Effect.gen(function* () {
        let after = started.sequence;
        while (true) {
          const waited = yield* call(
            automation,
            "threads.wait",
            { threadId: started.threadId, timeoutSeconds: WAIT_SECONDS, afterSequence: after },
            Waited,
            "reloads",
          );
          after = waited.sequence;
          if (waited.timedOut) continue;
          const ours = waited.runId === started.runId;
          if (ours && waited.pendingRequestIds.length > 0) return "waiting" as const;
          const status = ours ? waited.status : yield* statusOf(automation, started);
          if (status !== null && (ENDED_WELL.has(status) || ENDED_BADLY.has(status))) {
            return yield* outcomeOf(automation, started);
          }
        }
      }),
  };
};
