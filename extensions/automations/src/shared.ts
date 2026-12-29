import * as NodeCrypto from "node:crypto";

import { MachineId } from "@unblock/contracts/machine";
import * as Routines from "@unblock/extension-bots/routines";
import * as Sync from "@unblock/extension-sync/kind";
import { seemsSecret, textOf } from "@unblock/extension-sync/secrets";
import {
  type Calls,
  Command,
  ExtensionPoint,
  Registry,
  Store,
  Stream as SdkStream,
} from "@unblock/sdk";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Struct from "effect/Struct";

import { byAgent } from "./command.ts";
import { checkAction, settingsFields } from "./commands.ts";
import * as Engine from "./engine.ts";
import { type Action, actionBy, type Automation, AutomationId, StoredTrigger } from "./model.ts";

const Agent = ExtensionPoint.make<{ readonly id: string }, never>("threads/provider");
const Workflow = ExtensionPoint.make<
  {
    readonly name: string;
    readonly version: number;
    readonly accessMode: string;
    readonly project?: string;
  },
  never
>("workflows/definition");

const Projects = Schema.Struct({
  projects: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      workspaceRoot: Schema.String,
      repositoryIdentity: Schema.optional(
        Schema.NullOr(
          Schema.Struct({
            canonicalKey: Schema.String,
            rootPath: Schema.String,
          }),
        ),
      ),
    }),
  ),
});

const Value = Schema.Struct({
  ...Struct.omit(settingsFields, ["machine", "projectId"]),
  origin: MachineId,
  project: Schema.NonEmptyString,
  routine: Schema.optionalKey(Schema.Literal(true)),
  triggers: Schema.Array(StoredTrigger).check(Schema.isMinLength(1)),
  prompt: Schema.String,
  action: Schema.optionalKey(settingsFields.action),
  modelSelection: Schema.optionalKey(settingsFields.modelSelection),
  eventRunsPerHour: Schema.optionalKey(settingsFields.eventRunsPerHour),
  runsOn: Schema.optionalKey(MachineId),
  threadMode: Schema.Literals(["new", "continue"]),
});
type Value = typeof Value.Type;

const read = Sync.reader(Value);
const encode = Schema.encodeSync(Value);
const originOf = (automation: Automation) => automation.originMachine ?? automation.machine;
const failed = (error: { readonly message: string }) =>
  new Sync.SyncFailed({ reason: error.message });
const waiting = (message: string) => Effect.fail(new Sync.SyncFailed({ reason: message }));

const isBot = (
  action: Action | undefined,
): action is Extract<Action, { kind: "command" }> & { command: "bots.send" | "bots.consolidate" } =>
  action?.kind === "command" &&
  (action.command === "bots.send" || action.command === "bots.consolidate");

