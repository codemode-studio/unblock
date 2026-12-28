import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { AccessLevel, type Caller, rank } from "@unblock/contracts/caller";
import * as Workspaces from "@unblock/extension-threads/workspaces";
import { Calls, Collection, Command, Extension, ExtensionPoint, Store } from "@unblock/sdk";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FiberMap from "effect/FiberMap";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import { ClaudeCodeSource } from "./claude-code.ts";
import { CodexSource } from "./codex.ts";
import * as Source from "./source.ts";
import { T3CodeSource } from "./t3code.ts";

const ImportedScheduleRecord = Schema.Struct({
  id: Schema.String,
  automationId: Schema.String,
  importedAt: Schema.Number,
});

const ImportedSchedules = Collection.make("schedules", {
  schema: ImportedScheduleRecord,
  key: "id",
});

const SyncRecord = Schema.Struct({
  source: Schema.String,
  from: Schema.optional(Schema.String),
  level: AccessLevel,
  startedAt: Schema.Number,
});
type SyncRecord = typeof SyncRecord.Type;

const SyncRecords = Collection.make("syncs", { schema: SyncRecord, key: "source" });

const SYNC_INTERVAL = "1 minute";

const peopleOnly = ["palette", "cli"] as const;
const everyone = ["palette", "cli", "agent"] as const;

const isPerson = (caller: Caller) =>
  (caller.who ?? "person") === "person" && caller.thread === undefined;

const requirePerson = (caller: Caller, action: string) =>
  isPerson(caller)
    ? Effect.void
    : Effect.fail(
        refuse(`Only a person can ${action}; agents cannot access other apps' local histories.`),
      );

const Counts = Schema.Struct({
  imported: Schema.Int,
  existing: Schema.Int,
  skipped: Schema.Int,
});

const Sources = Command.make("import.sources", {
  title: "List import sources",
  description: "The apps Unblock can import projects, threads and schedules from.",
  access: "read",
  expose: everyone,
  input: Schema.Struct({}),
  output: Schema.Struct({ sources: Schema.Array(Source.Descriptor) }),
});

const PreviewCommand = Command.make("import.preview", {
  title: "Preview an import",
  description:
    "Reads another app's data read-only and lists the projects, threads and schedules available to import.",
  access: "read",
  expose: peopleOnly,
  input: Schema.Struct({
    source: Schema.NonEmptyString,
    from: Schema.optional(Schema.NonEmptyString),
  }),
  output: Schema.Struct({
    source: Schema.String,
    preview: Source.Preview,
  }),
});

const RunInput = Schema.Struct({
  source: Schema.NonEmptyString,
  from: Schema.optional(Schema.NonEmptyString),
  projects: Schema.optional(Schema.Array(Schema.String)),
  threads: Schema.optional(Schema.Array(Schema.String)),
  includeSchedules: Schema.optional(Schema.Boolean),
  fallbackModel: Schema.optional(Source.ModelSelection),
});

const RunOutput = Schema.Struct({
  source: Schema.String,
  from: Schema.String,
  projects: Counts,
  threads: Counts,
  schedules: Counts,
  messagesAppended: Schema.Int,
  threadIds: Schema.Array(Schema.String),
  automationIds: Schema.Array(Schema.String),
  warnings: Schema.Array(Schema.String),
});

const RunCommand = Command.make("import.run", {
  title: "Import from another app",
  description:
    "Copies chosen projects, run-less thread histories (archived as settled) and schedules (kept off until enabled) into this space. Safe to run twice: ids derive from the source, and threads not yet run here get newer messages.",
  access: "write",
  expose: peopleOnly,
  input: RunInput,
  output: RunOutput,
});

const KeepSyncing = Command.make("import.keepSyncing", {
  title: "Keep syncing from another app",
  description: "Runs import.run for the whole source now and every minute until enabled is false.",
  access: "write",
  expose: peopleOnly,
  input: Schema.Struct({
    source: Schema.NonEmptyString,
    enabled: Schema.Boolean,
    from: Schema.optional(Schema.NonEmptyString),
  }),
  output: Schema.Struct({
    syncing: Schema.Boolean,
    result: Schema.optional(RunOutput),
  }),
});

