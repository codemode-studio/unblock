import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { type Caller, linkConnection, localPerson, rank } from "@unblock/contracts/caller";
import * as SyncKind from "@unblock/extension-sync/kind";
import * as SyncSecrets from "@unblock/extension-sync/secrets";
import * as Workspaces from "@unblock/extension-threads/workspaces";
import {
  Command,
  DataDirectory,
  Extension,
  ExtensionPoint,
  Registry,
  Secrets,
  Setting,
  Stream as ServerStream,
} from "@unblock/sdk";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import * as OAuth from "./oauth.ts";
import type * as Runtime from "./runtime.ts";
import * as Servers from "./servers.ts";
import * as Shared from "./shared.ts";

const TIMEOUT_DEFAULT = 60;
const TIMEOUT_MOST = 300;

const Timeout = Schema.optional(
  Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: TIMEOUT_MOST })),
);

const Listed = Schema.Struct({
  name: Servers.ServerName,
  command: Schema.optional(Schema.String),
  args: Schema.Array(Schema.String),
  env: Servers.Server.fields.env,
  url: Servers.Server.fields.url,
  headers: Servers.Server.fields.headers,
  client: Servers.Server.fields.client,
  readOnlyTools: Servers.Server.fields.readOnlyTools,
  enabled: Schema.Boolean,
  projects: Schema.Record(Schema.String, Schema.Boolean),
  running: Schema.Number,
  offered: Schema.optional(Schema.Boolean),
  /** Names it as it is now, for mcp-servers.giveValues. */
  version: Schema.optional(Schema.String),
  /** The variables and headers whose values this computer doesn't have. It doesn't start without them. */
  needs: Schema.optional(Schema.Array(Schema.String)),
  /** How signing in to it stands, if it is a server a person signs in to. */
  auth: Schema.optional(OAuth.Standing),
  /** How many tools it had when they were last listed. */
  toolCount: Schema.optional(Schema.Number),
  /** Why its tools could not be listed, or nobody signed in, the last time. */
  error: Schema.optional(Schema.String),
});

const { running: _running, offered: _offered, ...followed } = Listed.fields;

const All = ServerStream.make("mcp-servers.all", {
  title: "MCP servers and their changes",
  description:
    "What mcp-servers.list answers, without its processes, again each time a server, its tools or its sign-in changes.",
  input: Schema.Struct({}),
  item: Schema.Struct({ servers: Schema.Array(Schema.Struct(followed)) }),
  access: "read",
});

const List = Command.make("mcp-servers.list", {
  title: "List your MCP servers",
  description:
    "Your MCP servers, with secrets shown as stored. With threadId or projectId, whether each is offered there.",
  input: Schema.Struct({
    threadId: Schema.optional(Schema.String),
    projectId: Schema.optional(Schema.String),
  }),
  output: Schema.Struct({ servers: Schema.Array(Listed) }),
  access: "read",
  expose: ["palette", "cli"],
});

const Save = Command.make("mcp-servers.set", {
  title: "Add or change an MCP server",
  description:
    'Saves an MCP server for the threads you offer it to: a program (command, args, env) or an HTTP server (url, headers). Each variable is { "value" } or { "secret" }, each header a string or { "secret" }, the url too; { "secret": "stored" } keeps the saved one. Send a url that carries a token as a secret. readOnlyTools run below auto; enabled offers it to every thread; clientId, with its clientSecret if it has one, signs in as an app you registered with the server.',
  input: Servers.ServerInput,
  output: Listed,
  access: "admin",
  expose: ["palette", "cli"],
});

const GiveValues = Command.make("mcp-servers.giveValues", {
  title: "Give an MCP server its values",
  description:
    "Keeps the secret values of some of a server's variables or headers, such as those `needs` in mcp-servers.list names, and changes nothing else of it. `version` is the one listed with it, so a server that changed since is refused. Answers what it still needs, never a value. Only a person at this computer gives them.",
  input: Schema.Struct({
    name: Schema.String,
    version: Schema.String,
    values: Schema.Record(Schema.String, Schema.String),
  }),
  output: Schema.Struct({ needs: Schema.Array(Schema.String) }),
  access: "admin",
  expose: ["palette", "cli"],
});

