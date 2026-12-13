import type { Caller } from "@unblock/contracts/caller";
import { CREDENTIAL_HEADER, PROTOCOL_VERSION } from "@unblock/contracts/kernel";
import { KernelRpcs, serialization } from "@unblock/contracts/rpc";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as RpcClient from "effect/rpc/RpcClient";
import type { RpcClientError } from "effect/rpc/RpcClientError";
import type * as RpcGroup from "effect/rpc/RpcGroup";
import type * as RpcSerialization from "effect/rpc/RpcSerialization";
import type * as Socket from "effect/socket/Socket";

export class KernelClient extends Context.Service<
  KernelClient,
  RpcClient.RpcClient<RpcGroup.Rpcs<typeof KernelRpcs>, RpcClientError>
>()("unblock/client/KernelClient") {}

/** Sends `credential` with every request, so the kernel acts as the thread it was issued to. */
const presenting = (credential: string) =>
  Layer.effect(
    RpcClient.Protocol,
    Effect.map(RpcClient.Protocol, (protocol) =>
      RpcClient.Protocol.of({
        ...protocol,
        send: (clientId, message, transferables) =>
          protocol.send(
            clientId,
            message._tag === "Request"
              ? { ...message, headers: [...message.headers, [CREDENTIAL_HEADER, credential]] }
              : message,
            transferables,
          ),
      }),
    ),
  );

const layerPresenting = (
  credential: string | undefined,
  protocol: Layer.Layer<
    RpcClient.Protocol,
    never,
    RpcSerialization.RpcSerialization | Socket.Socket
  >,
) =>
  Layer.effect(KernelClient, RpcClient.make(KernelRpcs)).pipe(
    Layer.provide(
      credential === undefined ? protocol : presenting(credential).pipe(Layer.provide(protocol)),
    ),
    Layer.provide(serialization),
  );

/**
 * Talks to a kernel over whatever `Socket` the caller provides, and fails once
 * the kernel leaves a ping unanswered, since a network path that dropped
 * closes nothing.
 */
export const layerSocket = layerPresenting(undefined, RpcClient.layerProtocolSocket());

/**
 * Talks to the kernel on this machine over its Unix socket, which the system
 * closes when the kernel's process ends, so a kernel that is slow to answer,
 * starting or busy, is waited for however long it takes.
 */
export const layerLocalSocketPresenting = (credential: string | undefined) =>
  layerPresenting(credential, RpcClient.layerProtocolSocket({ pingTimeout: Duration.infinity }));

/** Talks to the kernel on this machine over its Unix socket. */
export const layerLocalSocket = layerLocalSocketPresenting(undefined);

/**
 * Tells the kernel which protocol this client speaks, and learns which kernel
 * and machine it reached and what this connection acts as, after `caller`
 * narrows it when given.
 */
export const hello = (caller?: Caller) =>
  Effect.gen(function* () {
    const kernel = yield* KernelClient;
    return yield* kernel["kernel.hello"]({
      protocol: PROTOCOL_VERSION,
      ...(caller === undefined ? {} : { caller }),
    });
  });
