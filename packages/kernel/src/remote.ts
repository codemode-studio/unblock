import type { Caller } from "@unblock/contracts/caller";
import { type Device, DeviceId, Open, type Reply } from "@unblock/contracts/machine";
import { serialization } from "@unblock/contracts/rpc";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as NetAddress from "effect/net/NetAddress";
import * as Result from "effect/Result";
import * as RpcServer from "effect/rpc/RpcServer";
import * as Schema from "effect/Schema";
import type * as Socket from "effect/socket/Socket";
import * as SocketServer from "effect/socket/SocketServer";

import { Commands } from "./commands.ts";
import { Credentials } from "./credentials.ts";
import { Devices, refused } from "./devices.ts";
import { ExtensionHost } from "./extension-host.ts";
import { KernelProcess } from "./kernel-process.ts";
import { MachineIdentity } from "./machine-identity.ts";
import type { RemoteConnection } from "./remote-listener.ts";
import * as Rpc from "./rpc.ts";
import { Start } from "./start.ts";
import * as StreamWindow from "./stream-window.ts";
import { Streams } from "./streams.ts";

const decodeOpen = Schema.decodeUnknownExit(Schema.fromJsonString(Open));
const isDeviceId = Schema.is(DeviceId);
const nowhere = NetAddress.unixPathAddress("remote");

/** A `SocketServer` with one socket, and a signal when its handler ends. */
const oneSocket = (socket: Socket.Socket, ended: Deferred.Deferred<void>) =>
  Layer.succeed(SocketServer.SocketServer, {
    address: nowhere,
    run: (handler) =>
      handler(socket).pipe(
        Effect.exit,
        Effect.andThen(Deferred.succeed(ended, undefined)),
        Effect.andThen(Effect.never),
      ),
  });

/**
 * The most a device's connection may do: a linked machine's work is an agent
 * from that link, and a device an agent paired is an agent too.
 */
export const ceilingOf = (device: Device): Caller =>
  device.kind === "link"
    ? {
        who: "agent",
        level: device.level,
        device: device.id,
        origin: { link: device.id, label: device.name },
      }
    : {
        who: (device.granter?.who ?? "person") === "person" ? "person" : "agent",
        level: device.level,
        device: device.id,
        ...(device.level === "full-access" ? {} : { askedFrom: device.id }),
      };

/**
 * The only way from a remote connection to the kernel's protocol. It decides
 * on the opening, then serves the protocol at the device's level until the
 * peer leaves or the device's grant changes.
 */
export const accept = Effect.fnUntraced(function* (connection: RemoteConnection) {
  const devices = yield* Devices;
  const { id: machine } = yield* MachineIdentity;
  const send = (reply: Reply) => connection.reply(JSON.stringify(reply));

  const open = decodeOpen(connection.opening);
  if (Exit.isFailure(open) || !isDeviceId(connection.peer)) {
    yield* Effect.logDebug("Remote connection refused").pipe(
      Effect.annotateLogs({ reason: "malformed" }),
    );
    return yield* send(refused("malformed"));
  }
  const peer = {
    key: connection.peer,
    binding: connection.binding,
    route: connection.route,
    address: connection.address,
  };
  const opened = open.value;
  if (opened._tag === "Leave") {
    const left = yield* Effect.result(devices.leave(peer, opened.pairedAt));
    yield* Effect.logDebug("Remote connection asked to leave").pipe(
      Effect.annotateLogs({ outcome: Result.isSuccess(left) ? "left" : left.failure.reason }),
    );
    return yield* send(Result.isSuccess(left) ? left.success : left.failure);
  }
  const outcome = yield* Effect.raceFirst(
    Effect.result(
      devices.admit(peer, opened, send, {
        session: connection.session,
        ask: (challenge) => connection.ask(JSON.stringify(challenge)),
      }),
    ),
    Effect.as(connection.closed, undefined),
  );
  if (outcome === undefined)
    return yield* Effect.logDebug("Remote connection left before admission");
  if (Result.isFailure(outcome)) {
    yield* Effect.logDebug("Remote connection refused").pipe(
      Effect.annotateLogs({ reason: outcome.failure.reason }),
    );
    return yield* send(outcome.failure);
  }
  const { device, ended, replaced } = outcome.success;
  yield* Effect.logDebug("Remote connection admitted").pipe(
    Effect.annotateLogs({ device: device.id, level: device.level }),
  );

  const socket = yield* connection.socket;
  yield* send({
    _tag: "Accepted",
    machine,
    device: device.id,
    level: device.level,
    pairedAt: device.pairedAt,
    kind: device.kind ?? "client",
    ...(replaced === undefined ? {} : { replaced }),
  });
  const finished = yield* Deferred.make<void>();
  yield* Rpc.serve(ceilingOf(device)).pipe(
    Effect.provide(
      Layer.fresh(
        StreamWindow.layerWindowed(
          RpcServer.layerProtocolSocketServer.pipe(
            Layer.provide(serialization),
            Layer.provide(oneSocket(socket, finished)),
          ),
        ),
      ),
    ),
    Effect.raceFirst(Deferred.await(finished)),
    Effect.raceFirst(ended),
    Effect.ensuring(
      Effect.logDebug("Remote connection ended").pipe(Effect.annotateLogs({ device: device.id })),
    ),
  );
});

/** Hands the connections that listeners opened through `Machine.listen` accept to `accept`. */
export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const devices = yield* Devices;
    const context = Context.pick(
      Devices,
      MachineIdentity,
      Commands,
      Credentials,
      Streams,
      ExtensionHost,
      KernelProcess,
      Start,
    )(
      yield* Effect.context<
        | Devices
        | MachineIdentity
        | Commands
        | Credentials
        | Streams
        | ExtensionHost
        | KernelProcess
        | Start
      >(),
    );
    yield* devices.serveWith((connection) =>
      accept(connection).pipe(
        Effect.annotateLogs({
          route: connection.route,
          address: connection.address,
          peer: connection.peer.slice(0, 16),
        }),
        Effect.provide(context),
      ),
    );
  }),
);
