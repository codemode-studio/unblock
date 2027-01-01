import type { Caller } from "@unblock/contracts/caller";
import {
  ChatAttachmentId,
  clampedPositiveInt,
  CommandId,
  ModelSelection,
  NonNegativeInt,
  OrchestrationV2DispatchCommandResult,
  PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
  type ProjectId,
  RunId,
  ThreadId,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2Run,
} from "@unblock/orchestration-contracts";
import * as AttachmentUploads from "@unblock/orchestration/host/attachment-uploads";
import { isBufferedProviderNotification } from "@unblock/orchestration/orchestration/NotificationMailbox";
import {
  isAutomaticCompletionRun,
  queuedRunsInDeliveryOrder,
} from "@unblock/orchestration/orchestration/QueuedRunOrder";
import * as ThreadManagementService from "@unblock/orchestration/orchestration/ThreadManagementService";
import { Command } from "@unblock/sdk";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { ownerOf } from "./attachments.ts";
import { type Drive, newId, notOwnAgent, OwnThreadId, refuse, threadOf } from "./commands.ts";
import { AgentModelSelection } from "./workspaces.ts";

const LIST_TEXT_MAX_CHARS = 2_000;
const READ_TEXT_MAX_CHARS = 16_000;
const DEFAULT_LIMIT = 20;

const QueuedMessage = Schema.Struct({
  runId: RunId,
  text: Schema.String,
  truncated: Schema.Boolean,
  attachments: Schema.Array(Schema.Struct({ id: ChatAttachmentId, name: Schema.String })),
  modelSelection: ModelSelection,
  automatic: Schema.Boolean.annotate({
    description:
      "A finished task's result or a wake notice: it is delivered in order and can't be edited or moved.",
  }),
});

const Queue = Command.make("threads.queue", {
  title: "Read a thread's queue",
  description: `The messages waiting for the running run to end, in the order they will be sent, and whether the queue is paused (after a stop that held it, or a failure); threads.startQueued resumes it. Texts are cut at ${LIST_TEXT_MAX_CHARS} characters, or at ${READ_TEXT_MAX_CHARS} when runId names one message. Page with cursor. Omit threadId for this thread.`,
  access: "read",
  expose: ["palette", "cli", "agent"],
  acceptsLinks: true,
  input: Schema.Struct({
    threadId: OwnThreadId,
    runId: Schema.optional(RunId),
    cursor: Schema.optional(
      NonNegativeInt.annotate({ description: "nextCursor of the last page." }),
    ),
    limit: Schema.optional(clampedPositiveInt(100)).annotate({
      description: `Default ${DEFAULT_LIMIT}, max 100.`,
    }),
  }),
  output: Schema.Struct({
    threadId: ThreadId,
    paused: Schema.Boolean,
    messages: Schema.Array(QueuedMessage),
    nextCursor: Schema.NullOr(NonNegativeInt),
  }),
});

const changesQueue = {
  access: "write",
  expose: ["cli", "agent"],
  acceptsLinks: true,
  output: OrchestrationV2DispatchCommandResult,
} as const;

const OWN_THREAD = " Omit threadId for this thread.";

const Edit = Command.make("threads.editQueued", {
  ...changesQueue,
  title: "Edit a queued message",
  description: `Replaces the text of a message waiting in a thread's queue, its runId from threads.queue, with attachments its files, and with modelSelection the agent and model it runs with. A thread's agent can't edit its own queue.${OWN_THREAD}`,
  input: Schema.Struct({
    threadId: OwnThreadId,
    runId: RunId,
    text: Schema.String.check(Schema.isMaxLength(100_000)),
    attachments: Schema.optional(
      Schema.Array(ChatAttachmentId)
        .check(Schema.isMaxLength(PROVIDER_SEND_TURN_MAX_ATTACHMENTS))
        .annotate({
          description:
            "Every file it is to have: ids threads.queue lists for it, or threads.attachmentFinish gave. Omit to keep its files.",
        }),
    ),
    modelSelection: Schema.optional(AgentModelSelection),
  }),
});

const Move = Command.make("threads.moveQueued", {
  ...changesQueue,
  title: "Move a queued message",
  description: `Moves a queued message to just before the queued message beforeRunId names, or with beforeRunId null to the end of the queue.${OWN_THREAD}`,
  input: Schema.Struct({ threadId: OwnThreadId, runId: RunId, beforeRunId: Schema.NullOr(RunId) }),
});

