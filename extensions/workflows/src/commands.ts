import { type AccessLevel, type Caller, mayGrant, rank } from "@unblock/contracts/caller";
import {
  WorkflowQuestion,
  WorkflowRun,
  WorkflowRunStatus,
  WorkflowStep,
} from "@unblock/orchestration-contracts";
import * as Workspaces from "@unblock/extension-threads/workspaces";
import { Command, ExtensionPoint, Stream } from "@unblock/sdk";
import * as Effect from "effect/Effect";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as EffectStream from "effect/Stream";

import * as Add from "./add.ts";
import * as Catalog from "./catalog.ts";
import * as Readable from "./readable.ts";
import type { Run } from "./reads.ts";
import type * as Runtime from "./runtime.ts";
import * as Workflow from "./workflow.ts";

const STEPS_LISTED = 100;
const RESULT_CHARS = 4_000;
const LISTED_CHARS = 1_000;
const TITLE_CHARS = 200;
const AT_CHARS = 120;
const RUNS_DEFAULT = 20;

const Definition = Schema.Struct({
  ...Workflow.Descriptor.fields,
  extensionId: Schema.String,
  error: Schema.optional(Schema.String),
});

const RunId = Schema.Struct({ runId: Schema.String });

const RunShown = Schema.Struct({
  ...WorkflowRun.fields,
  /** Whether the workflow gave the run its title; the engine's own is its name and key. */
  named: Schema.optional(Schema.Boolean),
  /** In words: the question it asks, the step it is on, or why it paused. */
  at: Schema.optional(Schema.String),
});

const List = Command.make("workflows.list", {
  title: "List workflows",
  description:
    "The workflows space extensions define, each with its version, access mode and steps, the guide to writing one, and whether the engine is running.",
  access: "read",
  expose: ["palette", "cli", "agent"],
  input: Schema.Struct({}),
  output: Schema.Struct({
    workflows: Schema.Array(Definition),
    /** The guide that says how to write one, when this installation has it. */
    guide: Schema.optional(Schema.String),
    engine: Schema.Literals(["unloaded", "idle", "running"]),
  }),
});

const Templates = Command.make("workflows.templates", {
  title: "List workflow templates",
  description:
    "The ready-made workflows workflows.add adds, each with what starts it, its steps, the level it works at and the models it takes.",
  access: "read",
  expose: ["palette", "cli", "agent"],
  input: Schema.Struct({}),
  output: Schema.Struct({ templates: Schema.Array(Catalog.Listed) }),
});

const Start = Command.make("workflows.start", {
  title: "Start a workflow run",
  description:
    "Starts a run of a workflow with its payload as input. A second start with the same key is the same run. Needs the workflow's accessMode or more.",
  access: "write",
  expose: ["palette", "cli", "agent"],
  acceptsAutomations: true,
  input: Schema.Struct({
    workflow: Schema.String,
    input: Schema.optional(Schema.Json),
    key: Schema.optional(
      Schema.String.annotate({ description: "Names the run, so a retried start is the same run." }),
    ),
    version: Schema.optional(Schema.Int),
  }),
  output: RunId,
});

const Get = Command.make("workflows.get", {
  title: "Read a workflow run",
  description: `A run with who started it, its steps (the last ${STEPS_LISTED}), what each produced and its open questions, each value cut at ${RESULT_CHARS} characters.`,
  access: "read",
  expose: ["palette", "cli", "agent"],
  input: Schema.Struct({
    runId: Schema.String,
    readable: Schema.optional(
      Schema.Boolean.annotate({
        description: "Titles and text to read, not raw values.",
      }),
    ),
  }),
  output: Schema.Struct({
    run: RunShown,
    steps: Schema.Array(Schema.Struct({ ...WorkflowStep.fields, ...Readable.Step })),
    stepsLeftOut: Schema.Int,
    questions: Schema.Array(Schema.Struct({ ...WorkflowQuestion.fields, ...Readable.Question })),
    startedBy: Schema.NullOr(
      Schema.Struct({ who: Schema.String, thread: Schema.optional(Schema.String) }),
    ),
  }),
});

