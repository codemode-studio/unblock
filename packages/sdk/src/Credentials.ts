import type { Caller } from "@unblock/contracts/caller";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";

/** A bearer token for the kernel's MCP server, and the address to send it to. */
export interface Credential {
  readonly token: string;
  readonly url: string;
  /** The kernel's local socket, where `un` presents the token. */
  readonly socket: string;
  /** Stops the token working before its scope closes. */
  readonly revoke: Effect.Effect<void>;
}

export class CredentialsNotAllowed extends Schema.TaggedError<CredentialsNotAllowed>()(
  "CredentialsNotAllowed",
  { id: Schema.String },
) {
  override get message() {
    return `${this.id} cannot issue credentials. Add "credentials" to the capabilities in its extension.json.`;
  }
}

/**
 * Issues bearer tokens that let another program, such as an agent, call the
 * kernel's commands over MCP as `caller`. A token lives in the kernel's memory
 * until it is revoked or the scope it was issued in closes. Needs the
 * `credentials` capability.
 */
export class Credentials extends Context.Service<
  Credentials,
  {
    /**
     * `caller` is fixed, or an Effect the kernel runs on each request to learn
     * who the bearer is now; a failure refuses that request.
     */
    readonly issue: (
      caller: Caller | Effect.Effect<Caller, unknown>,
    ) => Effect.Effect<Credential, CredentialsNotAllowed, Scope.Scope>;
  }
>()("unblock/sdk/Credentials") {}
