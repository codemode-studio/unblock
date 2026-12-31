import * as Schema from "effect/Schema";

export const Track = Schema.Literals(["stable", "nightly"]);
export type Track = typeof Track.Type;

const Release = Schema.Struct({
  version: Schema.String,
  tag: Schema.String,
  commit: Schema.String,
});

const Failure = Schema.Struct({
  version: Schema.String,
  commit: Schema.String,
  reason: Schema.String,
});

export const Shipped = Schema.Struct({ version: Schema.String, commit: Schema.String });

/** What one release changed, as its notes on GitHub say. */
const Note = Schema.Struct({
  version: Schema.String,
  releasedAt: Schema.optional(Schema.String),
  url: Schema.optional(Schema.String),
  /** What it has in all, such as "76 changes from 24 contributors". */
  stats: Schema.optional(Schema.String),
  items: Schema.Array(
    Schema.Struct({ label: Schema.optional(Schema.String), text: Schema.String }),
  ),
  footer: Schema.optional(Schema.String),
});

export const Checked = Schema.Struct({
  track: Track,
  current: Schema.Struct({ version: Schema.NullOr(Schema.String), commit: Schema.String }),
  available: Schema.NullOr(Release),
  prepared: Schema.Boolean,
  notes: Schema.optional(Schema.Array(Note)),
  olderReleases: Schema.optional(Schema.Int),
  error: Schema.optional(Schema.String),
  failed: Schema.optional(Failure),
});

const Step = Schema.Literals(["fetch", "checkout", "install", "build", "download", "unpack"]);

export const Progress = Schema.Struct({ step: Step, percent: Schema.optional(Schema.Int) });

export const State = Schema.Struct({
  phase: Schema.Literals(["unsupported", "idle", "checking", "preparing", "ready", "restarting"]),
  track: Track,
  reason: Schema.optional(Schema.String),
  /** The system package this copy came in, whose package manager updates it. */
  package: Schema.optional(Schema.String),
  current: Schema.optional(Checked.fields.current),
  available: Schema.optional(Release),
  /** Each release after the running one, newest first. */
  notes: Schema.optional(Schema.Array(Note)),
  /** How many more releases there are than `notes` has. */
  olderReleases: Schema.optional(Schema.Int),
  step: Schema.optional(Step),
  /** How much of the download arrived. */
  percent: Schema.optional(Schema.Int),
  /** While restarting: the windows open on this kernel close, and one opens again after it. */
  window: Schema.optional(Schema.Boolean),
  error: Schema.optional(Schema.String),
  failed: Schema.optional(Failure),
});
export type State = typeof State.Type;

/** What another machine's updater says, whichever version it runs. */
export const Theirs = Schema.Struct({
  phase: Schema.String,
  reason: Schema.optional(Schema.String),
  current: Schema.optional(Schema.Struct({ version: Schema.NullOr(Schema.String) })),
  available: Schema.optional(Schema.Struct({ version: Schema.String })),
  step: Schema.optional(Schema.String),
  percent: Schema.optional(Schema.Int),
  error: Schema.optional(Schema.String),
  failed: Schema.optional(Schema.Struct({ version: Schema.String, reason: Schema.String })),
});
export type Theirs = typeof Theirs.Type;

const Named = { name: Schema.String, label: Schema.String };

const RunMachine = Schema.Struct({
  ...Named,
  status: Schema.Literals(["downloading", "restarting", "done", "failed"]),
  startedAt: Schema.Int,
  percent: Schema.optional(Schema.Int),
  error: Schema.optional(Schema.String),
});
export type RunMachine = typeof RunMachine.Type;

export const Outcome = Schema.Struct({
  at: Schema.Int,
  /** The version this machine went to. */
  version: Schema.optional(Schema.String),
  updated: Schema.Array(Schema.String),
  failed: Schema.Array(Schema.Struct({ label: Schema.String, reason: Schema.String })),
});
export type Outcome = typeof Outcome.Type;

export const Everything = Schema.Struct({
  checking: Schema.Boolean,
  /** This machine's name. */
  here: Schema.String,
  /** The linked machines, each with the version it would go to or why it can't be updated from here. */
  machines: Schema.Array(
    Schema.Struct({
      ...Named,
      version: Schema.optional(Schema.String),
      skipped: Schema.optional(Schema.String),
    }),
  ),
  run: Schema.optional(
    Schema.Struct({
      active: Schema.Boolean,
      /** The version this machine goes to, last. */
      version: Schema.optional(Schema.String),
      restartAt: Schema.optional(Schema.Int),
      machines: Schema.Array(RunMachine),
    }),
  ),
  outcome: Schema.optional(Outcome),
});
export type Everything = typeof Everything.Type;
