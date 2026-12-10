import type { AccessLevel, Caller } from "@unblock/contracts/caller";
import type {
  AccessEvent,
  DeviceId,
  DeviceNotFound,
  DevicesUnavailable,
  DeviceState,
  LevelTooHigh,
  ListenAddress,
  ListenFailed,
  MachineId,
  NotNarrower,
  PairingCode,
  PendingRequest,
  RequestId,
  RequestNotWaiting,
} from "@unblock/contracts/machine";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import type * as Stream from "effect/Stream";

export class MachineNotAllowed extends Schema.TaggedError<MachineNotAllowed>()(
  "MachineNotAllowed",
  { id: Schema.String },
) {
  override get message() {
    return `${this.id} cannot manage this machine's devices. Add "devices" to the capabilities in its extension.json.`;
  }
}

/** A one-use code that pairs a device at `level` until `expiresAt`. */
export interface Pairing {
  readonly code: PairingCode;
  readonly level: AccessLevel;
  readonly expiresAt: number;
}

/**
 * This machine and the devices paired with it. `id` is free to every
 * extension; everything else needs the `devices` capability. A device's level
 * is the most it may do, and any change to it ends the device's connections.
 */
export class Machine extends Context.Service<
  Machine,
  {
    readonly id: MachineId;
    /**
     * Listens for devices on `address` until the scope closes, which also
     * ends every connection it accepted. Port 0 picks a free port; the URL
     * says which. `route` names how connections arrive, such as "tailscale",
     * for display and `Device.lastRoute`; it is "direct" when left out.
     */
    readonly listen: (
      address: ListenAddress,
      options?: { readonly route?: string },
    ) => Effect.Effect<{ readonly url: string }, MachineNotAllowed | ListenFailed, Scope.Scope>;
    readonly devices: Effect.Effect<
      ReadonlyArray<DeviceState>,
      MachineNotAllowed | DevicesUnavailable
    >;
    readonly requests: Effect.Effect<
      ReadonlyArray<PendingRequest>,
      MachineNotAllowed | DevicesUnavailable
    >;
    /** The devices and requests once, then each change. */
    readonly access: Stream.Stream<AccessEvent, MachineNotAllowed | DevicesUnavailable>;
    /**
     * A code for one device, valid for five minutes, at a level no higher than
     * `by`'s. With `forDevice`, only that key can redeem it.
     */
    readonly pair: (options: {
      readonly level: AccessLevel;
      readonly by: Caller;
      readonly forDevice?: DeviceId | undefined;
    }) => Effect.Effect<Pairing, MachineNotAllowed | LevelTooHigh | DevicesUnavailable>;
    /** Pairs a waiting device at a level no higher than `by`'s. */
    readonly approve: (
      request: RequestId,
      options: { readonly level: AccessLevel; readonly by: Caller },
    ) => Effect.Effect<
      DeviceState,
      MachineNotAllowed | RequestNotWaiting | LevelTooHigh | DevicesUnavailable
    >;
    readonly deny: (
      request: RequestId,
    ) => Effect.Effect<void, MachineNotAllowed | RequestNotWaiting>;
    /** Lowers a device's level and ends its connections. */
    readonly narrow: (
      device: DeviceId,
      level: AccessLevel,
    ) => Effect.Effect<
      DeviceState,
      MachineNotAllowed | DeviceNotFound | NotNarrower | DevicesUnavailable
    >;
    /** Unpairs a device and ends its connections. */
    readonly forget: (
      device: DeviceId,
    ) => Effect.Effect<void, MachineNotAllowed | DeviceNotFound | DevicesUnavailable>;
  }
>()("unblock/sdk/Machine") {}
