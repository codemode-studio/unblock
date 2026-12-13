import { type ListenFailure, RouteId, RouteProblem, RouteStatus } from "@unblock/contracts/machine";
import { ExtensionPoint } from "@unblock/sdk";
import type * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as Stream from "effect/Stream";

/** A way devices reach this machine, as `machines.status` lists it. */
export const Descriptor = Schema.Struct({
  /** Equals or starts with "<extension id>."; machines ignores any other. */
  id: RouteId,
  title: Schema.String,
  /** 0 this computer, 10 LAN, 20 Tailscale, 30 VPN, 40 public, 50 SSH. */
  order: Schema.Int,
  /** The setting that turns the route on, named in its failure texts. */
  setting: Schema.optional(Schema.String),
});
export type Descriptor = typeof Descriptor.Type;

/** An address machines listens on for the route. Port 0 picks a free port. */
export const Bind = Schema.Struct({
  host: Schema.NonEmptyString,
  port: Schema.Int.pipe(Schema.check(Schema.isBetween({ minimum: 0, maximum: 65535 }))),
});
export type Bind = typeof Bind.Type;

/**
 * Where the route makes the kernel reachable. Machines opens `binds` only
 * while `status` is Ready; Ready's addresses are what clients get, and an
 * address on port 0 gets the port machines chose for the bind on its host.
 */
export const Exposure = Schema.Struct({
  status: RouteStatus,
  binds: Schema.Array(Bind),
});
export type Exposure = typeof Exposure.Type;

/** A machine the route can see that might run a kernel. */
export const Candidate = Schema.Struct({
  name: Schema.String,
  dnsName: Schema.optional(Schema.String),
  /** URLs to probe, best first; machines probes only `ws://` ones. */
  addresses: Schema.Array(Schema.String),
  online: Schema.Boolean,
  lastSeen: Schema.optional(Schema.Int),
  hint: Schema.optional(Schema.String),
});
export type Candidate = typeof Candidate.Type;

export class RouteUnavailable extends Schema.TaggedError<RouteUnavailable>()("RouteUnavailable", {
  reason: RouteProblem,
  message: Schema.String,
}) {}

export interface Implementation {
  /** Where this route makes the kernel reachable, now and after each change. */
  readonly exposure: Stream.Stream<Exposure>;
  /** Machines this route can see that might run a kernel. Machines probes them. */
  readonly discover: Effect.Effect<ReadonlyArray<Candidate>, RouteUnavailable>;
  /** What the route can say about a connection's source address. Display only. */
  readonly hint?: (address: string) => Effect.Effect<string | undefined>;
  /**
   * Why a bind failed, in the route's words, in place of machines' own text.
   * Undefined keeps machines' text.
   */
  readonly explain?: (
    bind: Bind,
    failure: ListenFailure,
  ) => Effect.Effect<RouteUnavailable | undefined>;
}

export const point = ExtensionPoint.make<Descriptor, Implementation>("machines/route");
