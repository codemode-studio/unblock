import { KernelRpcs, serialization } from "@unblock/contracts/rpc";
import * as Context from "effect/Context";
import * as Layer from "effect/Layer";
import * as RpcClient from "effect/rpc/RpcClient";
import type { RpcClientError } from "effect/rpc/RpcClientError";
import type * as RpcGroup from "effect/rpc/RpcGroup";

export class KernelClient extends Context.Service<
  KernelClient,
  RpcClient.RpcClient<RpcGroup.Rpcs<typeof KernelRpcs>, RpcClientError>
>()("unblock/client/KernelClient") {}

/** Talks to a kernel over whatever `Socket` the caller provides. */
export const layerSocket = Layer.effect(KernelClient, RpcClient.make(KernelRpcs)).pipe(
  Layer.provide(RpcClient.layerProtocolSocket()),
  Layer.provide(serialization),
);
