import * as NodeFS from "node:fs";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import {
  THREAD_CREDENTIAL_ENV,
  THREAD_HOME_ENV,
  THREAD_SOCKET_ENV,
} from "@unblock/contracts/kernel";
import {
  type ProviderAuthMethod,
  type ProviderInstanceId,
  ProviderSetupError,
} from "@unblock/orchestration-contracts";
import * as HostProcess from "@unblock/orchestration-shared/HostProcess";
import { resolveSpawnCommand } from "@unblock/orchestration-shared/shell";
import * as AcpSessionRuntime from "@unblock/provider-acp/server/AcpSessionRuntime";
import type { ProviderAuthController } from "@unblock/provider-core/server/auth";
import { expandHomePath } from "@unblock/provider-core/server/pathExpansion";
import * as ProviderAuthFlow from "@unblock/provider-core/server/providerAuthFlow";
import * as Deferred from "effect/Deferred";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { type Chosen, splitLaunchArguments } from "./antigravity.ts";

export const ANTIGRAVITY_AUTH_METHODS: ReadonlyArray<ProviderAuthMethod> = [
  {
    id: "oauth-personal",
    name: "Google account",
    description: "Sign in with your Google account.",
    type: "agent",
  },
];

const MAX_URL_LENGTH = 16_384;
const MAX_CODE_LENGTH = 8_192;
const LINUX_CA_BUNDLES = [
  "/etc/ssl/certs/ca-certificates.crt",
  "/etc/pki/tls/certs/ca-bundle.crt",
  "/etc/ssl/ca-bundle.pem",
  "/etc/ssl/cert.pem",
] as const;

const quoteShellArgument = (value: string): string => `'${value.replaceAll("'", `'"'"'`)}'`;

const resolveLinuxCaBundle = (env: NodeJS.ProcessEnv): string | undefined => {
  if (env.SSL_CERT_FILE?.trim()) return env.SSL_CERT_FILE;
  if (process.platform !== "linux") return undefined;
  return LINUX_CA_BUNDLES.find((candidate) => NodeFS.existsSync(candidate));
};

export function antigravitySignInUrl(value: string): string | undefined {
  const text = value.trim();
  if (text.length === 0 || text.length > MAX_URL_LENGTH || /\s/u.test(text)) return undefined;
  const url = URL.parse(text);
  if (!url || url.protocol !== "https:" || url.username !== "" || url.password !== "") {
    return undefined;
  }
  if (url.hostname !== "accounts.google.com") return undefined;
  return text;
}

export function antigravityNeedsPastedCode(urlText: string): boolean {
  const url = URL.parse(urlText);
  if (!url) return true;
  const redirect = url.searchParams.get("redirect_uri") ?? "";
  return !/^http:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?\//iu.test(redirect);
}

export function normalizeAntigravityCodeResponse(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_CODE_LENGTH || /[\r\n]/u.test(trimmed)) {
    return undefined;
  }
  if (/^https?:\/\//iu.test(trimmed)) {
    const parsed = URL.parse(trimmed);
    const code = parsed?.searchParams.get("code")?.trim();
    return code && code.length > 0 ? code : trimmed;
  }
  return trimmed;
}

