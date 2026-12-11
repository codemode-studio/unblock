import * as NodeURL from "node:url";

import {
  CommandId,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  MessageId,
  type ModelSelection,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2StoredEvent,
  ProviderDriverKind,
  ProviderInstanceId,
  type RunId,
  type ServerSettings,
  TextGenerationError,
  ThreadId,
} from "@unblock/orchestration-contracts";
import * as TextGenerationOperations from "@unblock/provider-core/server/textGenerationOperations";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import { TestClock } from "effect/testing";
import * as Tracer from "effect/Tracer";

import { CodexProviderCapabilitiesV2 } from "../orchestration-v2/Adapters/CodexAdapterV2.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ThreadSettlementService from "../orchestration-v2/ThreadSettlementService.ts";
import * as OrchestrationRuntime from "./OrchestrationRuntime.ts";
import * as ScriptedProvider from "./testing/ScriptedProvider.ts";
import * as ThreadWorkspaces from "./ThreadWorkspaces.ts";

const SCRATCH = NodeURL.fileURLToPath(new URL("../../../../.scratch/tmp/", import.meta.url));
const instanceId = ProviderInstanceId.make("scripted");
const helperId = ProviderInstanceId.make("helper");
const modelSelection = { instanceId, model: "scripted-model" };
const threadId = ThreadId.make("thread:first-slice");
const environmentId = EnvironmentId.make("environment:test");

type Event = OrchestrationV2DomainEvent;
type EventOf<T extends Event["type"]> = Event extends infer E
  ? E extends { readonly type: infer U }
    ? T extends U
      ? E
      : never
    : never
  : never;

const streamOf = Effect.fnUntraced(function* (id: ThreadId) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const events = yield* Queue.unbounded<OrchestrationV2StoredEvent>();
  yield* orchestrator.streamStoredEventsFrom({ threadId: id }).pipe(
    Stream.runForEach((stored) => Queue.offer(events, stored)),
    Effect.forkScoped,
  );
  const seen: Event[] = [];
  const until = <T extends Event["type"]>(
    type: T,
    predicate: (event: EventOf<T>) => boolean = () => true,
  ) =>
    Effect.gen(function* () {
      while (true) {
        const { event } = yield* Queue.take(events);
        seen.push(event);
        if (isType(event, type) && predicate(event)) return event;
      }
    });
  return { seen, until };
});

const threadStream = streamOf(threadId);

const isType = <T extends Event["type"]>(event: Event, type: T): event is EventOf<T> =>
  event.type === type;

type ThreadStream = Effect.Success<typeof threadStream>;

const dispatch = (command: Parameters<Orchestrator.OrchestratorV2["Service"]["dispatch"]>[0]) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    return yield* orchestrator.dispatch(command);
  });

