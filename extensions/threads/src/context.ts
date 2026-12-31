import {
  NonNegativeInt,
  OrchestrationV2ProviderTurnTokenUsage,
  ProviderInstanceId,
  RunId,
  ThreadId,
  TurnItemId,
  TurnTokenUsage,
} from "@unblock/orchestration-contracts";
import * as ThreadWorkspaces from "@unblock/orchestration/host/thread-workspaces";
import * as ThreadManagementService from "@unblock/orchestration/orchestration/ThreadManagementService";
import { Command } from "@unblock/sdk";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { type Drive, refuse, threadOf } from "./commands.ts";
import * as Parts from "./context-parts.ts";
import type * as Provider from "./provider.ts";

const TURNS_MOST = 40;
const TEXT_MOST = 160;
const WAITS = "20 seconds";

const Turn = Schema.Struct({
  runId: RunId,
  itemId: Schema.NullOr(TurnItemId).annotate({ description: "The message that started it." }),
  text: Schema.String,
  usedTokens: Schema.optional(NonNegativeInt).annotate({
    description: "How full the context was when it ended; left out when the agent doesn't say.",
  }),
  addedTokens: Schema.optional(NonNegativeInt).annotate({
    description: "What it added, since the turn before or its last compaction.",
  }),
  inputTokens: Schema.optional(NonNegativeInt).annotate({
    description: "All it sent to the model, over every request.",
  }),
  cachedTokens: Schema.optional(NonNegativeInt).annotate({
    description: "How much of inputTokens came from the prompt cache.",
  }),
  compacted: Schema.optional(Schema.Literal(true)).annotate({
    description: "The context was compacted during this turn, or since the one before.",
  }),
});
type Turn = typeof Turn.Type;

const Context = Command.make("threads.context", {
  title: "Show what fills a thread's context",
  description: `What the agent's context holds by tool, skill, memory file and message, how full it is, and what each of the last ${TURNS_MOST} turns added and read from the prompt cache. parts are estimated from the agent's own transcript and add up to usedTokens; null when it keeps none that can be read.`,
  access: "read",
  expose: ["cli", "agent"],
  acceptsLinks: true,
  input: Schema.Struct({
    threadId: Schema.optional(ThreadId.annotate({ description: "Omit for your own thread." })),
  }),
  output: Schema.Struct({
    usedTokens: Schema.NullOr(NonNegativeInt),
    maxTokens: Schema.NullOr(NonNegativeInt),
    compactsAt: Schema.optional(NonNegativeInt).annotate({
      description: "How full it gets before the agent compacts it.",
    }),
    cacheExpiresAt: Schema.optional(Schema.String),
    compacted: Schema.optional(Schema.Literal(true)).annotate({
      description: "The context was compacted after the last turn.",
    }),
    turns: Schema.Array(Turn),
    parts: Schema.NullOr(Schema.Array(Parts.Part)),
  }),
});

interface Row {
  readonly runId: RunId;
  readonly runOrdinal: number;
  readonly providerThreadId: string;
  readonly itemId: TurnItemId | null;
  readonly text: string | null;
  readonly endedAt: string | null;
  readonly usage: string | null;
  readonly spent: string | null;
}

const decodeUsage = Schema.decodeUnknownEffect(
  Schema.fromJsonString(OrchestrationV2ProviderTurnTokenUsage),
);
const decodeSpent = Schema.decodeUnknownEffect(Schema.fromJsonString(TurnTokenUsage));

