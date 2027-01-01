import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { type Caller, rank } from "@unblock/contracts/caller";
import { SettingState } from "@unblock/contracts/setting";
import * as RoutineMoves from "@unblock/extension-automations/moving";
import * as Moving from "@unblock/extension-threads/moving";
import * as Workspaces from "@unblock/extension-threads/workspaces";
import {
  Calls,
  DataDirectory,
  Extension,
  ExtensionPoint,
  Extensions,
  Machine,
  Setting,
} from "@unblock/sdk";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";

import * as Commands from "./commands.ts";
import * as Copies from "./copies.ts";
import * as Engine from "./engine.ts";
import * as MoveCommands from "./move-commands.ts";
import * as Moves from "./moves.ts";
import * as Order from "./order.ts";
import * as Routines from "./routines.ts";
import * as Startup from "./startup.ts";
import * as Waiting from "./waiting.ts";
import { type AccessMode, ModelSelection } from "./model.ts";

const runLevel = (mode: AccessMode): AccessMode =>
  rank(mode) >= rank("auto-accept-edits") ? mode : "auto-accept-edits";

const destructiveLevel = (mode: AccessMode): AccessMode =>
  rank(mode) >= rank("auto") ? mode : "auto";

const higher = (a: AccessMode, b: AccessMode): AccessMode => (rank(a) >= rank(b) ? a : b);

const Created = Schema.Struct({ threadId: Schema.String });
const Placed = Schema.Struct({ threadId: Schema.String, machine: Schema.String });
const HERE = "here";
const ModeSet = Schema.Struct({ sequence: Schema.Number });
const Sent = Schema.Struct({
  runId: Schema.String,
  sequence: Schema.Number,
  messageId: Schema.String,
  delivery: Schema.String,
});
const ThreadDetail = Schema.Struct({
  projection: Schema.Struct({
    thread: Schema.Struct({
      projectId: Schema.String,
      title: Schema.optional(Schema.String),
    }),
    messages: Schema.Array(
      Schema.Struct({
        role: Schema.String,
        text: Schema.String,
        createdAt: Schema.String,
      }),
    ),
  }),
});
const ThreadReadPage = Schema.Struct({
  items: Schema.Array(
    Schema.Struct({
      position: Schema.Int,
      runId: Schema.NullOr(Schema.String),
      type: Schema.String,
      text: Schema.NullOr(Schema.String),
      updatedAt: Schema.String,
    }),
  ),
  hasMore: Schema.Boolean,
  nextPosition: Schema.NullOr(Schema.Int),
});
const ThreadStatus = Schema.Struct({
  timedOut: Schema.Boolean,
  pendingRequestIds: Schema.Array(Schema.String),
});
const ThreadWaitResult = Schema.Struct({
  timedOut: Schema.Boolean,
  resultRun: Schema.optional(
    Schema.Struct({
      runId: Schema.String,
      status: Schema.String,
    }),
  ),
});
const Project = Schema.Struct({ project: Schema.Struct({ workspaceRoot: Schema.String }) });
const AddedProject = Schema.Struct({ project: Schema.Struct({ id: Schema.String }) });
const CreatedAutomation = Schema.Struct({ automation: Schema.Struct({ id: Schema.String }) });
const RoutineProjects = Schema.Struct({
  automations: Schema.Array(Schema.Struct({ id: Schema.String, projectId: Schema.String })),
});

