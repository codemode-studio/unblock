import * as NodeCrypto from "node:crypto";

import { type AccessLevel, rank } from "@unblock/contracts/caller";
import {
  type AgentResult,
  WorkflowAgentError,
  WorkflowAgents,
} from "@unblock/orchestration/workflows/WorkflowAgents";
import type { Calls } from "@unblock/sdk";
import * as Effect from "effect/Effect";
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
});
const Read = Schema.Struct({
  recentRuns: Schema.Array(
    Schema.Struct({
      runId: Schema.String,
      status: Schema.String,
      output: Schema.optional(Schema.Json),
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
  cancelled: "stopped",
};
const WAIT_SECONDS = 300;

/** Threads are started by a caller with write access; a workflow below that cannot start one. */
export interface Options {
  readonly calls: Calls.Calls["Service"];
  /** The access mode of the definition the run belongs to. */
  readonly levelOf: (runId: string) => Effect.Effect<AccessLevel>;
}

/** A message id threads.send accepts, the same for the same turn of the same step. */
const messageIdOf = (key: string) =>
  `workflow.${NodeCrypto.createHash("sha256").update(key).digest("hex").slice(0, 48)}`;

/** Agent steps as threads, through the same commands a person's thread goes through. */
export const make = Effect.fnUntraced(function* (options: Options) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE IF NOT EXISTS workflow_agent_threads (
      key TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL
    )
  `;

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
        return { threadId: existing, turnId: sent.runId };
      }),
    result: (turn) =>
      Effect.gen(function* () {
        const level = "read-only";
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
          const run = read.recentRuns.find((each) => each.runId === turn.turnId);
          const ending = run === undefined ? undefined : ENDINGS[run.status];
          if (ending === undefined || run === undefined) continue;
          const reply =
            read.items.findLast(
              (item) => item.runId === turn.turnId && item.type === "assistant_message",
            )?.text ?? "";
          return {
            ending,
            detail: run.status,
            reply,
            ...(run.output === undefined ? {} : { output: run.output }),
          };
        }
      }),
    interrupt: (thread) =>
      Effect.map(
        call(
          "auto-accept-edits",
          "threads.interrupt",
          {
            threadId: thread.threadId,
            ...(thread.turnId === undefined ? {} : { runId: thread.turnId }),
          },
          Interrupted,
        ),
        (result) => (result.status === "no_active_run" ? "ended" : "stopped"),
      ),
  });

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
