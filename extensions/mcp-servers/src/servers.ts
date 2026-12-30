import { seemsSecret } from "@unblock/extension-sync/secrets";
import type * as Workspaces from "@unblock/extension-threads/workspaces";
import { Collection, Command, Secrets, Store } from "@unblock/sdk";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

export const MAX_SERVERS = 50;

export const ServerName = Schema.String.check(
  Schema.isPattern(/^[a-z][a-z0-9_-]{0,47}$/, {
    message:
      "a server's name is up to 48 lowercase letters, digits, - and _, starting with a letter",
  }),
);

const variableNameProblem = (name: string) =>
  name.length > 64
    ? `a variable's name is at most 64 characters, and ${name.slice(0, 16)}… is longer`
    : /^[A-Za-z_][A-Za-z0-9_]*$/.test(name)
      ? undefined
      : `a variable's name is letters, digits and _, not starting with a digit, and ${name.slice(0, 64)} is not`;

export const variablesProblem = (names: ReadonlyArray<string>) =>
  names.length > 64
    ? "a server takes at most 64 variables"
    : names.map(variableNameProblem).find((problem) => problem !== undefined);

/** `stored` in place of a secret's value keeps the one saved. */
export const STORED = "stored";

const Variables = <Value extends Schema.Top>(value: Value) =>
  Schema.Record(Schema.String, value).check(
    Schema.makeFilter((variables) => variablesProblem(Object.keys(variables)) ?? true),
  );

const Text = Schema.String.check(Schema.isMaxLength(16_384));

export const VariableInput = Schema.Union([
  Schema.Struct({ value: Text }),
  Schema.Struct({ secret: Text }),
]);

export const Transport = {
  command: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1024)),
  args: Schema.Array(Schema.String.check(Schema.isMaxLength(4096))).check(Schema.isMaxLength(64)),
};

export const Url = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(2048));

const headerNameProblem = (name: string) =>
  /^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(name)
    ? UNSENDABLE_HEADERS.has(name.toLowerCase())
      ? `${name} is a header an MCP server is not sent: the client sets it or fetch refuses it`
      : undefined
    : `a header's name is up to 64 letters, digits, - and _, starting with a letter, and ${name.slice(0, 64)} is not`;

export const headersProblem = (names: ReadonlyArray<string>) =>
  names.length > 32
    ? "a server takes at most 32 headers"
    : new Set(names.map((name) => name.toLowerCase())).size !== names.length
      ? "each header is named once, whatever its case"
      : names.map(headerNameProblem).find((problem) => problem !== undefined);

const headerValueProblem = (name: string, value: string) =>
  /^[\t\x20-\x7e\x80-\xff]*$/.test(value)
    ? undefined
    : `${name}'s value holds a character a header cannot carry`;

export const isSendable = (header: string) => !UNSENDABLE_HEADERS.has(header.toLowerCase());

const UNSENDABLE_HEADERS = new Set([
  "accept",
  "content-type",
  "content-length",
  "host",
  "connection",
  "mcp-session-id",
  "mcp-protocol-version",
  "upgrade",
  "transfer-encoding",
  "keep-alive",
  "te",
  "expect",
  "trailer",
]);

const VALUE_MOST = 8192;
const HeaderValue = Schema.String.check(Schema.isMaxLength(VALUE_MOST));

export const HeaderInput = Schema.Union([HeaderValue, Schema.Struct({ secret: HeaderValue })]);

const Headers = Schema.Record(Schema.String, HeaderInput).check(
  Schema.makeFilter((headers) => {
    const entries = Object.entries(headers);
    const problems = entries.map(([name, value]) =>
      headerValueProblem(name, typeof value === "string" ? value : value.secret),
    );
    return headersProblem(Object.keys(headers)) ?? problems.find(Boolean) ?? true;
  }),
);

/** A client ID a person got by registering Unblock where an HTTP server signs in. It is no secret. */
const ClientId = Schema.String.check(Schema.isPattern(/^[\x21-\x7e]{1,2048}$/));

const ClientSecret = Schema.String.check(Schema.isPattern(/^[\x20-\x7e]{1,2048}$/));

/** The tools a thread below the auto access mode may run, as the person chose them. */
const ReadOnlyTools = Schema.Array(Schema.String.check(Schema.isMaxLength(128))).check(
  Schema.isMaxLength(500),
);