const makeThreads = (
  calls: Calls.Calls["Service"],
  links: Machine.Links["Service"],
): Engine.Threads => {
  const call = <S extends Schema.Top>(
    mode: AccessMode,
    command: string,
    input: unknown,
    output: S,
    caller?: Caller,
  ) =>
    calls.run(command, input, { who: "bot", level: runLevel(mode), for: caller }).pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(output)),
      Effect.mapError((error) => new Engine.Refused({ message: `${command}: ${error.message}` })),
    );

  return {
    exists: (threadId) =>
      calls.run("threads.get", { threadId }, { who: "bot", level: "read-only" }).pipe(
        Effect.as(true),
        Effect.catch((error) =>
          error._tag === "CallFailed" &&
          error.error === "CommandFailed" &&
          error.reason ===
            `threads.get failed: No orchestration projection exists for thread ${threadId}.`
            ? Effect.succeed(false)
            : Effect.fail(
                new Engine.Refused({
                  message: `Could not tell whether thread ${threadId} is still there: ${error.message}`,
                }),
              ),
        ),
      ),
    readThreadSummary: (threadId) =>
      calls.run("threads.get", { threadId }, { who: "bot", level: "read-only" }).pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(ThreadDetail)),
        Effect.map(({ projection }) => ({
          threadId,
          title: projection.thread.title ?? threadId,
          projectId: projection.thread.projectId,
          recentMessages: projection.messages
            .filter((m) => m.text.trim().length > 0)
            .slice(-6)
            .map((m) => ({ role: m.role, text: m.text })),
        })),
        Effect.orElseSucceed(() => null),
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
        const projectId = yield* call(
          bot.accessMode,
          "threads.get",
          { threadId: created.threadId },
          ThreadDetail,
        ).pipe(
          Effect.map(({ projection }) => projection.thread.projectId),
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
        return added.project.id;
      }),
    moveMemoryRoutines: (bot, previousProjectId, projectId) =>
      Effect.gen(function* () {
        const { automations } = yield* call(
          bot.accessMode,
          "automations.list",
          {},
          RoutineProjects,
        );
        for (const routine of automations) {
          if (routine.projectId !== previousProjectId || !bot.routines?.includes(routine.id))
            continue;
          yield* call(
            bot.accessMode,
            "automations.update",
            {
              automationId: routine.id,
              projectId,
            },
            CreatedAutomation,
          );
        }
      }),
    removeMemoryProject: (bot, projectId) =>
      calls
        .run(
          "projects.remove",
          { projectId },
          { who: "bot", level: destructiveLevel(bot.accessMode) },
        )
        .pipe(
          Effect.asVoid,
          Effect.catch((error) => {
            if (
              error._tag === "CallFailed" &&
              error.error === "CommandFailed" &&
              error.reason === `projects.remove failed: There is no project ${projectId}.`
            ) {
              return Effect.void;
            }
            return Effect.fail(
              new Engine.Refused({
                message: `Could not clean up bot memory project ${projectId}: ${error.message}`,
              }),
            );
          }),
        ),
    readRecentMessages: (threadId, afterPosition) =>
      Effect.gen(function* () {
        const collected: Array<Engine.RecentMessage> = [];
        let cursor = afterPosition ?? -1;
        for (let pageIndex = 0; pageIndex < 20; pageIndex++) {
          const page = yield* call(
            "approval-required",
            "threads.read",
            {
              threadId,
              view: "messages",
              afterPosition: cursor,
              limit: 100,
              runLimit: 1,
              maxCharsPerItem: 2_000,
            },
            ThreadReadPage,
          );
          for (const item of page.items) {
            collected.push({
              role: item.type,
              text: item.text ?? "",
              createdAt: item.updatedAt,
              position: item.position,
              runId: item.runId,
            });
          }
          if (!page.hasMore || page.nextPosition === null || page.nextPosition <= cursor) break;
          cursor = page.nextPosition;
        }
        return collected;
      }),
    readRunStatus: (threadId, runId) =>
      calls
        .run(
          "threads.wait",
          { threadId, runId, timeoutSeconds: 0 },
          { who: "bot", level: "approval-required" },
        )
        .pipe(
          Effect.flatMap((result) =>
            Schema.decodeUnknownEffect(ThreadWaitResult)(result).pipe(
              Effect.mapError((error) => new Engine.Refused({ message: error.message })),
            ),
          ),
          Effect.map(({ timedOut, resultRun }) => {
            if (resultRun !== undefined) {
              return { status: resultRun.status, resolvedRunId: resultRun.runId };
            }
            return timedOut ? { status: "running" } : null;
          }),
          Effect.catch((error) => {
            if (
              error._tag === "CallFailed" &&
              error.error === "CommandFailed" &&
              error.reason ===
                `threads.wait failed: Run ${runId} does not belong to thread ${threadId}.`
            ) {
              return Effect.succeed(null);
            }
            return Effect.fail(new Engine.Refused({ message: error.message }));
          }),
        ),
    sendToBot: (bot, threadId, text, options) =>
      call(
        options.files === undefined ? bot.accessMode : "full-access",
        "threads.send",
        {
          threadId,
          text,
          modelSelection: bot.modelSelection,
          ...(options.mode === undefined ? {} : { mode: options.mode }),
          ...(options.messageId === undefined ? {} : { messageId: options.messageId }),
          ...(options.files === undefined ? {} : { attachments: options.files.ids }),
        },
        Sent,
        options.files?.from,
      ),
    recorded: (threadId, messageId) =>
      call(
        "approval-required",
        "threads.checkSend",
        { threadId, messageId },
        Schema.Struct({ recorded: Schema.Boolean }),
      ).pipe(Effect.map(({ recorded }) => recorded)),
    startCodingThread: (input) =>
      Effect.gen(function* () {
        const { project } = yield* call(
          input.accessMode,
          "projects.get",
          { projectId: input.projectId },
          Project,
        );
        const { requestId } = input;
        const thread = {
          folder: project.workspaceRoot,
          modelSelection: input.modelSelection,
          accessMode: input.accessMode,
          title: input.title,
          workspace: { type: input.workspace },
          requestId,
          ...(input.startedBy === undefined ? {} : { startedBy: input.startedBy }),
        };
        const { threadId, machine } = input.isAuto
          ? yield* call(input.accessMode, "threads.place", { ...thread, machine: "auto" }, Placed)
          : {
              ...(yield* call(input.accessMode, "threads.create", thread, Created)),
              machine: HERE,
            };
        const started = { threadId, ...(machine === HERE ? {} : { machine }) };
        if (input.text === undefined) return { ...started, runId: null };
        const message = {
          threadId,
          text: input.text,
          messageId: `bot.${requestId}`,
          unattended: true,
        };
        if (machine === HERE) {
          const { runId } = yield* call(input.accessMode, "threads.send", message, Sent);
          return { ...started, runId };
        }
        const { runId } = yield* links
          .call(machine, {
            command: "threads.send",
            input: message,
            caller: { who: "bot", level: input.accessMode },
          })
          .pipe(
            Effect.retry({ times: 1, while: (error) => error._tag === "CallOutcomeUnknown" }),
            Effect.flatMap(Schema.decodeUnknownEffect(Sent)),
            Effect.mapError(
              (error) =>
                new Engine.Refused({
                  message: `The thread started on ${machine}, and its message didn't get through: ${error.message} Repeat bots.startThread with requestId ${requestId} to send it.`,
                }),
            ),
          );
        return { ...started, runId };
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
          ...(input.missedGraceMinutes === undefined
            ? {}
            : { missedGraceMinutes: input.missedGraceMinutes }),
          ...(input.eventRunsPerHour === undefined
            ? {}
            : { eventRunsPerHour: input.eventRunsPerHour }),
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
        .pipe(
          Effect.asVoid,
          Effect.catch((error) => {
            if (
              error._tag === "CallFailed" &&
              error.error === "CommandFailed" &&
              error.reason === `automations.remove failed: There is no automation ${automationId}.`
            ) {
              return Effect.void;
            }
            return Effect.fail(
              new Engine.Refused({
                message: `Could not delete routine ${automationId}: ${error.message}`,
              }),
            );
          }),
        ),
    setThreadAccess: (bot, threadId, accessMode) =>
      call(
        higher(bot.accessMode, accessMode),
        "threads.setAccessMode",
        { threadId, accessMode },
        ModeSet,
      ).pipe(Effect.asVoid),
    updateRoutineAccess: (bot, automationId, accessMode) =>
      calls
        .run(
          "automations.update",
          { automationId, accessMode },
          { who: "bot", level: runLevel(higher(bot.accessMode, accessMode)) },
        )
        .pipe(
          Effect.asVoid,
          Effect.catch((error) => {
            if (
              error._tag === "CallFailed" &&
              error.error === "CommandFailed" &&
              error.reason === `automations.update failed: There is no automation ${automationId}.`
            ) {
              return Effect.void;
            }
            return Effect.fail(
              new Engine.Refused({
                message: `Could not update routine ${automationId} access mode: ${error.message}`,
              }),
            );
          }),
        ),
  };
};

