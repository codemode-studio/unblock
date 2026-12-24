import type { KeyId, ListenAddress, ListenFailed } from "@unblock/contracts/machine";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type * as Scope from "effect/Scope";
import type * as Socket from "effect/socket/Socket";

/**
 * The most one line a let-in peer sends may take, newline aside: four times a link's largest
 * command input, and what the kernel may hold for a connection before it has a whole request.
 */
export const REQUEST_LIMIT = 1024 * 1024;

/**
 * One connection a transport has authenticated with TLS and read the opening
 * line of. Nothing in it comes from what the peer said about itself, except
 * `opening`.
 */
export interface RemoteConnection {
  /** The key the peer proved it holds in the TLS handshake. */
  readonly peer: KeyId;
  /** Exporter output of this connection's TLS session, for the pairing phrase. */
  readonly binding: Uint8Array;
  /** Another exporter's output for the same session, which a short code's proof is bound to. */
  readonly session: Uint8Array;
  /** How the connection arrived, said by the transport, such as "direct". */
  readonly route: string;
  /**
   * Where the connection came from, as the transport saw it, such as an IP
   * address. Opaque, and only for limiting how much one place may hold:
   * never for trust, since a tunnel or relay makes everyone one address.
   */
  readonly address: string;
  /** The peer's opening line, without its newline. */
  readonly opening: string;
  /** Writes one line, newline added, before the protocol starts. */
  readonly reply: (line: string) => Effect.Effect<void>;
  /**
   * Writes one line and gives the one that answers it, no longer than an opening. It is the only
   * other line a peer may send before it is let in.
   */
  readonly ask: (line: string) => Effect.Effect<string, "closed">;
  /** Completes when the peer goes away, or sends anything else before it is let in. */
  readonly closed: Effect.Effect<void>;
  /**
   * The stream after the opening. Taking it stops `closed` watching for early bytes. A line past
   * `REQUEST_LIMIT` is never passed on and closes the connection.
   */
  readonly socket: Effect.Effect<Socket.Socket>;
}

/**
 * Accepts remote connections on an address and hands each to `accept`, which
 * owns it until its scope closes. Closing the listener's scope closes every
 * connection it accepted. Each connection's `route` is `options.route`, given
 * the address of this machine it reached, or "direct".
 */
export class RemoteListener extends Context.Service<
  RemoteListener,
  {
    readonly listen: (
      address: ListenAddress,
      accept: (connection: RemoteConnection) => Effect.Effect<void, never, Scope.Scope>,
      options?: { readonly route?: string | ((reached: string) => string) },
    ) => Effect.Effect<{ readonly url: string }, ListenFailed, Scope.Scope>;
  }
>()("unblock/kernel/RemoteListener") {}
