import * as NodeCrypto from "node:crypto";
import * as NodeHttp from "node:http";

import type { Caller } from "@unblock/contracts/caller";
import { ExtensionId } from "@unblock/contracts/extension";
import { DeviceId, MachineId } from "@unblock/contracts/machine";
import {
  Command,
  ExtensionContext,
  Registry as SdkRegistry,
  Stream as SdkStream,
} from "@unblock/sdk";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as NetAddress from "effect/net/NetAddress";
import * as Schema from "effect/Schema";
import * as SocketServer from "effect/socket/SocketServer";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { describe, expect, it } from "vite-plus/test";

import {
  Commands,
  Credentials,
  Devices,
  ExtensionHost,
  Http,
  MachineIdentity,
  Registry,
  RemoteListener,
  Settings,
  Streams,
} from "../src/index.ts";

const newKey = () =>
  Schema.decodeSync(DeviceId)(`ed25519:${NodeCrypto.randomBytes(32).toString("base64url")}`);
const owner: Caller = { who: "person", level: "full-access" };
const echo = Schema.decodeSync(ExtensionId)("echo");

const kernel = Layer.mergeAll(Commands.layer, Streams.layer).pipe(
  Layer.provideMerge(Devices.layer),
  Layer.provideMerge(Registry.layer),
  Layer.provide(
    Layer.succeed(MachineIdentity.MachineIdentity, {
      id: Schema.decodeSync(MachineId)(newKey()),
    }),
  ),
  Layer.provide(Layer.succeed(Devices.DevicesConfig, { file: "devices.json" })),
  Layer.provide(
    Layer.succeed(RemoteListener.RemoteListener, {
      listen: () => Effect.die("This test does not listen."),
    }),
  ),
  Layer.provide(
    Layer.sync(Settings.SecretStore, () => {
      const files = new Map<string, string>();
      return {
        read: (path) => Effect.sync(() => files.get(path)),
        write: (path, value) => Effect.sync(() => void files.set(path, value)),
        remove: (path) => Effect.sync(() => void files.delete(path)),
      };
    }),
  ),
);

const withHttp = Http.layer.pipe(
  Layer.provideMerge(Credentials.layer),
  Layer.provide(
    Layer.succeed(SocketServer.SocketServer, {
      address: NetAddress.unixPathAddress("unused.sock"),
      run: () => Effect.never,
    }),
  ),
  Layer.provideMerge(kernel),
  Layer.provide(
    Layer.succeed(ExtensionHost.ExtensionHost, { list: Effect.succeed([]), watch: Stream.empty }),
  ),
  Layer.provideMerge(NodeHttpServer.layer(NodeHttp.createServer, { host: "127.0.0.1", port: 0 })),
);

const callerOf = (caller: Caller) => Effect.succeed(JSON.stringify(caller));
const read = Command.make("echo.read", {
  title: "Read",
  input: Schema.Struct({}),
  output: Schema.String,
  access: "read",
  expose: ["cli", "agent"],
});
const open = Command.make("echo.open", {
  title: "Open",
  input: Schema.Struct({}),
  output: Schema.String,
  access: "read",
  expose: ["cli", "agent"],
  acceptsLinks: true,
});
const approve = Command.make("echo.approve", {
  title: "Approve",
  input: Schema.Struct({}),
  output: Schema.String,
  access: "destructive",
  expose: ["cli", "agent"],
  acceptsLinks: true,
});
const receive = Command.make("echo.receive", {
  title: "Receive",
  input: Schema.Struct({}),
  output: Schema.String,
  access: "write",
  expose: ["link"],
  acceptsLinks: true,
});
const replace = Command.make("echo.replace", {
  title: "Replace",
  input: Schema.Struct({}),
  output: Schema.String,
  access: "write",
  expose: ["link"],
});
const ticks = SdkStream.make("echo.ticks", {
  title: "Ticks",
  input: Schema.Struct({}),
  item: Schema.Number,
  access: "read",
});
const openTicks = SdkStream.make("echo.open-ticks", {
  title: "Open ticks",
  input: Schema.Struct({}),
  item: Schema.Number,
  access: "read",
  acceptsLinks: true,
});

const registerEcho = Effect.gen(function* () {
  const registry = yield* SdkRegistry;
  yield* Effect.gen(function* () {
    yield* Command.handle(read, (_, caller) => callerOf(caller));
    yield* Command.handle(open, (_, caller) => callerOf(caller));
    yield* Command.handle(approve, (_, caller) => callerOf(caller));
    yield* Command.handle(receive, (_, caller) => callerOf(caller));
    yield* Command.handle(replace, (_, caller) => callerOf(caller));
    yield* SdkStream.handle(ticks, () => Stream.succeed({ sequence: 1, item: 1 }));
    yield* SdkStream.handle(openTicks, () => Stream.succeed({ sequence: 1, item: 1 }));
  }).pipe(
    Effect.provideService(ExtensionContext, { id: echo, manifest: { name: "echo", version: "1" } }),
    Effect.provideService(SdkRegistry, Registry.forExtension(registry, echo)),
  );
});

