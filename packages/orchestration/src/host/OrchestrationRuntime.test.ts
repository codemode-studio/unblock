import * as NodeURL from "node:url";

import {
  CommandId,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  MessageId,
  type ModelSelection,
  NodeId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2StoredEvent,
  type OrchestrationV2ThreadStreamItem,
  ProviderDriverKind,
  ProviderInstanceId,
  type RunId,
  type ServerSettings,
  TextGenerationError,
  ThreadId,
  TurnItemId,
} from "@unblock/orchestration-contracts";
import * as TextGenerationOperations from "@unblock/provider-core/server/textGenerationOperations";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";
import * as Statement from "effect/sql/Statement";
import * as Stream from "effect/Stream";
import { TestClock } from "effect/testing";
import * as Tracer from "effect/Tracer";

import { CodexProviderCapabilities } from "../orchestration/Adapters/CodexAdapterSupport.ts";
import * as Orchestrator from "../orchestration/Orchestrator.ts";
import { withLiveTextDeltas } from "../orchestration/ThreadStream.ts";
import { threadStreamEventItem } from "../orchestration/WireProjection.ts";
import * as AssistantTextHub from "./assistant-text-hub.ts";
import * as OrchestrationRuntime from "./OrchestrationRuntime.ts";
import * as ScriptedProvider from "./testing/scripted-provider.ts";
import * as TextWriter from "./text-writer.ts";
import { unservedMcp } from "./testing/unserved-mcp.ts";
import * as ThreadWorkspaces from "./thread-workspaces.ts";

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

class Suspension extends Context.Service<
  Suspension,
  { readonly suspend: (duration: Duration.Input) => Effect.Effect<void> }
>()("un/orchestration/host/OrchestrationRuntime.test/Suspension") {}

/** Runs `effect` on a test clock whose time can pass without its timers. */
const suspendable = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  TestClock.testClockWith((clock) => {
    let suspended = 0;
    const millis = () => clock.currentTimeMillisUnsafe() + suspended;
    const nanos = () => clock.currentTimeNanosUnsafe() + BigInt(suspended) * 1_000_000n;
    return effect.pipe(
      Effect.provideService(Suspension, {
        suspend: (duration) => Effect.sync(() => void (suspended += Duration.toMillis(duration))),
      }),
      Effect.provideService(Clock.Clock, {
        ...clock,
        currentTimeMillisUnsafe: millis,
        currentTimeMillis: Effect.sync(millis),
        currentTimeNanosUnsafe: nanos,
        currentTimeNanos: Effect.sync(nanos),
      }),
    );
  });

const withRuntime = <A, E>(
  body: (
    provider: ScriptedProvider.ScriptedProvider,
    thread: ThreadStream,
    helper: ScriptedProvider.ScriptedProvider,
  ) => Effect.Effect<
    A,
    E,
    | AssistantTextHub.AssistantTextHub
    | Orchestrator.OrchestratorV2
    | OrchestrationRuntime.ThreadSettlement
    | FileSystem.FileSystem
    | SqlClient.SqlClient
    | Scope.Scope
    | Suspension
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
      capabilities: CodexProviderCapabilities,
    });
    const helper = yield* ScriptedProvider.make({
      instanceId: helperId,
      driver: ProviderDriverKind.make("helper"),
      capabilities: CodexProviderCapabilities,
    });
    const layer = OrchestrationRuntime.layer({
      baseDir,
      kernelHome: baseDir,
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
      mcp: unservedMcp(environmentId),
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
      return yield* body(provider, thread, helper);
    }).pipe(Effect.provide(layer));
  }).pipe(suspendable, Effect.provide(NodeServices.layer));