const Cancel = Command.make("threads.cancelQueued", {
  ...changesQueue,
  title: "Cancel a queued message",
  description: `Takes a message out of a thread's queue; it is never sent. A thread's agent can't cancel its own queue's messages.${OWN_THREAD}`,
  input: Schema.Struct({ threadId: OwnThreadId, runId: RunId }),
});

const Start = Command.make("threads.startQueued", {
  ...changesQueue,
  title: "Send a queued message now",
  description: `With runId, sends that queued message now, ahead of the rest, which follow it; only while the thread is stopped. Without runId, resumes a paused queue from its first message. A thread's agent can't do either on its own thread.${OWN_THREAD}`,
  input: Schema.Struct({ threadId: OwnThreadId, runId: Schema.optional(RunId) }),
});

const Steer = Command.make("threads.steerQueued", {
  ...changesQueue,
  title: "Steer the running turn with a queued message",
  description: `Takes a message out of the queue and gives it to the running run now, as threads.send with mode steer would. targetRunId defaults to the run in progress. Refused when the thread's agent can't be steered.${OWN_THREAD}`,
  input: Schema.Struct({
    threadId: OwnThreadId,
    runId: RunId,
    targetRunId: Schema.optional(RunId),
  }),
});

const commandId = () => CommandId.make(newId("command"));

const runsOn = (
  run: OrchestrationV2Run,
  message: OrchestrationV2ConversationMessage | undefined,
  threadSelection: ModelSelection,
) =>
  message?.delegatedCompletion !== undefined ||
  message?.followsThreadSelection === true ||
  (message?.notification?.source.kind === "monitor" && !isBufferedProviderNotification(message))
    ? threadSelection
    : run.modelSelection;

