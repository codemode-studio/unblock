// Stand-in for T3 Code's packages/source-control-github/src/server/GitHubAppAccess.ts at commit ecc3ba72778f1835c1d6df110f4080e387b8f282.
// With no app sign-in (see GitHubAppSignIn.ts), every repository is read with the account's own
// credential and no installation covers any.

import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import * as GitHubRequestPolicy from "./GitHubRequestPolicy.ts";
import * as GitHubRest from "./GitHubRest.ts";

export type GitHubAppReach = "covered" | "not-covered" | "signed-out";

export class GitHubAppAccess extends Context.Service<
  GitHubAppAccess,
  {
    readonly reach: (host: string, repository: string) => Effect.Effect<GitHubAppReach>;
    readonly viewer: (host: string) => Effect.Effect<string, GitHubRequestPolicy.GitHubApiError>;
    readonly credentialFor: (
      host: string,
      repository: string,
    ) => Effect.Effect<
      GitHubRequestPolicy.GitHubHeldCredential,
      GitHubRequestPolicy.GitHubApiError
    >;
  }
>()("@unblock/source-control-github/server/GitHubAppAccess") {}

const Viewer = Schema.fromJsonString(Schema.Struct({ login: Schema.String }));

export const layer = Layer.effect(
  GitHubAppAccess,
  Effect.gen(function* () {
    const api = yield* GitHubRest.GitHubRest;
    return GitHubAppAccess.of({
      reach: () => Effect.succeed("signed-out"),
      viewer: (host) =>
        api.rest({ host, operation: "viewer", path: "user" }).pipe(
          Effect.flatMap((response) => Schema.decodeEffect(Viewer)(response.body)),
          Effect.map((viewer) => viewer.login),
          Effect.catchTag("SchemaError", () =>
            Effect.fail(
              new GitHubRequestPolicy.GitHubApiResponseError({
                host,
                operation: "viewer",
                status: 200,
              }),
            ),
          ),
        ),
      credentialFor: (host) => api.credential(host),
    });
  }),
);