const SyncsCommand = Command.make("import.syncs", {
  title: "List import syncs",
  description: "Sources this space keeps syncing, with their last sync or error.",
  access: "read",
  expose: peopleOnly,
  input: Schema.Struct({}),
  output: Schema.Struct({
    syncs: Schema.Array(
      Schema.Struct({
        source: Schema.String,
        from: Schema.optional(Schema.String),
        startedAt: Schema.Number,
        lastSyncedAt: Schema.optional(Schema.Number),
        lastError: Schema.optional(Schema.String),
      }),
    ),
  }),
});

const canonicalFolder = (folder: string) => {
  try {
    return NodeFS.realpathSync(folder);
  } catch {
    return NodePath.resolve(folder);
  }
};

const refuse = (reason: string) => new Command.Failure({ reason });

const capAccess = (requested: Source.AccessMode, ceiling: AccessLevel): Source.AccessMode => {
  if (rank(requested) <= rank(ceiling)) return requested;
  if (ceiling === "read-only") return "approval-required";
  return ceiling;
};

const runLevel = (mode: Source.AccessMode): Source.AccessMode =>
  rank(mode) >= rank("auto-accept-edits") ? mode : "auto-accept-edits";

const ListedProjects = Schema.Struct({
  projects: Schema.Array(Schema.Struct({ id: Schema.String, workspaceRoot: Schema.String })),
});
const AddedProject = Schema.Struct({ project: Schema.Struct({ id: Schema.String }) });
const CreatedAutomation = Schema.Struct({ automation: Schema.Struct({ id: Schema.String }) });
const ListedProviders = Schema.Array(
  Schema.Struct({
    id: Schema.String,
    available: Schema.Boolean,
    models: Schema.optional(Schema.Array(Schema.Struct({ slug: Schema.String }))),
  }),
);

const resolveModel = (
  requested: Source.ModelSelection,
  providers: ReadonlyArray<{
    readonly id: string;
    readonly available: boolean;
    readonly models?: ReadonlyArray<{ readonly slug: string }> | undefined;
  }>,
  fallback: Source.ModelSelection | undefined,
): Source.ModelSelection => {
  const provider = providers.find((each) => each.id === requested.instanceId && each.available);
  if (provider !== undefined) {
    const models = provider.models ?? [];
    if (models.length === 0 || models.some((model) => model.slug === requested.model)) {
      return requested;
    }
    const firstModel = models[0]?.slug;
    if (firstModel !== undefined) return { instanceId: provider.id, model: firstModel };
  }
  if (fallback !== undefined) return fallback;
  return requested;
};

const sourceError = (error: Source.SourceError) => refuse(error.message);

const findSource = (
  all: ReadonlyArray<ExtensionPoint.Contribution<Source.Descriptor, Source.Implementation>>,
  id: string,
) => {
  const found = all.find((each) => each.descriptor.id === id);
  return found === undefined
    ? Effect.fail(
        refuse(
          `There is no import source named ${id}. import.sources lists the available sources.`,
        ),
      )
    : Effect.succeed(found);
};

const checkAutomationState = (
  calls: Calls.Calls["Service"],
  automationId: string,
): Effect.Effect<"exists" | "missing" | "unavailable"> =>
  calls.run("automations.get", { automationId }, { who: "automation", level: "read-only" }).pipe(
    Effect.as("exists" as const),
    Effect.catch((error) => {
      const missing =
        error._tag === "CallFailed" &&
        error.error === "CommandFailed" &&
        error.reason.includes("There is no automation");
      return Effect.succeed(missing ? ("missing" as const) : ("unavailable" as const));
    }),
  );

