import * as NodePath from "node:path";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { type AccessLevel, AskedFrom } from "@unblock/contracts/caller";
import Migration110 from "@unblock/orchestration/persistence/Migrations/110_Workflows";
import Migration113 from "@unblock/orchestration/persistence/Migrations/113_WorkflowSkippedRuns";
import Migration114 from "@unblock/orchestration/persistence/Migrations/114_WorkflowRunIndexes";
import Migration115 from "@unblock/orchestration/persistence/Migrations/115_WorkflowRunTags";
import Migration117 from "@unblock/orchestration/persistence/Migrations/117_WorkflowMailSender";
import Migration118 from "@unblock/orchestration/persistence/Migrations/118_WorkflowPools";
import Migration119 from "@unblock/orchestration/persistence/Migrations/119_WorkflowRunSubject";
import Migration122 from "@unblock/orchestration/persistence/Migrations/122_WorkflowOpenedRunReceipts";
import Migration123 from "@unblock/orchestration/persistence/Migrations/123_WorkflowRunTagIndex";
import Migration125 from "@unblock/orchestration/persistence/Migrations/125_WorkflowRunReferenceLookup";
import Migration131 from "@unblock/orchestration/persistence/Migrations/131_WorkflowRunResultPreviews";
import * as StepServices from "@unblock/orchestration/workflows/stepServices";
import * as Upstream from "@unblock/orchestration/workflows/workflow";
import * as UpstreamAgent from "@unblock/orchestration/workflows/workflowAgent";
import { WorkflowAgents } from "@unblock/orchestration/workflows/WorkflowAgents";
import * as WorkflowEngine from "@unblock/orchestration/workflows/WorkflowEngine";
import * as Workflows from "@unblock/orchestration/workflows/Workflows";
import * as WorkflowStore from "@unblock/orchestration/workflows/WorkflowStore";
import * as NodeSqliteClient from "@unblock/orchestration-shared/nodeSqliteClient";
import { Calls, Machine } from "@unblock/sdk";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Latch from "effect/Latch";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as References from "effect/References";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Migrator from "effect/sql/Migrator";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import * as Agents from "./agents.ts";
import * as Readable from "./readable.ts";
import * as Reads from "./reads.ts";
import * as Workflow from "./workflow.ts";

export interface Defined {
  readonly descriptor: Workflow.Descriptor;
  readonly implementation: Workflow.Implementation;
}

const migrations = Migrator.fromRecord({
  "110_Workflows": Migration110,
  "113_WorkflowSkippedRuns": Migration113,
  "114_WorkflowRunIndexes": Migration114,
  "115_WorkflowRunTags": Migration115,
  "117_WorkflowMailSender": Migration117,
  "118_WorkflowPools": Migration118,
  "119_WorkflowRunSubject": Migration119,
  "122_WorkflowOpenedRunReceipts": Migration122,
  "123_WorkflowRunTagIndex": Migration123,
  "125_WorkflowRunReferenceLookup": Migration125,
  "131_WorkflowRunResultPreviews": Migration131,
  "900_UnblockAgentSteps": Agents.migration,
  "901_UnblockRunStarters": Effect.flatMap(
    SqlClient.SqlClient,
    (sql) => sql`
      CREATE TABLE IF NOT EXISTS workflow_run_starters (
        run_id TEXT PRIMARY KEY,
        who TEXT NOT NULL,
        thread TEXT
      )
    `,
  ),
  "902_UnblockAgentStepRestarts": Agents.restartMigration,
  "903_UnblockStartKeys": Effect.flatMap(SqlClient.SqlClient, (sql) =>
    Effect.andThen(
      sql`DROP TABLE workflow_run_starters`,
      sql`
        CREATE TABLE workflow_start_keys (
          workflow TEXT NOT NULL,
          key TEXT NOT NULL,
          who TEXT NOT NULL,
          thread TEXT,
          PRIMARY KEY (workflow, key)
        )
      `,
    ),
  ),
  "904_UnblockAskedFrom": Effect.flatMap(
    SqlClient.SqlClient,
    (sql) => sql`ALTER TABLE workflow_start_keys ADD COLUMN asked_from TEXT`,
  ),
});

