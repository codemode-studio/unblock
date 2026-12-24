import type {
  WorkflowQuestion,
  WorkflowRun,
  WorkflowRunStatus,
  WorkflowStep,
} from "@unblock/orchestration-contracts";
import * as WorkflowStore from "@unblock/orchestration/workflows/WorkflowStore";
import * as Effect from "effect/Effect";

const stepOf = (step: WorkflowStore.StepRow): WorkflowStep => ({
  name: step.name,
  kind: step.kind,
  status: step.status,
  attempts: Number(step.attempts),
  detail: step.detail,
  threadId: step.thread_id,
  environmentId: step.environment_id,
  result: step.result_json === null ? null : WorkflowStore.jsonValue(step.result_json),
  said: step.said,
  ...(step.ahead === null ? {} : { ahead: Number(step.ahead) }),
  startedAt: step.started_at,
  endedAt: step.ended_at,
});

/** `named` says whether the workflow gave the run its title. */
export type Run = WorkflowRun & { readonly named: boolean };

/**
 * A run as the engine's `Workflows.get` and `list` give it, read from the store, so reading runs
 * and following them open no engine. `resumesAt` says when a paused run resumes by itself.
 */
export const make = (
  store: WorkflowStore.WorkflowStore["Service"],
  resumesAt: (row: WorkflowStore.RunSummaryRow) => number | undefined,
) => {
  const toRun = (row: WorkflowStore.RunSummaryRow): Run => {
    const resumes = resumesAt(row);
    return {
      runId: row.run_id,
      workflow: row.workflow,
      version: Number(row.version),
      title: row.title,
      named: row.title !== `${row.workflow} ${row.idempotency_key}`,
      status: row.status,
      detail: row.detail,
      result: row.result_json === null ? null : WorkflowStore.jsonValue(row.result_json),
      pauses: Number(row.pauses),
      retired: false,
      resumesAt: resumes === undefined ? null : new Date(resumes).toISOString(),
      parentRunId: row.parent_run_id,
      parentStep: row.parent_wait,
      ...(row.tags_json === "[]"
        ? {}
        : { tags: WorkflowStore.jsonValue(row.tags_json) as ReadonlyArray<string> }),
      ...(row.subject_json === null ? {} : { subject: WorkflowStore.subjectOf(row.subject_json) }),
      startedAt: row.started_at,
      updatedAt: row.updated_at,
      endedAt: row.ended_at,
    };
  };

  const questionsOf = (open: ReadonlyArray<WorkflowStore.WaitRow>) =>
    Effect.gen(function* () {
      const waits = open.filter((wait) => wait.request_json !== null);
      const threads = yield* store.latestThreads(waits.map((wait) => wait.run_id));
      return waits.map((wait): WorkflowQuestion => {
        const request = WorkflowStore.jsonValue(wait.request_json ?? "null");
        const kind =
          request !== null && typeof request === "object" && !Array.isArray(request)
            ? (request as { readonly kind?: unknown }).kind
            : undefined;
        const question = {
          runId: wait.run_id,
          name: wait.name,
          request,
          askedAt: wait.opened_at,
          thread: threads.get(wait.run_id) ?? null,
        };
        return typeof kind === "string" ? Object.assign(question, { kind }) : question;
      });
    });

  return {
    get: (runId: string) =>
      Effect.gen(function* () {
        const row = yield* store.run(runId);
        if (row === undefined) return undefined;
        return {
          run: toRun(row),
          steps: (yield* store.steps(runId)).map(stepOf),
          questions: yield* questionsOf(yield* store.requestsOf([runId])),
        };
      }),
    list: (filter: {
      readonly workflow?: string | undefined;
      readonly status?: WorkflowRunStatus | undefined;
      readonly limit: number;
    }) =>
      Effect.map(
        store.runsWhere({
          ...filter,
          skippedTopLevel: filter.status === undefined ? false : undefined,
        }),
        (rows) => rows.map(toRun),
      ),
    questions: Effect.flatMap(store.requests, questionsOf),
    questionsOf: (runIds: ReadonlyArray<string>) =>
      Effect.flatMap(store.requestsOf(runIds), questionsOf),
  };
};