const machine = Effect.map(Devices.Devices, (devices) =>
  devices.forExtension({
    id: Schema.decodeSync(ExtensionId)("machines"),
    manifest: { name: "machines", version: "1", capabilities: ["devices"] },
  }),
);

/** Links a machine called fsearch here at `level`, the way its kernel redeems a link code. */
const linkAt = (level: Caller["level"]) =>
  Effect.gen(function* () {
    const { code } = yield* (yield* machine).pair({ level, by: owner, kind: "link" });
    const key = newKey();
    yield* (yield* Devices.Devices)
      .admit(
        { key, binding: new Uint8Array(8), route: "direct", address: "a" },
        { _tag: "Redeem", code, name: "fsearch" },
        () => Effect.void,
      )
      .pipe(Effect.scoped);
    return {
      key,
      from: (at: Caller["level"]): Caller => ({
        who: "agent",
        level: at,
        origin: { link: key, label: "fsearch" },
      }),
      connection: (at: Caller["level"]): Caller => ({
        who: "agent",
        level: at,
        device: key,
        origin: { link: key, label: "fsearch" },
      }),
    };
  });

const invoke = (id: string, caller: Caller) =>
  Effect.flatMap(Commands.Commands, (commands) => commands.invoke(id, {}, caller)).pipe(
    Effect.map((output) => JSON.parse(String(output)) as Caller),
    Effect.catch((error) => Effect.succeed({ refused: error._tag, message: error.message })),
  );

const subscribe = (id: string, caller: Caller) =>
  Effect.flatMap(Streams.Streams, (streams) =>
    Stream.runHead(streams.subscribe({ id, input: {} }, caller)),
  ).pipe(
    Effect.map(() => "subscribed"),
    Effect.catch((error) => Effect.succeed(error.message)),
  );

const listed = (caller: Caller) =>
  Effect.flatMap(Commands.Commands, (commands) => commands.listFor(caller)).pipe(
    Effect.map((all) => all.map((command) => command.id).toSorted()),
  );

const run = <A, E>(effect: Effect.Effect<A, E, Layer.Success<typeof kernel> | Scope.Scope>) =>
  Effect.runPromise(
    Effect.andThen(registerEcho, effect).pipe(Effect.scoped, Effect.provide(kernel)),
  );

const fencedText =
  "echo.read isn't open to work that came from fsearch through a link below full access. Its owner can run it on the machine this ran on.";

