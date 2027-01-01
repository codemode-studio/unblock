import type { Caller } from "@unblock/contracts/caller";
import {
  ProviderAuthRespondInput,
  ProviderAuthStartInput,
  ProviderAuthState,
  ProviderInstanceId,
  ProviderSetupError,
  TrimmedNonEmptyString,
} from "@unblock/orchestration-contracts";
import type { ProviderAuthController } from "@unblock/provider-core/server/auth";
import { Command, Stream } from "@unblock/sdk";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as EffectStream from "effect/Stream";

const FlowId = TrimmedNonEmptyString.check(Schema.isMaxLength(128));

const Start = Command.make("threads.providerAuthStart", {
  title: "Sign in to a provider",
  description: "Starts an interactive sign-in flow for a configured provider.",
  access: "admin",
  expose: ["palette", "cli"],
  input: ProviderAuthStartInput,
  output: ProviderAuthState,
});

const Respond = Command.make("threads.providerAuthRespond", {
  title: "Respond to provider sign-in",
  description:
    "Submits user input (such as a verification code or API key) to an active provider sign-in flow.",
  access: "admin",
  expose: ["palette", "cli"],
  input: ProviderAuthRespondInput,
  output: ProviderAuthState,
});

const Complete = Command.make("threads.providerAuthComplete", {
  title: "Complete provider sign-in callback",
  description:
    "Delivers a pasted callback URL or one-time code to an active provider sign-in flow.",
  access: "admin",
  expose: ["palette", "cli"],
  input: Schema.Struct({
    instanceId: ProviderInstanceId,
    flowId: FlowId,
    callbackUrl: Schema.String.check(Schema.isMaxLength(16_384)),
  }),
  output: ProviderAuthState,
});

const Cancel = Command.make("threads.providerAuthCancel", {
  title: "Cancel provider sign-in",
  description: "Cancels an active provider sign-in flow.",
  access: "admin",
  expose: ["palette", "cli"],
  input: Schema.Struct({
    instanceId: ProviderInstanceId,
    flowId: FlowId,
  }),
  output: ProviderAuthState,
});

const Logout = Command.make("threads.providerAuthLogout", {
  title: "Sign out of a provider",
  description: "Signs out the active account for a configured provider.",
  access: "admin",
  expose: ["palette", "cli"],
  input: Schema.Struct({
    instanceId: ProviderInstanceId,
  }),
  output: ProviderAuthState,
});

const AuthStream = Stream.make("threads.providerAuth", {
  title: "Provider sign-in state",
  description: "Streams live sign-in progress and interactions for one provider instance.",
  access: "admin",
  input: Schema.Struct({
    instanceId: ProviderInstanceId,
  }),
  item: ProviderAuthState,
});

const ownerFor = (caller: Caller): string => {
  if (caller.device !== undefined) return `device:${caller.device}`;
  if (caller.thread !== undefined) return `agent:${caller.thread}`;
  return "local";
};

const toCommandFailure = (error: ProviderSetupError) =>
  new Command.Failure({ reason: error.detail });

export interface ProviderAuthLookup {
  readonly authFor: (id: string) => Effect.Effect<ProviderAuthController | undefined>;
  readonly signsInFromTerminal: (id: string) => Effect.Effect<boolean>;
  readonly stopPeerSessions: (
    instanceId: ProviderInstanceId,
    controller: ProviderAuthController,
  ) => Effect.Effect<void, ProviderSetupError>;
  readonly authChanges: (id: string) => EffectStream.Stream<ProviderAuthController | undefined>;
}

const requireController = (lookup: ProviderAuthLookup, instanceId: ProviderInstanceId) =>
  lookup.authFor(instanceId).pipe(
    Effect.flatMap((controller) =>
      controller !== undefined
        ? Effect.succeed(controller)
        : Effect.fail(
            new Command.Failure({
              reason: `Provider '${instanceId}' does not support in-app sign-in.`,
            }),
          ),
    ),
  );

export const register = (lookup: ProviderAuthLookup) =>
  Effect.gen(function* () {
    yield* Command.handle(Start, (input, caller) =>
      lookup.signsInFromTerminal(input.instanceId).pipe(
        Effect.flatMap((fromTerminal) =>
          fromTerminal
            ? Effect.fail(
                new Command.Failure({
                  reason: `Provider '${input.instanceId}' signs in through its own program. Open it with terminal.openSignIn.`,
                }),
              )
            : requireController(lookup, input.instanceId),
        ),
        Effect.flatMap((controller) =>
          controller
            .start(
              ownerFor(caller),
              lookup.stopPeerSessions(input.instanceId, controller),
              input.methodId,
              input.returnUrl,
              input.callbackMode ?? "server",
            )
            .pipe(Effect.mapError(toCommandFailure)),
        ),
      ),
    );

    yield* Command.handle(Respond, (input, caller) =>
      requireController(lookup, input.instanceId).pipe(
        Effect.flatMap((controller) =>
          controller.respond === undefined
            ? Effect.fail(
                new Command.Failure({
                  reason: `Provider '${input.instanceId}' does not accept interactive auth responses.`,
                }),
              )
            : controller.respond(ownerFor(caller), input).pipe(Effect.mapError(toCommandFailure)),
        ),
      ),
    );

    yield* Command.handle(Complete, (input, caller) =>
      requireController(lookup, input.instanceId).pipe(
        Effect.flatMap((controller) =>
          controller
            .complete(ownerFor(caller), { flowId: input.flowId, callbackUrl: input.callbackUrl })
            .pipe(Effect.mapError(toCommandFailure)),
        ),
      ),
    );

    yield* Command.handle(Cancel, (input, caller) =>
      requireController(lookup, input.instanceId).pipe(
        Effect.flatMap((controller) =>
          controller.cancel(ownerFor(caller), input.flowId).pipe(Effect.mapError(toCommandFailure)),
        ),
      ),
    );

    yield* Command.handle(Logout, (input) =>
      requireController(lookup, input.instanceId).pipe(
        Effect.flatMap((controller) =>
          controller
            .logout(lookup.stopPeerSessions(input.instanceId, controller))
            .pipe(Effect.mapError(toCommandFailure)),
        ),
      ),
    );

    yield* Stream.handle(AuthStream, (input, { caller }) => {
      let sequence = 0;
      return lookup.authChanges(input.instanceId).pipe(
        EffectStream.switchMap((controller) =>
          controller === undefined
            ? EffectStream.make({
                instanceId: input.instanceId,
                phase: "idle",
                flowId: null,
                authorizationUrl: null,
                expiresAt: null,
                message: null,
                interaction: null,
              } satisfies ProviderAuthState)
            : controller.subscribe(ownerFor(caller)),
        ),
        EffectStream.map((item) => ({ sequence: ++sequence, item })),
      );
    });
  });