export default Extension.make({
  activate: Effect.gen(function* () {
    const calls = yield* Calls.Calls;
    const context = yield* Effect.context<Extension.Services>();
    const scheduleStore = yield* Store.collection(ImportedSchedules);
    const importLock = yield* Semaphore.make(1);
    const syncStore = yield* Store.collection(SyncRecords);
    const syncFibers = yield* FiberMap.make<string>();
    const syncStatus = new Map<string, { lastSyncedAt?: number; lastError?: string }>();
    const synced = new Map<string, { threadId: string; messageCount: number }>();

    yield* ExtensionPoint.contribute(Source.point, T3CodeSource);
    yield* ExtensionPoint.contribute(Source.point, ClaudeCodeSource);
    yield* ExtensionPoint.contribute(Source.point, CodexSource);

    const sources = ExtensionPoint.contributions(Source.point).pipe(Effect.provideContext(context));
    const workspaces = Effect.map(
      ExtensionPoint.contributions(Workspaces.point),
      ([offer]) => offer?.implementation,
    ).pipe(Effect.provideContext(context));

    yield* Command.handle(Sources, () =>
      Effect.map(sources, (all) => ({
        sources: all.map((each) => each.descriptor).toSorted((a, b) => a.id.localeCompare(b.id)),
      })),
    );

    yield* Command.handle(PreviewCommand, ({ source, from }, caller: Caller) =>
      Effect.gen(function* () {
        yield* requirePerson(caller, "preview external app histories");
        const contribution = yield* findSource(yield* sources, source);
        const preview = yield* contribution.implementation
          .inspect({ from })
          .pipe(Effect.mapError(sourceError));
        return { source: contribution.descriptor.id, preview };
      }),
    );

    const runImport = (input: typeof RunInput.Type, level: AccessLevel) =>
      importLock.withPermit(
        Effect.gen(function* () {
          const contribution = yield* findSource(yield* sources, input.source);
          const offer = yield* workspaces;
          if (offer?.importThread === undefined) {
            return yield* refuse("The threads extension is not ready to import conversations.");
          }
          const payload = yield* contribution.implementation
            .read({
              from: input.from,
              projectIds: input.projects,
              threadIds: input.threads,
              includeSchedules: input.includeSchedules,
            })
            .pipe(Effect.mapError(sourceError));

          const warnings = [...payload.warnings];
          const { projects } = yield* calls
            .run("projects.list", {}, { who: "automation", level: "read-only" })
            .pipe(
              Effect.flatMap(Schema.decodeUnknownEffect(ListedProjects)),
              Effect.mapError((error) =>
                refuse(`Could not list existing projects before importing: ${error.message}`),
              ),
            );
          const existingProjects = new Map(
            projects.map((p) => [canonicalFolder(p.workspaceRoot), p.id]),
          );

          const providers = yield* calls
            .run("threads.providers", {}, { who: "automation", level: "read-only" })
            .pipe(
              Effect.flatMap(Schema.decodeUnknownEffect(ListedProviders)),
              Effect.orElseSucceed(() => []),
            );

          const projectMap = new Map<string, string | null>();
          let projectsImported = 0;
          let projectsExisting = 0;
          let projectsSkipped = 0;

          for (const project of payload.projects) {
            if (project.noProject) {
              projectMap.set(project.sourceId, null);
              const listed = existingProjects.get(canonicalFolder(project.folder));
              if (listed !== undefined && offer.toNoProject !== undefined) {
                const problems = yield* offer
                  .toNoProject(listed)
                  .pipe(Effect.catch((reason) => Effect.succeed([reason])));
                warnings.push(...problems);
              }
              continue;
            }
            if (!project.exists) {
              projectsSkipped++;
              warnings.push(
                `Skipped project ${project.title}: folder ${project.folder} does not exist.`,
              );
              continue;
            }
            const canonical = canonicalFolder(project.folder);
            const already = existingProjects.get(canonical);
            if (already !== undefined) {
              projectMap.set(project.sourceId, already);
              projectsExisting++;
              continue;
            }
            const added = yield* calls
              .run(
                "projects.add",
                { folder: project.folder, ...(project.title ? { title: project.title } : {}) },
                { who: "automation", level: "auto-accept-edits" },
              )
              .pipe(
                Effect.flatMap(Schema.decodeUnknownEffect(AddedProject)),
                Effect.mapError((error) => error.message),
                Effect.result,
              );
            if (Result.isFailure(added)) {
              projectsSkipped++;
              warnings.push(`Skipped project ${project.title}: ${added.failure}`);
              continue;
            }
            projectMap.set(project.sourceId, added.success.project.id);
            projectsImported++;
            existingProjects.set(canonical, added.success.project.id);
            if (project.pinned) {
              yield* calls
                .run(
                  "projects.update",
                  { projectId: added.success.project.id, pinned: true },
                  { who: "automation", level: "auto-accept-edits" },
                )
                .pipe(Effect.ignore);
            }
          }

          let threadsImported = 0;
          let threadsExisting = 0;
          let threadsSkipped = 0;
          let messagesAppended = 0;
          const threadIds: Array<string> = [];

          for (const thread of payload.threads) {
            const targetProjectId = projectMap.get(thread.projectSourceId);
            if (targetProjectId === undefined) {
              threadsSkipped++;
              warnings.push(
                `Skipped thread ${thread.title}: its project (${thread.projectSourceId}) was not imported.`,
              );
              continue;
            }
            const syncKey = `${contribution.descriptor.id}:${thread.sourceId}`;
            const known = synced.get(syncKey);
            if (known?.messageCount === thread.messages.length) {
              threadIds.push(known.threadId);
              threadsExisting++;
              continue;
            }
            const accessMode = capAccess(thread.accessMode, level);
            const modelSelection = resolveModel(
              thread.modelSelection,
              providers,
              input.fallbackModel,
            );
            const imported = yield* offer
              .importThread({
                source: contribution.descriptor.id,
                sourceThreadId: thread.sourceId,
                projectId: targetProjectId,
                title: thread.title,
                modelSelection,
                accessMode,
                pinned: thread.pinned,
                settled: thread.settled,
                messages: thread.messages,
              })
              .pipe(Effect.result);
            if (Result.isFailure(imported)) {
              threadsSkipped++;
              warnings.push(`Skipped thread ${thread.title}: ${imported.failure}`);
              continue;
            }
            synced.set(syncKey, {
              threadId: imported.success.threadId,
              messageCount: thread.messages.length,
            });
            threadIds.push(imported.success.threadId);
            messagesAppended += imported.success.appended;
            if (imported.success.created) threadsImported++;
            else threadsExisting++;
          }

          let schedulesImported = 0;
          let schedulesExisting = 0;
          let schedulesSkipped = 0;
          const automationIds: Array<string> = [];

          if (input.includeSchedules !== false) {
            for (const schedule of payload.schedules) {
              const targetProjectId = projectMap.get(schedule.projectSourceId);
              if (targetProjectId === undefined) {
                schedulesSkipped++;
                warnings.push(
                  `Skipped schedule ${schedule.title}: its project (${schedule.projectSourceId}) was not imported.`,
                );
                continue;
              }
              if (targetProjectId === null) {
                schedulesSkipped++;
                warnings.push(
                  `Skipped schedule ${schedule.title}: it has no project, and an automation needs one.`,
                );
                continue;
              }
              const key = `import:${contribution.descriptor.id}:${schedule.sourceId}`;
              const recorded = yield* scheduleStore.get(key).pipe(Effect.result);
              if (Result.isFailure(recorded)) {
                schedulesSkipped++;
                warnings.push(
                  `Skipped schedule ${schedule.title}: could not read import record (${recorded.failure.message}).`,
                );
                continue;
              }
              if (Option.isSome(recorded.success)) {
                const existingState = yield* checkAutomationState(
                  calls,
                  recorded.success.value.automationId,
                );
                if (existingState === "exists") {
                  schedulesExisting++;
                  automationIds.push(recorded.success.value.automationId);
                  continue;
                }
                if (existingState === "unavailable") {
                  schedulesSkipped++;
                  warnings.push(
                    `Skipped schedule ${schedule.title}: could not verify existing imported automation ${recorded.success.value.automationId}.`,
                  );
                  continue;
                }
              }
              const accessMode = capAccess(schedule.accessMode, level);
              const modelSelection = resolveModel(
                schedule.modelSelection,
                providers,
                input.fallbackModel,
              );
              const created = yield* calls
                .run(
                  "automations.create",
                  {
                    name: schedule.title,
                    triggers: [schedule.trigger],
                    prompt: schedule.prompt,
                    projectId: targetProjectId,
                    modelSelection,
                    accessMode,
                    workspace: schedule.workspace,
                    enabled: false,
                  },
                  { who: "automation", level: runLevel(accessMode) },
                )
                .pipe(
                  Effect.flatMap(Schema.decodeUnknownEffect(CreatedAutomation)),
                  Effect.mapError((error) => error.message),
                  Effect.result,
                );
              if (Result.isFailure(created)) {
                schedulesSkipped++;
                warnings.push(`Skipped schedule ${schedule.title}: ${created.failure}`);
                continue;
              }
              const now = yield* Clock.currentTimeMillis;
              const saved = yield* scheduleStore
                .put({ id: key, automationId: created.success.automation.id, importedAt: now })
                .pipe(Effect.result);
              if (Result.isFailure(saved)) {
                const rollbackLevel = rank(accessMode) >= rank("auto") ? accessMode : "auto";
                const rollback = yield* calls
                  .run(
                    "automations.remove",
                    { automationId: created.success.automation.id },
                    { who: "automation", level: rollbackLevel },
                  )
                  .pipe(Effect.result);
                schedulesSkipped++;
                if (Result.isSuccess(rollback)) {
                  warnings.push(
                    `Skipped schedule ${schedule.title}: could not save its dedupe record (${saved.failure.message}); rolled back created automation.`,
                  );
                } else {
                  warnings.push(
                    `Skipped schedule ${schedule.title}: could not save its dedupe record (${saved.failure.message}); rollback of created automation ${created.success.automation.id} also failed (${rollback.failure.message}). Remove ${created.success.automation.id} manually before retrying.`,
                  );
                }
                continue;
              }
              schedulesImported++;
              automationIds.push(created.success.automation.id);
            }
          }

          return {
            source: contribution.descriptor.id,
            from: payload.from,
            projects: {
              imported: projectsImported,
              existing: projectsExisting,
              skipped: projectsSkipped,
            },
            threads: {
              imported: threadsImported,
              existing: threadsExisting,
              skipped: threadsSkipped,
            },
            schedules: {
              imported: schedulesImported,
              existing: schedulesExisting,
              skipped: schedulesSkipped,
            },
            messagesAppended,
            threadIds,
            automationIds,
            warnings,
          };
        }),
      );

    yield* Command.handle(RunCommand, (input, caller: Caller) =>
      requirePerson(caller, "import projects, threads or schedules").pipe(
        Effect.andThen(runImport(input, caller.level)),
      ),
    );

    const syncOnce = (record: SyncRecord) =>
      runImport({ source: record.source, from: record.from }, record.level).pipe(
        Effect.tap(() =>
          Effect.map(Clock.currentTimeMillis, (now) =>
            syncStatus.set(record.source, { lastSyncedAt: now }),
          ),
        ),
        Effect.tapError((error) =>
          Effect.sync(() =>
            syncStatus.set(record.source, {
              ...syncStatus.get(record.source),
              lastError: error.reason,
            }),
          ),
        ),
      );

    const keepSyncing = (record: SyncRecord) =>
      Effect.forever(
        Effect.sleep(SYNC_INTERVAL).pipe(Effect.andThen(Effect.ignore(syncOnce(record)))),
      );

    const threadsReady = ExtensionPoint.watch(Workspaces.point).pipe(
      Stream.filter((all) => all.some((each) => each.implementation.importThread !== undefined)),
      Stream.provideContext(context),
      Stream.runHead,
    );
    for (const record of yield* syncStore.query()) {
      yield* FiberMap.run(
        syncFibers,
        record.source,
        threadsReady.pipe(
          Effect.andThen(Effect.ignore(syncOnce(record))),
          Effect.andThen(keepSyncing(record)),
        ),
      );
    }

    yield* Command.handle(KeepSyncing, (input, caller: Caller) =>
      Effect.gen(function* () {
        yield* requirePerson(caller, "sync projects, threads or schedules from another app");
        const contribution = yield* findSource(yield* sources, input.source);
        const source = contribution.descriptor.id;
        if (!input.enabled) {
          yield* FiberMap.remove(syncFibers, source);
          syncStatus.delete(source);
          yield* syncStore
            .delete(source)
            .pipe(Effect.mapError((error) => refuse(`Could not stop syncing: ${error.message}`)));
          return { syncing: false };
        }
        const record: SyncRecord = {
          source,
          from: input.from,
          level: caller.level,
          startedAt: yield* Clock.currentTimeMillis,
        };
        const result = yield* syncOnce(record);
        yield* syncStore
          .put(record)
          .pipe(Effect.mapError((error) => refuse(`Could not save the sync: ${error.message}`)));
        yield* FiberMap.run(syncFibers, source, keepSyncing(record));
        return { syncing: true, result };
      }),
    );

    yield* Command.handle(SyncsCommand, (_input, caller: Caller) =>
      Effect.gen(function* () {
        yield* requirePerson(caller, "list import syncs");
        const records = yield* syncStore
          .query()
          .pipe(Effect.mapError((error) => refuse(`Could not read syncs: ${error.message}`)));
        return {
          syncs: records
            .map((record) =>
              Object.assign(
                { source: record.source, from: record.from, startedAt: record.startedAt },
                syncStatus.get(record.source),
              ),
            )
            .toSorted((a, b) => a.source.localeCompare(b.source)),
        };
      }),
    );
  }),
});
