import { createHash, randomBytes } from "node:crypto";
import { createServer } from "node:http";

import type * as Provider from "@unblock/extension-ssh/provider";
import { Command, type Secrets } from "@unblock/sdk";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

const clientId = "boatapp_wXErVjnkqUrMNdNBzs1lrNdf";
const issuer = "https://boat.dev";
const oauth = issuer + "/api/box/oauth2";
const callback = "/oauth/boat/callback";
const scopes = "sandbox.read ssh sandbox.stop sandbox.resume account.read";
const secret = "refresh";
const failure = (reason: string) => new Command.Failure({ reason });
const expired = () => failure("Boat sign-in expired or was cancelled. Sign in again.");
const invalid = () => failure("Boat couldn’t complete sign-in. Please try again.");
const storage = () =>
  failure("Couldn't access this space’s Boat sign-in. Check the secrets folder.");
const revocationFailed = () =>
  failure("Signed out locally. Revoke Unblock in Boat to remove access there.");
const random = () => randomBytes(32).toString("base64url");

const listen = () =>
  new Promise<{
    flow: string;
    url: string;
    close: () => void;
    code: Promise<string | undefined>;
    redirect: string;
    verifier: string;
  }>((resolve, reject) => {
    const state = random();
    const verifier = random();
    const result = Promise.withResolvers<string | undefined>();
    const server = createServer();
    const timer = setTimeout(close, 300_000);
    function close() {
      clearTimeout(timer);
      result.resolve(undefined);
      server.close();
    }
    server.on("error", () => {
      close();
      reject(failure("Couldn’t open a local port for Boat sign-in."));
    });
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        close();
        reject(expired());
        return;
      }
      const host = "localhost:" + address.port;
      const redirect = "http://" + host + callback;
      const params = new URLSearchParams({
        client_id: clientId,
        response_type: "code",
        redirect_uri: redirect,
        state,
        scope: scopes,
        code_challenge_method: "S256",
        code_challenge: createHash("sha256").update(verifier).digest("base64url"),
      });
      server.on("request", (request, response) => {
        response.setHeader("Content-Type", "text/plain; charset=utf-8");
        response.setHeader("Cache-Control", "no-store");
        response.setHeader("Referrer-Policy", "no-referrer");
        response.setHeader("Connection", "close");
        const url = URL.parse(request.url ?? "", redirect);
        const one = (key: string) =>
          url?.searchParams.getAll(key).length === 1 ? url.searchParams.get(key) : null;
        const code = one("code");
        const error = one("error");
        if (
          request.method !== "GET" ||
          request.headers.host !== host ||
          url?.origin !== "http://" + host ||
          url.pathname !== callback ||
          one("state") !== state ||
          one("iss") !== issuer ||
          !((code && !url.searchParams.has("error")) || (error && !url.searchParams.has("code")))
        ) {
          response.writeHead(400).end("This request does not match your Boat sign-in.");
          return;
        }
        response.end(
          code
            ? "Return to Unblock to finish signing in."
            : "Sign-in cancelled. Return to Unblock.",
        );
        result.resolve(code ?? undefined);
        close();
      });
      resolve({
        flow: random(),
        url: oauth + "/authorize?" + params,
        close,
        code: result.promise,
        redirect,
        verifier,
      });
    });
  });

const Token = Schema.Struct({
  access_token: Schema.NonEmptyString,
  refresh_token: Schema.NonEmptyString,
  expires_in: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  scope: Schema.String,
});

function post(path: string, body: Record<string, string>) {
  return Effect.tryPromise({
    try: (signal) =>
      fetch(oauth + path, {
        method: "POST",
        body: new URLSearchParams(body),
        redirect: "error",
        signal: AbortSignal.any([signal, AbortSignal.timeout(12_000)]),
      }),
    catch: () => failure("Couldn't reach Boat. Check your connection and try again."),
  });
}

const permissions = (scope?: string) => {
  const granted = new Set(scope?.split(" "));
  const canList = granted.has("sandbox.read");
  return {
    signedIn: scope !== undefined,
    canList,
    canConnect: canList && granted.has("ssh"),
    canStop: canList && granted.has("sandbox.stop") && granted.has("account.read"),
    canResume: canList && granted.has("sandbox.resume"),
  };
};