const withRuntime = <A, E>(
  body: (
    provider: ScriptedProvider.ScriptedProvider,
    thread: ThreadStream,
  ) => Effect.Effect<
    A,
    E,
    | Orchestrator.OrchestratorV2
    | ThreadSettlementService.ThreadSettlementServiceV2
    | FileSystem.FileSystem
    | SqlClient.SqlClient
    | Scope.Scope
  >,
  options: {
    readonly title?: string;
    readonly writer?: OrchestrationRuntime.TextWriter;
    readonly helperWriter?: OrchestrationRuntime.TextWriter;
    readonly settings?: Effect.Effect<ServerSettings>;
    readonly settingsChanged?: Stream.Stream<void>;
  } = {},
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    yield* fs.makeDirectory(SCRATCH, { recursive: true });
    const baseDir = yield* fs.makeTempDirectoryScoped({
      directory: SCRATCH,
      prefix: "orchestration-runtime-",
    });
    const provider = yield* ScriptedProvider.make({
      instanceId,
      driver: ProviderDriverKind.make("scripted"),
      capabilities: CodexProviderCapabilitiesV2,
    });
    const helper = yield* ScriptedProvider.make({
      instanceId: helperId,
      driver: ProviderDriverKind.make("helper"),
      capabilities: CodexProviderCapabilitiesV2,
    });
    const layer = OrchestrationRuntime.layer({
      baseDir,
      cwd: baseDir,
      environmentId,
      adapters: Effect.gen(function* () {
        const adapters = yield* OrchestrationRuntime.Adapters;
        yield* adapters.add(yield* provider.adapter, {
          textGeneration: options.writer,
        });
        yield* adapters.add(yield* helper.adapter, {
          textGeneration: options.helperWriter,
        });
        return [];
      }),
      settings: options.settings ?? Effect.succeed(DEFAULT_SERVER_SETTINGS),
      ...(options.settingsChanged === undefined
        ? {}
        : { settingsChanged: options.settingsChanged }),
      mcp: Effect.succeed({
        issue: (request) =>
          Effect.succeed({
            config: {
              environmentId,
              threadId: request.threadId,
              providerSessionId: `mcp:${request.threadId}`,
              providerInstanceId: request.providerInstanceId,
              endpoint: "http://127.0.0.1/mcp",
              authorizationHeader: `Bearer mcp:${request.threadId}`,
              browserToolsAvailable: false,
            },
          }),
        resolve: () => Effect.undefined,
        revokeProviderSession: () => Effect.void,
        revokeThread: () => Effect.void,
        revokeAll: Effect.void,
      }),
    });
    return yield* Effect.gen(function* () {
      const thread = yield* threadStream;
      const workspaces = yield* ThreadWorkspaces.ThreadWorkspaces;
      const { projectId } = yield* workspaces.prepare({
        folder: baseDir,
        workspace: undefined,
      });
      yield* dispatch({
        type: "thread.create",
        commandId: CommandId.make("create"),
        threadId,
        projectId,
        title: options.title ?? "First slice",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: baseDir,
        createdBy: "user",
        creationSource: "web",
      });
      return yield* body(provider, thread);
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.provide(NodeServices.layer));

const sendMessage = (
  id: string,
  text: string,
  dispatchMode:
    | { readonly type: "start_immediately" }
    | { readonly type: "queue_after_active" }
    | { readonly type: "steer_active"; readonly targetRunId: RunId },
) =>
  dispatch({
    type: "message.dispatch",
    commandId: CommandId.make(`command:${id}`),
    threadId,
    messageId: MessageId.make(`message:${id}`),
    text,
    attachments: [],
    modelSelection,
    dispatchMode,
    createdBy: "user",
    creationSource: "web",
  });

const startFirstRun = (provider: ScriptedProvider.ScriptedProvider, thread: ThreadStream) =>
  Effect.gen(function* () {
    yield* sendMessage("first", "List the files", {
      type: "start_immediately",
    });
    const turn = yield* Queue.take(provider.turns);
    yield* thread.until("provider-turn.updated", (event) => event.payload.status === "running");
    return turn;
  });

const awaitRunEnd = (thread: ThreadStream, runId: RunId, status: "completed" | "interrupted") =>
  thread.until(
    "run.updated",
    (event) => event.payload.id === runId && event.payload.status === status,
  );

it.effect(
  "a message creates a thread and starts a run whose text and tool item stream in order",
  () =>
    withRuntime((provider, thread) =>
      Effect.gen(function* () {
        const turn = yield* startFirstRun(provider, thread);
        assert.strictEqual(turn.input.message.text, "List the files");

        const item = (type: "assistant_message" | "command_execution", status: string) =>
          thread.until(
            "turn-item.updated",
            (event) => event.payload.type === type && event.payload.status === status,
          );
        yield* turn.assistantText({
          itemId: "answer",
          text: "Looking.\n\n",
          completed: false,
        });
        yield* item("assistant_message", "running");
        yield* turn.command({ itemId: "ls", command: "ls", completed: false });
        yield* item("command_execution", "running");
        yield* turn.command({
          itemId: "ls",
          command: "ls",
          output: "README.md\n",
          completed: true,
        });
        yield* item("command_execution", "completed");
        yield* turn.assistantText({
          itemId: "answer",
          text: "Looking.\n\nOne file: README.md.",
          completed: true,
        });
        yield* turn.complete;
        yield* awaitRunEnd(thread, turn.input.runId, "completed");

        const stream = thread.seen.flatMap((event) =>
          event.type === "turn-item.updated" && event.payload.type === "assistant_message"
            ? [`text:${event.payload.text}`]
            : event.type === "turn-item.updated" && event.payload.type === "command_execution"
              ? [`tool:${event.payload.status}`]
              : [],
        );
        assert.deepStrictEqual(stream, [
          "text:Looking.\n\n",
          "tool:running",
          "tool:completed",
          "text:Looking.\n\nOne file: README.md.",
        ]);
      }),
    ),
);

it.effect(
  "a message sent during a run is queued, a steer reaches the turn, and the queue starts when the run ends",
  () =>
    withRuntime((provider, thread) =>
      Effect.gen(function* () {
        const first = yield* startFirstRun(provider, thread);

        yield* sendMessage("second", "Then run the tests", {
          type: "queue_after_active",
        });
        const queued = yield* thread.until(
          "run.created",
          (event) => event.payload.status === "queued",
        );
        assert.isTrue((yield* Queue.poll(provider.turns))._tag === "None");

        yield* sendMessage("steer", "Skip hidden files", {
          type: "steer_active",
          targetRunId: first.input.runId,
        });
        const steer = yield* Queue.take(provider.steers);
        assert.strictEqual(steer.message.text, "Skip hidden files");
        assert.strictEqual(steer.runId, first.input.runId);

        yield* first.complete;
        const second = yield* Queue.take(provider.turns);
        assert.strictEqual(second.input.runId, queued.payload.id);
        assert.strictEqual(second.input.message.text, "Then run the tests");
        yield* second.complete;
        yield* awaitRunEnd(thread, second.input.runId, "completed");
      }),
    ),
);

it.effect("an interrupt stops the run and the thread settles", () =>
  withRuntime((provider, thread) =>
    Effect.gen(function* () {
      const turn = yield* startFirstRun(provider, thread);

      yield* dispatch({
        type: "run.interrupt",
        commandId: CommandId.make("command:interrupt"),
        threadId,
        runId: turn.input.runId,
      });
      yield* awaitRunEnd(thread, turn.input.runId, "interrupted");

      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projection = yield* orchestrator.getThreadProjection(threadId);
      assert.deepStrictEqual(
        projection.runs.map((run) => run.status),
        ["interrupted"],
      );
      assert.deepStrictEqual(
        projection.providerTurns.map((providerTurn) => providerTurn.status),
        ["interrupted"],
      );
    }),
  ),
);

it.effect(
  "a provider approval reaches the user, the answer reaches the provider, and the run continues",
  () =>
    withRuntime((provider, thread) =>
      Effect.gen(function* () {
        const turn = yield* startFirstRun(provider, thread);

        const requestId = yield* turn.requestApproval("approve-ls");
        yield* thread.until(
          "runtime-request.updated",
          (event) => event.payload.id === requestId && event.payload.status === "pending",
        );

        yield* dispatch({
          type: "runtime-request.respond",
          commandId: CommandId.make("command:approve"),
          threadId,
          requestId,
          decision: "accept",
        });
        const response = yield* Queue.take(provider.responses);
        assert.strictEqual(response.requestId, requestId);
        assert.strictEqual(response.decision, "accept");
        yield* thread.until(
          "runtime-request.updated",
          (event) => event.payload.id === requestId && event.payload.status === "resolved",
        );

        yield* turn.assistantText({
          itemId: "answer",
          text: "Approved; listed.",
          completed: true,
        });
        yield* turn.complete;
        yield* awaitRunEnd(thread, turn.input.runId, "completed");
      }),
    ),
);

const STREAMED_PARAGRAPHS = 100;
const streamedParagraph = (n: number) =>
  `Paragraph ${String(n).padStart(3, "0")}. ${"Text streams in. ".repeat(58)}\n\n`;
const STREAMED_ANSWER_LENGTH = Array.from({ length: STREAMED_PARAGRAPHS }, (_, index) =>
  streamedParagraph(index + 1),
).join("").length;

const streamedTextCost = {
  rows: { today: 202, budget: 8 },
  bytes: { today: 10_469_797, budget: 4 * STREAMED_ANSWER_LENGTH },
};
const streamedTextCostHeldTo: "today" | "budget" = "today";

it.effect(
  "a 100-paragraph answer streamed over 50 seconds writes the text cost it is held to",
  () =>
    withRuntime((provider, thread) =>
      Effect.gen(function* () {
        const turn = yield* startFirstRun(provider, thread);
        let text = "";
        for (let n = 1; n <= STREAMED_PARAGRAPHS; n++) {
          text += streamedParagraph(n);
          const delivered = text;
          yield* turn.assistantText({ itemId: "answer", text, completed: false });
          yield* thread.until(
            "turn-item.updated",
            (event) =>
              event.payload.type === "assistant_message" && event.payload.text === delivered,
          );
          yield* TestClock.adjust("500 millis");
        }
        yield* turn.assistantText({ itemId: "answer", text, completed: true });
        yield* turn.complete;
        yield* awaitRunEnd(thread, turn.input.runId, "completed");

        const sql = yield* SqlClient.SqlClient;
        const [cost] = yield* sql<{ readonly rows: number; readonly bytes: number }>`
          SELECT COUNT(*) AS rows, COALESCE(SUM(LENGTH(payload_json)), 0) AS bytes
          FROM orchestration_events
          WHERE stream_id = ${threadId}
            AND (
              (event_type = 'message.updated' AND json_extract(payload_json, '$.role') = 'assistant')
              OR (event_type = 'turn-item.updated'
                AND json_extract(payload_json, '$.type') IN ('assistant_message', 'reasoning'))
            )`;
        assert.strictEqual(text.length, STREAMED_ANSWER_LENGTH);
        if (streamedTextCostHeldTo === "today") {
          assert.deepStrictEqual(cost, {
            rows: streamedTextCost.rows.today,
            bytes: streamedTextCost.bytes.today,
          });
        } else {
          assert.isAtMost(cost?.rows ?? Infinity, streamedTextCost.rows.budget);
          assert.isAtMost(cost?.bytes ?? Infinity, streamedTextCost.bytes.budget);
        }
      }),
    ),
);

const writing = (
  answer: () => Effect.Effect<string, TextGenerationError>,
  given: Array<ModelSelection | undefined> = [],
): OrchestrationRuntime.TextWriter => {
  const writer = TextGenerationOperations.fromRunner("test", (request) =>
    Effect.flatMap(answer(), (title) =>
      Schema.decodeUnknownEffect(request.outputSchema)({ title }).pipe(Effect.orDie),
    ),
  );
  return {
    ...writer,
    generateThreadTitle: (input) => {
      given.push(input.modelSelection);
      return writer.generateThreadTitle({ ...input, modelSelection });
    },
  };
};

const titled = (title: string, given?: Array<ModelSelection | undefined>) =>
  writing(() => Effect.succeed(title), given);

const sendFirstMessage = (text: string, titleSeed?: string) =>
  dispatch({
    type: "message.dispatch",
    commandId: CommandId.make("command:first"),
    threadId,
    messageId: MessageId.make("message:first"),
    text,
    ...(titleSeed === undefined ? {} : { titleSeed }),
    attachments: [],
    modelSelection,
    dispatchMode: { type: "defer_start" },
    createdBy: "user",
    creationSource: "web",
  });

const titleSettles = (thread: ThreadStream) =>
  thread.until("thread.metadata-updated", (event) => event.payload.titleRegeneration === null);

it.effect.each([
  {
    case: "the thread's own agent writes",
    own: "Own title",
    helper: "Helper title",
  },
  {
    case: "another agent writes when the thread's own cannot",
    own: undefined,
    helper: "Helper title",
  },
])("a new thread is titled from its seed, then by the agent: $case", ({ own, helper }) => {
  const given: Array<ModelSelection | undefined> = [];
  return withRuntime(
    (_provider, thread) =>
      Effect.gen(function* () {
        yield* sendFirstMessage("Name the files in this folder", "Name the files in this folder");
        const seeded = yield* thread.until(
          "thread.metadata-updated",
          (event) => event.payload.titleRegeneration != null,
        );
        assert.strictEqual(seeded.payload.title, "Name the files in this folder");
        const generated = yield* titleSettles(thread);
        assert.strictEqual(generated.payload.title, own ?? helper);
        assert.deepStrictEqual(given, [own === undefined ? undefined : modelSelection]);
      }),
    {
      title: "New thread",
      ...(own === undefined ? {} : { writer: titled(own, given) }),
      helperWriter: titled(helper, given),
    },
  );
});

it.effect("with no agent that writes, regenerating a title fails and keeps it", () =>
  withRuntime(
    (_provider, thread) =>
      Effect.gen(function* () {
        yield* sendFirstMessage("Name the files in this folder");
        yield* dispatch({
          type: "thread.metadata.update",
          commandId: CommandId.make("command:regenerate"),
          threadId,
          regenerateTitle: true,
        });
        const settled = yield* titleSettles(thread);
        assert.strictEqual(settled.payload.title, "New thread");
        assert.strictEqual(settled.payload.lastTitleRegeneration?.status, "failed");
        assert.strictEqual(
          settled.payload.lastTitleRegeneration?.message,
          "No available agent can write a title.",
        );
      }),
    { title: "New thread" },
  ),
);

it.effect("a title the user gives while one is being written is kept", () =>
  Effect.gen(function* () {
    const answers = yield* Queue.unbounded<Deferred.Deferred<string, TextGenerationError>>();
    const writer = writing(() =>
      Effect.gen(function* () {
        const answer = yield* Deferred.make<string, TextGenerationError>();
        yield* Queue.offer(answers, answer);
        return yield* Deferred.await(answer);
      }),
    );
    yield* withRuntime(
      (_provider, thread) =>
        Effect.gen(function* () {
          yield* sendFirstMessage("Name the files in this folder", "Name the files in this folder");
          const first = yield* Queue.take(answers);
          yield* dispatch({
            type: "thread.metadata.update",
            commandId: CommandId.make("command:rename"),
            threadId,
            title: "Mine",
          });
          yield* Deferred.succeed(first, "Generated title");
          yield* dispatch({
            type: "thread.metadata.update",
            commandId: CommandId.make("command:regenerate"),
            threadId,
            regenerateTitle: true,
          });
          yield* Deferred.fail(
            yield* Queue.take(answers),
            new TextGenerationError({
              operation: "generateThreadTitle",
              detail: "No answer.",
            }),
          );
          const settled = yield* thread.until(
            "thread.metadata-updated",
            (event) => event.payload.lastTitleRegeneration != null,
          );
          assert.strictEqual(settled.payload.title, "Mine");
          assert.strictEqual(settled.payload.lastTitleRegeneration?.status, "failed");
        }),
      { title: "New thread", writer },
    );
  }),
);

const settleAfter = (days: number | null): ServerSettings => ({
  ...DEFAULT_SERVER_SETTINGS,
  sidebarAutoSettleAfterDays: days,
  sidebarAutoSettleOnMerge: false,
});

const settledOverride = (id: ThreadId) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    return (yield* orchestrator.getThreadProjection(id)).thread.settledOverride;
  });

