import * as NodeFS from "node:fs/promises";
import * as NodePath from "node:path";

import type { Caller } from "@unblock/contracts/caller";
import { ThreadId, ThreadPullRequestLink } from "@unblock/orchestration-contracts";
import * as NodeSqliteClient from "@unblock/orchestration-shared/nodeSqliteClient";
import { threadPullRequestKeysEqual } from "@unblock/orchestration/sourceControl/threadPullRequests";
import { Collection, Command, Store } from "@unblock/sdk";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

/** How far a code host's clock may be from this machine's; its times are whole seconds. */
const SKEW_MS = 2_000;
/** How long a tool call may take to be stored after it ran. */
const STORED_WITHIN_MS = 5_000;
const WORKTREES_READ = 200;
const MOST_ANCESTORS = 10;
const STARTS_KEPT = 1_000;

const Actors = Schema.Struct({
  threads: Schema.Array(Schema.String),
  runs: Schema.Array(Schema.String),
});
type Actors = typeof Actors.Type;

const Origin = Command.make("threads.origin", {
  title: "Find the threads that did something",
  description:
    "The threads and runs behind a commit, issue or pull request, from what this machine recorded.",
  access: "read",
  expose: ["cli"],
  input: Schema.Struct({
    at: Schema.Number,
    url: Schema.optional(Schema.String),
    commit: Schema.optional(Schema.String),
    pullRequest: Schema.optional(
      Schema.Struct({
        host: Schema.String,
        repository: Schema.String,
        number: Schema.Int,
      }),
    ),
    act: Schema.Boolean,
  }),
  output: Schema.Struct({ ...Actors.fields, unsettled: Schema.NullOr(Actors) }),
});
type Asked = typeof Origin.input.Type;

/** Which thread's agent, or bot, started a thread that is no fork or subagent of it. */
const Start = Schema.Struct({
  threadId: Schema.String,
  by: Schema.String,
  at: Schema.Number,
  taskDepth: Schema.optional(Schema.Int),
});
const Starts = Collection.make("starts", { schema: Start, key: "threadId" });

/** Remembers who started a thread, so what it does can be traced back. */
export const starts = Effect.gen(function* () {
  const kept = yield* Store.collection(Starts);
  return {
    remember: (
      threadId: string,
      caller: Caller,
      {
        startedBy,
        taskDepth,
      }: { readonly startedBy?: string | undefined; readonly taskDepth?: number | undefined },
    ) => {
      const by = caller.thread ?? (caller.who === "bot" ? startedBy : undefined);
      if (by === undefined) return Effect.void;
      return Effect.gen(function* () {
        yield* kept.put({
          threadId,
          by,
          at: yield* Clock.currentTimeMillis,
          ...(taskDepth === undefined ? {} : { taskDepth }),
        });
        const all = yield* kept.query();
        const oldest = all
          .toSorted((a, b) => a.at - b.at)
          .slice(0, Math.max(0, all.length - STARTS_KEPT));
        for (const each of oldest) yield* kept.delete(each.threadId);
      }).pipe(Effect.ignore);
    },
    by: (threadId: string) =>
      kept.get(threadId).pipe(
        Effect.map((found) => (Option.isSome(found) ? found.value.by : null)),
        Effect.orElseSucceed(() => null),
      ),
    /** How many delegations lie above a thread that a linked machine started as a task. */
    taskDepth: (threadId: string) =>
      kept.get(threadId).pipe(
        Effect.map((found) => (Option.isSome(found) ? (found.value.taskDepth ?? 0) : 0)),
        Effect.orElseSucceed(() => 0),
      ),
  };
});
export type Starts = Effect.Success<typeof starts>;

const iso = (ms: number) => new Date(ms).toISOString();

interface Work {
  readonly runId: string;
  readonly threadId: string;
}

interface Run extends Work {
  readonly endedAt: string | null;
}

interface Tool extends Work {
  readonly type: string;
  readonly payload: string;
}

interface Thread {
  readonly threadId: string;
  readonly createdAt: string;
  readonly parent: string | null;
  readonly workflowRun: string | null;
  readonly worktree: string | null;
  readonly root: string;
  readonly pullRequests: string | null;
}

const ToolTimes = Schema.fromJsonString(
  Schema.Struct({
    startedAt: Schema.NullOr(Schema.String),
    completedAt: Schema.NullOr(Schema.String),
    input: Schema.optional(Schema.Unknown),
    output: Schema.optional(Schema.Unknown),
  }),
);
const decodeTool = Schema.decodeUnknownOption(ToolTimes);
const decodeLinks = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Array(Schema.toCodecJson(ThreadPullRequestLink))),
);

const WORKING = ["starting", "running", "waiting"];