export const ServerInput = Schema.Struct({
  name: ServerName,
  command: Schema.optional(Transport.command),
  args: Schema.optional(Transport.args),
  env: Schema.optional(Variables(VariableInput)),
  url: Schema.optional(Schema.Union([Url, Schema.Struct({ secret: Url })])),
  headers: Schema.optional(Headers),
  clientId: Schema.optional(ClientId),
  clientSecret: Schema.optional(Schema.Struct({ secret: ClientSecret })),
  readOnlyTools: Schema.optional(ReadOnlyTools),
  /** Offered to every thread unless a project or thread says otherwise. */
  enabled: Schema.optional(Schema.Boolean),
});

const StoredVariable = Schema.Union([
  Schema.Struct({ value: Text }),
  Schema.Struct({ secret: Schema.Literal(STORED) }),
]);

const StoredHeader = Schema.Union([
  Schema.String,
  Schema.Struct({ secret: Schema.Literal(STORED) }),
]);

export const Server = Schema.Struct({
  name: ServerName,
  command: Schema.optional(Transport.command),
  args: Transport.args,
  env: Variables(StoredVariable),
  url: Schema.optional(
    Schema.Union([Url, Schema.Struct({ secret: Schema.Literal(STORED), origin: Schema.String })]),
  ),
  headers: Schema.optional(Schema.Record(Schema.String, StoredHeader)),
  /** The client it signs in as, and the service that is for once it did. */
  client: Schema.optional(
    Schema.Struct({
      id: ClientId,
      issuer: Schema.optional(Schema.String),
      secret: Schema.optional(Schema.Literal(STORED)),
    }),
  ),
  readOnlyTools: ReadOnlyTools,
  enabled: Schema.Boolean,
  /** Each project's own switch, by project id. */
  projects: Schema.Record(Schema.String, Schema.Boolean),
});
export type Server = typeof Server.Type;

export const kindOf = (server: Server) =>
  server.url !== undefined
    ? { kind: "http" as const, url: server.url }
    : server.command !== undefined
      ? { kind: "program" as const, command: server.command }
      : undefined;

export const ThreadSwitches = Schema.Struct({
  threadId: Schema.String,
  servers: Schema.Record(Schema.String, Schema.Boolean),
});

export const Servers = Collection.make("servers", { schema: Server, key: "name" });
export const Threads = Collection.make("threads", { schema: ThreadSwitches, key: "threadId" });

export const fail = (reason: string) => new Command.Failure({ reason });

/** A server's failure whose `problem` stands alone where a person can already do as `advice` says. */
export class AdvisedFailure extends Command.Failure {
  readonly problem: string;
  constructor(problem: string, advice: string) {
    super({ reason: `${problem} ${advice}` });
    this.problem = problem;
  }
}

/** `text` with each of a server's secret values replaced, so what the server says never carries one. */
export const scrub = (text: string, secrets: ReadonlyArray<string>) =>
  secrets.reduce((current, secret) => current.replaceAll(secret, "[secret]"), text);

/** `value` with every string it holds scrubbed, its objects' keys among them. */
export const scrubAll = (value: unknown, secrets: ReadonlyArray<string>): unknown => {
  if (typeof value === "string") return scrub(value, secrets);
  if (Array.isArray(value)) return value.map((each) => scrubAll(each, secrets));
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, each]) => [scrub(key, secrets), scrubAll(each, secrets)]),
  );
};

const SCRUBBED_PART_LEAST = 8;

const credentialOf = (headerValue: string) => {
  const space = headerValue.indexOf(" ");
  const credential = space === -1 ? "" : headerValue.slice(space + 1);
  return credential.length >= SCRUBBED_PART_LEAST ? [credential] : [];
};

/** The name a variable's secret is kept under. */
const originOf = (url: Server["url"]) =>
  url === undefined ? undefined : URL.parse(typeof url === "string" ? url : url.origin)?.origin;

/** Whether what a server was given for the address `before` may be sent to `after`. */
const isSameOrigin = (before: Server["url"], after: Server["url"]) => {
  const origin = originOf(before);
  return origin !== undefined && origin === originOf(after);
};

