import { AccessLevel, CallerKind } from "@unblock/contracts/caller";
import * as Schema from "effect/Schema";

import { Trace } from "./trigger.ts";

export const AutomationId = Schema.String.check(Schema.isPattern(/^automation-[a-z0-9-]+$/)).pipe(
  Schema.brand("AutomationId"),
);
export type AutomationId = typeof AutomationId.Type;

export const RunId = Schema.String.check(Schema.isPattern(/^run-[a-z0-9-]+$/)).pipe(
  Schema.brand("AutomationRunId"),
);
export type RunId = typeof RunId.Type;

export const TriggerId = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]{1,64}$/));

/** A trigger as it is kept: its kind's own fields beside its id and kind. */
export const StoredTrigger = Schema.StructWithRest(
  Schema.Struct({ id: TriggerId, kind: Schema.String }),
  [Schema.Record(Schema.String, Schema.Json)],
);
export type StoredTrigger = typeof StoredTrigger.Type;

/** What a caller sends. A kind's `check` decides which of these fields it takes. */
export const TriggerInput = Schema.StructWithRest(
  Schema.Struct({
    id: Schema.optional(TriggerId),
    kind: Schema.String.annotate({
      description:
        "schedule (one of everyMinutes, timeOfDay with weekdays, cron, once), thread-finished (projectId), webhook (optional signature, headers, match, idempotencyHeader), manual, or <extension>.<name> for a kind another extension adds.",
    }),
    everyMinutes: Schema.optional(Schema.Int),
    timeOfDay: Schema.optional(Schema.String.annotate({ description: "HH:MM, 24-hour." })),
    weekdays: Schema.optional(
      Schema.Array(Schema.Int).annotate({ description: "0 is Sunday; every day when left out." }),
    ),
    cron: Schema.optional(Schema.String.annotate({ description: "minute hour day month weekday" })),
    once: Schema.optional(Schema.String.annotate({ description: "ISO time with an offset." })),
    timezone: Schema.optional(
      Schema.String.annotate({ description: "IANA zone; this machine's when left out." }),
    ),
    projectId: Schema.optional(Schema.String),
  }),
  [Schema.Record(Schema.String, Schema.Unknown)],
);
export type TriggerInput = typeof TriggerInput.Type;

/** The levels a thread can work at: an automation's thread is never read only. */
export const AccessMode = Schema.Literals([
  "approval-required",
  "auto-accept-edits",
  "auto",
  "full-access",
]);
export type AccessMode = typeof AccessMode.Type;

export const ModelSelection = Schema.Struct({
  instanceId: Schema.String.annotate({ description: "An agent's id from threads.providers." }),
  model: Schema.String.annotate({ description: "One of its models' slug." }),
  options: Schema.optional(
    Schema.Array(
      Schema.Struct({ id: Schema.String, value: Schema.Union([Schema.String, Schema.Boolean]) }),
    ),
  ),
});

export const Workspace = Schema.Literals(["worktree", "folder"]);

/**
 * What a run does: start a thread with the prompt (the default), or run one
 * command with a fixed input. `dataField` names the input field that gets what
 * the trigger reported; without it the command never sees that data.
 */
export const Action = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("thread") }),
  Schema.Struct({
    kind: Schema.Literal("command"),
    command: Schema.String.annotate({ description: "A command's id, such as git.fetch." }),
    input: Schema.Record(Schema.String, Schema.Json),
    dataField: Schema.optional(
      Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(64)).annotate({
        description: "The input field that gets what the trigger reported.",
      }),
    ),
  }),
]);
export type Action = typeof Action.Type;

/** `new`: a thread per run; `continue`: one thread, each run a new message in it. */
export const ThreadMode = Schema.Literals(["new", "continue", "fresh-context"]);
export type ThreadMode = typeof ThreadMode.Type;

export const RunStatus = Schema.Literals([
  "pending",
  "running",
  "succeeded",
  "failed",
  "waiting",
  "missed",
  "skipped",
]);
export type RunStatus = typeof RunStatus.Type;

/**
 * How far a run is from something outside automations: 0 when a schedule, a
 * person or a thread no automation started fired it; 1 when the thread of a
 * depth-0 run, or one descended from it, finished. Nothing a depth-1 run
 * started fires anything.
 */