const idleFor = Effect.gen(function* () {
  yield* TestClock.adjust("1 day");
  yield* TestClock.adjust("1 minute");
});

it.effect(
  "a thread idle past the setting settles, a moved one too; one pinned, snoozed, running, asking, kept or moving is left alone",
  () =>
    withRuntime(
      (provider, thread) =>
        Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const { projectId } = (yield* orchestrator.getThreadProjection(threadId)).thread;
          const create = (id: ThreadId) =>
            dispatch({
              type: "thread.create",
              commandId: CommandId.make(`create:${id}`),
              threadId: id,
              projectId,
              title: id,
              modelSelection,
              runtimeMode: "full-access",
              interactionMode: "default",
              branch: null,
              worktreePath: null,
              createdBy: "user",
              creationSource: "web",
            });
          const send = (
            id: ThreadId,
            key: string,
            dispatchMode: {
              readonly type: "start_immediately" | "queue_after_active";
            },
          ) =>
            dispatch({
              type: "message.dispatch",
              commandId: CommandId.make(`command:${key}`),
              threadId: id,
              messageId: MessageId.make(`message:${key}`),
              text: key,
              attachments: [],
              modelSelection,
              dispatchMode,
              createdBy: "user",
              creationSource: "web",
            });
          const startRun = (id: ThreadId) =>
            Effect.gen(function* () {
              const events = yield* streamOf(id);
              yield* send(id, `${id}:first`, { type: "start_immediately" });
              const turn = yield* Queue.take(provider.turns);
              yield* events.until(
                "provider-turn.updated",
                (event) => event.payload.status === "running",
              );
              return { turn, events };
            });

          const pinned = ThreadId.make("thread:pinned");
          yield* create(pinned);
          yield* dispatch({
            type: "thread.pin",
            commandId: CommandId.make("pin"),
            threadId: pinned,
          });

          const snoozed = ThreadId.make("thread:snoozed");
          yield* create(snoozed);
          yield* dispatch({
            type: "thread.snooze",
            commandId: CommandId.make("snooze"),
            threadId: snoozed,
            snoozedUntil: new Date(30 * 24 * 60 * 60 * 1_000).toISOString(),
          });

          const kept = ThreadId.make("thread:kept");
          yield* create(kept);
          yield* dispatch({
            type: "thread.auto-settle.set",
            commandId: CommandId.make("keep"),
            threadId: kept,
            enabled: false,
          });

          const running = ThreadId.make("thread:running");
          yield* create(running);
          const runningRun = yield* startRun(running);
          yield* send(running, "running:queued", {
            type: "queue_after_active",
          });
          yield* runningRun.events.until(
            "run.created",
            (event) => event.payload.status === "queued",
          );

          const asking = ThreadId.make("thread:asking");
          yield* create(asking);
          const askingRun = yield* startRun(asking);
          const requestId = yield* askingRun.turn.requestApproval("approve");
          yield* askingRun.events.until(
            "runtime-request.updated",
            (event) => event.payload.id === requestId && event.payload.status === "pending",
          );

          const move = (id: ThreadId, steps: ReadonlyArray<"departing" | "departed">) =>
            Effect.gen(function* () {
              let expected: "departing" | "departed" | null = null;
              const to = { handoffId: `move:${id}`, environmentId, label: "bot-box" };
              for (const step of steps) {
                yield* dispatch({
                  type: "thread.handoff.update",
                  commandId: CommandId.make(`move:${id}:${step}`),
                  threadId: id,
                  expected,
                  handoff:
                    step === "departing"
                      ? { state: "departing", ...to }
                      : { state: "departed", ...to, threadId: id },
                });
                expected = step;
              }
            });

          const moving = ThreadId.make("thread:moving");
          yield* create(moving);
          yield* move(moving, ["departing"]);

          const moved = ThreadId.make("thread:moved");
          yield* create(moved);
          const movedEvents = yield* streamOf(moved);
          yield* move(moved, ["departing", "departed"]);

          yield* idleFor;
          yield* thread.until("thread.settled");
          yield* movedEvents.until("thread.settled");
          yield* (yield* ThreadSettlementService.ThreadSettlementServiceV2).drain;
          for (const id of [pinned, snoozed, kept, running, asking, moving]) {
            assert.strictEqual(yield* settledOverride(id), null, id);
          }

          yield* dispatch({
            type: "runtime-request.respond",
            commandId: CommandId.make("command:approve"),
            threadId: asking,
            requestId,
            decision: "accept",
          });
          yield* Queue.take(provider.responses);
          yield* askingRun.turn.complete;
          yield* awaitRunEnd(askingRun.events, askingRun.turn.input.runId, "completed");
          yield* runningRun.turn.complete;
          const queued = yield* Queue.take(provider.turns);
          yield* queued.complete;
          yield* awaitRunEnd(runningRun.events, queued.input.runId, "completed");
        }),
      { settings: Effect.succeed(settleAfter(1)) },
    ),
);