const primitivesOf = (
  maxSteps: Effect.Effect<number>,
  signal: Workflow.Primitives["Service"]["signal"],
  call: Workflow.Primitives["Service"]["call"],
): Workflow.Primitives["Service"] => ({
  guard: Effect.flatMap(Upstream.RunContext, (run) =>
    Effect.flatMap(maxSteps, (most) =>
      run.names.size < most
        ? Effect.void
        : Effect.die(
            new Error(
              `Run ${run.runId} reached its cap of ${most} steps (workflows.maxSteps), so it took no more.`,
            ),
          ),
    ),
  ),
  step: Upstream.step,
  sleep: Upstream.sleep,
  wait: Upstream.wait,
  title: Upstream.title,
  stop: Upstream.stop,
  skip: Upstream.skip,
  agent: UpstreamAgent.agent,
  ask: UpstreamAgent.ask,
  signal,
  store: StepServices.store,
  call,
});

export interface Options {
  readonly dataDirectory: string;
  readonly calls: Calls.Calls["Service"];
  readonly maxSteps: Effect.Effect<number>;
  /** What the engine's own log lines carry: the extension's, never the command's that opened it. */
  readonly annotations?: Readonly<Record<string, unknown>>;
}

export type Built =
  | { readonly descriptor: Workflow.Descriptor; readonly definition: Upstream.WorkflowDefinition }
  | { readonly descriptor: Workflow.Descriptor; readonly error: string };

const DRAIN = Duration.seconds(5);
const SHUTDOWN = Duration.seconds(15);
const ENTITY_TERMINATION = Duration.seconds(5);
const QUIET = Duration.seconds(2);
const DECIDE_AT_MOST = Duration.minutes(1);
const KEPT_RUNS = 100;

export class EngineRestarted extends Schema.TaggedError<EngineRestarted>()("EngineRestarted", {}) {
  override get message() {
    return "The workflow engine restarted while this was going on. Try again.";
  }
}

/** Where a signal goes: one wait of a run, or whichever runs of a workflow wait on a channel. */
type Signalled =
  | { readonly runId: string }
  | { readonly workflow: string; readonly channel: string };

export interface Starter {
  readonly who: string;
  readonly thread?: string;
  /** The limited device whose person started it. */
  readonly askedFrom?: AskedFrom | undefined;
}

const decodeAskedFrom = Schema.decodeUnknownEffect(Schema.UndefinedOr(AskedFrom));

const describe = (error: unknown) => (error instanceof Error ? error.message : String(error));

