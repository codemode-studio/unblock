import { type Caller, localPerson, mayGrant } from "@unblock/contracts/caller";
import { type Calls, Collection, Command, Machine, Store, Stream } from "@unblock/sdk";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as EffectStream from "effect/Stream";
import * as Struct from "effect/Struct";

import * as Agents from "./agents.ts";
import * as CommandAction from "./command.ts";
import * as Engine from "./engine.ts";
import {
  AccessMode,
  Action,
  Automation,
  AutomationId,
  DEFAULT_GRACE_MINUTES,
  EVENT_RUNS_PER_HOUR,
  ModelSelection,
  MOST_EVENT_RUNS_PER_HOUR,
  Run,
  RunId,
  ThreadMode,
  TriggerId,
  TriggerInput,
  Workspace,
} from "./model.ts";
import * as Trigger from "./trigger.ts";
import * as Webhook from "./webhook.ts";

const Id = Schema.Struct({ automationId: AutomationId });
const One = Schema.Struct({ automation: Automation });

const MOST_NAME = 200;
const COPY = " copy";
const Name = Schema.String.check(
  Schema.isTrimmed(),
  Schema.isMinLength(1),
  Schema.isMaxLength(MOST_NAME),
);
const Grace = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 10_080 })).annotate({
  description: `How late a missed run may still start. Default ${DEFAULT_GRACE_MINUTES}.`,
});
const EventRuns = Schema.Int.check(
  Schema.isBetween({ minimum: 1, maximum: MOST_EVENT_RUNS_PER_HOUR }),
).annotate({
  description: `Most runs events start in any hour. Default ${EVENT_RUNS_PER_HOUR}; only a person sets more.`,
});
const Scheduler = Schema.String.annotate({
  description: "Omit to schedule here.",
});
const RunsOn = Schema.String.annotate({
  description:
    "Where a thread action's threads start: auto (default), here, or a link name from machines.links, which needs full-access.",
});

export const settingsFields = {
  name: Name,
  triggers: Schema.Array(TriggerInput).check(Schema.isMinLength(1)),
  prompt: Schema.NonEmptyString.annotate({ description: "What a thread action's thread is sent." }),
  projectId: Schema.String,
  modelSelection: ModelSelection,
  accessMode: AccessMode,
  action: Action.annotate({
    description:
      "thread (the default) starts a thread with the prompt; command runs one command at accessMode, one that command.list marks acceptsAutomations.",
  }),
  workspace: Workspace,
  threadMode: ThreadMode.annotate({
    description: "new: a thread per run (default); continue: one thread for every run.",
  }),
  missedGraceMinutes: Grace,
  eventRunsPerHour: EventRuns,
  enabled: Schema.Boolean,
  machine: Scheduler,
  runsOn: RunsOn,
};

const Create = Command.make("automations.create", {
  title: "Create an automation",
  description: "Starts a project thread or runs a command on a schedule or when an event happens.",
  access: "write",
  expose: ["palette", "cli", "agent"],
  input: Schema.Struct({
    ...settingsFields,
    prompt: Schema.optional(settingsFields.prompt),
    modelSelection: Schema.optional(ModelSelection),
    action: Schema.optional(settingsFields.action),
    workspace: Schema.optional(settingsFields.workspace),
    threadMode: Schema.optional(settingsFields.threadMode),
    missedGraceMinutes: Schema.optional(Grace),
    eventRunsPerHour: Schema.optional(EventRuns),
    enabled: Schema.optional(Schema.Boolean),
    machine: Schema.optional(Scheduler),
    runsOn: Schema.optional(RunsOn),
  }),
  output: One,
});

const Update = Command.make("automations.update", {
  title: "Change an automation",
  description: "Changes only the supplied fields.",
  access: "write",
  expose: ["palette", "cli", "agent"],
  input: Schema.Struct({
    automationId: AutomationId,
    name: Schema.optionalKey(Name),
    triggers: Schema.optionalKey(settingsFields.triggers),
    prompt: Schema.optionalKey(settingsFields.prompt),
    projectId: Schema.optionalKey(settingsFields.projectId),
    modelSelection: Schema.optionalKey(ModelSelection),
    accessMode: Schema.optionalKey(settingsFields.accessMode),
    action: Schema.optionalKey(settingsFields.action),
    workspace: Schema.optionalKey(settingsFields.workspace),
    threadMode: Schema.optionalKey(settingsFields.threadMode),
    runsOn: Schema.optionalKey(RunsOn),
    missedGraceMinutes: Schema.optionalKey(Grace),
    eventRunsPerHour: Schema.optionalKey(EventRuns),
    enabled: Schema.optionalKey(Schema.Boolean),
  }),
  output: One,
});

