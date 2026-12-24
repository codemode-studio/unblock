import { AccessLevel } from "@unblock/contracts/caller";
import type * as StepServices from "@unblock/orchestration/workflows/stepServices";
import type * as Upstream from "@unblock/orchestration/workflows/workflow";
import type * as UpstreamAgent from "@unblock/orchestration/workflows/workflowAgent";
import { type Calls, ExtensionPoint } from "@unblock/sdk";
import * as Context from "effect/Context";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

/**
 * What the engine hands a run's body. Each primitive below reaches it, so a
 * space extension that defines a workflow loads none of the engine until a
 * run needs it.
 */
export class Primitives extends Context.Service<
  Primitives,
  {
    /** Refuses one more step past the run's cap. */
    readonly guard: Effect.Effect<void, never, Upstream.InRun>;
    readonly step: typeof Upstream.step;
    readonly sleep: typeof Upstream.sleep;
    readonly wait: typeof Upstream.wait;
    readonly title: typeof Upstream.title;
    readonly stop: typeof Upstream.stop;
    readonly skip: typeof Upstream.skip;
    readonly agent: typeof UpstreamAgent.agent;
    readonly ask: typeof UpstreamAgent.ask;
    readonly signal: typeof StepServices.signal;
    readonly store: typeof StepServices.store;
    /** Runs another extension's command at the workflow's access mode, never an admin one. */
    readonly call: (
      command: string,
      input: unknown,
    ) => Effect.Effect<unknown, Calls.CallsNotAllowed | Calls.CallFailed>;
  }
>()("unblock/workflows/Primitives") {}

/** What a workflow's body may use: the run it is in, and the engine's primitives. */
export type InRun = Upstream.InRun | Primitives;
/** What a step's code may use: the store and signals. */
export type InStep = StepServices.InStep | Primitives;

export type StepFailed = Upstream.StepFailed;
export type WorkflowStop = Upstream.WorkflowStop;
export type StepRetry = Upstream.StepRetry;
export type StepAttempt<A> = Upstream.StepAttempt<A>;
export type RunEnd = Upstream.RunEnd;
export type AgentOptions<A, I> = UpstreamAgent.AgentOptions<A, I>;
export type AgentThread = UpstreamAgent.AgentThread;
export type AskChoice = UpstreamAgent.AskChoice;

const withGuard = <A, E, R>(use: (primitives: Primitives["Service"]) => Effect.Effect<A, E, R>) =>
  Effect.flatMap(Primitives, (primitives) => Effect.andThen(primitives.guard, use(primitives)));

type StepOptions<A, I> = { readonly returns: Schema.Codec<A, I>; readonly retry?: StepRetry };

/** The most characters a run's input, a step's result, a signal's value or an answer may take as JSON. */
export const MAX_CHARS = 32_000;

export class TooLarge extends Schema.TaggedError<TooLarge>()("WorkflowValueTooLarge", {
  message: Schema.String,
}) {}

const capped = <A, I, E, R>(
  name: string,
  returns: Schema.Codec<A, I>,
  code: Effect.Effect<A, E, R>,
) =>
  Effect.flatMap(code, (value) =>
    Effect.flatMap(
      Effect.option(Schema.encodeUnknownEffect(Schema.toCodecJson(returns))(value)),
      (encoded) => {
        const size = encoded._tag === "Some" ? (JSON.stringify(encoded.value)?.length ?? 0) : 0;
        return size <= MAX_CHARS
          ? Effect.succeed(value)
          : Effect.fail(
              new TooLarge({
                message: `Step ${name}'s result is ${size} characters, and a step's result can be at most ${MAX_CHARS}. Write a larger result to a file and return its path.`,
              }),
            );
      },
    ),
  );

/**
 * Do something at least once per run; a finished step never runs again. Its
 * result, at most 32,000 characters as JSON, is stored, and a replay returns it.
 * A failure is retried by `retry`, then pauses the run at this step until
 * someone resumes it.
 */
export const step = Object.assign(
  <A, I, E>(name: string, options: StepOptions<A, I>, code: Effect.Effect<A, E, InStep>) =>
    withGuard((primitives) =>
      primitives.step(
        name,
        options,
        Effect.provideService(capped(name, options.returns, code), Primitives, primitives),
      ),
    ),
  {
    /** As `step`, but a failure left after the retries comes back as `failed` with the reason. */
    try: <A, I, E>(name: string, options: StepOptions<A, I>, code: Effect.Effect<A, E, InStep>) =>
      withGuard((primitives) =>
        primitives.step.try(
          name,
          options,
          Effect.provideService(capped(name, options.returns, code), Primitives, primitives),
        ),
      ),
  },
);

/** A sleep that survives a restart. */
export const sleep = (name: string, duration: Duration.Input) =>
  withGuard((primitives) => primitives.sleep(name, duration));

/**
 * Wait until something outside signals this wait (`workflows.signal`, or
 * `signal` from another run's step); `None` when the timeout passes first.
 */
export const wait = <A, I>(
  name: string,
  options: {
    readonly returns: Schema.Codec<A, I>;
    readonly timeout?: Duration.Input;
    readonly channel?: string;
  },
) => withGuard((primitives) => primitives.wait(name, options));