/** What a move does in threads that only the kernel's own work may: nobody asked for these steps. */
const makeMoveThreads = (calls: Calls.Calls["Service"]): Moves.Threads => {
  const run = (command: string, input: unknown) =>
    calls
      .run(command, input, { who: "bot", level: "full-access" })
      .pipe(Effect.mapError((error) => new Engine.Refused({ message: error.message })));
  return {
    isWorking: (threadId) =>
      run("threads.wait", { threadId, timeoutSeconds: 0 }).pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(ThreadStatus)),
        Effect.map(({ timedOut, pendingRequestIds }) => timedOut || pendingRequestIds.length > 0),
        Effect.mapError((error) => new Engine.Refused({ message: error.message })),
      ),
    remove: (threadId) => Effect.asVoid(run("threads.delete", { threadId })),
    removeProject: (projectId) => Effect.asVoid(run("projects.remove", { projectId })),
  };
};

export default Extension.make({
  activate: Effect.gen(function* () {
    yield* Setting.declarePage({
      id: "bots",
      titleKey: "page.bots.title",
      icon: "agent",
      navGroupKey: "navGroup.workspace",
      order: 105,
      scopes: ["user", "space"],
    });
    yield* Setting.declareSection({
      id: "bots.defaultModel",
      page: "bots",
      titleKey: "section.newBots",
      sectionOrder: 10,
      order: 10,
      scopes: ["user", "space"],
      view: "bots.settings.defaultModel",
      settings: ["bots.defaultModel"],
      searchTerms: [
        { titleKey: "setting.defaultModel.label", keywords: ["model", "default", "bots"] },
      ],
    });
    yield* Setting.declare(
      Setting.make("bots.defaultModel", {
        title: "Default model for new bots",
        description: "New bots use the Providers default unless you choose another model.",
        sync: true,
        schema: Schema.NullOr(ModelSelection),
        default: null,
        ui: {
          page: "bots",
          sectionKey: "section.newBots",
          sectionOrder: 10,
          order: 10,
          scopes: ["user", "space"],
          labelKey: "setting.defaultModel.label",
          hidden: true,
        },
      }),
    );
    yield* Setting.declare(Order.BotOrder);
    const calls = yield* Calls.Calls;
    const machine = yield* Machine.Machine;
    const { path: dataDir } = yield* DataDirectory;
    const { started } = yield* Extensions.Extensions;
    const engine = yield* Deferred.make<Engine.Engine>();
    const moves = yield* Deferred.make<Moves.Moves>();
    const context = yield* Effect.context<Extension.Services>();
    const offered = <Descriptor, Implementation>(
      point: ExtensionPoint.ExtensionPoint<Descriptor, Implementation>,
      extension: string,
    ) =>
      ExtensionPoint.contributions(point).pipe(
        Effect.map(
          (all) => all.find(({ extensionId }) => extensionId === extension)?.implementation,
        ),
        Effect.provideContext(context),
      );

    const links = yield* Machine.Links;
    yield* Commands.register({ engine, machine: machine.id, links });
    yield* Copies.settle({ engine: Deferred.await(engine), machine: machine.id, links });
    yield* MoveCommands.register({
      engine: Deferred.await(engine),
      moves: Deferred.await(moves),
      carrier: offered(Moving.carrier, "threads"),
      machine: machine.id,
      links,
    });
    const heldBy = yield* Moves.heldBy;
    yield* ExtensionPoint.contribute(Workspaces.runs, {
      descriptor: { title: "Bots" },
      implementation: { levelOf: () => Effect.succeed(undefined), heldBy },
    });
    yield* ExtensionPoint.contribute(Moving.movable, {
      descriptor: { title: "Bots" },
      implementation: Moves.whenReady(Deferred.await(moves)),
    });
    yield* Waiting.register({
      links,
      calls,
      folder: NodePath.join(dataDir, "waiting"),
      machine: machine.id,
    });
    yield* Effect.gen(function* () {
      yield* started;
      const emitEvent = (event: Engine.EmitEvent) =>
        calls
          .run("events.publish", event, { who: "bot", level: "auto-accept-edits" })
          .pipe(Effect.asVoid, Effect.ignore);
      const ready = yield* Engine.make({
        dataDir,
        threads: makeThreads(calls, links),
        emitEvent,
      });
      yield* ready.start;
      yield* ready.forgetOldReceipts.pipe(
        Effect.repeat(Schedule.spaced("1 day")),
        Effect.forkScoped,
      );
      yield* Routines.reconcile(ready, calls).pipe(
        Effect.catch((error) =>
          Effect.logWarning(`Could not check bot routines. ${error.message}`),
        ),
      );
      const moving = yield* Moves.make({
        engine: ready,
        machine: machine.id,
        label: calls
          .run("settings.get", { id: "machines.name" }, { who: "bot", level: "read-only" })
          .pipe(
            Effect.flatMap(Schema.decodeUnknownEffect(SettingState)),
            Effect.map(({ value }) =>
              typeof value === "string" && value.trim() !== "" ? value : NodeOS.hostname(),
            ),
            Effect.orElseSucceed(() => NodeOS.hostname()),
          ),
        threads: makeMoveThreads(calls),
        routines: offered(RoutineMoves.routines, "automations"),
      });
      yield* moving.recover;
      yield* Deferred.succeed(moves, moving);
      yield* Deferred.succeed(engine, ready);
      yield* Startup.follow(calls);
    }).pipe(Effect.forkScoped);
  }),
});
