import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { AccessLevel, type Caller } from "@ade/contracts/caller";
import {
  CommandId,
  MessageId,
  OrchestrationV2Command,
  OrchestrationV2DispatchCommandResult,
  OrchestrationV2ThreadDetailSnapshot,
  OrchestrationV2ThreadShellSnapshot,
  ProjectId,
  type RuntimeMode,
  ThreadId,
  TrimmedNonEmptyString,
} from "@ade/orchestration-contracts";
import * as ProjectionStore from "@ade/orchestration/orchestration-v2/ProjectionStore";
import * as ThreadManagementService from "@ade/orchestration/orchestration-v2/ThreadManagementService";
import { THREAD_HISTORY_SNAPSHOT_ROW_LIMIT } from "@ade/orchestration/orchestration-v2/threadHistoryPaging";
import { buildBoundedThreadStreamSnapshot } from "@ade/orchestration/orchestration-v2/ThreadStream";
import { userFacingDispatchErrorMessage } from "@ade/orchestration/orchestration-v2/UserFacingErrors";
import { Command } from "@ade/sdk";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as Provider from "./Provider.ts";

type Member = (typeof OrchestrationV2Command.members)[number];
type MemberOf<T extends string> = Extract<
  Member,
  { readonly fields: { readonly type: { readonly literal: T } } }
>;

const fieldsOf = <M extends Member>(isType: (member: Member) => member is M): M["fields"] => {
  const found = OrchestrationV2Command.members.find(isType);
  if (found === undefined) throw new Error("The orchestration contract lost a command.");
  return found.fields;
};

const ThreadCreate = fieldsOf(
  (member): member is MemberOf<"thread.create"> => member.fields.type.literal === "thread.create",
);
const MessageDispatch = fieldsOf(
  (member): member is MemberOf<"message.dispatch"> =>
    member.fields.type.literal === "message.dispatch",
);
const RunInterrupt = fieldsOf(
  (member): member is MemberOf<"run.interrupt"> => member.fields.type.literal === "run.interrupt",
);
const RuntimeRequestRespond = fieldsOf(
  (member): member is MemberOf<"runtime-request.respond"> =>
    member.fields.type.literal === "runtime-request.respond",
);

const Create = Command.make("threads.create", {
  title: "Start a thread",
  description:
    "Creates a thread that works in a folder with an agent and model. Send it a message with threads.send.",
  access: "write",
  expose: ["palette", "cli", "agent"],
  input: Schema.Struct({
    folder: TrimmedNonEmptyString,
    modelSelection: ThreadCreate.modelSelection,
    accessMode: ThreadCreate.runtimeMode,
    title: Schema.optional(ThreadCreate.title),
  }),
  output: Schema.Struct({
    threadId: ThreadId,
    sequence: OrchestrationV2DispatchCommandResult.fields.sequence,
  }),
});

const Send = Command.make("threads.send", {
  title: "Send a message to a thread",
  description:
    "Starts a run, or queues behind the active one. A dispatchMode of steer_active or restart_active names the run to steer or restart.",
  access: "write",
  expose: ["palette", "cli", "agent"],
  input: Schema.Struct({
    threadId: MessageDispatch.threadId,
    text: MessageDispatch.text,
    modelSelection: MessageDispatch.modelSelection,
    dispatchMode: Schema.optional(MessageDispatch.dispatchMode),
  }),
  output: OrchestrationV2DispatchCommandResult,
});

const Interrupt = Command.make("threads.interrupt", {
  title: "Stop a run",
  access: "write",
  expose: ["palette", "cli", "agent"],
  input: Schema.Struct({
    threadId: RunInterrupt.threadId,
    runId: RunInterrupt.runId,
    reason: RunInterrupt.reason,
  }),
  output: OrchestrationV2DispatchCommandResult,
});

const Respond = Command.make("threads.respond", {
  title: "Answer an agent's request",
  description:
    "Approves or declines a request, or answers a question, that an agent is waiting on.",
  access: "destructive",
  expose: ["palette", "cli", "agent"],
  input: Schema.Struct({
    threadId: RuntimeRequestRespond.threadId,
    requestId: RuntimeRequestRespond.requestId,
    decision: RuntimeRequestRespond.decision,
    feedback: RuntimeRequestRespond.feedback,
    answers: RuntimeRequestRespond.answers,
  }),
  output: OrchestrationV2DispatchCommandResult,
});

const List = Command.make("threads.list", {
  title: "List threads",
  access: "read",
  expose: ["palette", "cli", "agent"],
  input: Schema.Struct({}),
  output: OrchestrationV2ThreadShellSnapshot,
});

const Get = Command.make("threads.get", {
  title: "Read a thread",
  description: "The thread with its latest history; the threads.thread stream follows it live.",
  access: "read",
  expose: ["palette", "cli", "agent"],
  input: Schema.Struct({ threadId: ThreadId }),
  output: OrchestrationV2ThreadDetailSnapshot,
});

const Providers = Command.make("threads.providers", {
  title: "List agents",
  description: "The agents a thread can run, and why one that is not available cannot.",
  access: "read",
  expose: ["palette", "cli", "agent"],
  input: Schema.Struct({}),
  output: Schema.Array(Provider.Descriptor),
});

const newId = (prefix: string) => `${prefix}:${NodeCrypto.randomUUID()}`;

const provenance = (caller: Caller) =>
  caller.who === "agent"
    ? ({ createdBy: "agent", creationSource: "mcp" } as const)
    : caller.who === undefined || caller.who === "person"
      ? ({ createdBy: "user", creationSource: "web" } as const)
      : ({ createdBy: "system", creationSource: "server" } as const);

const refuse = (reason: string) => Effect.fail(new Command.Failure({ reason }));