export const Depth = Schema.Literals([0, 1]);
export type Depth = typeof Depth.Type;

/** The depth of a thread a run made, kept after its automation and runs are gone. */
export const ThreadDepth = Schema.Struct({
  threadId: Schema.String,
  depth: Depth,
  recordedAt: Schema.Number,
});
export type ThreadDepth = typeof ThreadDepth.Type;

const Millis = Schema.Number.annotate({ description: "Milliseconds since the epoch." });

export const Run = Schema.Struct({
  id: RunId,
  machine: Schema.optional(Schema.String),
  stayLocal: Schema.optional(Schema.Boolean),
  machineName: Schema.optional(Schema.String),
  automationId: AutomationId,
  triggerId: Schema.String,
  triggerKind: Schema.String,
  status: RunStatus,
  createdAt: Millis,
  scheduledFor: Schema.NullOr(Millis),
  startedAt: Schema.NullOr(Millis),
  finishedAt: Schema.NullOr(Millis),
  threadId: Schema.NullOr(Schema.String),
  error: Schema.NullOr(Schema.String),
  eventKey: Schema.NullOr(Schema.String),
  /** What happened, in a few words, such as "#154 labeled e2e". */
  cause: Schema.optional(Schema.String),
  /** An event started it, so it counts toward the automation's hourly limit. */
  fromEvent: Schema.optional(Schema.Boolean),
  /** What to look for to know who caused it; the run waits while it has one. */
  trace: Schema.optional(Trace),
  /** Events that started nothing, shown as one: a loop's own, or past the most that may wait. */
  folded: Schema.optional(
    Schema.Struct({ why: Schema.Literals(["loop", "full"]), count: Schema.Int }),
  ),
  /** The run this one does over, with that run's trigger and data. */
  retryOf: Schema.optional(RunId),
  depth: Depth,
  /** What the trigger reported, given to the run's prompt as data. */
  data: Schema.optional(Schema.Json),
  /** Snapshot digest of the execution configuration when a webhook run was accepted. */
  configDigest: Schema.optional(Schema.String),
  /** The level of whoever caused the run, by hand or through a trigger anyone can cause a firing of. */
  level: Schema.optional(AccessLevel),
  /** The command a command action ran, set as it starts. */
  command: Schema.optional(Schema.String),
  /** What that command returned, cut at 16 KB. */
  result: Schema.optional(Schema.Json),
});
export type Run = typeof Run.Type;

export const RunSummary = Run.mapFields((fields) => ({
  id: fields.id,
  machine: fields.machine,
  machineName: fields.machineName,
  status: fields.status,
  createdAt: fields.createdAt,
  triggerId: fields.triggerId,
  threadId: fields.threadId,
  startedAt: fields.startedAt,
  finishedAt: fields.finishedAt,
  error: fields.error,
}));
export type RunSummary = typeof RunSummary.Type;

export const CreatedBy = Schema.Struct({
  who: CallerKind,
  thread: Schema.optional(Schema.String),
  /** They came through a paired device or a link, or are an isolated extension: none of these reaches other machines from here. */
  staysHere: Schema.optional(Schema.Literal(true)),
});

export const Handoff = Schema.Struct({
  revision: Schema.String,
  ticket: Schema.String,
  generation: Schema.Int,
  nextRuns: Schema.Record(Schema.String, Millis),
  starts: Schema.Array(Millis),
  events: Schema.Array(Schema.String),
});
export type Handoff = typeof Handoff.Type;

export const Assignment = Schema.Struct({
  id: RunId,
  triggerId: Schema.String,
  triggerKind: Schema.String,
  createdAt: Millis,
  scheduledFor: Schema.NullOr(Millis),
  depth: Depth,
  revision: Schema.String,
  ticket: Schema.String,
});
export type Assignment = typeof Assignment.Type;

