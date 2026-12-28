import type { AccessLevel, Caller } from "@unblock/contracts/caller";
import type {
  AccessEvent,
  DeviceId,
  DeviceKind,
  DeviceName,
  DeviceNotFound,
  DevicesUnavailable,
  DeviceState,
  InviteCode,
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
  ShortCode,
  ShortCodeState,
} from "@unblock/contracts/machine";
import type {
  AnswerTooLarge,
  CallFailed,
  CallNotSent,
  CallOutcomeUnknown,
  CallRefused,
  LinkName,
  LinkNameTaken,
  LinkNotFound,
  LinkOutcomeUnknown,
  LinksUnavailable,
  LinkState,
  WatchFailed,
} from "@unblock/contracts/link";
import { LinkChainRefused } from "@unblock/contracts/link";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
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

export class InvitationNeedsPerson extends Schema.TaggedError<InvitationNeedsPerson>()(
  "InvitationNeedsPerson",
  {},
) {
  override get message() {
    return "Revoking an invitation needs a person at the machine this ran on, not an agent, a paired device or a linked machine.";
  }
}

/** A one-use code that pairs a device, or links a machine, at `level` until `expiresAt`. */
export interface Pairing {
  readonly code: PairingCode | LinkCode | InviteCode;
  readonly level: AccessLevel;
  readonly expiresAt: number;
  readonly invitationId?: string | undefined;
  /** The same invitation as a code to type, for a local person, unless there were too many wrong tries. */
  readonly shortCode?: ShortCode | undefined;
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
     * for display and `Device.lastRoute`; it is "direct" when left out. A
     * listener on every address may name it from the one a connection reached.
     */
    readonly listen: (
      address: ListenAddress,
      options?: { readonly route?: string | ((reached: string) => string) },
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
     * `by`'s. With `forDevice`, only that key can redeem it. An invitation from
     * a local owner also permits a kernel link unless the level is `auto`.
     * Set `kind` to restrict redemption to a client or a link. One short code
     * is open at a time, so a newer one replaces it and leaves its link.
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
    /**
     * Cancels a pending pairing invitation issued to a local full-access person.
     * Harmless when already redeemed, expired or unknown, and never unpairs a device.
     * With `keepLink`, only its short code stops working.
     */
    readonly revokeInvitation?: (
      invitationId: string,
      by: Caller,
      options?: { readonly keepLink?: boolean | undefined },
    ) => Effect.Effect<
      { readonly revoked: boolean },
      MachineNotAllowed | OriginManagesNoDevice | InvitationNeedsPerson
    >;
    /** The latest short code's state, without the code, then each change. */
    readonly shortCode: Stream.Stream<ShortCodeState | undefined, MachineNotAllowed>;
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
 * Whether work here must stay on this machine, however many commands it goes through. The kernel
 * sets it around what an extension added from Git asks for. Work that outlives the command that
 * started it, such as an engine it opened, clears it first.
 */
export const StaysHere = Context.Reference<boolean>("unblock/sdk/Machine/StaysHere", {
  defaultValue: () => false,
});

/** Why work for `caller` can't reach another machine, or undefined when it can. `Links` refuses by it. */
export const refusalOf = (caller: Caller) =>
  Effect.map(StaysHere, (staysHere) => {
    const via =
      caller.origin !== undefined
        ? "link"
        : caller.device !== undefined
          ? "device"
          : staysHere
            ? "isolated"
            : caller.level !== "full-access"
              ? "level"
              : undefined;
    return via === undefined ? undefined : new LinkChainRefused({ via });
  });

/** An item of a stream on another machine, or why that machine is away for now. */
export type Watched =
  | { readonly sequence: number; readonly item: unknown }
  | { readonly away: string };

/**
 * The machines this one links to, and calls to them. Everything needs the
 * `links` capability; linking and unlinking also need a person at this machine.
 */
export class Links extends Context.Service<
  Links,
  {
    readonly list: Effect.Effect<ReadonlyArray<LinkState>, MachineNotAllowed | LinksUnavailable>;
    /** The links once, then again after each change to them. */
    readonly changes: Stream.Stream<ReadonlyArray<LinkState>, MachineNotAllowed | LinksUnavailable>;
    /** Checks saved links with an authenticated handshake, without sending a command. */
    readonly refresh?: (
      by: Caller,
    ) => Effect.Effect<
      ReadonlyArray<LinkState>,
      MachineNotAllowed | LinksUnavailable | LinkNeedsPerson
    >;
    /** What linked machines are told this one is called, each time it connects, until the scope closes. */
    readonly introduce?: (
      name: Effect.Effect<DeviceName>,
    ) => Effect.Effect<void, MachineNotAllowed, Scope.Scope>;
    /**
     * Connects once to every linked machine, or only to `machine`, so each side learns what the
     * other is called now. One that is away learns it when it next connects.
     */
    readonly greet?: (
      machine?: string,
    ) => Effect.Effect<void, MachineNotAllowed | LinksUnavailable>;
    /** Redeems a link code at the first of `candidates` that answers, in their order. */
    readonly link: (options: {
      readonly candidates: ReadonlyArray<{ readonly url: string; readonly route: string }>;
      readonly code: LinkCode | InviteCode | ShortCode;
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
    /**
     * Follows one stream on the machine linked as `name`, as `caller` at no more than its level
     * there, resuming after `after`. While that machine is away it says so once and keeps
     * trying, then starts again from a snapshot, so it ends only when the stream or the link does.
     */
    readonly watch: (
      name: string,
      options: {
        readonly stream: string;
        readonly input: unknown;
        readonly after?: number | undefined;
        readonly caller: Caller;
      },
    ) => Stream.Stream<
      Watched,
      | MachineNotAllowed
      | LinksUnavailable
      | LinkNotFound
      | LinkChainRefused
      | CallNotSent
      | WatchFailed
    >;
    /**
     * Removes the link here, ends its calls and streams in flight, and asks the other machine to forget it.
     * With `retryUntil`, a machine that didn't answer is asked again until then.
     */
    readonly unlink: (
      name: string,
      by: Caller,
    ) => Effect.Effect<
      {
        readonly there: "left" | "already-gone" | "unreachable";
        readonly retryUntil?: number;
      },
      MachineNotAllowed | LinksUnavailable | LinkNotFound | LinkNeedsPerson
    >;
  }
>()("unblock/sdk/Links") {}
