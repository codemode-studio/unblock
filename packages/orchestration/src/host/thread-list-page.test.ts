import {
  EventId,
  IssueTrackerKind,
  type OrchestrationV2ThreadShell,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
} from "@unblock/orchestration-contracts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as Tracer from "effect/Tracer";

import * as ProjectionStore from "../orchestration/ProjectionStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ThreadGroups from "./thread-groups.ts";
import { listThreadPage, type ThreadListPosition } from "./thread-list-page.ts";

const layer = ProjectionStore.layer.pipe(
  Layer.provide(NodeCrypto.layerDigest),
  Layer.provideMerge(SqlitePersistence.layerMemory),
);

const instanceId = ProviderInstanceId.make("scripted");
const at = (second: number) => DateTime.makeUnsafe(Date.UTC(2026, 0, 1, 0, 0, second));

interface Planned {
  readonly id: ThreadId;
  readonly updatedAt: number;
  readonly settledOverride: "settled" | "active" | null;
  readonly settledAt: number | null;
  readonly archived: boolean;
  readonly deleted: boolean;
}

const random = (seed: number) => {
  let state = seed;
  return (below: number) => {
    state = (state * 1_103_515_245 + 12_345) % 2_147_483_648;
    return Math.floor((state / 2_147_483_648) * below);
  };
};

const ID_SHAPES = ["thread:", "thread:import:", "thread:Z", "thread:a-"] as const;

const fleet = (seed: number): ReadonlyArray<Planned> => {
  const pick = random(seed);
  return Array.from({ length: pick(40) }, (_, n) => ({
    id: ThreadId.make(`${ID_SHAPES[pick(ID_SHAPES.length)]}${seed}-${n}`),
    updatedAt: pick(4),
    settledOverride: ([null, null, "settled", "active"] as const)[pick(4)] ?? null,
    settledAt: pick(3) === 0 ? pick(4) : null,
    archived: pick(8) === 0,
    deleted: pick(8) === 0,
  }));
};

const create = (store: ProjectionStore.ProjectionStoreV2["Service"], planned: Planned) =>
  store.apply({
    id: EventId.make(`event:${planned.id}:created`),
    type: "thread.created",
    threadId: planned.id,
    occurredAt: at(0),
    payload: {
      createdBy: "user",
      creationSource: "web",
      id: planned.id,
      projectId: ProjectId.make("project:list"),
      title: planned.id,
      providerInstanceId: instanceId,
      modelSelection: { instanceId, model: "scripted-model" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      activeProviderThreadId: null,
      lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: planned.id },
      forkedFrom: null,
      createdAt: at(0),
      updatedAt: at(planned.updatedAt),
      archivedAt: planned.archived ? at(9) : null,
      settledOverride: planned.settledOverride,
      settledAt: planned.settledAt === null ? null : at(planned.settledAt),
      lastVisitedAt: null,
      deletedAt: planned.deleted ? at(9) : null,
    },
  });

const isSettled = (shell: OrchestrationV2ThreadShell) =>
  shell.settledOverride === "settled" || shell.settledAt !== null;

const compareCodeUnits = (left: string, right: string) =>
  left < right ? -1 : left > right ? 1 : 0;

const newestFirst = (left: OrchestrationV2ThreadShell, right: OrchestrationV2ThreadShell) =>
  DateTime.toEpochMillis(right.updatedAt) - DateTime.toEpochMillis(left.updatedAt) ||
  compareCodeUnits(right.id, left.id);

const positionOf = (shell: OrchestrationV2ThreadShell): ThreadListPosition => ({
  updatedAt: DateTime.formatIso(shell.updatedAt),
  threadId: shell.id,
});

/** threads.list before it paged in SQL: every active thread decoded, then filtered, sorted and cut. */
const decodedPages = (
  shells: ReadonlyArray<OrchestrationV2ThreadShell>,
  settled: boolean,
  limit: number,
) => {
  const listed = shells.filter((shell) => isSettled(shell) === settled).toSorted(newestFirst);
  const pages: Array<{ ids: ReadonlyArray<string>; more: boolean; total: number }> = [];
  let rest = listed;
  do {
    const page = rest.slice(0, limit);
    pages.push({
      ids: page.map((shell) => shell.id),
      more: rest.length > limit,
      total: listed.length,
    });
    rest = rest.slice(limit);
  } while (rest.length > 0);
  return pages;
};

const sqlPages = (settled: boolean, limit: number) =>
  Effect.gen(function* () {
    const pages: Array<{ ids: ReadonlyArray<string>; more: boolean; total: number }> = [];
    let after: ThreadListPosition | undefined;
    while (true) {
      const page = yield* listThreadPage({ settled, after, limit });
      pages.push({
        ids: page.threads.map((shell) => shell.id),
        more: page.more,
        total: page.total,
      });
      const last = page.threads.at(-1);
      if (!page.more || last === undefined) return pages;
      after = positionOf(last);
    }
  });

