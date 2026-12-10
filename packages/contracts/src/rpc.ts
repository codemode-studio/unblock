import * as Schema from "effect/Schema";
import * as Rpc from "effect/rpc/Rpc";
import * as RpcGroup from "effect/rpc/RpcGroup";
import * as RpcSerialization from "effect/rpc/RpcSerialization";

import { CommandDescriptor, CommandError, CommandInvocation } from "./command.ts";
import { ExtensionEvent, ExtensionStatus } from "./extension.ts";
import { KernelInfo, KernelStop, StopRefused } from "./kernel.ts";
import { StreamError, StreamItem, StreamSubscription } from "./stream.ts";

export class KernelRpcs extends RpcGroup.make(
  Rpc.make("command.list", { success: Schema.Array(CommandDescriptor) }),
  Rpc.make("command.invoke", {
    payload: CommandInvocation,
    success: Schema.Unknown,
    error: CommandError,
  }),
  Rpc.make("stream.subscribe", {
    payload: StreamSubscription,
    success: StreamItem,
    error: StreamError,
    stream: true,
  }),
  Rpc.make("extension.list", { success: Schema.Array(ExtensionStatus) }),
  Rpc.make("extension.watch", { success: ExtensionEvent, stream: true }),
  Rpc.make("kernel.status", { success: KernelInfo }),
  Rpc.make("kernel.stop", { payload: KernelStop, error: StopRefused }),
) {}

/** Newline-delimited JSON-RPC 2.0, so a client needs no Effect to speak it. */
export const serialization = RpcSerialization.layerNdJsonRpc();