const Duplicate = Command.make("automations.duplicate", {
  title: "Duplicate an automation",
  description:
    "Copies its prompt, triggers and settings to a new automation that is off and scheduled here, with no runs or webhook secrets.",
  access: "write",
  expose: ["palette", "cli", "agent"],
  input: Id,
  output: One,
});

const SetEnabled = Command.make("automations.setEnabled", {
  title: "Turn an automation on or off",
  description: "Controls automatic runs.",
  access: "write",
  expose: ["palette", "cli"],
  input: Schema.Struct({ automationId: AutomationId, enabled: Schema.Boolean }),
  output: One,
});

const Remove = Command.make("automations.remove", {
  title: "Delete an automation",
  description: "Deletes run history and keeps threads.",
  access: "destructive",
  expose: ["palette", "cli", "agent"],
  input: Id,
  output: Schema.Struct({ removed: Schema.Boolean }),
});

const List = Command.make("automations.list", {
  title: "List automations",
  description: "Includes creator, last editor, last run and next run.",
  access: "read",
  expose: ["palette", "cli", "agent"],
  input: Schema.Struct({}),
  output: Schema.Struct({ automations: Schema.Array(Automation) }),
});

const Get = Command.make("automations.get", {
  title: "Show an automation",
  description: "One automation.",
  access: "read",
  expose: ["palette", "cli", "agent"],
  input: Id,
  output: One,
});

const RunNow = Command.make("automations.run", {
  title: "Run an automation now",
  description: "Skips if busy. Only a person can run a disabled automation.",
  access: "write",
  expose: ["palette", "cli", "agent"],
  input: Id,
  output: Schema.Struct({ run: Run }),
});

const Retry = Command.make("automations.retry", {
  title: "Run an automation's run again",
  description:
    "Reuses trigger data with current settings. Only a person can retry a disabled automation.",
  access: "write",
  expose: ["palette", "cli", "agent"],
  input: Schema.Struct({
    automationId: AutomationId,
    runId: RunId.annotate({ description: "A run's id from automations.runs." }),
  }),
  output: Schema.Struct({ run: Run }),
});

const Runs = Command.make("automations.runs", {
  title: "An automation's runs",
  description: "Latest first, each with its trigger, status and thread. The last 100 are kept.",
  access: "read",
  expose: ["palette", "cli", "agent"],
  input: Schema.Struct({
    automationId: AutomationId,
    limit: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 100 }))),
  }),
  output: Schema.Struct({ runs: Schema.Array(Run) }),
});

const Triggers = Command.make("automations.triggers", {
  title: "List trigger kinds",
  description: "The kinds of trigger an automation can have, with their declarative fields.",
  access: "read",
  expose: ["palette", "cli", "agent"],
  input: Schema.Struct({}),
  output: Schema.Struct({ kinds: Schema.Array(Trigger.Listed) }),
});

const TriggerOptions = Command.make("automations.triggerOptions", {
  title: "List live options for a trigger field",
  description:
    "Asks the extension owning a trigger kind for live choices on a dynamic field, such as repositories or projects.",
  access: "read",
  expose: ["palette", "cli", "agent"],
  input: Schema.Struct({
    kind: Schema.NonEmptyString,
    field: Schema.NonEmptyString,
    query: Schema.optional(Schema.String),
    values: Schema.optional(Schema.Record(Schema.String, Schema.Json)),
  }),
  output: Trigger.OptionsResult,
});