const Runs = Command.make("workflows.runs", {
  title: "List workflow runs",
  description: "Runs, newest first: of one workflow, or with one status.",
  access: "read",
  expose: ["palette", "cli", "agent"],
  input: Schema.Struct({
    workflow: Schema.optional(Schema.String),
    status: Schema.optional(WorkflowRunStatus),
    limit: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 200 }))),
  }),
  output: Schema.Struct({ runs: Schema.Array(RunShown) }),
});

const Signal = Command.make("workflows.signal", {
  title: "Signal a workflow run",
  description:
    "Wakes a run's wait with a value: by runId and wait, or by workflow and channel. A signal before its wait opens is kept for it, but a question takes a kept signal only from a person. A question is answered with workflows.answer, by a person.",
  access: "write",
  expose: ["palette", "cli", "agent"],
  input: Schema.Struct({
    runId: Schema.optional(Schema.String),
    wait: Schema.optional(Schema.String),
    workflow: Schema.optional(Schema.String),
    channel: Schema.optional(Schema.String),
    value: Schema.Json,
    id: Schema.optional(
      Schema.String.annotate({ description: "Names the signal, so a retry wakes nothing twice." }),
    ),
  }),
  output: Schema.Struct({
    delivery: Schema.Literals(["delivered", "buffered", "already_delivered"]),
  }),
});

const Resume = Command.make("workflows.resume", {
  title: "Resume a paused workflow run",
  description: "Runs a paused run's failed step again, and goes on from there.",
  access: "write",
  expose: ["palette", "cli", "agent"],
  input: RunId,
  output: Schema.Struct({}),
});

const Cancel = Command.make("workflows.cancel", {
  title: "Cancel a workflow run",
  description:
    "Ends a run: its agents are stopped, its questions withdrawn, and its onEnd runs. A run that has ended is left alone.",
  access: "write",
  expose: ["palette", "cli", "agent"],
  input: Schema.Struct({ runId: Schema.String, reason: Schema.optional(Schema.String) }),
  output: Schema.Struct({}),
});

const Answer = Command.make("workflows.answer", {
  title: "Answer a workflow's question",
  description: "Answers the question a run asks with one of its choices. Only a person answers.",
  access: "write",
  expose: ["palette", "cli"],
  input: Schema.Struct({
    runId: Schema.String,
    name: Schema.String,
    choice: Schema.String,
    reason: Schema.optional(Schema.String),
  }),
  output: Schema.Struct({}),
});

const Item = Schema.Union([
  Schema.TaggedStruct("snapshot", {
    runs: Schema.Array(RunShown),
    questions: Schema.Array(WorkflowQuestion),
  }),
  Schema.TaggedStruct("run", { run: RunShown, questions: Schema.Array(WorkflowQuestion) }),
]);

const All = Stream.make("workflows.all", {
  title: "Follow workflow runs",
  description:
    "The latest runs, each workflow's last one and those that ask something among them, and the open questions, then each run again when it changes, with its open questions.",
  input: Schema.Struct({}),
  item: Item,
  access: "read",
});

const Waiting = Stream.make("workflows.waiting", {
  title: "Follow the questions that wait for an answer",
  description:
    "How many questions the runs of the defined workflows ask now, then again when that changes. Never loads the engine.",
  input: Schema.Struct({}),
  item: Schema.Struct({ count: Schema.Int }),
  access: "read",
});

const refuse = (reason: string) => Effect.fail(new Command.Failure({ reason }));
const explain = (error: { readonly message: string }) =>
  new Command.Failure({ reason: error.message });

const fromARun = (caller: Caller) => caller.extension === "workflows";

const handle = <Input, Output, R>(
  command: Command.Command<Input, Output>,
  handler: (input: Input, caller: Caller) => Effect.Effect<Output, Command.Failure, R>,
) =>
  Command.handle(command, (input: Input, caller) =>
    fromARun(caller)
      ? refuse(
          `A workflow's step cannot run ${command.id}: no workflows.* command is open to a run. To wake a waiting run, a step uses Workflow.signal.`,
        )
      : handler(input, caller),
  );

const isPerson = (caller: Caller) =>
  (caller.who ?? "person") === "person" && caller.thread === undefined;