const secretName = (server: string, variable: string) => `${server}.env.${variable}`;
const headerSecretName = (server: string, header: string) => `${server}.header.${header}`;
const urlSecretName = (server: string) => `${server}.url`;
const clientSecretName = (server: string) => `${server}.client`;

const droppedSecrets = (before: Server | undefined, after: Server) => [
  ...Object.entries(before?.env ?? {})
    .filter(([variable, value]) => "secret" in value && !("secret" in (after.env[variable] ?? {})))
    .map(([variable]) => secretName(after.name, variable)),
  ...Object.entries(before?.headers ?? {})
    .filter(([header, value]) => {
      const now = after.headers?.[header];
      return typeof value !== "string" && (now === undefined || typeof now === "string");
    })
    .map(([header]) => headerSecretName(after.name, header)),
  ...(typeof before?.url === "object" && typeof after.url !== "object"
    ? [urlSecretName(after.name)]
    : []),
  ...(before?.client?.secret !== undefined && after.client?.secret === undefined
    ? [clientSecretName(after.name)]
    : []),
];

/** The names of the secrets a server is saved with, each with what it is for. */
const secretsOf = (server: Server) => [
  ...Object.entries(server.env).flatMap(([variable, stored]) =>
    "secret" in stored ? [[variable, secretName(server.name, variable)] as const] : [],
  ),
  ...Object.entries(server.headers ?? {}).flatMap(([header, stored]) =>
    typeof stored === "string" ? [] : [[header, headerSecretName(server.name, header)] as const],
  ),
  ...(typeof server.url === "object" ? [["url", urlSecretName(server.name)] as const] : []),
];

/** What a server is given by these names, with the values it has here. The rest are missing. */
const keepingValues = <A>(names: ReadonlyArray<string>, here: Readonly<Record<string, A>> = {}) =>
  Object.fromEntries(
    names.map((each) => [
      each,
      Object.hasOwn(here, each) ? here[each]! : ({ secret: STORED } as const),
    ]),
  );

export const LOOPBACK = new Set(["127.0.0.1", "[::1]", "localhost"]);

export const urlProblem = (url: string, secret = false) => {
  const parsed = URL.parse(url);
  if (parsed === null)
    return secret ? "The secret url is not a URL." : `${url.slice(0, 200)} is not a URL.`;
  if (parsed.username !== "" || parsed.password !== "") {
    return "A server's URL holds no user or password: send them as a secret header.";
  }
  if (parsed.protocol === "https:") return undefined;
  if (parsed.protocol === "http:") {
    return LOOPBACK.has(parsed.hostname)
      ? undefined
      : `An http:// URL is taken only for this machine (127.0.0.1, [::1] or localhost): a header's secret would cross the network in clear text to ${parsed.host}. Use https://.`;
  }
  return `A server's URL starts with https://, not ${parsed.protocol}//.`;
};

/** What of an HTTP server is to be sent as it was saved before. */
const storedOf = ({ headers = {}, clientSecret }: typeof ServerInput.Type) => [
  ...Object.entries(headers).flatMap(([header, value]) =>
    typeof value === "object" && value.secret === STORED ? [header.toLowerCase()] : [],
  ),
  ...(clientSecret?.secret === STORED ? ["clientSecret"] : []),
];

const kindProblem = (input: typeof ServerInput.Type) => {
  if (input.command !== undefined && input.url !== undefined) {
    return "Send command for a program or url for an HTTP server, not both.";
  }
  if (input.command === undefined && input.url === undefined) {
    return "Send command (with args and env) for a program, or url (with headers) for an HTTP server.";
  }
  if (input.url !== undefined && (input.args !== undefined || input.env !== undefined)) {
    return "An HTTP server takes headers, not args or env.";
  }
  if (input.command !== undefined && input.headers !== undefined) {
    return "A program takes env, not headers.";
  }
  if (input.command !== undefined && input.clientId !== undefined) {
    return "A program takes env, not a clientId.";
  }
  if (input.clientSecret !== undefined && input.clientId === undefined) {
    return "Send the clientId its clientSecret is for.";
  }
  if (input.url === undefined) return undefined;
  if (typeof input.url === "string") return urlProblem(input.url);
  return input.url.secret === STORED ? undefined : urlProblem(input.url.secret, true);
};

const storeFailed = (error: { readonly message: string }) => fail(error.message);
const secretFailed = (error: Secrets.SecretsUnavailable) => fail(error.reason);

