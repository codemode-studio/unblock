import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

/** A secret's name: letters, digits, `.`, `_` and `-`, starting with a letter or digit. */
export const SecretName = Schema.String.check(
  Schema.isPattern(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/),
);

export class SecretsUnavailable extends Schema.TaggedError<SecretsUnavailable>()(
  "SecretsUnavailable",
  { reason: Schema.String },
) {
  override get message() {
    return this.reason;
  }
}

/**
 * Values this extension keeps by a name of its own choosing, such as each
 * server's token, where a setting's fixed fields cannot hold them. The kernel
 * keeps each in a file only the user can read, beside the space's other
 * secrets, and no client or other extension ever reads one. Needs the
 * `secrets` capability.
 */
export class Secrets extends Context.Service<
  Secrets,
  {
    readonly get: (name: string) => Effect.Effect<string | undefined, SecretsUnavailable>;
    readonly set: (name: string, value: string) => Effect.Effect<void, SecretsUnavailable>;
    readonly remove: (name: string) => Effect.Effect<void, SecretsUnavailable>;
  }
>()("unblock/sdk/Secrets") {}

/** Whether `text` has one of the secrets this computer keeps for its user in it. */
export type Holds = (text: string) => Effect.Effect<boolean, SecretsUnavailable>;
