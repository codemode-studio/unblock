import type { Caller, CallerKind } from "@unblock/contracts/caller";
import {
  CommandId,
  type NodeId,
  OrchestrationV2SubscribeCommandOutputInput,
  ThreadId,
  TrimmedNonEmptyString,
} from "@unblock/orchestration-contracts";
import * as BackgroundTasks from "@unblock/orchestration/host/background-tasks";
import type { DelegatedTasks } from "@unblock/orchestration/host/delegated-tasks";
import * as CommandOutputHub from "@unblock/orchestration/orchestration/CommandOutputHub";
import * as ThreadManagementService from "@unblock/orchestration/orchestration/ThreadManagementService";
import {
  appendTerminalOutput,
  EMPTY_TERMINAL_OUTPUT,
  terminalOutputPlainText,
} from "@unblock/orchestration-shared/terminalOutput";
import { Command, Stream as UnblockStream } from "@unblock/sdk";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { type Drive, newId, refuse, threadOf } from "./commands.ts";
import { BY_ITS_PARENT } from "./delegation.ts";

const OUTPUT_LINES = 8;
const OUTPUT_LINE_CHARS = 240;

const Await = Command.make("threads.awaitBackground", {
  title: "Wait on background work",
  description:
    "Keeps this thread working until background commands or monitors you started end. Subagents already do. Skip work you leave running, such as a dev server.",
  access: "read",
  expose: ["agent"],
  acceptsLinks: true,
  input: Schema.Struct({
    taskIds: Schema.Array(TrimmedNonEmptyString).check(
      Schema.isMinLength(1),
      Schema.isMaxLength(20),
    ),
    waiting: Schema.optional(Schema.Boolean.annotate({ description: "false stops waiting." })),
    needsUserAction: Schema.optional(
      Schema.Boolean.annotate({ description: "Only the user can end it, such as a sign-in." }),
    ),
  }),
  output: Schema.Struct({
    matched: Schema.Array(Schema.String),
    unmatched: Schema.Array(Schema.String),
  }),
});

const Stop = Command.make("threads.stopBackground", {
  title: "Stop a background task",
  description:
    "Stops one subagent, or one task a thread left running. threads.interrupt stops them all.",
  access: "write",
  expose: ["cli", "agent"],
  acceptsLinks: true,
  input: Schema.Struct({
    threadId: Schema.optional(ThreadId),
    taskId: TrimmedNonEmptyString,
  }),
  output: Schema.Struct({}),
});

const Output = UnblockStream.make("threads.commandOutput", {
  title: "A command's output",
  description: `The last ${OUTPUT_LINES} lines a command of a thread printed, again each time it prints more, until it ends.`,
  input: OrchestrationV2SubscribeCommandOutputInput,
  item: Schema.Struct({ text: Schema.String, running: Schema.Boolean }),
  access: "read",
  acceptsLinks: true,
});

/** A command's last lines as plain text, without the blank ones it ends in. */
const lastLines = (text: string) =>
  terminalOutputPlainText(text)
    .trimEnd()
    .split("\n")
    .slice(-OUTPUT_LINES)
    .map((line) =>
      line.length > OUTPUT_LINE_CHARS ? `${line.slice(0, OUTPUT_LINE_CHARS)}…` : line,
    )
    .join("\n");

const STOPPED_BY: Partial<Record<CallerKind, string>> = {
  agent: "Stopped by an agent.",
  automation: "Stopped by an automation.",
  bot: "Stopped by a bot.",
  extension: "Stopped by an extension.",
};

/** Why a stopped subagent's run says it ended, or nothing when a person stopped it. */
const stoppedBy = ({ who, thread }: Caller) =>
  thread === undefined ? who && STOPPED_BY[who] : BY_ITS_PARENT;

export const register = Effect.fnUntraced(function* (
  { mayDrive, mayStop, threadRecord, failure }: Drive,
  tasks: DelegatedTasks,
) {
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const outputs = yield* CommandOutputHub.CommandOutputHub;

  yield* Command.handle(Await, ({ taskIds, waiting, needsUserAction }, caller) =>
    Effect.gen(function* () {
      if (caller.thread === undefined) {
        return yield* refuse("Only a thread's own agent says what it waits on.");
      }
      const threadId = ThreadId.make(caller.thread);
      yield* mayDrive(caller, threadId, "waiting on its work");
      return yield* threads
        .awaitBackgroundTasks({
          threadId,
          taskIds,
          awaited: waiting ?? true,
          needsUserAction: needsUserAction === true,
        })
        .pipe(Effect.mapError(failure));
    }),
  );

  yield* Command.handle(Stop, (input, caller) =>
    Effect.gen(function* () {
      const threadId = yield* threadOf(caller, input.threadId);
      const { runtimeMode, interactionMode } = yield* mayStop(caller, threadId);
      yield* BackgroundTasks.stop({
        threadId,
        taskId: input.taskId,
        commandId: CommandId.make(newId("command")),
        cancelDelegated: (taskId: NodeId) =>
          tasks.cancel({
            parentThreadId: threadId,
            taskId,
            reason: stoppedBy(caller),
            limits: { runtimeMode, interactionMode },
          }),
      }).pipe(
        Effect.mapError((error) =>
          error._tag === "BackgroundTaskNotStopped"
            ? new Command.Failure({ reason: error.message })
            : failure(error),
        ),
      );
      return {};
    }),
  );

  yield* UnblockStream.handle(Output, (input) =>
    Stream.unwrap(
      Effect.as(
        threadRecord(input.threadId),
        outputs.subscribe(input).pipe(
          Stream.mapAccum(
            () => ({ output: EMPTY_TERMINAL_OUTPUT, sequence: 0 }),
            (state, frame) => {
              const output = appendTerminalOutput(
                frame.kind === "replace" ? EMPTY_TERMINAL_OUTPUT : state.output,
                frame.text,
              );
              const sequence = state.sequence + 1;
              const item = { text: lastLines(output.text), running: frame.running };
              return [{ output, sequence }, [{ sequence, item }]] as const;
            },
          ),
        ),
      ),
    ),
  );
});