const FoundServer = Schema.Struct({
  id: Schema.String,
  /** The agent whose file it is in. */
  agent: Schema.String,
  name: Schema.String,
  command: Schema.optional(Schema.String),
  origin: Schema.optional(Schema.String),
  /** The project it is for, when that is only one. */
  folder: Schema.optional(Schema.String),
  /** The server of yours that is reached the same way. */
  imported: Schema.optional(Schema.String),
  /** Why it can't be imported. */
  problem: Schema.optional(Schema.String),
});

const FoundServers = Command.make("mcp-servers.found", {
  title: "Find the MCP servers of your agents",
  description:
    "The MCP servers your agents keep in config files of their own, for mcp-servers.import. Reads the files and answers no value in them. Only a person at this computer looks.",
  input: Schema.Struct({}),
  output: Schema.Struct({ servers: Schema.Array(FoundServer) }),
  access: "admin",
  expose: ["palette", "cli"],
});

const Import = Command.make("mcp-servers.import", {
  title: "Import an MCP server from an agent",
  description:
    "Adds one that mcp-servers.found lists, by its id, and keeps every value it is given as a secret. The agent's own file stays as it is. A server for one project, or one that is off in the agent, is added switched off.",
  input: Schema.Struct({ id: Schema.String }),
  output: Listed,
  access: "admin",
  expose: ["palette", "cli"],
});

const SignIn = Command.make("mcp-servers.signIn", {
  title: "Sign in to an MCP server",
  description:
    "Starts signing in to an HTTP server and answers the page to open in a browser on this computer. Only a person at this computer signs in.",
  input: Schema.Struct({ name: Servers.ServerName }),
  output: Schema.Struct({ url: Schema.String }),
  access: "admin",
  expose: ["palette", "cli"],
});

const CancelSignIn = Command.make("mcp-servers.cancelSignIn", {
  title: "Stop signing in to an MCP server",
  input: Schema.Struct({ name: Servers.ServerName }),
  output: Schema.Struct({}),
  access: "admin",
  expose: ["palette", "cli"],
});

const SignOut = Command.make("mcp-servers.signOut", {
  title: "Sign out of an MCP server",
  description:
    "Forgets the server's tokens and ends its sessions. `revoked` is whether its sign-in service confirmed they no longer work.",
  input: Schema.Struct({ name: Servers.ServerName }),
  output: Schema.Struct({ revoked: Schema.Boolean }),
  access: "admin",
  expose: ["palette", "cli"],
});

const Remove = Command.make("mcp-servers.remove", {
  title: "Remove an MCP server",
  description: "Removes the server, its secrets and every switch for it, and stops its processes.",
  input: Schema.Struct({ name: Servers.ServerName }),
  output: Schema.Struct({}),
  access: "admin",
  expose: ["palette", "cli"],
});

const Offer = Command.make("mcp-servers.offer", {
  title: "Offer an MCP server",
  description:
    "Turns a server on or off for every thread, a project (projectId) or one thread (threadId); on null clears a project's or thread's switch. A thread's switch wins over its project's, which wins over the server's.",
  input: Schema.Struct({
    name: Servers.ServerName,
    on: Schema.NullOr(Schema.Boolean),
    projectId: Schema.optional(Schema.String),
    threadId: Schema.optional(Schema.String),
  }),
  output: Listed,
  access: "admin",
  expose: ["palette", "cli"],
});

const ListedTool = Schema.Struct({
  name: Schema.String,
  description: Schema.optional(Schema.String),
  readOnly: Schema.Boolean,
  inputSchema: Schema.optional(Schema.Unknown),
});

const Tools = Command.make("mcp-servers.tools", {
  title: "List the user's MCP tools",
  description:
    "Lists the tools of the user's own MCP servers this thread may use; name a server for their input schemas. Run one with mcp-servers_call.",
  input: Schema.Struct({
    server: Schema.optional(Servers.ServerName),
    threadId: Schema.optional(Schema.String),
    timeoutSeconds: Timeout,
  }),
  output: Schema.Struct({
    servers: Schema.Array(
      Schema.Struct({
        name: Schema.String,
        tools: Schema.Array(ListedTool),
        toolCount: Schema.Number,
        error: Schema.optional(Schema.String),
      }),
    ),
    truncated: Schema.optional(Schema.Boolean),
  }),
  access: "read",
  expose: ["palette", "cli", "agent"],
  listedToAgents: true,
});

