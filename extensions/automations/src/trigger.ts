import type { AccessLevel, AskedFrom } from "@unblock/contracts/caller";
import { ExtensionPoint } from "@unblock/sdk";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import type * as Stream from "effect/Stream";

/** A trigger as an automation keeps it: its id, its kind, and the kind's own fields. */
export interface Trigger {
  readonly id: string;
  readonly kind: string;
  readonly [field: string]: Schema.Json;
}

/** One choice for a select trigger field, static or loaded live via `automations.triggerOptions`. */
export const FieldOption = Schema.Struct({
  value: Schema.String,
  label: Schema.String,
  description: Schema.optional(Schema.String),
  /** A kind that says this better; while it is declared, editors don't offer this choice. */
  replacedBy: Schema.optional(Schema.String),
});
export type FieldOption = typeof FieldOption.Type;

/** A declarative form field an extension's trigger kind renders in automation/routine editors. */
export const FieldDescriptor = Schema.Struct({
  name: Schema.String,
  label: Schema.String,
  kind: Schema.Literals(["text", "select", "key-value"]),
  placeholder: Schema.optional(Schema.String),
  required: Schema.optional(Schema.Boolean),
  emptyLabel: Schema.optional(Schema.String),
  options: Schema.optional(Schema.Array(FieldOption)),
  dynamicOptions: Schema.optional(Schema.Boolean),
  allowCustom: Schema.optional(Schema.Boolean),
  defaultValue: Schema.optional(Schema.String),
  /** A code host, such as github.com: starts as the automation's project's repository there. */
  projectRepositoryOn: Schema.optional(Schema.String),
});
export type FieldDescriptor = typeof FieldDescriptor.Type;

export const OptionsResult = Schema.Struct({
  options: Schema.Array(FieldOption),
  note: Schema.optional(Schema.String),
});
export type OptionsResult = typeof OptionsResult.Type;

/**
 * The app a kind's events happen in, such as GitHub. Editors list a source's kinds together.
 */
export const Source = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  icon: Schema.String,
  /** The Settings page that connects it. */
  settingsPage: Schema.optional(Schema.String),
});

/**
 * A kind of trigger. A kind another extension adds is named after it, such as
 * `github.pushed`; the built-in ones are `schedule`, `thread-finished` and `manual`.
 */
export const Descriptor = Schema.Struct({
  kind: Schema.String,
  title: Schema.String,
  description: Schema.String,
  icon: Schema.optional(Schema.String),
  fields: Schema.optional(Schema.Array(FieldDescriptor)),
  source: Schema.optional(Source),
  /** The title of one trigger, with its fields in braces: "Push to {branch}". */
  named: Schema.optional(Schema.String),
  /** What it waits for as a phrase, with its fields in braces: "When {branch} gets a push". */
  when: Schema.optional(Schema.String),
  /** What a person types to fire it, shown after the title. */
  typed: Schema.optional(Schema.String),
});
export type Descriptor = typeof Descriptor.Type;

/** A kind as `automations.triggers` lists it. */
export const Listed = Schema.Struct({
  ...Descriptor.fields,
  /** False while its source has no account to read with. */
  connected: Schema.optional(Schema.Boolean),
  /** Events fire it, so the automation's hourly limit applies. */
  events: Schema.optional(Schema.Boolean),
});

export class Invalid extends Schema.TaggedError<Invalid>()("TriggerInvalid", {
  message: Schema.String,
}) {}

/** A trigger of an enabled automation, as a kind that follows events sees it. */
export interface Armed {
  readonly automationId: string;
  readonly projectId: string;
  readonly trigger: Trigger;
}

/**
 * What an event on a code host was, so the thread that did it can be found in this machine's own
 * records. A kind gives it only for what the account it reads with did, or may have done.
 */
export const Trace = Schema.Struct({
  at: Schema.Number,
  url: Schema.optional(Schema.String),
  commit: Schema.optional(Schema.String),
  pullRequest: Schema.optional(
    Schema.Struct({ host: Schema.String, repository: Schema.String, number: Schema.Int }),
  ),
  /** It was done at that moment, so only a thread at work then can have done it. */
  act: Schema.Boolean,
});
export type Trace = typeof Trace.Type;

