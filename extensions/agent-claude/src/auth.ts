import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import {
  type ClaudeSettings,
  type ProviderInstanceId,
  ProviderSetupError,
} from "@unblock/orchestration-contracts";
import * as HostProcess from "@unblock/orchestration-shared/HostProcess";
import { resolveSpawnCommand } from "@unblock/orchestration-shared/shell";
import {
  makeClaudeEnvironment,
  mergeClaudeProcessEnvironment,
  resolveClaudeHomePath,
} from "@unblock/orchestration/provider/Drivers/ClaudeHome";
import { expandHomePath } from "@unblock/provider-core/server/pathExpansion";
import * as ProviderAuthFlow from "@unblock/provider-core/server/providerAuthFlow";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import type * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { AUTH_METHODS } from "./claude.ts";
import { claudeHostEnvironment } from "./environment.ts";

const LOGOUT_TIMEOUT = "30 seconds";

const buildEnvironment = (settings: ClaudeSettings) =>
  Effect.gen(function* () {
    const { environment: hostEnvironment, homePath } = yield* claudeHostEnvironment(
      settings.homePath,
    );
    const resolvedSettings: ClaudeSettings = { ...settings, homePath };
    const base = yield* mergeClaudeProcessEnvironment(resolvedSettings, undefined, hostEnvironment);
    return yield* makeClaudeEnvironment(resolvedSettings, base);
  });

export const signInProgram = (settings: ClaudeSettings, methodId: string | undefined) =>
  Effect.gen(function* () {
    if (methodId !== undefined && !AUTH_METHODS.some((method) => method.id === methodId))
      return yield* Effect.fail(`Claude Code has no sign-in method ${methodId}.`);
    return {
      program: expandHomePath(settings.binaryPath, yield* HostProcess.HomeDirectory),
      args: ["auth", "login", ...(methodId === undefined ? [] : [`--${methodId}`])],
      env: yield* buildEnvironment(settings),
    };
  });

export const makeClaudeAuth = Effect.fn("ClaudeAuth.make")(function* (options: {
  readonly instanceId: ProviderInstanceId;
  readonly getSettings: () => ClaudeSettings;
  readonly onChanged: Effect.Effect<void>;
}) {
  const context = yield* Effect.context<
    ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Path.Path
  >();
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const home = yield* HostProcess.HomeDirectory;
  const failure = (operation: string, detail: string, cause?: unknown) =>
    new ProviderSetupError({
      instanceId: options.instanceId,
      operation,
      detail,
      ...(cause === undefined ? {} : { cause }),
    });

  const runLogout = Effect.gen(function* () {
    const settings = options.getSettings();
    const env = yield* buildEnvironment(settings);
    const command = yield* resolveSpawnCommand(
      expandHomePath(settings.binaryPath, home),
      ["auth", "logout"],
      { env },
    );
    const child = yield* spawner.spawn(
      ChildProcess.make(command.command, command.args, {
        env,
        extendEnv: false,
        shell: command.shell,
        cwd: home,
        forceKillAfter: "3 seconds",
      }),
    );
    const [exitCode] = yield* Effect.all(
      [child.exitCode, Stream.runDrain(child.stdout), Stream.runDrain(child.stderr)],
      { concurrency: "unbounded" },
    );
    return Number(exitCode);
  }).pipe(Effect.scoped, Effect.timeoutOption(LOGOUT_TIMEOUT), Effect.map(Option.getOrUndefined));

  const logout = Effect.gen(function* () {
    const exitCode = yield* runLogout.pipe(
      Effect.mapError((cause) => failure("logout", "Could not sign out of Claude Code.", cause)),
    );
    yield* options.onChanged;
    if (exitCode !== 0) return yield* failure("logout", "Could not sign out of Claude Code.");
    return "Signed out of Claude Code.";
  });

  const hostEnv = yield* HostProcess.Environment;
  const effectiveHome = yield* resolveClaudeHomePath(options.getSettings(), hostEnv);
  return yield* ProviderAuthFlow.make({
    instanceId: options.instanceId,
    credentialBinding: {
      owner: "provider",
      key: `claude:${effectiveHome}`,
    },
    methods: Effect.succeed([]),
    authenticate: () =>
      Effect.fail(failure("start", "Claude Code signs in through its own program.")),
    logout: logout.pipe(Effect.provideContext(context)),
  }).pipe(Effect.provide(NodeCrypto.layer));
});
