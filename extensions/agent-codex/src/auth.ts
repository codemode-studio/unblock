import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import {
  type CodexSettings,
  type ProviderAuthMethod,
  type ProviderInstanceId,
  ProviderSetupError,
} from "@unblock/orchestration-contracts";
import * as HostProcess from "@unblock/orchestration-shared/HostProcess";
import { withCodexAppServerClient } from "@unblock/orchestration/provider/CodexProvider";
import type { ProviderAuthController } from "@unblock/provider-core/server/auth";
import { expandHomePath } from "@unblock/provider-core/server/pathExpansion";
import * as ProviderAuthFlow from "@unblock/provider-core/server/providerAuthFlow";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { codexHostEnvironment, effectiveHome, resolveHome } from "./environment.ts";

export const CODEX_AUTH_METHODS: ReadonlyArray<ProviderAuthMethod> = [
  { id: "chatgpt", name: "ChatGPT account", description: null, type: "agent" },
  { id: "apiKey", name: "API key", description: null, type: "credentials" },
];

const SIGN_IN_URL = /^https?:\/\//i;
const DEVICE_CODE_DISABLED =
  /device code login is not enabled|device code request failed with status 40[34]/i;
const DEVICE_CODE_DISABLED_DETAIL =
  "ChatGPT refused device code sign-in. Turn on device code sign-in for Codex in ChatGPT security settings, or use an API key.";

const errorTag = (cause: unknown): string | undefined =>
  typeof cause === "object" && cause !== null && "_tag" in cause && typeof cause._tag === "string"
    ? cause._tag
    : undefined;

const requestErrorMessage = (cause: unknown): string | null =>
  typeof cause === "object" &&
  cause !== null &&
  "errorMessage" in cause &&
  typeof cause.errorMessage === "string"
    ? cause.errorMessage
    : null;