const statementsOf = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const statements: Array<string> = [];
    const tracer = Tracer.make({
      span(options) {
        const span = new Tracer.NativeSpan(options);
        const end = span.end.bind(span);
        span.end = (endTime, exit) => {
          end(endTime, exit);
          const query = span.attributes.get("db.query.text");
          if (typeof query === "string" && query.trimStart().startsWith("SELECT")) {
            statements.push(query);
          }
        };
        return span;
      },
    });
    yield* effect.pipe(Effect.withTracer(tracer));
    return statements;
  });

const planOf = (statement: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    return (yield* sql.unsafe<{ readonly detail: string }>(`EXPLAIN QUERY PLAN ${statement}`))
      .map((row) => row.detail)
      .join("\n");
  });

const pageIds = (filter: { group?: string; tag?: string }) =>
  listThreadPage({ settled: false, after: undefined, limit: 10, ...filter }).pipe(
    Effect.map((page) => page.threads.map((shell): string => shell.id)),
  );

it.layer(layer)("threads.list's pages", (test) => {
  test.effect(
    "equal the pages of every active thread decoded, sorted and cut, for fleets with ties, settled, archived and deleted threads",
    () =>
      Effect.gen(function* () {
        const store = yield* ProjectionStore.ProjectionStoreV2;
        const sql = yield* SqlClient.SqlClient;
        for (const seed of [1, 2, 3, 4, 5, 6, 7, 8]) {
          yield* sql`DELETE FROM orchestration_v2_projection_threads`;
          for (const planned of fleet(seed)) yield* create(store, planned);
          const shells = (yield* store.getShellSnapshot({ location: "active" })).threads;
          for (const settled of [false, true]) {
            for (const limit of [1, 2, 3, 7, 100]) {
              assert.deepStrictEqual(
                yield* sqlPages(settled, limit),
                decodedPages(shells, settled, limit),
                `seed ${seed}, settled ${settled}, limit ${limit}`,
              );
            }
          }
        }
      }),
  );

  test.effect("find an issue's threads past a thread whose stored payload is not JSON", () =>
    Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const sql = yield* SqlClient.SqlClient;
      yield* sql`DELETE FROM orchestration_v2_projection_threads`;
      for (const id of ["thread:linked", "thread:broken"]) {
        yield* create(store, {
          id: ThreadId.make(id),
          updatedAt: 1,
          settledOverride: null,
          settledAt: null,
          archived: false,
          deleted: false,
        });
      }
      const issue = { tracker: "github", host: "github.com", scope: "donnes/fsearch", key: "12" };
      yield* sql`UPDATE orchestration_v2_projection_threads
        SET payload_json = json_set(payload_json, '$.issues', json_array(json(${JSON.stringify({
          ...issue,
          projectId: "project:list",
          url: "https://github.com/donnes/fsearch/issues/12",
          source: "manual",
          linkedAt: DateTime.formatIso(at(1)),
          displayKey: "#12",
          title: "Index hidden files",
        })})))
        WHERE thread_id = 'thread:linked'`;
      yield* sql`UPDATE orchestration_v2_projection_threads SET payload_json = '{'
        WHERE thread_id = 'thread:broken'`;
      const page = yield* listThreadPage({
        after: undefined,
        limit: 10,
        issue: { ...issue, tracker: IssueTrackerKind.make(issue.tracker) },
      }).pipe(Effect.ensuring(Effect.ignore(sql`DELETE FROM orchestration_v2_projection_threads`)));
      assert.deepStrictEqual(
        page.threads.map((shell) => shell.id),
        ["thread:linked"],
      );
    }),
  );

  test.effect(
    "leave a thread that moved to another machine out of its group's members and of the groups counted",
    () =>
      Effect.gen(function* () {
        const store = yield* ProjectionStore.ProjectionStoreV2;
        const sql = yield* SqlClient.SqlClient;
        yield* sql`DELETE FROM orchestration_v2_projection_threads`;
        for (const id of ["thread:stays", "thread:moved", "thread:moved-alone"]) {
          yield* create(store, {
            id: ThreadId.make(id),
            updatedAt: 1,
            settledOverride: null,
            settledAt: null,
            archived: false,
            deleted: false,
          });
        }
        yield* sql`UPDATE orchestration_v2_projection_threads
          SET payload_json = json_set(payload_json, '$.group', json('{"id":"g1","name":"Search"}'))
          WHERE thread_id IN ('thread:stays', 'thread:moved')`;
        yield* sql`UPDATE orchestration_v2_projection_threads
          SET payload_json = json_set(payload_json, '$.group', json('{"id":"g2","name":"Gone"}'))
          WHERE thread_id = 'thread:moved-alone'`;
        yield* sql`UPDATE orchestration_v2_projection_threads
          SET payload_json = json_set(payload_json, '$.handoff', json('{"state":"departed"}'))
          WHERE thread_id IN ('thread:moved', 'thread:moved-alone')`;
        const found = {
          g1: (yield* ThreadGroups.members("g1")).map((member): string => member.threadId),
          g2: (yield* ThreadGroups.members("g2")).map((member): string => member.threadId),
          groups: yield* ThreadGroups.count,
        };
        yield* sql`DELETE FROM orchestration_v2_projection_threads`;
        assert.deepStrictEqual(found, { g1: ["thread:stays"], g2: [], groups: 1 });
      }),
  );

  test.effect(
    "find a group's and a tag's threads past a thread whose stored payload is not JSON, without a scan or a sort",
    () =>
      Effect.gen(function* () {
        const store = yield* ProjectionStore.ProjectionStoreV2;
        const sql = yield* SqlClient.SqlClient;
        yield* sql`DELETE FROM orchestration_v2_projection_threads`;
        for (const id of ["thread:grouped", "thread:tagged", "thread:broken"]) {
          yield* create(store, {
            id: ThreadId.make(id),
            updatedAt: 1,
            settledOverride: null,
            settledAt: null,
            archived: false,
            deleted: false,
          });
        }
        yield* sql`UPDATE orchestration_v2_projection_threads
          SET payload_json = json_set(payload_json, '$.group', json('{"id":"g1","name":"Search"}'))
          WHERE thread_id = 'thread:grouped'`;
        yield* sql`UPDATE orchestration_v2_projection_threads
          SET payload_json = json_set(payload_json, '$.tags', json('["nightly","Nightly"]'))
          WHERE thread_id = 'thread:tagged'`;
        yield* sql`UPDATE orchestration_v2_projection_threads SET payload_json = '{'
          WHERE thread_id = 'thread:broken'`;
        const found = {
          group: yield* pageIds({ group: "g1" }),
          tag: yield* pageIds({ tag: "nightly" }),
          otherCase: yield* pageIds({ tag: "NIGHTLY" }),
        };
        const statements = (yield* statementsOf(
          Effect.all([pageIds({ group: "g1" }), pageIds({ tag: "nightly" })]),
        )).filter(
          (statement) =>
            statement.includes("AS total") ||
            statement.includes("ORDER BY t.updated_at DESC, t.thread_id DESC"),
        );
        yield* sql`DELETE FROM orchestration_v2_projection_threads`;
        assert.deepStrictEqual(found, {
          group: ["thread:grouped"],
          tag: ["thread:tagged"],
          otherCase: [],
        });
        assert.lengthOf(statements, 4);
        for (const statement of statements) {
          const plan = yield* planOf(statement);
          assert.match(plan, /unblock_projection_threads_listed_idx|threads_active_group_idx/);
          assert.isFalse(plan.includes("TEMP B-TREE"), plan);
        }
      }),
  );

  test.effect(
    "read the default page and its count from their own index, without sorting or JSON, a thread's forks from it too, and leave the sidebar's read on upstream's",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const store = yield* ProjectionStore.ProjectionStoreV2;
        const [page, count] = yield* statementsOf(
          listThreadPage({
            settled: false,
            after: { updatedAt: DateTime.formatIso(at(2)), threadId: ThreadId.make("thread:x") },
            limit: 10,
          }),
        );
        assert.isDefined(page);
        assert.isDefined(count);
        for (const statement of [page, count]) {
          const plan = yield* planOf(statement);
          assert.isTrue(plan.includes("unblock_projection_threads_listed_idx"), plan);
          assert.isFalse(plan.includes("TEMP B-TREE"), plan);
          const functions = (yield* sql.unsafe<{ readonly opcode: string; readonly p4: unknown }>(
            `EXPLAIN ${statement}`,
          ))
            .filter((row) => row.opcode === "Function")
            .map((row) => String(row.p4));
          assert.deepStrictEqual(functions, [], statement);
        }
        const forks = yield* statementsOf(
          listThreadPage({
            settled: false,
            after: undefined,
            limit: 10,
            forksOf: ThreadId.make("thread:x"),
          }),
        );
        assert.lengthOf(forks, 2);
        for (const statement of forks) {
          const plan = yield* planOf(statement);
          assert.isTrue(plan.includes("unblock_projection_threads_listed_idx"), plan);
          assert.isFalse(plan.includes("TEMP B-TREE"), plan);
        }
        const [sidebar] = yield* statementsOf(store.listActiveShellIndex());
        assert.isDefined(sidebar);
        const plan = yield* planOf(sidebar);
        assert.isTrue(
          plan.split("\n")[0]?.includes("orchestration_v2_projection_threads_active_shell_idx"),
          plan,
        );
      }),
  );
});
