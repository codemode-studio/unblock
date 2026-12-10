import * as NodeOS from "node:os";

import { AccessLevel, type Caller } from "@unblock/contracts/caller";
import {
  AccessEvent,
  DeviceId,
  DeviceName,
  DeviceState,
  ListenAddress,
  ListenStatus,
  MachineId,
  PairingCode,
  PendingRequest,
  RequestId,
} from "@unblock/contracts/machine";
import { Command, Extension, Machine, Setting, Stream } from "@unblock/sdk";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as EffectStream from "effect/Stream";

const Listen = Setting.make("machines.listen", {
  title: "Listen for devices",
  description:
    "Where paired devices reach this machine. Host 127.0.0.1 keeps it to this computer and the tunnels on it; 0.0.0.0 opens it to the network.",
  schema: ListenAddress,
  default: { enabled: false, host: "127.0.0.1", port: 7300 },
});

const Name = Setting.make("machines.name", {
  title: "Machine name",
  description: "What devices paired with this machine call it.",
  schema: DeviceName,
  default: NodeOS.hostname() || "machine",
});

const Status = Command.make("machines.status", {
  title: "Show this machine",
  description: "Its id, its name and whether it listens for devices.",
  access: "read",
  expose: ["palette", "cli", "agent"],
  input: Schema.Struct({}),
  output: Schema.Struct({ machine: MachineId, name: Schema.String, listen: ListenStatus }),
});

const Devices = Command.make("machines.devices", {
  title: "List paired devices",
  description: "The devices paired with this machine, and those waiting for approval.",
  access: "read",
  expose: ["palette", "cli", "agent"],
  input: Schema.Struct({}),
  output: Schema.Struct({
    devices: Schema.Array(DeviceState),
    requests: Schema.Array(PendingRequest),
  }),
});

const Pair = Command.make("machines.pair", {
  title: "Pair a device",
  description:
    "Makes a code that pairs one device for five minutes, at read-only unless level says more. With forDevice, only that key can use it.",
  access: "admin",
  expose: ["palette", "cli", "agent"],
  input: Schema.Struct({
    level: Schema.optional(AccessLevel),
    forDevice: Schema.optional(DeviceId),
  }),
  output: Schema.Struct({
    code: PairingCode,
    level: AccessLevel,
    expiresAt: Schema.Int,
    url: Schema.optional(Schema.String),
  }),
});

const Approve = Command.make("machines.approve", {
  title: "Approve a device",
  description:
    "Pairs a waiting device at level. Approve it only when the device shows the request's phrase.",
  access: "admin",
  expose: ["palette", "cli", "agent"],
  input: Schema.Struct({ request: RequestId, level: AccessLevel }),
  output: DeviceState,
});

const Deny = Command.make("machines.deny", {
  title: "Deny a device",
  access: "admin",
  expose: ["palette", "cli", "agent"],
  input: Schema.Struct({ request: RequestId }),
  output: Schema.Struct({}),
});

const Narrow = Command.make("machines.narrow", {
  title: "Narrow a device's access",
  description: "Lowers a paired device's level and ends its connections.",
  access: "admin",
  expose: ["palette", "cli", "agent"],
  input: Schema.Struct({ device: DeviceId, level: AccessLevel }),
  output: DeviceState,
});

const Forget = Command.make("machines.forget", {
  title: "Forget a device",
  description: "Unpairs a device and ends its connections.",
  access: "admin",
  expose: ["palette", "cli", "agent"],
  input: Schema.Struct({ device: DeviceId }),
  output: Schema.Struct({}),
});

const Access = Stream.make("machines.access", {
  title: "Paired devices and requests",
  description: "The devices and waiting requests once, then each change.",
  input: Schema.Struct({}),
  item: AccessEvent,
  access: "read",
});

const failure = (error: { readonly message: string }) =>
  new Command.Failure({ reason: error.message });

const withoutApproverFields = ({
  phrase: _phrase,
  address: _address,
  hint: _hint,
  ...request
}: PendingRequest): PendingRequest => request;

/** A waiting request's phrase, address and hint are for those who may approve it. */
const requestFor = (caller: Caller) =>
  caller.level === "full-access" ? (request: PendingRequest) => request : withoutApproverFields;

