import * as NodeCrypto from "node:crypto";

import { DeviceId } from "@unblock/contracts/machine";
import {
  CommandId,
  EnvironmentId,
  IsoDateTime,
  type OrchestrationV2AppThread,
  type OrchestrationV2LinkOrigin,
  OrchestratorMcpFailure,
  ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
} from "@unblock/orchestration-contracts";
import * as ProjectRecords from "@unblock/orchestration/host/project-records";
import * as ThreadFolders from "@unblock/orchestration/host/thread-folders";
import * as ThreadLinks from "@unblock/orchestration/host/thread-links";
import * as ThreadWorkspaces from "@unblock/orchestration/host/thread-workspaces";
import * as OrchestrationEventStore from "@unblock/orchestration/persistence/OrchestrationEventStore";
import * as EventSink from "@unblock/orchestration/orchestration/EventSink";
import * as ImportedHistory from "@unblock/orchestration/orchestration/importedHistory";
import * as ProjectStore from "@unblock/orchestration/orchestration/ProjectStore";
import * as ProjectionStore from "@unblock/orchestration/orchestration/ProjectionStore";
import {
  isUserProject,
  scratchProjectId,
} from "@unblock/orchestration/project/ManagedProjectFolders";
import * as ThreadImportService from "@unblock/orchestration/orchestration/ThreadImportService";
import * as ThreadManagementService from "@unblock/orchestration/orchestration/ThreadManagementService";
import { ExtensionPoint } from "@unblock/sdk";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import * as Workspaces from "./workspaces.ts";

const decodeDevice = Schema.decodeUnknownEffect(DeviceId);
const decodeThreadId = Schema.decodeUnknownEffect(ThreadId);
const decodeProjectId = Schema.decodeUnknownEffect(ProjectId);
const decodeModelSelection = Schema.decodeUnknownEffect(Workspaces.AgentModelSelection);
const decodeIsoDateTime = Schema.decodeUnknownOption(IsoDateTime);

const originOf = (linkOrigin: OrchestrationV2LinkOrigin | undefined) =>
  linkOrigin === undefined || linkOrigin.adopted === true
    ? Effect.succeed({})
    : Effect.map(decodeDevice(linkOrigin.sessionId), (link) => ({
        origin: { link, label: linkOrigin.label },
      }));

const callerOfThread = Effect.fnUntraced(function* (
  thread: OrchestrationV2AppThread,
  machine: EnvironmentId,
) {
  if (thread.deletedAt !== null)
    return yield* new ProjectionStore.ProjectionStoreThreadNotFoundError({ threadId: thread.id });
  return {
    who: "agent" as const,
    thread: thread.id,
    machine,
    level: thread.runtimeMode,
    ...(yield* originOf(thread.linkOrigin)),
  };
});

/** Who a thread's agent calls the kernel as: the thread's access mode now, and the link that started it. */
export const agentCaller =
  (projections: ProjectionStore.ProjectionStoreV2["Service"], machine: EnvironmentId) =>
  (threadId: ThreadId) =>
    Effect.flatMap(projections.getThread(threadId), (thread) => callerOfThread(thread, machine));

