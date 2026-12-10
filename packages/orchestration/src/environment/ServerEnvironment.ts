// Stand-in for T3 Code's apps/server/src/environment/ServerEnvironment.ts at commit 21ac11ad4208a8f314f0a03a0fb1349bc3569169.
// The machine's environment id, which the host knows; transcripts name it in their header.

import type { EnvironmentId } from "@unblock/orchestration-contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

export class ServerEnvironmentIdentity extends Context.Service<
  ServerEnvironmentIdentity,
  { readonly getEnvironmentId: Effect.Effect<EnvironmentId> }
>()("un/environment/ServerEnvironment/ServerEnvironmentIdentity") {}

export const layerIdentity = (environmentId: EnvironmentId) =>
  Layer.succeed(ServerEnvironmentIdentity, { getEnvironmentId: Effect.succeed(environmentId) });
