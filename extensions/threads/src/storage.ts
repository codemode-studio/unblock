import * as ProjectionMaintenance from "@unblock/orchestration/orchestration/ProjectionMaintenance";
import * as ServerConfig from "@unblock/orchestration/config";
import * as StorageMaintenance from "@unblock/orchestration/host/storage-maintenance";
import { Command, Extensions, Setting } from "@unblock/sdk";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

/** The first automatic pass waits this long after the kernel has loaded its extensions. */
export const FIRST_PASS_AFTER = Duration.minutes(10);
export const PASS_EVERY = Duration.hours(1);
const HISTORY_FIRST_AFTER = Duration.minutes(15);
const HISTORY_EVERY = Duration.hours(6);
/** How long a cleanup someone asked for waits for the history's before leaving it to finish alone. */
const HISTORY_WAIT = Duration.seconds(20);

export const PruneEventHistory = Setting.make("threads.pruneEventHistory", {
  title: "Prune threads' event history",
  description:
    "Deletes stored events over a day old in the background, live threads' too: conversations stay, but a client resuming from before then gets a fresh snapshot and the events can no longer rebuild a conversation. Turning it off stops a run at work.",
  schema: Schema.Boolean,
  default: true,
  ui: {
    page: "threads",
    sectionKey: "section.lifecycle",
    sectionOrder: 30,
    order: 30,
    scopes: ["user", "machine"],
    labelKey: "setting.pruneEventHistory.label",
    hintKey: "setting.pruneEventHistory.hint",
    control: "switch",
  },
});

export const DeleteOldToolCalls = Setting.make("threads.deleteOldToolCalls", {
  title: "Delete threads' old tool calls",
  description:
    "Deletes tool calls and reasoning for good once a subagent is idle for 2 days or another thread for 30, and shortens long tool input and output from before a compaction after 2 days. Messages, answers, failed steps, side chats and what a live fork still shows stay. Runs only while the threads database holds over 1 GiB. Turning it off stops a run at work.",
  schema: Schema.Boolean,
  default: false,
  ui: {
    page: "threads",
    sectionKey: "section.lifecycle",
    sectionOrder: 30,
    order: 40,
    scopes: ["user", "machine"],
    labelKey: "setting.deleteOldToolCalls.label",
    hintKey: "setting.deleteOldToolCalls.hint",
    control: "switch",
  },
});

const Bytes = Schema.Number;

const Storage = Command.make("threads.storage", {
  title: "Show what threads' storage holds",
  description:
    "What threads keep on disk, what threads.cleanup would remove and what it keeps because a live thread still reads it.",
  access: "admin",
  expose: ["cli"],
  input: Schema.Struct({}),
  output: Schema.Struct({
    database: Schema.Struct({
      bytes: Bytes,
      walBytes: Bytes,
      conversationBytes: Bytes,
      eventHistoryBytes: Bytes,
      searchIndexBytes: Bytes,
      bookkeepingBytes: Bytes,
      freeBytes: Bytes,
    }),
    attachments: Schema.Struct({ files: Schema.Number, bytes: Bytes }),
    handoffBytes: Bytes,
    worktrees: Schema.Number,
    cleanup: Schema.Struct({
      threadsToPurge: Schema.Number,
      threadsKept: Schema.Number,
      orphanedFiles: Schema.Number,
      orphanedBytes: Bytes,
      reclaimableBytes: Bytes,
      eventHistory: Schema.Literals(["kept", "pruned after a day"]),
    }),
  }),
});

const Cleaned = Schema.Struct({
  purgedThreads: Schema.Number,
  purgedRows: Schema.Number,
  prunedEvents: Schema.Number,
  deletedToolCalls: Schema.Number,
  removedFiles: Schema.Number,
  removedBytes: Bytes,
  reclaimedBytes: Bytes,
  milliseconds: Schema.Number,
  finished: Schema.Boolean,
  failures: Schema.Array(Schema.String),
});

const Cleanup = Command.make("threads.cleanup", {
  title: "Clean up threads' storage now",
  description:
    "Runs the cleanup now: purges deleted threads, removes attachment files no thread reaches, frees disk, and clears what threads.pruneEventHistory and threads.deleteOldToolCalls allow. finished false: more is left or still being cleared.",
  access: "admin",
  expose: ["palette", "cli"],
  input: Schema.Struct({}),
  output: Cleaned,
});

const describe = (cleaned: StorageMaintenance.Cleaned) =>
  `Storage cleanup took ${cleaned.milliseconds} ms: purged ${cleaned.purgedThreads} deleted threads (${cleaned.purgedRows} rows), removed ${cleaned.removedFiles} attachment files (${cleaned.removedBytes} bytes), gave back ${cleaned.reclaimedBytes} bytes${cleaned.finished ? "" : "; more is left for the next pass"}`;

/** Runs `work` while `isOn` holds, and stops it as soon as a change turns that off. */
export const whileOn = <A, E, R, R2, E3, R3>(options: {
  readonly isOn: Effect.Effect<boolean, never, R2>;
  readonly changes: Stream.Stream<unknown, E3, R3>;
  readonly work: Effect.Effect<A, E, R>;
  readonly otherwise: A;
}) =>
  Effect.flatMap(options.isOn, (on) =>
    on
      ? options.work.pipe(
          Effect.raceFirst(
            options.changes.pipe(
              Stream.mapEffect(() => options.isOn),
              Stream.filter((still) => !still),
              Stream.catchCause(() => Stream.empty),
              Stream.concat(Stream.never),
              Stream.runHead,
              Effect.as(options.otherwise),
            ),
          ),
        )
      : Effect.succeed(options.otherwise),
  );

