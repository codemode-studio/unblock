import * as NodeCrypto from "node:crypto";

import { type AccessLevel, rank } from "@unblock/contracts/caller";
import {
  type AgentResult,
  WorkflowAgentError,
  WorkflowAgents,
} from "@unblock/orchestration/workflows/WorkflowAgents";
import type { Calls } from "@unblock/sdk";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

const Project = Schema.Struct({ project: Schema.Struct({ workspaceRoot: Schema.String }) });
const Created = Schema.Struct({ threadId: Schema.String });
const Sent = Schema.Struct({ runId: Schema.String, sequence: Schema.Number });
const Waited = Schema.Struct({
  status: Schema.String,
  timedOut: Schema.Boolean,
  runId: Schema.NullOr(Schema.String),
  pendingRequestIds: Schema.Array(Schema.String),
  sequence: Schema.Number,
  output: Schema.optional(Schema.Json),
});
const Read = Schema.Struct({
  recentRuns: Schema.Array(
    Schema.Struct({
      runId: Schema.String,
      ordinal: Schema.Number,
      status: Schema.String,
    }),
  ),
  items: Schema.Array(
    Schema.Struct({
      runId: Schema.NullOr(Schema.String),
      type: Schema.String,
      text: Schema.NullOr(Schema.String),
    }),
  ),
});
const Interrupted = Schema.Struct({ status: Schema.String });

const ENDINGS: Record<string, AgentResult["ending"]> = {
  completed: "completed",
  failed: "failed",
  rolled_back: "failed",
  interrupted: "stopped",
};
const WAIT_SECONDS = 300;
const RESTARTED =
  "Your last turn on this task was cut off when Unblock restarted, so here is the same task again:";

export interface Options {
  readonly calls: Calls.Calls["Service"];
  readonly levelOf: (runId: string) => Effect.Effect<AccessLevel>;
}

const messageIdOf = (key: string) =>
  `workflow.${NodeCrypto.createHash("sha256").update(key).digest("hex").slice(0, 48)}`;

export const migration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE IF NOT EXISTS workflow_agent_threads (
      key TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL
    )
  `;
  yield* sql`
    CREATE TABLE IF NOT EXISTS workflow_agent_turns (
      turn_id TEXT PRIMARY KEY,
      run_id TEXT NOT NULL,
      key TEXT NOT NULL,
      text TEXT NOT NULL,
      output_schema_json TEXT
    )
  `;
});

export const restartMigration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE workflow_agent_turns ADD COLUMN current_run_id TEXT`;
  yield* sql`ALTER TABLE workflow_agent_turns ADD COLUMN settled INTEGER NOT NULL DEFAULT 0`;
  yield* sql`ALTER TABLE workflow_agent_turns ADD COLUMN restarted INTEGER NOT NULL DEFAULT 0`;
});

const Turn = Schema.Struct({
  run_id: Schema.String,
  key: Schema.String,
  text: Schema.String,
  output_schema_json: Schema.NullOr(Schema.String),
  current_run_id: Schema.NullOr(Schema.String),
  restarted: Schema.Number,
});