export const makeCodexAuth = Effect.fn("CodexAuth.make")(function* (options: {
  readonly instanceId: ProviderInstanceId;
  readonly getSettings: () => CodexSettings;
  readonly onChanged: Effect.Effect<void>;
}) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = yield* HostProcess.HomeDirectory;

  const failure = (operation: string, detail: string, cause?: unknown) =>
    new ProviderSetupError({
      instanceId: options.instanceId,
      operation,
      detail,
      ...(cause === undefined ? {} : { cause }),
    });

  const openClient = (operation: string) =>
    Effect.gen(function* () {
      const settings = options.getSettings();
      const userHome = yield* HostProcess.HomeDirectory;
      const { environment, homePath } = yield* codexHostEnvironment(settings.homePath);
      const { client } = yield* withCodexAppServerClient({
        binaryPath: expandHomePath(settings.binaryPath, userHome),
        homePath: homePath || undefined,
        launchArgs: settings.launchArgs || undefined,
        environment,
        cwd: process.cwd(),
      }).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, path),
        Effect.mapError((cause) =>
          errorTag(cause) === "CodexAppServerSpawnError"
            ? failure(operation, "Codex is not installed. Install Codex, then sign in.", cause)
            : failure(operation, "Could not start Codex. Try again.", cause),
        ),
      );
      return client;
    });

  const loginFailure = (message: string | null | undefined, cause: unknown) =>
    message && DEVICE_CODE_DISABLED.test(message)
      ? failure("start", DEVICE_CODE_DISABLED_DETAIL, cause)
      : failure("start", "Codex could not finish ChatGPT sign-in. Start again.", cause);

  const authenticate = Effect.fn("CodexAuth.authenticate")(function* (
    methodId: string,
    context: ProviderAuthFlow.ProviderAuthFlowContext,
  ) {
    const configuredHome = resolveHome(
      options.getSettings().homePath,
      yield* HostProcess.HomeDirectory,
    );
    if (configuredHome) {
      yield* fileSystem
        .makeDirectory(configuredHome, { recursive: true, mode: 0o700 })
        .pipe(
          Effect.mapError((cause) =>
            failure("start", "Could not prepare the Codex home folder.", cause),
          ),
        );
    }
    const client = yield* openClient("start");
    const stopped = client.awaitTermination.pipe(
      Effect.mapError((cause) =>
        failure("start", "Codex stopped before sign-in finished. Start again.", cause),
      ),
    );

    const confirm = Effect.gen(function* () {
      yield* context.verifying;
      const read = yield* client
        .request("account/read", { refreshToken: false })
        .pipe(
          Effect.mapError((cause) =>
            failure("verify", "Codex could not confirm the sign-in. Try again.", cause),
          ),
        );
      if (!read.account) {
        return yield* failure("verify", "Codex did not report a signed-in account. Start again.");
      }
      yield* options.onChanged;
    });

    if (methodId === "apiKey") {
      const submitted = yield* Deferred.make<string>();
      yield* context.setInteraction(
        {
          type: "credentials",
          id: "apiKey",
          fields: [{ name: "apiKey", label: "OpenAI API key", secret: true }],
        },
        (response) => {
          if (response.type !== "credentials") return Effect.void;
          const apiKey = response.values.apiKey?.trim();
          return apiKey
            ? Deferred.succeed(submitted, apiKey).pipe(Effect.asVoid)
            : Effect.fail(failure("respond", "Enter an OpenAI API key."));
        },
      );
      const apiKey = yield* Effect.raceFirst(Deferred.await(submitted), stopped);
      yield* client
        .request("account/login/start", { type: "apiKey", apiKey })
        .pipe(Effect.mapError(() => failure("start", "Codex did not accept the API key.")));
      return yield* confirm;
    }

    const completions = yield* Queue.unbounded<{
      readonly loginId?: string | null | undefined;
      readonly success: boolean;
      readonly error?: string | null | undefined;
    }>();
    yield* client.handleServerNotification("account/login/completed", (notification) =>
      Queue.offer(completions, notification).pipe(Effect.asVoid),
    );
    const started = yield* client
      .request(
        "account/login/start",
        context.callbackMode === "server" ? { type: "chatgpt" } : { type: "chatgptDeviceCode" },
      )
      .pipe(Effect.mapError((cause) => loginFailure(requestErrorMessage(cause), cause)));
    if (started.type !== "chatgpt" && started.type !== "chatgptDeviceCode") {
      return yield* failure("start", "Codex returned an unexpected sign-in response.");
    }
    const { loginId } = started;
    let pending = true;
    yield* Effect.addFinalizer(() =>
      pending
        ? client
            .request("account/login/cancel", { loginId })
            .pipe(Effect.timeout("5 seconds"), Effect.ignore)
        : Effect.void,
    );

    const url = started.type === "chatgpt" ? started.authUrl : started.verificationUrl;
    if (!SIGN_IN_URL.test(url)) {
      return yield* failure("start", "Codex returned an invalid sign-in link.");
    }
    if (started.type === "chatgpt") {
      yield* context.setInteraction({
        type: "browser",
        id: "browser",
        url,
        requiresConsent: false,
        acceptsCallback: false,
      });
    } else {
      const userCode = started.userCode.trim();
      if (!userCode || userCode.length > 256) {
        return yield* failure("start", "Codex returned an invalid device code.");
      }
      yield* context.setInteraction({ type: "deviceCode", id: "deviceCode", url, userCode });
    }

    const awaitCompletion = Effect.gen(function* () {
      while (true) {
        const notification = yield* Queue.take(completions);
        if (notification.loginId === loginId) return notification;
      }
    });
    const completed = yield* Effect.raceFirst(awaitCompletion, stopped);
    pending = false;
    if (!completed.success) return yield* loginFailure(completed.error, completed.error);
    return yield* confirm;
  });

  const logout = Effect.scoped(
    Effect.gen(function* () {
      const configuredHome = resolveHome(
        options.getSettings().homePath,
        yield* HostProcess.HomeDirectory,
      );
      if (
        configuredHome &&
        !(yield* fileSystem.exists(configuredHome).pipe(Effect.orElseSucceed(() => false)))
      ) {
        return;
      }
      const client = yield* openClient("logout");
      yield* client
        .request("account/logout", undefined)
        .pipe(
          Effect.mapError((cause) =>
            failure("logout", "Codex could not sign out. Try again.", cause),
          ),
        );
    }),
  ).pipe(
    Effect.timeoutOrElse({
      duration: "30 seconds",
      orElse: () => Effect.fail(failure("logout", "Codex did not finish signing out in time.")),
    }),
    Effect.andThen(options.onChanged),
    Effect.as("Signed out of Codex."),
  );

  const hostEnv = yield* HostProcess.Environment;
  const controller: ProviderAuthController = yield* ProviderAuthFlow.make({
    instanceId: options.instanceId,
    credentialBinding: {
      owner: "provider",
      key: `codex:${effectiveHome(options.getSettings().homePath, home, hostEnv)}`,
    },
    methods: Effect.succeed(CODEX_AUTH_METHODS),
    defaultMethodId: "chatgpt",
    authenticate,
    logout,
  }).pipe(Effect.provide(NodeCrypto.layer));

  return controller;
});
