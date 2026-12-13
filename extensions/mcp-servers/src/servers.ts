import type * as Workspaces from "@unblock/extension-threads/workspaces";
import { Collection, Command, Secrets, Store } from "@unblock/sdk";
import * as Effect from "effect/Effect";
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

/** `stored` in place of a secret's value keeps the one saved. */
export const STORED = "stored";

const Variables = <Value extends Schema.Top>(value: Value) =>
  Schema.Record(Schema.String, value).check(
    Schema.makeFilter((variables) => {
      const names = Object.keys(variables);
      if (names.length > 64) return "a server takes at most 64 variables";
      return names.map(variableNameProblem).find((problem) => problem !== undefined) ?? true;
    }),
  );

const Text = Schema.String.check(Schema.isMaxLength(16_384));

export const VariableInput = Schema.Union([
  Schema.Struct({ value: Text }),
  Schema.Struct({ secret: Text }),
]);

const Transport = {
  command: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1024)),
  args: Schema.Array(Schema.String.check(Schema.isMaxLength(4096))).check(Schema.isMaxLength(64)),
};

/** The tools a thread below the auto access mode may run, as the person chose them. */
const ReadOnlyTools = Schema.Array(Schema.String.check(Schema.isMaxLength(128))).check(
  Schema.isMaxLength(500),
);

export const ServerInput = Schema.Struct({
  name: ServerName,
  ...Transport,
  args: Schema.optional(Transport.args),
  env: Schema.optional(Variables(VariableInput)),
  readOnlyTools: Schema.optional(ReadOnlyTools),
  /** Offered to every thread unless a project or thread says otherwise. */
  enabled: Schema.optional(Schema.Boolean),
});

const StoredVariable = Schema.Union([
  Schema.Struct({ value: Text }),
  Schema.Struct({ secret: Schema.Literal(STORED) }),
]);

export const Server = Schema.Struct({
  name: ServerName,
  ...Transport,
  env: Variables(StoredVariable),
  readOnlyTools: ReadOnlyTools,
  enabled: Schema.Boolean,
  /** Each project's own switch, by project id. */
  projects: Schema.Record(Schema.String, Schema.Boolean),
});
export type Server = typeof Server.Type;

export const ThreadSwitches = Schema.Struct({
  threadId: Schema.String,
  servers: Schema.Record(Schema.String, Schema.Boolean),
});

export const Servers = Collection.make("servers", { schema: Server, key: "name" });
export const Threads = Collection.make("threads", { schema: ThreadSwitches, key: "threadId" });

export const fail = (reason: string) => new Command.Failure({ reason });

/** `text` with each of a server's secret values replaced, so what the server says never carries one. */
export const scrub = (text: string, secrets: ReadonlyArray<string>) =>
  secrets.reduce((current, secret) => current.replaceAll(secret, "[secret]"), text);

/** The name a variable's secret is kept under. */
const secretName = (server: string, variable: string) => `${server}.env.${variable}`;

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

  const save = (input: typeof ServerInput.Type) =>
    Effect.gen(function* () {
      const before = Option.getOrUndefined(
        yield* Effect.mapError(servers.get(input.name), storeFailed),
      );
      if (before === undefined && (yield* all).length >= MAX_SERVERS) {
        return yield* fail(`There are ${MAX_SERVERS} MCP servers already. Remove one first.`);
      }
      const env: Record<string, typeof StoredVariable.Type> = {};
      const writes: Array<Effect.Effect<void, Command.Failure>> = [];
      for (const [variable, given] of Object.entries(input.env ?? {})) {
        if ("value" in given) {
          env[variable] = { value: given.value };
          continue;
        }
        const name = secretName(input.name, variable);
        if (given.secret === STORED) {
          const kept = yield* Effect.mapError(secrets.get(name), secretFailed);
          if (kept === undefined) {
            return yield* fail(
              `${variable} has no stored secret for ${input.name}. Send its value as { "secret": "…" }.`,
            );
          }
        } else if (given.secret !== "") {
          writes.push(Effect.mapError(secrets.set(name, given.secret), secretFailed));
        } else {
          return yield* fail(`${variable}'s secret is empty. Leave the variable out to remove it.`);
        }
        env[variable] = { secret: STORED };
      }
      const dropped = Object.keys(before?.env ?? {}).filter(
        (variable) => !("secret" in (env[variable] ?? {})),
      );
      yield* Effect.all(writes, { discard: true });
      yield* Effect.forEach(
        dropped,
        (variable) =>
          Effect.mapError(secrets.remove(secretName(input.name, variable)), secretFailed),
        { discard: true },
      );
      const server: Server = {
        name: input.name,
        command: input.command,
        args: input.args ?? [],
        env,
        readOnlyTools: input.readOnlyTools ?? [],
        enabled: input.enabled ?? before?.enabled ?? false,
        projects: before?.projects ?? {},
      };
      yield* Effect.mapError(servers.put(server), storeFailed);
      return server;
    });

  const remove = (name: string) =>
    Effect.gen(function* () {
      const server = yield* get(name);
      yield* Effect.forEach(
        Object.keys(server.env).filter((variable) => "secret" in server.env[variable]!),
        (variable) => Effect.mapError(secrets.remove(secretName(name, variable)), secretFailed),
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
        const secret = yield* Effect.mapError(
          secrets.get(secretName(server.name, variable)),
          secretFailed,
        );
        if (secret === undefined) {
          return yield* fail(
            `${server.name}'s secret ${variable} is missing. A person can set it again with mcp-servers.set.`,
          );
        }
        env[variable] = secret;
        secretValues.push(secret);
      }
      return { env, secrets: secretValues };
    });

  return {
    get,
    all,
    save,
    remove,
    offer,
    offeredTo,
    switchesOf,
    threadsWithSwitches,
    forgetThread,
    environment,
  };
});

export type ServerStore = Effect.Success<typeof make>;
