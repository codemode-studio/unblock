// Stand-in for T3 Code's packages/source-control-github/src/server/GitHubAppSignIn.ts at commit ecc3ba72778f1835c1d6df110f4080e387b8f282.
// Unblock signs in to GitHub with the accounts `gh` holds or a saved token, never with an app of its
// own, so there is never an app session to hand over and a sign-in cannot start.

import {
  SourceControlProviderKind,
  SourceControlSignInError,
  type SourceControlSignInPrompt,
} from "@unblock/orchestration-contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

export class GitHubAppSessionError extends Schema.TaggedError<GitHubAppSessionError>()(
  "GitHubAppSessionError",
  { host: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    return `Could not refresh the app sign-in for ${this.host}.`;
  }
}

export class GitHubAppSignIn extends Context.Service<
  GitHubAppSignIn,
  {
    readonly enabled: boolean;
    readonly token: (host: string) => Effect.Effect<Option.Option<string>, GitHubAppSessionError>;
    readonly invalidate: (host: string, rejected: string) => Effect.Effect<void>;
    readonly start: (
      host: string,
    ) => Effect.Effect<SourceControlSignInPrompt, SourceControlSignInError>;
    readonly wait: (host: string) => Effect.Effect<void, SourceControlSignInError>;
    readonly cancel: (host: string) => Effect.Effect<void>;
  }
>()("@unblock/source-control-github/server/GitHubAppSignIn") {}

const unavailable = (host: string) =>
  new SourceControlSignInError({
    provider: SourceControlProviderKind.make("github"),
    host,
    reason: "failed",
    detail: "Unblock signs in to GitHub through gh or a saved token.",
  });

export const layer = Layer.succeed(GitHubAppSignIn, {
  enabled: false,
  token: () => Effect.succeed(Option.none()),
  invalidate: () => Effect.void,
  start: (host) => Effect.fail(unavailable(host)),
  wait: (host) => Effect.fail(unavailable(host)),
  cancel: () => Effect.void,
});