const failed = (cause: { readonly message: string }) =>
  new Command.Failure({ reason: `The storage cleanup failed: ${cause.message}` });

/** Runs `pass` once `started` succeeds and `first` has passed, then every `every`, until the scope closes. */
export const schedule = <E, R>(options: {
  readonly started: Effect.Effect<void>;
  readonly first: Duration.Duration;
  readonly every: Duration.Duration;
  readonly pass: Effect.Effect<void, E, R>;
}) =>
  options.started.pipe(
    Effect.andThen(Effect.sleep(options.first)),
    Effect.andThen(
      Effect.forever(
        options.pass.pipe(
          Effect.catchCause((cause) => Effect.logWarning("Storage cleanup failed", cause)),
          Effect.andThen(Effect.sleep(options.every)),
        ),
      ),
    ),
  );

export const register = Effect.gen(function* () {
  yield* Setting.declare(PruneEventHistory);
  yield* Setting.declare(DeleteOldToolCalls);
  const settings = yield* Setting.Settings;
  const { started } = yield* Extensions.Extensions;
  const config = yield* ServerConfig.ServerConfig;
  const storage = yield* StorageMaintenance.make({
    root: config.baseDir,
    databasePath: config.dbPath,
    attachmentsDir: config.attachmentsDir,
  }).pipe(Effect.provide(ProjectionMaintenance.layer));
  const onePassAtATime = yield* Semaphore.make(1);
  const scope = yield* Effect.scope;
  const isOn = (setting: typeof PruneEventHistory) =>
    Setting.get(setting).pipe(
      Effect.provideService(Setting.Settings, settings),
      Effect.orElseSucceed(() => false),
    );
  const pass = (backOff: boolean) => storage.clean({ backOff }).pipe(onePassAtATime.withPermits(1));

  const clearHistory = Effect.gen(function* () {
    const changes = settings.changes(undefined);
    const events = yield* whileOn({
      isOn: isOn(PruneEventHistory),
      changes,
      work: storage.pruneEvents,
      otherwise: { prunedEvents: 0, purgedRows: 0 },
    });
    const steps = yield* whileOn({
      isOn: isOn(DeleteOldToolCalls),
      changes,
      work: storage.pruneSteps,
      otherwise: StorageMaintenance.NO_STEPS_PRUNED,
    });
    const reclaimedBytes = yield* storage.reclaimBacklog;
    if (events.prunedEvents + steps.deletedSteps + steps.trimmedSteps + reclaimedBytes > 0) {
      yield* Effect.logInfo(
        `Cleared threads' history: ${events.prunedEvents} events, ${steps.deletedSteps} tool calls deleted and ${steps.trimmedSteps} shortened, gave back ${reclaimedBytes} bytes`,
      );
    }
    return { ...events, ...steps, reclaimedBytes };
  });
  let clearing:
    | Fiber.Fiber<Effect.Success<typeof clearHistory>, Effect.Error<typeof clearHistory>>
    | undefined;
  /** The run at work, or a new one; it goes on when whoever waits for it stops. */
  const historyRun = Effect.suspend(() =>
    clearing !== undefined && clearing.pollUnsafe() === undefined
      ? Effect.succeed(clearing)
      : Effect.tap(Effect.forkIn(clearHistory, scope), (fiber) =>
          Effect.sync(() => {
            clearing = fiber;
          }),
        ),
  );

  yield* Command.handle(Storage, () =>
    Effect.gen(function* () {
      const report = yield* storage.report;
      const pruned = yield* isOn(PruneEventHistory);
      return {
        ...report,
        cleanup: { ...report.cleanup, eventHistory: pruned ? "pruned after a day" : "kept" },
      } as const;
    }).pipe(Effect.mapError(failed)),
  );
  yield* Command.handle(Cleanup, () =>
    Effect.gen(function* () {
      const cleaned = yield* pass(false);
      yield* Effect.logInfo(describe(cleaned));
      const history = yield* historyRun.pipe(
        Effect.flatMap(Fiber.join),
        Effect.timeoutOption(HISTORY_WAIT),
        Effect.result,
      );
      const cleared = Result.isSuccess(history)
        ? Option.getOrUndefined(history.success)
        : undefined;
      return {
        ...cleaned,
        purgedRows: cleaned.purgedRows + (cleared?.purgedRows ?? 0),
        prunedEvents: cleared?.prunedEvents ?? 0,
        deletedToolCalls: cleared?.deletedSteps ?? 0,
        reclaimedBytes: cleaned.reclaimedBytes + (cleared?.reclaimedBytes ?? 0),
        finished: cleaned.finished && cleared !== undefined,
        failures: Result.isFailure(history)
          ? [...cleaned.failures, `event history: ${history.failure.message}`]
          : cleaned.failures,
      };
    }).pipe(Effect.mapError(failed)),
  );
  yield* schedule({
    started,
    first: FIRST_PASS_AFTER,
    every: PASS_EVERY,
    pass: Effect.flatMap(pass(true), (cleaned) => Effect.logInfo(describe(cleaned))),
  }).pipe(Effect.forkScoped);
  yield* schedule({
    started,
    first: HISTORY_FIRST_AFTER,
    every: HISTORY_EVERY,
    pass: Effect.flatMap(historyRun, Fiber.join),
  }).pipe(Effect.forkScoped);
});
