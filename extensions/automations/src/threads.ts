import { rank } from "@unblock/contracts/caller";
import type { LinkState } from "@unblock/contracts/link";
import type { Calls, Machine } from "@unblock/sdk";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { type Placed, RunFailed, type Started, type Threads } from "./engine.ts";
import type { AccessMode, Automation, Run } from "./model.ts";
import type { Trace } from "./trigger.ts";

/** Threads are started by a caller with write access, at the automation's level when it is higher. */
const runLevel = (mode: AccessMode): AccessMode =>
  rank(mode) >= rank("auto-accept-edits") ? mode : "auto-accept-edits";

const Project = Schema.Struct({ project: Schema.Struct({ workspaceRoot: Schema.String }) });
const Created = Schema.Struct({ threadId: Schema.String });
const PlacedThread = Schema.Struct({ threadId: Schema.String, machine: Schema.String });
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

const Actors = Schema.Struct({
  threads: Schema.Array(Schema.String),
  runs: Schema.Array(Schema.String),
});
const Origin = Schema.Struct({ ...Actors.fields, unsettled: Schema.NullOr(Actors) });

const ENDED_WELL = new Set(["completed"]);
const ENDED_BADLY = new Set(["failed", "interrupted", "cancelled", "rolled_back"]);
const WAIT_SECONDS = 300;
const THREADS_BACK_WITHIN = Duration.seconds(60);

/** The other machine is away for now: asleep, restarting or cut off, maybe in the middle of a call. */
const isAway = (error: { readonly _tag: string; readonly reason?: unknown }) =>
  error._tag === "CallOutcomeUnknown" ||
  (error._tag === "CallNotSent" &&
    (error.reason === "unreachable" || error.reason === "stopping" || error.reason === "busy"));

const whileAway = Schedule.exponential("1 second").pipe(
  Schedule.modifyDelay(({ duration }) =>
    Effect.succeed(Duration.min(duration, Duration.seconds(30))),
  ),
);

const Activity = Schema.Struct({
  items: Schema.Array(
    Schema.Struct({
      type: Schema.String,
      runId: Schema.NullOr(Schema.String),
      text: Schema.NullOr(Schema.String),
    }),
  ),
});

const placedOn = ({ machine, label }: LinkState): Placed => ({ machine, name: label });

