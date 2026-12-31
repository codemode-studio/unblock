import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import {
  ChatAttachmentId,
  CommandId,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  IsoDateTime,
  MessageId,
  type OrchestrationV2DomainEvent,
  ProviderDriverKind,
  ProviderInstanceId,
  type RuntimeRequestId,
  ThreadId,
  TrimmedNonEmptyString,
} from "@unblock/orchestration-contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

import { resolveAttachmentPath } from "../attachmentStore.ts";
import * as ServerConfig from "../config.ts";
import { CodexProviderCapabilities } from "../orchestration/Adapters/CodexAdapterSupport.ts";
import * as Orchestrator from "../orchestration/Orchestrator.ts";
import * as ThreadCommandExecutor from "../orchestration/ThreadCommandExecutor.ts";
import * as ThreadImportService from "../orchestration/ThreadImportService.ts";
import * as ThreadManagementService from "../orchestration/ThreadManagementService.ts";
import type * as HeldThreads from "./held-threads.ts";
import * as OrchestrationRuntime from "./OrchestrationRuntime.ts";
import * as Parcel from "./parcel.ts";
import * as ScriptedProvider from "./testing/scripted-provider.ts";
import { unservedMcp } from "./testing/unserved-mcp.ts";
import * as ThreadWorkspaces from "./thread-workspaces.ts";
import * as WholeChats from "./whole-chats.ts";

const SCRATCH = NodeURL.fileURLToPath(new URL("../../../../.scratch/tmp/", import.meta.url));
const here = EnvironmentId.make("environment:box");
const instanceId = ProviderInstanceId.make("scripted");
const modelSelection = { instanceId, model: "scripted-model" };
const origin = {
  machine: "ed25519:fsearch",
  extension: "bots",
  reference: "bot-1",
  moveId: "a".repeat(32),
};

