// Stand-in for T3 Code's apps/server/src/provider/ProviderAuthService.ts at commit c3c0c17bf48d490379badcf65b8960048fc29136.
// Provider sign-in is not in this build, so no prompt is handled as a sign-in command.

import type { ProviderInstanceId, ProviderSetupError } from "@ade/orchestration-contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

export type { ProviderAuthController } from "@ade/provider-core/server/auth";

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
>()("ade/provider/ProviderAuthService") {}

export const layer = Layer.succeed(ProviderAuthService, {
  tryHandlePromptCommand: () => Effect.succeed(false),
});