/** What the root agent reported in each of the thread's last runs, oldest first. */
const reportedIn = Effect.fnUntraced(function* (threadId: ThreadId) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<Row>`
    WITH recent AS (
      SELECT * FROM orchestration_v2_projection_runs
      WHERE thread_id = ${threadId} AND status NOT IN ('rolled_back', 'queued')
      ORDER BY ordinal DESC
      LIMIT ${TURNS_MOST + 1}
    )
    SELECT
      recent.run_id AS "runId",
      recent.ordinal AS "runOrdinal",
      turn.provider_thread_id AS "providerThreadId",
      (
        SELECT item.turn_item_id FROM orchestration_v2_projection_turn_items AS item
        WHERE item.thread_id = recent.thread_id AND item.run_id = recent.run_id
          AND item.type = 'user_message'
          AND json_extract(item.payload_json, '$.messageId') =
            json_extract(recent.payload_json, '$.userMessageId')
        LIMIT 1
      ) AS "itemId",
      (
        SELECT substr(json_extract(message.payload_json, '$.text'), 1, ${TEXT_MOST})
        FROM orchestration_v2_projection_messages AS message
        WHERE message.message_id = json_extract(recent.payload_json, '$.userMessageId')
      ) AS text,
      json_extract(turn.payload_json, '$.completedAt') AS "endedAt",
      json_extract(turn.payload_json, '$.tokenUsage') AS usage,
      json_extract(turn.payload_json, '$.turnTokenUsage') AS spent
    FROM recent
    JOIN orchestration_v2_projection_run_attempts AS attempt
      ON attempt.attempt_id = json_extract(recent.payload_json, '$.activeAttemptId')
    JOIN orchestration_v2_projection_provider_turns AS turn
      ON turn.run_attempt_id = attempt.attempt_id AND turn.node_id = attempt.root_node_id
    WHERE json_extract(turn.payload_json, '$.tokenUsage') IS NOT NULL
      OR json_extract(turn.payload_json, '$.turnTokenUsage.inputTokens') IS NOT NULL
    ORDER BY recent.ordinal, turn.ordinal
  `;
  return yield* Effect.forEach(rows, ({ usage, spent, ...row }) =>
    Effect.all({
      usage: usage === null ? Effect.undefined : decodeUsage(usage),
      spent: spent === null ? Effect.undefined : decodeSpent(spent),
    }).pipe(Effect.map((reported) => ({ ...row, ...reported }))),
  );
});
type Reported = Effect.Success<ReturnType<typeof reportedIn>>[number];

const compactionsIn = Effect.fnUntraced(function* (threadId: ThreadId) {
  const sql = yield* SqlClient.SqlClient;
  return yield* sql<{
    readonly at: string;
    readonly tokens: number | null;
    readonly providerThreadId: string | null;
  }>`
    SELECT
      COALESCE(
        json_extract(item.payload_json, '$.completedAt'),
        json_extract(item.payload_json, '$.updatedAt')
      ) AS at,
      json_extract(item.payload_json, '$.afterTokenCount') AS tokens,
      json_extract(item.payload_json, '$.providerThreadId') AS "providerThreadId"
    FROM orchestration_v2_projection_turn_items AS item
    LEFT JOIN orchestration_v2_projection_runs AS run ON run.run_id = item.run_id
    WHERE item.thread_id = ${threadId} AND item.type = 'compaction'
      AND json_extract(item.payload_json, '$.status') = 'completed'
      AND COALESCE(run.status, '') <> 'rolled_back'
    ORDER BY at
  `;
});
type Compaction = Effect.Success<ReturnType<typeof compactionsIn>>[number];

/** The session the thread's agent works in now. */
const sessionOf = Effect.fnUntraced(function* (threadId: ThreadId) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{
    readonly id: string;
    readonly instanceId: ProviderInstanceId;
    readonly nativeId: string | null;
    readonly usedTokens: number | null;
    readonly maxTokens: number | null;
  }>`
    SELECT
      session.provider_thread_id AS id,
      session.provider_instance_id AS "instanceId",
      json_extract(session.payload_json, '$.nativeThreadRef.nativeId') AS "nativeId",
      json_extract(session.payload_json, '$.contextUsage.usedTokens') AS "usedTokens",
      json_extract(session.payload_json, '$.contextUsage.maxTokens') AS "maxTokens"
    FROM orchestration_v2_projection_threads AS thread
    JOIN orchestration_v2_projection_provider_threads AS session
      ON session.provider_thread_id = json_extract(thread.payload_json, '$.activeProviderThreadId')
    WHERE thread.thread_id = ${threadId}
  `;
  return rows[0];
});

const spentBy = ({ usage, spent }: Reported) => {
  const from = spent?.inputTokens ? spent : usage;
  return { input: from?.inputTokens ?? 0, cached: from?.cachedInputTokens };
};

const reportedAt = ({ usage, endedAt }: Reported) => Date.parse(usage?.updatedAt ?? endedAt ?? "");

