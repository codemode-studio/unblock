import { type Caller, rank } from "@unblock/contracts/caller";
import * as Workspaces from "@unblock/extension-threads/workspaces";
import { Command, Extension, ExtensionPoint, Registry } from "@unblock/sdk";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import type * as Runtime from "./runtime.ts";
import * as Servers from "./servers.ts";

const TIMEOUT_DEFAULT = 60;
const TIMEOUT_MOST = 300;

const Timeout = Schema.optional(
  Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: TIMEOUT_MOST })),
);

const Listed = Schema.Struct({
  name: Servers.ServerName,
  command: Schema.String,
  args: Schema.Array(Schema.String),
  env: Servers.Server.fields.env,
  enabled: Schema.Boolean,
  projects: Schema.Record(Schema.String, Schema.Boolean),
  running: Schema.Number,
  offered: Schema.optional(Schema.Boolean),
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
    'Saves a stdio MCP server that agents in the threads you offer it to can use. Each variable is { "value" } or { "secret" }; { "secret": "stored" } keeps the saved one. enabled offers it to every thread.',
  input: Servers.ServerInput,
  output: Listed,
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
    "Runs one tool of the user's MCP server offered to this thread. A tool not marked read-only needs the auto access mode.",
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

/** The thread whose servers a call uses: an agent's own, or the one a person names. */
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
  return threadId === undefined
    ? Effect.fail(fail("Name the thread whose MCP servers to use with threadId."))
    : Effect.succeed(threadId);
};

/** A tool that may change something needs what a shell command needs: the auto access mode. */
const mayRun =
  (caller: Caller, server: string) =>
  (tool: {
    readonly name: string;
    readonly annotations?: { readonly readOnlyHint?: boolean } | undefined;
  }) =>
    tool.annotations?.readOnlyHint === true || rank(caller.level) >= rank("auto")
      ? Effect.void
      : Effect.fail(
          fail(
            `${server}'s ${tool.name} is not marked read-only, so it needs the auto access mode, as a shell command does; this caller has ${caller.level}. A person can raise the thread's access mode.`,
          ),
        );

const cut = (text: string, most: number) =>
  text.length <= most ? text : `${text.slice(0, most - 1)}…`;

const bounded = <A>(
  seconds: number | undefined,
  effect: Effect.Effect<A, Command.Failure>,
  onTimeout: Effect.Effect<void>,
  what: string,
) => {
  const limit = seconds ?? TIMEOUT_DEFAULT;
  return effect.pipe(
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
};

export default Extension.make({
  activate: Effect.gen(function* () {
    const registry = yield* Registry;
    const scope = yield* Effect.scope;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const store = yield* Servers.make;

    let loaded: Runtime.Runtime | undefined;
    const runtimeOnce = yield* Effect.cached(
      Effect.promise(() => import("./runtime.ts")).pipe(
        Effect.flatMap((module) => module.make),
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

    const workspaceOf = (threadId: string) =>
      Effect.gen(function* () {
        const [offer] = yield* ExtensionPoint.contributions(Workspaces.point);
        return offer === undefined ? undefined : yield* offer.implementation.thread(threadId);
      }).pipe(Effect.provideService(Registry, registry));

    const workspace = (threadId: string) =>
      Effect.flatMap(workspaceOf(threadId), (found) =>
        found === undefined
          ? Effect.fail(fail(`There is no thread ${threadId}.`))
          : Effect.succeed(found),
      );

    const listed = (server: Servers.Server, offered?: boolean) => ({
      ...server,
      running: loaded?.running(server.name) ?? 0,
      ...(offered === undefined ? {} : { offered }),
    });

    /** The servers offered to a thread, as their processes would be started there. */
    const specsFor = (threadId: string, only: string | undefined) =>
      Effect.gen(function* () {
        const found = yield* workspace(threadId);
        const candidates = only === undefined ? yield* store.all : [yield* store.get(only)];
        const offered = yield* Effect.filter(candidates, (server) =>
          store.offeredTo(server, threadId, found, workspaceOf),
        );
        if (only !== undefined && offered.length === 0) {
          return yield* fail(
            `${only} is not offered to thread ${threadId}. A person offers it with mcp-servers.offer.`,
          );
        }
        return offered.map((server) => ({
          server,
          spec: (env: Readonly<Record<string, string>>): Runtime.Spec => ({
            server: server.name,
            threadId,
            command: server.command,
            args: server.args,
            env,
            folder: found.folder,
          }),
        }));
      });

    yield* Command.handle(List, (input) =>
      Effect.gen(function* () {
        const servers = yield* store.all;
        if (input.threadId !== undefined) {
          const found = yield* workspace(input.threadId);
          const threadId = input.threadId;
          return {
            servers: yield* Effect.forEach(servers, (server) =>
              Effect.map(store.offeredTo(server, threadId, found, workspaceOf), (offered) =>
                listed(server, offered),
              ),
            ),
          };
        }
        const projectId = input.projectId;
        return {
          servers: servers.map((server) =>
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
        yield* Servers.requirePerson(caller, Save.id);
        const server = yield* store.save(input);
        yield* whenLoaded((live) => live.stopServer(server.name));
        return listed(server);
      }),
    );

    yield* Command.handle(Remove, (input, caller) =>
      Effect.gen(function* () {
        yield* Servers.requirePerson(caller, Remove.id);
        yield* store.remove(input.name);
        yield* whenLoaded((live) => live.stopServer(input.name));
        return {};
      }),
    );

    yield* Command.handle(Offer, (input, caller) =>
      Effect.gen(function* () {
        yield* Servers.requirePerson(caller, Offer.id);
        if (input.threadId !== undefined && input.projectId !== undefined) {
          return yield* fail("Name a project or a thread, not both.");
        }
        if (input.threadId !== undefined) yield* workspace(input.threadId);
        const server = yield* store.offer(input);
        yield* whenLoaded((live) => live.stopServer(server.name));
        return listed(server);
      }),
    );

    yield* Command.handle(Tools, (input, caller) =>
      Effect.gen(function* () {
        const threadId = yield* threadOf(caller, input.threadId);
        const specs = yield* specsFor(threadId, input.server);
        const live = yield* runtimeOnce;
        const detailed = input.server !== undefined;
        const servers = yield* Effect.forEach(
          specs,
          ({ server, spec }) =>
            Effect.gen(function* () {
              const made = spec(yield* store.environment(server));
              const tools = yield* bounded(
                input.timeoutSeconds,
                live.tools(made),
                live.hung(server.name, threadId),
                server.name,
              );
              return {
                name: server.name,
                toolCount: tools.length,
                tools: tools.map((tool) => ({
                  name: tool.name,
                  ...(tool.description === undefined
                    ? {}
                    : { description: cut(tool.description, detailed ? 2000 : 200) }),
                  readOnly: tool.annotations?.readOnlyHint === true,
                  ...(detailed ? { inputSchema: tool.inputSchema } : {}),
                })),
              };
            }).pipe(
              Effect.catch((failure) =>
                Effect.succeed({
                  name: server.name,
                  toolCount: 0,
                  tools: [],
                  error: failure.reason,
                }),
              ),
            ),
          { concurrency: 4 },
        );
        return fitted(servers);
      }),
    );

    yield* Command.handle(Call, (input, caller) =>
      Effect.gen(function* () {
        const threadId = yield* threadOf(caller, input.threadId);
        const [found] = yield* specsFor(threadId, input.server);
        if (found === undefined) return yield* fail(`${input.server} is not offered here.`);
        const live = yield* runtimeOnce;
        return yield* bounded(
          input.timeoutSeconds,
          Effect.flatMap(store.environment(found.server), (env) =>
            live.call(
              found.spec(env),
              input.tool,
              input.arguments ?? {},
              mayRun(caller, input.server),
            ),
          ),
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
          .pipe(Effect.ignore, Effect.andThen(whenLoaded((live) => live.stopThread(threadId)))),
      ),
      Effect.provideService(Registry, registry),
      Effect.forkScoped,
    );
  }),
});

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