export const make = Effect.fnUntraced(function* (options: Options) {
  const scope = yield* Effect.scope;
  /** Runs `effect` as the extension's own, with nothing of the command that happened to open it. */
  const own = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.provideService(References.CurrentLogAnnotations, options.annotations ?? {}),
      Effect.provideService(Calls.AskedFrom, undefined),
      Effect.provideService(Machine.StaysHere, false),
    );
  const database = NodeSqliteClient.layer({
    filename: NodePath.join(options.dataDirectory, "workflows.sqlite"),
  });
  const sqlContext = yield* Layer.buildWithScope(database, scope);
  const sql = Context.get(sqlContext, SqlClient.SqlClient);
  yield* sql`PRAGMA journal_mode = WAL`;
  yield* sql`PRAGMA synchronous = NORMAL`;
  yield* sql`PRAGMA busy_timeout = 5000`;
  yield* Migrator.make({})({ loader: migrations, table: "workflow_migrations" }).pipe(
    Effect.provideContext(sqlContext),
  );
  const store = yield* Effect.provideContext(WorkflowStore.make, sqlContext);
  const storeLayer = Layer.succeed(WorkflowStore.WorkflowStore, store);

  const build = (each: Defined): Built => {
    try {
      return {
        descriptor: each.descriptor,
        definition: each.implementation.build({ workflow: Upstream.workflow, primitives }),
      };
    } catch (error) {
      return { descriptor: each.descriptor, error: describe(error) };
    }
  };
  let built: ReadonlyArray<Built> = [];

  const descriptorOf = (runId: string) =>
    Effect.map(
      store.run(runId),
      (row) =>
        built.find(
          (each) =>
            row !== undefined &&
            each.descriptor.name === row.workflow &&
            each.descriptor.version === Number(row.version),
        )?.descriptor,
    );
  const levelOf = (runId: string) =>
    Effect.map(descriptorOf(runId), (found): AccessLevel => found?.accessMode ?? "read-only");
  const titleOf = (runId: string, name: string) =>
    Effect.map(descriptorOf(runId), (found) =>
      Readable.titleOf(found?.outline, { name, kind: "agent", status: "" }),
    );
  const askedFromOf = (runId: string) =>
    sql<{ readonly asked_from: string | null }>`
      SELECT k.asked_from FROM workflow_runs r
      JOIN workflow_start_keys k ON k.workflow = r.workflow AND k.key = r.idempotency_key
      WHERE r.run_id = ${runId}
    `.pipe(
      Effect.flatMap((rows) => decodeAskedFrom(rows[0]?.asked_from ?? undefined)),
      Effect.orElseSucceed(() => "unknown" as const),
    );
  /** Runs `effect` as what a run does: it stays on this machine when a limited device asked for it. */
  const asRun = <A, E, R>(runId: string, effect: Effect.Effect<A, E, R>) =>
    Effect.flatMap(askedFromOf(runId), (from) =>
      Effect.provideService(effect, Calls.AskedFrom, from),
    );
  /** What a run does from the moment a limited device answers or signals it is asked by that device. */
  const signalledBy = (from: AskedFrom | undefined, to: Signalled) =>
    from === undefined
      ? Effect.void
      : sql`
          UPDATE workflow_start_keys SET asked_from = ${from}
          WHERE (workflow, key) IN (
            SELECT workflow, idempotency_key FROM workflow_runs WHERE run_id ${
              "runId" in to
                ? sql`= ${to.runId}`
                : sql`IN (
                    SELECT run_id FROM workflow_waits
                    WHERE workflow = ${to.workflow} AND key = ${to.channel} AND signalled_at IS NULL
                  )`
            }
          )
        `.pipe(Effect.orDie, Effect.asVoid);
  const agents = yield* Agents.make({ calls: options.calls, levelOf, titleOf, asRun }).pipe(
    Effect.provideContext(sqlContext),
  );
  const signalOf =
    (runId: string): typeof StepServices.signal =>
    (address, value, signalOptions) =>
      Effect.andThen(
        Effect.flatMap(askedFromOf(runId), (from) =>
          signalledBy(
            from,
            "runId" in address
              ? address
              : {
                  workflow:
                    typeof address.workflow === "string" ? address.workflow : address.workflow.name,
                  channel: address.channel,
                },
          ),
        ),
        StepServices.signal(address, value, signalOptions),
      );
  const primitives = (runId: string) =>
    primitivesOf(options.maxSteps, signalOf(runId), (command, input) =>
      asRun(
        runId,
        Effect.flatMap(Effect.andThen(Effect.yieldNow, levelOf(runId)), (level) =>
          options.calls.run(command, input, { who: "automation", level }),
        ),
      ).pipe(Effect.annotateLogs({ workflowRun: runId })),
    );

  const engineOf = (definitions: ReadonlyArray<Upstream.WorkflowDefinition>) =>
    WorkflowEngine.layer(definitions, storeLayer, {
      entityTerminationTimeout: ENTITY_TERMINATION,
    }).pipe(
      Layer.provide(Layer.succeed(WorkflowAgents, agents)),
      Layer.provide(Layer.succeedContext(sqlContext)),
      Layer.provide(NodeCrypto.layer),
    );

  interface Active {
    readonly scope: Scope.Closeable;
    readonly tags: ReadonlySet<string>;
    readonly workflows: Workflows.Workflows["Service"];
    readonly closing: Deferred.Deferred<void>;
  }
  let active: Active | undefined;
  let inUse = 0;
  const idle = yield* Latch.make(true);
  const transitions = yield* Semaphore.make(1);

  const registered = () => built.flatMap((each) => ("definition" in each ? [each.definition] : []));

  const resumesAt = (row: {
    readonly engine_tag: string;
    readonly status: string;
    readonly pauses: number | bigint;
    readonly held: number | bigint;
    readonly updated_at: string;
  }) => {
    if (row.status !== "paused" || Number(row.held) === 1) return undefined;
    const definition = registered().find((each) => Upstream.engineTag(each) === row.engine_tag);
    const rest = definition?.resumeAfter[Number(row.pauses) - 1];
    if (rest === undefined) return undefined;
    const at = Date.parse(row.updated_at) + Duration.toMillis(Duration.fromInputUnsafe(rest));
    return Number.isNaN(at) ? undefined : at;
  };

  const needed = Effect.gen(function* () {
    const tags = new Set(registered().map(Upstream.engineTag));
    const rows = yield* sql<{
      readonly engine_tag: string;
      readonly status: string;
      readonly pauses: number;
      readonly held: number;
      readonly updated_at: string;
      readonly open_waits: number;
      readonly watched: number;
      readonly sleeping: number;
      readonly wait_deadline: string | null;
      readonly sleep_until: string | null;
    }>`
      SELECT r.engine_tag, r.status, r.pauses, r.held, r.updated_at,
        (SELECT COUNT(*) FROM workflow_waits w
          WHERE w.run_id = r.run_id AND w.signalled_at IS NULL) AS open_waits,
        (SELECT COUNT(*) FROM workflow_waits w
          WHERE w.run_id = r.run_id AND w.signalled_at IS NULL AND w.watch_json IS NOT NULL) AS watched,
        (SELECT COUNT(*) FROM workflow_steps s
          WHERE s.run_id = r.run_id AND s.kind = 'sleep' AND s.status = 'running') AS sleeping,
        (SELECT MIN(w.deadline) FROM workflow_waits w
          WHERE w.run_id = r.run_id AND w.signalled_at IS NULL) AS wait_deadline,
        (SELECT MIN(s.detail) FROM workflow_steps s
          WHERE s.run_id = r.run_id AND s.kind = 'sleep' AND s.status = 'running') AS sleep_until
      FROM workflow_runs r WHERE r.ended_at IS NULL
    `.pipe(Effect.orDie);
    const now = yield* Clock.currentTimeMillis;
    let next: number | undefined;
    const due = (at: number) => {
      if (Number.isNaN(at)) return false;
      if (at <= now) return true;
      next = next === undefined ? at : Math.min(next, at);
      return false;
    };
    for (const row of rows) {
      if (!tags.has(row.engine_tag)) continue;
      if (row.status === "paused") {
        const at = resumesAt(row);
        if (at !== undefined && due(at)) return { now: true } as const;
        continue;
      }
      if (row.status !== "waiting") return { now: true } as const;
      if (Number(row.watched) > 0) return { now: true } as const;
      if (Number(row.open_waits) === 0 && Number(row.sleeping) === 0) return { now: true } as const;
      for (const deadline of [row.wait_deadline, row.sleep_until]) {
        if (deadline !== null && due(Date.parse(deadline))) return { now: true } as const;
      }
    }
    return { now: false, next } as const;
  });

  const close = own(
    Effect.gen(function* () {
      if (active === undefined) return;
      const closing = active;
      active = undefined;
      yield* idle.await.pipe(Effect.timeoutOption(DRAIN), Effect.asVoid);
      yield* Deferred.succeed(closing.closing, undefined);
      yield* Scope.close(closing.scope, Exit.void);
      yield* Effect.logDebug("Stopped the workflow engine");
    }),
  );

  const open = own(
    Effect.uninterruptible(
      Effect.gen(function* () {
        if (active !== undefined) return active;
        const definitions = registered();
        const engineScope = yield* Scope.make();
        const context = yield* Layer.buildWithScope(engineOf(definitions), engineScope).pipe(
          Effect.onError(() => Scope.close(engineScope, Exit.void)),
          Effect.orDie,
        );
        active = {
          scope: engineScope,
          tags: new Set(definitions.map(Upstream.engineTag)),
          workflows: Context.get(context, Workflows.Workflows),
          closing: yield* Deferred.make<void>(),
        };
        yield* Effect.logDebug("Started the workflow engine");
        return active;
      }),
    ),
  );

  let timer: Fiber.Fiber<void> | undefined;
  let stopping = false;

  const decide: Effect.Effect<void> = Effect.gen(function* () {
    if (inUse > 0 || stopping) return;
    const need = yield* needed;
    if (need.now) {
      yield* open;
      return;
    }
    yield* close;
    if (need.next !== undefined) {
      const left = need.next - (yield* Clock.currentTimeMillis);
      yield* after(Math.min(Duration.toMillis(DECIDE_AT_MOST), Math.max(0, left)));
    }
  });

  function after(millis: number) {
    return Effect.gen(function* () {
      const replaced = timer;
      const fiber = yield* Effect.forkIn(
        own(
          Effect.sleep(Duration.millis(millis)).pipe(
            Effect.andThen(
              Effect.suspend(() => {
                if (timer === fiber) timer = undefined;
                return transitions.withPermit(decide);
              }),
            ),
          ),
        ),
        scope,
      );
      timer = fiber;
      if (replaced !== undefined) yield* Effect.forkIn(Fiber.interrupt(replaced), scope);
    });
  }

  const settle = after(Duration.toMillis(QUIET));

  const leave = Effect.suspend(() => {
    inUse--;
    if (inUse === 0) idle.openUnsafe();
    return settle;
  });

  const using = <A, E>(
    starting: boolean,
    use: (workflows: Workflows.Workflows["Service"]) => Effect.Effect<A, E>,
    otherwise: Effect.Effect<A, E>,
    expects?: Workflow.Descriptor,
  ): Effect.Effect<A, E | EngineRestarted> =>
    Effect.uninterruptibleMask((restore) => {
      let counted = false;
      const enter = transitions.withPermit(
        Effect.gen(function* () {
          if (starting && stopping) return yield* new EngineRestarted();
          const engine = starting ? yield* open : active;
          if (engine === undefined) return undefined;
          if (
            expects !== undefined &&
            !(
              engine.tags.has(Upstream.engineTag(expects)) &&
              built.some((each) => each.descriptor === expects)
            )
          ) {
            return yield* new EngineRestarted();
          }
          inUse++;
          counted = true;
          idle.closeUnsafe();
          return engine;
        }),
      );
      return restore(enter).pipe(
        Effect.flatMap((engine) =>
          engine === undefined
            ? restore(otherwise)
            : restore(
                Effect.raceFirst(
                  use(engine.workflows),
                  Effect.andThen(
                    Deferred.await(engine.closing),
                    Effect.fail(new EngineRestarted()),
                  ),
                ),
              ),
        ),
        Effect.ensuring(Effect.suspend(() => (counted ? leave : Effect.void))),
      );
    });

  /** Runs `use` on the engine, opening it; `expects` is the definition it must have been built with. */
  const withEngine = <A, E>(
    use: (workflows: Workflows.Workflows["Service"]) => Effect.Effect<A, E>,
    expects?: Workflow.Descriptor,
  ) => using(true, use, Effect.die(new Error("The workflow engine did not start.")), expects);

  const applied = yield* SubscriptionRef.make<ReadonlyArray<Defined>>([]);
  const stopped = yield* Deferred.make<void>();

  const define = (contributions: ReadonlyArray<Defined>) =>
    transitions.withPermit(
      Effect.gen(function* () {
        if (contributions !== SubscriptionRef.getUnsafe(applied)) {
          built = contributions.map(build);
          yield* close;
          yield* decide;
        }
        yield* SubscriptionRef.set(applied, contributions);
      }),
    );

  const caughtUp = (current: Effect.Effect<ReadonlyArray<Defined>>) =>
    SubscriptionRef.changes(applied).pipe(
      Stream.mapEffect((list) => Effect.map(current, (now) => now === list)),
      Stream.filter((same) => same),
      Stream.runHead,
      Effect.raceFirst(Deferred.await(stopped)),
      Effect.asVoid,
    );

  yield* Effect.addFinalizer(() =>
    Effect.suspend(() => {
      stopping = true;
      return Deferred.succeed(stopped, undefined);
    }).pipe(
      Effect.andThen(Effect.forkDetach(transitions.withPermit(close))),
      Effect.flatMap((closing) => Fiber.await(closing).pipe(Effect.timeoutOption(SHUTDOWN))),
      Effect.asVoid,
    ),
  );

  const prune = (runId: string) =>
    Effect.gen(function* () {
      const ended = yield* sql<{ readonly workflow: string }>`
        SELECT workflow FROM workflow_runs WHERE run_id = ${runId} AND ended_at IS NOT NULL
      `;
      const workflow = ended[0]?.workflow;
      if (workflow === undefined) return;
      const ids = (yield* sql<{ readonly run_id: string }>`
        SELECT run_id FROM workflow_runs r
        WHERE workflow = ${workflow} AND ended_at IS NOT NULL AND engine_pruned_at IS NOT NULL
          AND parent_run_id IS NULL
          AND NOT EXISTS (SELECT 1 FROM workflow_runs c WHERE c.parent_run_id = r.run_id)
          AND rowid NOT IN (
            SELECT rowid FROM workflow_runs WHERE workflow = ${workflow} AND ended_at IS NOT NULL
            ORDER BY ended_at DESC, rowid DESC LIMIT ${KEPT_RUNS}
          )
        LIMIT 500
      `).map((row) => row.run_id);
      if (ids.length === 0) return;
      yield* sql.withTransaction(
        Effect.gen(function* () {
          yield* sql`
            INSERT INTO workflow_opened_run_receipts (workflow, idempotency_key)
            SELECT workflow, idempotency_key FROM workflow_runs WHERE ${sql.in("run_id", ids)}
            ON CONFLICT DO NOTHING
          `;
          yield* sql`
            DELETE FROM workflow_start_keys
            WHERE workflow = ${workflow} AND key IN (
              SELECT idempotency_key FROM workflow_runs WHERE ${sql.in("run_id", ids)}
            )
          `;
          for (const table of [
            "workflow_steps",
            "workflow_waits",
            "workflow_marks",
            "workflow_run_references",
            "workflow_agent_turns",
            "workflow_runs",
          ]) {
            yield* sql`DELETE FROM ${sql(table)} WHERE ${sql.in("run_id", ids)}`;
          }
        }),
      );
      yield* Effect.logDebug(`Pruned ${ids.length} finished runs of workflow ${workflow}`);
    }).pipe(
      Effect.catchCause((cause) => Effect.logWarning("Could not prune workflow runs", cause)),
    );

  yield* PubSub.subscribe(store.changes).pipe(
    Effect.flatMap((changes) =>
      Stream.fromSubscription(changes).pipe(
        Stream.runForEach((runId) => Effect.andThen(settle, prune(runId))),
      ),
    ),
    own,
    Effect.forkScoped,
  );

  return {
    store,
    define,
    caughtUp,
    built: () => built,
    withEngine,
    reads: Reads.make(store, resumesAt),
    running: () => active !== undefined,
    signalledBy,
    /** Keeps who starts `workflow` under `key`, before the run exists: whoever starts it stays. */
    startedBy: (workflow: string, key: string, starter: Starter) =>
      sql`
        INSERT INTO workflow_start_keys (workflow, key, who, thread, asked_from)
        VALUES (${workflow}, ${key}, ${starter.who}, ${starter.thread ?? null},
          ${starter.askedFrom ?? null})
        ON CONFLICT (workflow, key) DO UPDATE
        SET who = excluded.who, thread = excluded.thread, asked_from = excluded.asked_from
        WHERE NOT EXISTS (
          SELECT 1 FROM workflow_runs r
          WHERE r.workflow = excluded.workflow AND r.idempotency_key = excluded.key
        )
      `.pipe(Effect.orDie, Effect.asVoid),
    starterOf: (runId: string) =>
      Effect.map(
        sql<{ readonly who: string; readonly thread: string | null }>`
          SELECT k.who, k.thread FROM workflow_runs r
          JOIN workflow_start_keys k ON k.workflow = r.workflow AND k.key = r.idempotency_key
          WHERE r.run_id = ${runId}
        `,
        (rows): Starter | null => {
          const row = rows[0];
          if (row === undefined) return null;
          return row.thread === null ? { who: row.who } : { who: row.who, thread: row.thread };
        },
      ).pipe(Effect.orDie),
    inFlight: Effect.map(
      sql<{ readonly engine_tag: string }>`
        SELECT engine_tag FROM workflow_runs
        WHERE ended_at IS NULL AND status IN ('running', 'waiting')
      `,
      (rows) => {
        const tags = new Set(registered().map(Upstream.engineTag));
        return rows.filter((row) => tags.has(row.engine_tag)).length;
      },
    ).pipe(Effect.orDie),
  };
});

export type Runtime = Effect.Success<ReturnType<typeof make>>;