export const Automation = Schema.Struct({
  id: AutomationId,
  name: Schema.String,
  enabled: Schema.Boolean,
  triggers: Schema.Array(StoredTrigger),
  prompt: Schema.String,
  projectId: Schema.String,
  machine: Schema.String,
  originMachine: Schema.optional(Schema.String),
  routineBotId: Schema.optional(Schema.String),
  generation: Schema.optional(Schema.Int),
  ticket: Schema.optional(Schema.String),
  released: Schema.optional(Handoff),
  previousEvents: Schema.optional(Schema.Array(Schema.String)),
  /** It fires nothing while the bot it runs moves to another machine; `nextRuns` was due by then. */
  leaving: Schema.optional(Schema.Struct({ nextRuns: Schema.Record(Schema.String, Millis) })),
  /** A thread action's agent and model; a command action has none. */
  modelSelection: Schema.optional(ModelSelection),
  accessMode: AccessMode,
  /** Starting a thread when absent. */
  action: Schema.optional(Action),
  workspace: Workspace,
  threadMode: ThreadMode,
  threadId: Schema.NullOr(Schema.String),
  /** The linked machine `threadId` is on; absent for a thread here. */
  threadMachine: Schema.optional(Schema.String),
  /** The id of the machine a thread action's threads start on; Auto picks one when absent. */
  runsOn: Schema.optional(Schema.String),
  missedGraceMinutes: Schema.Int,
  /** Most runs events may start in any hour; EVENT_RUNS_PER_HOUR when absent. */
  eventRunsPerHour: Schema.optional(Schema.Int),
  /** Events that wait for the hour to free up, and when the next one may start. */
  waiting: Schema.optional(Schema.Struct({ events: Schema.Int, until: Millis })),
  /** When an event last started nothing, as its history says. */
  leftOutAt: Schema.optional(Millis),
  createdBy: CreatedBy,
  /** Who made the latest change, or created it when nobody has changed it since. */
  updatedBy: CreatedBy,
  /** Who set what it does: its maker, then whoever last changed its action. */
  actionBy: Schema.optional(CreatedBy),
  createdAt: Millis,
  updatedAt: Millis,
  /** When each timed trigger is next due, by trigger id. */
  nextRuns: Schema.Record(Schema.String, Millis),
  nextRunAt: Schema.NullOr(Millis),
  lastRun: Schema.NullOr(RunSummary),
});
export type Automation = typeof Automation.Type;

/** Whether it messages a bot or tidies its memory, which only the computer the bot lives on does. */
export const runsBot = ({ action }: Pick<Automation, "action">) =>
  action?.kind === "command" &&
  (action.command === "bots.send" || action.command === "bots.consolidate");

/** An automation as it travels with the bot it runs. */
export const Packed = Schema.Struct({
  automation: Automation,
  nextRuns: Schema.Record(Schema.String, Millis),
  starts: Schema.Array(Millis),
  events: Schema.Array(Schema.String),
});
export type Packed = typeof Packed.Type;

/** Who set what `automation` does. One kept before `actionBy` answers its agent, when one made or last changed it. */
export const actionBy = (
  automation: Pick<Automation, "actionBy" | "createdBy" | "updatedBy">,
): typeof CreatedBy.Type => {
  const makers = [automation.updatedBy, automation.createdBy];
  return (
    automation.actionBy ??
    makers.find((by) => by.who === "agent" && by.thread !== undefined) ??
    makers.find((by) => by.who === "agent") ??
    automation.updatedBy
  );
};

export const summaryOf = (run: Run): RunSummary => ({
  id: run.id,
  ...(run.machine === undefined ? {} : { machine: run.machine, machineName: run.machineName }),
  status: run.status,
  createdAt: run.createdAt,
  triggerId: run.triggerId,
  threadId: run.threadId,
  startedAt: run.startedAt,
  finishedAt: run.finishedAt,
  error: run.error,
});

/** How deep a run of a bot or a workflow is, which an automation started without a thread of its own. */
export const RunDepth = Schema.Struct({
  runId: Schema.String,
  depth: Depth,
  recordedAt: Schema.Number,
});
export type RunDepth = typeof RunDepth.Type;

/** When events last started an automation's runs, kept for an hour. */
export const Starts = Schema.Struct({
  automationId: Schema.String,
  times: Schema.Array(Schema.Number),
});
export type Starts = typeof Starts.Type;

export const RUNS_KEPT = 100;
export const EVENT_RUNS_PER_HOUR = 10;
export const MOST_EVENT_RUNS_PER_HOUR = 100;
export const THREAD_DEPTHS_KEPT = 1000;
export const DEFAULT_GRACE_MINUTES = 10;
