import { type Caller, linkConnection } from "@unblock/contracts/caller";
import { SettingInvalid, type SettingState } from "@unblock/contracts/setting";
import {
  OrchestrationV2ProviderCapabilities,
  ProviderAuthMethod,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSetupError,
  RuntimeMode,
  type ServerProvider,
  ServerProviderAuth,
  ServerProviderModel,
  ServerProviderUsageLimits,
} from "@unblock/orchestration-contracts";
import type * as OrchestrationRuntime from "@unblock/orchestration/host/OrchestrationRuntime";
import type { ProviderAuthController } from "@unblock/provider-core/server/auth";
import type {
  ProviderMaintenanceCapabilities,
  ProviderMaintenanceResolverServices,
} from "@unblock/provider-core/server/maintenanceResolver";
import type * as ProviderAdapter from "@unblock/provider-core/server/ProviderAdapter";
import type { ProviderUsageLimitsReport } from "@unblock/provider-core/server/snapshot";
import { applyUsageLimitsUpdate, makeUsageLimits } from "@unblock/provider-core/server/usageLimits";
import { ExtensionPoint, Setting } from "@unblock/sdk";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import type * as HttpClient from "effect/http/HttpClient";

import type * as ContextParts from "./context-parts.ts";
import type * as Workspaces from "./workspaces.ts";

export const InstanceEntry = Schema.Struct({
  id: Schema.String.check(Schema.isPattern(/^[a-zA-Z][a-zA-Z0-9_-]{0,47}$/)),
  name: Schema.String,
  accentColor: Schema.optional(Schema.String),
  program: Schema.optional(Schema.String),
  launchArguments: Schema.optional(Schema.String),
  home: Schema.optional(Schema.String),
});

/** The config folder an agent keeps its sign-in in, empty for its default, and whether only this space uses it. */
export const SignInFolder = Schema.Struct({ folder: Schema.String, own: Schema.Boolean });
export type SignInFolder = typeof SignInFolder.Type;

type InstanceLayers = Readonly<
  Record<"program" | "launchArguments" | "home" | "instances", SettingState["layer"]>
>;

export const resolveInstances = (
  base: { readonly id: ProviderInstanceId; readonly name: string },
  defaultProgram: string,
  input: {
    readonly program: string;
    readonly launchArguments: string;
    readonly home: string;
    readonly instances: ReadonlyArray<typeof InstanceEntry.Type>;
    readonly layers?: InstanceLayers;
  },
) => {
  const program = input.program.trim() || defaultProgram;
  const primary = { ...base, ...input.instances.find((item) => item.id === base.id) };
  if (input.layers?.instances === "user") {
    for (const field of ["program", "launchArguments", "home"] as const) {
      if (input.layers[field] === "space") delete primary[field];
    }
  }
  const entries = new Map<string, typeof InstanceEntry.Type>([[base.id, primary]]);
  for (const item of input.instances) {
    if (!entries.has(item.id)) entries.set(item.id, item);
  }
  return Array.from(entries.values(), (item) => {
    const inherits = item.home === undefined && item.id === base.id;
    const home = (inherits ? input.home : (item.home ?? "")).trim();
    return {
      identity: {
        id: ProviderInstanceId.make(item.id),
        name: item.name.trim() || (item.id === base.id ? base.name : item.id),
        ...(item.accentColor ? { accentColor: item.accentColor } : {}),
        signIn: {
          folder: home,
          own: input.layers?.[inherits ? "home" : "instances"] === "space",
        },
      },
      chosen: {
        program: item.program?.trim() || program,
        launchArguments: item.launchArguments ?? input.launchArguments,
        home,
      },
    };
  });
};

const readSettingWithLayer = <A>(setting: Setting.Setting<A>) =>
  Effect.flatMap(Setting.inspect(setting.id), (state) =>
    Schema.decodeUnknownEffect(Schema.toCodecJson(setting.schema))(state.value).pipe(
      Effect.mapError((error) => new SettingInvalid({ id: setting.id, issue: error.message })),
      Effect.map((value) => ({ value, layer: state.layer })),
    ),
  );

