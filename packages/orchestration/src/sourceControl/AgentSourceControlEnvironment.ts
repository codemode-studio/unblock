// Stand-in for T3 Code's apps/server/src/sourceControl/AgentSourceControlEnvironment.ts at commit 2623dbd0db00159e7a35cfc05083456140dd3a5b.
// No code host is registered in this build, so a checkout's host adds nothing to an agent's environment.

import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Redacted from "effect/Redacted";

export class AgentSourceControlEnvironment extends Context.Service<
  AgentSourceControlEnvironment,
  {
    readonly forCheckout: (
      cwd: string,
    ) => Effect.Effect<Readonly<Record<string, Redacted.Redacted<string>>>>;
  }
>()("un/sourceControl/AgentSourceControlEnvironment") {}

export const layerNone = Layer.succeed(AgentSourceControlEnvironment, {
  forCheckout: () => Effect.succeed({}),
});