const reads = (sql: SqlClient.SqlClient) => {
  const field = (path: string) => sql.literal(`json_extract(t.payload_json, '${path}')`);
  const threads = sql`
    SELECT t.thread_id AS "threadId", t.created_at AS "createdAt",
      ${field("$.lineage.parentThreadId")} AS "parent",
      ${field("$.workflowRun.runId")} AS "workflowRun",
      ${field("$.worktreePath")} AS "worktree",
      ${field("$.pullRequests")} AS "pullRequests",
      p.workspace_root AS "root"
    FROM orchestration_v2_projection_threads t
    JOIN projection_projects p ON p.project_id = t.project_id
    WHERE json_valid(t.payload_json)
  `;
  return {
    /** The runs at work at `at`, of one thread when it is given. */
    runsAt: (at: number, threadId?: string) =>
      sql<Run>`
        SELECT r.run_id AS "runId", r.thread_id AS "threadId", r.completed_at AS "endedAt"
        FROM orchestration_v2_projection_runs r
        WHERE r.requested_at <= ${iso(at + SKEW_MS)}
          AND (r.completed_at >= ${iso(at - SKEW_MS)}
            OR (r.completed_at IS NULL AND r.status IN ${sql.in(WORKING)}))
          ${threadId === undefined ? sql`` : sql`AND r.thread_id = ${threadId}`}
      `.pipe(NodeSqliteClient.readOnly),
    /** The tool calls of `runs` that had not ended by `at`. */
    toolsSince: (runs: ReadonlyArray<string>, at: number) =>
      sql<Tool>`
        SELECT i.run_id AS "runId", i.thread_id AS "threadId", i.type, i.payload_json AS "payload"
        FROM orchestration_v2_projection_turn_items i
        WHERE i.run_id IN ${sql.in(runs)}
          AND i.type IN ('command_execution', 'dynamic_tool')
          AND (i.updated_at >= ${iso(at - SKEW_MS)} OR i.status IN ('pending', 'running', 'waiting'))
      `.pipe(NodeSqliteClient.readOnly),
    threadsNamed: (ids: ReadonlyArray<string>) =>
      sql<Thread>`${threads} AND t.thread_id IN ${sql.in(ids)}`.pipe(NodeSqliteClient.readOnly),
    recentThreads: sql<Thread>`
      ${threads} AND t.deleted_at IS NULL ORDER BY t.updated_at DESC LIMIT ${WORKTREES_READ}
    `.pipe(NodeSqliteClient.readOnly),
  };
};

/** Whether the tool call was running at `at`, and whether it still is. */
const during = (tool: Tool, at: number) => {
  const decoded = decodeTool(tool.payload);
  if (Option.isNone(decoded) || decoded.value.startedAt === null) return undefined;
  const { startedAt, completedAt, input, output } = decoded.value;
  if (Date.parse(startedAt) > at + SKEW_MS) return undefined;
  if (completedAt !== null && Date.parse(completedAt) < at - SKEW_MS) return undefined;
  return { running: completedAt === null, input: textOf(input), output: textOf(output) };
};

const textOf = (value: unknown) =>
  value === undefined ? "" : typeof value === "string" ? value : JSON.stringify(value);

/** Whether `text` has `url` whole, not as the start of a longer one such as issue 12's in 123's. */
const names = (text: string, url: string) => {
  for (let at = text.indexOf(url); at !== -1; at = text.indexOf(url, at + 1)) {
    if (!/^[\w/-]/.test(text.slice(at + url.length))) return true;
  }
  return false;
};

const MADE_HERE =
  /^(?:commit|cherry-pick|revert|am)\b|^rebase(?: -i)? \((?:pick|reword|edit|squash|fixup|continue)\)|: Merge made by /;

/** When `folder`'s own checkout made `commit`, from its Git log of where HEAD has been. */
const madeIn = (folder: string, commit: string) =>
  Effect.promise(async () => {
    const dot = NodePath.join(folder, ".git");
    const pointer = await NodeFS.readFile(dot, "utf8").catch(() => undefined);
    const gitDir =
      pointer === undefined
        ? dot
        : NodePath.resolve(folder, pointer.replace(/^gitdir:\s*/, "").trim());
    const log = await NodeFS.readFile(NodePath.join(gitDir, "logs", "HEAD"), "utf8").catch(
      () => "",
    );
    for (const line of log.split("\n")) {
      const [, sha, seconds, action] =
        /^[0-9a-f]+ ([0-9a-f]+) .*> (\d+) [-+]\d{4}\t(.*)$/.exec(line) ?? [];
      if (sha === commit && action !== undefined && MADE_HERE.test(action)) {
        return Number(seconds) * 1_000;
      }
    }
    return undefined;
  });

