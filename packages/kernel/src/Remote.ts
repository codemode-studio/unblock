import {
  DeviceId,
  type KeyId,
  type ListenAddress,
  type ListenFailed,
  Open,
  type Reply,
} from "@ade/contracts/machine";
import { serialization } from "@ade/contracts/rpc";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as NetAddress from "effect/net/NetAddress";
import * as Result from "effect/Result";
import * as RpcServer from "effect/rpc/RpcServer";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import type * as Socket from "effect/socket/Socket";
import * as SocketServer from "effect/socket/SocketServer";

import { Devices, refused } from "./Devices.ts";
import { MachineIdentity } from "./MachineIdentity.ts";
import * as Rpc from "./Rpc.ts";

/**
 * One connection a transport has authenticated with TLS and read the opening
 * line of. Nothing in it comes from what the peer said about itself, except
 * `opening`.
 */
export interface RemoteConnection {
  /** The key the peer proved it holds in the TLS handshake. */
  readonly peer: KeyId;
  /** Exporter output of this connection's TLS session, for the pairing phrase. */
  readonly binding: Uint8Array;
  /** How the connection arrived, said by the transport, such as "direct". */
  readonly route: string;
  /** The peer's opening line, without its newline. */
  readonly opening: string;
  /** Writes one line, newline added, before the protocol starts. */
  readonly reply: (line: string) => Effect.Effect<void>;
  /** Completes when the peer goes away, or sends anything before it is let in. */
  readonly closed: Effect.Effect<void>;
  /** The stream after the opening. Taking it stops `closed` watching for early bytes. */
  readonly socket: Effect.Effect<Socket.Socket>;
}

/**
 * Accepts remote connections on an address and hands each to `accept`, which
 * owns it until its scope closes. Closing the listener's scope closes every
 * connection it accepted.
 */
export class RemoteListener extends Context.Service<
  RemoteListener,
  {
    readonly listen: (
      address: ListenAddress,
      accept: (connection: RemoteConnection) => Effect.Effect<void, never, Scope.Scope>,
    ) => Effect.Effect<{ readonly url: string }, ListenFailed, Scope.Scope>;
  }
>()("ade/kernel/RemoteListener") {}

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
    return yield* send(refused("malformed"));
  }
  const peer = { key: connection.peer, binding: connection.binding, route: connection.route };
  const outcome = yield* Effect.raceFirst(
    Effect.result(devices.admit(peer, open.value, send)),
    Effect.as(connection.closed, undefined),
  );
  if (outcome === undefined) return;
  if (Result.isFailure(outcome)) return yield* send(outcome.failure);
  const { device, ended } = outcome.success;

  const socket = yield* connection.socket;
  yield* send({ _tag: "Accepted", machine, device: device.id, level: device.level });
  const finished = yield* Deferred.make<void>();
  yield* Rpc.serve({ who: "person", level: device.level, device: device.id }).pipe(
    Effect.provide(RpcServer.layerProtocolSocketServer),
    Effect.provide(serialization),
    Effect.provide(oneSocket(socket, finished)),
    Effect.raceFirst(Deferred.await(finished)),
    Effect.raceFirst(ended),
  );
});