/** A thread's agent acts only on its own thread; other callers name the thread they mean. */
const ownThread = (caller: Caller, threadId: ThreadId) =>
  caller.thread === undefined || caller.thread === threadId
    ? Effect.void
    : refuse(
        `The agent of thread ${caller.thread} can act only on its own thread, not on ${threadId}.`,
      );

const rank = (level: AccessLevel) => AccessLevel.literals.indexOf(level);

/** Nobody hands an agent more access than they have themselves. */
const atLeast = (caller: Caller, mode: RuntimeMode, doing: string) =>
  rank(caller.level) >= rank(mode)
    ? Effect.void
    : refuse(`${doing} needs the ${mode} level; this caller has ${caller.level}.`);

/** The folder as one real, absolute directory, so every spelling of it is one project. */
const realFolder = (folder: string) =>
  Effect.suspend(() => {
    if (!NodePath.isAbsolute(folder)) {
      return refuse(`The folder must be an absolute path, not ${folder}.`);
    }
    const real = NodeFS.realpathSync.native(folder, { encoding: "utf8" });
    return NodeFS.statSync(real).isDirectory()
      ? Effect.succeed(TrimmedNonEmptyString.make(real))
      : refuse(`${folder} is a file, not a folder.`);
  }).pipe(Effect.catchDefect(() => refuse(`There is no folder at ${folder}.`)));

interface Agents {
  readonly list: Effect.Effect<ReadonlyArray<Provider.Descriptor>>;
  readonly reasonFor: (id: string) => string | undefined;
}

export const register = Effect.fnUntraced(function* (agents: Agents) {
  const failure = (cause: unknown) =>
    new Command.Failure({
      reason:
        cause instanceof ThreadManagementService.ThreadManagementProviderInstanceDisabledError
          ? (agents.reasonFor(cause.instanceId) ??
            `No agent named ${cause.instanceId} is available. Turn on the extension that provides it, or choose an agent from threads.providers.`)
          : (userFacingDispatchErrorMessage(cause) ??
            (cause instanceof Error ? cause.message : "The orchestrator refused the command.")),
    });
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const modeOf = (threadId: ThreadId) =>
    projections.getThread(threadId).pipe(
      Effect.map((thread) => thread.runtimeMode),
      Effect.mapError(failure),
    );
  /** Driving a thread's agent takes at least the access the thread gives it. */
  const mayDrive = (caller: Caller, threadId: ThreadId, doing: string) =>
    ownThread(caller, threadId).pipe(
      Effect.andThen(modeOf(threadId)),
      Effect.flatMap((mode) =>
        atLeast(caller, mode, `Thread ${threadId} runs at ${mode}, so ${doing}`),
      ),
    );
  const dispatch = (command: Parameters<typeof threads.dispatch>[0]) =>
    threads.dispatch(command).pipe(
      Effect.map(({ sequence }) => ({ sequence })),
      Effect.mapError(failure),
    );

  yield* Command.handle(Create, (input, caller) =>
    Effect.gen(function* () {
      yield* atLeast(caller, input.accessMode, `Starting a thread at ${input.accessMode}`);
      const folder = yield* realFolder(input.folder);
      const threadId = ThreadId.make(newId("thread"));
      const { sequence } = yield* dispatch({
        type: "thread.create",
        ...provenance(caller),
        commandId: CommandId.make(newId("command")),
        threadId,
        projectId: ProjectId.make(`project:${folder}`),
        title: input.title ?? TrimmedNonEmptyString.make("New thread"),
        modelSelection: input.modelSelection,
        runtimeMode: input.accessMode,
        interactionMode: "default",
        branch: null,
        worktreePath: folder,
      });
      return { threadId, sequence };
    }),
  );

  yield* Command.handle(Send, (input, caller) =>
    mayDrive(caller, input.threadId, "sending to it").pipe(
      Effect.andThen(
        dispatch({
          type: "message.dispatch",
          ...provenance(caller),
          ...(caller.thread === undefined ? {} : { senderThreadId: ThreadId.make(caller.thread) }),
          commandId: CommandId.make(newId("command")),
          threadId: input.threadId,
          messageId: MessageId.make(newId("message")),
          text: input.text,
          attachments: [],
          ...(input.modelSelection === undefined ? {} : { modelSelection: input.modelSelection }),
          dispatchMode: input.dispatchMode ?? { type: "start_immediately" },
        }),
      ),
    ),
  );

  yield* Command.handle(Interrupt, (input, caller) =>
    ownThread(caller, input.threadId).pipe(
      Effect.andThen(
        dispatch({ type: "run.interrupt", commandId: CommandId.make(newId("command")), ...input }),
      ),
    ),
  );

  yield* Command.handle(Respond, (input, caller) =>
    (caller.thread === input.threadId
      ? refuse(`An agent cannot answer its own thread's requests; the person using ADE does.`)
      : mayDrive(caller, input.threadId, "answering its requests")
    ).pipe(
      Effect.andThen(
        dispatch({
          type: "runtime-request.respond",
          commandId: CommandId.make(newId("command")),
          ...input,
        }),
      ),
    ),
  );

  yield* Command.handle(List, () =>
    threads.getShellSnapshot({ location: "active" }).pipe(Effect.mapError(failure)),
  );

  yield* Command.handle(Get, ({ threadId }) =>
    threads.getThreadSnapshotWindow(threadId, { rowLimit: THREAD_HISTORY_SNAPSHOT_ROW_LIMIT }).pipe(
      Effect.map((snapshot) => {
        const { kind: _kind, ...detail } = buildBoundedThreadStreamSnapshot(snapshot);
        return detail;
      }),
      Effect.mapError(failure),
    ),
  );

  yield* Command.handle(Providers, () => agents.list);
});
