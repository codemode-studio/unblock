import * as Schema from "effect/Schema";
import * as Rpc from "effect/rpc/Rpc";
import * as RpcGroup from "effect/rpc/RpcGroup";
import * as RpcSerialization from "effect/rpc/RpcSerialization";

import { Caller } from "./caller.ts";
import {
  CommandDescriptor,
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
  ProtocolUnsupported,
  StopRefused,
} from "./kernel.ts";
import { StreamDescriptor, StreamError, StreamItem, StreamSubscription } from "./stream.ts";

const Listing = Schema.Union([Schema.Struct({ caller: Schema.optional(Caller) }), Schema.Void]);

export class KernelRpcs extends RpcGroup.make(
  Rpc.make("kernel.hello", {
    payload: ClientHello,
    success: KernelHello,
    error: Schema.Union([ProtocolUnsupported, LinkGone, CredentialInvalid]),
  }),
  Rpc.make("command.list", {
    payload: Listing,
    success: Schema.Array(CommandDescriptor),
    error: CredentialInvalid,
  }),
  Rpc.make("command.invoke", {
    payload: CommandInvocation,
    success: Schema.Unknown,
    error: Schema.Union([CommandError, ConnectionBusy, CredentialInvalid]),
  }),
  Rpc.make("stream.list", {
    payload: Listing,
    success: Schema.Array(StreamDescriptor),
    error: CredentialInvalid,
  }),
  Rpc.make("stream.subscribe", {
    payload: StreamSubscription,
    success: StreamItem,
    error: Schema.Union([StreamError, ConnectionBusy, CredentialInvalid]),
    stream: true,
  }),
  Rpc.make("extension.list", {
    success: Schema.Array(ExtensionStatus),
    error: Schema.Union([CommandFenced, CredentialInvalid]),
  }),
  Rpc.make("extension.watch", {
    success: ExtensionEvent,
    error: Schema.Union([CommandFenced, ConnectionBusy, CredentialInvalid]),
    stream: true,
  }),
  Rpc.make("kernel.status", {
    success: KernelInfo,
    error: Schema.Union([CommandFenced, CredentialInvalid]),
  }),
  Rpc.make("kernel.stop", {
    payload: KernelStop,
    error: Schema.Union([StopRefused, CredentialInvalid]),
  }),
) {}

/** Newline-delimited JSON-RPC 2.0, so a client needs no Effect to speak it. */
export const serialization = RpcSerialization.layerNdJsonRpc();
