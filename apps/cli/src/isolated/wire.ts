import { Caller } from "@unblock/contracts/caller";
import { CommandFailed, CommandInputInvalid } from "@unblock/contracts/command";
import { ExtensionId, ExtensionManifest } from "@unblock/contracts/extension";
import { LocaleCatalogs } from "@unblock/contracts/locale";
import {
  SettingError,
  SettingInvalid,
  SettingLayer,
  SettingsEvent,
  SettingState,
  SettingsUiSnapshot,
} from "@unblock/contracts/setting";
import {
  StreamEnded,
  StreamFailed,
  StreamInputInvalid,
  StreamItem,
} from "@unblock/contracts/stream";
import { Calls, Collection, ExtensionPoint, Secrets, Store } from "@unblock/sdk";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Rpc from "effect/rpc/Rpc";
import * as RpcClient from "effect/rpc/RpcClient";
import * as RpcGroup from "effect/rpc/RpcGroup";
import type { FromClientEncoded, FromServerEncoded } from "effect/rpc/RpcMessage";
import * as RpcSerialization from "effect/rpc/RpcSerialization";
import * as RpcServer from "effect/rpc/RpcServer";
import * as Schema from "effect/Schema";

export class NotActivated extends Schema.TaggedError<NotActivated>()("NotActivated", {
  reason: Schema.String,
}) {}

/** The number an extension's process gives something it contributed, for the kernel to call it by. */
const contribution = Schema.Int;
const after = Schema.optional(Schema.Int);

/** What the kernel asks the process of an isolated extension. */
export const ToExtension = RpcGroup.make(
  Rpc.make("activate", {
    payload: {
      id: ExtensionId,
      manifest: ExtensionManifest,
      locales: LocaleCatalogs,
      root: Schema.String,
      entry: Schema.String,
      data: Schema.String,
      offered: Schema.Record(Schema.String, Schema.String),
    },
    error: NotActivated,
  }),
  Rpc.make("run", {
    payload: { contribution, input: Schema.Unknown, caller: Caller },
    success: Schema.Unknown,
    error: Schema.Union([CommandInputInvalid, CommandFailed]),
  }),
  Rpc.make("subscribe", {
    payload: { contribution, input: Schema.Unknown, after, caller: Caller },
    success: StreamItem,
    error: Schema.Union([StreamInputInvalid, StreamFailed, StreamEnded]),
    stream: true,
  }),
  Rpc.make("normalize", {
    payload: { contribution, value: Schema.Unknown },
    success: Schema.Unknown,
    error: SettingInvalid,
  }),
  Rpc.make("ping"),
  Rpc.make("unload"),
);

const collection = Schema.String;
const key = Schema.String;
const where = Schema.Record(Schema.String, Schema.Union([Schema.String, Schema.Number]));
const setting = { success: SettingState, error: SettingError };
const call = {
  input: Schema.Unknown,
  as: Schema.Struct({
    who: Schema.Literals(["automation", "bot"]),
    for: Schema.optional(Caller),
  }),
};
const callError = Schema.Union([Calls.CallsNotAllowed, Calls.CallFailed]);

/** What the process of an isolated extension may ask the kernel: everything it can reach. */
export const ToKernel = RpcGroup.make(
  Rpc.make("contribute", {
    payload: { contribution, point: Schema.String, descriptor: Schema.Unknown },
    error: ExtensionPoint.ContributionRefused,
  }),
  Rpc.make("withdraw", { payload: { contribution } }),
  Rpc.make("store.declare", {
    payload: { collection, indexes: Schema.Array(Schema.String) },
    error: Store.StoreError,
  }),
  Rpc.make("store.get", {
    payload: { collection, key },
    success: Schema.Unknown,
    error: Store.StoreError,
  }),
  Rpc.make("store.put", {
    payload: { collection, key, version: Schema.Int, document: Schema.Unknown },
    error: Store.StoreError,
  }),
  Rpc.make("store.delete", { payload: { collection, key }, error: Store.StoreError }),
  Rpc.make("store.query", {
    payload: { collection, where },
    success: Schema.Array(Schema.Unknown),
    error: Store.StoreError,
  }),
  Rpc.make("store.watch", {
    payload: { collection, where, after, changesOnly: Schema.optional(Schema.Boolean) },
    success: Schema.Struct({ sequence: Schema.Int, item: Collection.Change(Schema.Unknown) }),
    error: Store.StoreError,
    stream: true,
  }),
  Rpc.make("store.getValue", {
    payload: { key },
    success: Schema.Unknown,
    error: Store.StoreError,
  }),
  Rpc.make("store.setValue", {
    payload: { key, value: Schema.Unknown },
    error: Store.StoreError,
  }),
  Rpc.make("store.deleteValue", { payload: { key }, error: Store.StoreError }),
  Rpc.make("settings.list", { success: Schema.Array(SettingState), error: SettingError }),
  Rpc.make("settings.ui", { success: SettingsUiSnapshot, error: SettingError }),
  Rpc.make("settings.inspect", {
    payload: { id: Schema.String, layer: Schema.optional(SettingLayer) },
    ...setting,
  }),
  Rpc.make("settings.set", {
    payload: { id: Schema.String, value: Schema.Unknown, layer: SettingLayer },
    ...setting,
  }),
  Rpc.make("settings.setEntry", {
    payload: {
      id: Schema.String,
      layer: SettingLayer,
      key,
      value: Schema.optional(Schema.Unknown),
    },
    ...setting,
  }),
  Rpc.make("settings.reset", {
    payload: { id: Schema.String, layer: SettingLayer },
    ...setting,
  }),
  Rpc.make("settings.changes", {
    payload: { after },
    success: Schema.Struct({ sequence: Schema.Int, item: SettingsEvent }),
    error: SettingError,
    stream: true,
  }),
  Rpc.make("settings.read", {
    payload: { id: Schema.String },
    success: Schema.Unknown,
    error: SettingError,
  }),
  Rpc.make("secrets.get", {
    payload: { name: Schema.String },
    success: Schema.UndefinedOr(Schema.String),
    error: Secrets.SecretsUnavailable,
  }),
  Rpc.make("secrets.set", {
    payload: { name: Schema.String, value: Schema.String },
    error: Secrets.SecretsUnavailable,
  }),
  Rpc.make("secrets.remove", {
    payload: { name: Schema.String },
    error: Secrets.SecretsUnavailable,
  }),
  Rpc.make("calls.run", {
    payload: { command: Schema.String, ...call },
    success: Schema.Unknown,
    error: callError,
  }),
  Rpc.make("calls.watch", {
    payload: { stream: Schema.String, ...call },
    success: StreamItem,
    error: callError,
    stream: true,
  }),
  Rpc.make("log", {
    payload: {
      level: Schema.Literals(["debug", "info", "warn", "error"]),
      message: Schema.String,
    },
  }),
);

