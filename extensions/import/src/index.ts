import { type AccessLevel, type Caller, rank } from "@unblock/contracts/caller";
import * as Workspaces from "@unblock/extension-threads/workspaces";
import { Calls, Collection, Command, Extension, ExtensionPoint, Store } from "@unblock/sdk";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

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

const everyone = ["palette", "cli", "agent"] as const;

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
  expose: everyone,
  input: Schema.Struct({
    source: Schema.NonEmptyString,
    from: Schema.optional(Schema.NonEmptyString),
  }),
  output: Schema.Struct({
    source: Schema.String,
    preview: Source.Preview,
  }),
});

const RunCommand = Command.make("import.run", {
  title: "Import from another app",
  description:
    "Copies chosen projects, run-less thread histories (archived as settled) and schedules (kept off until enabled) into this space. Safe to run twice: ids derive from the source.",
  access: "write",
  expose: everyone,
  input: Schema.Struct({
    source: Schema.NonEmptyString,
    from: Schema.optional(Schema.NonEmptyString),
    projects: Schema.optional(Schema.Array(Schema.String)),
    threads: Schema.optional(Schema.Array(Schema.String)),
    includeSchedules: Schema.optional(Schema.Boolean),
    fallbackModel: Schema.optional(Source.ModelSelection),
  }),
  output: Schema.Struct({
    source: Schema.String,
    from: Schema.String,
    projects: Counts,
    threads: Counts,
    schedules: Counts,
    threadIds: Schema.Array(Schema.String),
    automationIds: Schema.Array(Schema.String),
    warnings: Schema.Array(Schema.String),
  }),
});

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
const ListedProviders = Schema.Struct({
  providers: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      available: Schema.Boolean,
      models: Schema.Array(Schema.Struct({ slug: Schema.String })),
    }),
  ),
});

const resolveModel = (
  requested: Source.ModelSelection,
  providers: ReadonlyArray<{
    readonly id: string;
    readonly available: boolean;
    readonly models: ReadonlyArray<{ readonly slug: string }>;
  }>,
  fallback: Source.ModelSelection | undefined,
): Source.ModelSelection => {
  const provider = providers.find((each) => each.id === requested.instanceId);
  if (provider !== undefined) {
    if (provider.models.some((model) => model.slug === requested.model)) return requested;
    const firstModel = provider.models[0]?.slug;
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

const canKeepAutomation = (calls: Calls.Calls["Service"], automationId: string) =>
  calls.run("automations.get", { automationId }, { who: "automation", level: "read-only" }).pipe(
    Effect.as(true),
    Effect.orElseSucceed(() => false),
  );

export default Extension.make({
  activate: Effect.gen(function* () {
    const calls = yield* Calls.Calls;
    const context = yield* Effect.context<Extension.Services>();
    const scheduleStore = yield* Store.collection(ImportedSchedules);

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

    yield* Command.handle(PreviewCommand, ({ source, from }) =>
      Effect.gen(function* () {
        const contribution = yield* findSource(yield* sources, source);
        const preview = yield* contribution.implementation
          .inspect({ from })
          .pipe(Effect.mapError(sourceError));
        return { source: contribution.descriptor.id, preview };
      }),
    );

    yield* Command.handle(RunCommand, (input, caller: Caller) =>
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
        const existingProjects = yield* calls
          .run("projects.list", {}, { who: "automation", level: "read-only" })
          .pipe(
            Effect.flatMap(Schema.decodeUnknownEffect(ListedProjects)),
            Effect.map((list) => new Map(list.projects.map((p) => [p.workspaceRoot, p.id]))),
            Effect.orElseSucceed(() => new Map<string, string>()),
          );

        const providers = yield* calls
          .run("threads.providers", {}, { who: "automation", level: "read-only" })
          .pipe(
            Effect.flatMap(Schema.decodeUnknownEffect(ListedProviders)),
            Effect.map((list) => list.providers),
            Effect.orElseSucceed(() => []),
          );

        const projectMap = new Map<string, string>();
        let projectsImported = 0;
        let projectsExisting = 0;
        let projectsSkipped = 0;

        for (const project of payload.projects) {
          if (!project.exists) {
            projectsSkipped++;
            warnings.push(
              `Skipped project ${project.title}: folder ${project.folder} does not exist.`,
            );
            continue;
          }
          const already = existingProjects.get(project.folder);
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
          if (already !== undefined) {
            projectsExisting++;
          } else {
            projectsImported++;
            existingProjects.set(project.folder, added.success.project.id);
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
        }

        let threadsImported = 0;
        let threadsExisting = 0;
        let threadsSkipped = 0;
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
          const accessMode = capAccess(thread.accessMode, caller.level);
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
          threadIds.push(imported.success.threadId);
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
            const key = `import:${contribution.descriptor.id}:${schedule.sourceId}`;
            const recorded = yield* scheduleStore
              .get(key)
              .pipe(Effect.orElseSucceed(() => Option.none()));
            if (
              Option.isSome(recorded) &&
              (yield* canKeepAutomation(calls, recorded.value.automationId))
            ) {
              schedulesExisting++;
              automationIds.push(recorded.value.automationId);
              continue;
            }
            const accessMode = capAccess(schedule.accessMode, caller.level);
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
            yield* scheduleStore
              .put({ id: key, automationId: created.success.automation.id, importedAt: now })
              .pipe(Effect.ignore);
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
          threadIds,
          automationIds,
          warnings,
        };
      }),
    );
  }),
});
