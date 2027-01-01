import { type Caller, fenced, rank } from "@unblock/contracts/caller";
import {
  EnvironmentId,
  NodeId,
  type ModelSelection,
  type OrchestrationV2AppThread,
  OrchestratorMcpDelegateTaskInput,
  OrchestratorMcpRuntimeMode,
  OrchestratorMcpTaskCancelInput,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderOptionSelection,
  type RuntimeMode,
  ThreadId,
  TrimmedNonEmptyString,
} from "@unblock/orchestration-contracts";
import * as DelegatedTasks from "@unblock/orchestration/host/delegated-tasks";
import * as ThreadWorkspaces from "@unblock/orchestration/host/thread-workspaces";
import {
  providerOptionDescriptors,
  refuseAgentModePick,
  resolveInteractionMode,
  resolveRuntimeMode,
  taskPrompt,
  withoutAgentModePicks,
} from "@unblock/orchestration/mcp/delegatedTaskModes";
import * as ProjectionStore from "@unblock/orchestration/orchestration/ProjectionStore";
import * as ProjectStore from "@unblock/orchestration/orchestration/ProjectStore";
import { scratchProjectId } from "@unblock/orchestration/project/ManagedProjectFolders";
import { subagentThreadTitle } from "@unblock/provider-core/server/subagentProjection";
import { Command, Machine } from "@unblock/sdk";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { atLeast, digest, type Drive, newId, refuse } from "./commands.ts";
import { grantedAt, HERE, type Placement } from "./placement.ts";
import type { RemoteTasks } from "./remote-tasks.ts";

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
    machine: Schema.optional(
      Schema.String.check(Schema.isMaxLength(64)).annotate({
        description:
          "A link name runs it in that machine's checkout, or a worktree of its current branch.",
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

const decodeOptions = Schema.decodeUnknownEffect(Schema.Array(ProviderOptionSelection));

const lower = (left: RuntimeMode, right: Caller["level"]): RuntimeMode =>
  rank(right) < rank(left) && right !== "read-only" ? right : left;

const explain = (error: { readonly message: string }) =>
  new Command.Failure({ reason: error.message });

export const BY_ITS_PARENT = "Cancelled by its parent.";

/** The caller's own thread: only a thread's agent delegates, checks and cancels tasks. */
const parentOf = (caller: Caller, doing: string) =>
  caller.thread === undefined
    ? refuse(
        `Only a thread's agent ${doing}, from a turn in progress. To start work yourself, use threads.create and threads.send.`,
      )
    : Effect.succeed(ThreadId.make(caller.thread));

/** How many subagent links lie between the thread and the thread it descends from. */
const depthOf = (
  thread: Pick<OrchestrationV2AppThread, "id" | "lineage">,
  parentOfThread: (
    threadId: ThreadId,
  ) => Effect.Effect<Pick<OrchestrationV2AppThread, "id" | "lineage">>,
  taskDepth: Drive["taskDepth"],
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
    return depth + (yield* taskDepth(current.id));
  });

export const register = Effect.fnUntraced(function* (
  drive: Drive,
  placement: Placement,
  remoteTasks: RemoteTasks,
) {
  const links = yield* Machine.Links;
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
      const mode = input.mode ?? "async";
      const timeoutMs =
        input.timeoutSeconds === undefined ? undefined : input.timeoutSeconds * 1000;
      if (input.requestId !== undefined && (yield* tasks.requested(parentThreadId, requestKey))) {
        return yield* tasks.replay({ parentThreadId, requestKey, mode, timeoutMs }).pipe(
          Effect.mapError(explain),
          Effect.flatMap((task) => remoteTasks.withQuestion(parentThreadId, task)),
        );
      }
      const parent = yield* threadRecord(parentThreadId);
      const depth = yield* depthOf(
        parent,
        (threadId) =>
          threadRecord(threadId).pipe(
            Effect.orElseSucceed(() => ({
              id: threadId,
              lineage: { ...parent.lineage, relationshipToParent: null, parentThreadId: null },
            })),
          ),
        drive.taskDepth,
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
      const ceiling = lower(parent.runtimeMode, caller.level);
      const task = taskPrompt({
        task: input.task,
        ...(input.role === undefined ? {} : { role: input.role }),
      });
      if (input.machine !== undefined && input.machine !== HERE) {
        const { machine } = input;
        const refusal = yield* Machine.refusalOf({ ...caller, level: ceiling });
        if (refusal !== undefined) return yield* refuse(refusal.message);
        if (parent.interactionMode !== "default") {
          return yield* refuse(
            "This thread is in plan mode, which a task on another machine can't be held to. Delegate it here.",
          );
        }
        const link = (yield* links.list.pipe(Effect.mapError(explain))).find(
          (each) => each.name === machine,
        );
        if (link === undefined) {
          return yield* refuse(
            `No machine named ${machine} is linked here, so nothing was started.`,
          );
        }
        const most = lower(ceiling, grantedAt(link.level));
        const accessMode = yield* resolveRuntimeMode(
          input.accessMode === undefined || input.accessMode === "inherit" ? most : ceiling,
          input.accessMode,
        ).pipe(Effect.mapError(explain));
        const descriptors = providerOptionDescriptors(
          agent === undefined ? undefined : { models: agent.models ?? [] },
        );
        yield* refuseAgentModePick({
          callerRuntimeMode: most,
          picked,
          descriptors,
          held: undefined,
        }).pipe(Effect.mapError(explain));
        const optionsThere =
          most === "full-access" ? options : withoutAgentModePicks(options, descriptors);
        const selectionThere = {
          instanceId: modelSelection.instanceId,
          model: modelSelection.model,
          ...(optionsThere === undefined ? {} : { options: optionsThere }),
        };
        const folder =
          parent.projectId === scratchProjectId
            ? null
            : TrimmedNonEmptyString.make(
                yield* workspaces.agentFolder(parent).pipe(Effect.mapError(explain)),
              );
        const title = subagentThreadTitle({
          parentTitle: parent.title,
          prompt: input.task,
          ...(input.title === undefined ? {} : { title: input.title }),
          ordinal: 1,
        });
        const place = placement
          .place(
            {
              machine,
              requestId: `task:${digest(parentThreadId, requestKey)}`,
              folder,
              modelSelection: selectionThere,
              accessMode,
              title: TrimmedNonEmptyString.make(title),
              taskDepth: depth + 1,
              ...(folder === null
                ? {}
                : {
                    workspace: {
                      type:
                        input.isolation === "worktree" || link.level !== "full-access"
                          ? "worktree"
                          : "folder",
                    },
                  }),
            },
            caller,
          )
          .pipe(
            Effect.retry({ times: 2, while: (error) => error.mayHaveRun === true }),
            Effect.map(({ threadId }) => ({
              environmentId: EnvironmentId.make(link.machine),
              threadId,
              label: link.label,
              title,
            })),
            Effect.mapError(
              (error) =>
                new DelegatedTasks.DelegatedTaskError({
                  message:
                    error.mayHaveRun === true && input.requestId === undefined
                      ? `${error.reason} That requestId is ${requestKey}.`
                      : error.reason,
                }),
            ),
          );
        return yield* tasks
          .delegateRemote({
            parentThreadId,
            requestKey,
            task,
            title: input.title,
            driver: agent?.driver ?? ProviderDriverKind.make("remote"),
            modelSelection: selectionThere,
            mode,
            timeoutMs,
            place,
            follow: (taskId) => remoteTasks.start(parentThreadId, taskId),
          })
          .pipe(
            Effect.mapError(explain),
            Effect.flatMap((started) => remoteTasks.withQuestion(parentThreadId, started)),
          );
      }
      const checked = yield* drive.checkModel(modelSelection, caller);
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
          task,
          title: input.title,
          modelSelection,
          runtimeMode,
          interactionMode,
          workspace,
          mode,
          timeoutMs,
        })
        .pipe(Effect.mapError(explain));
    }),
  );

  yield* Command.handle(TaskStatus, ({ taskId }, caller) =>
    Effect.gen(function* () {
      const parentThreadId = yield* parentOf(caller, "reads its delegated tasks");
      return yield* tasks.read(parentThreadId, taskId, { acknowledge: true }).pipe(
        Effect.mapError(explain),
        Effect.flatMap((task) => remoteTasks.withQuestion(parentThreadId, task)),
      );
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
          reason: reason === undefined ? BY_ITS_PARENT : `Cancelled by its parent: ${reason}`,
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
