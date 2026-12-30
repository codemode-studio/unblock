import * as NodeCrypto from "node:crypto";
import * as NodeHttp from "node:http";

import type { Command, Secrets } from "@unblock/sdk";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FiberMap from "effect/FiberMap";
import * as FiberSet from "effect/FiberSet";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as Reach from "./reach.ts";
import type * as Runtime from "./runtime.ts";
import * as Servers from "./servers.ts";

/** How long a person has to finish in the browser. */
export const WAIT = Duration.minutes(5);
/** A token this close to its end is renewed before it is sent. */
const EARLY = 30_000;
const CALLBACK = "/callback";

const fail = Servers.fail;
const random = () => NodeCrypto.randomBytes(32).toString("base64url");
const sha256 = (text: string) => NodeCrypto.createHash("sha256").update(text);

const Token = Schema.String.check(Schema.isPattern(/^[\x21-\x7e]{1,16384}$/));
const Scopes = Schema.optional(Schema.Array(Schema.String));

const ResourceMetadata = Schema.Struct({
  resource: Schema.String,
  authorization_servers: Schema.Array(Schema.String).check(Schema.isMinLength(1)),
  scopes_supported: Scopes,
});

const ServiceMetadata = Schema.Struct({
  issuer: Schema.String,
  authorization_endpoint: Schema.String,
  token_endpoint: Schema.String,
  registration_endpoint: Schema.optional(Schema.String),
  revocation_endpoint: Schema.optional(Schema.String),
  code_challenge_methods_supported: Schema.optional(Schema.Array(Schema.String)),
  token_endpoint_auth_methods_supported: Schema.optional(Schema.Array(Schema.String)),
  authorization_response_iss_parameter_supported: Schema.optional(Schema.Boolean),
  scopes_supported: Scopes,
});

const ClientAuth = Schema.Literals(["none", "client_secret_basic", "client_secret_post"]);

const Registered = Schema.Struct({
  client_id: Schema.NonEmptyString,
  client_secret: Schema.optional(Schema.String),
  token_endpoint_auth_method: Schema.optional(ClientAuth),
});

const Issued = Schema.Struct({
  access_token: Token,
  token_type: Schema.String.check(Schema.isPattern(/^bearer$/i)),
  refresh_token: Schema.optional(Token),
  expires_in: Schema.optional(Schema.Number.check(Schema.isGreaterThan(0))),
  scope: Schema.optional(Schema.String),
});

/** What is kept of a sign-in beside its tokens, which have secrets of their own. */
const Grant = Schema.Struct({
  /** The address it was made for, by hash, since the address may be a secret. */
  address: Schema.String,
  resource: Schema.String,
  tokenEndpoint: Schema.String,
  revocationEndpoint: Schema.optional(Schema.String),
  clientId: Schema.String,
  clientAuth: ClientAuth,
  scope: Schema.optional(Schema.String),
  expiresAt: Schema.optional(Schema.Number),
});

const GrantText = Schema.fromJsonString(Grant);
const encodeGrant = Schema.encodeSync(GrantText);
const decodeGrant = Schema.decodeUnknownOption(GrantText);

interface Client {
  readonly id: string;
  readonly auth: typeof ClientAuth.Type;
  readonly secret: string | undefined;
}

interface SignIn {
  readonly grant: typeof Grant.Type;
  readonly access: string;
  readonly refresh: string | undefined;
  readonly clientSecret: string | undefined;
}

const jsonOf = <A>(schema: Schema.Codec<A, unknown>) => {
  const decode = Schema.decodeUnknownOption(Schema.fromJsonString(schema));
  return (answer: Reach.Answer) => Option.getOrUndefined(decode(answer.body));
};
const resourceMetadata = jsonOf(ResourceMetadata);
const serviceMetadata = jsonOf(ServiceMetadata);
const registered = jsonOf(Registered);
const issued = jsonOf(Issued);
const errorOf = jsonOf(Schema.Struct({ error: Schema.String }));