export const readInstances = (
  base: { readonly id: ProviderInstanceId; readonly name: string },
  settings: {
    readonly program: Setting.Setting<string>;
    readonly launchArguments: Setting.Setting<string>;
    readonly home: Setting.Setting<string>;
    readonly instances: Setting.Setting<ReadonlyArray<typeof InstanceEntry.Type>>;
  },
) =>
  Effect.map(
    Effect.all({
      program: readSettingWithLayer(settings.program),
      launchArguments: readSettingWithLayer(settings.launchArguments),
      home: readSettingWithLayer(settings.home),
      instances: readSettingWithLayer(settings.instances),
    }),
    ({ program, launchArguments, home, instances }) =>
      resolveInstances(base, settings.program.default, {
        program: program.value,
        launchArguments: launchArguments.value,
        home: home.value,
        instances: instances.value,
        layers: {
          program: program.layer,
          launchArguments: launchArguments.layer,
          home: home.layer,
          instances: instances.layer,
        },
      }),
  );

/** A limit an agent's terms put on automations and bots, and how to say it. */
export const Unattended = Schema.Struct({ allowed: Schema.Boolean, notice: Schema.String });
export type Unattended = typeof Unattended.Type;

/** An agent a thread can run, as a client lists it. */
export const Descriptor = Schema.Struct({
  id: ProviderInstanceId,
  name: Schema.String,
  driver: ProviderDriverKind,
  capabilities: OrchestrationV2ProviderCapabilities,
  available: Schema.Boolean,
  /** Optional short summary shown in provider catalogs and ACP search. */
  description: Schema.optional(Schema.String),
  /** Optional theme accent color name (e.g. "blue", "orange") for distinguishing instances. */
  accentColor: Schema.optional(Schema.String),
  /** Why the agent cannot run, and what to do about it, when it is not available. */
  reason: Schema.optional(Schema.String),
  /** Whether its extension is still finding out if it can run. A message sent to it meanwhile waits. */
  checking: Schema.optional(Schema.Boolean),
  /** Whether the agent's program was found, once it has been checked. */
  installed: Schema.optional(Schema.Boolean),
  /** The version its program reports. */
  version: Schema.optional(Schema.String),
  /** Whether an account is signed in, and which, as far as the agent says. */
  auth: Schema.optional(ServerProviderAuth),
  signIn: Schema.optional(SignInFolder),
  /** Whether the agent supports in-app sign-in flows. */
  canAuthenticate: Schema.optional(Schema.Boolean),
  /** Whether the agent signs in only through its own program, which terminal.openSignIn runs. */
  terminalSignIn: Schema.optional(Schema.Boolean),
  /** Whether the agent supports in-app sign-out. */
  canLogout: Schema.optional(Schema.Boolean),
  /** Sign-in methods the agent offers, in the app or in a terminal. */
  authMethods: Schema.optional(Schema.Array(ProviderAuthMethod)),
  /** The subscription limits the agent last reported, filled in by threads.providers. */
  usageLimits: Schema.optional(ServerProviderUsageLimits),
  /** The models a thread may select with this agent, with their options described as data. */
  models: Schema.optional(Schema.Array(ServerProviderModel)),
  /** The access modes the agent can run in; a thread in another runs as approval-required. */
  supportedRuntimeModes: Schema.optional(Schema.Array(RuntimeMode)),
  /** What its terms say about work nobody watches, such as an automation's or a bot's. */
  unattended: Schema.optional(Unattended),
  /** Whether the agent shortens its own context when a thread sends /compact. */
  compactsContext: Schema.optional(Schema.Boolean),
  /** Whether the agent writes short text, such as a thread's title; its implementation then has textGeneration. */
  textGeneration: Schema.optional(Schema.Boolean),
  /**
   * Whether its writer also writes from a person's code (commit messages, pull requests, branch
   * names): only an agent whose writer runs no command and reads no file declares it.
   */
  textFromCode: Schema.optional(Schema.Boolean),
  /** Paths, relative to a checkout, holding the agent's settings, hooks or tool servers; work moved in over a limited link may not change them. */
  configPaths: Schema.optional(Schema.Array(Schema.String)),
  /** Variables the agent configures itself with, by name or by a prefix ending in `_`; no threads/environment contribution may set them. */
  environment: Schema.optional(Schema.Array(Schema.String)),
});
export type Descriptor = typeof Descriptor.Type;

const About = {
  name: Schema.String,
  description: Schema.optional(Schema.String),
};