describe("Commands", () => {
  it("lets work from a link below full access reach only what accepts links, reads included, at auto-accept-edits at most", async () => {
    const result = await run(
      Effect.gen(function* () {
        const link = yield* linkAt("full-access");
        const fenced = link.from("auto");
        const unfenced = link.from("full-access");
        const local: Caller = { who: "person", level: "read-only" };
        return {
          fencedRead: yield* invoke("echo.read", fenced),
          fencedOpen: yield* invoke("echo.open", fenced),
          fencedApprove: yield* invoke("echo.approve", fenced),
          unfencedRead: yield* invoke("echo.read", unfenced),
          unfencedApprove: yield* invoke("echo.approve", unfenced),
          localRead: yield* invoke("echo.read", local),
          fencedTicks: yield* subscribe("echo.ticks", fenced),
          fencedOpenTicks: yield* subscribe("echo.open-ticks", fenced),
          unfencedTicks: yield* subscribe("echo.ticks", unfenced),
          listed: {
            fenced: yield* listed(fenced),
            unfenced: yield* listed(unfenced),
            local: yield* listed(local),
          },
        };
      }),
    );

    expect(result).toMatchObject({
      fencedRead: { refused: "CommandFenced", message: fencedText },
      fencedOpen: { who: "agent", level: "auto-accept-edits", origin: { label: "fsearch" } },
      fencedApprove: { refused: "CommandNotAllowed" },
      unfencedRead: { level: "full-access", origin: { label: "fsearch" } },
      unfencedApprove: { level: "full-access", origin: { label: "fsearch" } },
      localRead: { level: "read-only" },
      fencedTicks:
        "echo.ticks isn't open to work that came from fsearch through a link below full access. Its owner can run it on the machine this ran on.",
      fencedOpenTicks: "subscribed",
      unfencedTicks: "subscribed",
      listed: {
        fenced: ["echo.open"],
        unfenced: ["echo.approve", "echo.open", "echo.read"],
        local: ["echo.approve", "echo.open", "echo.read"],
      },
    });
  });

  it("holds a link's work to the link device's level now, and refuses it once the device is forgotten, even after its key pairs as a client", async () => {
    const result = await run(
      Effect.gen(function* () {
        const link = yield* linkAt("full-access");
        const caller = link.from("full-access");
        const before = yield* invoke("echo.read", caller);
        yield* (yield* machine).narrow(link.key, "auto-accept-edits", owner);
        const narrowed = {
          open: yield* invoke("echo.open", caller),
          read: yield* invoke("echo.read", caller),
        };
        yield* (yield* machine).forget(link.key, owner);
        const forgotten = yield* invoke("echo.open", caller);
        const stream = yield* subscribe("echo.open-ticks", caller);
        const { code } = yield* (yield* machine).pair({ level: "full-access", by: owner });
        yield* (yield* Devices.Devices)
          .admit(
            { key: link.key, binding: new Uint8Array(8), route: "direct", address: "a" },
            { _tag: "Redeem", code, name: "fsearch" },
            () => Effect.void,
          )
          .pipe(Effect.scoped);
        return {
          before,
          narrowed,
          forgotten,
          stream,
          pairedAsClient: yield* invoke("echo.open", caller),
        };
      }),
    );

    expect(result).toMatchObject({
      before: { level: "full-access" },
      narrowed: {
        open: { level: "auto-accept-edits" },
        read: { refused: "CommandFenced" },
      },
      forgotten: {
        refused: "LinkGone",
        message: "The link from fsearch that started this work was removed.",
      },
      stream: "The link from fsearch that started this work was removed.",
      pairedAsClient: { refused: "LinkGone" },
    });
  });

  it("lists to each MCP request only the tools its bearer may reach at its link's level now, and answers a fenced call with why", async () => {
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        yield* registerEcho;
        const link = yield* linkAt("full-access");
        const credentials = yield* Credentials.Credentials;
        const fenced = yield* credentials.issue(link.from("auto"));
        const agent = yield* credentials.issue({ who: "agent", level: "auto" });
        const sessions = {
          fenced: yield* Effect.promise(() => mcpSession(fenced.url, fenced.token)),
          agent: yield* Effect.promise(() => mcpSession(agent.url, agent.token)),
        };
        const linked = yield* credentials.issue(link.from("full-access"));
        const toolsOf = (issued: typeof linked) =>
          Effect.promise(() => mcpSession(issued.url, issued.token)).pipe(
            Effect.map((session) => session.tools),
          );
        const atFull = yield* toolsOf(linked);
        yield* (yield* machine).narrow(link.key, "auto-accept-edits", owner);
        const narrowed = yield* toolsOf(linked);
        yield* (yield* machine).forget(link.key, owner);
        return { ...sessions, linked: { atFull, narrowed, gone: yield* toolsOf(linked) } };
      }).pipe(Effect.scoped, Effect.provide(withHttp)),
    );

    expect(result).toEqual({
      fenced: { tools: ["echo_open"], read: { text: fencedText, isError: true } },
      agent: {
        tools: ["echo_approve", "echo_open", "echo_read"],
        read: { text: expect.stringContaining("agent"), isError: false },
      },
      linked: {
        atFull: ["echo_approve", "echo_open", "echo_read"],
        narrowed: ["echo_open"],
        gone: [],
      },
    });
  });

  it("lets only a link connection itself reach a command exposed to links, at its level and fence as usual, and lists it to no one else", async () => {
    const notExposed = {
      refused: "CommandNotExposed",
      message: "echo.receive is only for a machine linked to this one, calling over its link.",
    };
    const result = await run(
      Effect.gen(function* () {
        const link = yield* linkAt("full-access");
        const device = newKey();
        const others: Record<string, Caller> = {
          localPerson: owner,
          clientDevice: { who: "person", level: "full-access", device },
          agentDevice: { who: "agent", level: "full-access", device },
          localThreadAgent: { who: "agent", level: "full-access", thread: "thread-1" },
          linkThreadAgent: { ...link.from("full-access"), thread: "thread-2" },
          fencedLinkThreadAgent: { ...link.from("auto-accept-edits"), thread: "thread-3" },
        };
        const refused: Record<string, unknown> = {};
        for (const [name, caller] of Object.entries(others)) {
          refused[name] = {
            receive: yield* invoke("echo.receive", caller),
            listed: (yield* listed(caller)).filter(
              (id) => id.startsWith("echo.rec") || id.startsWith("echo.rep"),
            ),
          };
        }
        const full = link.connection("full-access");
        const fenced = link.connection("auto");
        const readOnly = link.connection("read-only");
        return {
          refused,
          full: {
            receive: yield* invoke("echo.receive", full),
            replace: yield* invoke("echo.replace", full),
            listed: yield* listed(full),
          },
          fenced: {
            receive: yield* invoke("echo.receive", fenced),
            replace: yield* invoke("echo.replace", fenced),
            listed: yield* listed(fenced),
          },
          readOnly: yield* invoke("echo.receive", readOnly),
        };
      }),
    );

    const none = { receive: notExposed, listed: [] };
    expect(result).toMatchObject({
      refused: {
        localPerson: none,
        clientDevice: none,
        agentDevice: none,
        localThreadAgent: none,
        linkThreadAgent: none,
        fencedLinkThreadAgent: none,
      },
      full: {
        receive: { level: "full-access", origin: { label: "fsearch" } },
        replace: { level: "full-access" },
        listed: ["echo.approve", "echo.open", "echo.read", "echo.receive", "echo.replace"],
      },
      fenced: {
        receive: { level: "auto-accept-edits", origin: { label: "fsearch" } },
        replace: { refused: "CommandFenced" },
        listed: ["echo.open", "echo.receive"],
      },
      readOnly: { refused: "CommandNotAllowed" },
    });
  });

  it("never offers or runs a command exposed to links as an MCP tool, whoever holds the credential", async () => {
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        yield* registerEcho;
        const link = yield* linkAt("full-access");
        const credentials = yield* Credentials.Credentials;
        const bearers: Record<string, Caller> = {
          localThreadAgent: { who: "agent", level: "full-access", thread: "thread-1" },
          linkThreadAgent: { ...link.from("full-access"), thread: "thread-2" },
          linkConnection: link.connection("full-access"),
        };
        const sessions: Record<string, unknown> = {};
        for (const [name, caller] of Object.entries(bearers)) {
          const issued = yield* credentials.issue(caller);
          const session = yield* Effect.promise(() =>
            mcpSession(issued.url, issued.token, "echo_receive"),
          );
          sessions[name] = {
            offered: session.tools.filter(
              (tool) => tool.startsWith("echo_rec") || tool.startsWith("echo_rep"),
            ),
            called: session.read,
          };
        }
        return sessions;
      }).pipe(Effect.scoped, Effect.provide(withHttp)),
    );

    const never = { offered: [], called: { error: true } };
    expect(result).toEqual({
      localThreadAgent: never,
      linkThreadAgent: never,
      linkConnection: never,
    });
  });
});

