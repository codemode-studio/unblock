import * as NodeNet from "node:net";

import { Command } from "@unblock/sdk";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as EffectStream from "effect/Stream";

export const TunnelId = Schema.String.check(Schema.isMinLength(8), Schema.isMaxLength(64));

/** Bytes one item or write carries, before base64. */
const CHUNK = 48 * 1024;
export const Data = Schema.String.check(Schema.isMaxLength(128 * 1024));
/** What waits for a slow reader before the connection behind it pauses. */
const WAITING_MOST = 1024 * 1024;

export const TunnelItem = Schema.Union([
  Schema.Struct({ type: Schema.Literal("open") }),
  Schema.Struct({ type: Schema.Literal("data"), data: Schema.String }),
  /** The other side finished, or why it could not be reached. */
  Schema.Struct({ type: Schema.Literal("end"), error: Schema.NullOr(Schema.String) }),
]);
export type TunnelItem = typeof TunnelItem.Type;

export interface Tunnels {
  /** Connects to `host` from this machine and streams what it sends until either side ends. */
  readonly open: (input: {
    readonly id: string;
    readonly host: string;
    readonly port: number;
  }) => EffectStream.Stream<
    { readonly sequence: number; readonly item: TunnelItem },
    Command.Failure
  >;
  /** Sends bytes on, and waits while the connection is busy. `end` finishes this side. */
  readonly write: (input: {
    readonly id: string;
    readonly data?: string | undefined;
    readonly end?: boolean | undefined;
  }) => Effect.Effect<void, Command.Failure>;
}

/** Connections a page on another machine makes to what runs on this one, such as a dev server. */
export const make = (): Tunnels => {
  const sockets = new Map<string, NodeNet.Socket>();

  return {
    open: ({ id, host, port }) =>
      EffectStream.unwrap(
        Effect.gen(function* () {
          if (sockets.has(id)) {
            return yield* new Command.Failure({ reason: `Tunnel ${id} is already open.` });
          }
          const queue = yield* Queue.unbounded<TunnelItem>();
          let waiting = 0;
          const socket = NodeNet.connect({ host, port });
          socket.setNoDelay(true);
          sockets.set(id, socket);
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => {
              sockets.delete(id);
              socket.destroy();
            }),
          );
          const say = (item: TunnelItem) => Queue.offerUnsafe(queue, item);
          let over = false;
          const end = (error: string | null) => {
            if (over) return;
            over = true;
            say({ type: "end", error });
          };
          socket.on("connect", () => say({ type: "open" }));
          socket.on("data", (bytes) => {
            for (let at = 0; at < bytes.length; at += CHUNK) {
              const data = bytes.subarray(at, at + CHUNK).toString("base64");
              waiting += data.length;
              say({ type: "data", data });
            }
            if (waiting > WAITING_MOST) socket.pause();
          });
          socket.on("end", () => end(null));
          socket.on("error", (error) => end(error.message));
          socket.on("close", () => end(null));
          let sequence = 0;
          return EffectStream.fromQueue(queue).pipe(
            EffectStream.map((item) => {
              if (item.type === "data") {
                waiting -= item.data.length;
                if (waiting <= WAITING_MOST / 2 && socket.isPaused()) socket.resume();
              }
              return { sequence: ++sequence, item };
            }),
            EffectStream.takeUntil(({ item }) => item.type === "end"),
          );
        }),
      ),
    write: ({ id, data, end }) =>
      Effect.callback<void, Command.Failure>((resume) => {
        const socket = sockets.get(id);
        if (socket === undefined || socket.destroyed) {
          resume(Effect.fail(new Command.Failure({ reason: `Tunnel ${id} is closed.` })));
          return;
        }
        const sent = (error?: Error | null) =>
          resume(error ? Effect.fail(new Command.Failure({ reason: error.message })) : Effect.void);
        if (end) socket.end(data === undefined ? "" : Buffer.from(data, "base64"), () => sent());
        else if (data === undefined) sent();
        else socket.write(Buffer.from(data, "base64"), sent);
      }),
  };
};