/** What a person can name in a message to an agent: a skill as `$name`, a command as `/name`. */
export const Offered = Schema.Struct({
  skills: Schema.Array(
    Schema.Struct({
      ...About,
      title: Schema.optional(Schema.String),
      path: Schema.optional(
        Schema.String.annotate({ description: "Its file, when the caller may read it." }),
      ),
    }),
  ),
  commands: Schema.Array(Schema.Struct(About)),
});
export type Offered = typeof Offered.Type;

const DESCRIPTION_MOST = 200;

const about = (description: string | undefined) => {
  const line = description?.replace(/\s+/g, " ").trim().slice(0, DESCRIPTION_MOST);
  return line ? { description: line } : {};
};

/** What a provider's own list of skills and commands offers a person. */
export const offeredFrom = ({
  skills = [],
  slashCommands = [],
}: Partial<Pick<ServerProvider, "skills" | "slashCommands">>): Offered => {
  return {
    skills: skills
      .filter(({ enabled, userInvocable }) => enabled && userInvocable !== false)
      .map(({ name, path, displayName, shortDescription, description }) => ({
        name,
        path,
        ...(displayName ? { title: displayName } : {}),
        ...about(shortDescription ?? description),
      })),
    commands: slashCommands.map(({ name, description, input }) => ({
      name,
      ...about(description ?? input?.hint),
    })),
  };
};

export const accountShownTo = (caller: Caller) =>
  (caller.device === undefined || caller.level === "full-access") &&
  (linkConnection(caller) ||
    ((caller.who ?? "person") === "person" && caller.thread === undefined));

const withoutAccount = ({ signIn: _signIn, ...descriptor }: Descriptor): Descriptor => {
  if (descriptor.auth?.email === undefined) return descriptor;
  const { email: _email, ...auth } = descriptor.auth;
  return { ...descriptor, auth };
};

/** Why the agent may not take this work, when its terms rule out automations and bots. */
export const refusesUnattended = (
  isUnattended: boolean,
  descriptor: Pick<Descriptor, "unattended"> | undefined,
) =>
  isUnattended && descriptor?.unattended?.allowed === false
    ? descriptor.unattended.notice
    : undefined;

export const descriptorFor = (caller: Caller) =>
  accountShownTo(caller) ? (descriptor: Descriptor) => descriptor : withoutAccount;

export const listFor = (caller: Caller) => (descriptors: ReadonlyArray<Descriptor>) =>
  accountShownTo(caller) ? descriptors : descriptors.map(withoutAccount);

/** How an agent's program was installed and is updated. */
export interface Maintenance {
  /**
   * Builds what finds out who installed the program, which is newest and what updates it. It
   * remembers its answer until asked for a `fresh` one. `npmCacheDir` is where npm may keep what it
   * reads about versions.
   */
  readonly make: (host: {
    readonly npmCacheDir: string;
  }) => Effect.Effect<
    (options?: { readonly fresh?: boolean }) => Effect.Effect<ProviderMaintenanceCapabilities>,
    never,
    ProviderMaintenanceResolverServices | HttpClient.HttpClient
  >;
  /** Looks at the program again and offers what it found. */
  readonly checkAgain: Effect.Effect<unknown, unknown>;
}