export const make = Effect.gen(function* () {
  const servers = yield* Store.collection(Servers);
  const threads = yield* Store.collection(Threads);
  const secrets = yield* Secrets.Secrets;

  const get = (name: string) =>
    servers.get(name).pipe(
      Effect.mapError(storeFailed),
      Effect.flatMap(
        Option.match({
          onNone: () =>
            Effect.fail(fail(`There is no MCP server named ${name}. mcp-servers.list lists them.`)),
          onSome: Effect.succeed,
        }),
      ),
    );

  const all = Effect.mapError(servers.query(), storeFailed);

  const storeSecrets = Effect.fnUntraced(function* (
    server: string,
    given: Readonly<Record<string, string | { readonly secret: string }>>,
    nameOf: (server: string, key: string) => string,
    what: string,
    mayMiss: boolean,
  ) {
    const kept: Record<string, string | { readonly secret: typeof STORED }> = {};
    const writes: Array<Effect.Effect<void, Command.Failure>> = [];
    for (const [key, value] of Object.entries(given)) {
      if (typeof value === "string") {
        kept[key] = value;
        continue;
      }
      const name = nameOf(server, key);
      if (value.secret === STORED) {
        const found = yield* Effect.mapError(secrets.get(name), secretFailed);
        if (found === undefined && !mayMiss) {
          return yield* fail(
            `${key} has no stored secret for ${server}. Send its value as { "secret": "…" }.`,
          );
        }
      } else if (value.secret !== "") {
        writes.push(Effect.mapError(secrets.set(name, value.secret), secretFailed));
      } else {
        return yield* fail(`${key}'s secret is empty. Leave the ${what} out to remove it.`);
      }
      kept[key] = { secret: STORED };
    }
    return { kept, writes };
  });

  const keptUrl = Effect.fnUntraced(function* (
    input: typeof ServerInput.Type,
    before: Server | undefined,
  ): Effect.fn.Return<
    {
      readonly kept: Server["url"];
      readonly writes: ReadonlyArray<Effect.Effect<void, Command.Failure>>;
    },
    Command.Failure
  > {
    const given =
      typeof input.url === "string" && seemsSecret(input.url) ? { secret: input.url } : input.url;
    if (given === undefined || typeof given === "string") return { kept: given, writes: [] };
    if (given.secret !== STORED) {
      return {
        kept: { secret: STORED, origin: new URL(given.secret).origin },
        writes: [
          Effect.mapError(secrets.set(urlSecretName(input.name), given.secret), secretFailed),
        ],
      };
    }
    const found = yield* Effect.mapError(secrets.get(urlSecretName(input.name)), secretFailed);
    if (typeof before?.url !== "object" || found === undefined) {
      return yield* fail(
        `${input.name} has no stored secret url. Send it as { "secret": "https://…" }.`,
      );
    }
    return { kept: before.url, writes: [] };
  });

  const keptClient = Effect.fnUntraced(function* (
    { name, clientId, clientSecret }: typeof ServerInput.Type,
    url: Server["url"],
    before: Server | undefined,
  ) {
    if (clientId === undefined) return { client: undefined, writes: [] };
    const known = before?.client?.id === clientId ? before.client : undefined;
    const client: Server["client"] = {
      id: clientId,
      ...(known?.issuer !== undefined && Equal.equals(before?.url, url)
        ? { issuer: known.issuer }
        : {}),
      ...(clientSecret === undefined ? {} : { secret: STORED }),
    };
    if (clientSecret === undefined) return { client, writes: [] };
    if (clientSecret.secret === STORED) {
      return known?.secret === undefined
        ? yield* fail(`${name} has no stored clientSecret. Send it as { "secret": "…" }.`)
        : { client, writes: [] };
    }
    const secret = secrets.set(clientSecretName(name), clientSecret.secret);
    return { client, writes: [Effect.mapError(secret, secretFailed)] };
  });

  /** With `mayMiss`, a value kept as stored that this computer doesn't have is left to be given. */
  const save = (input: typeof ServerInput.Type, mayMiss = false) =>
    Effect.gen(function* () {
      const problem = kindProblem(input);
      if (problem !== undefined) return yield* fail(problem);
      const before = Option.getOrUndefined(
        yield* Effect.mapError(servers.get(input.name), storeFailed),
      );
      if (before === undefined && (yield* all).length >= MAX_SERVERS) {
        return yield* fail(`There are ${MAX_SERVERS} MCP servers already. Remove one first.`);
      }
      const url = yield* keptUrl(input, before);
      if (before?.url !== undefined && !isSameOrigin(before.url, url.kept)) {
        const kept = storedOf(input);
        if (kept.length > 0) {
          return yield* fail(
            `Enter ${kept.join(" and ")} again for ${input.name}. What is saved was given for another address.`,
          );
        }
      }
      const variables = yield* storeSecrets(
        input.name,
        Object.fromEntries(
          Object.entries(input.env ?? {}).map(([variable, given]) => [
            variable,
            "value" in given ? given.value : given,
          ]),
        ),
        secretName,
        "variable",
        mayMiss,
      );
      const headers = yield* storeSecrets(
        input.name,
        Object.fromEntries(
          Object.entries(input.headers ?? {}).map(([header, value]) => [
            header.toLowerCase(),
            value,
          ]),
        ),
        headerSecretName,
        "header",
        mayMiss,
      );
      const env = Object.fromEntries(
        Object.entries(variables.kept).map(([variable, value]) => [
          variable,
          typeof value === "string" ? { value } : value,
        ]),
      );
      const { client, writes } = yield* keptClient(input, url.kept, before);
      const server: Server = {
        name: input.name,
        ...(input.url === undefined
          ? { command: input.command, args: input.args ?? [], env }
          : { url: url.kept, args: [], env: {}, headers: headers.kept }),
        ...(client === undefined ? {} : { client }),
        readOnlyTools: input.readOnlyTools ?? [],
        enabled: input.enabled ?? before?.enabled ?? false,
        projects: before?.projects ?? {},
      };
      yield* Effect.all([...variables.writes, ...headers.writes, ...url.writes, ...writes], {
        discard: true,
      });
      yield* Effect.forEach(
        droppedSecrets(before, server),
        (name) => Effect.mapError(secrets.remove(name), secretFailed),
        { discard: true },
      );
      yield* Effect.mapError(servers.put(server), storeFailed);
      return server;
    });

  const remove = (name: string) =>
    Effect.gen(function* () {
      const server = yield* get(name);
      yield* Effect.forEach(
        droppedSecrets(server, {
          ...server,
          env: {},
          headers: {},
          url: undefined,
          client: undefined,
        }),
        (secret) => Effect.mapError(secrets.remove(secret), secretFailed),
        { discard: true },
      );
      yield* Effect.mapError(servers.delete(name), storeFailed);
      const switched = yield* Effect.mapError(threads.query(), storeFailed);
      yield* Effect.forEach(
        switched.filter((entry) => Object.hasOwn(entry.servers, name)),
        (entry) => {
          const { [name]: _gone, ...rest } = entry.servers;
          return Effect.mapError(
            Object.keys(rest).length === 0
              ? threads.delete(entry.threadId)
              : threads.put({ threadId: entry.threadId, servers: rest }),
            storeFailed,
          );
        },
        { discard: true },
      );
    });

  const switchesOf = (threadId: string) =>
    threads.get(threadId).pipe(
      Effect.map((found): Readonly<Record<string, boolean>> =>
        Option.match(found, { onNone: () => ({}), onSome: (entry) => entry.servers }),
      ),
      Effect.mapError(storeFailed),
    );

  const offer = (input: {
    readonly name: string;
    readonly on: boolean | null;
    readonly projectId?: string | undefined;
    readonly threadId?: string | undefined;
  }) =>
    Effect.gen(function* () {
      const server = yield* get(input.name);
      if (input.threadId !== undefined) {
        const { [input.name]: _old, ...rest } = yield* switchesOf(input.threadId);
        const next = input.on === null ? rest : { ...rest, [input.name]: input.on };
        yield* Effect.mapError(
          Object.keys(next).length === 0
            ? threads.delete(input.threadId)
            : threads.put({ threadId: input.threadId, servers: next }),
          storeFailed,
        );
        return server;
      }
      if (input.projectId !== undefined) {
        const { [input.projectId]: _old, ...rest } = server.projects;
        const projects = input.on === null ? rest : { ...rest, [input.projectId]: input.on };
        const next = { ...server, projects };
        yield* Effect.mapError(servers.put(next), storeFailed);
        return next;
      }
      if (input.on === null) {
        return yield* fail(
          "Every thread follows the server's own switch: send on as true or false.",
        );
      }
      const next = { ...server, enabled: input.on };
      yield* Effect.mapError(servers.put(next), storeFailed);
      return next;
    });

  /**
   * Whether `server` is offered to the thread a workspace describes: the
   * thread's own switch, else what its delegating thread gets, else its
   * project's switch, else the server's. Never to work from a link.
   */
  const offeredTo = Effect.fnUntraced(function* (
    server: Server,
    threadId: string,
    workspace: Workspaces.Workspace,
    workspaceOf: (threadId: string) => Effect.Effect<Workspaces.Workspace | undefined>,
  ) {
    let current: Workspaces.Workspace | undefined = workspace;
    let id = threadId;
    for (let depth = 0; current !== undefined && depth < 16; depth += 1) {
      if (current.agent.origin !== undefined) return false;
      const own = (yield* switchesOf(id))[server.name];
      if (own !== undefined) return own;
      if (current.delegatedBy === undefined) break;
      id = current.delegatedBy;
      current = yield* workspaceOf(id);
    }
    if (current === undefined) return false;
    return server.projects[current.projectId] ?? server.enabled;
  });

  const threadsWithSwitches = Effect.map(Effect.mapError(threads.query(), storeFailed), (entries) =>
    entries.map((entry) => entry.threadId),
  );

  const forgetThread = (threadId: string) => Effect.mapError(threads.delete(threadId), storeFailed);

  const revealSecret = (server: string, name: string, what: string) =>
    Effect.flatMap(Effect.mapError(secrets.get(name), secretFailed), (secret) =>
      secret === undefined
        ? Effect.fail(
            fail(
              `${server}'s secret ${what} is missing. A person can set it again with mcp-servers.set.`,
            ),
          )
        : Effect.succeed(secret),
    );

  /** The server's variables with their secrets in place, for its process only, and those secrets. */
  const environment = (server: Server) =>
    Effect.gen(function* () {
      const env: Record<string, string> = {};
      const secretValues: Array<string> = [];
      for (const [variable, stored] of Object.entries(server.env)) {
        if ("value" in stored) {
          env[variable] = stored.value;
          continue;
        }
        const secret = yield* revealSecret(
          server.name,
          secretName(server.name, variable),
          variable,
        );
        env[variable] = secret;
        secretValues.push(secret);
      }
      return { env, secrets: secretValues };
    });

  const headersToSend = (server: Server) =>
    Effect.gen(function* () {
      const sent: Record<string, string> = {};
      const secretValues: Array<string> = [];
      for (const [header, stored] of Object.entries(server.headers ?? {})) {
        if (typeof stored === "string") {
          sent[header] = stored;
          continue;
        }
        const secret = yield* revealSecret(
          server.name,
          headerSecretName(server.name, header),
          header,
        );
        sent[header] = secret;
        secretValues.push(secret, ...credentialOf(secret));
      }
      return { headers: sent, secrets: secretValues };
    });

  const address = (server: Server, url: NonNullable<Server["url"]>) =>
    typeof url === "string"
      ? Effect.succeed({ url, secrets: [] })
      : Effect.map(revealSecret(server.name, urlSecretName(server.name), "url"), (secret) => {
          const parsed = new URL(secret);
          const pathAndQuery = `${parsed.pathname}${parsed.search}`;
          return {
            url: secret,
            secrets: [
              ...new Set([
                secret,
                parsed.href,
                ...(pathAndQuery.length >= SCRUBBED_PART_LEAST ? [pathAndQuery] : []),
              ]),
            ],
          };
        });

  /** The secret of the client a person registered, if it has one. */
  const clientSecret = (server: Server) =>
    server.client?.secret === undefined
      ? Effect.undefined
      : revealSecret(server.name, clientSecretName(server.name), "clientSecret");

  /** The variables and headers whose values aren't on this computer. */
  const missing = (server: Server) =>
    Effect.filter(secretsOf(server), ([, name]) =>
      Effect.map(Effect.mapError(secrets.get(name), secretFailed), (kept) => kept === undefined),
    ).pipe(Effect.map((found) => found.map(([what]) => what)));

  /**
   * Keeps values for some of the variables or headers a server was saved with as secrets, and
   * leaves the rest as it is. What it says of a refusal never has a value in it.
   */
  const giveValues = Effect.fnUntraced(function* (
    server: string,
    given: Readonly<Record<string, string>>,
  ) {
    const found = yield* get(server);
    const names = new Map(secretsOf(found).filter(([what]) => what !== "url"));
    const writes = [];
    for (const [what, value] of Object.entries(given)) {
      const name = names.get(what);
      const problem = found.url === undefined ? undefined : headerValueProblem(what, value);
      if (name === undefined) return yield* fail(`${server} takes no secret called ${what}.`);
      if (value === "" || value.length > VALUE_MOST) {
        return yield* fail(`${what}'s value is empty or longer than ${VALUE_MOST} characters.`);
      }
      if (problem !== undefined) return yield* fail(problem);
      writes.push(Effect.mapError(secrets.set(name, value), secretFailed));
    }
    yield* Effect.all(writes, { discard: true });
    yield* Effect.mapError(servers.put(found), storeFailed);
    return found;
  });

  /** Holds a server's client ID to the service it first signed in at. */
  const bindClient = Effect.fnUntraced(function* (name: string, issuer: string) {
    const server = yield* get(name);
    if (server.client === undefined) return;
    const bound = { ...server, client: { ...server.client, issuer } };
    yield* Effect.mapError(servers.put(bound), storeFailed);
  });

  /** The plain values that look like secrets by their name or shape, which the kernel doesn't know. */
  const plainSecrets = Effect.map(all, (kept) =>
    kept
      .flatMap(({ env, headers = {} }) => [
        ...Object.entries(env).map(([name, stored]) => [name, "value" in stored && stored.value]),
        ...Object.entries(headers),
      ])
      .flatMap(([name, value]) =>
        typeof value === "string" && seemsSecret(`${String(name)}=${value}`)
          ? [value, ...credentialOf(value)]
          : [],
      )
      .filter((value) => value.length >= SCRUBBED_PART_LEAST),
  );

  /**
   * Saves a server as another computer has it. What it is given keeps the values it has here, and
   * the rest stays missing until a person gives it.
   */
  const arrive = Effect.fnUntraced(function* (
    name: string,
    shape:
      | {
          readonly command: string;
          readonly args: ReadonlyArray<string>;
          readonly variables: ReadonlyArray<string>;
        }
      | { readonly url: string; readonly headers: ReadonlyArray<string> },
    enabled: boolean,
  ) {
    const before = Option.getOrUndefined(yield* Effect.mapError(servers.get(name), storeFailed));
    if (before === undefined && (yield* all).length >= MAX_SERVERS) {
      return yield* fail(`There are ${MAX_SERVERS} MCP servers already. Remove one first.`);
    }
    // What was given for one address isn't sent to another.
    const isSame = "url" in shape && isSameOrigin(before?.url, shape.url);
    const server: Server = {
      name,
      ...("command" in shape
        ? {
            command: shape.command,
            args: shape.args,
            env: keepingValues(shape.variables, before?.env),
          }
        : {
            url: shape.url,
            args: [],
            env: {},
            headers: keepingValues(shape.headers, isSame ? before?.headers : {}),
            ...(isSame && before?.client !== undefined ? { client: before.client } : {}),
          }),
      readOnlyTools: before?.readOnlyTools ?? [],
      enabled,
      projects: before?.projects ?? {},
    };
    const cleared = "command" in shape || isSame ? server : { ...server, headers: {} };
    yield* Effect.forEach(
      droppedSecrets(before, cleared),
      (secret) => Effect.mapError(secrets.remove(secret), secretFailed),
      { discard: true },
    );
    yield* Effect.mapError(servers.put(server), storeFailed);
  });

  return {
    get,
    all,
    plainSecrets,
    giveValues,
    bindClient,
    clientSecret,
    missing,
    arrive,
    watch: servers.watch({ changesOnly: true }),
    save,
    remove,
    offer,
    offeredTo,
    switchesOf,
    threadsWithSwitches,
    forgetThread,
    environment,
    headersToSend,
    address,
  };
});

export type ServerStore = Effect.Success<typeof make>;
