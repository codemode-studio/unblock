import { type Caller, fenced, rank } from "@unblock/contracts/caller";
import {
  NodeId,
  type ModelSelection,
  NonNegativeInt,
  type OrchestrationV2AppThread,
  OrchestratorMcpDelegateTaskInput,
  OrchestratorMcpRuntimeMode,
  OrchestratorMcpTaskCancelInput,
  ProviderInstanceId,
  ProviderOptionSelection,
  type RuntimeMode,
  ThreadId,
  TrimmedNonEmptyString,
} from "@unblock/orchestration-contracts";
import * as DelegatedTasks from "@unblock/orchestration/host/delegated-tasks";
import * as TaskList from "@unblock/orchestration/host/task-list";
import * as ThreadWorkspaces from "@unblock/orchestration/host/thread-workspaces";
import {
  providerOptionDescriptors,
  refuseAgentModePick,
  resolveInteractionMode,
  resolveRuntimeMode,
  taskPrompt,
} from "@unblock/orchestration/mcp/delegatedTaskModes";
import * as ProjectionStore from "@unblock/orchestration/orchestration/ProjectionStore";
import * as ProjectStore from "@unblock/orchestration/orchestration/ProjectStore";
import { Command } from "@unblock/sdk";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { atLeast, type Drive, newId, refuse } from "./commands.ts";

/** How deep a task may delegate: a thread's tasks may delegate once more, theirs no further. */
const MAX_TASK_DEPTH = 2;

const Delegate = Command.make("threads.delegate", {
  title: "Delegate a task to a subagent",
  description: `Starts a subagent on a task, in a thread of its own under this one. Mode async (the default) goes on, and the task's end wakes this thread with its result; mode wait returns it here, within ${DelegatedTasks.MAX_WAIT_TIMEOUT_MS / 1000} seconds. Only from a turn in progress. Follow next.`,
  access: "write",
  expose: ["cli", "agent"],
  acceptsLinks: true,
  listedToAgents: true,
  input: Schema.Struct({
    task: OrchestratorMcpDelegateTaskInput.fields.task,
    title: OrchestratorMcpDelegateTaskInput.fields.title,
    role: OrchestratorMcpDelegateTaskInput.fields.role,
    modelSelection: Schema.optional(
      Schema.Struct({
        instanceId: Schema.String,
        model: Schema.optional(Schema.String),
        options: Schema.optional(
          Schema.Array(Schema.Unknown).annotate({
            description: "[{id, value}], as threads.providers lists them.",
          }),
        ),
      }).annotate({
        description:
          "An agent's id and a model slug from threads.providers. Default: this thread's.",
      }),
    ),
    accessMode: Schema.optional(
      OrchestratorMcpRuntimeMode.annotate({
        description: "Default inherit. Above this thread's is refused.",
      }),
    ),
    isolation: Schema.optional(
      Schema.Literals(["shared", "worktree"]).annotate({
        description:
          "shared (default): this thread's folder. worktree: a worktree of its own from this thread's commit; read it with threads.diff.",
      }),
    ),
    mode: Schema.optional(Schema.Literals(["async", "wait"])),
    timeoutSeconds: Schema.optional(
      Schema.Finite.check(Schema.isGreaterThan(0)).annotate({
        description: `Mode wait: at most ${DelegatedTasks.MAX_WAIT_TIMEOUT_MS / 1000}. The task goes on.`,
      }),
    ),
    requestId: Schema.optional(
      Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256)).annotate({
        description: "Reuse it to retry this call.",
      }),
    ),
  }),
  output: DelegatedTasks.DelegatedTask,
});

const TaskStatus = Command.make("threads.taskStatus", {
  title: "Read a delegated task",
  description:
    "A task this thread delegated: its status, its result once it ended, and whether it waits on a question or an approval. Don't poll it: a task that ends wakes this thread.",
  access: "read",
  expose: ["cli", "agent"],
  acceptsLinks: true,
  input: Schema.Struct({ taskId: NodeId }),
  output: DelegatedTasks.DelegatedTask,
});

const TaskCancel = Command.make("threads.taskCancel", {
  title: "Cancel a delegated task",
  description:
    "Stops a task this thread delegated, and every task it delegated in turn, and takes its queued messages away. A task that already ended keeps its result and stops reporting back.",
  access: "write",
  expose: ["cli", "agent"],
  acceptsLinks: true,
  input: Schema.Struct({
    taskId: OrchestratorMcpTaskCancelInput.fields.taskId,
    reason: OrchestratorMcpTaskCancelInput.fields.reason,
  }),
  output: DelegatedTasks.CancelResult,
});