export interface Implementation {
  /**
   * Builds the adapter with the runtime's services, once while the agent is
   * available; the scope closes when it is withdrawn. Its `instanceId` and
   * `driver` are the descriptor's `id` and `driver`.
   */
  readonly adapter: Effect.Effect<
    ProviderAdapter.ProviderAdapter["Service"],
    unknown,
    OrchestrationRuntime.AdapterHost
  >;
  /**
   * Builds how the agent writes short text, when the descriptor says
   * `textGeneration`, beside the adapter and for as long. A thread's title
   * comes from its own agent when that agent can write one, and from any
   * agent that can otherwise. Another agent's writer is given no
   * modelSelection, and then chooses its own model. `fromRunner` in
   * `@unblock/provider-core/server/textGenerationOperations` makes the rest
   * from a function that answers a prompt with JSON.
   */
  /** The subscription limits the agent last reported, when it reports them. */
  readonly usageLimits?: Effect.Effect<ServerProviderUsageLimits | undefined>;
  /** Emits the current reading immediately and again when it changes or clears. */
  readonly usageChanges?: Stream.Stream<ServerProviderUsageLimits | undefined>;
  /** Interactive sign-in and sign-out controller, when supported by the provider. */
  readonly auth?: ProviderAuthController;
  /** Its own sign-in program for one of its methods, when the descriptor says `terminalSignIn`. */
  readonly terminalSignIn?: (
    methodId: string | undefined,
  ) => Effect.Effect<Workspaces.SignInProgram, string>;
  /** How its program is updated; without it Unblock looks for no newer version. */
  readonly maintenance?: Maintenance;
  /** The skills and commands it takes from a person, for work in `folder`. */
  readonly offered?: (folder: string | undefined) => Effect.Effect<Offered, unknown>;
  /** What fills a session's context, read from its transcript; undefined when there is none. */
  readonly context?: (
    session: ContextParts.Session,
  ) => Effect.Effect<ReadonlyArray<ContextParts.Part> | undefined, unknown>;
  readonly textGeneration?: Effect.Effect<
    OrchestrationRuntime.TextWriter,
    unknown,
    OrchestrationRuntime.AdapterHost
  >;
}

export const point = ExtensionPoint.make<Descriptor, Implementation>("threads/provider");

/**
 * Keeps what an agent reports about its subscription limits during its turns: pass
 * `onUsageLimits` to the adapter and expose `usageLimits` and `usageChanges` on the implementation.
 */
export const reportedUsageLimits = (initial?: ServerProviderUsageLimits) => {
  const limits = Effect.runSync(SubscriptionRef.make(initial));
  return {
    onUsageLimits: (report: ProviderUsageLimitsReport) =>
      SubscriptionRef.update(limits, (current) =>
        report.complete === true || current === undefined
          ? makeUsageLimits({ checkedAt: report.checkedAt, windows: report.windows })
          : applyUsageLimitsUpdate({
              previous: current,
              update: report,
              checkedAt: report.checkedAt,
            }),
      ),
    /** Replaces them with a full reading, such as a status probe's. */
    replace: (reading: ServerProviderUsageLimits | undefined) =>
      SubscriptionRef.set(limits, reading),
    usageLimits: SubscriptionRef.get(limits),
    usageChanges: SubscriptionRef.changes(limits).pipe(Stream.changes),
  };
};

export const refreshOnAuthChange = (refresh: Effect.Effect<void>, outer: Scope.Scope) =>
  refresh.pipe(
    Effect.forkIn(outer),
    Effect.flatMap((fiber) => Effect.interruptible(Fiber.join(fiber))),
  );

export const withIdentity = (
  descriptor: Descriptor,
  identity: {
    readonly name: string;
    readonly accentColor?: string;
    readonly signIn?: SignInFolder;
  },
): Descriptor => {
  const { accentColor: _accentColor, signIn: _signIn, ...rest } = descriptor;
  return {
    ...rest,
    name: identity.name,
    ...(identity.accentColor === undefined ? {} : { accentColor: identity.accentColor }),
    ...(identity.signIn === undefined ? {} : { signIn: identity.signIn }),
  };
};

export interface RefreshRunner<T, A, ERead, ERun = ERead> {
  readonly read: Effect.Effect<ReadonlyArray<T>, ERead>;
  readonly signatureOf: (entries: ReadonlyArray<T>) => string;
  readonly run: (entries: ReadonlyArray<T>, mode: "all" | "changed") => Effect.Effect<A, ERun>;
}

export const RefreshInput = Schema.Struct({
  onlyChanged: Schema.optional(Schema.Boolean),
});

