// A provider adapter for tests that emits exactly the events a test hands each turn.

import {
  MessageId,
  type OrchestrationV2ProviderCapabilities,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2TurnItem,
  type ProviderDriverKind,
  type ProviderInstanceId,
  ProviderThreadId,
  ProviderTurnId,
  RuntimeRequestId,
  type ThreadId,
} from "@unblock/orchestration-contracts";
import * as IdAllocator from "@unblock/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@unblock/provider-core/server/McpProviderSessions";
import * as ProviderContinuationRequests from "@unblock/provider-core/server/ProviderContinuationRequests";
import type { McpProviderSessionConfig } from "@unblock/provider-core/server/mcpSession";
import { unblockOrchestrationSystemPrompt } from "@unblock/provider-core/server/orchestrationInstructions";
import * as ProviderAdapter from "@unblock/provider-core/server/ProviderAdapter";
import { buildRuntimeInstructions } from "@unblock/provider-core/server/runtimeInstructions";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

import { resolveAttachmentPath } from "../../attachmentStore.ts";
import * as ServerConfig from "../../config.ts";

type TurnInput = ProviderAdapter.ProviderAdapterV2TurnInput;
type AdapterEvent = ProviderAdapter.ProviderAdapterV2Event;
type ItemBaseField =
  | "id"
  | "threadId"
  | "runId"
  | "nodeId"
  | "providerThreadId"
  | "providerTurnId"
  | "nativeItemRef"
  | "parentItemId"
  | "ordinal"
  | "status"
  | "title"
  | "startedAt"
  | "completedAt"
  | "updatedAt";
/** A turn item without the fields every item shares, which the turn fills in. */
export type ItemBody = OrchestrationV2TurnItem extends infer Item
  ? Item extends OrchestrationV2TurnItem
    ? Omit<Item, ItemBaseField>
    : never
  : never;

export interface ScriptedTurn {
  readonly input: TurnInput;
  /** The folder the turn works in, as a real agent would be started in it. */
  readonly cwd: string | null;
  /** The thread's MCP session when the turn started, as a real agent is given it. */
  readonly mcp: McpProviderSessionConfig | undefined;
  /** Where the message's attachments are stored, as a real adapter finds them; null for one it cannot. */
  readonly attachmentPaths: ReadonlyArray<string | null>;
  /** The instructions a real agent would be given beside its prompt. */
  readonly instructions: string;
  /** Whether the agent would be asked to suggest the next prompt once the turn completes. */
  readonly promptSuggestions: boolean;
  readonly providerTurnId: ProviderTurnId;
  readonly emit: (event: AdapterEvent) => Effect.Effect<void>;
  readonly assistantText: (input: {
    readonly itemId: string;
    readonly text: string;
    readonly completed: boolean;
  }) => Effect.Effect<void>;
  readonly command: (input: {
    readonly itemId: string;
    readonly command: string;
    readonly output?: string;
    readonly completed: boolean;
  }) => Effect.Effect<void>;
  /** Any other turn item, as a tool call of the turn. */
  readonly item: (input: {
    readonly itemId: string;
    readonly title: string | null;
    readonly completed: boolean;
    readonly body: ItemBody;
  }) => Effect.Effect<void>;
  /** An approval, or with `question` a question for the user. */
  readonly requestApproval: (
    nativeRequestId: string,
    question?: string,
  ) => Effect.Effect<RuntimeRequestId>;
  readonly complete: Effect.Effect<void>;
  /** From now on an interrupt returns without ending the turn, as when its terminal is lost. */
  readonly ignoreInterrupts: Effect.Effect<void>;
  /** Fails the session's event stream, as a provider runtime that dies. */
  readonly crash: Effect.Effect<void>;
  /** From now on the session's events wait to be sent until `releaseEvents`. */
  readonly holdEvents: Effect.Effect<void>;
  readonly releaseEvents: Effect.Effect<void>;
}

export interface ScriptedProvider {
  readonly adapter: Effect.Effect<
    ProviderAdapter.ProviderAdapterV2["Service"],
    never,
    McpProviderSessions.McpProviderSessions | ServerConfig.ServerConfig
  >;
  readonly turns: Queue.Dequeue<ScriptedTurn>;
  /** Wakes the thread as a background task that finished would, with `text` as the message. */
  readonly wake: (threadId: ThreadId, text: string) => Effect.Effect<void>;
  readonly steers: Queue.Dequeue<ProviderAdapter.ProviderAdapterV2SteerInput>;
  readonly responses: Queue.Dequeue<ProviderAdapter.ProviderAdapterV2RuntimeRequestResponseInput>;
}