/** One turn for each run, whose agent can have reported several times. */
const turnsOf = (reported: ReadonlyArray<Reported>, compactions: ReadonlyArray<Compaction>) => {
  const turns: Array<Turn> = [];
  let before: { readonly used: number | undefined; readonly at: number } | undefined;
  for (const rows of Map.groupBy(reported, ({ runId }) => runId).values()) {
    const last = rows.at(-1);
    if (last === undefined) continue;
    const usedTokens = last.usage?.usedTokens;
    const at = reportedAt(last);
    const since = before?.at ?? Number.NEGATIVE_INFINITY;
    const compaction = compactions.findLast(({ at: done }) => {
      const time = Date.parse(done);
      return time > since && time <= at;
    });
    const from =
      compaction !== undefined
        ? (compaction.tokens ?? usedTokens)
        : before === undefined
          ? 0
          : before.used;
    const spent = rows.map(spentBy);
    const input = spent.reduce((sum, turn) => sum + turn.input, 0);
    const known = input > 0 && spent.every(({ cached }) => cached !== undefined);
    turns.push({
      runId: last.runId,
      itemId: last.itemId,
      text: last.text ?? "",
      ...(usedTokens === undefined ? {} : { usedTokens }),
      ...(usedTokens === undefined || from === undefined
        ? {}
        : { addedTokens: Math.max(0, usedTokens - from) }),
      ...(known
        ? {
            inputTokens: input,
            cachedTokens: Math.min(
              input,
              spent.reduce((sum, { cached = 0 }) => sum + cached, 0),
            ),
          }
        : {}),
      ...(compaction === undefined ? {} : { compacted: true as const }),
    });
    before = { used: usedTokens, at };
  }
  return turns;
};

export const register = Effect.fnUntraced(function* (
  { failure }: Drive,
  contextBy: (
    id: ProviderInstanceId,
  ) => Effect.Effect<NonNullable<Provider.Implementation["context"]> | undefined>,
) {
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const workspaces = yield* ThreadWorkspaces.ThreadWorkspaces;
  const sql = yield* SqlClient.SqlClient;

  const partsOf = (instanceId: ProviderInstanceId, session: Parts.Session) =>
    contextBy(instanceId).pipe(
      Effect.flatMap((read) => read?.(session) ?? Effect.undefined),
      Effect.timeout(WAITS),
      Effect.catchCause((cause) =>
        Effect.logWarning(`${instanceId}'s transcript could not be read.`, Cause.squash(cause)),
      ),
    );

  yield* Command.handle(Context, (input, caller) =>
    Effect.gen(function* () {
      const threadId = yield* threadOf(caller, input.threadId);
      const shell = yield* threads.getThreadShell(threadId).pipe(Effect.mapError(failure));
      if (shell === null || shell.deletedAt !== null) {
        return yield* refuse(`There is no thread ${threadId}.`);
      }
      const { reported, compactions, session } = yield* Effect.all({
        reported: reportedIn(threadId),
        compactions: compactionsIn(threadId),
        session: sessionOf(threadId),
      }).pipe(Effect.provideService(SqlClient.SqlClient, sql), Effect.mapError(failure));
      const turns = turnsOf(
        reported.filter(({ spent }) => spent?.localCommand !== true),
        compactions,
      );
      const latest = reported.findLast(({ providerThreadId }) => providerThreadId === session?.id);
      const compacted = compactions.findLast(
        ({ providerThreadId }) => providerThreadId === null || providerThreadId === session?.id,
      );
      const reset =
        compacted !== undefined &&
        latest !== undefined &&
        Date.parse(compacted.at) > reportedAt(latest);
      const usedTokens =
        (reset ? compacted.tokens : latest?.usage?.usedTokens) ?? session?.usedTokens ?? null;
      const folder = yield* workspaces.agentFolder(shell).pipe(Effect.orElseSucceed(() => null));
      const parts =
        session?.nativeId == null || !usedTokens
          ? undefined
          : yield* partsOf(session.instanceId, { sessionId: session.nativeId, folder, usedTokens });
      return {
        usedTokens,
        maxTokens: latest?.usage?.maxTokens ?? session?.maxTokens ?? null,
        ...(latest?.usage?.autoCompactThreshold === undefined
          ? {}
          : { compactsAt: latest.usage.autoCompactThreshold }),
        ...(reset || latest?.usage?.promptCacheExpiresAt === undefined
          ? {}
          : { cacheExpiresAt: latest.usage.promptCacheExpiresAt }),
        ...(reset ? { compacted: true as const } : {}),
        turns: turns.slice(-TURNS_MOST),
        parts: parts ?? null,
      };
    }),
  );
});