const requestId = Schema.Union([Schema.String, Schema.Number]);
const Question = Schema.Union([
  Schema.TaggedStruct("Request", {
    id: requestId,
    tag: Schema.String,
    payload: Schema.optional(Schema.Unknown),
    headers: Schema.Array(Schema.Tuple([Schema.String, Schema.String])),
  }),
  Schema.TaggedStruct("Ack", { requestId }),
  Schema.TaggedStruct("Interrupt", { requestId }),
]);
const Answer = Schema.Union([
  Schema.TaggedStruct("Chunk", { requestId, values: Schema.NonEmptyArray(Schema.Unknown) }),
  Schema.TaggedStruct("Exit", { requestId, exit: Schema.Unknown }),
]);
/** One line between the kernel and the process of an isolated extension. */
export const Message = Schema.Union([Question, Answer]);
export type Message = typeof Message.Type;
export const decodeMessage = Schema.decodeUnknownSync(Schema.fromJsonString(Message));

const isAnswer = (message: Message): message is typeof Answer.Type =>
  message._tag === "Chunk" || message._tag === "Exit";

/** Both ends of RPC over one pair of pipes: `receive` takes what arrived, `write` sends. */
export const duplex = Effect.fnUntraced(function* (
  write: (message: FromClientEncoded | FromServerEncoded) => void,
) {
  const { codecFor } = RpcSerialization.ndjson;
  let ask: ((message: FromClientEncoded) => Effect.Effect<void>) | undefined;
  let answer: ((message: FromServerEncoded) => Effect.Effect<void>) | undefined;
  const server = yield* RpcServer.Protocol.make((deliver) =>
    Effect.gen(function* () {
      ask = (message) => deliver(0, message);
      return {
        disconnects: yield* Queue.make<number>(),
        send: (_client, message) => Effect.sync(() => write(message)),
        end: () => Effect.void,
        clientIds: Effect.succeed(new Set([0])),
        initialMessage: Effect.succeed(Option.none()),
        supportsAck: true,
        supportsTransferables: false,
        supportsSpanPropagation: false,
        supportsNotifications: false,
        codecFor,
      };
    }),
  );
  const client = yield* RpcClient.Protocol.make((deliver, clients) =>
    Effect.sync(() => {
      answer = (message) =>
        Effect.forEach(clients, (id) => deliver(id, message), { discard: true });
      return {
        send: (_client, message) => Effect.sync(() => write(message)),
        supportsAck: true,
        supportsTransferables: false,
        codecFor,
      };
    }),
  );
  return {
    server,
    client,
    receive: (message: Message) =>
      (isAnswer(message)
        ? answer?.(message as FromServerEncoded)
        : ask?.(message as FromClientEncoded)) ?? Effect.void,
  };
});

/** The most one line from an extension may hold, in bytes. */
export const LINE_LIMIT = 4 * 1024 * 1024;

/** Cuts what arrives into lines, or returns undefined once a line passes `most` bytes. */
export const lines = (most: number) => {
  let held: Array<Buffer> = [];
  let size = 0;
  return (chunk: Buffer): ReadonlyArray<string> | undefined => {
    const found: Array<string> = [];
    let from = 0;
    for (let end = chunk.indexOf(10); end !== -1; end = chunk.indexOf(10, from)) {
      if (size + end - from > most) return undefined;
      found.push(Buffer.concat([...held, chunk.subarray(from, end)]).toString("utf8"));
      held = [];
      size = 0;
      from = end + 1;
    }
    if (from < chunk.length) {
      held.push(chunk.subarray(from));
      size += chunk.length - from;
    }
    return size > most ? undefined : found;
  };
};

export const FULL_ACCESS =
  "To give it full access, clone its repository and add the folder instead.";