/** Name the run in lists. */
export const title = (value: string) =>
  Effect.flatMap(Primitives, (primitives) => primitives.title(value));

/**
 * An agent doing one job in a thread: it returns data checked against
 * `returns`, or its last message without one.
 */
export const agent = Object.assign(
  <A = string, I = string>(name: string, options: AgentOptions<A, I>) =>
    withGuard((primitives) => primitives.agent<A, I>(name, options)),
  {
    /** As `agent`, but a failure comes back as `failed` with the reason, and the run goes on. */
    try: <A = string, I = string>(name: string, options: AgentOptions<A, I>) =>
      withGuard((primitives) => primitives.agent.try<A, I>(name, options)),
  },
);

/** A question a person answers with one of `choices`; `None` when it times out. */
export const ask = <const Choices extends ReadonlyArray<string | AskChoice>>(
  name: string,
  options: Parameters<typeof UpstreamAgent.ask<Choices>>[1],
) => withGuard((primitives) => primitives.ask<Choices>(name, options));

/** End the run by the workflow's own decision, as `stopped`, which is not a failure. */
export const stop = (reason: string) =>
  Effect.flatMap(Primitives, (primitives) => primitives.stop(reason));

/** End the run because it was not this workflow's to do, as `skipped`. */
export const skip = (reason: string) =>
  Effect.flatMap(Primitives, (primitives) => primitives.skip(reason));

/**
 * Wake a run that waits: `{ runId, wait }` for one wait of one run,
 * `{ workflow, channel }` for whichever run of a workflow waits on a channel.
 * Inside `step` or `onEnd` only.
 */
export const signal = (...args: Parameters<typeof StepServices.signal>) =>
  Effect.flatMap(Primitives, (primitives) => primitives.signal(...args));

/**
 * Runs a command, such as `source-control.read`, as the run: at its
 * workflow's access mode, and never an admin command. Inside `step` or
 * `onEnd`: its answer changes over time.
 */
export const call = (command: string, input: unknown) =>
  Effect.flatMap(Primitives, (primitives) => primitives.call(command, input));

/**
 * State that outlives a run, shared by every workflow on this machine. Inside
 * `step` or `onEnd` only: what it returns changes over time.
 */
export const store = {
  entry: <A, I>(key: string, schema: Schema.Codec<A, I>) => {
    const entry = Effect.map(Primitives, (primitives) => primitives.store.entry(key, schema));
    return {
      key,
      get: Effect.flatMap(entry, (found) => found.get),
      set: (value: A) => Effect.flatMap(entry, (found) => found.set(value)),
      delete: Effect.flatMap(entry, (found) => found.delete),
      update: (
        change: Parameters<ReturnType<typeof StepServices.store.entry<A, I>>["update"]>[0],
      ) => Effect.flatMap(entry, (found) => found.update(change)),
    };
  },
  entries: <A, I>(prefix: string, schema: Schema.Codec<A, I>) =>
    Effect.flatMap(Primitives, (primitives) => primitives.store.entries(prefix, schema)),
  transaction: <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.flatMap(Primitives, (primitives) => primitives.store.transaction(effect)),
};

type UpstreamOptions<P, PI, A, AI, EndError> = Parameters<
  typeof Upstream.workflow<P, PI, A, AI, EndError>
>[1];

const Words = Schema.String.check(
  Schema.isTrimmed(),
  Schema.isMinLength(1),
  Schema.isMaxLength(120),
);

/** One step in plain words, by the name its primitive is given. */
export const StepOutline = Schema.Struct({
  name: Schema.String,
  kind: Schema.Literals(["step", "agent", "ask", "wait", "sleep"]),
  /** What it does, such as "Write the release notes". */
  title: Words,
  /** While it runs, such as "Writing the release notes". */
  doing: Schema.optional(Words),
  /** Once it is done, such as "Wrote the release notes". */
  done: Schema.optional(Words),
  /** What a question offers. */
  choices: Schema.optional(Schema.Array(Words)),
  /** The choice that ends the run. */
  stopsAt: Schema.optional(Words),
});
export type StepOutline = typeof StepOutline.Type;

const Outline = Schema.Array(StepOutline);

/** What `define` takes: upstream's options, an access mode, and no triggers. */
export interface Options<P, PI, A, AI, EndError> extends Omit<
  UpstreamOptions<P, PI, A, AI, EndError>,
  "triggers" | "onEnd"
> {
  /**
   * The most its commands and agents do: every command a step runs, and
   * every agent it starts, works at this level or below, and only a caller
   * with this level or more may start, signal, resume or cancel one. The
   * definition's own code runs in the kernel as the user.
   */
  readonly accessMode: AccessLevel;
  /** What people call it, such as "Ship a release". Its name in words when left out. */
  readonly title?: string;
  readonly description?: string;
  /** The project it works in: an id or a folder. */
  readonly project?: string;
  /** Its steps in plain words, in order, for the people who read it and follow its runs. */
  readonly outline?: ReadonlyArray<StepOutline>;
  /** Runs once when the run ends, however it ends, to give back what the run took. */
  readonly onEnd?: (payload: P, end: RunEnd) => Effect.Effect<unknown, EndError, InStep>;
}

