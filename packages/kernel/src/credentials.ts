import type { Caller } from "@unblock/contracts/caller";
import type { ExtensionId, ExtensionManifest } from "@unblock/contracts/extension";
import { Credentials as Sdk } from "@unblock/sdk";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Exit from "effect/Exit";
import * as HttpServer from "effect/http/HttpServer";
import * as Layer from "effect/Layer";
import * as SocketServer from "effect/socket/SocketServer";

type Bearer = Caller | Effect.Effect<Caller, unknown>;

interface Issued {
  readonly secret: Uint8Array;
  readonly bearer: Bearer;
  readonly revoked: Deferred.Deferred<void>;
}

const encoder = new TextEncoder();

/** Whether two secrets are equal, taking the same time wherever they differ. */
export const sameSecret = (a: Uint8Array, b: Uint8Array) => {
  if (a.length !== b.length) return false;
  let difference = 0;
  for (let index = 0; index < a.length; index++) difference |= a[index]! ^ b[index]!;
  return difference === 0;
};

const newToken = () => Base64Url.encode(crypto.getRandomValues(new Uint8Array(32)));

/** The bearer tokens the kernel's HTTP server accepts, each for the caller it was issued to. */
export class Credentials extends Context.Service<
  Credentials,
  {
    readonly url: string;
    readonly issue: Sdk.Credentials["Service"]["issue"];
    /** Who the bearer of `token` is, or undefined when no live credential has it. */
    readonly resolve: (token: string) => Effect.Effect<Caller | undefined>;
    /** Completes once no live credential has `token`, at once when none has it now. */
    readonly revoked: (token: string) => Effect.Effect<void>;
    /** The SDK service one extension gets: it issues only with the `credentials` capability. */
    readonly forExtension: (extension: {
      readonly id: ExtensionId;
      readonly manifest: ExtensionManifest;
    }) => Sdk.Credentials["Service"];
    /** For a trial activation: its tokens are never accepted. */
    readonly forTrial: (extension: {
      readonly id: ExtensionId;
      readonly manifest: ExtensionManifest;
    }) => Sdk.Credentials["Service"];
  }
>()("unblock/kernel/Credentials") {}

const allowed = (
  extension: { readonly id: ExtensionId; readonly manifest: ExtensionManifest },
  issue: Sdk.Credentials["Service"]["issue"],
): Sdk.Credentials["Service"] => ({
  issue: (caller) =>
    extension.manifest.capabilities?.includes("credentials") === true
      ? issue(caller)
      : Effect.fail(new Sdk.CredentialsNotAllowed({ id: extension.id })),
});

export const make = (url: string, socket: string) => {
  const issued = new Set<Issued>();

  const issue: Sdk.Credentials["Service"]["issue"] = (bearer) =>
    Effect.gen(function* () {
      const token = newToken();
      const entry = {
        secret: encoder.encode(token),
        bearer,
        revoked: Deferred.makeUnsafe<void>(),
      };
      const revoke = Effect.sync(() => {
        issued.delete(entry);
        Deferred.doneUnsafe(entry.revoked, Effect.void);
      });
      yield* Effect.acquireRelease(
        Effect.sync(() => void issued.add(entry)),
        () => revoke,
      );
      return { token, url, socket, revoke };
    });

  const find = (token: string) => {
    const given = encoder.encode(token);
    let found: Issued | undefined;
    for (const entry of issued) {
      if (sameSecret(entry.secret, given)) found = entry;
    }
    return found;
  };

  const revoked = (token: string) =>
    Effect.suspend(() => {
      const found = find(token);
      return found === undefined ? Effect.void : Deferred.await(found.revoked);
    });

  const resolve = (token: string) =>
    Effect.suspend(() => {
      const found = find(token);
      if (found === undefined) return Effect.undefined;
      if (!Effect.isEffect(found.bearer)) return Effect.succeed(found.bearer);
      return found.bearer.pipe(
        Effect.exit,
        Effect.map((exit) => (Exit.isSuccess(exit) ? exit.value : undefined)),
      );
    });

  return Credentials.of({
    url,
    issue,
    resolve,
    revoked,
    forExtension: (extension) => allowed(extension, issue),
    forTrial: (extension) =>
      allowed(extension, () =>
        Effect.succeed({ token: newToken(), url, socket, revoke: Effect.void }),
      ),
  });
};

/** Issues tokens for the `/mcp` route of the kernel's HTTP server and for its local socket. */
export const layer = Layer.effect(
  Credentials,
  Effect.map(Effect.all([HttpServer.HttpServer, SocketServer.SocketServer]), ([http, local]) =>
    make(
      `${HttpServer.formatAddress(http.address)}/mcp`,
      local.address._tag === "UnixPathAddress" ? local.address.path : "",
    ),
  ),
);
