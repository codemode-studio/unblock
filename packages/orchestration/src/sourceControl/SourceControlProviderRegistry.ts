// Stand-in for T3 Code's apps/server/src/sourceControl/SourceControlProviderRegistry.ts at commit c3c0c17bf48d490379badcf65b8960048fc29136.
// No code host is registered in this build: links resolve to none and no folder has a provider.

import {
  SourceControlProviderError,
  SourceControlProviderKind,
} from "@ade/orchestration-contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

export class SourceControlProviderRegistry extends Context.Service<
  SourceControlProviderRegistry,
  {
    readonly resolveLink: (input: unknown) => Effect.Effect<undefined>;
    readonly resolve: (input: {
      readonly cwd: string;
    }) => Effect.Effect<never, SourceControlProviderError>;
  }
>()("ade/sourceControl/SourceControlProviderRegistry") {}

export const layer = Layer.succeed(SourceControlProviderRegistry, {
  resolveLink: () => Effect.undefined,
  resolve: ({ cwd }) =>
    Effect.fail(
      new SourceControlProviderError({
        provider: SourceControlProviderKind.make("unknown"),
        operation: "resolve",
        cwd,
        detail: "No code host is available in this build.",
      }),
    ),
});
