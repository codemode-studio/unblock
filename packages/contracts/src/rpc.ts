import * as Schema from "effect/Schema";
import * as Rpc from "effect/rpc/Rpc";
import * as RpcGroup from "effect/rpc/RpcGroup";
import * as RpcSerialization from "effect/rpc/RpcSerialization";

import { Caller } from "./caller.ts";
import { CommandDescriptor, CommandError, CommandFenced, CommandInvocation } from "./command.ts";
import { ExtensionEvent, ExtensionStatus } from "./extension.ts";
import { ConnectionBusy, KernelInfo, KernelStop, StopRefused } from "./kernel.ts";
import { StreamError, StreamItem, StreamSubscription } from "./stream.ts";

export class KernelRpcs extends RpcGroup.make(
  Rpc.make("command.list", {
    payload: Schema.Union([Schema.Struct({ caller: Schema.optional(Caller) }), Schema.Void]),
    success: Schema.Array(CommandDescriptor),
  }),
  Rpc.make("command.invoke", {
    payload: CommandInvocation,
    success: Schema.Unknown,
    error: Schema.Union([CommandError, ConnectionBusy]),
  }),
  Rpc.make("stream.subscribe", {
    payload: StreamSubscription,
    success: StreamItem,
    error: Schema.Union([StreamError, ConnectionBusy]),
    stream: true,
  }),
  Rpc.make("extension.list", { success: Schema.Array(ExtensionStatus), error: CommandFenced }),
  Rpc.make("extension.watch", {
    success: ExtensionEvent,
    error: Schema.Union([CommandFenced, ConnectionBusy]),
    stream: true,
  }),
  Rpc.make("kernel.status", { success: KernelInfo, error: CommandFenced }),
  Rpc.make("kernel.stop", { payload: KernelStop, error: StopRefused }),
) {}

/** Newline-delimited JSON-RPC 2.0, so a client needs no Effect to speak it. */
export const serialization = RpcSerialization.layerNdJsonRpc();
