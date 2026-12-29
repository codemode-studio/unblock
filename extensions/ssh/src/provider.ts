import { type Command, ExtensionPoint } from "@unblock/sdk";
import type * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export const Resource = Schema.Struct({
  id: Schema.NonEmptyString,
  name: Schema.String,
  canStop: Schema.optional(Schema.Boolean),
  state: Schema.Literals(["running", "stopped", "starting", "stopping", "unavailable"]),
});
export type Resource = typeof Resource.Type & {
  readonly instance?: string | undefined;
  readonly ssh?: Address | undefined;
};

export interface Address {
  readonly host: string;
  readonly port: number;
  readonly user: string;
}

export interface Endpoint extends Address {
  readonly hostKey: string;
  readonly instance?: string;
}

export const Account = Schema.Struct({
  signedIn: Schema.Boolean,
  canList: Schema.Boolean,
  canConnect: Schema.Boolean,
  canStop: Schema.Boolean,
  canResume: Schema.Boolean,
});
export type Permission = Exclude<keyof typeof Account.Type, "signedIn">;

interface Implementation {
  readonly account?: {
    readonly status: Effect.Effect<
      typeof Account.Type & { readonly error?: string },
      Command.Failure
    >;
    readonly signIn: Effect.Effect<{ flow: string; url: string }, Command.Failure>;
    readonly wait: (flow: string) => Effect.Effect<void, Command.Failure>;
    readonly cancel: (flow: string) => Effect.Effect<void, Command.Failure>;
    readonly signOut: Effect.Effect<void, Command.Failure>;
  };
  readonly list: () => Effect.Effect<ReadonlyArray<Resource>, Command.Failure>;
  readonly authorize: (id: string, publicKey: string) => Effect.Effect<Endpoint, Command.Failure>;
  readonly stop?: (id: string) => Effect.Effect<void, Command.Failure>;
  readonly resume?: (id: string) => Effect.Effect<void, Command.Failure>;
}

export const point = ExtensionPoint.make<
  { readonly title: string; readonly icon?: string },
  Implementation
>("ssh/providers");