it.effect("settling by hand or by itself never runs the project's settle script", () =>
  Effect.gen(function* () {
    const scriptsDone = yield* Queue.unbounded<void>();
    const tracer = Tracer.make({
      span: (options) => {
        const span = new Tracer.NativeSpan(options);
        if (options.name !== "ThreadSettlementServiceV2.runSettleScript") return span;
        const end = span.end.bind(span);
        span.end = (endTime, exit) => {
          end(endTime, exit);
          Queue.offerUnsafe(scriptsDone, undefined);
        };
        return span;
      },
    });
    const marker = "settle-script-ran";
    yield* withRuntime(
      (_provider, thread) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const { projectId, worktreePath } = (yield* orchestrator.getThreadProjection(threadId))
            .thread;
          assert.isNotNull(worktreePath);
          const autoWorktree = `${worktreePath}/auto`;
          yield* fs.makeDirectory(autoWorktree);
          const auto = ThreadId.make("thread:auto");
          const autoEvents = yield* streamOf(auto);
          yield* dispatch({
            type: "thread.create",
            commandId: CommandId.make("create:auto"),
            threadId: auto,
            projectId,
            title: "Auto",
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: autoWorktree,
            createdBy: "user",
            creationSource: "web",
          });

          yield* dispatch({
            type: "thread.settle",
            commandId: CommandId.make("settle"),
            threadId,
          });
          yield* thread.until("thread.settled");
          yield* Queue.take(scriptsDone);
          yield* idleFor;
          yield* autoEvents.until("thread.settled");
          yield* Queue.take(scriptsDone);

          for (const [id, folder] of [
            [threadId, worktreePath],
            [auto, autoWorktree],
          ] as const) {
            assert.strictEqual(yield* settledOverride(id), "settled", id);
            assert.isFalse(yield* fs.exists(`${folder}/${marker}`), id);
          }
        }),
      {
        settings: Effect.succeed({
          ...settleAfter(1),
          defaultProjectScripts: [
            {
              id: "clean",
              name: "Clean",
              command: `touch ${marker}`,
              icon: "build",
              runOnWorktreeCreate: false,
              runOnSettle: true,
            },
          ],
        }),
      },
    ).pipe(Effect.withTracer(tracer));
  }),
);

it.effect("with the setting off nothing settles, and turning it on settles without a restart", () =>
  Effect.gen(function* () {
    const settings = yield* Ref.make(settleAfter(null));
    const changed = yield* Queue.unbounded<void>();
    yield* withRuntime(
      (_provider, thread) =>
        Effect.gen(function* () {
          yield* idleFor;
          yield* (yield* ThreadSettlementService.ThreadSettlementServiceV2).drain;
          assert.strictEqual(yield* settledOverride(threadId), null);

          yield* Ref.set(settings, settleAfter(1));
          yield* Queue.offer(changed, undefined);
          yield* thread.until("thread.settled");
        }),
      {
        settings: Ref.get(settings),
        settingsChanged: Stream.fromQueue(changed),
      },
    );
  }),
);