const eventFor = (caller: Caller) => {
  const shown = requestFor(caller);
  return (event: AccessEvent): AccessEvent => {
    switch (event._tag) {
      case "Snapshot":
        return { ...event, requests: event.requests.map(shown) };
      case "RequestAdded":
        return { ...event, request: shown(event.request) };
      default:
        return event;
    }
  };
};

export default Extension.make({
  activate: Effect.gen(function* () {
    yield* Setting.declare(Listen);
    yield* Setting.declare(Name);
    const machine = yield* Machine.Machine;
    const context = yield* Effect.context<Extension.Services>();
    const outer = yield* Effect.scope;
    const lock = yield* Semaphore.make(1);
    let listener: { readonly address: string; readonly scope: Scope.Closeable } | undefined;
    let status: ListenStatus = { _tag: "Off" };

    const listen = (address: ListenAddress, scope: Scope.Scope) =>
      machine.listen(address).pipe(
        Scope.provide(scope),
        Effect.map(({ url }): ListenStatus => ({ _tag: "Listening", url })),
        Effect.catchTags({
          ListenFailed: (error) =>
            Effect.as(Effect.logError(error.message), {
              _tag: "Failed",
              reason: error.reason,
              message: error.message,
            } satisfies ListenStatus),
          MachineNotAllowed: (error) =>
            Effect.succeed<ListenStatus>({
              _tag: "Failed",
              reason: "other",
              message: error.message,
            }),
        }),
      );

    /** Opens, moves or closes the listener to match the setting. */
    const follow = Effect.gen(function* () {
      const chosen = yield* Effect.result(Setting.get(Listen));
      const key = Result.isSuccess(chosen) ? JSON.stringify(chosen.success) : "";
      if (listener?.address === key) return;
      if (listener !== undefined) yield* Scope.close(listener.scope, Exit.void);
      const scope = yield* Scope.fork(outer);
      listener = { address: key, scope };
      status = Result.isFailure(chosen)
        ? { _tag: "Failed", reason: "other", message: chosen.failure.message }
        : chosen.success.enabled
          ? yield* listen(chosen.success, scope)
          : { _tag: "Off" };
    }).pipe(Semaphore.withPermit(lock), Effect.provideContext(context));

    yield* follow;
    yield* EffectStream.unwrap(Setting.changes()).pipe(
      EffectStream.filter(({ item }) => item._tag === "Changed" && item.setting.id === Listen.id),
      EffectStream.runForEach(() => follow),
      Effect.forkScoped,
    );

    yield* Command.handle(Status, () =>
      Effect.gen(function* () {
        yield* follow;
        return { machine: machine.id, name: yield* Setting.get(Name), listen: status };
      }).pipe(Effect.mapError(failure)),
    );
    yield* Command.handle(Devices, (_, caller) =>
      Effect.all({ devices: machine.devices, requests: machine.requests }).pipe(
        Effect.map(({ devices, requests }) => ({
          devices,
          requests: requests.map(requestFor(caller)),
        })),
        Effect.mapError(failure),
      ),
    );
    yield* Command.handle(Pair, ({ level, forDevice }, by) =>
      Effect.gen(function* () {
        const pairing = yield* machine.pair({ level: level ?? "read-only", by, forDevice });
        yield* follow;
        return status._tag === "Listening" ? { ...pairing, url: status.url } : pairing;
      }).pipe(Effect.mapError(failure)),
    );
    yield* Command.handle(Approve, ({ request, level }, by) =>
      Effect.mapError(machine.approve(request, { level, by }), failure),
    );
    yield* Command.handle(Deny, ({ request }) =>
      machine.deny(request).pipe(Effect.as({}), Effect.mapError(failure)),
    );
    yield* Command.handle(Narrow, ({ device, level }) =>
      Effect.mapError(machine.narrow(device, level), failure),
    );
    yield* Command.handle(Forget, ({ device }) =>
      machine.forget(device).pipe(Effect.as({}), Effect.mapError(failure)),
    );
    yield* Stream.handle(Access, (_, { caller }) =>
      machine.access.pipe(
        EffectStream.map(eventFor(caller)),
        EffectStream.zipWithIndex,
        EffectStream.map(([item, index]) => ({ sequence: index + 1, item })),
      ),
    );
  }),
});
