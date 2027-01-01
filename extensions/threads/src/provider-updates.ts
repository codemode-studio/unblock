import { type Caller, localPerson } from "@unblock/contracts/caller";
import {
  DEFAULT_SERVER_SETTINGS,
  ProviderInstanceId,
  ServerProviderUpdateState,
} from "@unblock/orchestration-contracts";
import { Command, Extensions, Setting, Stream } from "@unblock/sdk";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Schema from "effect/Schema";
import * as EffectStream from "effect/Stream";

import * as Provider from "./provider.ts";
import type { Agents } from "./providers.ts";

/** One agent's program: its version, the newer one that is out, and the update under way. */
export const AgentUpdate = Schema.Struct({
  id: ProviderInstanceId,
  name: Schema.String,
  version: Schema.optional(Schema.String),
  /** The newer version, when one is out that works with this Unblock. */
  latest: Schema.optional(Schema.String),
  /** Whether threads.updateProviders can install it. */
  canUpdate: Schema.Boolean,
  /** What installs it by hand. */
  command: Schema.optional(Schema.String),
  /** Why it has to be installed by hand. */
  message: Schema.optional(Schema.String),
  /** The system's package manager, when it installed the agent and has the newer version. */
  system: Schema.optional(
    Schema.Struct({
      name: Schema.String,
      /** Whether threads.openSystemUpdate can open it for whoever asks. */
      canOpen: Schema.Boolean,
    }),
  ),
  /** Whether looking up the newest version failed. */
  checkFailed: Schema.optional(Schema.Boolean),
  /** An earlier agent in the list that runs the same program, so updating one updates both. */
  sameProgramAs: Schema.optional(ProviderInstanceId),
  /** The last update, or the one that runs now. */
  update: Schema.optional(ServerProviderUpdateState),
});
export type AgentUpdate = typeof AgentUpdate.Type;

const List = Schema.Array(AgentUpdate);

const Updates = Command.make("threads.providerUpdates", {
  title: "Check agents for updates",
  description:
    "Answers each agent's version, the newer one that is out, and how to get it. With fresh, looks up every version again instead of reusing what it found in the last hour.",
  access: "read",
  expose: ["palette", "cli", "link"],
  input: Schema.Struct({ fresh: Schema.optional(Schema.Boolean) }),
  output: List,
});

const Update = Command.make("threads.updateProviders", {
  title: "Update agents",
  description:
    "Updates every agent that Unblock can update, or with only, just those ids. Each runs the installer the agent came from and answers once the new version was checked. A running turn goes on in the version it started with, except that Codex refuses the update until its turns end. threads.providerUpdates follows it.",
  access: "admin",
  expose: ["palette", "cli", "link"],
  input: Schema.Struct({ only: Schema.optional(Schema.NonEmptyArray(ProviderInstanceId)) }),
  output: List,
});

const OpenSystemUpdate = Command.make("threads.openSystemUpdate", {
  title: "Update agents with the system",
  description:
    "Opens a terminal on this machine's screen that updates its system packages, for the agents that came from them. The person there reviews it and types their password.",
  access: "admin",
  expose: ["cli"],
  input: Schema.Struct({}),
  output: Schema.Struct({ command: Schema.String }),
});

const Changes = Stream.make("threads.providerUpdates", {
  title: "Agent updates as they change",
  description:
    "What threads.providerUpdates answers, now and again whenever a version is found or an update moves on.",
  access: "read",
  input: Schema.Struct({}),
  item: List,
});

const CheckForUpdates = Setting.make("threads.checkProviderUpdates", {
  title: "Check agents for updates",
  description:
    "Asks where each agent was installed from for its newest version, about once an hour while a window is open.",
  schema: Schema.Boolean,
  default:
    process.env.UNBLOCK_AGENT_UPDATE_CHECKS !== "off" &&
    DEFAULT_SERVER_SETTINGS.enableProviderUpdateChecks,
  ui: {
    page: "providers",
    sectionKey: "section.agentUpdates",
    sectionOrder: 30,
    order: 10,
    scopes: ["user", "machine"],
    labelKey: "setting.checkProviderUpdates.label",
    searchTitleKey: "setting.checkProviderUpdates.searchTitle",
  },
});