export const register = Effect.fnUntraced(function* (kept: Starts) {
  const read = reads(yield* SqlClient.SqlClient);

  /** The threads and runs above each of `found`, itself included. */
  const upwards = (found: ReadonlyArray<Work | { readonly threadId: string }>) =>
    Effect.gen(function* () {
      const threads = new Set<string>();
      const runs = new Set(found.flatMap((each) => ("runId" in each ? [each.runId] : [])));
      let next = [...new Set(found.map(({ threadId }) => threadId))];
      for (let step = 0; step < MOST_ANCESTORS && next.length > 0; step++) {
        for (const id of next) threads.add(id);
        const above: Array<string> = [];
        for (const thread of yield* read.threadsNamed(next)) {
          if (thread.workflowRun !== null) runs.add(thread.workflowRun);
          const parent = thread.parent ?? (yield* kept.by(thread.threadId));
          if (parent === null || threads.has(parent)) continue;
          above.push(parent);
          for (const run of yield* read.runsAt(Date.parse(thread.createdAt), parent)) {
            runs.add(run.runId);
          }
        }
        next = above;
      }
      return { threads: [...threads], runs: [...runs] } satisfies Actors;
    });

  /** The threads whose checkout made the commit: a worktree's own, or a shared folder's by its tool call. */
  const committers = (commit: string, threads: ReadonlyArray<Thread>) =>
    Effect.gen(function* () {
      const folders = [...new Set(threads.map(({ worktree, root }) => worktree ?? root))];
      const made = (yield* Effect.forEach(
        folders,
        (folder) => Effect.map(madeIn(folder, commit), (at) => ({ folder, at })),
        { concurrency: 16 },
      )).find(({ at }) => at !== undefined);
      if (made?.at === undefined) return [];
      const { folder, at } = made;
      const working = yield* read.runsAt(at);
      const own = threads.filter(({ worktree }) => worktree === folder);
      const ids = new Set(own.map(({ threadId }) => threadId));
      if (own.length > 0) {
        const then = working.filter(({ threadId }) => ids.has(threadId));
        return then.length > 0 ? then : own;
      }
      const here = new Set(
        threads
          .filter(({ worktree, root }) => worktree === null && root === folder)
          .map(({ threadId }) => threadId),
      );
      const runs = working.filter(({ threadId }) => here.has(threadId));
      if (runs.length === 0) return [];
      const short = commit.slice(0, 7);
      return (yield* read.toolsSince(
        runs.map(({ runId }) => runId),
        at,
      )).filter((tool) => {
        const call = during(tool, at);
        return (
          call !== undefined &&
          (call.output.includes(short) ||
            (tool.type === "command_execution" && /\bcommit\b/.test(call.input)))
        );
      });
    });

  const origin = (asked: Asked) =>
    Effect.gen(function* () {
      const { at, url, commit, pullRequest, act } = asked;
      const working = act ? yield* read.runsAt(at) : [];
      if (act && working.length === 0) return { threads: [], runs: [], unsettled: null };

      const tools = act
        ? yield* read.toolsSince(
            working.map(({ runId }) => runId),
            at,
          )
        : [];
      const calls = tools.flatMap((tool) => {
        const call = during(tool, at);
        return call === undefined ? [] : [{ tool, call }];
      });
      const printed =
        url === undefined
          ? []
          : calls.filter(({ call }) => names(call.output, url)).map(({ tool }) => tool);

      const threads = act
        ? yield* read.threadsNamed(working.map(({ threadId }) => threadId))
        : commit === undefined
          ? []
          : yield* read.recentThreads;
      const linked = threads.filter(
        (thread) =>
          pullRequest !== undefined &&
          Option.getOrElse(decodeLinks(thread.pullRequests), () => []).some(
            (link) =>
              link.source !== "stack-dismissed" && threadPullRequestKeysEqual(link, pullRequest),
          ),
      );
      const committed = commit === undefined ? [] : yield* committers(commit, threads);

      const owners = new Set([...linked, ...committed].map(({ threadId }) => threadId));
      const found = act
        ? [...printed, ...working.filter(({ threadId }) => owners.has(threadId))]
        : committed;
      if (found.length > 0) return { ...(yield* upwards(found)), unsettled: null };

      const fresh = (yield* Clock.currentTimeMillis) < at + STORED_WITHIN_MS;
      const going = new Set(
        working.flatMap(({ runId, endedAt }) => (endedAt === null ? [runId] : [])),
      );
      const open =
        url === undefined
          ? []
          : fresh
            ? working
            : calls
                .filter(({ tool, call }) => call.running && going.has(tool.runId))
                .map(({ tool }) => tool);
      return {
        threads: [],
        runs: [],
        unsettled: open.length === 0 ? null : yield* upwards(open),
      };
    }).pipe(
      Effect.mapError(
        () => new Command.Failure({ reason: "The threads' records could not be read." }),
      ),
    );

  yield* Command.handle(Origin, origin);
});

export const StartedBy = Schema.optional(
  ThreadId.annotate({
    description: "Only for bots: the thread that asked.",
  }),
);
