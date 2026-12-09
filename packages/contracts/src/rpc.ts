import * as Schema from "effect/Schema";
import * as Rpc from "effect/rpc/Rpc";
import * as RpcGroup from "effect/rpc/RpcGroup";
import * as RpcSerialization from "effect/rpc/RpcSerialization";

import { CommandDescriptor, CommandError } from "./command.ts";
import { ExtensionEvent, ExtensionStatus } from "./extension.ts";

export class KernelRpcs extends RpcGroup.make(
  Rpc.make("command.list", { success: Schema.Array(CommandDescriptor) }),
  Rpc.make("command.invoke", {
    payload: { id: Schema.String, input: Schema.Unknown },
    success: Schema.Unknown,
    error: CommandError,
  }),
  Rpc.make("extension.list", { success: Schema.Array(ExtensionStatus) }),
  Rpc.make("extension.watch", { success: ExtensionEvent, stream: true }),
) {}

/** Newline-delimited JSON-RPC 2.0, so a client needs no Effect to speak it. */
export const serialization = RpcSerialization.layerNdJsonRpc();
