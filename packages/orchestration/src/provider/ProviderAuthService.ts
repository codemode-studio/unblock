// Stand-in for T3 Code's apps/server/src/provider/ProviderAuthService.ts at commit 2623dbd0db00159e7a35cfc05083456140dd3a5b.
// Provider sign-in is not in this build, so no prompt is handled as a sign-in command.

import type { ProviderInstanceId, ProviderSetupError } from "@unblock/orchestration-contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

export type { ProviderAuthController } from "@unblock/provider-core/server/auth";

export class ProviderAuthService extends Context.Service<
  ProviderAuthService,
  {
    readonly tryHandlePromptCommand: (input: {
      readonly instanceId: ProviderInstanceId;
      readonly text: string;
      readonly hasAttachments: boolean;
      readonly sentByPerson: boolean;
    }) => Effect.Effect<boolean, ProviderSetupError>;
  }
>()("un/provider/ProviderAuthService") {}

export const layer = Layer.succeed(ProviderAuthService, {
  tryHandlePromptCommand: () => Effect.succeed(false),
});
