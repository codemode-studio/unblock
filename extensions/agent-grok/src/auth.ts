import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import {
  type ProviderAuthMethod,
  type ProviderInstanceId,
  ProviderSetupError,
} from "@unblock/orchestration-contracts";
import * as HostProcess from "@unblock/orchestration-shared/HostProcess";
import { resolveSpawnCommand } from "@unblock/orchestration-shared/shell";
import type { ProviderAuthController } from "@unblock/provider-core/server/auth";
import { expandHomePath } from "@unblock/provider-core/server/pathExpansion";
import * as ProviderAuthFlow from "@unblock/provider-core/server/providerAuthFlow";
import * as Deferred from "effect/Deferred";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import type { Chosen } from "./grok.ts";
import { effectiveHome, hostEnvironment } from "./environment.ts";

export const GROK_AUTH_METHODS: ReadonlyArray<ProviderAuthMethod> = [
  {
    id: "oauth",
    name: "Browser sign-in",
    description: "Sign in to Grok Build in your browser.",
    type: "agent",
  },
  {
    id: "device",
    name: "Device code",
    description: "Enter a one-time device code in your browser.",
    type: "agent",
  },
];

const MAX_URL_LENGTH = 16_384;
const LOGOUT_TIMEOUT = "30 seconds";
const ANSI_ESCAPE = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*[a-zA-Z]`, "gu");

const stripAnsi = (value: string): string => value.replaceAll(ANSI_ESCAPE, "");

const buildEnvironment = (chosen: Chosen) =>
  Effect.map(hostEnvironment(chosen), (env): NodeJS.ProcessEnv => ({
    ...env,
    NO_COLOR: "1",
  }));

const quoteShellArgument = (value: string): string => `'${value.replaceAll("'", `'"'"'`)}'`;

export function grokSignInUrl(value: string): string | undefined {
  const text = stripAnsi(value)
    .trim()
    .replace(/[),.;]+$/u, "");
  if (text.length === 0 || text.length > MAX_URL_LENGTH || /\s/u.test(text)) return undefined;
  const url = URL.parse(text);
  if (!url || (url.protocol !== "https:" && url.protocol !== "http:")) return undefined;
  if (url.username !== "" || url.password !== "") return undefined;
  return text;
}