const sendMessage = (
  id: string,
  text: string,
  dispatchMode:
    | { readonly type: "start_immediately" }
    | { readonly type: "queue_after_active" }
    | { readonly type: "steer_active"; readonly targetRunId: RunId },
  selection: ModelSelection = modelSelection,
) =>
  dispatch({
    type: "message.dispatch",
    commandId: CommandId.make(`command:${id}`),
    threadId,
    messageId: MessageId.make(`message:${id}`),
    text,
    attachments: [],
    modelSelection: selection,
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

const awaitRunEnd = (
  thread: ThreadStream,
  runId: RunId,
  status: "completed" | "interrupted" | "failed",
) =>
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
        assert.isFalse(turn.promptSuggestions);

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

it.effect("stopping a selected run succeeds if the provider finishes it during dispatch", () =>
  withRuntime((provider, thread) =>
    Effect.gen(function* () {
      const turn = yield* startFirstRun(provider, thread);
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const commandId = CommandId.make("command:stop-selected");
      const runId = turn.input.runId;
      const finish = yield* Effect.cached(
        turn.complete.pipe(Effect.andThen(awaitRunEnd(thread, runId, "completed")), Effect.orDie),
      );
      yield* orchestrator
        .interruptRunFollowingRestart({ type: "run.interrupt", commandId, threadId, runId })
        .pipe(
          Effect.provideService(Statement.CurrentTransformer, (statement) =>
            statement.compile()[1].includes(commandId)
              ? Effect.as(finish, statement)
              : Effect.succeed(statement),
          ),
        );
      const { runs } = yield* orchestrator.getThreadProjection(threadId);
      assert.deepStrictEqual(
        runs.map((run) => run.status),
        ["completed"],
      );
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

const liveTexts = Effect.gen(function* () {
  const hub = yield* AssistantTextHub.AssistantTextHub;
  const texts = yield* Queue.unbounded<AssistantTextHub.LiveText>();
  yield* (yield* hub.subscribe(threadId)).pipe(
    Stream.runForEach((frame) => Queue.offerAll(texts, frame.texts)),
    Effect.forkScoped,
  );
  return (text: string) =>
    Effect.gen(function* () {
      const seen: Array<string> = [];
      while (true) {
        const live = yield* Queue.take(texts);
        seen.push(live.text);
        if (live.target === "turn-item" && live.text === text) return seen;
      }
    });
});

const liveClient = Effect.gen(function* () {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const hub = yield* AssistantTextHub.AssistantTextHub;
  const texts = new Map<string, string>();
  const shown = yield* Queue.unbounded<string>();
  const textAfter = (item: OrchestrationV2ThreadStreamItem) => {
    if (
      item.kind === "event" &&
      item.event.type === "message.updated" &&
      item.event.payload.role === "assistant"
    ) {
      return { id: item.event.payload.id, text: item.event.payload.text };
    }
    if (item.kind !== "text-delta" || item.target !== "message") return undefined;
    const text = texts.get(item.id);
    return text === undefined || text.length !== item.offset
      ? undefined
      : { id: item.id, text: text + item.chunk };
  };
  yield* withLiveTextDeltas(
    Stream.merge(
      orchestrator.streamStoredEventsFrom({ threadId }).pipe(Stream.map(threadStreamEventItem)),
      yield* hub.subscribe(threadId),
      { haltStrategy: "left" },
    ),
    (target, id) => hub.latest(threadId, target, id),
  ).pipe(
    Stream.runForEach((item) => {
      const after = textAfter(item);
      if (after === undefined) return Effect.void;
      texts.set(after.id, after.text);
      return Queue.offer(shown, after.text);
    }),
    Effect.forkScoped,
  );
  return (text: string) =>
    Effect.gen(function* () {
      while ((yield* Queue.take(shown)) !== text);
    });
});

const storedAnswerTexts = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ readonly type: string; readonly text: string }>`
    SELECT event_type AS type, json_extract(payload_json, '$.text') AS text
    FROM orchestration_events
    WHERE stream_id = ${threadId}
      AND (
        (event_type = 'message.updated' AND json_extract(payload_json, '$.role') = 'assistant')
        OR (event_type = 'turn-item.updated'
          AND json_extract(payload_json, '$.type') = 'assistant_message')
      )
    ORDER BY sequence`;
  return rows.map((row) => `${row.type}: ${row.text}`);
});

const storedAnswer = Effect.gen(function* () {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const projection = yield* orchestrator.getThreadProjection(threadId);
  return {
    message: projection.messages
      .filter((message) => message.role === "assistant")
      .map(({ text, streaming }) => ({ text, streaming })),
    turnItem: projection.turnItems.flatMap((item) =>
      item.type === "assistant_message"
        ? [{ text: item.text, streaming: item.streaming, status: item.status }]
        : [],
    ),
  };
});

const A = "Paragraph A.\n\n";
const AB = `${A}Paragraph B.\n\n`;

const settleAfterInterrupt = (turn: ScriptedProvider.ScriptedTurn) =>
  dispatch({
    type: "thread.background-work.settle",
    commandId: CommandId.make("command:settle"),
    threadId,
    providerThreadId: turn.input.providerThread.id,
    providerTurnId: turn.providerTurnId,
  });

const deliverAB = (
  turn: ScriptedProvider.ScriptedTurn,
  delivered: (text: string) => Effect.Effect<void>,
) =>
  Effect.gen(function* () {
    yield* turn.assistantText({ itemId: "answer", text: A, completed: false });
    yield* delivered(A);
    yield* TestClock.adjust("500 millis");
    yield* turn.assistantText({ itemId: "answer", text: AB, completed: false });
    yield* delivered(AB);
  });

it.effect.each([
  { ending: "the turn ends without a final snapshot", status: "completed" },
  { ending: "Stop ends the turn", status: "interrupted" },
  { ending: "Stop ends the turn while an approval waits", status: "interrupted" },
  { ending: "Stop settles a turn whose terminal is lost", status: "interrupted" },
  { ending: "the provider fails the turn", status: "failed" },
  { ending: "the provider runtime crashes", status: "failed" },
] as const)(
  "text delivered and not yet stored is kept, and the answer closed, when $ending",
  ({ ending, status }) =>
    withRuntime((provider, thread) =>
      Effect.gen(function* () {
        const delivered = yield* liveTexts;
        const turn = yield* startFirstRun(provider, thread);
        yield* deliverAB(turn, delivered);
        assert.deepStrictEqual(yield* storedAnswerTexts, [
          `message.updated: ${A}`,
          `turn-item.updated: ${A}`,
        ]);

        const interrupt = dispatch({
          type: "run.interrupt",
          commandId: CommandId.make("command:interrupt"),
          threadId,
          runId: turn.input.runId,
        });
        if (ending === "the turn ends without a final snapshot") yield* turn.complete;
        if (ending === "Stop ends the turn") yield* interrupt;
        if (ending === "Stop ends the turn while an approval waits") {
          const requestId = yield* turn.requestApproval("approve-ls");
          yield* thread.until(
            "runtime-request.updated",
            (event) => event.payload.id === requestId && event.payload.status === "pending",
          );
          yield* interrupt;
        }
        if (ending === "Stop settles a turn whose terminal is lost") {
          yield* turn.ignoreInterrupts;
          yield* interrupt;
          yield* settleAfterInterrupt(turn);
        }
        if (ending === "the provider fails the turn") {
          yield* turn.emit({
            type: "turn.terminal",
            driver: turn.input.providerThread.driver,
            providerThreadId: turn.input.providerThread.id,
            providerTurnId: turn.providerTurnId,
            runOrdinal: turn.input.runOrdinal,
            failureItemOrdinal: turn.input.providerTurnOrdinal * 100 + 50,
            status: "failed",
            failure: {
              class: "unknown",
              message: "The agent failed.",
              code: null,
              retryable: null,
            },
            threadDisposition: "reusable",
          });
        }
        if (ending === "the provider runtime crashes") yield* turn.crash;
        yield* awaitRunEnd(thread, turn.input.runId, status);

        assert.deepStrictEqual(yield* storedAnswer, {
          message: [{ text: AB, streaming: false }],
          turnItem: [{ text: AB, streaming: false, status }],
        });
      }),
    ),
);

it.effect(
  "delivered text waits at most 30 seconds to be stored, as one store, even while the agent waits",
  () =>
    withRuntime((provider, thread) =>
      Effect.gen(function* () {
        const delivered = yield* liveTexts;
        const turn = yield* startFirstRun(provider, thread);
        let text = A;
        yield* turn.assistantText({ itemId: "answer", text, completed: false });
        yield* delivered(text);
        for (let n = 1; n <= 60; n++) {
          yield* TestClock.adjust("500 millis");
          text += `Paragraph ${n}.\n\n`;
          yield* turn.assistantText({ itemId: "answer", text, completed: false });
          yield* delivered(text);
        }
        const requestId = yield* turn.requestApproval("approve-ls");
        yield* thread.until(
          "runtime-request.updated",
          (event) => event.payload.id === requestId && event.payload.status === "pending",
        );
        assert.deepStrictEqual(yield* storedAnswerTexts, [
          `message.updated: ${A}`,
          `turn-item.updated: ${A}`,
        ]);

        yield* TestClock.adjust("500 millis");
        const checkpoint = text;
        yield* thread.until(
          "turn-item.updated",
          (event) =>
            event.payload.type === "assistant_message" && event.payload.text === checkpoint,
        );
        assert.deepStrictEqual(yield* storedAnswerTexts, [
          `message.updated: ${A}`,
          `turn-item.updated: ${A}`,
          `message.updated: ${checkpoint}`,
          `turn-item.updated: ${checkpoint}`,
        ]);
      }),
    ),
);

it.effect.each([
  { after: "the final snapshot", last: `${AB}Done.`, streaming: false },
  { after: "a rewrite", last: "Rewritten.\n\n", streaming: true },
] as const)("a store due after $after never brings older text back", ({ last, streaming }) =>
  withRuntime((provider, thread) =>
    Effect.gen(function* () {
      const delivered = yield* liveTexts;
      const turn = yield* startFirstRun(provider, thread);
      yield* deliverAB(turn, delivered);
      yield* TestClock.adjust("500 millis");
      yield* turn.assistantText({ itemId: "answer", text: last, completed: !streaming });
      if (streaming) yield* delivered(last);
      yield* TestClock.adjust("1 minute");
      yield* turn.complete;
      yield* awaitRunEnd(thread, turn.input.runId, "completed");

      const closing = streaming ? [`message.updated: ${last}`, `turn-item.updated: ${last}`] : [];
      assert.deepStrictEqual(yield* storedAnswerTexts, [
        `message.updated: ${A}`,
        `turn-item.updated: ${A}`,
        `message.updated: ${last}`,
        `turn-item.updated: ${last}`,
        ...closing,
      ]);
      assert.deepStrictEqual(yield* storedAnswer, {
        message: [{ text: last, streaming: false }],
        turnItem: [{ text: last, streaming: false, status: "completed" }],
      });
    }),
  ),
);

it.effect("a live client is shown a provider's rewrite and the text after it as they arrive", () =>
  withRuntime((provider, thread) =>
    Effect.gen(function* () {
      const shows = yield* liveClient;
      const delivered = yield* liveTexts;
      const turn = yield* startFirstRun(provider, thread);
      yield* deliverAB(turn, delivered);
      yield* shows(AB);

      const rewritten = `${A}Paragraph X.\n\n`;
      const extended = `${rewritten}Paragraph Y.\n\n`;
      yield* TestClock.adjust("500 millis");
      yield* turn.assistantText({ itemId: "answer", text: rewritten, completed: false });
      yield* shows(rewritten);
      yield* TestClock.adjust("500 millis");
      yield* turn.assistantText({ itemId: "answer", text: extended, completed: false });
      yield* shows(extended);

      assert.deepStrictEqual(yield* storedAnswerTexts, [
        `message.updated: ${A}`,
        `turn-item.updated: ${A}`,
        `message.updated: ${rewritten}`,
        `turn-item.updated: ${rewritten}`,
      ]);
    }),
  ),
);

it.effect.each([
  { when: "was still on its way when Stop settled the answer", queued: true },
  { when: "came after Stop settled the answer", queued: false },
] as const)(
  "text the agent sent that $when is never shown live, stored or reopens the answer",
  ({ queued }) =>
    withRuntime((provider, thread) =>
      Effect.gen(function* () {
        const delivered = yield* liveTexts;
        const turn = yield* startFirstRun(provider, thread);
        yield* deliverAB(turn, delivered);
        yield* turn.ignoreInterrupts;
        const late = `${AB}Paragraph C.\n\n`;
        const sendLate = Effect.andThen(
          TestClock.adjust("500 millis"),
          turn.assistantText({ itemId: "answer", text: late, completed: false }),
        );
        if (queued) {
          yield* turn.holdEvents;
          yield* sendLate;
        }
        yield* dispatch({
          type: "run.interrupt",
          commandId: CommandId.make("command:interrupt"),
          threadId,
          runId: turn.input.runId,
        });
        yield* settleAfterInterrupt(turn);
        yield* awaitRunEnd(thread, turn.input.runId, "interrupted");
        yield* queued ? turn.releaseEvents : sendLate;

        const after = "After.\n\n";
        yield* turn.assistantText({ itemId: "after", text: after, completed: false });
        assert.deepStrictEqual(yield* delivered(after), [after, after]);
        yield* TestClock.adjust("1 minute");
        yield* turn.command({ itemId: "ls", command: "ls", completed: false });
        yield* thread.until(
          "turn-item.updated",
          (event) => event.payload.type === "command_execution",
        );

        assert.deepStrictEqual(yield* storedAnswer, {
          message: [
            { text: AB, streaming: false },
            { text: after, streaming: true },
          ],
          turnItem: [
            { text: AB, streaming: false, status: "interrupted" },
            { text: after, streaming: true, status: "running" },
          ],
        });
      }),
    ),
);

it.effect(
  "a native subagent's answer ended while the run goes on is never reopened by text held for it",
  () =>
    withRuntime((provider, thread) =>
      Effect.gen(function* () {
        const turn = yield* startFirstRun(provider, thread);
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const hub = yield* AssistantTextHub.AssistantTextHub;
        const root = yield* orchestrator.getThreadProjection(threadId);
        const childThreadId = ThreadId.make(`${threadId}:helper`);
        const subagentId = NodeId.make("node:helper");
        const childNodeId = NodeId.make("node:helper-turn");
        const childItemId = TurnItemId.make("turn-item:helper-answer");
        const startedAt = yield* DateTime.now;
        const childShown = yield* Queue.unbounded<string>();
        yield* (yield* hub.subscribe(childThreadId)).pipe(
          Stream.runForEach((frame) =>
            Queue.offerAll(
              childShown,
              frame.texts.flatMap((live) => (live.target === "turn-item" ? [live.text] : [])),
            ),
          ),
          Effect.forkScoped,
        );

        yield* turn.emit({
          type: "app_thread.created",
          driver: turn.input.providerThread.driver,
          appThread: {
            ...root.thread,
            id: childThreadId,
            title: "Helper",
            activeProviderThreadId: null,
            lineage: {
              parentThreadId: threadId,
              relationshipToParent: "subagent",
              rootThreadId: threadId,
            },
          },
        });
        yield* turn.emit({
          type: "subagent.updated",
          driver: turn.input.providerThread.driver,
          subagent: {
            id: subagentId,
            threadId,
            runId: turn.input.runId,
            parentNodeId: turn.input.rootNodeId,
            origin: "provider_native",
            createdBy: "agent",
            driver: turn.input.providerThread.driver,
            providerInstanceId: instanceId,
            providerThreadId: null,
            childThreadId,
            nativeTaskRef: null,
            prompt: "Look around.",
            title: "Helper",
            model: null,
            status: "running",
            result: null,
            startedAt,
            completedAt: null,
            updatedAt: startedAt,
          },
        });
        yield* turn.emit({
          type: "node.updated",
          driver: turn.input.providerThread.driver,
          node: {
            id: childNodeId,
            threadId: childThreadId,
            runId: null,
            parentNodeId: null,
            rootNodeId: childNodeId,
            kind: "root_turn",
            status: "running",
            countsForRun: false,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            runtimeRequestId: null,
            checkpointScopeId: null,
            startedAt,
            completedAt: null,
          },
        });
        const childText = (text: string) =>
          Effect.gen(function* () {
            const now = yield* DateTime.now;
            yield* turn.emit({
              type: "turn_item.updated",
              driver: turn.input.providerThread.driver,
              turnItem: {
                id: childItemId,
                type: "assistant_message",
                threadId: childThreadId,
                runId: null,
                nodeId: childNodeId,
                providerThreadId: null,
                providerTurnId: null,
                nativeItemRef: null,
                parentItemId: null,
                ordinal: 1,
                status: "running",
                title: null,
                startedAt,
                completedAt: null,
                updatedAt: now,
                messageId: MessageId.make("message:helper-answer"),
                text,
                streaming: true,
              },
            });
          });
        const childItem = Effect.map(orchestrator.getThreadProjection(childThreadId), (child) =>
          child.turnItems.flatMap((item) =>
            item.id === childItemId && item.type === "assistant_message"
              ? [{ text: item.text, streaming: item.streaming }]
              : [],
          ),
        );
        const takeShown = (text: string) =>
          Effect.gen(function* () {
            while ((yield* Queue.take(childShown)) !== text);
          });

        yield* childText(A);
        yield* takeShown(A);
        yield* TestClock.adjust("500 millis");
        yield* childText(AB);
        yield* takeShown(AB);
        yield* dispatch({
          type: "thread.background-work.settle",
          commandId: CommandId.make("command:stop-helper"),
          threadId,
          providerThreadId: turn.input.providerThread.id,
          providerTurnId: turn.providerTurnId,
          subagent: {
            id: subagentId,
            stoppedAt: yield* DateTime.now,
            outcome: { status: "cancelled", completedAt: yield* DateTime.now, result: null },
          },
        });
        assert.deepStrictEqual(yield* childItem, [{ text: AB, streaming: false }]);

        yield* TestClock.adjust("500 millis");
        yield* childText(`${AB}Paragraph C.\n\n`);
        yield* turn.complete;
        yield* awaitRunEnd(thread, turn.input.runId, "completed");

        assert.deepStrictEqual(yield* childItem, [{ text: AB, streaming: false }]);
        assert.deepStrictEqual(yield* Queue.clear(childShown), []);
      }),
    ),
);

it.effect("an item the hub evicts at its bound is stored first", () =>
  withRuntime((provider, thread) =>
    Effect.gen(function* () {
      const delivered = yield* liveTexts;
      const turn = yield* startFirstRun(provider, thread);
      yield* deliverAB(turn, delivered);
      for (let n = 2; n <= 65; n++) {
        yield* turn.assistantText({
          itemId: `item-${n}`,
          text: `Item ${n}.\n\n`,
          completed: false,
        });
        yield* delivered(`Item ${n}.\n\n`);
      }
      yield* thread.until(
        "turn-item.updated",
        (event) => event.payload.type === "assistant_message" && event.payload.text === AB,
      );
      assert.deepStrictEqual(
        (yield* storedAnswerTexts).filter((row) => row.endsWith(AB)),
        [`message.updated: ${AB}`, `turn-item.updated: ${AB}`],
      );
    }),
  ),
);

it.effect("an agent switched in mid-answer is handed the text delivered so far", () =>
  withRuntime((provider, thread, helper) =>
    Effect.gen(function* () {
      const delivered = yield* liveTexts;
      const turn = yield* startFirstRun(provider, thread);
      yield* deliverAB(turn, delivered);
      yield* sendMessage(
        "switch",
        "Carry on",
        { type: "steer_active", targetRunId: turn.input.runId },
        { instanceId: helperId, model: "helper-model" },
      );
      const handedOff = yield* Queue.take(helper.turns);
      assert.include(handedOff.input.message.text, "Paragraph B.");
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
  rows: { beforeStorageSwitch: 202, budget: 8 },
  bytes: { beforeStorageSwitch: 10_469_797, budget: 4 * STREAMED_ANSWER_LENGTH },
};

it.effect(
  "a 100-paragraph answer streamed over 50 seconds writes the text cost it is held to",
  () =>
    withRuntime((provider, thread) =>
      Effect.gen(function* () {
        const delivered = yield* liveTexts;
        const turn = yield* startFirstRun(provider, thread);
        let text = "";
        for (let n = 1; n <= STREAMED_PARAGRAPHS; n++) {
          text += streamedParagraph(n);
          yield* turn.assistantText({ itemId: "answer", text, completed: false });
          yield* delivered(text);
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
        assert.isAtMost(cost?.rows ?? Infinity, streamedTextCost.rows.budget);
        assert.isAtMost(cost?.bytes ?? Infinity, streamedTextCost.bytes.budget);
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
  const written = TextWriter.withDefaultModel(writer, modelSelection);
  return {
    ...written,
    generateThreadTitle: (input) => {
      given.push(input.modelSelection);
      return written.generateThreadTitle(input);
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
])(
  "a new thread is titled from its seed, then by the agent on a model it picks: $case",
  ({ own, helper }) => {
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
          assert.deepStrictEqual(given, [undefined]);
        }),
      {
        title: "New thread",
        ...(own === undefined ? {} : { writer: titled(own, given) }),
        helperWriter: titled(helper, given),
      },
    );
  },
);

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

/**
 * Moves the time a day on as a suspended machine does, firing none of the timers that came due, then
 * a minute more so the next sweep reads it. The sweep the start left running finishes first: it reads
 * the time before its real I/O, which the clock does not wait for.
 */
const idleFor = Effect.gen(function* () {
  yield* (yield* OrchestrationRuntime.ThreadSettlement).drain;
  yield* (yield* Suspension).suspend("1 day");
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
          yield* (yield* OrchestrationRuntime.ThreadSettlement).drain;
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
          yield* (yield* OrchestrationRuntime.ThreadSettlement).drain;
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

it.effect(
  "a run a restart cut short continues once its agent has registered",
  () =>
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
        capabilities: CodexProviderCapabilities,
      });
      const register = Effect.gen(function* () {
        const adapters = yield* OrchestrationRuntime.Adapters;
        yield* adapters.add(yield* provider.adapter);
      });
      const runtime = (adapters: typeof register) =>
        OrchestrationRuntime.layer({
          baseDir,
          kernelHome: baseDir,
          cwd: baseDir,
          environmentId,
          adapters: Effect.as(adapters, []),
          settings: Effect.succeed({
            ...DEFAULT_SERVER_SETTINGS,
            continueThreadsAfterServerUpdate: true,
          }),
          mcp: unservedMcp(environmentId),
        });

      yield* Effect.gen(function* () {
        const thread = yield* threadStream;
        const workspaces = yield* ThreadWorkspaces.ThreadWorkspaces;
        const { projectId } = yield* workspaces.prepare({ folder: baseDir, workspace: undefined });
        yield* dispatch({
          type: "thread.create",
          commandId: CommandId.make("create"),
          threadId,
          projectId,
          title: "Cut short",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: baseDir,
          createdBy: "user",
          creationSource: "web",
        });
        yield* startFirstRun(provider, thread);
      }).pipe(Effect.provide(runtime(register)), Effect.scoped);

      const installed = yield* Deferred.make<void>();
      const late = Effect.gen(function* () {
        yield* Deferred.await(installed).pipe(Effect.andThen(register), Effect.forkScoped);
      });
      const continued = yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql<{ readonly attempts: number }>`
        SELECT attempt_count AS attempts FROM orchestration_v2_effect_outbox
        WHERE effect_type = 'provider-runtime.continue'
      `.pipe(
          Effect.tap(() => Effect.yieldNow),
          Effect.repeat({ until: ([effect]) => (effect?.attempts ?? 0) > 0 }),
        );
        yield* Deferred.succeed(installed, undefined);
        const turn = yield* Queue.take(provider.turns);
        return turn.input.message.text;
      }).pipe(Effect.provide(runtime(late)), Effect.scoped);
      assert.match(continued, /^Continue where you left off\./);
    }).pipe(Effect.provide(NodeServices.layer)),
  10_000,
);