export const make = Effect.fn("ScriptedProvider.make")(function* (options: {
  readonly instanceId: ProviderInstanceId;
  readonly driver: ProviderDriverKind;
  readonly capabilities: OrchestrationV2ProviderCapabilities;
}) {
  const { instanceId, driver, capabilities } = options;
  const turns = yield* Queue.unbounded<ScriptedTurn>();
  const steers = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2SteerInput>();
  const responses =
    yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2RuntimeRequestResponseInput>();
  const nativeRef = (nativeId: string) => ({ driver, nativeId, strength: "strong" as const });
  let continuations:
    | Effect.Success<typeof ProviderContinuationRequests.ProviderContinuationRequests>
    | undefined;

  const openSession =
    (
      mcpSessions: McpProviderSessions.McpProviderSessions["Service"],
      attachmentsDir: string,
    ): ProviderAdapter.ProviderAdapterV2["Service"]["openSession"] =>
    (input) =>
      Effect.gen(function* () {
        const events = yield* Queue.unbounded<
          AdapterEvent,
          ProviderAdapter.ProviderAdapterEventStreamError
        >();
        let heldEvents: Array<AdapterEvent> | undefined;
        const emit = (event: AdapterEvent) =>
          Effect.suspend(() => {
            if (heldEvents === undefined) return Queue.offer(events, event).pipe(Effect.asVoid);
            heldEvents.push(event);
            return Effect.void;
          });
        const sessionNow = yield* DateTime.now;
        const running = new Map<ProviderTurnId, TurnInput>();
        const ignoringInterrupts = new Set<ProviderTurnId>();

        const turnUpdated = (turn: TurnInput, status: "running" | "completed" | "interrupted") =>
          Effect.gen(function* () {
            const now = yield* DateTime.now;
            yield* emit({
              type: "provider_turn.updated",
              driver,
              providerTurn: {
                id: providerTurnIdOf(turn),
                providerThreadId: turn.providerThread.id,
                nodeId: turn.rootNodeId,
                runAttemptId: turn.attemptId,
                nativeTurnRef: nativeRef(`native-turn:${turn.attemptId}`),
                ordinal: turn.providerTurnOrdinal,
                status,
                startedAt: now,
                completedAt: status === "running" ? null : now,
              },
            });
          });

        const finish = (turn: TurnInput, status: "completed" | "interrupted") =>
          Effect.gen(function* () {
            const providerTurnId = providerTurnIdOf(turn);
            if (!running.delete(providerTurnId)) return;
            yield* turnUpdated(turn, status);
            yield* emit({
              type: "turn.terminal",
              driver,
              providerThreadId: turn.providerThread.id,
              providerTurnId,
              runOrdinal: turn.runOrdinal,
              status,
              failure: null,
              threadDisposition: "reusable",
            });
          });

        const scriptTurn = (
          turn: TurnInput,
          mcp: McpProviderSessionConfig | undefined,
          promptSuggestions: boolean,
        ): ScriptedTurn => {
          const providerTurnId = providerTurnIdOf(turn);
          let ordinal = 0;
          const firstSeen = new Map<string, { ordinal: number; startedAt: DateTime.Utc }>();
          const itemBase = (itemId: string, completed: boolean) =>
            Effect.gen(function* () {
              const now = yield* DateTime.now;
              let first = firstSeen.get(itemId);
              if (first === undefined) {
                ordinal += 1;
                first = { ordinal: turn.providerTurnOrdinal * 10_000 + ordinal, startedAt: now };
                firstSeen.set(itemId, first);
              }
              return {
                id: IdAllocator.derive.turnItemFromProviderItem({ driver, nativeItemId: itemId }),
                threadId: turn.threadId,
                runId: turn.runId,
                nodeId: IdAllocator.derive.nodeFromProviderItem({ driver, nativeItemId: itemId }),
                providerThreadId: turn.providerThread.id,
                providerTurnId,
                nativeItemRef: nativeRef(itemId),
                parentItemId: null,
                ordinal: first.ordinal,
                status: completed ? ("completed" as const) : ("running" as const),
                title: null,
                startedAt: first.startedAt,
                completedAt: completed ? now : null,
                updatedAt: now,
              };
            });
          const node = (
            base: Effect.Success<ReturnType<typeof itemBase>>,
            kind: "assistant_message" | "tool_call",
          ) =>
            emit({
              type: "node.updated",
              driver,
              node: {
                id: base.nodeId,
                threadId: turn.threadId,
                runId: turn.runId,
                parentNodeId: turn.rootNodeId,
                rootNodeId: turn.rootNodeId,
                kind,
                status: base.status,
                countsForRun: false,
                providerThreadId: turn.providerThread.id,
                providerTurnId,
                nativeItemRef: base.nativeItemRef,
                runtimeRequestId: null,
                checkpointScopeId: null,
                startedAt: base.startedAt,
                completedAt: base.completedAt,
              },
            });
          const item = (turnItem: OrchestrationV2TurnItem) =>
            emit({ type: "turn_item.updated", driver, turnItem });

          return {
            input: turn,
            cwd: turn.runtimePolicy.cwd,
            mcp,
            attachmentPaths: turn.message.attachments.map((attachment) =>
              resolveAttachmentPath({ attachmentsDir, attachment }),
            ),
            instructions: [
              buildRuntimeInstructions({ harness: "Scripted agent", pullRequestLinking: false }),
              unblockOrchestrationSystemPrompt(mcp !== undefined, false, false)?.trim() ?? "",
            ].join("\n\n"),
            promptSuggestions,
            providerTurnId,
            emit,
            assistantText: ({ itemId, text, completed }) =>
              Effect.gen(function* () {
                const base = yield* itemBase(itemId, completed);
                const messageId = MessageId.make(
                  IdAllocator.derive.messageFromProviderItem({ driver, nativeItemId: itemId }),
                );
                yield* node(base, "assistant_message");
                yield* emit({
                  type: "message.updated",
                  driver,
                  message: {
                    createdBy: "agent",
                    creationSource: "provider",
                    id: messageId,
                    threadId: turn.threadId,
                    runId: turn.runId,
                    nodeId: base.nodeId,
                    role: "assistant",
                    text,
                    attachments: [],
                    streaming: !completed,
                    createdAt: base.startedAt,
                    updatedAt: base.updatedAt,
                  },
                });
                yield* item({
                  ...base,
                  type: "assistant_message",
                  messageId,
                  text,
                  streaming: !completed,
                });
              }),
            command: ({ itemId, command, output, completed }) =>
              Effect.gen(function* () {
                const base = yield* itemBase(itemId, completed);
                yield* node(base, "tool_call");
                yield* item({
                  ...base,
                  type: "command_execution",
                  input: command,
                  ...(output === undefined ? {} : { output }),
                });
              }),
            item: ({ itemId, title, completed, body }) =>
              Effect.gen(function* () {
                const base = yield* itemBase(itemId, completed);
                yield* node(base, "tool_call");
                yield* item({ ...base, title, ...body });
              }),
            requestApproval: (nativeRequestId, question) =>
              Effect.gen(function* () {
                const now = yield* DateTime.now;
                const requestId = RuntimeRequestId.make(`runtime-request:${nativeRequestId}`);
                const nodeId = IdAllocator.derive.approvalNode({ requestId });
                yield* emit({
                  type: "runtime_request.updated",
                  driver,
                  threadId: turn.threadId,
                  runtimeRequest: {
                    id: requestId,
                    nodeId,
                    providerTurnId,
                    nativeRequestRef: nativeRef(nativeRequestId),
                    kind: question === undefined ? "command" : "user_input",
                    status: "pending",
                    responseCapability: {
                      type: "live",
                      providerSessionId: input.providerSessionId,
                    },
                    createdAt: now,
                    resolvedAt: null,
                  },
                });
                yield* emit({
                  type: "node.updated",
                  driver,
                  node: {
                    id: nodeId,
                    threadId: turn.threadId,
                    runId: turn.runId,
                    parentNodeId: turn.rootNodeId,
                    rootNodeId: turn.rootNodeId,
                    kind: question === undefined ? "approval_request" : "user_input_request",
                    status: "waiting",
                    countsForRun: false,
                    providerThreadId: turn.providerThread.id,
                    providerTurnId,
                    nativeItemRef: null,
                    runtimeRequestId: requestId,
                    checkpointScopeId: null,
                    startedAt: now,
                    completedAt: null,
                  },
                });
                ordinal += 1;
                yield* item({
                  id: IdAllocator.derive.approvalTurnItem({ requestId }),
                  threadId: turn.threadId,
                  runId: turn.runId,
                  nodeId,
                  providerThreadId: turn.providerThread.id,
                  providerTurnId,
                  nativeItemRef: null,
                  parentItemId: null,
                  ordinal: turn.providerTurnOrdinal * 10_000 + ordinal,
                  status: "waiting",
                  title: null,
                  startedAt: now,
                  completedAt: null,
                  updatedAt: now,
                  ...(question === undefined
                    ? { type: "approval_request", requestId, requestKind: "command" }
                    : {
                        type: "user_input_request",
                        requestId,
                        questions: [{ id: "question", header: "Question", question, options: [] }],
                      }),
                });
                return requestId;
              }),
            complete: finish(turn, "completed"),
            ignoreInterrupts: Effect.sync(() => {
              ignoringInterrupts.add(providerTurnId);
            }),
            crash: Queue.fail(
              events,
              new ProviderAdapter.ProviderAdapterEventStreamError({
                driver,
                providerSessionId: input.providerSessionId,
                cause: "The scripted runtime crashed.",
              }),
            ).pipe(Effect.asVoid),
            holdEvents: Effect.sync(() => {
              heldEvents ??= [];
            }),
            releaseEvents: Effect.suspend(() => {
              const held = heldEvents ?? [];
              heldEvents = undefined;
              return Queue.offerAll(events, held).pipe(Effect.asVoid);
            }),
          };
        };

        const providerThreadFor = (threadId: ThreadId): OrchestrationV2ProviderThread => ({
          id: providerThreadIdOf(threadId),
          driver,
          providerInstanceId: instanceId,
          providerSessionId: input.providerSessionId,
          appThreadId: threadId,
          ownerNodeId: null,
          nativeThreadRef: nativeRef(`native-thread:${threadId}`),
          nativeConversationHeadRef: null,
          status: "idle",
          firstRunOrdinal: null,
          lastRunOrdinal: null,
          handoffIds: [],
          forkedFrom: null,
          createdAt: sessionNow,
          updatedAt: sessionNow,
        });

        return {
          instanceId,
          driver,
          providerSessionId: input.providerSessionId,
          providerSession: {
            id: input.providerSessionId,
            driver,
            providerInstanceId: instanceId,
            status: "ready",
            cwd: input.runtimePolicy.cwd ?? "/",
            model: input.modelSelection.model,
            capabilities,
            createdAt: sessionNow,
            updatedAt: sessionNow,
            lastError: null,
          },
          events: Stream.fromQueue(events),
          ensureThread: ({ threadId }) => Effect.succeed(providerThreadFor(threadId)),
          resumeThread: ({ providerThread }) => Effect.succeed(providerThread),
          startTurn: (turn) =>
            Effect.gen(function* () {
              running.set(providerTurnIdOf(turn), turn);
              yield* turnUpdated(turn, "running");
              yield* Queue.offer(
                turns,
                scriptTurn(
                  turn,
                  yield* mcpSessions.read(turn.threadId),
                  yield* input.promptSuggestions ?? Effect.succeed(false),
                ),
              );
            }),
          steerTurn: (steer) => Queue.offer(steers, steer).pipe(Effect.asVoid),
          interruptTurn: ({ providerTurnId }) =>
            Effect.gen(function* () {
              const turn = running.get(providerTurnId);
              if (turn !== undefined && !ignoringInterrupts.has(providerTurnId)) {
                yield* finish(turn, "interrupted");
              }
            }),
          respondToRuntimeRequest: (response) =>
            Queue.offer(responses, response).pipe(Effect.asVoid),
          readThreadSnapshot: () => Effect.die("The scripted provider keeps no thread snapshots."),
          rollbackThread: ({ providerThread }) =>
            Effect.succeed({ providerThread, messages: [], runtimeRequests: [] }),
          forkThread: () => Effect.die("The scripted provider cannot fork."),
        } satisfies ProviderAdapter.ProviderAdapterV2SessionRuntime;
      });

  return {
    adapter: Effect.gen(function* () {
      const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
      const { attachmentsDir } = yield* ServerConfig.ServerConfig;
      continuations = yield* ProviderContinuationRequests.ProviderContinuationRequests;
      return {
        instanceId,
        driver,
        getCapabilities: () => Effect.succeed(capabilities),
        planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
        openSession: openSession(mcpSessions, attachmentsDir),
      };
    }),
    turns,
    wake: (threadId, text) =>
      Effect.suspend(() =>
        continuations === undefined
          ? Effect.die("The scripted provider's adapter was not built.")
          : continuations.offer({
              threadId,
              providerThreadId: providerThreadIdOf(threadId),
              driver,
              detail: text,
              delivery: "message_text",
            }),
      ),
    steers,
    responses,
  } satisfies ScriptedProvider;
});

const providerThreadIdOf = (threadId: ThreadId) =>
  ProviderThreadId.make(`provider-thread:${threadId}`);

const providerTurnIdOf = (turn: TurnInput) =>
  ProviderTurnId.make(`provider-turn:${turn.attemptId}`);