const within = (caller: Caller, mode: AccessLevel, doing: string) =>
  mayGrant(caller, mode)
    ? Effect.void
    : refuse(`${doing} works at ${mode}, which needs that level; this caller has ${caller.level}.`);

const cut = (value: Schema.Json, most: number): Schema.Json => {
  const text = JSON.stringify(value);
  return text.length <= most
    ? value
    : `${text.slice(0, most)}… (cut: ${text.length} characters in all)`;
};

const cutText = (text: string | null, most: number) =>
  text === null || text.length <= most
    ? text
    : `${text.slice(0, most)}… (cut: ${text.length} characters in all)`;

type Definitions = ReadonlyArray<{ readonly descriptor: Workflow.Descriptor }>;

const present = (run: Run, defined: Definitions, most = RESULT_CHARS) => ({
  ...run,
  title: cutText(run.title, TITLE_CHARS) ?? "",
  detail: cutText(run.detail, most),
  result: run.result === null ? null : cut(run.result, most),
  retired:
    run.endedAt === null &&
    !defined.some(
      (each) => each.descriptor.name === run.workflow && each.descriptor.version === run.version,
    ),
});

const outlineOf = (run: WorkflowRun, defined: Definitions) =>
  defined.find(
    ({ descriptor }) => descriptor.name === run.workflow && descriptor.version === run.version,
  )?.descriptor.outline;

/** `present`, with where each run that goes on is, read for all of them at once. */
const located = Effect.fnUntraced(function* (
  runtime: Runtime.Runtime,
  runs: ReadonlyArray<Run>,
  defined: Definitions,
  most?: number,
) {
  const going = runs.filter((run) => run.endedAt === null).map((run) => run.runId);
  if (going.length === 0) return runs.map((run) => present(run, defined, most));
  const progress = yield* runtime.store.progress(going);
  const questions = yield* runtime.reads.questionsOf(going);
  return runs.map((run) => {
    const step = progress.get(run.runId)?.step;
    const asked = questions.find((question) => question.runId === run.runId);
    const why = run.detail?.slice(
      step && run.detail.startsWith(`${step.name}: `) ? step.name.length + 2 : 0,
    );
    const at =
      run.endedAt !== null
        ? null
        : run.status === "paused"
          ? why?.trim().split("\n")[0]
          : ((asked && Readable.titleOfQuestion(asked)) ??
            (step && Readable.titleOf(outlineOf(run, defined), step)));
    return {
      ...present(run, defined, most),
      ...(at ? { at: at.length > AT_CHARS ? `${at.slice(0, AT_CHARS)}…` : at } : {}),
    };
  });
});

const cutStep = (step: WorkflowStep) => ({
  ...step,
  detail: cutText(step.detail, RESULT_CHARS),
  said: cutText(step.said, RESULT_CHARS),
  result: step.result === null ? null : cut(step.result, RESULT_CHARS),
});

const cutQuestion = (question: WorkflowQuestion, most = RESULT_CHARS) => ({
  ...question,
  request: cut(question.request, most),
});

const tooLarge = (what: string, value: unknown) => {
  const size = JSON.stringify(value)?.length ?? 0;
  return size <= Workflow.MAX_CHARS
    ? Effect.void
    : refuse(
        `${what} is ${size} characters, and it can be at most ${Workflow.MAX_CHARS}. Write a larger value to a file and pass its path.`,
      );
};

const listed = (
  each: { readonly extensionId: string; readonly descriptor: Workflow.Descriptor },
  built: ReadonlyArray<Runtime.Built>,
) => {
  const match = built.find(
    (one) =>
      one.descriptor.name === each.descriptor.name &&
      one.descriptor.version === each.descriptor.version,
  );
  return {
    ...each.descriptor,
    title: each.descriptor.title ?? Readable.words(each.descriptor.name),
    extensionId: each.extensionId,
    ...(match !== undefined && "error" in match ? { error: match.error } : {}),
  };
};

