import {
  OrchestrationV2ProviderCapabilities,
  ProviderDriverKind,
  ProviderInstanceId,
} from "@ade/orchestration-contracts";
import type * as ProviderAdapter from "@ade/provider-core/server/ProviderAdapter";
import { ExtensionPoint } from "@ade/sdk";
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
});
export type Descriptor = typeof Descriptor.Type;

export interface Implementation {
  /** Its `instanceId` and `driver` are the descriptor's `id` and `driver`. */
  readonly adapter: ProviderAdapter.ProviderAdapterV2["Service"];
}

export const point = ExtensionPoint.make<Descriptor, Implementation>("threads/provider");