const WebhookCommand = Command.make("automations.webhook", {
  title: "Inspect or configure a webhook trigger",
  description:
    "Returns a webhook trigger's loopback URL and bearer token, optionally rotating the token or setting its HMAC-SHA256 signing secret. Refused to a thread's agent.",
  access: "write",
  expose: ["palette", "cli", "agent"],
  input: Schema.Struct({
    automationId: AutomationId,
    triggerId: TriggerId,
    rotateToken: Schema.optional(Schema.Boolean),
    signingSecret: Schema.optional(Schema.NullOr(Schema.NonEmptyString)),
  }),
  output: Schema.Struct({
    automationId: AutomationId,
    triggerId: TriggerId,
    listening: Schema.Boolean,
    url: Schema.NullOr(Schema.String),
    path: Schema.String,
    token: Schema.String,
    hasSigningSecret: Schema.Boolean,
    signature: Schema.NullOr(Webhook.WebhookSignature),
    error: Schema.NullOr(Schema.String),
  }),
});

const All = Stream.make("automations.all", {
  title: "Automations",
  description: "Every automation, with its next run and last run: a snapshot, then each change.",
  input: Schema.Struct({}),
  item: Collection.Change(Automation),
  access: "read",
});

const refuse = (reason: string) => Effect.fail(new Command.Failure({ reason }));
const explain = (error: { readonly message: string }) =>
  new Command.Failure({ reason: error.message });

/** Nobody gives an automation more access than they have, nor changes one that has more. */
const within = (caller: Caller, mode: AccessMode, doing: string) =>
  mayGrant(caller, mode)
    ? Effect.void
    : refuse(`${doing} works at ${mode}, which needs that level; this caller has ${caller.level}.`);

const isPerson = (caller: Caller) =>
  (caller.who ?? "person") === "person" && caller.thread === undefined;

const isAgent = (caller: Caller) => caller.who === "agent";

/** An agent may lower how many runs events start, and only a person takes it past the default. */
const mayStartRuns = (caller: Caller, wanted: number | undefined, before = EVENT_RUNS_PER_HOUR) =>
  (isAgent(caller) || caller.thread !== undefined) &&
  wanted !== undefined &&
  wanted > Math.max(EVENT_RUNS_PER_HOUR, before)
    ? refuse(
        `Only a person lets events start more than ${EVENT_RUNS_PER_HOUR} runs an hour. Leave eventRunsPerHour out, or ask for it to be raised in the automation's settings.`,
      )
    : Effect.void;

const byOf = (caller: Caller) =>
  Effect.map(Machine.StaysHere, (isIsolated) => ({
    who: caller.who ?? ("person" as const),
    ...(caller.thread === undefined ? {} : { thread: caller.thread }),
    ...(isIsolated || caller.device !== undefined || caller.origin !== undefined
      ? { staysHere: true as const }
      : {}),
  }));

const freshContext = (mode: ThreadMode | undefined) =>
  mode === "fresh-context"
    ? refuse(
        "threads cannot start a fresh context in the same thread yet. Use new for a thread per run, or continue for one conversation.",
      )
    : Effect.void;

/** What a run of this automation does is something it may do at its access mode. */
export const checkAction = (
  options: {
    readonly named: CommandAction.Named;
    readonly isStream: (id: string) => Effect.Effect<boolean>;
  },
  automation: {
    readonly action?: typeof Action.Type | undefined;
    readonly accessMode: AccessMode;
    readonly byAgent: boolean;
    readonly prompt: string;
    readonly modelSelection?: typeof ModelSelection.Type | undefined;
  },
) =>
  Effect.gen(function* () {
    const action = automation.action;
    if (action?.kind !== "command") {
      return automation.prompt === "" || automation.modelSelection === undefined
        ? yield* refuse("An automation that starts a thread needs a prompt and a modelSelection.")
        : undefined;
    }
    const descriptor = yield* options.named(action.command);
    if (descriptor === undefined && (yield* options.isStream(action.command))) {
      return yield* refuse(
        `${action.command} is a stream, not a command: an action runs a command. command.list lists them.`,
      );
    }
    const refused = CommandAction.refusal(action.command, descriptor, {
      accessMode: automation.accessMode,
      byAgent: automation.byAgent,
    });
    if (refused !== undefined) return yield* refuse(refused);
    const inputBytes = new TextEncoder().encode(JSON.stringify(action.input)).length;
    if (inputBytes > Engine.MAX_DATA_BYTES) {
      return yield* refuse(
        `A command action's input can be at most ${Engine.MAX_DATA_BYTES} bytes of JSON, and this one is ${inputBytes}. Every reader of the automation gets it.`,
      );
    }
    if (action.dataField !== undefined && action.dataField in Object.prototype) {
      return yield* refuse(`dataField cannot be ${action.dataField}: that name is not allowed.`);
    }
    if (action.dataField !== undefined && Object.hasOwn(action.input, action.dataField)) {
      return yield* refuse(
        `The input already has a field ${action.dataField}; dataField must name one the trigger's data can fill.`,
      );
    }
    return undefined;
  });

