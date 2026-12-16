import * as ProjectionMaintenance from "@unblock/orchestration/orchestration/ProjectionMaintenance";
import * as ServerConfig from "@unblock/orchestration/config";
import * as StorageMaintenance from "@unblock/orchestration/host/storage-maintenance";
import { Command, Extensions, Setting } from "@unblock/sdk";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

/** The first automatic pass waits this long after the kernel has loaded its extensions. */
export const FIRST_PASS_AFTER = Duration.minutes(10);
export const PASS_EVERY = Duration.hours(1);

export const PruneEventHistory = Setting.make("threads.pruneEventHistory", {
  title: "Prune threads' event history",
  description:
    "Each cleanup also deletes stored events over a day old, live threads' too: conversations stay, but a client resuming from before then gets a fresh snapshot and the events can no longer rebuild a conversation. The cleanup's 20-thread limit and its wait before retrying a failed purge do not apply to it.",
  schema: Schema.Boolean,
  default: false,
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

const Bytes = Schema.Number;

const Storage = Command.make("threads.storage", {
  title: "Show what threads' storage holds",
  description:
    "What threads keep on disk, what threads.cleanup would remove and what it keeps because a live thread still reads it.",
  access: "admin",
  expose: ["palette", "cli"],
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
    "Runs the hourly cleanup now: purges deleted threads, removes attachment files no thread reaches and frees disk, and prunes event history if threads.pruneEventHistory is on. finished false: more is left.",
  access: "admin",
  expose: ["palette", "cli"],
  input: Schema.Struct({}),
  output: Cleaned,
});

const describe = (cleaned: StorageMaintenance.Cleaned) =>
  `Storage cleanup took ${cleaned.milliseconds} ms: purged ${cleaned.purgedThreads} deleted threads (${cleaned.purgedRows} rows), pruned ${cleaned.prunedEvents} events, removed ${cleaned.removedFiles} attachment files (${cleaned.removedBytes} bytes), gave back ${cleaned.reclaimedBytes} bytes${cleaned.finished ? "" : "; more is left for the next pass"}`;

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
  const settings = yield* Setting.Settings;
  const { started } = yield* Extensions.Extensions;
  const config = yield* ServerConfig.ServerConfig;
  const storage = yield* StorageMaintenance.make({
    root: config.baseDir,
    databasePath: config.dbPath,
    attachmentsDir: config.attachmentsDir,
  }).pipe(Effect.provide(ProjectionMaintenance.layer));
  const onePassAtATime = yield* Semaphore.make(1);
  const pruneEventHistory = Setting.get(PruneEventHistory).pipe(
    Effect.provideService(Setting.Settings, settings),
    Effect.orElseSucceed(() => false),
  );
  const pass = (backOff: boolean) =>
    Effect.gen(function* () {
      return yield* storage.clean({ pruneEventHistory: yield* pruneEventHistory, backOff });
    }).pipe(onePassAtATime.withPermits(1));
  yield* Command.handle(Storage, () =>
    Effect.gen(function* () {
      const report = yield* storage.report;
      const pruned = yield* pruneEventHistory;
      return {
        ...report,
        cleanup: { ...report.cleanup, eventHistory: pruned ? "pruned after a day" : "kept" },
      } as const;
    }).pipe(Effect.mapError(failed)),
  );
  yield* Command.handle(Cleanup, () =>
    pass(false).pipe(
      Effect.tap((cleaned) => Effect.logInfo(describe(cleaned))),
      Effect.mapError(failed),
    ),
  );
  yield* schedule({
    started,
    first: FIRST_PASS_AFTER,
    every: PASS_EVERY,
    pass: Effect.flatMap(pass(true), (cleaned) => Effect.logInfo(describe(cleaned))),
  }).pipe(Effect.forkScoped);
});