/** One firing of a trigger. */
export interface Firing {
  readonly automationId: string;
  readonly triggerId: string;
  /** Names the event, so the run's history says which one it was. */
  readonly eventKey?: string | undefined;
  /** What happened, in a few words for the run's history, such as "#154 labeled e2e". */
  readonly cause?: string | undefined;
  /**
   * Every event needs a run of its own: it waits while another run is going instead of being
   * skipped, and fires nothing once the automation has a run for its `eventKey`.
   */
  readonly each?: boolean | undefined;
  /** When it happened, for an event found only after nobody was watching; the grace period applies. */
  readonly missedAt?: number | undefined;
  /** When set, dispatch fires only if the automation's armed trigger still matches this exact trigger. */
  readonly expectedTrigger?: Trigger | undefined;
  /** Optional atomic verification run inside the engine's dispatch lock immediately before enqueuing. */
  readonly verifyDispatch?: (() => Effect.Effect<boolean>) | undefined;
  /**
   * What the trigger reports, such as a webhook's body. The run's prompt
   * carries it as data under the automation's own text, marked as not
   * instructions; a kind strips credentials from it before it fires.
   */
  readonly data?: Schema.Json | undefined;
  /**
   * The thread whose event this is. A thread a depth-1 run started, or one
   * descended from it, fires nothing; one a depth-0 run started fires a
   * depth-1 run.
   */
  readonly thread?: string | undefined;
  /** The threads `thread` descends from as a fork or a subagent, which it takes its depth from. */
  readonly ancestors?: ReadonlyArray<string> | undefined;
  /**
   * The thread was started by an agent, or by another extension's automation
   * or bot, through `threads.create`, which keeps no record of which one it
   * was: unless it or an ancestor is known, it fires nothing, since it may be
   * an automation's run's.
   */
  readonly startedByAgent?: boolean | undefined;
  /**
   * What to look for when the kind can't name the thread. The run waits until it is known; it
   * takes the thread's depth as `thread` would give it, and a stopped one says so in the history.
   */
  readonly trace?: Trace | undefined;
  /**
   * The access level of whoever caused this, for a kind anyone can cause a firing of. Below the
   * automation's access mode it fires nothing, so nobody starts work above their own level.
   */
  readonly level?: AccessLevel | undefined;
  /** The paired device below full access whose person caused this, so the run stays on this machine. */
  readonly askedFrom?: AskedFrom | undefined;
  /**
   * The depth of the automation run that caused this, as `RunDepth` gave it: a depth-0 run's
   * fires a depth-1 run, and a depth-1 run's fires nothing.
   */
  readonly runDepth?: number | undefined;
}

/**
 * The depth of the automation run whose command action is running on this fiber. The caller a
 * command sees names no run, so a command that fires triggers, as publishing an event does, reads
 * the depth here and gives it back as a firing's `runDepth`.
 */
export const RunDepth = Context.Reference<number | undefined>("automations/RunDepth", {
  defaultValue: () => undefined,
});

export interface Implementation {
  /** Whether its source has an account to read with. */
  readonly connected?: Effect.Effect<boolean>;
  /** Checks a trigger of this kind as it is saved, and gives it back as it is kept. */
  readonly check: (trigger: Trigger) => Effect.Effect<Trigger, Invalid>;
  /**
   * For a kind that comes due at times: when `trigger` is next due after
   * `after`, in milliseconds since the epoch, or null when never again.
   */
  readonly nextAfter?: (trigger: Trigger, after: number) => Effect.Effect<number | null>;
  /**
   * For a kind that fires when something happens: follows the armed triggers
   * of this kind, the current list first and then each change, and fires
   * them until the scope closes.
   */
  readonly follow?: (
    armed: Stream.Stream<ReadonlyArray<Armed>>,
    fire: (firing: Firing) => Effect.Effect<void>,
  ) => Effect.Effect<void, never, Scope.Scope>;
  /**
   * Optional live option resolver for `dynamicOptions` fields on this trigger
   * kind (for example GitHub repositories, Linear teams, or workspace projects).
   */
  readonly options?: (input: {
    readonly field: string;
    readonly query?: string | undefined;
    readonly values?: Readonly<Record<string, Schema.Json>> | undefined;
  }) => Effect.Effect<OptionsResult, Invalid>;
}

export const point = ExtensionPoint.make<Descriptor, Implementation>("automations/trigger");