const extractUrlFromLine = (line: string): string | undefined => {
  const clean = stripAnsi(line);
  if (/^\s*signing in with\b/iu.test(clean)) return undefined;
  const match = /https?:\/\/[^\s"'<>]+/u.exec(clean);
  return match ? grokSignInUrl(match[0]) : undefined;
};

const extractDeviceCodeFromLine = (line: string): string | undefined => {
  const clean = stripAnsi(line);
  const labeled = /(?:code|enter)\s*(?::|is)?\s*([A-Z0-9]{4,8}-[A-Z0-9]{4,8})\b/iu.exec(clean);
  if (labeled?.[1]) return labeled[1].toUpperCase();
  const standalone = /^\s*([A-Z0-9]{4,8}-[A-Z0-9]{4,8})\s*$/u.exec(clean);
  return standalone?.[1];
};

export const makeGrokAuth = Effect.fn("GrokAuth.make")(function* (options: {
  readonly instanceId: ProviderInstanceId;
  readonly getChosen: () => Chosen;
  readonly onChanged: Effect.Effect<void>;
}) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const homeDir = yield* HostProcess.HomeDirectory;
  const controllerScope = yield* Effect.scope;
  const authContext = Context.make(ChildProcessSpawner.ChildProcessSpawner, spawner).pipe(
    Context.add(FileSystem.FileSystem, fileSystem),
    Context.add(Path.Path, path),
  );

  const failure = (operation: string, detail: string, cause?: unknown) =>
    new ProviderSetupError({
      instanceId: options.instanceId,
      operation,
      detail,
      ...(cause === undefined ? {} : { cause }),
    });

  const authenticate = Effect.fn("GrokAuth.authenticate")(function* (
    methodId: string,
    context: ProviderAuthFlow.ProviderAuthFlowContext,
  ) {
    const chosen = options.getChosen();
    const program = expandHomePath(chosen.program.trim() || "grok", homeDir);
    const useDevice = methodId === "device" || context.callbackMode === "client";
    const directory = yield* fileSystem
      .makeTempDirectoryScoped({ prefix: "unblock-grok-login-" })
      .pipe(
        Effect.mapError((cause) =>
          failure("start", "Could not prepare Grok Build sign-in.", cause),
        ),
      );
    const capturedPath = path.join(directory, "url");
    const env: NodeJS.ProcessEnv = yield* buildEnvironment(chosen);
    const openedUrl = yield* Deferred.make<string>();

    if (platform !== "win32") {
      const binDir = path.join(directory, "bin");
      yield* fileSystem
        .makeDirectory(binDir, { recursive: true })
        .pipe(
          Effect.mapError((cause) =>
            failure("start", "Could not prepare Grok Build sign-in.", cause),
          ),
        );
      const partial = path.join(directory, "url.partial");
      const helperBody = `#!/bin/sh\nprintf '%s\\n' "$1" > ${quoteShellArgument(partial)} && mv ${quoteShellArgument(partial)} ${quoteShellArgument(capturedPath)}\n`;
      const helper = path.join(binDir, "browser");
      const openShim = path.join(binDir, platform === "darwin" ? "open" : "xdg-open");
      yield* Effect.all([
        fileSystem.writeFileString(helper, helperBody, { mode: 0o700 }),
        fileSystem.writeFileString(openShim, helperBody, { mode: 0o700 }),
      ]).pipe(
        Effect.mapError((cause) =>
          failure("start", "Could not prepare Grok Build sign-in.", cause),
        ),
      );
      env.BROWSER = helper;
      env.PATH = env.PATH ? `${binDir}:${env.PATH}` : binDir;
      const readCaptured = fileSystem.readFileString(capturedPath).pipe(
        Effect.map((text) => grokSignInUrl(text)),
        Effect.orElseSucceed(() => undefined),
        Effect.flatMap((url) =>
          url === undefined ? Effect.void : Deferred.succeed(openedUrl, url).pipe(Effect.asVoid),
        ),
      );
      const watching = yield* Deferred.make<void>();
      const markWatching = () => Deferred.doneUnsafe(watching, Exit.void);
      yield* fileSystem.watch(directory, { onReady: markWatching }).pipe(
        Stream.runForEach(() => readCaptured),
        Effect.ignore,
        Effect.ensuring(Effect.sync(markWatching)),
        Effect.forkScoped,
      );
      yield* Deferred.await(watching);
    } else {
      env.BROWSER = "true";
    }

    let changePending = false;
    const reportChange = Effect.suspend(() => {
      if (!changePending) return Effect.void;
      changePending = false;
      return options.onChanged;
    });
    yield* Effect.addFinalizer(() =>
      reportChange.pipe(Effect.forkIn(controllerScope), Effect.asVoid),
    );

    const args = useDevice ? ["login", "--device-auth"] : ["login", "--oauth"];
    const resolved = yield* resolveSpawnCommand(program, args, { env }).pipe(
      Effect.mapError((cause) =>
        failure(
          "start",
          "Grok Build (`grok`) could not be found. Check its program setting.",
          cause,
        ),
      ),
    );
    const child = yield* spawner
      .spawn(
        ChildProcess.make(resolved.command, resolved.args, {
          env,
          extendEnv: false,
          shell: resolved.shell,
          cwd: directory,
          forceKillAfter: "3 seconds",
        }),
      )
      .pipe(
        Effect.mapError((cause) => failure("start", "Could not start Grok Build sign-in.", cause)),
      );
    changePending = true;

    const exited = yield* child.exitCode.pipe(
      Effect.map(Number),
      Effect.mapError((cause) =>
        failure("start", "Grok Build sign-in stopped unexpectedly.", cause),
      ),
      Effect.forkScoped,
    );

    const printedUrl = yield* Deferred.make<string>();
    const deviceCode = yield* Deferred.make<string>();
    const scanStream = (stream: Stream.Stream<Uint8Array, unknown>) =>
      stream.pipe(
        Stream.decodeText(),
        Stream.splitLines,
        Stream.runForEach((line) =>
          Effect.gen(function* () {
            const url = extractUrlFromLine(line);
            if (url !== undefined) {
              yield* Deferred.succeed(printedUrl, url).pipe(Effect.asVoid);
            }
            const code = extractDeviceCodeFromLine(line);
            if (code !== undefined) {
              yield* Deferred.succeed(deviceCode, code).pipe(Effect.asVoid);
            }
          }),
        ),
        Effect.ignore,
        Effect.forkScoped,
      );
    yield* scanStream(child.stdout);
    yield* scanStream(child.stderr);

    const stoppedEarly = Fiber.join(exited).pipe(
      Effect.andThen(
        Effect.fail(failure("start", "Grok Build stopped before it showed a sign-in link.")),
      ),
    );

    if (useDevice) {
      const [url, userCode] = yield* Effect.raceFirst(
        Effect.all([
          Effect.raceFirst(Deferred.await(printedUrl), Deferred.await(openedUrl)),
          Deferred.await(deviceCode),
        ]),
        stoppedEarly,
      );
      yield* context.setInteraction({
        type: "deviceCode",
        id: context.flowId,
        url,
        userCode,
      });
    } else {
      const url = yield* Effect.raceFirst(
        Effect.raceFirst(Deferred.await(openedUrl), Deferred.await(printedUrl)),
        stoppedEarly,
      );
      yield* context.setInteraction({
        type: "browser",
        id: context.flowId,
        url,
        requiresConsent: false,
        acceptsCallback: false,
      });
    }

    const exitCode = yield* Fiber.join(exited);
    yield* context.verifying;
    yield* reportChange;
    if (exitCode !== 0) {
      return yield* failure("start", "Grok Build could not finish sign-in. Start sign-in again.");
    }
  });

  const logout = Effect.scoped(
    Effect.gen(function* () {
      const chosen = options.getChosen();
      const program = expandHomePath(chosen.program.trim() || "grok", homeDir);
      const env = yield* buildEnvironment(chosen);
      const resolved = yield* resolveSpawnCommand(program, ["logout"], { env }).pipe(
        Effect.mapError((cause) =>
          failure("logout", "Could not run Grok Build to sign out.", cause),
        ),
      );
      const child = yield* spawner
        .spawn(
          ChildProcess.make(resolved.command, resolved.args, {
            env,
            extendEnv: false,
            shell: resolved.shell,
            cwd: homeDir,
            forceKillAfter: "3 seconds",
          }),
        )
        .pipe(
          Effect.mapError((cause) => failure("logout", "Could not sign out of Grok Build.", cause)),
        );
      const [, , exitCode] = yield* Effect.all(
        [Stream.runDrain(child.stdout), Stream.runDrain(child.stderr), child.exitCode],
        { concurrency: "unbounded" },
      );
      return Number(exitCode);
    }),
  ).pipe(
    Effect.timeoutOption(LOGOUT_TIMEOUT),
    Effect.mapError((cause) =>
      cause instanceof ProviderSetupError
        ? cause
        : failure("logout", "Could not sign out of Grok Build.", cause),
    ),
    Effect.tap(() => options.onChanged),
    Effect.flatMap((result) =>
      Option.isSome(result) && result.value === 0
        ? Effect.succeed("Signed out of Grok Build.")
        : Effect.fail(failure("logout", "Could not sign out of Grok Build.")),
    ),
  );

  const hostEnv = yield* HostProcess.Environment;
  const controller: ProviderAuthController = yield* ProviderAuthFlow.make({
    instanceId: options.instanceId,
    credentialBinding: {
      owner: "provider",
      key: `grok:${effectiveHome(options.getChosen(), homeDir, hostEnv)}`,
    },
    methods: Effect.succeed(GROK_AUTH_METHODS),
    defaultMethodId: "oauth",
    authenticate: (methodId, context) =>
      authenticate(methodId, context).pipe(Effect.provideContext(authContext)),
    logout: logout.pipe(Effect.provideContext(authContext)),
  }).pipe(Effect.provide(NodeCrypto.layer));

  return controller;
});
