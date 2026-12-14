import { rank } from "@unblock/contracts/caller";
import { Calls, DataDirectory, Extension, Extensions, Machine } from "@unblock/sdk";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as Commands from "./commands.ts";
import * as Engine from "./engine.ts";
import type { AccessMode } from "./model.ts";

const runLevel = (mode: AccessMode): AccessMode =>
  rank(mode) >= rank("auto-accept-edits") ? mode : "auto-accept-edits";

const destructiveLevel = (mode: AccessMode): AccessMode =>
  rank(mode) >= rank("auto") ? mode : "auto";

const Created = Schema.Struct({ threadId: Schema.String });
const Sent = Schema.Struct({ runId: Schema.String, sequence: Schema.Number });
const ThreadDetail = Schema.Struct({
  projection: Schema.Struct({
    thread: Schema.Struct({ projectId: Schema.String }),
    messages: Schema.Array(
      Schema.Struct({
        role: Schema.String,
        text: Schema.String,
        createdAt: Schema.String,
      }),
    ),
  }),
});
const Project = Schema.Struct({ project: Schema.Struct({ workspaceRoot: Schema.String }) });
const AddedProject = Schema.Struct({ project: Schema.Struct({ id: Schema.String }) });
const CreatedAutomation = Schema.Struct({ automation: Schema.Struct({ id: Schema.String }) });

const makeThreads = (calls: Calls.Calls["Service"]): Engine.Threads => {
  const call = <S extends Schema.Top>(
    mode: AccessMode,
    command: string,
    input: unknown,
    output: S,
  ) =>
    calls.run(command, input, { who: "bot", level: runLevel(mode) }).pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(output)),
      Effect.mapError((error) => new Engine.Refused({ message: `${command}: ${error.message}` })),
    );

  return {
    exists: (threadId) =>
      calls.run("threads.get", { threadId }, { who: "bot", level: "read-only" }).pipe(
        Effect.as(true),
        Effect.orElseSucceed(() => false),
      ),
    createBotThread: (bot) =>
      Effect.gen(function* () {
        const created = yield* call(
          bot.accessMode,
          "threads.create",
          {
            folder: bot.memoryPath,
            modelSelection: bot.modelSelection,
            accessMode: bot.accessMode,
            title: bot.name,
            workspace: { type: "folder" },
            owner: { extension: "bots", reference: bot.id },
          },
          Created,
        );
        // Hide the bot's internal memory-folder project from active projects and inbox.
        const projectId = yield* call(
          bot.accessMode,
          "threads.get",
          { threadId: created.threadId },
          ThreadDetail,
        ).pipe(
          Effect.flatMap(({ projection }) =>
            calls
              .run(
                "projects.update",
                { projectId: projection.thread.projectId, archived: true },
                { who: "bot", level: "auto-accept-edits" },
              )
              .pipe(Effect.as(projection.thread.projectId)),
          ),
          Effect.orElseSucceed(() => null),
        );
        return { threadId: created.threadId, projectId };
      }),
    ensureMemoryProject: (bot) =>
      Effect.gen(function* () {
        const added = yield* call(
          bot.accessMode,
          "projects.add",
          { folder: bot.memoryPath, title: bot.name },
          AddedProject,
        );
        yield* calls
          .run(
            "projects.update",
            { projectId: added.project.id, archived: true },
            { who: "bot", level: "auto-accept-edits" },
          )
          .pipe(Effect.ignore);
        return added.project.id;
      }),
    readRecentMessages: (threadId) =>
      call("approval-required", "threads.get", { threadId }, ThreadDetail).pipe(
        Effect.map(({ projection }) => projection.messages.slice(-40)),
      ),
    sendToBot: (bot, threadId, text, options) =>
      call(
        bot.accessMode,
        "threads.send",
        {
          threadId,
          text,
          modelSelection: bot.modelSelection,
          ...(options.mode === undefined ? {} : { mode: options.mode }),
          ...(options.messageId === undefined ? {} : { messageId: options.messageId }),
        },
        Sent,
      ),
    startCodingThread: (input) =>
      Effect.gen(function* () {
        const { project } = yield* call(
          input.accessMode,
          "projects.get",
          { projectId: input.projectId },
          Project,
        );
        const created = yield* call(
          input.accessMode,
          "threads.create",
          {
            folder: project.workspaceRoot,
            modelSelection: input.modelSelection,
            accessMode: input.accessMode,
            title: input.title,
            workspace: { type: input.workspace },
          },
          Created,
        );
        if (input.text === undefined) return { threadId: created.threadId, runId: null };
        const sent = yield* call(
          input.accessMode,
          "threads.send",
          { threadId: created.threadId, text: input.text },
          Sent,
        );
        return { threadId: created.threadId, runId: sent.runId };
      }),
    createRoutine: (input) =>
      call(
        input.bot.accessMode,
        "automations.create",
        {
          name: input.name,
          triggers: input.triggers,
          projectId: input.projectId,
          accessMode: input.bot.accessMode,
          enabled: input.enabled,
          action: {
            kind: "command",
            command: input.command,
            input: input.commandInput,
            ...(input.dataField === undefined ? {} : { dataField: input.dataField }),
          },
        },
        CreatedAutomation,
      ).pipe(Effect.map(({ automation }) => automation.id)),
    removeRoutine: (bot, automationId) =>
      calls
        .run(
          "automations.remove",
          { automationId },
          { who: "bot", level: destructiveLevel(bot.accessMode) },
        )
        .pipe(Effect.asVoid, Effect.ignore),
  };
};

export default Extension.make({
  activate: Effect.gen(function* () {
    const calls = yield* Calls.Calls;
    const machine = yield* Machine.Machine;
    const { path: dataDir } = yield* DataDirectory;
    const { started } = yield* Extensions.Extensions;
    const engine = yield* Deferred.make<Engine.Engine>();

    yield* Commands.register({ engine, machine: machine.id });
    yield* Effect.gen(function* () {
      yield* started;
      const ready = yield* Engine.make({ dataDir, threads: makeThreads(calls) });
      yield* ready.start;
      yield* Deferred.succeed(engine, ready);
    }).pipe(Effect.forkScoped);
  }),
});