const extractUrlFromLine = (line: string): string | undefined => {
  const match = /https:\/\/accounts\.google\.com\/[^\s"'<>]+/u.exec(line);
  return match ? antigravitySignInUrl(match[0]) : undefined;
};

const buildEnvironment = (chosen: Chosen, manual: boolean) =>
  Effect.gen(function* () {
    const {
      [THREAD_CREDENTIAL_ENV]: _credential,
      [THREAD_HOME_ENV]: _home,
      [THREAD_SOCKET_ENV]: _socket,
      ...base
    } = yield* HostProcess.Environment;
    const caBundle = resolveLinuxCaBundle(base);
    const trimmedHome = chosen.home.trim();
    const customHome = trimmedHome
      ? expandHomePath(trimmedHome, yield* HostProcess.HomeDirectory)
      : "";
    const env: NodeJS.ProcessEnv = {
      ...base,
      AGY_CLI_DISABLE_AUTO_UPDATE: "true",
      AGY_ACP_FORCE_FILE_STORAGE: "1",
      NO_COLOR: "1",
      ...(customHome ? { GEMINI_HOME: customHome } : {}),
      ...(caBundle ? { SSL_CERT_FILE: caBundle } : {}),
    };
    if (manual) {
      delete env.DISPLAY;
      delete env.WAYLAND_DISPLAY;
    } else {
      delete env.SSH_CLIENT;
      delete env.SSH_CONNECTION;
      delete env.SSH_TTY;
    }
    return env;
  });

export const makeAntigravityAuth = Effect.fn("AntigravityAuth.make")(function* (options: {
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

  const authenticate = Effect.fn("AntigravityAuth.authenticate")(function* (
    _methodId: string,
    context: ProviderAuthFlow.ProviderAuthFlowContext,
  ) {
    const chosen = options.getChosen();
    const program = expandHomePath(chosen.program.trim() || "agy", homeDir);
    const directory = yield* fileSystem
      .makeTempDirectoryScoped({ prefix: "unblock-agy-login-" })
      .pipe(
        Effect.mapError((cause) =>
          failure("start", "Could not prepare Antigravity sign-in.", cause),
        ),
      );
    const capturedPath = path.join(directory, "url");
    const manual = context.callbackMode === "client";
    const env = yield* buildEnvironment(chosen, manual);
    const openedUrl = yield* Deferred.make<string>();

    if (platform !== "win32") {
      const binDir = path.join(directory, "bin");
      yield* fileSystem
        .makeDirectory(binDir, { recursive: true })
        .pipe(
          Effect.mapError((cause) =>
            failure("start", "Could not prepare Antigravity sign-in.", cause),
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
          failure("start", "Could not prepare Antigravity sign-in.", cause),
        ),
      );
      env.BROWSER = helper;
      env.PATH = env.PATH ? `${binDir}:${env.PATH}` : binDir;
      const readCaptured = fileSystem.readFileString(capturedPath).pipe(
        Effect.map((text) => antigravitySignInUrl(text)),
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

    const args = manual ? ["login", "--no-browser"] : ["login"];
    const resolved = yield* resolveSpawnCommand(program, args, { env }).pipe(
      Effect.mapError((cause) =>
        failure(
          "start",
          "Antigravity (`agy`) could not be found. Check its program setting.",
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
        Effect.mapError((cause) => failure("start", "Could not start Antigravity sign-in.", cause)),
      );
    changePending = true;

    const exited = yield* child.exitCode.pipe(
      Effect.map(Number),
      Effect.mapError((cause) =>
        failure("start", "Antigravity sign-in stopped unexpectedly.", cause),
      ),
      Effect.forkScoped,
    );

    const stdin = yield* Queue.unbounded<string>();
    yield* Stream.fromQueue(stdin).pipe(
      Stream.encodeText,
      Stream.run(child.stdin),
      Effect.ignore,
      Effect.forkScoped,
    );

    const printedUrl = yield* Deferred.make<string>();
    const scanStream = (stream: Stream.Stream<Uint8Array, unknown>) =>
      stream.pipe(
        Stream.decodeText(),
        Stream.splitLines,
        Stream.runForEach((line) => {
          const url = extractUrlFromLine(line);
          return url === undefined
            ? Effect.void
            : Deferred.succeed(printedUrl, url).pipe(Effect.asVoid);
        }),
        Effect.ignore,
        Effect.forkScoped,
      );
    yield* scanStream(child.stdout);
    yield* scanStream(child.stderr);

    const stoppedEarly = Fiber.join(exited).pipe(
      Effect.andThen(
        Effect.fail(failure("start", "Antigravity stopped before it showed a sign-in link.")),
      ),
    );
    const url = yield* Effect.raceFirst(
      Effect.raceFirst(Deferred.await(printedUrl), Deferred.await(openedUrl)),
      stoppedEarly,
    );
    const needsCode = antigravityNeedsPastedCode(url);
    let submitted = false;

    yield* context.setInteraction(
      {
        type: "browser",
        id: context.flowId,
        url,
        requiresConsent: false,
        acceptsCallback: needsCode,
      },
      undefined,
      needsCode
        ? Effect.fnUntraced(function* (pasted: string) {
            if (submitted) {
              return yield* failure(
                "complete",
                "A code was already sent. Start sign-in again to retry.",
              );
            }
            const code = normalizeAntigravityCodeResponse(pasted);
            if (code === undefined) {
              return yield* failure(
                "complete",
                "Paste the code or callback link from the Antigravity page, then try again.",
              );
            }
            submitted = true;
            yield* Queue.offer(stdin, `${code}\n`);
            yield* context.verifying;
          })
        : undefined,
    );

    const exitCode = yield* Fiber.join(exited);
    yield* context.verifying;
    yield* reportChange;
    if (exitCode !== 0) {
      return yield* failure("start", "Antigravity could not finish sign-in. Start sign-in again.");
    }
  });

  const logout = Effect.scoped(
    Effect.gen(function* () {
      const chosen = options.getChosen();
      const program = expandHomePath(chosen.program.trim() || "agy", homeDir);
      const env = yield* buildEnvironment(chosen, true);
      const args = ["acp", ...splitLaunchArguments(chosen.launchArguments)];
      const resolved = yield* resolveSpawnCommand(program, args, { env }).pipe(
        Effect.mapError((cause) =>
          failure("logout", "Could not run Antigravity to sign out.", cause),
        ),
      );
      const runtimeLayer = AcpSessionRuntime.layer({
        cwd: homeDir,
        spawn: {
          command: resolved.command,
          args: resolved.args,
          cwd: homeDir,
          env,
        },
        clientInfo: { name: "unblock", version: "0.0.0" },
      });
      const built = yield* Layer.build(runtimeLayer).pipe(
        Effect.mapError((cause) =>
          failure("logout", "Could not start Antigravity to sign out.", cause),
        ),
      );
      const runtime = yield* Effect.service(AcpSessionRuntime.AcpSessionRuntime).pipe(
        Effect.provide(built),
      );
      yield* runtime
        .initialize()
        .pipe(
          Effect.mapError((cause) => failure("logout", "Could not initialize Antigravity.", cause)),
        );
      yield* runtime
        .request("logout", {})
        .pipe(
          Effect.mapError((cause) =>
            failure("logout", "Could not sign out of Antigravity.", cause),
          ),
        );
    }),
  ).pipe(
    Effect.timeoutOrElse({
      duration: "30 seconds",
      orElse: () =>
        Effect.fail(failure("logout", "Antigravity did not finish signing out in time.")),
    }),
    Effect.andThen(options.onChanged),
    Effect.as("Signed out of Antigravity."),
  );

  const controller: ProviderAuthController = yield* ProviderAuthFlow.make({
    instanceId: options.instanceId,
    credentialBinding: {
      owner: "provider",
      key: `antigravity:${options.getChosen().home.trim() || "default"}`,
    },
    methods: Effect.succeed(ANTIGRAVITY_AUTH_METHODS),
    defaultMethodId: "oauth-personal",
    authenticate: (methodId, context) =>
      authenticate(methodId, context).pipe(Effect.provideContext(authContext)),
    logout: logout.pipe(Effect.provideContext(authContext), Effect.provide(NodeCrypto.layer)),
  }).pipe(Effect.provide(NodeCrypto.layer));

  return controller;
});