interface McpReply {
  readonly id?: number;
  readonly result?: {
    readonly tools?: ReadonlyArray<{ readonly name: string }>;
    readonly content?: ReadonlyArray<{ readonly text: string }>;
    readonly isError?: boolean;
  };
  readonly error?: { readonly message: string };
}

/** Opens an MCP session as the bearer of `token`, finds its echo tools with searchTools and calls `tool`. */
const mcpSession = async (url: string, token: string, tool = "echo_read") => {
  let nextId = 0;
  let headers: Record<string, string> = { authorization: `Bearer ${token}` };
  const send = async (method: string, params: object = {}) => {
    const id = nextId++;
    const response = await fetch(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        ...headers,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
    });
    const body = await response.text();
    const messages = response.headers.get("content-type")?.includes("text/event-stream")
      ? body.split("\n").flatMap((line) => (line.startsWith("data:") ? [line.slice(5)] : []))
      : [body];
    const reply = messages
      .map((message) => JSON.parse(message) as McpReply)
      .find((message) => message.id === id);
    return { reply, session: response.headers.get("mcp-session-id") };
  };
  const initialized = await send("initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "test", version: "0.0.0" },
  });
  headers = {
    ...headers,
    "mcp-session-id": initialized.session ?? "",
    "mcp-protocol-version": "2025-06-18",
  };
  const found = (await send("tools/call", { name: "searchTools", arguments: { query: "echo" } }))
    .reply?.result?.content?.[0]?.text;
  const tools =
    (JSON.parse(found ?? "{}") as { tools?: ReadonlyArray<{ name: string }> }).tools ?? [];
  const reply = (await send("tools/call", { name: tool, arguments: {} })).reply;
  const called = reply?.result;
  return {
    tools: tools.map((each) => each.name).toSorted(),
    read:
      reply?.error === undefined
        ? { text: called?.content?.[0]?.text, isError: called?.isError }
        : { error: true },
  };
};
