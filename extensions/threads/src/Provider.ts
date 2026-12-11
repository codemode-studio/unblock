import {
  OrchestrationV2ProviderCapabilities,
  ProviderDriverKind,
  ProviderInstanceId,
  RuntimeMode,
  ServerProviderModel,
} from "@unblock/orchestration-contracts";
import type * as OrchestrationRuntime from "@unblock/orchestration/host/OrchestrationRuntime";
import type * as ProviderAdapter from "@unblock/provider-core/server/ProviderAdapter";
import { ExtensionPoint } from "@unblock/sdk";
import type * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

/** An agent a thread can run, as a client lists it. */
export const Descriptor = Schema.Struct({
  id: ProviderInstanceId,
  name: Schema.String,
  driver: ProviderDriverKind,
  capabilities: OrchestrationV2ProviderCapabilities,
  available: Schema.Boolean,
  /** Why the agent cannot run, and what to do about it, when it is not available. */
  reason: Schema.optional(Schema.String),
  /** The models a thread may select with this agent, with their options described as data. */
  models: Schema.optional(Schema.Array(ServerProviderModel)),
  /** The access modes the agent can run in; a thread in another runs as approval-required. */
  supportedRuntimeModes: Schema.optional(Schema.Array(RuntimeMode)),
  /** Whether the agent writes short text, such as a thread's title; its implementation then has textGeneration. */
  textGeneration: Schema.optional(Schema.Boolean),
  /** Paths, relative to a checkout, holding the agent's settings, hooks or tool servers; work moved in over a limited link may not change them. */
  configPaths: Schema.optional(Schema.Array(Schema.String)),
});
export type Descriptor = typeof Descriptor.Type;

export interface Implementation {
  /**
   * Builds the adapter with the runtime's services, once while the agent is
   * available; the scope closes when it is withdrawn. Its `instanceId` and
   * `driver` are the descriptor's `id` and `driver`.
   */
  readonly adapter: Effect.Effect<
    ProviderAdapter.ProviderAdapterV2["Service"],
    unknown,
    OrchestrationRuntime.AdapterHost
  >;
  /**
   * Builds how the agent writes short text, when the descriptor says
   * `textGeneration`, beside the adapter and for as long. A thread's title
   * comes from its own agent when that agent can write one, and from any
   * agent that can otherwise. Another agent's writer is given no
   * modelSelection, and then chooses its own model. `fromRunner` in
   * `@unblock/provider-core/server/textGenerationOperations` makes the rest
   * from a function that answers a prompt with JSON.
   */
  readonly textGeneration?: Effect.Effect<
    OrchestrationRuntime.TextWriter,
    unknown,
    OrchestrationRuntime.AdapterHost
  >;
}

export const point = ExtensionPoint.make<Descriptor, Implementation>("threads/provider");