const PART = /([A-Za-z][\w-]*)\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([^\s,"]+))|([A-Za-z][\w-]*)/g;

/** The parameters of the `Bearer` challenge in a `WWW-Authenticate` header, if it has one. */
export const bearerChallenge = (header: string | undefined) => {
  let scheme: string | undefined;
  let found: Map<string, string> | undefined;
  for (const [, name, quoted, plain, word] of (header ?? "").matchAll(PART)) {
    if (word !== undefined) {
      scheme = word.toLowerCase();
      if (scheme === "bearer") found ??= new Map();
    } else if (scheme === "bearer" && name !== undefined && !found?.has(name.toLowerCase())) {
      found?.set(name.toLowerCase(), quoted?.replace(/\\(.)/g, "$1") ?? plain ?? "");
    }
  }
  return found;
};

const withoutSlash = (path: string) => path.replace(/\/$/, "");

/** Whether tokens for `resource` are for the server at `address`: it, or a path it is under. */
const covers = (resource: string, address: URL) => {
  const url = URL.parse(resource);
  return (
    url !== null &&
    url.origin === address.origin &&
    url.hash === "" &&
    `${withoutSlash(address.pathname)}/`.startsWith(`${withoutSlash(url.pathname)}/`)
  );
};

const wellKnown = (at: URL, name: string, path = withoutSlash(at.pathname)) =>
  `${at.origin}/.well-known/${name}${path}`;

const union = (...lists: ReadonlyArray<ReadonlyArray<string> | string | undefined>) => {
  const scopes = lists.flatMap((list) =>
    typeof list === "string" ? list.split(" ") : (list ?? []),
  );
  return [...new Set(scopes.filter(Boolean))].join(" ");
};

type Arrival = { readonly code: string } | { readonly refused: string };

interface Attempt {
  readonly redirect: string;
  readonly state: string;
  readonly verifier: string;
  /** Set before the browser opens, so an answer from another service is refused. */
  expects: { readonly issuer: string; readonly always: boolean };
  readonly arrival: Promise<Arrival>;
  readonly close: () => void;
}

/** Waits on a port of this computer's own for the browser to come back, once. */
const listen = (server: string) =>
  Effect.tryPromise({
    try: () =>
      new Promise<Attempt>((resolve, reject) => {
        const arrival = Promise.withResolvers<Arrival>();
        const listener = NodeHttp.createServer();
        const state = random();
        const close = () => {
          arrival.resolve({ refused: `Signing in to ${server} was cancelled.` });
          listener.close();
          listener.closeIdleConnections();
        };
        listener.on("error", reject);
        listener.listen(0, "127.0.0.1", () => {
          const address = listener.address();
          if (address === null || typeof address === "string") {
            close();
            return reject(new Error("No port."));
          }
          const host = `127.0.0.1:${address.port}`;
          const attempt: Attempt = {
            redirect: `http://${host}${CALLBACK}`,
            state,
            verifier: random(),
            expects: { issuer: "", always: true },
            arrival: arrival.promise,
            close,
          };
          listener.on("request", (request, response) => {
            response.setHeader("Content-Type", "text/plain; charset=utf-8");
            response.setHeader("Cache-Control", "no-store");
            response.setHeader("Referrer-Policy", "no-referrer");
            response.setHeader("Connection", "close");
            const url = URL.parse(request.url ?? "", attempt.redirect);
            const one = (key: string) => {
              const all = url?.searchParams.getAll(key) ?? [];
              return all.length === 1 ? all[0] : undefined;
            };
            const [code, error] = [one("code"), one("error")];
            if (
              request.method !== "GET" ||
              request.headers.host !== host ||
              url?.origin !== `http://${host}` ||
              url.pathname !== CALLBACK ||
              one("state") !== state ||
              (code === undefined) === (error === undefined)
            ) {
              response.writeHead(400).end("This request does not match your sign-in.");
              return;
            }
            const { issuer, always } = attempt.expects;
            if ((always || url.searchParams.has("iss")) && one("iss") !== issuer) {
              response.writeHead(400).end("This answer is not from the service you signed in to.");
              arrival.resolve({
                refused: `Signing in to ${server} was answered by another service than the one it started at, so it was refused.`,
              });
              return close();
            }
            response.end(
              code === undefined
                ? "Sign-in cancelled. Return to Unblock."
                : "Return to Unblock to finish signing in.",
            );
            arrival.resolve(
              code === undefined
                ? { refused: `Signing in to ${server} was refused or cancelled in the browser.` }
                : { code },
            );
            close();
          });
          resolve(attempt);
        });
      }),
    catch: () => fail("Couldn't open a local port for signing in."),
  });

/** How a server's sign-in stands: what a person is offered. */
export const Standing = Schema.Literals(["needed", "signing-in", "signed-in"]);
export type Standing = typeof Standing.Type;

interface State {
  /** The scopes the server asked for when it last refused. */
  readonly scope?: string | undefined;
  readonly needed?: boolean;
  readonly error?: string | undefined;
}

/** Whether a person can sign in to a server: one over HTTP that has no Authorization of its own. */
const signsIn = (server: Servers.Server) =>
  server.url !== undefined && !Object.hasOwn(server.headers ?? {}, "authorization");

const secretNames = (server: string) => ({
  grant: `${server}.oauth`,
  access: `${server}.oauth.access`,
  refresh: `${server}.oauth.refresh`,
  client: `${server}.oauth.client`,
});

const readable = <A>(effect: Effect.Effect<A, Secrets.SecretsUnavailable>) =>
  Effect.mapError(effect, ({ reason }) => fail(reason));

const hashOf = (address: string) => sha256(address).digest("hex");

const clientOf = ({ grant, clientSecret }: SignIn) => ({
  id: grant.clientId,
  auth: grant.clientAuth,
  secret: clientSecret,
});

const unreachable = (server: string) => (error: Reach.Unreachable) =>
  fail(`${server} could not be signed in to. ${error.reason}`);

const needsSignIn = (server: string) =>
  fail(
    `${server} needs a person to sign in, in Settings under Tools & MCP or with mcp-servers.signIn.`,
  );

/** Where a service told of a sign-in's end may be: as near as its own token endpoint was. */
const nearOf = ({ grant }: SignIn) =>
  Effect.orElseSucceed(Reach.placeOfServer(new URL(grant.resource)), () => "public" as const);

export const make = Effect.fnUntraced(function* (options: {
  readonly store: Servers.ServerStore;
  readonly secrets: Secrets.Secrets["Service"];
  /** Ends the server's sessions, which are signed in as before. */
  readonly restart: (server: string) => Effect.Effect<void>;
  /** After what `standing` or `problem` answers changed. */
  readonly moved: Effect.Effect<void>;
}) {
  const { store, moved } = options;
  const states = new Map<string, State>();
  const attempts = new Map<string, Attempt>();
  const locks = new Map<string, Semaphore.Semaphore>();
  /** Every token used since the kernel started, to keep out of what a server says. */
  const seen = new Map<string, Set<string>>();
  const waiting = yield* FiberMap.make<string>();
  const background = yield* FiberSet.make();
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      for (const { close } of attempts.values()) close();
    }),
  );

  const locked = (server: string) => {
    const lock = locks.get(server) ?? Semaphore.makeUnsafe(1);
    locks.set(server, lock);
    return lock.withPermit;
  };
  const note = (server: string, state: State) => {
    states.set(server, { ...states.get(server), ...state });
    return moved;
  };
  const read = Effect.fnUntraced(function* (server: string) {
    const names = secretNames(server);
    const text = yield* readable(options.secrets.get(names.grant));
    const grant = Option.getOrUndefined(decodeGrant(text));
    const access = yield* readable(options.secrets.get(names.access));
    if (grant === undefined || access === undefined) return undefined;
    const refresh = yield* readable(options.secrets.get(names.refresh));
    const clientSecret = yield* readable(options.secrets.get(names.client));
    remember(server, access, refresh, clientSecret);
    return { grant, access, refresh, clientSecret } satisfies SignIn;
  });

  const remember = (server: string, ...values: ReadonlyArray<string | undefined>) => {
    const known = seen.get(server) ?? new Set();
    for (const value of values) if (value !== undefined) known.add(value);
    seen.set(server, known);
  };

  const keep = (name: string, value: string | undefined) =>
    readable(value === undefined ? options.secrets.remove(name) : options.secrets.set(name, value));

  /** The refresh token is written first: after a crash, an old access token only renews again. */
  const write = Effect.fnUntraced(function* (server: string, signIn: SignIn) {
    const names = secretNames(server);
    remember(server, signIn.access, signIn.refresh, signIn.clientSecret);
    yield* keep(names.refresh, signIn.refresh);
    yield* keep(names.client, signIn.clientSecret);
    yield* keep(names.access, signIn.access);
    yield* keep(names.grant, encodeGrant(signIn.grant));
  });

  const drop = (server: string) =>
    Effect.forEach(Object.values(secretNames(server)), (name) => keep(name, undefined), {
      discard: true,
    });

  const addressOf = (server: Servers.Server) =>
    server.url === undefined
      ? Effect.undefined
      : Effect.map(store.address(server, server.url), ({ url }) => url);

  const post = Effect.fnUntraced(function* (
    endpoint: string,
    near: Reach.Place,
    client: Client,
    body: Readonly<Record<string, string>>,
  ) {
    const form = new URLSearchParams(body);
    const headers: Record<string, string> = { "content-type": "application/x-www-form-urlencoded" };
    if (client.auth === "client_secret_basic" && client.secret !== undefined) {
      const pair = [client.id, client.secret].map(encodeURIComponent).join(":");
      headers.authorization = `Basic ${Buffer.from(pair).toString("base64")}`;
    } else {
      form.set("client_id", client.id);
      if (client.secret !== undefined) form.set("client_secret", client.secret);
    }
    const url = yield* Reach.given(endpoint, near);
    return yield* Reach.ask(url, near, { method: "POST", headers, body: form.toString() });
  });

  /** Trades the refresh token for new ones. A sign-in the service has ended is forgotten. */
  const renew = Effect.fnUntraced(function* (server: string, address: string, signIn: SignIn) {
    const { grant, refresh } = signIn;
    const ended = Effect.gen(function* () {
      yield* drop(server);
      yield* note(server, { needed: true });
      return yield* needsSignIn(server);
    });
    if (refresh === undefined) return yield* ended;
    const unanswered = (reason: string) =>
      fail(`${server}'s sign-in could not be renewed. ${reason} Try again.`);
    const near = yield* Effect.mapError(Reach.placeOfServer(new URL(address)), ({ reason }) =>
      unanswered(reason),
    );
    const answer = yield* post(grant.tokenEndpoint, near, clientOf(signIn), {
      grant_type: "refresh_token",
      refresh_token: refresh,
      resource: grant.resource,
    }).pipe(Effect.mapError(({ reason }) => unanswered(reason)));
    const tokens = answer.status === 200 ? issued(answer) : undefined;
    if (tokens === undefined) {
      const code = errorOf(answer)?.error ?? "";
      if (["invalid_grant", "invalid_client", "unauthorized_client"].includes(code)) {
        return yield* ended;
      }
      return yield* unanswered(`Its service answered with HTTP status ${answer.status}.`);
    }
    const now = yield* Clock.currentTimeMillis;
    yield* write(server, {
      ...signIn,
      access: tokens.access_token,
      refresh: tokens.refresh_token ?? refresh,
      grant: {
        ...grant,
        scope: tokens.scope ?? grant.scope,
        expiresAt: tokens.expires_in === undefined ? undefined : now + tokens.expires_in * 1000,
      },
    });
    return tokens.access_token;
  }, Effect.uninterruptible);

  /** Signs a server's requests, made for the address it had then. */
  const authorization = (
    server: Servers.Server,
    address: string,
  ): Runtime.Authorization | undefined => {
    if (!signsIn(server)) return undefined;
    const name = server.name;
    const mine = Effect.map(read(name), (found) =>
      found?.grant.address === hashOf(address) ? found : undefined,
    );
    return {
      token: Effect.gen(function* () {
        const signIn = yield* mine;
        if (signIn === undefined) return undefined;
        const { expiresAt } = signIn.grant;
        return expiresAt === undefined || expiresAt > (yield* Clock.currentTimeMillis) + EARLY
          ? signIn.access
          : yield* renew(name, address, signIn);
      }).pipe(locked(name)),
      refused: ({ status, challenge, sent, isRetry }) =>
        Effect.gen(function* () {
          const asked = bearerChallenge(challenge);
          const scope = asked?.get("scope");
          if (status === 403) {
            if (asked?.get("error") !== "insufficient_scope") return undefined;
            yield* note(name, { needed: true, scope });
            return yield* fail(
              `${name} needs more access than it was given. A person can sign in to it again, in Settings under Tools & MCP or with mcp-servers.signIn.`,
            );
          }
          const signIn = yield* mine;
          if (signIn !== undefined && !isRetry) {
            return signIn.access === sent ? yield* renew(name, address, signIn) : signIn.access;
          }
          if (signIn !== undefined) yield* drop(name);
          const hasSecretHeader = Object.values(server.headers ?? {}).some(
            (value) => typeof value !== "string",
          );
          // One that has a secret header and offers no sign-in refused that header.
          if (asked === undefined && hasSecretHeader) return undefined;
          yield* note(name, { needed: true, scope });
          return yield* needsSignIn(name);
        }).pipe(locked(name)),
    };
  };

  /** Asks the server for something without signing in, to read how it says to. */
  const challenged = Effect.fnUntraced(function* (
    server: Servers.Server,
    at: URL,
    near: Reach.Place,
  ) {
    const { headers } = yield* store.headersToSend(server);
    const answer = yield* Reach.ask(at, near, {
      method: "POST",
      headers: {
        ...headers,
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
    }).pipe(Effect.mapError(unreachable(server.name)));
    return answer.status === 401 ? bearerChallenge(answer.headers["www-authenticate"]) : undefined;
  });

  const resourceOf = Effect.fnUntraced(function* (
    server: string,
    at: URL,
    near: Reach.Place,
    named: string | undefined,
  ) {
    const places =
      named !== undefined
        ? [named]
        : [
            ...new Set([
              wellKnown(at, "oauth-protected-resource"),
              wellKnown(at, "oauth-protected-resource", ""),
            ]),
          ];
    for (const place of places) {
      const url = yield* Effect.mapError(Reach.given(place, near), unreachable(server));
      const answer = yield* Effect.mapError(Reach.ask(url, near), unreachable(server));
      const found = answer.status === 200 ? resourceMetadata(answer) : undefined;
      if (found === undefined) continue;
      if (!covers(found.resource, at)) {
        return yield* fail(
          `${server} says its sign-in is for another address, so it was not started.`,
        );
      }
      return found;
    }
    return yield* fail(
      `${server} doesn't say where to sign in. If it takes a token, a person can send it as a secret header with mcp-servers.set.`,
    );
  });

  const serviceOf = Effect.fnUntraced(function* (
    server: string,
    issuer: string,
    near: Reach.Place,
  ) {
    const at = yield* Effect.mapError(Reach.given(issuer, near), unreachable(server));
    const path = withoutSlash(at.pathname);
    const places = [
      wellKnown(at, "oauth-authorization-server"),
      wellKnown(at, "openid-configuration"),
      ...(path === "" ? [] : [`${at.origin}${path}/.well-known/openid-configuration`]),
    ];
    for (const place of places) {
      const answer = yield* Effect.mapError(Reach.ask(new URL(place), near), unreachable(server));
      const found = answer.status === 200 ? serviceMetadata(answer) : undefined;
      if (found === undefined) continue;
      if (found.issuer !== issuer) {
        return yield* fail(
          `${at.host}, where ${server} signs in, says it is another service, so it was not used.`,
        );
      }
      if (found.code_challenge_methods_supported?.includes("S256") !== true) {
        return yield* fail(
          `${at.host}, where ${server} signs in, doesn't support PKCE with S256, so it was not used.`,
        );
      }
      return found;
    }
    return yield* fail(`${at.host}, where ${server} signs in, doesn't say how to.`);
  });

  /** The client a person named for this server, or one registered for this attempt alone. */
  const clientFor = Effect.fnUntraced(function* (
    server: Servers.Server,
    service: typeof ServiceMetadata.Type,
    near: Reach.Place,
    redirect: string,
  ): Effect.fn.Return<Client, Command.Failure> {
    const named = server.client;
    if (named !== undefined) {
      if (named.issuer !== undefined && named.issuer !== service.issuer) {
        return yield* fail(
          `${server.name} now signs in at another service than its client ID is for. A person can change its client in Settings under Tools & MCP.`,
        );
      }
      const secret = yield* store.clientSecret(server);
      remember(server.name, secret);
      const takes = service.token_endpoint_auth_methods_supported;
      const isPosted =
        takes?.includes("client_secret_post") && !takes.includes("client_secret_basic");
      const auth = isPosted ? "client_secret_post" : "client_secret_basic";
      return { id: named.id, auth: secret === undefined ? "none" : auth, secret };
    }
    if (service.registration_endpoint === undefined) {
      return yield* fail(
        `${server.name} signs in only apps registered with it. A person can register Unblock there and give its client ID in Settings under Tools & MCP.`,
      );
    }
    const offered = service.token_endpoint_auth_methods_supported;
    const method =
      offered === undefined ? "none" : ClientAuth.literals.find((each) => offered.includes(each));
    if (method === undefined) {
      return yield* fail(
        `${server.name}'s sign-in service takes no way of proving who asks that Unblock has.`,
      );
    }
    const url = yield* Effect.mapError(
      Reach.given(service.registration_endpoint, near),
      unreachable(server.name),
    );
    const answer = yield* Reach.ask(url, near, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        client_name: "Unblock",
        redirect_uris: [redirect],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        application_type: "native",
        token_endpoint_auth_method: method,
      }),
    }).pipe(Effect.mapError(unreachable(server.name)));
    const client = answer.status === 201 || answer.status === 200 ? registered(answer) : undefined;
    if (client === undefined) {
      return yield* fail(
        `${server.name}'s sign-in service didn't register Unblock (HTTP status ${answer.status}). A person can register it there and give its client ID in Settings under Tools & MCP.`,
      );
    }
    const chosen = client.token_endpoint_auth_method ?? method;
    const secret = chosen === "none" ? undefined : client.client_secret;
    remember(server.name, secret);
    return { id: client.client_id, auth: secret === undefined ? "none" : chosen, secret };
  });

  const stopAttempt = (server: string) =>
    Effect.suspend(() => {
      attempts.get(server)?.close();
      attempts.delete(server);
      return FiberMap.remove(waiting, server);
    });

  /** Tells the service a sign-in is over. What it answers changes nothing here. */
  const revoke = Effect.fnUntraced(function* (signIn: SignIn, near: Reach.Place) {
    const endpoint = signIn.grant.revocationEndpoint;
    if (endpoint === undefined) return "unsupported" as const;
    const tokens = [
      ...(signIn.refresh === undefined ? [] : [["refresh_token", signIn.refresh] as const]),
      ["access_token", signIn.access] as const,
    ];
    const answers = yield* Effect.forEach(tokens, ([hint, token]) =>
      post(endpoint, near, clientOf(signIn), { token, token_type_hint: hint }).pipe(
        Effect.map(({ status }) => status === 200),
        Effect.orElseSucceed(() => false),
      ),
    );
    return answers.every(Boolean) ? ("revoked" as const) : ("failed" as const);
  });

  const revokeLater = (signIn: SignIn) =>
    nearOf(signIn).pipe(
      Effect.flatMap((near) => revoke(signIn, near)),
      FiberSet.run(background),
      Effect.asVoid,
    );

  const signIn = Effect.fnUntraced(function* (server: Servers.Server) {
    const name = server.name;
    const address = yield* addressOf(server);
    if (address === undefined) {
      return yield* fail(`${name} is a program, which takes its credentials as variables.`);
    }
    if (!signsIn(server)) {
      return yield* fail(
        `${name} is sent an Authorization header of its own. A person can remove it with mcp-servers.set to sign in instead.`,
      );
    }
    yield* stopAttempt(name);
    const at = new URL(address);
    const near = yield* Effect.mapError(Reach.placeOfServer(at), unreachable(name));
    const challenge = yield* challenged(server, at, near);
    const resource = yield* resourceOf(name, at, near, challenge?.get("resource_metadata"));
    const [issuer = ""] = resource.authorization_servers;
    const service = yield* serviceOf(name, issuer, near);
    const page = yield* Effect.mapError(
      Reach.opened(service.authorization_endpoint, near),
      unreachable(name),
    );
    yield* Effect.mapError(Reach.given(service.token_endpoint, near), unreachable(name));
    const before = yield* read(name);
    const known = states.get(name)?.scope;
    const scope = union(
      before?.grant.scope,
      known,
      challenge?.get("scope") ?? (known === undefined ? resource.scopes_supported : undefined),
      service.scopes_supported?.includes("offline_access") === true ? "offline_access" : undefined,
    );

    const attempt = yield* listen(name);
    return yield* Effect.gen(function* () {
      attempt.expects = {
        issuer,
        always: service.authorization_response_iss_parameter_supported === true,
      };
      const client = yield* clientFor(server, service, near, attempt.redirect);
      const asked = {
        response_type: "code",
        client_id: client.id,
        redirect_uri: attempt.redirect,
        state: attempt.state,
        code_challenge: sha256(attempt.verifier).digest("base64url"),
        code_challenge_method: "S256",
        resource: resource.resource,
        ...(scope === "" ? {} : { scope }),
        ...(scope.split(" ").includes("offline_access") ? { prompt: "consent" } : {}),
      };
      for (const [key, value] of Object.entries(asked)) page.searchParams.set(key, value);

      const redeem = Effect.fnUntraced(function* (code: string) {
        const current = yield* store.get(name);
        if ((yield* addressOf(current)) !== address || !signsIn(current)) {
          return yield* fail(`${name} changed while you were signing in. Sign in again.`);
        }
        const answer = yield* post(service.token_endpoint, near, client, {
          grant_type: "authorization_code",
          code,
          redirect_uri: attempt.redirect,
          code_verifier: attempt.verifier,
          resource: resource.resource,
        }).pipe(Effect.mapError(unreachable(name)));
        const tokens = answer.status === 200 ? issued(answer) : undefined;
        if (tokens === undefined) {
          return yield* fail(
            `${name}'s sign-in service didn't finish signing in (HTTP status ${answer.status}). Sign in again.`,
          );
        }
        const now = yield* Clock.currentTimeMillis;
        const replaced = yield* read(name);
        yield* drop(name);
        yield* write(name, {
          access: tokens.access_token,
          refresh: tokens.refresh_token,
          clientSecret: client.secret,
          grant: {
            address: hashOf(address),
            resource: resource.resource,
            tokenEndpoint: service.token_endpoint,
            revocationEndpoint: service.revocation_endpoint,
            clientId: client.id,
            clientAuth: client.auth,
            scope: tokens.scope ?? (scope === "" ? undefined : scope),
            expiresAt: tokens.expires_in === undefined ? undefined : now + tokens.expires_in * 1000,
          },
        });
        if (replaced !== undefined) yield* revokeLater(replaced);
        if (current.client !== undefined && current.client.issuer === undefined) {
          yield* store.bindClient(name, issuer);
        }
      });

      const finish = Effect.promise(() => attempt.arrival).pipe(
        Effect.timeoutOrElse({
          duration: WAIT,
          orElse: () =>
            Effect.succeed<Arrival>({
              refused: `Nobody finished signing in to ${name} within ${Duration.toMinutes(WAIT)} minutes.`,
            }),
        }),
        Effect.flatMap((arrived) =>
          "refused" in arrived
            ? Effect.fail(fail(arrived.refused))
            : redeem(arrived.code).pipe(Effect.uninterruptible, locked(name)),
        ),
        Effect.matchEffect({
          onSuccess: () => {
            attempts.delete(name);
            states.delete(name);
            return Effect.andThen(options.restart(name), moved);
          },
          onFailure: ({ reason }) => {
            attempts.delete(name);
            return note(name, { error: reason });
          },
        }),
        Effect.ensuring(Effect.sync(attempt.close)),
      );
      // Another attempt may have started while this one was asking.
      yield* stopAttempt(name);
      attempts.set(name, attempt);
      yield* note(name, { error: undefined });
      yield* FiberMap.run(waiting, name, finish);
      return page.href;
    }).pipe(Effect.onError(() => Effect.sync(attempt.close)));
  });

  const signOut = Effect.fnUntraced(function* (name: string) {
    yield* stopAttempt(name);
    // Sessions end while they are still signed in, and once more for one that started since.
    yield* options.restart(name);
    const signedIn = yield* Effect.tap(read(name), (found) =>
      found === undefined ? Effect.void : drop(name),
    ).pipe(Effect.uninterruptible, locked(name));
    yield* options.restart(name);
    if (signedIn === undefined) return "unsupported" as const;
    yield* note(name, { needed: true, error: undefined });
    return yield* Effect.flatMap(nearOf(signedIn), (near) => revoke(signedIn, near));
  });

  return {
    authorization,
    /** Every token of a server since the kernel started, to keep out of what it says. */
    issued: (name: string) => [...(seen.get(name) ?? [])],
    signIn: (server: Servers.Server): Effect.Effect<string, Command.Failure> => signIn(server),
    signOut,
    cancel: (name: string) => Effect.andThen(stopAttempt(name), moved),
    /** After a server was saved: a sign-in made for another address, or that it no longer uses, ends. */
    settle: Effect.fnUntraced(function* (server: Servers.Server) {
      yield* stopAttempt(server.name);
      states.delete(server.name);
      const found = yield* read(server.name);
      if (found === undefined) return;
      const address = yield* Effect.orElseSucceed(addressOf(server), () => undefined);
      if (signsIn(server) && address !== undefined && found.grant.address === hashOf(address))
        return;
      yield* drop(server.name);
      yield* revokeLater(found);
    }),
    /** Before a server is removed. */
    forget: Effect.fnUntraced(function* (name: string) {
      yield* stopAttempt(name);
      states.delete(name);
      const found = yield* read(name);
      yield* drop(name);
      if (found !== undefined) yield* revokeLater(found);
    }),
    standing: Effect.fnUntraced(function* (
      server: Servers.Server,
    ): Effect.fn.Return<Standing | undefined, Command.Failure> {
      if (attempts.has(server.name)) return "signing-in";
      if (!signsIn(server)) return undefined;
      if (states.get(server.name)?.needed === true) return "needed";
      return (yield* read(server.name)) === undefined ? undefined : "signed-in";
    }),
    /** Why the last sign-in ended without one. */
    problem: (name: string) => states.get(name)?.error,
  };
});

export type OAuth = Effect.Success<ReturnType<typeof make>>;
