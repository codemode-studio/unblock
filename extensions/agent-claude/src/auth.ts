import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import {
  type ClaudeSettings,
  type ProviderAuthMethod,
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
import type { ProviderAuthController } from "@unblock/provider-core/server/auth";
import { collectUint8StreamText } from "@unblock/provider-core/server/collectStreamText";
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
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { claudeHostEnvironment } from "./environment.ts";

export const CLAUDE_AUTH_METHODS: ReadonlyArray<ProviderAuthMethod> = [
  {
    id: "claudeai",
    name: "Claude subscription",
    description: "Use a Claude Pro, Max, Team, or Enterprise plan.",
    type: "agent",
  },
  {
    id: "console",
    name: "Anthropic Console",
    description: "Use API usage billing from an Anthropic Console account.",
    type: "agent",
  },
  {
    id: "sso",
    name: "Single sign-on",
    description: "Use your organization's SSO.",
    type: "agent",
  },
];

const STATUS_TIMEOUT = "30 seconds";
const MAX_URL_LENGTH = 16_384;
const MAX_CODE_LENGTH = 4_096;
const SIGN_IN_HOSTS = /(?:^|\.)(?:claude\.ai|claude\.com|anthropic\.com)$/u;

const AuthStatus = Schema.fromJsonString(Schema.Struct({ loggedIn: Schema.Boolean }));
const decodeAuthStatus = Schema.decodeUnknownOption(AuthStatus);

export function claudeSignInUrl(value: string): string | undefined {
  const text = value.trim();
  if (text.length === 0 || text.length > MAX_URL_LENGTH || /\s/u.test(text)) return undefined;
  const url = URL.parse(text);
  return url?.protocol === "https:" &&
    url.username === "" &&
    url.password === "" &&
    SIGN_IN_HOSTS.test(url.hostname)
    ? text
    : undefined;
}

const quoteShellArgument = (value: string): string => `'${value.replaceAll("'", `'"'"'`)}'`;

const buildEnvironment = (settings: ClaudeSettings) =>
  Effect.gen(function* () {
    const { environment: hostEnvironment, homePath } = yield* claudeHostEnvironment(
      settings.homePath,
    );
    const resolvedSettings: ClaudeSettings = { ...settings, homePath };
    const base = yield* mergeClaudeProcessEnvironment(resolvedSettings, undefined, hostEnvironment);
    return yield* makeClaudeEnvironment(resolvedSettings, base);
  });

export const makeClaudeAuth = Effect.fn("ClaudeAuth.make")(function* (options: {
  readonly instanceId: ProviderInstanceId;
  readonly getSettings: () => ClaudeSettings;
  readonly onChanged: Effect.Effect<void>;
}) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const home = yield* HostProcess.HomeDirectory;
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

  const spawnClaude = Effect.fnUntraced(function* (
    binaryPath: string,
    args: ReadonlyArray<string>,
    env: NodeJS.ProcessEnv,
    cwd: string,
  ) {
    const command = yield* resolveSpawnCommand(expandHomePath(binaryPath, home), args, { env });
    return yield* spawner.spawn(
      ChildProcess.make(command.command, command.args, {
        env,
        extendEnv: false,
        shell: command.shell,
        cwd,
        forceKillAfter: "3 seconds",
      }),
    );
  });

  const runAuthCommand = Effect.fnUntraced(function* (
    settings: ClaudeSettings,
    args: ReadonlyArray<string>,
  ) {
    const environment = yield* buildEnvironment(settings);
    return yield* Effect.gen(function* () {
      const child = yield* spawnClaude(settings.binaryPath, args, environment, home);
      const [stdout, , exitCode] = yield* Effect.all(
        [
          collectUint8StreamText({ stream: child.stdout, maxBytes: 64 * 1024 }),
          Stream.runDrain(child.stderr),
          child.exitCode,
        ],
        { concurrency: "unbounded" },
      );
      return { exitCode: Number(exitCode), stdout: stdout.text };
    }).pipe(Effect.scoped, Effect.timeoutOption(STATUS_TIMEOUT), Effect.map(Option.getOrUndefined));
  });

  const isSignedIn = (settings: ClaudeSettings) =>
    runAuthCommand(settings, ["auth", "status", "--json"]).pipe(
      Effect.map(
        (result) =>
          result !== undefined &&
          result.exitCode === 0 &&
          Option.exists(decodeAuthStatus(result.stdout), (status) => status.loggedIn),
      ),
      Effect.orElseSucceed(() => false),
    );

  const authenticate = Effect.fn("ClaudeAuth.authenticate")(function* (
    methodId: string,
    context: ProviderAuthFlow.ProviderAuthFlowContext,
  ) {
    const settings = options.getSettings();
    const sameMachine = context.callbackMode === "server";
    const capturesBrowser = platform !== "win32";
    const directory = yield* fileSystem
      .makeTempDirectoryScoped({ prefix: "unblock-claude-login-" })
      .pipe(
        Effect.mapError((cause) =>
          failure("start", "Could not prepare Claude Code sign-in.", cause),
        ),
      );
    const capturedPath = path.join(directory, "url");
    const env: NodeJS.ProcessEnv = { ...(yield* buildEnvironment(settings)) };
    const openedUrl = yield* Deferred.make<string>();
    let capturing = capturesBrowser;

    if (capturesBrowser) {
      const helper = path.join(directory, "browser");
      const partial = path.join(directory, "url.partial");
      yield* fileSystem
        .writeFileString(
          helper,
          `#!/bin/sh\nprintf '%s\\n' "$1" > ${quoteShellArgument(partial)} && mv ${quoteShellArgument(partial)} ${quoteShellArgument(capturedPath)}\n`,
          { mode: 0o700 },
        )
        .pipe(
          Effect.mapError((cause) =>
            failure("start", "Could not prepare Claude Code sign-in.", cause),
          ),
        );
      env.BROWSER = helper;
      const readCaptured = fileSystem.readFileString(capturedPath).pipe(
        Effect.map((text) => claudeSignInUrl(text)),
        Effect.orElseSucceed(() => undefined),
        Effect.flatMap((url) =>
          url === undefined ? Effect.void : Deferred.succeed(openedUrl, url).pipe(Effect.asVoid),
        ),
      );
      const watching = yield* Deferred.make<void>();
      const markWatching = () => Deferred.doneUnsafe(watching, Exit.void);
      yield* fileSystem.watch(directory, { onReady: markWatching }).pipe(
        Stream.runForEach(() => readCaptured),
        Effect.catch(() =>
          Effect.sync(() => {
            capturing = false;
          }),
        ),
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

    const child = yield* spawnClaude(
      settings.binaryPath,
      ["auth", "login", `--${methodId}`],
      env,
      directory,
    ).pipe(
      Effect.mapError((cause) => failure("start", "Could not start Claude Code sign-in.", cause)),
    );
    changePending = true;

    const exited = yield* child.exitCode.pipe(
      Effect.map(Number),
      Effect.mapError((cause) =>
        failure("start", "Claude Code sign-in stopped unexpectedly.", cause),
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
    yield* child.stdout.pipe(
      Stream.decodeText(),
      Stream.splitLines,
      Stream.runForEach((line) => {
        const url = line.trim().startsWith("https://") ? claudeSignInUrl(line) : undefined;
        return url === undefined
          ? Effect.void
          : Deferred.succeed(printedUrl, url).pipe(Effect.asVoid);
      }),
      Effect.ignore,
      Effect.forkScoped,
    );
    yield* Stream.runDrain(child.stderr).pipe(Effect.ignore, Effect.forkScoped);

    const stoppedEarly = Fiber.join(exited).pipe(
      Effect.andThen(
        Effect.fail(failure("start", "Claude Code stopped before it showed a sign-in link.")),
      ),
    );
    const useOpenedUrl = sameMachine && capturing;
    const url = yield* Effect.raceFirst(
      Deferred.await(useOpenedUrl ? openedUrl : printedUrl),
      stoppedEarly,
    );
    let submitted = false;
    yield* context.setInteraction(
      {
        type: "browser",
        id: context.flowId,
        url,
        requiresConsent: false,
        acceptsCallback: !useOpenedUrl,
      },
      undefined,
      useOpenedUrl
        ? undefined
        : Effect.fnUntraced(function* (pasted: string) {
            const code = pasted.trim();
            if (submitted) {
              return yield* failure(
                "complete",
                "A code was already sent. Start sign-in again to retry.",
              );
            }
            if (code.length === 0 || code.length > MAX_CODE_LENGTH || /\s/u.test(code)) {
              return yield* failure(
                "complete",
                "Paste the code that claude.ai shows, then try again.",
              );
            }
            submitted = true;
            yield* Queue.offer(stdin, `${code}\n`);
            yield* context.verifying;
          }),
    );

    const exitCode = yield* Fiber.join(exited);
    yield* context.verifying;
    yield* reportChange;
    if (exitCode !== 0) {
      return yield* failure("start", "Claude Code could not finish sign-in. Start sign-in again.");
    }
    if (!(yield* isSignedIn(settings))) {
      return yield* failure(
        "start",
        "Claude Code did not report a signed-in account. Start sign-in again.",
      );
    }
  });

  const logout = Effect.gen(function* () {
    const settings = options.getSettings();
    const result = yield* runAuthCommand(settings, ["auth", "logout"]).pipe(
      Effect.mapError((cause) => failure("logout", "Could not sign out of Claude Code.", cause)),
    );
    yield* options.onChanged;
    if (result?.exitCode !== 0) {
      return yield* failure("logout", "Could not sign out of Claude Code.");
    }
    return "Signed out of Claude Code.";
  });

  const hostEnv = yield* HostProcess.Environment;
  const effectiveHome = yield* resolveClaudeHomePath(options.getSettings(), hostEnv);
  const controller: ProviderAuthController = yield* ProviderAuthFlow.make({
    instanceId: options.instanceId,
    credentialBinding: {
      owner: "provider",
      key: `claude:${effectiveHome}`,
    },
    methods: Effect.succeed(CLAUDE_AUTH_METHODS),
    defaultMethodId: "claudeai",
    authenticate: (methodId, context) =>
      authenticate(methodId, context).pipe(Effect.provideContext(authContext)),
    logout: logout.pipe(Effect.provideContext(authContext)),
  }).pipe(Effect.provide(NodeCrypto.layer));

  return controller;
});
