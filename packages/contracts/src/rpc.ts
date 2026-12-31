import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Rpc from "effect/rpc/Rpc";
import * as RpcGroup from "effect/rpc/RpcGroup";
import * as RpcSerialization from "effect/rpc/RpcSerialization";

import { Caller } from "./caller.ts";
import {
  CommandEntry,
  CommandError,
  CommandExposure,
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

const Listing = Schema.Struct({
  caller: Schema.optional(Caller),
  /**
   * Which JSON Schemas each entry carries: `input` its input's, `all` also
   * a command's output or a stream's item. Without it, none.
   */
  schemas: Schema.optional(ListedSchemas),
});

const CommandListing = Schema.Struct({
  ...Listing.fields,
  /**
   * Lists only the commands exposed there, and for the palette only those that
   * do something. A kernel from before it lists them all.
   */
  expose: Schema.optional(CommandExposure),
});

export class KernelRpcs extends RpcGroup.make(
  Rpc.make("kernel.hello", {
    payload: ClientHello,
    success: KernelHello,
    error: Schema.Union([ProtocolUnsupported, LinkGone, CredentialInvalid]),
  }),
  Rpc.make("command.list", {
    payload: Schema.Union([CommandListing, Schema.Void]),
    success: Schema.Array(CommandEntry),
    error: Schema.Union([CredentialInvalid, ConnectionBusy, KernelStopping]),
  }),
  Rpc.make("command.invoke", {
    payload: CommandInvocation,
    success: Schema.Unknown,
    error: Schema.Union([CommandError, ConnectionBusy, CredentialInvalid, KernelStopping]),
  }),
  Rpc.make("stream.list", {
    payload: Schema.Union([Listing, Schema.Void]),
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

const ndJsonRpc = RpcSerialization.ndJsonRpc();
/** The most text held for a line whose end has not come. */
const LINE_LIMIT = 16 * 1024 * 1024;

/**
 * Newline-delimited JSON-RPC 2.0, so a client needs no Effect to speak it.
 * Effect's decoder searches everything it holds again for each piece of a line
 * that arrives, which takes seconds for one of several megabytes, so it gets
 * only whole lines here.
 */
export const serialization = Layer.succeed(RpcSerialization.RpcSerialization, {
  ...ndJsonRpc,
  makeUnsafe: (options) => {
    const parser = ndJsonRpc.makeUnsafe(options);
    const decoder = new TextDecoder();
    let held: Array<string> = [];
    let length = 0;
    return {
      ...parser,
      decode: (data) => {
        const text = typeof data === "string" ? data : decoder.decode(data, { stream: true });
        const end = text.lastIndexOf("\n") + 1;
        if (end === 0 && length + text.length <= LINE_LIMIT) {
          held.push(text);
          length += text.length;
          return [];
        }
        const lines = [...held, end === 0 ? text : text.slice(0, end)].join("");
        held = end === 0 || end === text.length ? [] : [text.slice(end)];
        length = held[0]?.length ?? 0;
        return parser.decode(lines);
      },
    };
  },
});