/** Offers every extension a thread's folder, its agent and its end, such as the terminal to start a shell there and close it. */
export const register = (
  machine: EnvironmentId,
  keepOut: NonNullable<Workspaces.Implementation["keepOut"]>,
  signIn: NonNullable<Workspaces.Implementation["signIn"]>,
) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const projects = yield* ProjectStore.ProjectStoreV2;
    const events = yield* OrchestrationEventStore.OrchestrationEventStore;
    const importer = yield* ThreadImportService.ThreadImportService;
    const threads = yield* ThreadManagementService.ThreadManagementService;
    const workspaces = yield* ThreadWorkspaces.ThreadWorkspaces;
    const context = yield* Effect.context<
      ProjectStore.ProjectStoreV2 | EventSink.EventSinkV2 | SqlClient.SqlClient
    >();
    const privateFolder = Effect.scoped(workspaces.prepare({ folder: null, workspace: undefined }));
    const sink = yield* EventSink.EventSinkV2;
    const appendHistory = Effect.fn(function* (
      threadId: ThreadId,
      messages: ReadonlyArray<ImportedHistory.ImportedHistoryMessage>,
    ) {
      const records = yield* threads
        .getThreadRecords(threadId, ["runs", "turnItems"])
        .pipe(Effect.mapError((error) => error.message));
      if (records.runs.length > 0) return 0;
      const ownPrefix = `${ThreadImportService.IMPORT_EVENT_PREFIX}:turn-item:${threadId}:`;
      const imported = records.turnItems.filter((item) => item.id.startsWith(ownPrefix));
      if (messages.length <= imported.length) return 0;
      const last = imported.reduce<(typeof imported)[number] | undefined>(
        (latest, item) => (latest === undefined || item.ordinal > latest.ordinal ? item : latest),
        undefined,
      );
      const lastText = last !== undefined && "text" in last ? last.text : undefined;
      if (last !== undefined && lastText !== messages[imported.length - 1]?.text) {
        return yield* Effect.fail(
          "Its history changed in the source after it was imported, so newer messages were not added.",
        );
      }
      yield* sink
        .write({
          events: messages.slice(imported.length).flatMap((message, offset) =>
            ImportedHistory.importedMessageEvents({
              prefix: ThreadImportService.IMPORT_EVENT_PREFIX,
              threadId,
              index: imported.length + offset,
              message,
            }),
          ),
        })
        .pipe(Effect.mapError((error) => error.message));
      return messages.length - imported.length;
    });
    const exists = (threadId: string) =>
      ThreadFolders.ofThread(threadId).pipe(
        Effect.map((folders) => folders.length > 0),
        Effect.provideService(SqlClient.SqlClient, sql),
        Effect.orElseSucceed(() => true),
      );
    const implementation: Workspaces.Implementation = {
      thread: (threadId) =>
        Effect.gen(function* () {
          const [folder] = yield* ThreadFolders.ofThread(threadId);
          if (folder === undefined) return undefined;
          const thread = yield* projections.getThread(yield* decodeThreadId(threadId));
          const { lineage } = thread;
          const workspace: Workspaces.Workspace = {
            folder,
            agent: yield* callerOfThread(thread, machine),
            projectId: thread.projectId,
            ...(lineage.relationshipToParent === "subagent" && lineage.parentThreadId !== null
              ? { delegatedBy: lineage.parentThreadId }
              : {}),
          };
          return workspace;
        }).pipe(
          Effect.provideService(SqlClient.SqlClient, sql),
          Effect.orElseSucceed(() => undefined),
        ),
      projectExists: (projectId) =>
        decodeProjectId(projectId).pipe(
          Effect.flatMap(projects.getShell),
          Effect.map(Option.isSome),
          Effect.orElseSucceed(() => false),
        ),
      projectScript: (projectId, scriptId) =>
        decodeProjectId(projectId).pipe(
          Effect.flatMap(projects.getShell),
          Effect.map(Option.filter(isUserProject)),
          Effect.map((project) =>
            Option.getOrUndefined(project)?.scripts.find((item) => item.id === scriptId),
          ),
          Effect.orElseSucceed(() => undefined),
        ),
      linkedThreads: (items, projectId) =>
        ThreadLinks.linkedThreads(items, projectId).pipe(
          Effect.provideService(SqlClient.SqlClient, sql),
          Effect.orElseSucceed(() => new Map<string, string>()),
        ),
      importThread: (input) =>
        Effect.gen(function* () {
          const projectId =
            input.projectId === null
              ? scratchProjectId
              : yield* decodeProjectId(input.projectId).pipe(
                  Effect.mapError((error) => error.message),
                );
          const modelSelection = yield* decodeModelSelection(input.modelSelection).pipe(
            Effect.mapError((error) => error.message),
          );
          const nowIso = DateTime.formatIso(yield* DateTime.now);
          const fallbackAt = IsoDateTime.make(nowIso);
          const messages = input.messages.map((message) => {
            const parsed = decodeIsoDateTime(message.createdAt);
            return {
              role: message.role,
              text: message.text,
              createdAt: Option.isSome(parsed) ? parsed.value : fallbackAt,
            };
          });
          const title = TrimmedNonEmptyString.make(input.title.trim() || "Imported thread");
          const result = yield* importer
            .importThread({
              source: {
                environmentId: EnvironmentId.make(`import:${input.source}`),
                threadId: ThreadId.make(input.sourceThreadId),
                handoffId: "import-v1",
              },
              projectId,
              title,
              modelSelection,
              runtimeMode: input.accessMode,
              interactionMode: "default",
              linkOrigin: undefined,
              messages,
              ...(input.projectId === null
                ? {
                    workspace: () =>
                      privateFolder.pipe(
                        Effect.map((prepared) => ({
                          worktreePath: prepared.agentFolder,
                          branch: null,
                          undo: workspaces.discard({ folder: null, prepared }),
                        })),
                        Effect.mapError(
                          ({ message }) =>
                            new OrchestratorMcpFailure({ code: "orchestration_error", message }),
                        ),
                      ),
                  }
                : {}),
            })
            .pipe(Effect.mapError((error) => error.message));
          if (result.created) {
            if (input.pinned) {
              yield* threads
                .dispatch({
                  type: "thread.pin",
                  commandId: CommandId.make(`import:pin:${result.threadId}`),
                  threadId: result.threadId,
                })
                .pipe(Effect.ignore);
            }
            if (input.settled) {
              yield* threads
                .dispatch({
                  type: "thread.settle",
                  commandId: CommandId.make(`import:settle:${result.threadId}`),
                  threadId: result.threadId,
                })
                .pipe(Effect.ignore);
            }
          }
          const appended = result.created ? 0 : yield* appendHistory(result.threadId, messages);
          return { threadId: result.threadId, created: result.created, appended };
        }),
      toNoProject: (id) =>
        Effect.gen(function* () {
          const projectId = yield* decodeProjectId(id);
          const stayed: Array<string> = [];
          for (const { threadId, title } of yield* ProjectRecords.threads(projectId)) {
            const thread = yield* projections.getThread(threadId);
            const prepared = yield* privateFolder;
            const moved = yield* threads
              .dispatch({
                type: "thread.workspace.move",
                commandId: CommandId.make(`command:no-project:${NodeCrypto.randomUUID()}`),
                threadId,
                projectId: prepared.projectId,
                worktreePath: prepared.agentFolder,
                expectedProjectId: thread.projectId,
                expectedWorktreePath: thread.worktreePath,
              })
              .pipe(
                Effect.tapError(() => workspaces.discard({ folder: null, prepared })),
                Effect.result,
              );
            if (Result.isFailure(moved)) {
              stayed.push(`Kept thread ${title} in its project: ${moved.failure.message}`);
            }
          }
          if (stayed.length === 0) yield* ProjectRecords.remove(projectId);
          return stayed;
        }).pipe(
          Effect.provideContext(context),
          Effect.mapError((error) => error.message),
        ),
      removed: (known) =>
        Stream.unwrap(
          Effect.gen(function* () {
            const after = yield* events.latestApplicationSequence;
            const here = yield* Effect.forEach(known, exists);
            const gone = known.filter((_, index) => !here[index]);
            const deleted = events.streamProjectedApplicationEvents({
              afterSequence: after,
              filter: (stored) => "event" in stored && stored.event.type === "thread.deleted",
              project: (stored) => ({
                sequence: stored.sequence,
                threadId: "event" in stored ? stored.event.threadId : "",
              }),
            });
            return Stream.concat(
              Stream.fromIterable(gone),
              Stream.map(deleted, ({ threadId }) => threadId),
            );
          }),
        ).pipe(Stream.orDie),
      keepOut,
      signIn,
    };
    yield* ExtensionPoint.offer(Workspaces.point, {
      descriptor: { title: "Threads" },
      implementation,
    });
  });