const Call = Command.make("mcp-servers.call", {
  title: "Call a tool of the user's MCP server",
  description:
    "Runs one tool of the user's MCP server offered to this thread. Below auto, only tools the user allowed.",
  input: Schema.Struct({
    server: Servers.ServerName,
    tool: Schema.String,
    arguments: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
    threadId: Schema.optional(Schema.String),
    timeoutSeconds: Timeout,
  }),
  output: Schema.Struct({
    isError: Schema.Boolean,
    text: Schema.String,
    truncated: Schema.optional(Schema.Boolean),
  }),
  access: "read",
  expose: ["palette", "cli", "agent"],
});

const fail = Servers.fail;
const isPersonHere = (caller: Caller) => localPerson(caller) && caller.thread === undefined;

const personHere = <A>(caller: Caller, effect: Effect.Effect<A, Command.Failure>) =>
  isPersonHere(caller)
    ? effect
    : Effect.fail(
        fail("Only a person at the computer a server is on can sign in to it or out of it."),
      );

/** A person managing this computer's servers, here or from a linked computer, for no thread. */
const manages = (caller: Caller) =>
  (caller.who ?? "person") === "person" &&
  caller.thread === undefined &&
  caller.level === "full-access" &&
  (caller.origin === undefined || linkConnection(caller));

/** The thread whose servers a call uses: an agent's own, or the one a person at auto names. */
const threadOf = (caller: Caller, threadId: string | undefined) => {
  const who = caller.who ?? "person";
  if (caller.origin !== undefined) {
    return Effect.fail(fail("The user's MCP servers are not offered to work from a link."));
  }
  if (who === "agent") {
    if (caller.thread === undefined) return Effect.fail(fail("This agent works in no thread."));
    return threadId === undefined || threadId === caller.thread
      ? Effect.succeed(caller.thread)
      : Effect.fail(fail("An agent uses its own thread's MCP servers. Leave threadId out."));
  }
  if (who !== "person") {
    return Effect.fail(
      fail("Only a thread's agent, or a person naming a thread, uses MCP servers."),
    );
  }
  if (rank(caller.level) < rank("auto")) {
    return Effect.fail(
      fail(
        `Using a thread's MCP servers starts programs as the user, so it needs the auto level; this caller has ${caller.level}.`,
      ),
    );
  }
  return threadId === undefined
    ? Effect.fail(fail("Name the thread whose MCP servers to use with threadId."))
    : Effect.succeed(threadId);
};

/** Below the auto access mode a thread runs only the tools the person allowed for the server. */
const mayRun = (caller: Caller, server: Servers.Server, tool: string) =>
  rank(caller.level) >= rank("auto") || server.readOnlyTools.includes(tool)
    ? Effect.void
    : Effect.fail(
        fail(
          `${server.name}'s ${tool} is not one the user allowed below the auto access mode; this thread has ${caller.level}. A person can allow it in the server's readOnlyTools with mcp-servers.set, or raise the thread's access mode.`,
        ),
      );

const cut = (text: string, most: number) =>
  text.length <= most ? text : `${text.slice(0, most - 1)}…`;

const bounded = <A>(
  limit: number,
  effect: Effect.Effect<A, Command.Failure>,
  onTimeout: Effect.Effect<void>,
  what: string,
) =>
  effect.pipe(
    Effect.timeoutOrElse({
      duration: Duration.seconds(limit),
      orElse: () =>
        onTimeout.pipe(
          Effect.andThen(
            Effect.fail(fail(`${what} did not answer within ${limit} seconds, so it was stopped.`)),
          ),
        ),
    }),
  );