const UpdateAutomatically = Setting.make("threads.updateProvidersAutomatically", {
  title: "Update agents automatically",
  description:
    "Installs a new version a day after its release, once no agent works on this machine. Needs update checks. Agents that Unblock can't update are left alone.",
  schema: Schema.Boolean,
  default: DEFAULT_SERVER_SETTINGS.autoUpdateProviders,
  ui: {
    page: "providers",
    sectionKey: "section.agentUpdates",
    sectionOrder: 30,
    order: 20,
    scopes: ["user", "machine"],
    labelKey: "setting.updateProvidersAutomatically.label",
    searchTitleKey: "setting.updateProvidersAutomatically.searchTitle",
    hintKey: "setting.updateProvidersAutomatically.hint",
  },
});

const isOurs = (id: string) => id === CheckForUpdates.id || id === UpdateAutomatically.id;

export const declareSettings = Effect.andThen(
  Setting.declare(CheckForUpdates),
  Setting.declare(UpdateAutomatically),
);

/** What names files on this machine is for the person who owns it. */
const shownTo = (caller: Caller) => (list: ReadonlyArray<AgentUpdate>) =>
  Provider.accountShownTo(caller)
    ? list.map(({ system, ...rest }) => ({
        ...rest,
        ...(system && {
          system: { ...system, canOpen: system.canOpen && localPerson(caller) },
        }),
      }))
    : list.map(({ command: _command, message: _message, system: _system, update, ...rest }) => ({
        ...rest,
        ...(update && { update: { ...update, message: null, output: null } }),
      }));

export const register = Effect.fnUntraced(function* (agents: Agents, folder: string) {
  const { started } = yield* Extensions.Extensions;
  const settings = Effect.all({
    enableProviderUpdateChecks: Setting.get(CheckForUpdates),
    autoUpdateProviders: Setting.get(UpdateAutomatically),
  }).pipe(
    Effect.orElseSucceed(() => ({ enableProviderUpdateChecks: false, autoUpdateProviders: false })),
    Effect.provideService(Setting.Settings, yield* Setting.Settings),
  );
  const loading = yield* started.pipe(
    Effect.andThen(Effect.promise(() => import("./provider-updater.ts"))),
    Effect.flatMap((loaded) => loaded.make({ agents, folder, settings })),
    Effect.forkScoped,
  );
  const updater = Fiber.join(loading);
  const settingsChanged = EffectStream.unwrap(Setting.changes()).pipe(
    EffectStream.filter(({ item }) => item._tag === "Changed" && isOurs(item.setting.id)),
  );

  yield* Command.handle(Updates, ({ fresh = false }, caller) =>
    updater.pipe(
      Effect.tap((loaded) => loaded.check({ fresh })),
      Effect.flatMap((loaded) => loaded.list),
      Effect.map(shownTo(caller)),
    ),
  );
  yield* Command.handle(Update, ({ only }, caller) =>
    updater.pipe(
      Effect.flatMap((loaded) => loaded.update(only)),
      Effect.map(shownTo(caller)),
    ),
  );
  yield* Command.handle(OpenSystemUpdate, (_, caller) =>
    localPerson(caller)
      ? Effect.flatMap(updater, (loaded) => loaded.openSystemUpdate)
      : Effect.fail(
          new Command.Failure({
            reason: "Only a person at this machine can open a terminal on its screen.",
          }),
        ),
  );
  yield* Stream.handle(Changes, (_, { caller }) =>
    EffectStream.unwrap(Effect.map(updater, (loaded) => loaded.changes)).pipe(
      EffectStream.map(shownTo(caller)),
      EffectStream.zipWithIndex,
      EffectStream.map(([item, index]) => ({ sequence: index + 1, item })),
    ),
  );
  yield* updater.pipe(
    Effect.flatMap((loaded) =>
      EffectStream.runForEach(settingsChanged, () => loaded.check({ fresh: false })),
    ),
    Effect.catchCause((cause) => Effect.logWarning("Couldn't watch for agent updates.", cause)),
    Effect.forkScoped,
  );
});