const withChats = <A, E>(
  body: (setup: {
    readonly root: string;
    readonly chats: WholeChats.WholeChats;
    readonly provider: ScriptedProvider.ScriptedProvider;
  }) => Effect.Effect<
    A,
    E,
    | Orchestrator.OrchestratorV2
    | ServerConfig.ServerConfig
    | ThreadImportService.ThreadImportService
    | ThreadManagementService.ThreadManagementService
    | ThreadWorkspaces.ThreadWorkspaces
  >,
  heldBy?: HeldThreads.HeldBy,
) =>
  Effect.gen(function* () {
    const root = yield* Effect.acquireRelease(
      Effect.sync(() => {
        NodeFS.mkdirSync(SCRATCH, { recursive: true });
        return NodeFS.realpathSync(NodeFS.mkdtempSync(NodePath.join(SCRATCH, "whole-chats-")));
      }),
      (folder) => Effect.sync(() => NodeFS.rmSync(folder, { recursive: true, force: true })),
    );
    const provider = yield* ScriptedProvider.make({
      instanceId,
      driver: ProviderDriverKind.make("scripted"),
      capabilities: CodexProviderCapabilities,
    });
    const runtime = OrchestrationRuntime.layer({
      baseDir: NodePath.join(root, "base"),
      kernelHome: root,
      cwd: root,
      environmentId: here,
      adapters: Effect.gen(function* () {
        const adapters = yield* OrchestrationRuntime.Adapters;
        yield* adapters.add(yield* provider.adapter, {});
        return [];
      }),
      settings: Effect.succeed(DEFAULT_SERVER_SETTINGS),
      mcp: unservedMcp(here),
      ...(heldBy === undefined ? {} : { heldBy }),
    });
    const context = yield* Layer.build(
      ThreadCommandExecutor.layer.pipe(Layer.provideMerge(runtime)),
    );
    return yield* Effect.gen(function* () {
      return yield* body({ root, provider, chats: yield* WholeChats.make });
    }).pipe(Effect.provideContext(context));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

const folderIn = (root: string, name: string) => {
  const folder = NodePath.join(root, name);
  NodeFS.mkdirSync(folder, { recursive: true });
  return folder;
};

const plan = {
  type: "file",
  id: ChatAttachmentId.make("plan-0000-pdf"),
  name: "plan.pdf",
  mimeType: "application/pdf",
  sizeBytes: 9,
} as const;

/** A chat of `count` messages, the one at `attached` with a file. */
const chatOf = (root: string, count: number, attached: number) =>
  Effect.gen(function* () {
    const { attachmentsDir } = yield* ServerConfig.ServerConfig;
    const path = resolveAttachmentPath({ attachmentsDir, attachment: plan });
    NodeFS.mkdirSync(attachmentsDir, { recursive: true });
    NodeFS.writeFileSync(path ?? "", "the plan\n");
    const imports = yield* ThreadImportService.ThreadImportService;
    const workspaces = yield* ThreadWorkspaces.ThreadWorkspaces;
    const { threadId } = yield* imports.importThread({
      source: {
        environmentId: EnvironmentId.make("environment:before"),
        threadId: ThreadId.make("thread:before"),
        handoffId: TrimmedNonEmptyString.make("b".repeat(32)),
      },
      projectId: yield* workspaces.ensureProject(folderIn(root, "notes")),
      title: TrimmedNonEmptyString.make("Atlas"),
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      linkOrigin: undefined,
      messages: Array.from({ length: count }, (_, index) => ({
        role: index % 2 === 0 ? ("user" as const) : ("assistant" as const),
        text: `message ${index}`,
        createdAt: IsoDateTime.make(
          new Date(Date.parse("2026-12-01T10:00:00.000Z") + index * 1000).toISOString(),
        ),
        ...(index === attached ? { attachments: [plan] } : {}),
      })),
    });
    return threadId;
  });

const messagesOf = (threadId: ThreadId) =>
  Effect.gen(function* () {
    const threads = yield* ThreadManagementService.ThreadManagementService;
    const found: Array<{ position: number; text: string; files: number }> = [];
    for (let after = -1; ;) {
      const page = yield* threads.getTimelinePage(threadId, {
        afterPosition: after,
        limit: 200,
        view: "messages",
      });
      for (const { position, item } of page.items) {
        after = position;
        if (item.type !== "user_message" && item.type !== "assistant_message") continue;
        found.push({ position, text: item.text, files: (item.attachments ?? []).length });
      }
      if (!page.hasMore) return found;
    }
  });

const runsOf = (threadId: ThreadId) =>
  Effect.flatMap(ThreadManagementService.ThreadManagementService, (threads) =>
    Effect.map(threads.getThreadRecords(threadId, ["runs"]), ({ runs }) => runs.length),
  );

it.live(
  "takes a chat of 2,500 messages in whole, running nothing, and goes on where a crash cut it",
  () =>
    withChats(({ root, chats }) =>
      Effect.gen(function* () {
        const source = yield* chatOf(root, 2_500, 2_100);
        const file = NodePath.join(root, "parcel");
        yield* Parcel.pack(file, yield* chats.pack(source));
        const parcel = yield* Parcel.open(file);
        const into = {
          origin,
          parcel,
          environmentId: here,
          reference: "bot-1-here",
          folder: folderIn(root, "arrived"),
          title: "Atlas",
          modelSelection,
          runtimeMode: "full-access" as const,
        };
        const cut = yield* Effect.flip(
          chats.unpack({
            ...into,
            parcel: {
              ...parcel,
              file: () => Effect.fail(new Parcel.ParcelRefused({ reason: "The power went." })),
            },
          }),
        );
        const arrived = yield* chats.unpack(into);
        const again = yield* chats.unpack(into);
        const messages = yield* messagesOf(arrived.threadId);
        const { attachmentsDir } = yield* ServerConfig.ServerConfig;
        const threads = yield* ThreadManagementService.ThreadManagementService;
        const shell = yield* threads.getThreadShell(arrived.threadId);

        assert.strictEqual(cut.message, "The power went.");
        assert.strictEqual(again.threadId, arrived.threadId);
        assert.deepStrictEqual(
          messages.map(({ text }) => text),
          Array.from({ length: 2_500 }, (_, index) => `message ${index}`),
        );
        assert.deepStrictEqual(
          messages.flatMap(({ files, text }) => (files === 0 ? [] : [text])),
          ["message 2100"],
        );
        assert.lengthOf(
          NodeFS.readdirSync(attachmentsDir).filter(
            (name) =>
              NodeFS.readFileSync(NodePath.join(attachmentsDir, name), "utf8") === "the plan\n",
          ),
          2,
        );
        assert.strictEqual(yield* runsOf(arrived.threadId), 0);
        assert.deepInclude(shell?.workflowRun, { workflow: "bots", runId: "bot-1-here" });
        const old = yield* messagesOf(source);
        assert.strictEqual(arrived.positionOf(old[1_234]!.position), messages[1_234]!.position);
        assert.isNull(arrived.positionOf(-1));

        yield* chats.discard(origin);
        yield* chats.discard(origin);
        assert.isNull(yield* threads.getThreadShell(arrived.threadId));
      }),
    ),
  { timeout: 120_000 },
);

const send = (threadId: ThreadId, id: string) =>
  Effect.flatMap(ThreadManagementService.ThreadManagementService, (threads) =>
    threads.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(`command:${id}`),
      threadId,
      messageId: MessageId.make(`message:${id}`),
      text: id,
      attachments: [],
      modelSelection,
      dispatchMode: { type: "start_immediately" },
      createdBy: "user",
      creationSource: "web",
    }),
  );