export const make = Effect.fnUntraced(function* (secrets: Secrets.Secrets["Service"]) {
  const lock = yield* Semaphore.make(1);
  const serial = Semaphore.withPermit(lock);
  let pending: Awaited<ReturnType<typeof listen>> | undefined;
  let session: { token: Redacted.Redacted<string>; expires: number; scope: string } | undefined;
  const reset = () => {
    pending?.close();
    pending = undefined;
  };
  yield* Effect.addFinalizer(() => Effect.sync(reset));
  const read = secrets.get(secret).pipe(Effect.mapError(storage));
  const remove = secrets.remove(secret).pipe(Effect.mapError(storage));

  const exchange = Effect.fnUntraced(function* (grant: Record<string, string>) {
    const request = Effect.gen(function* () {
      const response = yield* post("/token", { client_id: clientId, ...grant });
      const json: unknown = yield* Effect.tryPromise({
        try: () => response.json(),
        catch: invalid,
      });
      return { ok: response.ok, json };
    });
    // Boat accepts the same refresh grant for one minute if its reply was lost.
    const { ok, json } = yield* grant.grant_type === "refresh_token"
      ? request.pipe(Effect.retry({ times: 1 }))
      : request;
    if (!ok) {
      if (Schema.is(Schema.Struct({ error: Schema.Literal("invalid_grant") }))(json)) {
        if (grant.grant_type === "refresh_token") yield* remove;
        session = undefined;
        return undefined;
      }
      return yield* invalid();
    }
    const token = yield* Schema.decodeUnknownEffect(Token)(json).pipe(Effect.mapError(invalid));
    yield* secrets.set(secret, token.refresh_token).pipe(Effect.mapError(storage));
    session = {
      token: Redacted.make(token.access_token),
      scope: token.scope,
      expires: (yield* Clock.currentTimeMillis) + token.expires_in * 1000,
    };
    return session;
  });

  const current = Effect.gen(function* () {
    if (session && session.expires > (yield* Clock.currentTimeMillis) + 30_000) return session;
    const saved = yield* read;
    if (!saved) return undefined;
    return yield* exchange({ grant_type: "refresh_token", refresh_token: saved });
  }).pipe(Effect.uninterruptible, serial);

  const signIn = Effect.gen(function* () {
    if (yield* read) return yield* failure("Sign out before switching Boat accounts.");
    reset();
    pending = yield* Effect.tryPromise({
      try: listen,
      catch: () => failure("Couldn’t open a local port for Boat sign-in."),
    });
    return { flow: pending.flow, url: pending.url };
  }).pipe(Effect.uninterruptible, serial);

  const wait = Effect.fnUntraced(function* (id: string) {
    const attempt = pending;
    if (!attempt || attempt.flow !== id) return yield* expired();
    const code = yield* Effect.promise(() => attempt.code);
    return yield* Effect.gen(function* () {
      if (attempt !== pending || !code) return yield* expired();
      reset();
      const signedIn = yield* exchange({
        grant_type: "authorization_code",
        code,
        redirect_uri: attempt.redirect,
        code_verifier: attempt.verifier,
      });
      if (!signedIn) return yield* expired();
    }).pipe(Effect.uninterruptible, serial);
  });
  const cancel = (id: string) =>
    Effect.sync(() => {
      if (pending?.flow === id) reset();
    }).pipe(serial);
  const signOut = Effect.gen(function* () {
    reset();
    const saved = yield* read;
    if (!saved) return;
    yield* remove;
    session = undefined;
    const response = yield* post("/revoke", { token: saved }).pipe(
      Effect.mapError(revocationFailed),
    );
    if (!response.ok) return yield* revocationFailed();
  }).pipe(Effect.uninterruptible, serial);

  const access = Effect.fnUntraced(function* (action: Provider.Permission) {
    const auth = yield* current;
    if (!auth) return yield* expired();
    if (!permissions(auth.scope)[action])
      return yield* failure("Sign in again and allow this action in Boat.");
    return auth.token;
  });

  return {
    account: {
      status: Effect.map(current, (auth) => permissions(auth?.scope)).pipe(
        Effect.catch((error) =>
          Effect.map(read, (saved) => ({
            ...permissions(saved ? "" : undefined),
            error: error.reason,
          })),
        ),
      ),
      signIn,
      wait,
      cancel,
      signOut,
    },
    access,
  };
});