const Lineage = Command.make("threads.lineage", {
  title: "Read a thread's parents and subagents",
  description:
    "The threads a subagent's thread descends from, outermost first, and the subagents this thread started, last changed first: the tasks it delegated and its agent's own. Long prompts, progress and results are cut short; threads.read reads a childThreadId in full.",
  access: "read",
  expose: ["cli", "agent"],
  acceptsLinks: true,
  input: Schema.Struct({ threadId: ThreadId }),
  output: Schema.Struct({
    parents: Schema.Array(Schema.Struct({ threadId: ThreadId, title: Schema.String })),
    subagents: Schema.Array(TaskList.ListedSubagent),
    total: NonNegativeInt,
  }),
});

const decodeOptions = Schema.decodeUnknownEffect(Schema.Array(ProviderOptionSelection));

const lower = (left: RuntimeMode, right: Caller["level"]): RuntimeMode =>
  rank(right) < rank(left) && right !== "read-only" ? right : left;

const explain = (error: { readonly message: string }) =>
  new Command.Failure({ reason: error.message });

/** The caller's own thread: only a thread's agent delegates, checks and cancels tasks. */
const parentOf = (caller: Caller, doing: string) =>
  caller.thread === undefined
    ? refuse(
        `Only a thread's agent ${doing}, from a turn in progress. To start work yourself, use threads.create and threads.send.`,
      )
    : Effect.succeed(ThreadId.make(caller.thread));

/** How many subagent links lie between the thread and the thread it descends from. */
const depthOf = (
  thread: Pick<OrchestrationV2AppThread, "lineage">,
  parentOfThread: (threadId: ThreadId) => Effect.Effect<Pick<OrchestrationV2AppThread, "lineage">>,
) =>
  Effect.gen(function* () {
    let depth = 0;
    let current = thread;
    while (
      current.lineage.relationshipToParent === "subagent" &&
      current.lineage.parentThreadId !== null &&
      depth <= MAX_TASK_DEPTH
    ) {
      depth += 1;
      current = yield* parentOfThread(current.lineage.parentThreadId);
    }
    return depth;
  });