export const make = (
  calls: Calls.Calls["Service"],
  self: { readonly id: string; readonly links: Pick<Machine.Links["Service"], "list" | "call"> },
  threadsWaitListed: Stream.Stream<boolean>,
): Threads => {
  const threadsWaitListedNow = Effect.map(
    Stream.runHead(threadsWaitListed),
    Option.getOrElse(() => false),
  );
  const threadsBack = threadsWaitListed.pipe(
    Stream.filter(Boolean),
    Stream.runHead,
    Effect.timeoutOption(THREADS_BACK_WITHIN),
    Effect.map(Option.flatten),
  );

  const reach = (automation: Automation, command: string, input: unknown) =>
    calls.run(command, input, { who: "automation", level: runLevel(automation.accessMode) });

  const reachAcrossReloads = (
    automation: Automation,
    command: string,
    input: unknown,
    retriedListed = false,
  ): Effect.Effect<unknown, Calls.CallsNotAllowed | Calls.CallFailed> =>
    reach(automation, command, input).pipe(
      Effect.catchTag("CallFailed", (failed) =>
        Effect.flatMap(threadsWaitListedNow, (listed) =>
          listed && (retriedListed || failed.error !== "CommandNotFound")
            ? Effect.fail(failed)
            : Effect.flatMap(threadsBack, (back) =>
                Option.isNone(back)
                  ? Effect.fail(failed)
                  : reachAcrossReloads(automation, command, input, listed),
              ),
        ),
      ),
    );

  /**
   * Runs a command on the linked machine a thread is on, again for as long as that machine is away:
   * every one used here reads, or sends a message by an id that is taken once.
   */
  const reachThere = (automation: Automation, machine: string, command: string, input: unknown) =>
    self.links
      .call(machine, {
        command,
        input,
        caller: { who: "automation", level: runLevel(automation.accessMode) },
      })
      .pipe(Effect.retry({ while: isAway, schedule: whileAway }));

  const NOBODY = { threads: [], runs: [], unsettled: null };
  const origin = (
    trace: Trace,
    retried = false,
  ): Effect.Effect<Schema.Schema.Type<typeof Origin>> =>
    calls.run("threads.origin", trace, { who: "automation", level: "read-only" }).pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(Origin)),
      Effect.catch((error) =>
        Effect.flatMap(retried ? Effect.succeedNone : threadsBack, (back) =>
          Option.isNone(back)
            ? Effect.as(
                Effect.logWarning(`Could not tell what caused an event: ${error.message}`),
                NOBODY,
              )
            : origin(trace, true),
        ),
      ),
    );

  const call = <S extends Schema.Top>(
    automation: Automation,
    command: string,
    input: unknown,
    output: S,
    {
      across = "once",
      machine,
    }: { readonly across?: "reloads" | "once"; readonly machine?: string | undefined } = {},
  ) => {
    const reached: Effect.Effect<unknown, { readonly message: string }> =
      machine !== undefined
        ? reachThere(automation, machine, command, input)
        : across === "reloads"
          ? reachAcrossReloads(automation, command, input)
          : reach(automation, command, input);
    return reached.pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(output)),
      Effect.mapError((error) => new RunFailed({ message: `${command}: ${error.message}` })),
      Effect.annotateLogs({ automation: automation.id }),
    );
  };

  const linkWhere = (field: "name" | "machine", value: string) =>
    self.links.list.pipe(
      Effect.orElseSucceed(() => []),
      Effect.map((all) => all.find((link) => link[field] === value)),
      Effect.flatMap((link) =>
        link === undefined
          ? new RunFailed({
              message:
                "The machine it runs on is no longer linked here. Choose another one in its settings.",
            })
          : Effect.succeed(link),
      ),
    );

  /** Where its next thread starts, as threads.place takes it. */
  const placeFor = ({ runsOn, accessMode }: Automation, run: Run) =>
    Effect.gen(function* () {
      if (runsOn === undefined) {
        return accessMode === "full-access" && run.stayLocal !== true ? "auto" : "here";
      }
      if (runsOn === self.id) return "here";
      return (yield* linkWhere("machine", runsOn)).name;
    });

  const newThread = (automation: Automation, run: Run) =>
    Effect.gen(function* () {
      const { project } = yield* reach(automation, "projects.get", {
        projectId: automation.projectId,
      }).pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(Project)),
        Effect.mapError(
          (error) =>
            new RunFailed({
              message:
                error._tag === "CallFailed" && error.error === "CommandFailed"
                  ? "Its project was removed. Choose another project in its settings."
                  : `projects.get: ${error.message}`,
            }),
        ),
      );
      const input = {
        folder: project.workspaceRoot,
        modelSelection: automation.modelSelection,
        accessMode: automation.accessMode,
        title: automation.name,
        workspace: { type: automation.workspace },
      };
      const place = yield* placeFor(automation, run);
      if (place === "here") {
        const { threadId } = yield* call(automation, "threads.create", input, Created);
        return { threadId };
      }
      const { threadId, machine } = yield* call(
        automation,
        "threads.place",
        { ...input, machine: place, requestId: run.id },
        PlacedThread,
      );
      if (machine === "here") return { threadId };
      return { threadId, at: placedOn(yield* linkWhere("name", machine)) };
    });

  /** The automation's own thread while it still exists. */
  const keptThread = (automation: Automation) =>
    Effect.gen(function* () {
      const { threadId, threadMachine: machine } = automation;
      if (automation.threadMode !== "continue" || threadId === null) return null;
      const look = { threadId, timeoutSeconds: 0 };
      yield* call(automation, "threads.wait", look, Schema.Struct({}), { machine });
      return machine === undefined
        ? { threadId }
        : { threadId, at: placedOn(yield* linkWhere("machine", machine)) };
    }).pipe(Effect.orElseSucceed(() => null));

  const send = (
    automation: Automation,
    run: Run,
    { threadId, machine }: Pick<Started, "threadId" | "machine">,
    text: string,
    mode: string,
  ) =>
    Effect.map(
      call(
        automation,
        "threads.send",
        { threadId, text, mode, messageId: `automation.${run.id}`, unattended: true },
        Sent,
        { machine },
      ),
      (sent) => ({ threadId, runId: sent.runId, sequence: sent.sequence, machine }),
    );

  /** How `started`'s run stands when the thread has moved past it, or null while it is still to come. */
  const statusOf = (automation: Automation, started: Started) =>
    Effect.map(
      call(
        automation,
        "threads.read",
        { threadId: started.threadId, limit: 1, runLimit: 50, maxCharsPerItem: 1 },
        Recent,
        { across: "reloads", machine: started.machine },
      ),
      (read) => read.recentRuns.find((each) => each.runId === started.runId)?.status ?? null,
    );

  /** What the agent's run failed with, as its thread shows it. */
  const failureOf = (automation: Automation, { threadId, machine }: Started, runId: string) =>
    call(
      automation,
      "threads.read",
      { threadId, view: "activity", limit: 20, runLimit: 1, maxCharsPerItem: 500 },
      Activity,
      { across: "reloads", machine },
    ).pipe(
      Effect.map(
        ({ items }) =>
          items.findLast((item) => item.type === "error" && item.runId === runId)?.text ?? null,
      ),
      Effect.orElseSucceed(() => null),
    );

  const endedAs = (
    automation: Automation,
    started: Started,
    ended: { readonly runId: string; readonly status: string },
  ) =>
    Effect.gen(function* () {
      if (ENDED_WELL.has(ended.status)) return "succeeded" as const;
      const failure =
        ended.status === "failed" ? yield* failureOf(automation, started, ended.runId) : null;
      return yield* new RunFailed({
        message: failure ?? `The thread's run ended ${ended.status}.`,
      });
    });

  return {
    origin,
    start: (automation, run, text, created) =>
      Effect.gen(function* () {
        const kept = yield* keptThread(automation);
        const { threadId, at } = kept ?? (yield* newThread(automation, run));
        yield* created(threadId, at);
        return yield* send(
          automation,
          run,
          { threadId, machine: at?.machine },
          text,
          kept === null ? "auto" : "queue",
        );
      }),
    resume: (automation, run, text) =>
      send(
        automation,
        run,
        { threadId: run.threadId, machine: run.machine === self.id ? undefined : run.machine },
        text,
        automation.threadMode === "continue" ? "queue" : "auto",
      ),
    finish: (automation: Automation, started: Started) =>
      Effect.gen(function* () {
        let after = started.sequence;
        let runEnded = false;
        while (true) {
          const waited = yield* call(
            automation,
            "threads.wait",
            { threadId: started.threadId, timeoutSeconds: WAIT_SECONDS, afterSequence: after },
            Waited,
            { across: "reloads", machine: started.machine },
          );
          after = waited.sequence;
          if (!runEnded) {
            if (waited.timedOut) continue;
            const ours = waited.runId === started.runId;
            if (ours && waited.pendingRequestIds.length > 0) return "waiting" as const;
            const status = ours ? waited.status : yield* statusOf(automation, started);
            runEnded = status !== null && (ENDED_WELL.has(status) || ENDED_BADLY.has(status));
            if (!runEnded) continue;
          }
          const followed = yield* call(
            automation,
            "threads.wait",
            { threadId: started.threadId, runId: started.runId, timeoutSeconds: 0 },
            Followed,
            { across: "reloads", machine: started.machine },
          );
          if (followed.resultRun !== undefined) {
            return yield* endedAs(automation, started, followed.resultRun);
          }
          if (waited.pendingRequestIds.length > 0) return "waiting" as const;
        }
      }),
  };
};
