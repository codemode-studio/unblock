// Stand-in for T3 Code's apps/server/src/sourceControl/SourceControlProviderRegistry.ts at commit 21ac11ad4208a8f314f0a03a0fb1349bc3569169.
// No code host is registered in this build: links resolve to none and no folder has a provider.

import {
  SourceControlProviderError,
  SourceControlProviderKind,
} from "@unblock/orchestration-contracts";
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
>()("un/sourceControl/SourceControlProviderRegistry") {}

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
