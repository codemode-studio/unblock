import { CREDENTIAL_HEADER } from "@unblock/contracts/kernel";
import { KernelRpcs, serialization } from "@unblock/contracts/rpc";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as RpcClient from "effect/rpc/RpcClient";
import type { RpcClientError } from "effect/rpc/RpcClientError";
import type * as RpcGroup from "effect/rpc/RpcGroup";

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

/**
 * Talks to a kernel over whatever `Socket` the caller provides, presenting a
 * thread's `credential` on every request when one is given.
 */
export const layerSocketPresenting = (credential: string | undefined) =>
  Layer.effect(KernelClient, RpcClient.make(KernelRpcs)).pipe(
    Layer.provide(
      credential === undefined
        ? RpcClient.layerProtocolSocket()
        : presenting(credential).pipe(Layer.provide(RpcClient.layerProtocolSocket())),
    ),
    Layer.provide(serialization),
  );

/** Talks to a kernel over whatever `Socket` the caller provides. */
export const layerSocket = layerSocketPresenting(undefined);