export const register = Effect.fnUntraced(function* ({
  mayDrive,
  staysHere,
  dispatch,
  failure,
  checkModel,
  underLinkCaps,
}: Drive) {
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const uploads = yield* AttachmentUploads.AttachmentUploads;

  const queueOf = (thread: { readonly id: ThreadId; readonly projectId: ProjectId }) =>
    Effect.gen(function* () {
      const { runs } = yield* threads.getProjectThreadRecords(
        { projectId: thread.projectId, threadId: thread.id },
        ["runs"],
        { runStatuses: ["queued"] },
      );
      const messages = yield* threads.getMessagesById(
        thread.id,
        runs.map((run) => run.userMessageId),
      );
      const projection = { runs, messages: [...messages.values()] };
      return { projection, ordered: queuedRunsInDeliveryOrder(projection), messages };
    }).pipe(Effect.mapError(failure));

  const change = (
    caller: Caller,
    named: ThreadId | undefined,
    rule: { readonly doing: string; readonly notByOwnAgent?: string },
  ) =>
    Effect.gen(function* () {
      const threadId = yield* threadOf(caller, named);
      if (rule.notByOwnAgent !== undefined) {
        yield* notOwnAgent(caller, threadId, rule.notByOwnAgent);
      }
      const thread = yield* mayDrive(caller, threadId, rule.doing);
      yield* staysHere(thread, rule.doing);
      if (thread.settledOverride === "settled") {
        return yield* refuse(
          `Thread ${threadId} is settled, so it has no queue to change; threads.unsettle brings it back.`,
        );
      }
      return { threadId, thread };
    });

  yield* Command.handle(Queue, (input, caller) =>
    Effect.gen(function* () {
      const threadId = yield* threadOf(caller, input.threadId);
      const shell = yield* threads.getThreadShell(threadId).pipe(Effect.mapError(failure));
      if (shell === null || shell.deletedAt !== null) {
        return yield* refuse(`There is no thread ${threadId}.`);
      }
      const { projection, ordered, messages } = yield* queueOf({
        id: threadId,
        projectId: shell.projectId,
      });
      const entry = (run: (typeof ordered)[number], maxChars: number) => {
        const message = messages.get(run.userMessageId);
        const text = message?.text ?? "";
        return {
          runId: run.id,
          text: text.slice(0, maxChars),
          truncated: text.length > maxChars,
          attachments: (message?.attachments ?? []).map(({ id, name }) => ({ id, name })),
          modelSelection: runsOn(run, message, shell.modelSelection),
          automatic: isAutomaticCompletionRun(projection, run),
        };
      };
      const paused = ordered.some((run) => run.queueHeld === true);
      if (input.runId !== undefined) {
        const run = ordered.find((each) => each.id === input.runId);
        if (run === undefined) {
          return yield* refuse(
            `Thread ${threadId} has no queued message ${input.runId}; threads.queue lists them.`,
          );
        }
        return { threadId, paused, messages: [entry(run, READ_TEXT_MAX_CHARS)], nextCursor: null };
      }
      const from = input.cursor ?? 0;
      const to = from + (input.limit ?? DEFAULT_LIMIT);
      return {
        threadId,
        paused,
        messages: ordered.slice(from, to).map((run) => entry(run, LIST_TEXT_MAX_CHARS)),
        nextCursor: to < ordered.length ? to : null,
      };
    }),
  );

  yield* Command.handle(Edit, (input, caller) =>
    Effect.gen(function* () {
      const { threadId, thread } = yield* change(caller, input.threadId, {
        doing: "editing its queue",
        notByOwnAgent: "edit the queue of",
      });
      if (input.modelSelection !== undefined) {
        yield* checkModel(input.modelSelection, caller);
      }
      const command = {
        type: "queued-run.edit",
        commandId: commandId(),
        threadId,
        runId: input.runId,
        text: input.text,
        ...(input.modelSelection === undefined ? {} : { modelSelection: input.modelSelection }),
      } as const;
      if (input.attachments === undefined) return yield* dispatch(command);
      const { ordered, messages } = yield* queueOf(thread);
      const run = ordered.find(({ id }) => id === input.runId);
      const current =
        (run === undefined ? undefined : messages.get(run.userMessageId))?.attachments ?? [];
      const added = yield* uploads
        .finished(
          ownerOf(caller),
          input.attachments.filter((id) => !current.some((kept) => kept.id === id)),
        )
        .pipe(Effect.mapError(failure));
      const known = new Map([...current, ...added].map((each) => [each.id, each]));
      const attachments = input.attachments.flatMap((id) => known.get(id) ?? []);
      const { sequence } = yield* uploads.edit(attachments, command).pipe(Effect.mapError(failure));
      return { sequence };
    }),
  );

  yield* Command.handle(Move, (input, caller) =>
    Effect.gen(function* () {
      const { threadId } = yield* change(caller, input.threadId, { doing: "reordering its queue" });
      return yield* dispatch({
        type: "queued-run.reorder",
        commandId: commandId(),
        threadId,
        runId: input.runId,
        beforeRunId: input.beforeRunId,
      });
    }),
  );

  yield* Command.handle(Cancel, (input, caller) =>
    Effect.gen(function* () {
      const { threadId } = yield* change(caller, input.threadId, {
        doing: "cancelling a queued message",
        notByOwnAgent: "cancel the queued messages of",
      });
      return yield* dispatch({
        type: "queued-run.cancel",
        commandId: commandId(),
        threadId,
        runId: input.runId,
      });
    }),
  );

  yield* Command.handle(Start, (input, caller) =>
    Effect.gen(function* () {
      const { threadId } = yield* change(caller, input.threadId, {
        doing: "starting its queue",
        notByOwnAgent: "start or resume the queue of",
      });
      if (caller.origin !== undefined) {
        yield* underLinkCaps(caller.origin, { except: threadId, starting: false });
      }
      return yield* dispatch(
        input.runId === undefined
          ? { type: "queue.resume", commandId: commandId(), threadId }
          : { type: "queued-run.start", commandId: commandId(), threadId, runId: input.runId },
      );
    }),
  );

  yield* Command.handle(Steer, (input, caller) =>
    Effect.gen(function* () {
      const { threadId, thread } = yield* change(caller, input.threadId, {
        doing: "steering it with a queued message",
      });
      const targetRunId =
        input.targetRunId ??
        (yield* threads
          .getProjectThreadRecords({ projectId: thread.projectId, threadId }, ["runs"], {
            runStatuses: ThreadManagementService.ACTIVE_RUN_STATUSES,
          })
          .pipe(Effect.mapError(failure))).runs.find(ThreadManagementService.isActiveRun)?.id;
      if (targetRunId === undefined) {
        return yield* refuse(
          `Thread ${threadId} has no run in progress to steer; threads.startQueued sends a queued message now.`,
        );
      }
      return yield* dispatch({
        type: "queued-message.promote-to-steer",
        commandId: commandId(),
        threadId,
        queuedRunId: input.runId,
        targetRunId,
      });
    }),
  );
});
