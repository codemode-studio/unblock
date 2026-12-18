import * as Schema from "effect/Schema";
import * as Rpc from "effect/rpc/Rpc";
import * as RpcGroup from "effect/rpc/RpcGroup";
import * as RpcSerialization from "effect/rpc/RpcSerialization";

import { Caller } from "./caller.ts";
import {
  CommandEntry,
  CommandError,
  CommandFenced,
  CommandInvocation,
  LinkGone,
} from "./command.ts";
import { ExtensionEvent, ExtensionStatus } from "./extension.ts";
import {
  ClientHello,
  ConnectionBusy,
  CredentialInvalid,
  KernelHello,
  KernelInfo,
  KernelStop,
  KernelStopping,
  ProtocolUnsupported,
  StopRefused,
} from "./kernel.ts";
import { StreamEntry, StreamError, StreamItem, StreamSubscription } from "./stream.ts";

export const ListedSchemas = Schema.Literals(["input", "all"]);
export type ListedSchemas = typeof ListedSchemas.Type;

const Listing = Schema.Union([
  Schema.Struct({
    caller: Schema.optional(Caller),
    /**
     * Which JSON Schemas each entry carries: `input` its input's, `all` also
     * a command's output or a stream's item. Without it, none.
     */
    schemas: Schema.optional(ListedSchemas),
  }),
  Schema.Void,
]);

export class KernelRpcs extends RpcGroup.make(
  Rpc.make("kernel.hello", {
    payload: ClientHello,
    success: KernelHello,
    error: Schema.Union([ProtocolUnsupported, LinkGone, CredentialInvalid]),
  }),
  Rpc.make("command.list", {
    payload: Listing,
    success: Schema.Array(CommandEntry),
    error: Schema.Union([CredentialInvalid, ConnectionBusy, KernelStopping]),
  }),
  Rpc.make("command.invoke", {
    payload: CommandInvocation,
    success: Schema.Unknown,
    error: Schema.Union([CommandError, ConnectionBusy, CredentialInvalid, KernelStopping]),
  }),
  Rpc.make("stream.list", {
    payload: Listing,
    success: Schema.Array(StreamEntry),
    error: Schema.Union([CredentialInvalid, ConnectionBusy, KernelStopping]),
  }),
  Rpc.make("stream.subscribe", {
    payload: StreamSubscription,
    success: StreamItem,
    error: Schema.Union([StreamError, ConnectionBusy, CredentialInvalid, KernelStopping]),
    stream: true,
  }),
  Rpc.make("extension.list", {
    success: Schema.Array(ExtensionStatus),
    error: Schema.Union([CommandFenced, LinkGone, CredentialInvalid]),
  }),
  Rpc.make("extension.watch", {
    success: ExtensionEvent,
    error: Schema.Union([CommandFenced, LinkGone, ConnectionBusy, CredentialInvalid]),
    stream: true,
  }),
  Rpc.make("kernel.status", {
    success: KernelInfo,
    error: Schema.Union([LinkGone, CredentialInvalid]),
  }),
  Rpc.make("kernel.stop", {
    payload: KernelStop,
    error: Schema.Union([StopRefused, CredentialInvalid]),
  }),
) {}

/** Newline-delimited JSON-RPC 2.0, so a client needs no Effect to speak it. */
export const serialization = RpcSerialization.layerNdJsonRpc();