export interface Options {
  readonly runtime: Effect.Effect<Runtime.Runtime>;
  readonly loaded: () => Runtime.Runtime | undefined;
  readonly whenLoaded: Effect.Effect<Runtime.Runtime>;
  /** The run while it can still take a step's answer, a paused one too, read without the engine. */
  readonly openRun: (
    runId: string,
  ) => Effect.Effect<{ readonly workflow: string; readonly version: number } | undefined, unknown>;
  readonly anyRuns: Effect.Effect<boolean>;
  readonly definitions: Effect.Effect<
    ReadonlyArray<{ readonly extensionId: string; readonly descriptor: Workflow.Descriptor }>
  >;
  readonly maxRunning: Effect.Effect<number>;
  readonly add: Effect.Success<ReturnType<typeof Add.make>>;
  readonly guide: string | undefined;
  /** The open questions of runs of the defined workflows, read without the engine's modules. */
  readonly waiting: EffectStream.Stream<number>;
}

export const register = Effect.fnUntraced(function* (options: Options) {
  const starting = yield* Semaphore.make(1);
  const descriptorOf = (workflow: string, version: number) =>
    Effect.map(options.definitions, (all) =>
      all.find((each) => each.descriptor.name === workflow && each.descriptor.version === version),
    );

  const runOf = (runtime: Runtime.Runtime, runId: string) =>
    Effect.gen(function* () {
      const row = yield* runtime.store.run(runId);
      if (row === undefined) return yield* refuse(`There is no workflow run ${runId}.`);
      const found = yield* descriptorOf(row.workflow, Number(row.version));
      return {
        row,
        accessMode: found?.descriptor.accessMode ?? ("full-access" as const),
      };
    });

  yield* ExtensionPoint.contribute(Workspaces.runs, {
    descriptor: { title: "Workflows" },
    implementation: {
      levelOf: (runId) =>
        Effect.gen(function* () {
          const run = yield* options.openRun(runId);
          if (run === undefined) return undefined;
          const found = yield* descriptorOf(run.workflow, run.version);
          return found?.descriptor.accessMode ?? ("full-access" as const);
        }).pipe(Effect.orElseSucceed(() => "full-access" as const)),
    },
  });

  const allowed = (caller: Caller, runId: string, doing: string) =>
    Effect.gen(function* () {
      const runtime = yield* options.runtime;
      const { row, accessMode } = yield* runOf(runtime, runId);
      yield* within(caller, accessMode, `${doing} run ${runId} of ${row.workflow}, which`);
      return runtime;
    });

  yield* handle(List, () =>
    Effect.gen(function* () {
      const defined = yield* options.definitions;
      const runtime = options.loaded();
      const built = runtime?.built() ?? [];
      return {
        workflows: defined.map((each) => listed(each, built)),
        ...(options.guide === undefined ? {} : { guide: options.guide }),
        engine:
          runtime === undefined
            ? ("unloaded" as const)
            : runtime.running()
              ? ("running" as const)
              : ("idle" as const),
      };
    }),
  );

  yield* handle(Templates, () =>
    Effect.map(Effect.promise(Catalog.list), (templates) => ({ templates })),
  );

  yield* handle(Add.Add, options.add);

  yield* handle(Start, (input, caller) =>
    Effect.gen(function* () {
      const authorized = Effect.gen(function* () {
        const defined = (yield* options.definitions).filter(
          (each) =>
            each.descriptor.name === input.workflow &&
            (input.version === undefined || each.descriptor.version === input.version),
        );
        const found = defined.toSorted((a, b) => b.descriptor.version - a.descriptor.version)[0];
        if (found === undefined) {
          return yield* refuse(
            `No workflow ${input.workflow}${input.version === undefined ? "" : ` at version ${input.version}`} is defined. workflows.list lists them.`,
          );
        }
        yield* within(caller, found.descriptor.accessMode, `Workflow ${input.workflow}`);
        return found;
      });
      yield* authorized;
      yield* tooLarge("The run's input", input.input ?? {});
      const runtime = yield* options.runtime;
      const newest = yield* authorized;
      const key = input.key ?? crypto.randomUUID();
      return yield* starting.withPermit(
        Effect.gen(function* () {
          const most = yield* options.maxRunning;
          const running = yield* runtime.inFlight;
          if (running >= most) {
            return yield* refuse(
              `${running} workflow runs are going on, the most workflows.maxRunning allows. Wait for one to end, or cancel one.`,
            );
          }
          yield* runtime.startedBy(input.workflow, key, {
            who: caller.who ?? "person",
            ...(caller.thread === undefined ? {} : { thread: caller.thread }),
          });
          return yield* runtime
            .withEngine(
              (workflows) =>
                workflows.start(input.workflow, input.input ?? {}, {
                  idempotencyKey: key,
                  version: newest.descriptor.version,
                }),
              newest.descriptor,
            )
            .pipe(
              Effect.mapError((error) =>
                error._tag === "EngineRestarted"
                  ? new Command.Failure({
                      reason: `The workflow engine restarted while this run started. Start it again with key "${key}": that key names this run, so it is not started twice.`,
                    })
                  : explain(error),
              ),
            );
        }),
      );
    }),
  );

  yield* handle(Get, ({ runId, readable }) =>
    Effect.gen(function* () {
      const defined = yield* options.definitions;
      if (options.loaded() === undefined && !(yield* options.anyRuns)) {
        return yield* refuse(`There is no workflow run ${runId}.`);
      }
      const runtime = yield* options.runtime;
      const found = yield* runtime.reads.get(runId);
      if (found === undefined) return yield* refuse(`There is no workflow run ${runId}.`);
      const last = found.steps.slice(-STEPS_LISTED);
      const [run = present(found.run, defined)] = yield* located(runtime, [found.run], defined);
      const outline = outlineOf(found.run, defined);
      const reading = readable ? last.map((step) => Readable.step(outline, step)) : undefined;
      const before =
        reading?.findLast((step) => step.status === "completed" && step.text !== null)?.text ??
        null;
      const steps = reading ?? last.map(cutStep);
      return {
        run: readable ? { ...run, result: null } : run,
        steps,
        stepsLeftOut: found.steps.length - steps.length,
        questions: found.questions.map((question) =>
          readable ? Readable.question(question, before) : cutQuestion(question),
        ),
        startedBy: yield* runtime.starterOf(runId),
      };
    }),
  );

  yield* handle(Runs, ({ workflow, status, limit }) =>
    Effect.gen(function* () {
      const defined = yield* options.definitions;
      if (options.loaded() === undefined && !(yield* options.anyRuns)) return { runs: [] };
      const runtime = yield* options.runtime;
      const runs = yield* runtime.reads.list({ workflow, status, limit: limit ?? RUNS_DEFAULT });
      return { runs: yield* located(runtime, runs, defined, LISTED_CHARS) };
    }),
  );

  yield* handle(Signal, (input, caller) =>
    Effect.gen(function* () {
      yield* tooLarge("The signal's value", input.value);
      const runtime = yield* options.runtime;
      let address:
        | { readonly runId: string; readonly wait: string }
        | { readonly workflow: string; readonly channel: string };
      if (input.runId !== undefined && input.wait !== undefined) {
        yield* allowed(caller, input.runId, "Signalling");
        const wait = yield* runtime.store.waitAt({ runId: input.runId, wait: input.wait });
        if (wait !== undefined && wait.request_json !== null) {
          return yield* refuse(
            `${input.wait} is a question for a person: answer it with workflows.answer.`,
          );
        }
        address = { runId: input.runId, wait: input.wait };
      } else if (input.workflow !== undefined && input.channel !== undefined) {
        const defined = (yield* options.definitions).filter(
          (each) => each.descriptor.name === input.workflow,
        );
        const most = defined.reduce<AccessLevel>(
          (high, each) =>
            rank(each.descriptor.accessMode) > rank(high) ? each.descriptor.accessMode : high,
          defined.length === 0 ? "full-access" : "read-only",
        );
        yield* within(caller, most, `Signalling workflow ${input.workflow}, which`);
        address = { workflow: input.workflow, channel: input.channel };
      } else {
        return yield* refuse("A signal names runId and wait, or workflow and channel.");
      }
      const delivery = yield* runtime
        .withEngine((workflows) =>
          workflows.signal(address, input.value, {
            id: input.id ?? crypto.randomUUID(),
            ...(isPerson(caller) ? { answeredBy: "person" } : {}),
          }),
        )
        .pipe(Effect.mapError(explain));
      return { delivery };
    }),
  );

  yield* handle(Resume, ({ runId }, caller) =>
    Effect.gen(function* () {
      const runtime = yield* allowed(caller, runId, "Resuming");
      yield* runtime
        .withEngine((workflows) => workflows.resume(runId))
        .pipe(Effect.mapError(explain));
      return {};
    }),
  );

  yield* handle(Cancel, ({ runId, reason }, caller) =>
    Effect.gen(function* () {
      const runtime = yield* allowed(caller, runId, "Cancelling");
      yield* runtime
        .withEngine((workflows) => workflows.cancel(runId, reason))
        .pipe(Effect.mapError(explain));
      return {};
    }),
  );

  yield* handle(Answer, ({ runId, name, choice, reason }, caller) =>
    Effect.gen(function* () {
      if (!isPerson(caller)) {
        return yield* refuse("Only a person answers a workflow's question, as an approval is.");
      }
      yield* tooLarge("The answer", { choice, reason });
      const runtime = yield* allowed(caller, runId, "Answering");
      yield* runtime
        .withEngine((workflows) =>
          workflows.answer(
            runId,
            name,
            reason === undefined ? { choice } : { choice, reason },
            Effect.succeed({ label: "person" }),
          ),
        )
        .pipe(Effect.mapError(explain));
      return {};
    }),
  );

  const follow = (runtime: Runtime.Runtime) =>
    EffectStream.unwrap(
      Effect.gen(function* () {
        const changes = yield* PubSub.subscribe(runtime.store.changes);
        const defined = yield* options.definitions;
        const latest = yield* runtime.reads.list({ limit: 50 });
        const names = new Set(defined.map((each) => each.descriptor.name));
        for (const run of latest) names.delete(run.workflow);
        const older = yield* Effect.forEach(names, (workflow) =>
          runtime.reads.list({ workflow, limit: 1 }),
        );
        const questions = yield* runtime.reads.questions;
        const known = new Set([...latest, ...older.flat()].map((run) => run.runId));
        const asking = yield* Effect.forEach(
          [...new Set(questions.map((question) => question.runId))].filter((id) => !known.has(id)),
          (id) => runtime.reads.get(id),
        );
        const listedRuns = [
          ...latest,
          ...older.flat(),
          ...asking.flatMap((found) => (found === undefined ? [] : [found.run])),
        ];
        const snapshot: typeof Item.Type = {
          _tag: "snapshot",
          runs: yield* located(runtime, listedRuns, defined, LISTED_CHARS),
          questions: questions.map((question) => cutQuestion(question, LISTED_CHARS)),
        };
        const updates = EffectStream.fromSubscription(changes).pipe(
          EffectStream.mapEffect((runId) =>
            Effect.gen(function* () {
              const found = yield* runtime.reads.get(runId);
              if (found === undefined) return [];
              const [run] = yield* located(
                runtime,
                [found.run],
                yield* options.definitions,
                LISTED_CHARS,
              );
              if (run === undefined) return [];
              return [
                {
                  _tag: "run" as const,
                  run,
                  questions: found.questions.map((question) => cutQuestion(question, LISTED_CHARS)),
                },
              ];
            }),
          ),
          EffectStream.flatMap((items) => EffectStream.fromIterable(items)),
        );
        return EffectStream.concat(EffectStream.make(snapshot), updates);
      }),
    );

  yield* Stream.handle(Waiting, () =>
    EffectStream.unwrap(
      Effect.sync(() => {
        let sequence = 0;
        return options.waiting.pipe(
          EffectStream.map((count) => ({ sequence: ++sequence, item: { count } })),
        );
      }),
    ),
  );

  yield* Stream.handle(All, () =>
    EffectStream.unwrap(
      Effect.gen(function* () {
        let sequence = 0;
        const unloaded = options.loaded() === undefined && !(yield* options.anyRuns);
        const items: EffectStream.Stream<typeof Item.Type> = unloaded
          ? EffectStream.concat(
              EffectStream.make({ _tag: "snapshot" as const, runs: [], questions: [] }),
              EffectStream.unwrap(Effect.map(options.whenLoaded, follow)),
            )
          : follow(yield* options.runtime);
        return items.pipe(EffectStream.map((item) => ({ sequence: ++sequence, item })));
      }),
    ),
  );
});