it.live("starts nothing in a held chat, and the same command starts it once it is let go", () => {
  let reason: string | undefined = "Atlas is moving to bot-box.";
  return withChats(
    ({ root, provider }) =>
      Effect.gen(function* () {
        const threadId = yield* chatOf(root, 2, 0);
        const refused = yield* Effect.flip(send(threadId, "hello"));
        const runsWhileHeld = yield* runsOf(threadId);
        reason = undefined;
        yield* send(threadId, "hello");
        const turn = yield* Queue.take(provider.turns);
        yield* turn.complete;

        assert.include(refused.message, "Atlas is moving to bot-box.");
        assert.strictEqual(runsWhileHeld, 0);
        assert.strictEqual(yield* runsOf(threadId), 1);
      }),
    () => Effect.sync(() => reason),
  );
});

it.live("refuses to pack a chat that is working", () =>
  withChats(({ root, provider, chats }) =>
    Effect.gen(function* () {
      const threadId = yield* chatOf(root, 2, 0);
      yield* send(threadId, "hello");
      const turn = yield* Queue.take(provider.turns);
      const refused = yield* Effect.flip(chats.pack(threadId));
      yield* turn.complete;
      assert.include(refused.message, "still working");
    }),
  ),
);

it.live("takes the answers to an agent's questions along, each once", () =>
  withChats(({ root, provider, chats }) =>
    Effect.gen(function* () {
      const threadId = yield* chatOf(root, 2, 0);
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const seen = (is: (event: OrchestrationV2DomainEvent) => boolean) =>
        orchestrator.streamStoredEventsFrom({ threadId }).pipe(
          Stream.filter(({ event }) => is(event)),
          Stream.runHead,
        );
      yield* send(threadId, "release it");
      const turn = yield* Queue.take(provider.turns);

      const asked = Effect.fnUntraced(function* (question: string, by: "live" | "message") {
        const requestId = yield* turn.requestApproval(question.replaceAll(" ", "-"), { question });
        yield* seen(
          (event) =>
            event.type === "runtime-request.updated" &&
            event.payload.id === requestId &&
            event.payload.status === "pending",
        );
        if (by === "live") return requestId;
        const { runtimeRequests } = yield* orchestrator.getThreadProjection(threadId);
        const request = runtimeRequests.find(({ id }) => id === requestId)!;
        yield* turn.emit({
          type: "runtime_request.updated",
          driver: ProviderDriverKind.make("scripted"),
          threadId,
          runtimeRequest: { ...request, responseCapability: { type: "message" } },
        });
        yield* seen(
          (event) =>
            event.type === "runtime-request.updated" &&
            event.payload.id === requestId &&
            event.payload.responseCapability.type === "message",
        );
        return requestId;
      });
      const answer = (
        requestId: RuntimeRequestId,
        text: string,
        files: ReadonlyArray<typeof plan> = [],
        as?: "user",
      ) =>
        orchestrator.dispatch({
          type: "runtime-request.respond",
          commandId: CommandId.make(`command:${requestId}`),
          threadId,
          requestId,
          answers: { question: text },
          ...(as === undefined ? {} : { createdBy: as }),
          attachmentsByQuestionId: { question: files },
        });
      yield* answer(yield* asked("Which channel?", "live"), "The stable one", [plan]);
      yield* answer(yield* asked("Which plan?", "live"), "This one", [plan], "user");
      yield* answer(yield* asked("Which day?", "message"), "Monday");
      yield* turn.complete;
      yield* seen((event) => event.type === "run.updated" && event.payload.status === "completed");

      const file = NodePath.join(root, "parcel");
      yield* Parcel.pack(file, yield* chats.pack(threadId));
      const arrived = yield* chats.unpack({
        origin,
        parcel: yield* Parcel.open(file),
        environmentId: here,
        reference: "bot-1-here",
        folder: folderIn(root, "arrived"),
        title: "Atlas",
        modelSelection,
        runtimeMode: "full-access",
      });

      assert.deepStrictEqual(
        (yield* messagesOf(arrived.threadId)).map(({ text, files }) => [text, files]),
        [
          ["message 0", 1],
          ["message 1", 0],
          ["release it", 0],
          ["Which channel?\nThe stable one", 1],
          ["Which plan?\nThis one", 1],
          ["Which day?\nMonday", 0],
        ],
      );
    }),
  ),
);
