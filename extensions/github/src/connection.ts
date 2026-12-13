import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import type * as Provider from "@unblock/extension-source-control/provider";
import { VcsProcessSpawnError } from "@unblock/orchestration-contracts";
import * as HostProcess from "@unblock/orchestration-shared/HostProcess";
import { normalizeHost } from "@unblock/source-control-core/server/pullRequestUtils";
import * as SourceControlHost from "@unblock/source-control-core/server/SourceControlHost";
import * as SourceControlRateLimit from "@unblock/source-control-core/server/SourceControlRateLimit";
import * as GitHubAppAccess from "@unblock/source-control-github/server/GitHubAppAccess";
import * as GitHubAppSignIn from "@unblock/source-control-github/server/GitHubAppSignIn";
import * as GitHubIssueTracker from "@unblock/source-control-github/server/GitHubIssueTracker";
import * as GitHubCredentials from "@unblock/source-control-github/server/GitHubCredentials";
import * as GitHubPullRequestApi from "@unblock/source-control-github/server/GitHubPullRequestApi";
import * as GitHubPullRequestProvider from "@unblock/source-control-github/server/GitHubPullRequestProvider";
import * as GitHubQuota from "@unblock/source-control-github/server/GitHubQuota";
import * as GitHubRest from "@unblock/source-control-github/server/GitHubRest";
import * as GitHubSourceControlProvider from "@unblock/source-control-github/server/GitHubSourceControlProvider";
import * as Cache from "effect/Cache";
import * as Digest from "effect/crypto/Digest";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as Exit from "effect/Exit";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";

const PUBLIC_API = "https://api.github.com";
const TOKEN_TTL = Duration.minutes(5);
const MISSING_TTL = Duration.seconds(10);

/** GitHub's own credential service, holding only `account`'s token. */
const credentials = (account: Provider.Account) => {
  const notSignedIn = (host: string) =>
    new GitHubCredentials.GitHubNotSignedInError({ host, account: account.login });
  return Layer.effect(
    GitHubCredentials.GitHubCredentials,
    Effect.gen(function* () {
      const digest = yield* Digest.Digest;
      const fingerprint = (host: string, token: string) =>
        digest.digest(Digest.sha256, new TextEncoder().encode(token)).pipe(
          Effect.map((bytes) => `${host}:${Hex.encode(bytes)}`),
          Effect.orDie,
        );
      const cache = yield* Cache.makeWith(
        () =>
          account.token.pipe(
            Effect.mapError(() => notSignedIn(account.host)),
            Effect.flatMap((token) =>
              Effect.map(
                fingerprint(account.host, Redacted.value(token)),
                (key): GitHubCredentials.GitHubCredential => ({
                  host: account.host,
                  token,
                  source: account.source === "saved" ? "settings" : "gh",
                  account: account.login,
                  fingerprint: key,
                }),
              ),
            ),
          ),
        {
          capacity: 1,
          timeToLive: (exit) => (Exit.isSuccess(exit) ? TOKEN_TTL : MISSING_TTL),
        },
      );
      const get = (rawHost: string) => {
        const host = normalizeHost(rawHost);
        return host === account.host ? Cache.get(cache, host) : Effect.fail(notSignedIn(host));
      };
      return GitHubCredentials.GitHubCredentials.of({
        get,
        saved: () => Effect.succeed(Option.none()),
        fingerprint,
        invalidate: (host) => Cache.invalidate(cache, normalizeHost(host)),
      });
    }),
  );
};

/** Requests to GitHub's public API go to `apiUrl`, which tests point at a fake on 127.0.0.1. */
const http = (apiUrl: string) => {
  const base = apiUrl.replace(/\/+$/, "");
  return Layer.effect(
    HttpClient.HttpClient,
    Effect.map(HttpClient.HttpClient, (client) =>
      base === PUBLIC_API
        ? client
        : HttpClient.mapRequest(client, (request) =>
            request.url === PUBLIC_API || request.url.startsWith(`${PUBLIC_API}/`)
              ? HttpClientRequest.setUrl(request, base + request.url.slice(PUBLIC_API.length))
              : request,
          ),
    ),
  ).pipe(Layer.provide(FetchHttpClient.layer));
};

/** The host's processes, narrowed to Git: nothing GitHub's code runs may start gh or anything else. */
const onlyGit = (host: SourceControlHost.SourceControlHost["Service"]) =>
  SourceControlHost.SourceControlHost.of({
    ...host,
    process: {
      run: (input) =>
        input.command === "git"
          ? host.process.run(input)
          : Effect.fail(
              new VcsProcessSpawnError({
                operation: input.operation,
                command: input.command,
                cwd: input.cwd,
                cause: new Error(`Unblock runs only git for GitHub, not ${input.command}.`),
              }),
            ),
    },
  });

export const connect = (account: Provider.Account, apiUrl: string) =>
  Effect.gen(function* () {
    const host = onlyGit(yield* SourceControlHost.SourceControlHost);
    const services = GitHubPullRequestApi.layer.pipe(
      Layer.provideMerge(GitHubAppAccess.layer),
      Layer.provideMerge(GitHubRest.layer),
      Layer.provideMerge(
        Layer.mergeAll(
          credentials(account),
          GitHubAppSignIn.layer,
          GitHubQuota.layer,
          SourceControlRateLimit.layer,
        ),
      ),
      Layer.provideMerge(http(apiUrl)),
      Layer.provideMerge(NodeCrypto.layer),
      Layer.provideMerge(Layer.succeed(SourceControlHost.SourceControlHost, host)),
    );
    const context = yield* Layer.build(services);
    return yield* Effect.all({
      sourceControl: GitHubSourceControlProvider.make,
      pullRequests: GitHubPullRequestProvider.make,
      issues: GitHubIssueTracker.make,
    }).pipe(Effect.provide(context), Effect.provideService(HostProcess.Environment, {}));
  });