export default Extension.make({
  activate: Effect.gen(function* () {
    const registry = yield* Registry;
    const scope = yield* Effect.scope;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const store = yield* Servers.make;
    const { path: data } = yield* DataDirectory;
    const folderOf = (server: string) => NodePath.join(data, "servers", server);

    yield* Setting.declarePage({
      id: "mcp-servers",
      titleKey: "page.tools.title",
      icon: "mcp",
      navGroupKey: "navGroup.workspace",
      order: 107,
      scopes: ["user", "space"],
      view: "mcp-servers.page",
      keywords: ["mcp", "servers", "tools", "connectors"],
    });

    const generations = new Map<string, number>();
    const generationOf = (server: string) => generations.get(server) ?? 0;

    /** What the last listing of a server's tools said, until its configuration changes. */
    const heard = new Map<string, { readonly toolCount: number } | { readonly error: string }>();
    const moves = yield* SubscriptionRef.make(0);
    const moved = SubscriptionRef.update(moves, (count) => count + 1);
    const hear = (
      server: string,
      generation: number,
      said: { readonly toolCount: number } | { readonly error: string },
    ) =>
      Effect.suspend(() => {
        if (generation !== generationOf(server) || Equal.equals(heard.get(server), said)) {
          return Effect.void;
        }
        heard.set(server, said);
        return moved;
      });

    let loaded: Runtime.Runtime | undefined;
    const runtimeOnce = yield* Effect.cached(
      Effect.promise(() => import("./runtime.ts")).pipe(
        Effect.flatMap((module) => module.make(generationOf)),
        Effect.tap((made) =>
          Effect.sync(() => {
            loaded = made;
          }),
        ),
        Scope.provide(scope),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      ),
    );
    const whenLoaded = (use: (live: Runtime.Runtime) => Effect.Effect<void>) =>
      Effect.suspend(() => (loaded === undefined ? Effect.void : use(loaded)));
    /** After a server's configuration is stored: what was read before never starts, and its processes stop. */
    const changed = (server: string) =>
      Effect.suspend(() => {
        generations.set(server, generationOf(server) + 1);
        heard.delete(server);
        return Effect.andThen(
          whenLoaded((live) => live.stopServer(server)),
          moved,
        );
      });
    const oauth = yield* OAuth.make({
      store,
      secrets: yield* Secrets.Secrets,
      restart: changed,
      moved,
    });
    const configured = (name: string) =>
      store.get(name).pipe(
        Effect.flatMap(oauth.settle),
        Effect.catch(({ reason }) => Effect.logWarning(`Could not check a sign-in: ${reason}`)),
        Effect.andThen(changed(name)),
      );

    const alone = (yield* Semaphore.make(1)).withPermit;
    const remove = (name: string) =>
      Effect.gen(function* () {
        yield* store.get(name);
        yield* oauth.forget(name);
        yield* store.remove(name);
        yield* changed(name);
        yield* Effect.sync(() => NodeFS.rmSync(folderOf(name), { recursive: true, force: true }));
      });
    const shared = yield* Shared.make({ store, changed: configured, remove, alone });
    yield* ExtensionPoint.contribute(SyncSecrets.point, {
      descriptor: { title: "MCP servers" },
      implementation: { values: store.plainSecrets },
    });
    yield* ExtensionPoint.contribute(SyncKind.point, {
      descriptor: { id: "mcp-servers" },
      implementation: shared.kind,
    });

    const workspaces = Effect.map(
      ExtensionPoint.contributions(Workspaces.point),
      ([offer]) => offer?.implementation,
    ).pipe(Effect.provideService(Registry, registry));

    const workspaceOf = (threadId: string) =>
      Effect.flatMap(workspaces, (offer) =>
        offer === undefined ? Effect.undefined : offer.thread(threadId),
      );

    const workspace = (threadId: string) =>
      Effect.flatMap(workspaceOf(threadId), (found) =>
        found === undefined
          ? Effect.fail(fail(`There is no thread ${threadId}.`))
          : Effect.succeed(found),
      );

    const described = Effect.fnUntraced(function* (server: Servers.Server) {
      // A secret that can't be read is no reason not to list the servers.
      const needs = yield* Effect.orElseSucceed(store.missing(server), () => []);
      const auth = yield* Effect.orElseSucceed(oauth.standing(server), () => undefined);
      const problem = oauth.problem(server.name);
      return {
        ...server,
        version: Shared.versionOf(server),
        ...(needs.length === 0 ? {} : { needs }),
        ...(auth === undefined ? {} : { auth }),
        ...(auth === "needed" ? {} : heard.get(server.name)),
        ...(problem === undefined ? {} : { error: problem }),
      };
    });

    const listed = (server: Servers.Server, offered?: boolean) =>
      Effect.map(described(server), (known) => ({
        ...known,
        running: loaded?.running(server.name) ?? 0,
        ...(offered === undefined ? {} : { offered }),
      }));

    const specOf = (
      server: Servers.Server,
      threadId: string,
      threadFolder: string,
      generation: number,
    ): Effect.Effect<Runtime.Spec, Command.Failure> => {
      const kind = Servers.kindOf(server);
      switch (kind?.kind) {
        case "program":
          return Effect.map(store.environment(server), ({ env, secrets }) => ({
            server: server.name,
            threadId,
            generation,
            secrets: () => secrets,
            transport: {
              kind: "program",
              command: kind.command,
              args: server.args,
              env,
              folder: folderOf(server.name),
              threadFolder,
            },
          }));
        case "http":
          return Effect.all([store.address(server, kind.url), store.headersToSend(server)]).pipe(
            Effect.map(([address, sent]) => ({
              server: server.name,
              threadId,
              generation,
              secrets: () => [...address.secrets, ...sent.secrets, ...oauth.issued(server.name)],
              transport: {
                kind: "http",
                url: address.url,
                headers: sent.headers,
                authorization: oauth.authorization(server, address.url),
              },
            })),
          );
        case undefined:
          return Effect.fail(
            fail(
              `${server.name} has neither a command nor a url. A person can set it again with mcp-servers.set.`,
            ),
          );
      }
    };

    /** One server as a person looks at it, in no thread. */
    const specAlone = (name: string) =>
      Effect.suspend(() => {
        const generation = generationOf(name);
        return Effect.map(store.get(name), (server) => [
          { server, generation, spec: specOf(server, "", folderOf(name), generation) },
        ]);
      });

    /** The servers offered to a thread, as each would be reached there. */
    const specsFor = (threadId: string, only: string | undefined) =>
      Effect.gen(function* () {
        const found = yield* workspace(threadId);
        const read = new Map(generations);
        const candidates = only === undefined ? yield* store.all : [yield* store.get(only)];
        const offered = yield* Effect.filter(candidates, (server) =>
          store.offeredTo(server, threadId, found, workspaceOf),
        );
        if (only !== undefined && offered.length === 0) {
          return yield* fail(
            `${only} is not offered to thread ${threadId}. A person offers it with mcp-servers.offer.`,
          );
        }
        return offered.map((server) => {
          const generation = read.get(server.name) ?? 0;
          return { server, generation, spec: specOf(server, threadId, found.folder, generation) };
        });
      });

    yield* ServerStream.handle(All, () =>
      SubscriptionRef.changes(moves).pipe(
        Stream.mapEffect(() =>
          Effect.flatMap(store.all, (servers) => Effect.forEach(servers, described)),
        ),
        Stream.changesWith(Equal.equals),
        Stream.zipWithIndex,
        Stream.map(([servers, index]) => ({ sequence: index + 1, item: { servers } })),
      ),
    );

    yield* Command.handle(List, (input) =>
      Effect.gen(function* () {
        const servers = yield* store.all;
        if (input.threadId !== undefined) {
          const found = yield* workspace(input.threadId);
          const threadId = input.threadId;
          return {
            servers: yield* Effect.forEach(servers, (server) =>
              Effect.flatMap(store.offeredTo(server, threadId, found, workspaceOf), (offered) =>
                listed(server, offered),
              ),
            ),
          };
        }
        const projectId = input.projectId;
        return {
          servers: yield* Effect.forEach(servers, (server) =>
            listed(
              server,
              projectId === undefined ? undefined : (server.projects[projectId] ?? server.enabled),
            ),
          ),
        };
      }),
    );

    yield* Command.handle(Save, (input, caller) =>
      Effect.gen(function* () {
        const server = yield* store.save(input);
        yield* configured(server.name);
        if (isPersonHere(caller)) {
          yield* Effect.mapError(shared.allow(server), ({ message }) => fail(message));
        }
        return yield* listed(server);
      }).pipe(alone),
    );

    yield* Command.handle(GiveValues, ({ name, version, values }, caller) =>
      Effect.gen(function* () {
        if (!isPersonHere(caller)) {
          return yield* fail("Only a person at this computer can give a server its values.");
        }
        const server = yield* store.get(name);
        if (Shared.versionOf(server) !== version) {
          return yield* fail(`${name} changed since. Look at it again.`);
        }
        if (Object.keys(values).length > 0) {
          yield* store.giveValues(name, values);
          yield* configured(name);
        }
        return { needs: yield* store.missing(server) };
      }).pipe(alone),
    );

    const lookFor = Effect.fnUntraced(function* (caller: Caller) {
      if (!isPersonHere(caller)) {
        return yield* fail("Only a person at this computer can look in its agents' own files.");
      }
      const { list } = yield* Effect.promise(() => import("./found.ts"));
      return yield* Effect.provideService(list(store), Registry, registry);
    });

    yield* Command.handle(FoundServers, (_, caller) =>
      Effect.map(lookFor(caller), (all) => ({
        servers: all.map(({ input: _input, ...server }) => server),
      })),
    );

    yield* Command.handle(Import, ({ id }, caller) =>
      Effect.gen(function* () {
        const wanted = (yield* lookFor(caller)).find((each) => each.id === id);
        if (wanted === undefined) {
          return yield* fail("That server is gone from the agent's file, or changed. Look again.");
        }
        if (wanted.input === undefined) return yield* fail(`${wanted.problem}.`);
        if (wanted.imported !== undefined) {
          return yield* fail(`You already have this server, as ${wanted.imported}.`);
        }
        const server = yield* store.save(wanted.input, true);
        yield* configured(server.name);
        yield* Effect.mapError(shared.allow(server), ({ message }) => fail(message));
        return yield* listed(server);
      }).pipe(alone),
    );

    yield* Command.handle(SignIn, ({ name }, caller) =>
      personHere(
        caller,
        store.get(name).pipe(
          Effect.flatMap(oauth.signIn),
          Effect.map((url) => ({ url })),
        ),
      ),
    );

    yield* Command.handle(CancelSignIn, ({ name }, caller) =>
      personHere(caller, Effect.as(oauth.cancel(name), {})),
    );

    yield* Command.handle(SignOut, ({ name }, caller) =>
      personHere(
        caller,
        store.get(name).pipe(
          Effect.andThen(oauth.signOut(name)),
          Effect.map((answer) => ({ revoked: answer === "revoked" })),
        ),
      ),
    );

    yield* Command.handle(Remove, (input) => Effect.as(remove(input.name), {}).pipe(alone));

    yield* Command.handle(Offer, (input, caller) =>
      Effect.gen(function* () {
        if (input.threadId !== undefined && input.projectId !== undefined) {
          return yield* fail("Name a project or a thread, not both.");
        }
        const { threadId, projectId } = input;
        if (threadId !== undefined) yield* workspace(threadId);
        if (projectId !== undefined) {
          const offer = yield* workspaces;
          const exists = offer === undefined ? false : yield* offer.projectExists(projectId);
          if (!exists) {
            return yield* fail(`There is no project ${projectId}. projects.list lists them.`);
          }
        }
        const server = yield* store.offer(input);
        yield* changed(server.name);
        if (input.on && threadId === undefined && projectId === undefined && isPersonHere(caller)) {
          yield* Effect.mapError(shared.allow(server), ({ message }) => fail(message));
        }
        return yield* listed(server);
      }).pipe(alone),
    );

    yield* Command.handle(Tools, (input, caller) =>
      Effect.gen(function* () {
        const threadId =
          input.threadId === undefined && input.server !== undefined && manages(caller)
            ? undefined
            : yield* threadOf(caller, input.threadId);
        const specs =
          threadId === undefined
            ? yield* specAlone(input.server ?? "")
            : yield* specsFor(threadId, input.server);
        const live = yield* runtimeOnce;
        const detailed = input.server !== undefined;
        const limit = input.timeoutSeconds ?? TIMEOUT_DEFAULT;
        const answers = new Map<string, Listing>();
        const listingOf = (
          server: Servers.Server,
          generation: number,
          spec: Effect.Effect<Runtime.Spec, Command.Failure>,
        ) =>
          Effect.gen(function* () {
            const made = yield* spec;
            const tools = yield* threadId === undefined ? live.check(made) : live.tools(made);
            const secrets = made.secrets();
            yield* hear(server.name, generation, { toolCount: tools.length });
            return {
              name: server.name,
              toolCount: tools.length,
              tools: tools.map((tool) => ({
                name: Servers.scrub(tool.name, secrets),
                ...(tool.description === undefined
                  ? {}
                  : {
                      description: cut(
                        Servers.scrub(tool.description, secrets),
                        detailed ? 2000 : 200,
                      ),
                    }),
                readOnly: tool.annotations?.readOnlyHint === true,
                ...(detailed ? { inputSchema: Servers.scrubAll(tool.inputSchema, secrets) } : {}),
              })),
            };
          }).pipe(
            Effect.catch((failure) => {
              const error =
                failure instanceof Servers.AdvisedFailure ? failure.problem : failure.reason;
              return Effect.as(hear(server.name, generation, { error }), {
                name: server.name,
                toolCount: 0,
                tools: [],
                error: failure.reason,
              });
            }),
            Effect.tap((answer) => Effect.sync(() => answers.set(server.name, answer))),
          );
        yield* Effect.forEach(
          specs,
          ({ server, generation, spec }) => listingOf(server, generation, spec),
          {
            concurrency: 4,
            discard: true,
          },
        ).pipe(
          Effect.timeoutOrElse({ duration: Duration.seconds(limit), orElse: () => Effect.void }),
        );
        const servers = yield* Effect.forEach(specs, ({ server, generation }) => {
          const answer = answers.get(server.name);
          if (answer !== undefined) return Effect.succeed(answer);
          const stopped = threadId === undefined ? Effect.void : live.hung(server.name, threadId);
          const error = `${server.name} did not answer within the call's ${limit} seconds, so it was stopped.`;
          return Effect.as(Effect.andThen(stopped, hear(server.name, generation, { error })), {
            name: server.name,
            toolCount: 0,
            tools: [],
            error,
          });
        });
        return fitted(servers);
      }),
    );

    yield* Command.handle(Call, (input, caller) =>
      Effect.gen(function* () {
        const threadId = yield* threadOf(caller, input.threadId);
        const [found] = yield* specsFor(threadId, input.server);
        if (found === undefined) return yield* fail(`${input.server} is not offered here.`);
        yield* mayRun(caller, found.server, input.tool);
        const live = yield* runtimeOnce;
        const limit = input.timeoutSeconds ?? TIMEOUT_DEFAULT;
        return yield* bounded(
          limit,
          Effect.flatMap(found.spec, (spec) => live.call(spec, input.tool, input.arguments ?? {})),
          live.hung(input.server, threadId),
          input.server,
        );
      }),
    );

    yield* ExtensionPoint.watch(Workspaces.point).pipe(
      Stream.switchMap(([offer]) =>
        offer === undefined
          ? Stream.empty
          : Stream.unwrap(
              Effect.map(
                Effect.orElseSucceed(store.threadsWithSwitches, () => []),
                (known) => offer.implementation.removed(known),
              ),
            ),
      ),
      Stream.runForEach((threadId) =>
        store
          .forgetThread(threadId)
          .pipe(
            Effect.ignore,
            Effect.andThen(whenLoaded((live) => live.stopThread(threadId))),
            Effect.andThen(
              Effect.logDebug(`Stopped the MCP servers of deleted thread ${threadId}`),
            ),
          ),
      ),
      Effect.provideService(Registry, registry),
      Effect.forkScoped,
    );
  }),
});

interface Listing {
  readonly name: string;
  readonly toolCount: number;
  readonly tools: ReadonlyArray<{
    readonly name: string;
    readonly description?: string;
    readonly readOnly: boolean;
    readonly inputSchema?: unknown;
  }>;
  readonly error?: string;
}

const LISTING_MOST = 24_000;

const size = (value: unknown) => JSON.stringify(value).length;

/** Keeps a listing within what an agent is given: schemas go first, then tools from the end. */
const fitted = <
  S extends {
    readonly name: string;
    readonly toolCount: number;
    readonly tools: ReadonlyArray<{ readonly inputSchema?: unknown }>;
  },
>(
  servers: ReadonlyArray<S>,
) => {
  let current = servers.map((server) => ({ ...server, tools: [...server.tools] }));
  if (size(current) <= LISTING_MOST) return { servers: current };
  current = current.map((server) => ({
    ...server,
    tools: server.tools.map(({ inputSchema: _schema, ...tool }) => tool),
  }));
  while (size(current) > LISTING_MOST) {
    const longest = current.reduce((a, b) => (b.tools.length > a.tools.length ? b : a));
    if (longest.tools.length === 0) break;
    longest.tools.pop();
  }
  return { servers: current, truncated: true };
};