const unsafe = ({ origin: _origin, runsOn: _runsOn, ...value }: Value) => {
  const { action } = value;
  const bot = isBot(action) ? action.input.bot : undefined;
  const text =
    typeof bot === "string" && /^bot-[a-z0-9-]+$/.test(bot)
      ? JSON.stringify(value).replaceAll(JSON.stringify(bot), '""')
      : JSON.stringify(value);
  if (
    seemsSecret(text) ||
    value.triggers.some((trigger) => trigger.kind === "webhook" && trigger.headers !== undefined)
  ) {
    return "It may contain a secret, so it stays on this computer. Remove the secret or webhook header filters.";
  }
  if (/(?:^|[\s"'=(])(?:~?\/[^/\s]|[a-z]:\\|file:\/\/)/im.test(textOf(value))) {
    return "It includes a local path. Use a project reference or a relative path instead.";
  }
  return undefined;
};

const projectsOf = (calls: Calls.Calls["Service"]) =>
  calls.run("projects.list", {}, { who: "automation", level: "read-only" }).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(Projects)),
    Effect.map(({ projects }) => {
      const ids = new Map<string, string>();
      const names = new Map<string, string | null>();
      for (const { id, workspaceRoot, repositoryIdentity } of projects) {
        if (repositoryIdentity?.rootPath !== workspaceRoot) continue;
        const name = repositoryIdentity.canonicalKey;
        if (!/^[a-z0-9.-]+(?:\/[\w.~%!*'()-]+)+$/.test(name)) continue;
        ids.set(id, name);
        ids.set(workspaceRoot, name);
        names.set(name, names.has(name) ? null : id);
      }
      return { ids, names };
    }),
    Effect.mapError(failed),
  );
type Projects = Effect.Success<ReturnType<typeof projectsOf>>;

const references = Effect.fnUntraced(function* (
  settings: Pick<Automation, "action" | "triggers">,
  project: (id: string) => Effect.Effect<string, Sync.SyncFailed>,
) {
  const triggers = yield* Effect.forEach(settings.triggers, (trigger) =>
    typeof trigger.projectId === "string"
      ? Effect.map(project(trigger.projectId), (projectId) => ({ ...trigger, projectId }))
      : Effect.succeed(trigger),
  );
  const action = settings.action;
  if (action?.kind === "command" && typeof action.input.projectId === "string") {
    const projectId = yield* project(action.input.projectId);
    return { triggers, action: { ...action, input: { ...action.input, projectId } } };
  }
  return { triggers, ...(action === undefined ? {} : { action }) };
});

const digest = (id: string, value: Value, dependency: unknown) =>
  NodeCrypto.createHash("sha256")
    .update(JSON.stringify([id, encode(value), dependency]))
    .digest("hex");

export const make = Effect.fnUntraced(function* (calls: Calls.Calls["Service"]) {
  const registry = yield* Registry;
  const routines = Effect.map(
    registry.contributions(Routines.point),
    (all) => all.find((each) => each.extensionId === "bots")?.implementation,
  );
  const commands = {
    named: (id: string) =>
      Effect.map(
        registry.descriptors(Command.point),
        (all) => all.find((each) => each.descriptor.id === id)?.descriptor,
      ),
    isStream: (id: string) =>
      Effect.map(registry.descriptors(SdkStream.point), (all) =>
        all.some((each) => each.descriptor.id === id),
      ),
  };

  const botOf = Effect.fnUntraced(function* (action: Action | undefined) {
    if (!isBot(action)) return undefined;
    const id = action.input.bot;
    const service = yield* routines;
    if (typeof id !== "string" || service === undefined)
      return yield* waiting("This action needs a bot's ID.");
    const bot = yield* service.get(id).pipe(Effect.mapError(failed));
    if (bot === undefined) return yield* waiting("Waiting for the bot to sync to this computer.");
    return { ...bot, id, set: service.set };
  });

  const dependencyOf = Effect.fnUntraced(function* (
    value: Value,
    projects: Projects,
    bot: Routines.Binding | undefined,
  ) {
    if (bot !== undefined) return { bot: bot.name, hash: bot.hash };
    const action = value.action;
    if (action?.kind !== "command" || action.command !== "workflows.start") return undefined;
    const { workflow, version } = action.input;
    const found = (yield* registry.descriptors(Workflow))
      .filter(
        ({ descriptor }) =>
          descriptor.name === workflow && (version === undefined || descriptor.version === version),
      )
      .toSorted((a, b) => b.descriptor.version - a.descriptor.version)[0];
    if (found === undefined)
      return yield* waiting("Add or approve the workflow on this computer first.");
    const { descriptor, extensionId } = found;
    const project =
      descriptor.project === undefined ? undefined : projects.ids.get(descriptor.project);
    if (descriptor.project !== undefined && project === undefined)
      return yield* waiting("The workflow needs a project with a Git remote.");
    return { extensionId, version: descriptor.version, accessMode: descriptor.accessMode, project };
  });

  const portable = Effect.fnUntraced(function* (automation: Automation, projects: Projects) {
    if (byAgent(automation) || actionBy(automation).thread !== undefined)
      return yield* waiting(
        "The agent's permissions belong to a thread here, so the automation stays here.",
      );
    const bot = yield* botOf(automation.action);
    const project = (id: string) => {
      if (id === bot?.memoryProjectId) return Effect.succeed(bot.id);
      const name = projects.ids.get(id);
      if (name === undefined) return waiting("Its project needs a Git remote to sync.");
      if (projects.names.get(name) !== id)
        return waiting(
          "Several checkouts of its repository are here. Keep just one to sync this automation.",
        );
      return Effect.succeed(name);
    };
    const value = read({
      name: automation.name,
      origin: originOf(automation),
      enabled: automation.enabled,
      project: yield* project(automation.projectId),
      ...(bot && (bot.routines.includes(automation.id) || automation.routineBotId === bot.id)
        ? { routine: true }
        : {}),
      prompt: automation.prompt,
      accessMode: automation.accessMode,
      workspace: automation.workspace,
      threadMode: automation.threadMode,
      missedGraceMinutes: automation.missedGraceMinutes,
      ...(automation.eventRunsPerHour === undefined
        ? {}
        : { eventRunsPerHour: automation.eventRunsPerHour }),
      ...(automation.modelSelection === undefined
        ? {}
        : { modelSelection: automation.modelSelection }),
      ...(automation.runsOn === undefined ? {} : { runsOn: automation.runsOn }),
      ...(yield* references(automation, project)),
    });
    if (value === undefined) return yield* waiting(Sync.unreadable.held);
    const problem = unsafe(value);
    if (problem !== undefined) return yield* waiting(problem);
    return { value, bot };
  });

  const fingerprint = Effect.fnUntraced(function* (automation: Automation) {
    const projects = yield* projectsOf(calls);
    const { value, bot } = yield* portable(automation, projects);
    return digest(automation.id, value, yield* dependencyOf(value, projects, bot));
  });

  const register = Effect.fnUntraced(function* (ready: Engine.Engine, self: string) {
    const stored = yield* Store.collection(Engine.Automations);
    const titles = new Map<string, string>();
    const list = Effect.fnUntraced(function* (known: ReadonlyArray<string>) {
      const all = new Map<string, Sync.Listed>(
        known.map((id) => [id, { title: titles.get(id) ?? id }]),
      );
      const automations = yield* ready.list;
      if (!automations.length) return all;
      const projects = yield* projectsOf(calls);
      for (const automation of automations) {
        const result = yield* Effect.result(portable(automation, projects));
        const title = automation.name;
        all.set(
          automation.id,
          result._tag === "Success"
            ? { title, value: encode(result.success.value) }
            : { title, held: result.failure.message },
        );
      }
      return all;
    });

    const replace = Effect.fnUntraced(function* (id: string, expected: unknown, wanted: unknown) {
      if (!Schema.is(AutomationId)(id)) return Sync.unreadable;
      const projects = yield* projectsOf(calls);
      const automations = yield* ready.list;
      const before = automations.find((each) => each.id === id);
      const here = before && (yield* portable(before, projects));
      if (!Equal.equals(here && encode(here.value), expected)) return "changed" as const;
      const save = Effect.fnUntraced(function* (next?: Automation, owned?: typeof here) {
        const outcome = yield* ready.replaceShared(before, next);
        if (outcome === "saved") {
          const previous = here?.value.routine ? here.bot : undefined;
          const current = owned?.value.routine ? owned.bot : undefined;
          if (previous && previous.id !== current?.id) yield* previous.set(previous.id, id, false);
          if (current && current.id !== previous?.id) yield* current.set(current.id, id, true);
        }
        return outcome;
      });
      if (wanted === undefined) return yield* save();
      const value = read(wanted);
      if (value === undefined) return Sync.unreadable;
      titles.set(id, value.name);
      if (before && value.origin !== originOf(before)) {
        return Sync.hold(
          "A synced edit cannot move a schedule. Move it while both computers are connected.",
        );
      }
      const problem = unsafe(value);
      if (problem !== undefined) return Sync.hold(problem);
      yield* checkAction(commands, { ...value, byAgent: false });
      const agent = value.modelSelection?.instanceId;
      if (
        agent !== undefined &&
        !(yield* registry.descriptors(Agent)).some(({ descriptor }) => descriptor.id === agent)
      ) {
        return Sync.hold(Sync.missingAgent(agent));
      }
      const bot = yield* botOf(value.action);
      if (value.routine && !bot) return Sync.unreadable;
      const project = (name: string) => {
        if (name === bot?.id) return Effect.succeed(bot.memoryProjectId);
        const found = projects.names.get(name);
        if (found === null)
          return waiting(
            `Several checkouts of ${name} are here. Keep just one to sync this automation.`,
          );
        return found === undefined
          ? waiting(`Add the project ${name} on this computer first.`)
          : Effect.succeed(found);
      };
      const projectId = yield* project(value.project);
      const local = yield* references(value, project);
      yield* dependencyOf(value, projects, bot);
      if (!before && value.enabled) {
        const similar = automations.find((each) => {
          if (!each.enabled || each.machine !== self) return false;
          const sameTask =
            local.action?.kind === "command"
              ? Equal.equals(each.action, local.action)
              : each.prompt === value.prompt && each.projectId === projectId;
          return (
            sameTask &&
            local.triggers.some(
              ({ id: _id, ...trigger }) =>
                trigger.kind === "schedule" &&
                each.triggers.some(({ id: _other, ...other }) => Equal.equals(other, trigger)),
            )
          );
        });
        if (similar)
          return Sync.hold(
            `“${Sync.plainly(similar.name)}” already schedules this task here. Pause one of the two schedules to sync them.`,
          );
      }
      const now = yield* Clock.currentTimeMillis;
      const { origin, project: _project, routine: _routine, ...settings } = value;
      const person = { who: "person" } as const;
      return yield* save(
        {
          ...settings,
          ...local,
          id,
          projectId,
          machine: before?.machine ?? origin,
          originMachine: origin,
          ...(value.routine && bot ? { routineBotId: bot.id } : {}),
          createdAt: before?.createdAt ?? now,
          updatedAt: now,
          createdBy: before?.createdBy ?? person,
          actionBy: person,
          updatedBy: person,
          threadId: null,
          lastRun: null,
          nextRuns: {},
          nextRunAt: null,
        },
        { value, bot },
      );
    });

    const implementation: Sync.Kind = {
      list,
      replace: (id, expected, value) =>
        replace(id, expected, value).pipe(
          Effect.catch((error) => Effect.succeed(Sync.hold(error.message))),
        ),
      changed: Stream.merge(
        Stream.orDie(stored.watch({ changesOnly: true })),
        registry.watch(Workflow),
      ),
    };
    yield* ExtensionPoint.contribute(Sync.point, {
      descriptor: { id: "automations" },
      implementation,
    });
  });

  return {
    register,
    fingerprint: (automation: Automation) =>
      fingerprint(automation).pipe(Effect.orElseSucceed(() => undefined)),
  };
});