export const register = Effect.fnUntraced(function* (options: {
  readonly engine: Deferred.Deferred<Engine.Engine>;
  readonly machine: string;
  readonly calls: Calls.Calls["Service"];
  readonly kinds: Effect.Effect<ReadonlyArray<Engine.Kind>>;
  readonly named: CommandAction.Named;
  readonly isStream: (id: string) => Effect.Effect<boolean>;
  readonly webhooks: Webhook.WebhookService;
}) {
  const engine = Deferred.await(options.engine);
  const links = yield* Machine.Links;
  const checkAgent = yield* Agents.checker;

  const machineNamed = (runsOn: string) =>
    Effect.gen(function* () {
      if (runsOn === "auto") return undefined;
      if (runsOn === "here" || runsOn === options.machine) return options.machine;
      const all = yield* Effect.mapError(links.list, explain);
      const link = all.find((each) => each.name === runsOn || each.machine === runsOn);
      return (
        link?.machine ??
        (yield* refuse(`No machine named ${runsOn} is linked here. machines.links lists them.`))
      );
    });

  /**
   * The id of the machine its threads start on, or undefined for Auto. Work of a caller that can't
   * reach another machine stays on this one, also when a schedule starts it later.
   */
  const placeOf = (
    caller: Caller,
    runsOn: string | undefined,
    settings: Pick<Automation, "accessMode" | "action" | "runsOn">,
  ) =>
    Effect.gen(function* () {
      if (settings.action?.kind === "command") {
        return runsOn === undefined || runsOn === "auto"
          ? undefined
          : yield* refuse("Only an automation that starts a thread takes runsOn.");
      }
      const machine = runsOn === undefined ? settings.runsOn : yield* machineNamed(runsOn);
      if (machine === options.machine) return machine;
      if (settings.accessMode !== "full-access") {
        return machine === undefined
          ? undefined
          : yield* refuse(
              "Only full-access work runs on another machine. Set accessMode to full-access, or runsOn to auto or here.",
            );
      }
      const refusal = yield* Machine.refusalOf(caller);
      if (refusal === undefined) return machine;
      return machine === undefined ? options.machine : yield* refuse(refusal.message);
    });

  /** Only who can reach the other machine an automation works on starts its runs. */
  const mayReach = (caller: Caller, { runsOn, threadMachine }: Automation) =>
    Effect.gen(function* () {
      const elsewhere = [runsOn, threadMachine].some(
        (machine) => machine !== undefined && machine !== options.machine,
      );
      const refusal = elsewhere ? yield* Machine.refusalOf(caller) : undefined;
      if (refusal !== undefined) return yield* refuse(refusal.message);
    });

  const onThisMachine = (machine: string | undefined) =>
    machine === undefined || machine === options.machine
      ? Effect.void
      : refuse(
          `Create the schedule on this computer (${options.machine}) first. After syncing it, use automations.moveSchedule to move it.`,
        );

  const projectExists = (projectId: string | undefined) =>
    projectId === undefined
      ? Effect.void
      : options.calls
          .run("projects.get", { projectId }, { who: "automation", level: "read-only" })
          .pipe(
            Effect.asVoid,
            Effect.catchTag("CallFailed", (failed) =>
              refuse(
                failed.error === "CommandFailed"
                  ? `There is no project ${projectId}. projects.list lists them.`
                  : failed.reason,
              ),
            ),
            Effect.catchTag("CallsNotAllowed", explain),
          );

  const existing = (caller: Caller, automationId: AutomationId, doing: string) =>
    Effect.gen(function* () {
      const automation = yield* Effect.mapError((yield* engine).get(automationId), explain);
      yield* within(caller, automation.accessMode, `${doing} ${automation.name}, which`);
      return automation;
    });

  yield* Command.handle(Create, (input, caller) =>
    Effect.gen(function* () {
      yield* within(caller, input.accessMode, "This automation");
      yield* onThisMachine(input.machine);
      yield* freshContext(input.threadMode);
      yield* mayStartRuns(caller, input.eventRunsPerHour);
      const settings = {
        prompt: input.prompt ?? "",
        accessMode: input.accessMode,
        ...(input.modelSelection === undefined ? {} : { modelSelection: input.modelSelection }),
        ...(input.action === undefined ? {} : { action: input.action }),
      };
      yield* checkAction(options, { ...settings, byAgent: isAgent(caller) });
      yield* checkAgent(settings.modelSelection);
      yield* projectExists(input.projectId);
      const runsOn = yield* placeOf(caller, input.runsOn, settings);
      const automation = yield* (yield* engine)
        .create(
          {
            ...settings,
            name: input.name,
            enabled: input.enabled ?? true,
            triggers: input.triggers,
            projectId: input.projectId,
            machine: options.machine,
            workspace: input.workspace ?? "worktree",
            threadMode: input.threadMode ?? "new",
            ...(runsOn === undefined ? {} : { runsOn }),
            missedGraceMinutes: input.missedGraceMinutes ?? DEFAULT_GRACE_MINUTES,
            ...(input.eventRunsPerHour === undefined
              ? {}
              : { eventRunsPerHour: input.eventRunsPerHour }),
          },
          yield* byOf(caller),
        )
        .pipe(Effect.mapError(explain));
      return { automation };
    }),
  );

  yield* Command.handle(Update, ({ automationId, ...change }, caller) =>
    Effect.gen(function* () {
      const before = yield* existing(caller, automationId, "Changing");
      if (change.accessMode !== undefined) yield* within(caller, change.accessMode, "The change");
      yield* checkAction(options, {
        ...before,
        ...change,
        byAgent: isAgent(caller) || CommandAction.byAgent(before),
      });
      if (change.enabled === true || change.modelSelection !== undefined) {
        yield* checkAgent(change.modelSelection ?? before.modelSelection);
      }
      yield* freshContext(change.threadMode);
      yield* mayStartRuns(caller, change.eventRunsPerHour, before.eventRunsPerHour);
      yield* projectExists(change.projectId);
      const runsOn = yield* placeOf(caller, change.runsOn, {
        ...before,
        ...change,
        runsOn: before.runsOn,
      });
      const automation = yield* (yield* engine)
        .update(automationId, { ...change, runsOn }, yield* byOf(caller), caller.level)
        .pipe(Effect.mapError(explain));
      return { automation };
    }),
  );

  yield* Command.handle(Duplicate, ({ automationId }, caller) =>
    Effect.gen(function* () {
      const original = yield* existing(caller, automationId, "Copying");
      yield* checkAction(options, {
        ...original,
        byAgent: isAgent(caller) || CommandAction.byAgent(original),
      });
      yield* checkAgent(original.modelSelection);
      yield* mayStartRuns(caller, original.eventRunsPerHour);
      const runsOn = yield* placeOf(caller, undefined, original);
      const automation = yield* (yield* engine)
        .create(
          {
            ...Struct.pick(original, [
              "triggers",
              "prompt",
              "projectId",
              "modelSelection",
              "accessMode",
              "action",
              "workspace",
              "threadMode",
              "missedGraceMinutes",
              "eventRunsPerHour",
            ]),
            name: `${original.name.slice(0, MOST_NAME - COPY.length).trimEnd()}${COPY}`,
            enabled: false,
            machine: options.machine,
            ...(runsOn === undefined ? {} : { runsOn }),
          },
          yield* byOf(caller),
          original,
        )
        .pipe(Effect.mapError(explain));
      return { automation };
    }),
  );

  yield* Command.handle(SetEnabled, ({ automationId, enabled }, caller) =>
    Effect.gen(function* () {
      yield* existing(caller, automationId, enabled ? "Turning on" : "Turning off");
      const automation = yield* (yield* engine)
        .update(automationId, { enabled }, yield* byOf(caller), caller.level)
        .pipe(Effect.mapError(explain));
      return { automation };
    }),
  );

  yield* Command.handle(Remove, ({ automationId }, caller) =>
    Effect.gen(function* () {
      yield* existing(caller, automationId, "Deleting");
      yield* (yield* engine).remove(automationId, caller.level).pipe(Effect.mapError(explain));
      return { removed: true };
    }),
  );

  yield* Command.handle(List, () =>
    Effect.map(
      Effect.flatMap(engine, (ready) => ready.list),
      (automations) => ({ automations }),
    ),
  );

  yield* Command.handle(Get, ({ automationId }) =>
    Effect.flatMap(engine, (ready) => ready.get(automationId)).pipe(
      Effect.map((automation) => ({ automation })),
      Effect.mapError(explain),
    ),
  );

  yield* Command.handle(RunNow, ({ automationId }, caller) =>
    Effect.gen(function* () {
      yield* mayReach(caller, yield* existing(caller, automationId, "Running"));
      const run = yield* (yield* engine)
        .runNow(automationId, {
          level: caller.level,
          evenIfOff: isPerson(caller),
          stayLocal: !localPerson(caller) || caller.thread !== undefined,
        })
        .pipe(Effect.mapError(explain));
      return { run };
    }),
  );

  yield* Command.handle(Retry, ({ automationId, runId }, caller) =>
    Effect.gen(function* () {
      yield* mayReach(caller, yield* existing(caller, automationId, "Running"));
      const run = yield* (yield* engine)
        .retry(automationId, runId, {
          level: caller.level,
          evenIfOff: isPerson(caller),
          stayLocal: !localPerson(caller) || caller.thread !== undefined,
        })
        .pipe(Effect.mapError(explain));
      return { run };
    }),
  );

  yield* Command.handle(Runs, ({ automationId, limit }) =>
    Effect.gen(function* () {
      const ready = yield* engine;
      yield* Effect.mapError(ready.get(automationId), explain);
      return { runs: yield* ready.runs(automationId, limit ?? 20) };
    }),
  );

  yield* Command.handle(Triggers, () =>
    Effect.gen(function* () {
      const kinds = yield* Effect.forEach(
        yield* options.kinds,
        ({ descriptor, implementation }) =>
          Effect.map(
            implementation.connected ?? Effect.succeed(undefined),
            (connected): typeof Trigger.Listed.Type => ({
              ...descriptor,
              ...(implementation.follow === undefined ? {} : { events: true }),
              ...(connected === undefined ? {} : { connected }),
            }),
          ),
        { concurrency: "unbounded" },
      );
      return { kinds };
    }),
  );

  yield* Command.handle(TriggerOptions, (input) =>
    Effect.gen(function* () {
      const kinds = yield* options.kinds;
      const found = kinds.find((each) => each.descriptor.kind === input.kind);
      if (found === undefined) {
        return yield* refuse(
          `There is no trigger kind ${input.kind}. automations.triggers lists the active kinds.`,
        );
      }
      if (found.implementation.options === undefined) {
        return { options: [] };
      }
      return yield* found.implementation
        .options({
          field: input.field,
          query: input.query,
          values: input.values,
        })
        .pipe(Effect.mapError(explain));
    }),
  );

  yield* Command.handle(WebhookCommand, (input, caller) =>
    Effect.gen(function* () {
      if (caller.thread !== undefined) {
        return yield* refuse(
          "A thread's agent cannot read or change a webhook's token or signing secret. A person does, or an agent acting for one with un run or un mcp.",
        );
      }
      const automation = yield* existing(caller, input.automationId, "Configuring a webhook for");
      const trigger = automation.triggers.find((each) => each.id === input.triggerId);
      if (trigger === undefined) {
        return yield* refuse(`Automation ${automation.id} has no trigger ${input.triggerId}.`);
      }
      if (trigger.kind !== "webhook") {
        return yield* refuse(
          `Trigger ${input.triggerId} on ${automation.name} is ${trigger.kind}, not a webhook trigger.`,
        );
      }
      const info = yield* options.webhooks
        .endpoint({
          automationId: automation.id,
          triggerId: trigger.id,
          enabled: automation.enabled,
          trigger,
          rotateToken: input.rotateToken,
          signingSecret: input.signingSecret,
        })
        .pipe(Effect.mapError(explain));
      return {
        ...info,
        automationId: automation.id,
      };
    }),
  );

  yield* Stream.handle(All, (_input, { after }) =>
    EffectStream.unwrap(
      Effect.gen(function* () {
        yield* engine;
        const stored = yield* Store.collection(Engine.Automations);
        return stored.watch(after === undefined ? {} : { after });
      }),
    ),
  );
});
