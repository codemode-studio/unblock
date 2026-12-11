import type { AccessLevel, Caller } from "@unblock/contracts/caller";
import type {
  AccessEvent,
  DeviceId,
  DeviceKind,
  DeviceName,
  DeviceNotFound,
  DevicesUnavailable,
  DeviceState,
  KeyIsLinked,
  LevelTooHigh,
  LinkCode,
  LinkLevelRefused,
  LinkNeedsPerson,
  ListenAddress,
  ListenFailed,
  MachineId,
  NotNarrower,
  OriginManagesNoDevice,
  PairingCode,
  PendingRequest,
  RequestId,
  RequestNotWaiting,
} from "@unblock/contracts/machine";
import type {
  AnswerTooLarge,
  CallFailed,
  CallNotSent,
  CallOutcomeUnknown,
  CallRefused,
  LinkChainRefused,
  LinkName,
  LinkNameTaken,
  LinkNotFound,
  LinkOutcomeUnknown,
  LinksUnavailable,
  LinkState,
} from "@unblock/contracts/link";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import type * as Stream from "effect/Stream";

export class MachineNotAllowed extends Schema.TaggedError<MachineNotAllowed>()(
  "MachineNotAllowed",
  { id: Schema.String, capability: Schema.optional(Schema.Literals(["devices", "links"])) },
) {
  override get message() {
    return this.capability === "links"
      ? `${this.id} cannot link this machine to others. Add "links" to the capabilities in its extension.json.`
      : `${this.id} cannot manage this machine's devices. Add "devices" to the capabilities in its extension.json.`;
  }
}

/** A one-use code that pairs a device, or links a machine, at `level` until `expiresAt`. */
export interface Pairing {
  readonly code: PairingCode | LinkCode;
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
    /**
     * Tells the kernel how to read this machine's name, which `kernel.hello`
     * gives every client, until the scope closes.
     */
    readonly provideName: (
      name: Effect.Effect<string>,
    ) => Effect.Effect<void, MachineNotAllowed, Scope.Scope>;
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
     * `by`'s. With `forDevice`, only that key can redeem it. A `link` code
     * pairs another machine's kernel and needs a person at this machine.
     */
    readonly pair: (options: {
      readonly level: AccessLevel;
      readonly by: Caller;
      readonly forDevice?: DeviceId | undefined;
      readonly kind?: DeviceKind | undefined;
    }) => Effect.Effect<
      Pairing,
      | MachineNotAllowed
      | LevelTooHigh
      | DevicesUnavailable
      | OriginManagesNoDevice
      | LinkNeedsPerson
      | LinkLevelRefused
    >;
    /** Pairs a waiting device at a level no higher than `by`'s. */
    readonly approve: (
      request: RequestId,
      options: { readonly level: AccessLevel; readonly by: Caller },
    ) => Effect.Effect<
      DeviceState,
      | MachineNotAllowed
      | RequestNotWaiting
      | LevelTooHigh
      | DevicesUnavailable
      | OriginManagesNoDevice
      | KeyIsLinked
    >;
    readonly deny: (
      request: RequestId,
      by?: Caller,
    ) => Effect.Effect<void, MachineNotAllowed | RequestNotWaiting | OriginManagesNoDevice>;
    /** Lowers a device's level and ends its connections. A linked machine needs a person as `by`. */
    readonly narrow: (
      device: DeviceId,
      level: AccessLevel,
      by?: Caller,
    ) => Effect.Effect<
      DeviceState,
      | MachineNotAllowed
      | DeviceNotFound
      | NotNarrower
      | DevicesUnavailable
      | OriginManagesNoDevice
      | LinkNeedsPerson
      | LinkLevelRefused
    >;
    /** Unpairs a device and ends its connections. A linked machine needs a person as `by`. */
    readonly forget: (
      device: DeviceId,
      by?: Caller,
    ) => Effect.Effect<
      void,
      | MachineNotAllowed
      | DeviceNotFound
      | DevicesUnavailable
      | OriginManagesNoDevice
      | LinkNeedsPerson
    >;
  }
>()("unblock/sdk/Machine") {}

/**
 * The machines this one links to, and calls to them. Everything needs the
 * `links` capability; linking and unlinking also need a person at this machine.
 */
export class Links extends Context.Service<
  Links,
  {
    readonly list: Effect.Effect<ReadonlyArray<LinkState>, MachineNotAllowed | LinksUnavailable>;
    /** Redeems a link code at the first of `candidates` that answers, in their order. */
    readonly link: (options: {
      readonly candidates: ReadonlyArray<{ readonly url: string; readonly route: string }>;
      readonly code: LinkCode;
      readonly name?: LinkName | undefined;
      readonly as: DeviceName;
      readonly by: Caller;
    }) => Effect.Effect<
      {
        readonly link: LinkState;
        readonly again: boolean;
        readonly was?: AccessLevel | undefined;
        readonly replacedDevice: boolean;
      },
      | MachineNotAllowed
      | LinksUnavailable
      | LinkNeedsPerson
      | LinkNameTaken
      | CallNotSent
      | LinkOutcomeUnknown
    >;
    /** Runs one command on the machine linked as `name`, as `caller` at no more than its level there. */
    readonly call: (
      name: string,
      options: { readonly command: string; readonly input: unknown; readonly caller: Caller },
    ) => Effect.Effect<
      unknown,
      | MachineNotAllowed
      | LinksUnavailable
      | LinkNotFound
      | LinkChainRefused
      | CallNotSent
      | CallRefused
      | CallFailed
      | CallOutcomeUnknown
      | AnswerTooLarge
    >;
    /** Removes the link here, ends its calls in flight, and asks the other machine to forget it. */
    readonly unlink: (
      name: string,
      by: Caller,
    ) => Effect.Effect<
      { readonly there: "left" | "already-gone" | "unreachable" },
      MachineNotAllowed | LinksUnavailable | LinkNotFound | LinkNeedsPerson
    >;
  }
>()("unblock/sdk/Links") {}