export const register = Effect.fnUntraced(function* (drive: Drive) {
  const tasks = yield* DelegatedTasks.make;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const workspaces = yield* ThreadWorkspaces.ThreadWorkspaces;

  const threadRecord = (threadId: ThreadId) =>
    projections.getThread(threadId).pipe(Effect.mapError(drive.failure));

  /** The folder a worktree of the thread's project is made from, held to a link's folders. */
  const projectFolder = (caller: Caller, parent: OrchestrationV2AppThread) =>
    Effect.gen(function* () {
      const project = yield* projects
        .getShell(parent.projectId)
        .pipe(Effect.orElseSucceed(Option.none));
      if (Option.isNone(project)) {
        return yield* refuse(
          `Thread ${parent.id}'s project is gone, so its task can't get a worktree.`,
        );
      }
      const folder = project.value.workspaceRoot;
      return fenced(caller) ? yield* drive.linkRepository(folder) : folder;
    });

  yield* Command.handle(Delegate, (input, caller) =>
    Effect.gen(function* () {
      const parentThreadId = yield* parentOf(caller, "delegates a task");
      const requestKey = input.requestId ?? newId("request");
      if (input.requestId !== undefined && (yield* tasks.requested(parentThreadId, requestKey))) {
        return yield* tasks
          .replay({
            parentThreadId,
            requestKey,
            mode: input.mode ?? "async",
            timeoutMs: input.timeoutSeconds === undefined ? undefined : input.timeoutSeconds * 1000,
          })
          .pipe(Effect.mapError(explain));
      }
      const parent = yield* threadRecord(parentThreadId);
      const depth = yield* depthOf(parent, (threadId) =>
        threadRecord(threadId).pipe(
          Effect.orElseSucceed(() => ({
            lineage: { ...parent.lineage, relationshipToParent: null, parentThreadId: null },
          })),
        ),
      );
      if (depth >= MAX_TASK_DEPTH) {
        return yield* refuse(
          `This thread is a task ${depth} levels below the thread that started the work, and a task that deep can't delegate further. Do the work yourself.`,
        );
      }
      if (caller.origin !== undefined) {
        yield* drive.underLinkCaps(caller.origin, { starting: true });
      }

      const instanceId = input.modelSelection?.instanceId ?? parent.modelSelection.instanceId;
      const sameAgent = instanceId === parent.modelSelection.instanceId;
      const listedAgents = yield* drive.agents.list;
      const agent = listedAgents.find((descriptor) => descriptor.id === instanceId);
      const model =
        input.modelSelection?.model ??
        (sameAgent ? parent.modelSelection.model : agent?.models?.[0]?.slug);
      if (model === undefined) {
        return yield* refuse(
          `${agent?.name ?? instanceId} lists no models. Choose an agent and model from threads.providers.`,
        );
      }
      const picked =
        input.modelSelection?.options === undefined
          ? undefined
          : yield* decodeOptions(input.modelSelection.options).pipe(
              Effect.mapError(
                () =>
                  new Command.Failure({
                    reason:
                      "modelSelection.options takes a list of {id, value}, each value a string or true or false, as threads.providers lists them.",
                  }),
              ),
            );
      const options =
        picked ??
        (sameAgent && model === parent.modelSelection.model
          ? (parent.modelSelection.options ?? undefined)
          : undefined);
      const modelSelection: ModelSelection = {
        instanceId: ProviderInstanceId.make(instanceId),
        model: TrimmedNonEmptyString.make(model),
        ...(options === undefined ? {} : { options }),
      };
      const checked = yield* drive.checkModel(modelSelection);
      const ceiling = lower(parent.runtimeMode, caller.level);
      const runtimeMode = yield* resolveRuntimeMode(ceiling, input.accessMode, {
        modelSelection,
        supportedRuntimeModes: checked.supportedRuntimeModes,
      }).pipe(Effect.mapError(explain));
      yield* atLeast(caller, runtimeMode, `Delegating a task at ${runtimeMode}`);
      const interactionMode = yield* resolveInteractionMode(parent.interactionMode, undefined).pipe(
        Effect.mapError(explain),
      );
      yield* refuseAgentModePick({
        callerRuntimeMode: ceiling,
        picked,
        descriptors: providerOptionDescriptors({ models: checked.models ?? [] }),
        held: sameAgent ? (parent.modelSelection.options ?? undefined) : undefined,
      }).pipe(Effect.mapError(explain));

      const workspace =
        input.isolation === "worktree"
          ? yield* Effect.gen(function* () {
              const folder = yield* projectFolder(caller, parent);
              const base = yield* workspaces
                .headCommit(parent.worktreePath ?? folder)
                .pipe(Effect.mapError(explain));
              if (parent.worktreePath !== null && !(yield* workspaces.hasCommit(folder, base))) {
                return yield* refuse(
                  `Isolation worktree makes the task's worktree in ${folder}, which lacks the commit this thread has checked out. Use isolation shared to work in this thread's folder.`,
                );
              }
              return {
                strategy: { type: "worktree", baseRef: base, startFromOrigin: false },
                prepare: () =>
                  workspaces
                    .prepare({ folder, workspace: { type: "worktree", baseBranch: base } })
                    .pipe(
                      Effect.scoped,
                      Effect.flatMap((prepared) =>
                        prepared.worktreePath === null || prepared.branch === null
                          ? Effect.fail(
                              new DelegatedTasks.DelegatedTaskError({
                                message: `${folder} is not a Git repository, so the task can't get a worktree.`,
                              }),
                            )
                          : Effect.succeed({
                              worktreePath: prepared.worktreePath,
                              branch: prepared.branch,
                            }),
                      ),
                      Effect.mapError(
                        (error) =>
                          new DelegatedTasks.DelegatedTaskError({ message: error.message }),
                      ),
                    ),
              } satisfies DelegatedTasks.TaskRequest["workspace"];
            })
          : undefined;

      return yield* tasks
        .delegate({
          parentThreadId,
          requestKey,
          task: taskPrompt({
            task: input.task,
            ...(input.role === undefined ? {} : { role: input.role }),
          }),
          title: input.title,
          modelSelection,
          runtimeMode,
          interactionMode,
          workspace,
          mode: input.mode ?? "async",
          timeoutMs: input.timeoutSeconds === undefined ? undefined : input.timeoutSeconds * 1000,
        })
        .pipe(Effect.mapError(explain));
    }),
  );

  yield* Command.handle(TaskStatus, ({ taskId }, caller) =>
    Effect.gen(function* () {
      const parentThreadId = yield* parentOf(caller, "reads its delegated tasks");
      return yield* tasks
        .read(parentThreadId, taskId, { acknowledge: true })
        .pipe(Effect.mapError(explain));
    }),
  );

  yield* Command.handle(Lineage, ({ threadId }) =>
    Effect.gen(function* () {
      const parents: Array<{ readonly threadId: ThreadId; readonly title: string }> = [];
      let { lineage } = yield* threadRecord(threadId);
      while (lineage.relationshipToParent === "subagent" && lineage.parentThreadId !== null) {
        const parent = yield* threadRecord(lineage.parentThreadId).pipe(
          Effect.orElseSucceed(() => null),
        );
        if (parent === null || parents.some((each) => each.threadId === parent.id)) break;
        parents.unshift({ threadId: parent.id, title: parent.title });
        lineage = parent.lineage;
      }
      const listed = yield* TaskList.subagentsOf(threadId).pipe(Effect.mapError(drive.failure));
      return { parents, ...listed };
    }),
  );

  yield* Command.handle(TaskCancel, ({ taskId, reason }, caller) =>
    Effect.gen(function* () {
      const parentThreadId = yield* parentOf(caller, "cancels its delegated tasks");
      const parent = yield* threadRecord(parentThreadId);
      return yield* tasks
        .cancel({
          parentThreadId,
          taskId,
          reason,
          limits: {
            runtimeMode: lower(parent.runtimeMode, caller.level),
            interactionMode: parent.interactionMode,
          },
        })
        .pipe(Effect.mapError(explain));
    }),
  );

  return tasks;
});