/** A workflow as the extension that defines it lists it. */
export const Descriptor = Schema.Struct({
  name: Schema.String,
  version: Schema.Int,
  accessMode: AccessLevel,
  title: Schema.optional(Words),
  description: Schema.optional(Schema.String),
  project: Schema.optional(Schema.String),
  outline: Schema.optional(Outline),
  /** A paused run is resumed by itself after a rest (`resumeAfter`), not only by a person. */
  resumes: Schema.Boolean,
});
export type Descriptor = typeof Descriptor.Type;

export interface Engine {
  readonly workflow: typeof Upstream.workflow;
  /** The primitives of the run `runId`. */
  readonly primitives: (runId: string) => Primitives["Service"];
}

export interface Implementation {
  /** Upstream's definition, built once the engine is loaded. */
  readonly build: (engine: Engine) => Upstream.WorkflowDefinition;
}

export const point = ExtensionPoint.make<Descriptor, Implementation>("workflows/definition");

export class Invalid extends Schema.TaggedError<Invalid>()("WorkflowInvalid", {
  message: Schema.String,
}) {}

const NAME = /^[A-Za-z0-9_][\w.-]{0,99}$/;

const outlineProblem = (outline: ReadonlyArray<StepOutline>) => {
  const names = outline.map((each) => each.name);
  const twice = names.find((name, at) => names.indexOf(name) !== at);
  if (twice !== undefined) return `names step ${twice} twice`;
  const lost = outline.find(
    ({ choices, stopsAt }) => stopsAt !== undefined && !choices?.includes(stopsAt),
  );
  return lost === undefined
    ? undefined
    : `stops step ${lost.name} at "${lost.stopsAt}", which is not one of its choices`;
};

/**
 * Defines a workflow: a name, a version, an access mode and a body. A run keeps
 * the version it started with, so a change to the order of steps or the shape
 * of a stored result is a new version, kept beside the old one until its runs
 * end. Runs start from `workflows.start`, by a person, an agent or an
 * automation; a workflow has no triggers of its own.
 */
export const define = <P, PI, A = void, AI = void, EndError = never>(
  name: string,
  options: Options<P, PI, A, AI, EndError>,
  body: (
    payload: P,
    run: { readonly id: string },
  ) => Effect.Effect<A, StepFailed | WorkflowStop, InRun>,
) =>
  Effect.gen(function* () {
    if (!NAME.test(name)) {
      return yield* new Invalid({
        message: `A workflow's name is letters, digits, '_', '.' or '-', starting with a letter, digit or '_': "${name}" is not.`,
      });
    }
    if (!Number.isInteger(options.version) || options.version < 1) {
      return yield* new Invalid({
        message: `Workflow ${name}'s version is a whole number of 1 or more.`,
      });
    }
    if (!Schema.is(AccessLevel)(options.accessMode)) {
      return yield* new Invalid({
        message: `Workflow ${name} needs an accessMode: one of ${AccessLevel.literals.join(", ")}.`,
      });
    }
    if ("triggers" in options) {
      return yield* new Invalid({
        message: `Workflow ${name} has triggers. A workflow here starts from workflows.start: to start it on a schedule or an event, create an automation whose action runs it.`,
      });
    }
    const {
      accessMode,
      title: called,
      description,
      project,
      outline: steps,
      onEnd,
      ...upstream
    } = options;
    if (called !== undefined && !Schema.is(Words)(called)) {
      return yield* new Invalid({
        message: `Workflow ${name}'s title is 1 to 120 characters, without spaces around it.`,
      });
    }
    const outline =
      steps === undefined
        ? undefined
        : yield* Schema.decodeUnknownEffect(Outline)(steps).pipe(
            Effect.mapError(
              (error) =>
                new Invalid({
                  message: `Workflow ${name}'s outline does not fit: ${error.message}`,
                }),
            ),
          );
    const problem = outline === undefined ? undefined : outlineProblem(outline);
    if (problem !== undefined) {
      return yield* new Invalid({ message: `Workflow ${name}'s outline ${problem}.` });
    }
    yield* ExtensionPoint.contribute(point, {
      descriptor: {
        name,
        version: options.version,
        accessMode,
        ...(called === undefined ? {} : { title: called }),
        ...(description === undefined ? {} : { description }),
        ...(project === undefined ? {} : { project }),
        ...(outline === undefined ? {} : { outline }),
        resumes: (upstream.resumeAfter ?? []).length > 0,
      },
      implementation: {
        build: (engine) =>
          engine.workflow<P, PI, A, AI, EndError>(
            name,
            {
              ...upstream,
              resumeAfter: upstream.resumeAfter ?? [],
              ...(onEnd === undefined
                ? {}
                : {
                    onEnd: (payload, end) =>
                      Effect.provideService(
                        onEnd(payload, end),
                        Primitives,
                        engine.primitives(end.id),
                      ),
                  }),
            },
            (payload, run) =>
              Effect.provideService(body(payload, run), Primitives, engine.primitives(run.id)),
          ),
      },
    });
  });