export const makeRefresh = <T, A, ERead, ERun = ERead>(
  runner: RefreshRunner<T, A, ERead, ERun>,
): Effect.Effect<{
  readonly all: Effect.Effect<A, ERead | ERun>;
  readonly changed: Effect.Effect<A, ERead | ERun>;
  readonly full: Effect.Effect<A, ERead | ERun>;
}> =>
  Effect.gen(function* () {
    const lock = yield* Semaphore.make(1);
    let inFlight:
      | {
          readonly signature: string;
          readonly mode: "all" | "changed";
          readonly done: Deferred.Deferred<A, ERun>;
        }
      | undefined;

    const execute = (
      mode: "all" | "changed",
      preferCoalesce: boolean,
    ): Effect.Effect<A, ERead | ERun> =>
      Effect.suspend(() =>
        Effect.gen(function* () {
          const requested = yield* runner.read;
          const requestedSig = runner.signatureOf(requested);
          const active = inFlight;
          if (
            preferCoalesce &&
            active !== undefined &&
            active.signature === requestedSig &&
            (mode === "changed" || active.mode === "all")
          ) {
            const joined = yield* Effect.exit(Deferred.await(active.done));
            if (!Exit.isFailure(joined) || !Cause.hasInterruptsOnly(joined.cause)) {
              return yield* joined;
            }
          }
          return yield* Semaphore.withPermit(lock)(
            Effect.gen(function* () {
              const configured = yield* runner.read;
              const signature = runner.signatureOf(configured);
              const done = yield* Deferred.make<A, ERun>();
              inFlight = { signature, mode, done };
              return yield* runner.run(configured, mode).pipe(
                Effect.onExit((exit) =>
                  Effect.sync(() => {
                    if (inFlight?.done === done) inFlight = undefined;
                  }).pipe(Effect.andThen(Deferred.done(done, exit))),
                ),
              );
            }),
          );
        }),
      );

    return {
      all: execute("all", false),
      changed: execute("changed", true),
      full: execute("all", true),
    };
  });

/**
 * Defers building a provider's auth controller until the first session, sign-in, sign-out or
 * subscription, keeping auth runtime modules off extension startup.
 */
export const lazyAuthController = (
  instanceId: ProviderInstanceId,
  scope: Scope.Scope,
  build: Effect.Effect<ProviderAuthController, unknown, Scope.Scope>,
): ProviderAuthController => {
  const gate = Semaphore.makeUnsafe(1);
  let loaded: ProviderAuthController | undefined;
  const ensure = gate.withPermit(
    Effect.suspend(() =>
      loaded !== undefined
        ? Effect.succeed(loaded)
        : build.pipe(
            Scope.provide(scope),
            Effect.tap((controller) =>
              Effect.sync(() => {
                loaded = controller;
                if (controller.credentialBinding)
                  Object.assign(lazy, { credentialBinding: controller.credentialBinding });
              }),
            ),
            Effect.mapError((cause) =>
              cause instanceof ProviderSetupError
                ? cause
                : new ProviderSetupError({
                    instanceId,
                    operation: "auth",
                    detail: "Could not initialize provider sign-in.",
                    cause,
                  }),
            ),
          ),
    ),
  );
  const lazy: ProviderAuthController = {
    isChangingCredentials: Effect.suspend(
      () => loaded?.isChangingCredentials ?? Effect.succeed(false),
    ),
    invalidate: Effect.suspend(() => loaded?.invalidate ?? Effect.void),
    withAccess: (task) =>
      Effect.flatMap(ensure, (controller) => controller.withAccess?.(task) ?? task),
    start: (ownerSessionId, stopSessions, methodId, returnUrl, callbackMode) =>
      Effect.flatMap(ensure, (c) =>
        c.start(ownerSessionId, stopSessions, methodId, returnUrl, callbackMode),
      ),
    complete: (ownerSessionId, input) =>
      Effect.flatMap(ensure, (c) => c.complete(ownerSessionId, input)),
    cancel: (ownerSessionId, flowId) =>
      Effect.flatMap(ensure, (c) => c.cancel(ownerSessionId, flowId)),
    respond: (ownerSessionId, input) =>
      Effect.flatMap(ensure, (c) =>
        c.respond === undefined
          ? Effect.fail(
              new ProviderSetupError({
                instanceId,
                operation: "respond",
                detail: "This provider does not accept interactive auth responses.",
              }),
            )
          : c.respond(ownerSessionId, input),
      ),
    logout: (stopSessions) => Effect.flatMap(ensure, (c) => c.logout(stopSessions)),
    subscribe: (ownerSessionId) =>
      Stream.unwrap(
        ensure.pipe(
          Effect.map((c) => c.subscribe(ownerSessionId)),
          Effect.catch(() =>
            Effect.succeed(
              Stream.make({
                instanceId,
                phase: "idle" as const,
                flowId: null,
                authorizationUrl: null,
                expiresAt: null,
                message: null,
                interaction: null,
              }),
            ),
          ),
        ),
      ),
  };
  return lazy;
};