export const make = Effect.fnUntraced(function* (options: Options) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`UPDATE workflow_agent_turns SET restarted = 1 WHERE settled = 0`;

  const call = <S extends Schema.Top>(
    level: AccessLevel,
    command: string,
    input: unknown,
    output: S,
  ) =>
    options.calls.run(command, input, { who: "automation", level }).pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(output)),
      Effect.mapError(
        (error) => new WorkflowAgentError({ reason: `${command}: ${error.message}` }),
      ),
    );

  const keptThread = (key: string) =>
    Effect.map(
      sql<{ readonly thread_id: string }>`
        SELECT thread_id FROM workflow_agent_threads WHERE key = ${key}
      `,
      (rows) => rows[0]?.thread_id,
    ).pipe(Effect.orDie);

  const folderOf = (level: AccessLevel, project: string) =>
    project.startsWith("/")
      ? Effect.succeed(project)
      : Effect.map(
          call(level, "projects.get", { projectId: project }, Project),
          (found) => found.project.workspaceRoot,
        );

  const levelOf = (runId: string) => options.levelOf(runId);

  return WorkflowAgents.of({
    start: (input) =>
      Effect.gen(function* () {
        const level = yield* levelOf(input.origin.runId);
        if (input.environment !== undefined) {
          return yield* new WorkflowAgentError({
            reason: "An agent step on another machine is not built yet. Leave environment out.",
            final: true,
          });
        }
        if (input.issue !== undefined) {
          return yield* new WorkflowAgentError({
            reason: "Issues are not built yet. Leave issue out.",
            final: true,
          });
        }
        const asked = input.launch?.runtimeMode;
        if (asked !== undefined && rank(asked) > rank(level)) {
          return yield* new WorkflowAgentError({
            reason: `The step asks for ${asked}, above its workflow's accessMode ${level}.`,
            final: true,
          });
        }
        const existing =
          input.thread ?? (yield* keptThread(input.key)) ?? (yield* newThread(level, input));
        const sent = yield* call(
          level,
          "threads.send",
          {
            threadId: existing,
            text: input.prompt,
            mode: input.thread === undefined ? "auto" : "queue",
            messageId: messageIdOf(input.key),
            ...(input.outputSchema === undefined ? {} : { outputSchema: input.outputSchema }),
          },
          Sent,
        );
        yield* sql`
          INSERT INTO workflow_agent_turns (turn_id, run_id, key, text, output_schema_json)
          VALUES (${sent.runId}, ${input.origin.runId}, ${input.key}, ${input.prompt},
            ${input.outputSchema === undefined ? null : JSON.stringify(input.outputSchema)})
          ON CONFLICT (turn_id) DO NOTHING
        `.pipe(Effect.orDie);
        return { threadId: existing, turnId: sent.runId };
      }),
    result: (turn) =>
      Effect.gen(function* () {
        const level = "read-only";
        let current = (yield* turnOf(turn.turnId))?.current_run_id ?? turn.turnId;
        let after: number | undefined;
        while (true) {
          const waited = yield* call(
            level,
            "threads.wait",
            {
              threadId: turn.threadId,
              timeoutSeconds: WAIT_SECONDS,
              ...(after === undefined ? {} : { afterSequence: after }),
            },
            Waited,
          );
          after = waited.sequence;
          if (waited.timedOut) continue;
          const read = yield* call(
            level,
            "threads.read",
            { threadId: turn.threadId, limit: 50, runLimit: 50, maxCharsPerItem: 20_000 },
            Read,
          );
          const run = read.recentRuns.find((each) => each.runId === current);
          if (run?.status === "cancelled" || run?.status === "failed") {
            const again = yield* goOn(turn, run, read.recentRuns);
            if (again !== undefined) {
              current = again;
              after = undefined;
              continue;
            }
          }
          const ending =
            run === undefined
              ? undefined
              : run.status === "cancelled"
                ? "stopped"
                : ENDINGS[run.status];
          if (ending === undefined || run === undefined) continue;
          yield* sql`UPDATE workflow_agent_turns SET settled = 1 WHERE turn_id = ${turn.turnId}`.pipe(
            Effect.orDie,
          );
          const reply =
            read.items.findLast(
              (item) => item.runId === current && item.type === "assistant_message",
            )?.text ?? "";
          return {
            ending,
            detail: run.status,
            reply,
            ...(waited.runId !== current || waited.output === undefined
              ? {}
              : { output: waited.output }),
          };
        }
      }),
    interrupt: (thread) =>
      Effect.gen(function* () {
        const turn = thread.turnId === undefined ? undefined : yield* turnOf(thread.turnId);
        const result = yield* call(
          turn === undefined ? "read-only" : yield* levelOf(turn.run_id),
          "threads.interrupt",
          {
            threadId: thread.threadId,
            ...(thread.turnId === undefined
              ? {}
              : { runId: turn?.current_run_id ?? thread.turnId }),
          },
          Interrupted,
        );
        return result.status === "no_active_run" ? ("ended" as const) : ("stopped" as const);
      }),
  });

  function turnOf(turnId: string) {
    return Effect.map(
      sql`
        SELECT run_id, key, text, output_schema_json, current_run_id, restarted
        FROM workflow_agent_turns
        WHERE turn_id = ${turnId}
      `.pipe(Effect.orDie),
      (rows) => Option.getOrUndefined(Schema.decodeUnknownOption(Turn)(rows[0])),
    );
  }

  function goOn(
    turn: { readonly threadId: string; readonly turnId: string },
    cut: { readonly runId: string; readonly ordinal: number },
    runs: ReadonlyArray<{ readonly runId: string; readonly ordinal: number }>,
  ) {
    return Effect.gen(function* () {
      const found = yield* turnOf(turn.turnId);
      if (found === undefined || found.restarted === 0) return undefined;
      const resent = (runId: string) =>
        sql`
          UPDATE workflow_agent_turns SET current_run_id = ${runId}, restarted = 0
          WHERE turn_id = ${turn.turnId}
        `.pipe(Effect.orDie);
      const later = runs
        .filter((each) => each.ordinal > cut.ordinal)
        .toSorted((a, b) => a.ordinal - b.ordinal)[0];
      if (later !== undefined) {
        yield* resent(later.runId);
        yield* Effect.logDebug("Following the run that continued a workflow's cut agent step");
        return later.runId;
      }
      const sent = yield* call(
        yield* levelOf(found.run_id),
        "threads.send",
        {
          threadId: turn.threadId,
          text: `${RESTARTED} ${found.text}`,
          mode: "auto",
          messageId: messageIdOf(`${found.key}:after:${cut.runId}`),
          ...(found.output_schema_json === null
            ? {}
            : { outputSchema: JSON.parse(found.output_schema_json) }),
        },
        Sent,
      );
      yield* resent(sent.runId);
      yield* Effect.logDebug("Sent a workflow's agent step again after its turn was cancelled");
      return sent.runId;
    });
  }

  function newThread(level: AccessLevel, input: Parameters<WorkflowAgents["Service"]["start"]>[0]) {
    return Effect.gen(function* () {
      if (input.project === undefined) {
        return yield* new WorkflowAgentError({
          reason: "An agent step that starts a thread names its project: an id or a folder.",
          final: true,
        });
      }
      if (input.model === undefined) {
        return yield* new WorkflowAgentError({
          reason:
            "An agent step that starts a thread names its model: { instanceId, model } from threads.providers.",
          final: true,
        });
      }
      const strategy = input.launch?.workspace;
      if (strategy?.type === "existing_worktree") {
        return yield* new WorkflowAgentError({
          reason: "An agent step starts in the project's folder (root) or a new worktree.",
          final: true,
        });
      }
      const workspace =
        strategy === undefined
          ? undefined
          : strategy.type === "root"
            ? { type: "folder" }
            : { type: "worktree", baseBranch: strategy.baseRef };
      const folder = yield* folderOf(level, input.project);
      const created = yield* call(
        level,
        "threads.create",
        {
          folder,
          modelSelection: input.model,
          accessMode: input.launch?.runtimeMode ?? level,
          title: input.title,
          owner: { extension: "workflows", reference: input.origin.runId },
          ...(workspace === undefined ? {} : { workspace }),
        },
        Created,
      );
      yield* sql`
        INSERT INTO workflow_agent_threads (key, thread_id) VALUES (${input.key}, ${created.threadId})
        ON CONFLICT (key) DO NOTHING
      `.pipe(Effect.orDie);
      return created.threadId;
    });
  }
});
