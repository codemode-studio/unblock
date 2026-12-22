import * as NodeChildProcess from "node:child_process";
import { once } from "node:events";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeReadline from "node:readline";
import * as NodeURL from "node:url";

import * as KernelClient from "@unblock/client";
import type { ExtensionStatus } from "@unblock/contracts/extension";
import { pairingLink, Reply } from "@unblock/contracts/machine";
import * as NodeSocket from "@effect/platform-node/NodeSocket";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { WebSocket, WebSocketServer } from "ws";

import * as Tls from "../src/channel/tls.ts";
import * as Identity from "../src/identity.ts";
import { socketPaths } from "../src/paths.ts";
import { dial } from "./channel-client.ts";
import { forwarding, terminating } from "./relay.ts";
import "./fake-claude.ts";
import "./fake-codex.ts";
import "./fake-tailscale.ts";
import { steadyPort } from "./steady-port.ts";

const REPO = NodeURL.fileURLToPath(new URL("../../../", import.meta.url));
const MAIN = NodePath.join(REPO, "apps/cli/src/main.ts");
const SCRATCH = NodePath.join(REPO, ".scratch", "tmp");

const children: Array<NodeChildProcess.ChildProcess> = [];
const homes: Array<string> = [];

afterEach(async () => {
  await Promise.all(
    children.splice(0).map((child) => {
      if (child.exitCode !== null || child.signalCode !== null) return undefined;
      const exited = new Promise((resolve) => child.once("exit", resolve));
      child.kill();
      return exited;
    }),
  );
  for (const home of homes.splice(0)) NodeFS.rmSync(home, { recursive: true, force: true });
});

/** An empty home under `.scratch/tmp`, removed after the test. */
const newHome = (name: string) => {
  NodeFS.mkdirSync(SCRATCH, { recursive: true });
  const home = NodeFS.mkdtempSync(NodePath.join(SCRATCH, `machines-${name}-`));
  homes.push(home);
  return home;
};

/** A kernel on `home`, stopped after the test. */
const startKernel = async (name: string, home = newHome(name)) => {
  const kernel = NodeChildProcess.spawn(process.execPath, [MAIN, "serve"], {
    env: { ...process.env, UNBLOCK_HOME: home },
    stdio: ["ignore", "pipe", "inherit"],
  });
  children.push(kernel);
  const lines = NodeReadline.createInterface({ input: kernel.stdout! });
  await new Promise<void>((resolve, reject) => {
    lines.on("line", (line) => {
      if (line.includes("Kernel listening")) resolve();
    });
    kernel.once("exit", (code) => reject(new Error(`The kernel exited with code ${code}.`)));
  });
  const run = <A, E>(effect: Effect.Effect<A, E, KernelClient.KernelClient | Scope.Scope>) =>
    Effect.runPromise(
      effect.pipe(
        Effect.provide(
          KernelClient.layerLocalSocket.pipe(
            Layer.provide(NodeSocket.layerNet({ path: socketPaths(home).socket })),
          ),
        ),
        Effect.scoped,
      ),
    );
  return { home, process: kernel, run };
};

const invoke = (id: string, input: unknown = {}) =>
  Effect.gen(function* () {
    const client = yield* KernelClient.KernelClient;
    return yield* client["command.invoke"]({ id, input });
  });

interface Status {
  readonly machine: string;
  readonly name: string;
  readonly listen:
    | { readonly _tag: "Off" }
    | { readonly _tag: "Listening"; readonly url: string }
    | { readonly _tag: "Failed"; readonly reason: string; readonly message: string };
}

const status = Effect.map(invoke("machines.status"), (output) => output as Status);

const listenOn = (port: number, enabled = true) =>
  invoke("settings.set", {
    id: "machines.listen",
    value: { enabled, host: "127.0.0.1", port },
  });

/** Waits until the extension statuses the kernel reports satisfy `predicate`. */
const until = (predicate: (extensions: ReadonlyMap<string, ExtensionStatus>) => boolean) =>
  Effect.gen(function* () {
    const client = yield* KernelClient.KernelClient;
    yield* client["extension.watch"]().pipe(
      Stream.scan(
        () => new Map<string, ExtensionStatus>(),
        (current, event) => {
          if (event._tag === "Snapshot") {
            return new Map(event.extensions.map((extension) => [extension.id, extension]));
          }
          const next = new Map(current);
          if (event._tag === "Removed") next.delete(event.id);
          else next.set(event.status.id, event.status);
          return next;
        },
      ),
      Stream.drop(1),
      Stream.filter(predicate),
      Stream.runHead,
    );
  });

/** Whether anything accepts a TCP connection on `port`. */
const accepts = (port: number) =>
  new Promise<boolean>((resolve) => {
    const socket = NodeNet.connect(port, "127.0.0.1");
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("error", () => resolve(false));
  });

const portOf = (url: string) => Number(new URL(url).port);
const decodeReply = Schema.decodeUnknownSync(Schema.fromJsonString(Reply));

describe("the machines extension", () => {
  it("listens for no one until told to, and reports a taken port while the kernel and its socket keep working", async () => {
    const a = await startKernel("a");
    const taken = NodeNet.createServer();
    await new Promise<void>((resolve) => taken.listen(0, "127.0.0.1", resolve));
    const port = (taken.address() as NodeNet.AddressInfo).port;
    try {
      const result = await a.run(
        Effect.gen(function* () {
          const byDefault = (yield* status).listen;
          yield* listenOn(port);
          const whileTaken = (yield* status).listen;
          const themes = yield* invoke("themes.list");
          yield* listenOn(0);
          const freed = (yield* status).listen;
          return { byDefault, whileTaken, themesAnswer: Array.isArray(themes), freed };
        }),
      );

      expect(result).toEqual({
        byDefault: { _tag: "Off" },
        whileTaken: {
          _tag: "Failed",
          reason: "in-use",
          message: `127.0.0.1:${port} is already in use. Choose another port in the machines.listen setting.`,
        },
        themesAnswer: true,
        freed: { _tag: "Listening", url: expect.stringMatching(/^ws:\/\/127\.0\.0\.1:\d+\/ws$/) },
      });
    } finally {
      taken.close();
    }
  });

  it("closes its listener and every device's connection when it is unloaded, and listens again when it comes back", async () => {
    const a = await startKernel("a");
    const client = Effect.runSync(Identity.load(NodePath.join(a.home, "device", "client.key")));
    const context = Effect.runSync(Tls.secureContext(client));
    const override = NodePath.join(a.home, "spaces", "default", "extensions", "machines");

    const port = await steadyPort(22_000);

    const result = await a.run(
      Effect.gen(function* () {
        yield* listenOn(port);
        const before = yield* status;
        if (before.listen._tag !== "Listening") return yield* Effect.die(before.listen);
        const url = before.listen.url;
        const { code } = (yield* invoke("machines.pair")) as { code: string };
        const device = yield* Effect.orDie(dial(url, context));
        yield* device.send(`${JSON.stringify({ _tag: "Redeem", code, name: "fsearch" })}\n`);
        const paired = decodeReply(yield* Effect.orDie(device.reply))._tag;

        NodeFS.mkdirSync(NodePath.join(override, "src"), { recursive: true });
        NodeFS.writeFileSync(
          NodePath.join(override, "src", "index.ts"),
          'import { Extension } from "@unblock/sdk";\nimport * as Effect from "effect/Effect";\n\nexport default Extension.make({ activate: Effect.void });\n',
        );
        NodeFS.writeFileSync(
          NodePath.join(override, "extension.json"),
          JSON.stringify({ name: "No machines", version: "9.9.9" }),
        );
        yield* until((all) => all.get("machines")?.version === "9.9.9");
        yield* Effect.promise(() => device.closed);
        const unloaded = {
          statusCommand: (yield* Effect.flip(status))._tag,
          listening: yield* Effect.promise(() => accepts(port)),
        };

        NodeFS.rmSync(override, { recursive: true });
        yield* until((all) => all.get("machines")?.source === "builtin");
        const after = yield* status;
        if (after.listen._tag !== "Listening") return yield* Effect.die(after.listen);
        const again = yield* Effect.orDie(dial(after.listen.url, context));
        yield* again.send('{"_tag":"Connect"}\n');
        const reconnected = decodeReply(yield* Effect.orDie(again.reply))._tag;
        again.ws.terminate();
        return { paired, unloaded, relistened: portOf(after.listen.url), reconnected };
      }),
    );

    expect(result).toEqual({
      paired: "Accepted",
      unloaded: { statusCommand: "CommandNotFound", listening: false },
      relistened: port,
      reconnected: "Accepted",
    });
  });
});

const LOOPBACK_ROUTE = NodeURL.fileURLToPath(new URL("./fixtures/loopback-route", import.meta.url));
const routeFolder = (home: string) =>
  NodePath.join(home, "spaces", "default", "extensions", "loopback-route");

/** Copies the loopback route into `home`'s space as a user's extension, its manifest last. */
const installRoute = (home: string) => {
  const target = routeFolder(home);
  NodeFS.cpSync(NodePath.join(LOOPBACK_ROUTE, "src"), NodePath.join(target, "src"), {
    recursive: true,
  });
  NodeFS.copyFileSync(
    NodePath.join(LOOPBACK_ROUTE, "extension.json"),
    NodePath.join(target, "extension.json"),
  );
};

interface RouteAddress {
  readonly route: string;
  readonly url: string;
  readonly order: number;
}

interface RouteState {
  readonly id: string;
  readonly status:
    | { readonly _tag: "Off" }
    | { readonly _tag: "Unavailable"; readonly reason: string; readonly message: string }
    | { readonly _tag: "Ready"; readonly addresses: ReadonlyArray<RouteAddress> };
}

/** The routes `machines.routes` reports once they satisfy `predicate`. */
const routesWhen = (predicate: (routes: ReadonlyArray<RouteState>) => boolean) =>
  Effect.gen(function* () {
    const client = yield* KernelClient.KernelClient;
    const found = yield* client["stream.subscribe"]({ id: "machines.routes", input: {} }).pipe(
      Stream.map(({ item }) => item as ReadonlyArray<RouteState>),
      Stream.filter(predicate),
      Stream.runHead,
    );
    return Option.getOrThrow(found);
  });

const loopback = (routes: ReadonlyArray<RouteState>) =>
  routes.find((route) => route.id === "loopback-route")?.status;

const exposeLoopback = (port: number, enabled = true) =>
  invoke("settings.set", { id: "loopback-route.expose", value: { enabled, port } });

/** The URL the loopback route listens on, once it is Ready. */
const loopbackUrl = Effect.gen(function* () {
  const ready = loopback(yield* routesWhen((routes) => loopback(routes)?._tag === "Ready"));
  return ready?._tag === "Ready" ? (ready.addresses[0]?.url ?? "") : "";
});

interface Listed {
  readonly devices: ReadonlyArray<{ readonly id: string; readonly lastRoute?: string }>;
  readonly requests: ReadonlyArray<Record<string, unknown>>;
}

/** A port outside every ephemeral range, which nothing here listens on or is ever given. */
const NEVER_ANSWERS = 1;

describe("routes to the machine", () => {
  it("listens where a route says, labels what arrives with the route, hints only to full access, and closes the route's listeners with its extension", async () => {
    const a = await startKernel("a");
    const key = (name: string) =>
      Effect.runSync(
        Tls.secureContext(
          Effect.runSync(Identity.load(NodePath.join(a.home, "device", `${name}.key`))),
        ),
      );
    installRoute(a.home);
    const port = await steadyPort(22_000);

    const loaded = await a.run(
      Effect.gen(function* () {
        const before = loopback(yield* routesWhen((routes) => loopback(routes) !== undefined));
        yield* exposeLoopback(port);
        const url = yield* loopbackUrl;
        const shown = (yield* status) as Status & { addresses: ReadonlyArray<RouteAddress> };

        const { code } = (yield* invoke("machines.pair")) as { code: string };
        const device = yield* Effect.orDie(dial(url, key("client")));
        yield* device.send(`${JSON.stringify({ _tag: "Redeem", code, name: "fsearch" })}\n`);
        const paired = decodeReply(yield* Effect.orDie(device.reply))._tag;

        const asking = yield* Effect.orDie(dial(url, key("asking")));
        yield* asking.send('{"_tag":"Request","name":"vorea"}\n');
        const waiting = decodeReply(yield* Effect.orDie(asking.reply))._tag;
        const listed = (yield* invoke("machines.devices")) as Listed;
        asking.ws.terminate();
        return { before, url, shown, device, paired, waiting, listed };
      }),
    );
    const { code: readOnly } = (await a.run(invoke("machines.pair", { level: "read-only" }))) as {
      code: string;
    };
    const b = newHome("b");
    const connected = await connectWith(b, loaded.url, readOnly, "--as", "a");
    const asRemote = JSON.parse(
      (await un(b, "run", "--machine", "a", "machines.status")).stdout,
    ) as {
      addresses: ReadonlyArray<RouteAddress>;
    };

    NodeFS.rmSync(routeFolder(a.home), { recursive: true });
    const unloaded = await a.run(
      Effect.gen(function* () {
        const routes = yield* routesWhen((all) => loopback(all) === undefined);
        yield* Effect.promise(() => loaded.device.closed);
        return {
          listening: yield* Effect.promise(() => accepts(port)),
          routes: routes.map((route) => route.id),
        };
      }),
    );

    installRoute(a.home);
    const reloaded = await a.run(
      Effect.gen(function* () {
        const settled = loopback(
          yield* routesWhen((routes) => {
            const found = loopback(routes);
            return (
              found?._tag === "Ready" ||
              (found?._tag === "Unavailable" && found.reason === "port-taken")
            );
          }),
        );
        if (settled?._tag !== "Ready") return settled;
        const url = settled.addresses[0]?.url ?? "";
        const again = yield* Effect.orDie(dial(url, key("client")));
        yield* again.send('{"_tag":"Connect"}\n');
        const reply = decodeReply(yield* Effect.orDie(again.reply))._tag;
        again.ws.terminate();
        return reply;
      }),
    );

    expect({
      before: loaded.before,
      shown: { listen: loaded.shown.listen, addresses: loaded.shown.addresses },
      paired: loaded.paired,
      waiting: loaded.waiting,
      lastRoute: loaded.listed.devices.map((device) => device.lastRoute),
      request: loaded.listed.requests.map(({ route, address, hint }) => ({ route, address, hint })),
      connected: connected.code,
      remoteAddresses: asRemote.addresses,
      unloaded,
      reloaded,
    }).toEqual({
      before: { _tag: "Off" },
      shown: {
        listen: { _tag: "Off" },
        addresses: [{ route: "loopback-route", url: loaded.url, order: 5 }],
      },
      paired: "Accepted",
      waiting: "Waiting",
      lastRoute: ["loopback-route"],
      request: [{ route: "loopback-route", address: "127.0.0.1", hint: "loopback says 127.0.0.1" }],
      connected: 0,
      remoteAddresses: [],
      unloaded: { listening: false, routes: ["tailscale"] },
      reloaded: "Accepted",
    });
    expect(loaded.url).toMatch(/^ws:\/\/127\.0\.0\.1:[1-9]\d*\/ws$/);
  });

  it("reports a route's taken port in the route's words, serves a route on machines.listen's own listener at the same address, which keeps its label and its devices as the route goes off", async () => {
    const a = await startKernel("a");
    const taken = NodeNet.createServer();
    await new Promise<void>((resolve) => taken.listen(0, "127.0.0.1", resolve));
    const takenPort = (taken.address() as NodeNet.AddressInfo).port;
    const client = Effect.runSync(
      Tls.secureContext(Effect.runSync(Identity.load(NodePath.join(a.home, "device", "c.key")))),
    );
    installRoute(a.home);
    const shared = await steadyPort(22_000);
    const lastRoute = Effect.map(
      invoke("machines.devices"),
      (listed) => (listed as Listed).devices[0]?.lastRoute,
    );

    try {
      const result = await a.run(
        Effect.gen(function* () {
          yield* routesWhen((routes) => loopback(routes) !== undefined);
          yield* exposeLoopback(takenPort);
          const blocked = loopback(
            yield* routesWhen((routes) => {
              const found = loopback(routes);
              return found?._tag === "Unavailable" && found.message.startsWith("Loopback says");
            }),
          );

          yield* listenOn(shared);
          const listen = (yield* status).listen;
          yield* exposeLoopback(shared);
          const url = yield* loopbackUrl;
          const { code } = (yield* invoke("machines.pair")) as { code: string };
          const device = yield* Effect.orDie(dial(url, client));
          yield* device.send(`${JSON.stringify({ _tag: "Redeem", code, name: "fsearch" })}\n`);
          yield* Effect.orDie(device.reply);
          const viaShared = yield* lastRoute;

          yield* exposeLoopback(shared, false);
          yield* routesWhen((routes) => loopback(routes)?._tag === "Off");
          const again = yield* Effect.orDie(dial(url, client));
          yield* again.send('{"_tag":"Connect"}\n');
          yield* Effect.orDie(again.reply);
          const connections = (
            (yield* invoke("machines.devices")) as {
              devices: ReadonlyArray<{ connections: number }>;
            }
          ).devices[0]?.connections;
          const afterwards = yield* lastRoute;
          again.ws.terminate();
          device.ws.terminate();
          return { blocked, url, listen, viaShared, connections, afterwards };
        }),
      );

      expect(result).toEqual({
        blocked: {
          _tag: "Unavailable",
          reason: "port-taken",
          message: `Loopback says 127.0.0.1:${takenPort} belongs to another program.`,
        },
        url: `ws://127.0.0.1:${shared}/ws`,
        listen: { _tag: "Listening", url: `ws://127.0.0.1:${shared}/ws` },
        viaShared: "direct",
        connections: 2,
        afterwards: "direct",
      });
    } finally {
      taken.close();
    }
  });
});

describe("finding machines, bounded", () => {
  it("lists at most 256 machines per route, saying how many it left out, and probes again on refresh only for full access on this machine, never for a paired device", async () => {
    const { a, b } = await paired("read-only");
    let probes = 0;
    const web = NodeNet.createServer((socket) => {
      probes += 1;
      socket.once("data", () => socket.end("HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\n\r\n"));
    });
    await new Promise<void>((resolve) => web.listen(0, "127.0.0.1", resolve));
    const webUrl = `ws://127.0.0.1:${(web.address() as NodeNet.AddressInfo).port}/ws`;
    const offline = Array.from({ length: 300 }, (_, index) => ({
      name: `bot-box-${index}`,
      addresses: [`ws://127.0.0.1:${7300 + index}/ws`],
      online: false,
    }));
    installRoute(a.home);
    try {
      const found = (await a.run(
        Effect.gen(function* () {
          yield* routesWhen((routes) => loopback(routes) !== undefined);
          yield* invoke("settings.set", {
            id: "loopback-route.peers",
            value: [{ name: "web", addresses: [webUrl], online: true }, ...offline],
          });
          return yield* invoke("machines.nearby");
        }),
      )) as { machines: ReadonlyArray<{ name: string }>; leftOut?: ReadonlyArray<object> };
      const first = probes;
      const remote = await un(
        b,
        "run",
        "--machine",
        "a",
        "machines.nearby",
        "--input",
        '{"refresh":true}',
      );
      const afterRemote = probes;
      await a.run(invoke("machines.nearby", { refresh: true }));

      expect({
        listed: found.machines.length,
        last: found.machines.at(-1)?.name,
        leftOut: found.leftOut,
      }).toEqual({
        listed: 256,
        last: "bot-box-254",
        leftOut: [{ route: "loopback-route", count: 45 }],
      });
      expect({ first, remote: remote.code, afterRemote, afterLocal: probes }).toEqual({
        first: 1,
        remote: 0,
        afterRemote: 1,
        afterLocal: 2,
      });
    } finally {
      web.close();
    }
  });
});

interface Ran {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

/**
 * Starts `un` on `home`, with `input` on its stdin when given, which is
 * otherwise empty, or a pipe held open and never written to with `holdStdin`.
 */
const spawnUnblock = (
  home: string,
  args: ReadonlyArray<string>,
  options: {
    readonly input?: string;
    readonly holdStdin?: boolean;
    readonly env?: Record<string, string>;
  } = {},
) => {
  const child = NodeChildProcess.spawn(process.execPath, [MAIN, ...args], {
    env: { ...process.env, UNBLOCK_HOME: home, UNBLOCK_MACHINE: "", ...options.env },
    stdio: [
      options.input === undefined && options.holdStdin !== true ? "ignore" : "pipe",
      "pipe",
      "pipe",
    ],
  });
  if (options.input !== undefined) child.stdin!.end(options.input);
  children.push(child);
  return child;
};

/** How `child` ended, and all it printed. */
const finished = (child: NodeChildProcess.ChildProcess) =>
  new Promise<Ran>((resolve) => {
    let stdout = "";
    let stderr = "";
    child.stdout!.on("data", (chunk) => {
      stdout += String(chunk);
    });
    child.stderr!.on("data", (chunk) => {
      stderr += String(chunk);
    });
    child.once("close", (code) => resolve({ code, stdout, stderr }));
  });

/** Runs `un` on `home` to its end. */
const un = (home: string, ...args: ReadonlyArray<string>) => finished(spawnUnblock(home, args));

/** Pairs `home` with the machine at `url`, piping `code` in as a person would paste it. */
const connectWith = (home: string, url: string, code: string, ...args: ReadonlyArray<string>) =>
  finished(spawnUnblock(home, ["connect", url, ...args], { input: `${code}\n` }));

/** The lines a stream prints, each read once, in order. */
const linesOf = (stream: NodeJS.ReadableStream) => {
  const lines: Array<string> = [];
  const waiting: Array<(line: string) => void> = [];
  NodeReadline.createInterface({ input: stream }).on("line", (line) => {
    const next = waiting.shift();
    if (next === undefined) lines.push(line);
    else next(line);
  });
  return () =>
    new Promise<string>((resolve) => {
      const line = lines.shift();
      if (line === undefined) waiting.push(resolve);
      else resolve(line);
    });
};

/** Starts `un` on `home`, to read its lines while it runs and its exit with what it said last. */
const running = (home: string, ...args: ReadonlyArray<string>) => {
  const child = spawnUnblock(home, args);
  const stdout = linesOf(child.stdout!);
  const stderr = linesOf(child.stderr!);
  const exited = new Promise<number | null>((resolve) => child.once("close", resolve));
  return { child, stdout, stderr, exited };
};

/** Kernel `a` listening, and a home `b` paired with it as `a` at `level`. */
const paired = async (level: string) => {
  const a = await startKernel("a");
  await a.run(listenOn(0));
  const pairing = await un(a.home, "pair", "--level", level);
  const [code = "", , ready = ""] = pairing.stdout.trim().split("\n");
  const url = ready.split(" ").at(-1) ?? "";
  const b = newHome("b");
  const connected = await connectWith(b, url, code, "--as", "a");
  return { a, b, url, code, pairing, connected };
};

const firstAccess = Effect.gen(function* () {
  const client = yield* KernelClient.KernelClient;
  return yield* client["stream.subscribe"]({ id: "machines.access", input: {} }).pipe(
    Stream.runHead,
  );
});

const UNPAIRED =
  "This device isn't paired with this machine. Pair it with a code from `un pair` there, or `un connect <address> --request`.\n";
const modeOf = (path: string) => NodeFS.statSync(path).mode & 0o777;
const PHRASE = "[A-Z2-7]{4}-[A-Z2-7]{4}-[A-Z2-7]{4}-[A-Z2-7]";

describe("the un command as a remote client", () => {
  it("pairs with a code, then runs and watches the machine's commands as a local run prints them", async () => {
    const { a, b, url, code, pairing, connected } = await paired("auto");
    const local = await un(a.home, "run", "themes.list");
    const remote = await un(b, "run", "--machine", "a", "themes.list");
    const byAddress = await un(b, "ext", "list", "--machine", url);
    const watch = running(b, "watch", "--machine", "a", "settings.changes");
    const first = JSON.parse(await watch.stdout()) as { item: { _tag: string } };

    expect({
      pairing: pairing.stdout.split("\n").slice(1),
      pairingNote: pairing.stderr,
      connected,
      remote,
      byAddress: byAddress.stdout.includes("machines 0.1.0  active  builtin"),
      watched: first.item._tag,
      known: JSON.parse(NodeFS.readFileSync(NodePath.join(b, "machines.json"), "utf8")),
      modes: {
        known: modeOf(NodePath.join(b, "machines.json")),
        home: modeOf(b),
        key: modeOf(NodePath.join(b, "identity", "client.key")),
        identity: modeOf(NodePath.join(b, "identity")),
      },
    }).toEqual({
      pairing: [
        expect.stringMatching(/^Pairs one device at auto until \d\d:\d\d:\d\d\.$/),
        `On the device: un connect ${url}`,
        "Or run `un connect -` there and paste this link:",
        pairingLink([url], code),
        "",
      ],
      pairingNote:
        "The kernel chose this port when it started, so the address changes when it restarts. Set a port in the machines.listen setting to keep it.\n",
      connected: {
        code: 0,
        stdout: `Paired with ${NodeOS.hostname()} as a, at auto. Use it with --machine a.\n`,
        stderr: "",
      },
      remote: { code: 0, stdout: local.stdout, stderr: "" },
      byAddress: true,
      watched: "Snapshot",
      known: {
        version: 1,
        machines: [
          {
            alias: "a",
            id: expect.stringMatching(/^ed25519:/),
            url,
            addresses: [{ url, route: "given", order: 0 }],
            level: "auto",
            pairedAt: expect.any(Number),
          },
        ],
      },
      modes: { known: 0o600, home: 0o700, key: 0o600, identity: 0o700 },
    });
    expect(code).toMatch(/^un1-/);
  });

  it("stops counting a device's connection once its command has ended", async () => {
    const { a, b } = await paired("read-only");
    const result = await a.run(
      Effect.gen(function* () {
        const client = yield* KernelClient.KernelClient;
        const subscribed = yield* Deferred.make<void>();
        const released = yield* client["stream.subscribe"]({
          id: "machines.access",
          input: {},
        }).pipe(
          Stream.tap(() => Deferred.succeed(subscribed, undefined)),
          Stream.map(({ item }) => item as { _tag: string; device?: { connections: number } }),
          Stream.filter((event) => event._tag === "DeviceChanged"),
          Stream.dropWhile((event) => event.device?.connections === 0),
          Stream.filter((event) => event.device?.connections === 0),
          Stream.runHead,
          Effect.forkScoped,
        );
        yield* Deferred.await(subscribed);
        const ran = yield* Effect.promise(() => un(b, "run", "--machine", "a", "themes.list"));
        return { ran: ran.code, released: Option.isSome(yield* Fiber.join(released)) };
      }),
    );

    expect(result).toEqual({ ran: 0, released: true });
  });

  it("pairs a device on request when someone with full access compares its phrase and approves it from another device", async () => {
    const { a, b, url } = await paired("full-access");
    const c = newHome("c");
    const asking = running(c, "connect", url, "--request", "--as", "a", "--name", "vorea");
    const shown = await asking.stderr();
    const listed = await a.run(firstAccess);
    const waiting = await un(b, "approve", "--machine", "a");
    const [request = ""] = waiting.stdout.split("  ");
    const approved = await un(b, "approve", "--machine", "a", request, "--level", "full-access");
    const exit = await asking.exited;
    const ran = await un(c, "run", "--machine", "a", "machines.status");

    const snapshot = Option.getOrThrow(listed).item as {
      requests: ReadonlyArray<{ phrase: string; name: string }>;
    };
    expect({
      shown,
      listed: snapshot.requests.map(({ name, phrase }) => ({ name, phrase })),
      approved: approved.stdout,
      exit,
      ran: ran.code,
    }).toEqual({
      shown: expect.stringMatching(new RegExp(`^Compare this phrase on the machine: ${PHRASE}$`)),
      listed: [{ name: "vorea", phrase: shown.split(": ")[1] }],
      approved: "Approved vorea at full-access.\n",
      exit: 0,
      ran: 0,
    });
    expect(waiting.stdout).toContain(
      `  "vorea"  phrase ${shown.split(": ")[1]}  via direct from 127.0.0.1  until `,
    );
  });

  it("shows a waiting request's phrase and address only at full access, and escapes control characters in what another machine sends", async () => {
    const { a, b, url } = await paired("read-only");
    const asking = running(newHome("c"), "connect", url, "--request", "--name", "vorea");
    const shown = (await asking.stderr()).split(": ")[1];
    const local = (await a.run(invoke("machines.devices"))) as {
      requests: ReadonlyArray<{ phrase?: string; address?: string }>;
    };
    const remote = await un(b, "run", "--machine", "a", "machines.devices");
    const watch = running(b, "watch", "--machine", "a", "machines.access");
    const snapshot = JSON.parse(await watch.stdout()) as {
      item: { requests: ReadonlyArray<{ name: string; phrase?: string }> };
    };
    await a.run(
      invoke("settings.set", { id: "agent-claude.launchArguments", value: "--x \u009b2J\u202e" }),
    );
    const setting = await un(
      b,
      "run",
      "--machine",
      "a",
      "settings.get",
      "--input",
      '{"id":"agent-claude.launchArguments"}',
    );
    const unknown = await un(b, "run", "--machine", "a", "no.such\u001b[2J");

    expect({
      local: local.requests.map(({ phrase, address }) => ({ phrase, address })),
      remote: (JSON.parse(remote.stdout) as { requests: ReadonlyArray<object> }).requests.map(
        (request) => Object.keys(request).toSorted(),
      ),
      watched: snapshot.item.requests.map((request) => Object.keys(request).toSorted()),
      setting:
        setting.stdout.includes('"--x \\u009b2J\\u202e"') && !/[\u009b\u202e]/.test(setting.stdout),
      unknown: unknown.stderr,
    }).toEqual({
      local: [{ phrase: shown, address: "127.0.0.1" }],
      remote: [["device", "expiresAt", "id", "name", "route"]],
      watched: [["device", "expiresAt", "id", "name", "route"]],
      setting: true,
      unknown: "No command named no.such\\u001b[2J.\n",
    });
    expect(snapshot.item.requests[0]?.name).toBe("vorea");
  });

  it("ends a device's watch when its access is narrowed or it is forgotten, and says why", async () => {
    const { a, b } = await paired("full-access");
    const devices = (await a.run(invoke("machines.devices"))) as {
      devices: ReadonlyArray<{ id: string }>;
    };
    const device = devices.devices[0]?.id;

    const first = running(b, "watch", "--machine", "a", "settings.changes");
    await first.stdout();
    await a.run(invoke("machines.narrow", { device, level: "read-only" }));
    const narrowed = { code: await first.exited, said: await first.stderr() };
    const write = await un(
      b,
      "run",
      "--machine",
      "a",
      "settings.set",
      "--input",
      '{"id":"themes.selected","value":"dark"}',
    );

    const second = running(b, "watch", "--machine", "a", "settings.changes");
    await second.stdout();
    await a.run(invoke("machines.forget", { device }));
    const forgotten = { code: await second.exited, said: await second.stderr() };
    const after = await un(b, "run", "--machine", "a", "themes.list");

    expect({ narrowed, write, forgotten, after }).toEqual({
      narrowed: {
        code: 1,
        said: "The connection to a ended. This device now has read-only there; run the command again.",
      },
      write: {
        code: 1,
        stdout: "",
        stderr: "settings.set needs the full-access level; this caller has read-only.\n",
      },
      forgotten: { code: 1, said: UNPAIRED.trim() },
      after: { code: 1, stdout: "", stderr: UNPAIRED },
    });
  });

  it("tells a device unused for thirty days that its link expired", async () => {
    const day = 24 * 60 * 60 * 1000;
    const d = newHome("d");
    const e = newHome("e");
    const kernelKey = Effect.runSync(Identity.load(NodePath.join(d, "identity", "kernel.key")));
    const deviceKey = Effect.runSync(Identity.load(NodePath.join(e, "identity", "client.key")));
    NodeFS.mkdirSync(NodePath.join(d, "access"), { mode: 0o700 });
    NodeFS.writeFileSync(
      NodePath.join(d, "access", "devices.json"),
      JSON.stringify({
        version: 1,
        devices: [
          {
            id: deviceKey.id,
            name: "bot-box",
            level: "read-only",
            pairedAt: Date.now() - 40 * day,
            pairedBy: "code",
            grantedBy: "local",
            lastUsedAt: Date.now() - 31 * day,
          },
        ],
      }),
      { mode: 0o600 },
    );
    const kernel = await startKernel("d", d);
    await kernel.run(listenOn(0));
    const { listen } = await kernel.run(status);
    NodeFS.writeFileSync(
      NodePath.join(e, "machines.json"),
      JSON.stringify({
        version: 1,
        machines: [
          {
            alias: "d",
            id: kernelKey.id,
            url: listen._tag === "Listening" ? listen.url : "",
            level: "read-only",
            pairedAt: Date.now() - 40 * day,
          },
        ],
      }),
      { mode: 0o600 },
    );

    expect(await un(e, "run", "--machine", "d", "themes.list")).toEqual({
      code: 1,
      stdout: "",
      stderr: "This device's link expired after thirty days unused. Pair it again.\n",
    });
  });

  it("pairs a known machine again with a piped code or a request, widening its level under a new alias in place of its old record, and says so", async () => {
    const { a, b, url } = await paired("read-only");
    const { code } = (await a.run(invoke("machines.pair", { level: "auto" }))) as { code: string };
    const withCode = await connectWith(b, url, code, "--as", "home");
    const asking = running(b, "connect", url, "--request");
    await asking.stderr();
    const listed = Option.getOrThrow(await a.run(firstAccess)).item as {
      requests: ReadonlyArray<{ id: string }>;
    };
    await a.run(
      invoke("machines.approve", { request: listed.requests[0]?.id, level: "full-access" }),
    );
    await asking.exited;
    const requested = await asking.stdout();
    const devices = (await a.run(invoke("machines.devices"))) as {
      devices: ReadonlyArray<{ level: string }>;
    };
    const known = JSON.parse(NodeFS.readFileSync(NodePath.join(b, "machines.json"), "utf8")) as {
      machines: ReadonlyArray<{ alias: string; level: string }>;
    };

    expect({
      withCode,
      requested,
      devices: devices.devices.map((device) => device.level),
      known: known.machines.map(({ alias, level }) => ({ alias, level })),
    }).toEqual({
      withCode: {
        code: 0,
        stdout:
          "Paired again with home, now at auto (was read-only).\nIt replaces a, saved here for the same machine or address.\n",
        stderr: "",
      },
      requested: "Paired again with home, now at full-access (was auto).",
      devices: ["full-access"],
      known: [{ alias: "home", level: "full-access" }],
    });
  });

  it("tries a machine's saved addresses in order, past one it can't reach and one where another machine answers, which it drops", async () => {
    const { b, url } = await paired("read-only");
    const c = await startKernel("c");
    await c.run(listenOn(0));
    const elsewhere = await c.run(status);
    const otherUrl = elsewhere.listen._tag === "Listening" ? elsewhere.listen.url : "";
    const dead = `ws://127.0.0.1:${NEVER_ANSWERS}/ws`;
    const alsoDead = `ws://127.0.0.1:${NEVER_ANSWERS + 1}/ws`;
    const file = NodePath.join(b, "machines.json");
    const withAddresses = (urls: ReadonlyArray<string>) => {
      const known = JSON.parse(NodeFS.readFileSync(file, "utf8")) as {
        machines: Array<{ url: string; addresses?: ReadonlyArray<object> }>;
      };
      known.machines[0]!.url = urls[0]!;
      known.machines[0]!.addresses = urls.map((address) => ({
        url: address,
        route: "direct",
        order: 0,
      }));
      NodeFS.writeFileSync(file, JSON.stringify(known), { mode: 0o600 });
    };
    const savedUrls = () =>
      (
        JSON.parse(NodeFS.readFileSync(file, "utf8")) as {
          machines: ReadonlyArray<{ addresses: ReadonlyArray<{ url: string }> }>;
        }
      ).machines[0]?.addresses.map((address) => address.url);

    withAddresses([dead, otherUrl, url]);
    const ran = await un(b, "run", "--machine", "a", "themes.list");
    const kept = savedUrls();
    withAddresses([dead, alsoDead]);
    const unreached = await un(b, "run", "--machine", "a", "themes.list");

    expect({ ran: { code: ran.code, stderr: ran.stderr }, kept, unreached }).toEqual({
      ran: {
        code: 0,
        stderr: `Another machine answers at ${otherUrl} now, so it is no longer saved for a.\n`,
      },
      kept: [dead, url],
      unreached: {
        code: 1,
        stdout: "",
        stderr: `Can't reach a at any saved address (${dead}, ${alsoDead}). If its address changed, run \`un connect <new address>\`; the pairing is kept.\n`,
      },
    });
  });

  it("connects to a machine it already paired with at its new address, sending no code and not waiting on a pipe left open, and saves the address", async () => {
    const { a, b } = await paired("read-only");
    const devices = Effect.map(invoke("machines.devices"), (listed) =>
      (listed as { devices: ReadonlyArray<{ id: string; pairedAt: number }> }).devices.map(
        ({ id, pairedAt }) => ({ id, pairedAt }),
      ),
    );
    const before = await a.run(devices);
    await a.run(listenOn(0, false));
    const stale = await un(b, "run", "--machine", "a", "themes.list");
    await a.run(listenOn(0));
    const listen = (await a.run(status)).listen;
    const moved = listen._tag === "Listening" ? portOf(listen.url) : 0;
    const again = await finished(
      spawnUnblock(b, ["connect", `127.0.0.1:${moved}`], { holdStdin: true }),
    );
    const ran = await un(b, "run", "--machine", "a", "themes.list");
    const known = JSON.parse(NodeFS.readFileSync(NodePath.join(b, "machines.json"), "utf8")) as {
      machines: ReadonlyArray<{ alias: string; url: string }>;
    };

    expect({
      stale: stale.code,
      again,
      ran: ran.code,
      devices: await a.run(devices),
      known: known.machines.map(({ alias, url }) => ({ alias, url })),
    }).toEqual({
      stale: 1,
      again: { code: 0, stdout: "Already paired with a; its address is updated.\n", stderr: "" },
      ran: 0,
      devices: before,
      known: [{ alias: "a", url: `ws://127.0.0.1:${moved}/ws` }],
    });
  });

  it("ends at once on Ctrl-C while it waits for a pairing code on a pipe left open", async () => {
    const server = new WebSocketServer({
      host: "127.0.0.1",
      port: 0,
      handleProtocols: () => "unblock.1",
    });
    await once(server, "listening");
    const url = `ws://127.0.0.1:${(server.address() as NodeNet.AddressInfo).port}/ws`;
    const arrived = new Promise<void>((resolve) =>
      server.on("connection", (ws) => ws.once("message", () => resolve())),
    );
    try {
      const child = spawnUnblock(newHome("c"), ["connect", url], { holdStdin: true });
      const exited = new Promise<number | null>((resolve) => child.once("close", resolve));
      await arrived;
      child.kill("SIGINT");
      expect(await exited).toBe(130);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it("ends at once on Ctrl-C or SIGTERM while a server takes the connection and says nothing", async () => {
    const server = new WebSocketServer({
      host: "127.0.0.1",
      port: 0,
      handleProtocols: () => "unblock.1",
    });
    await once(server, "listening");
    const url = `ws://127.0.0.1:${(server.address() as NodeNet.AddressInfo).port}/ws`;
    const arrivals: Array<() => void> = [];
    server.on("connection", (ws) => ws.once("message", () => arrivals.shift()?.()));
    const arrived = () => new Promise<void>((resolve) => arrivals.push(resolve));
    try {
      const asking = running(newHome("c"), "connect", url, "--request");
      await arrived();
      asking.child.kill("SIGINT");
      const asked = await asking.exited;

      const d = newHome("d");
      const kernel = Effect.runSync(Identity.load(NodePath.join(d, "k", "kernel.key")));
      NodeFS.writeFileSync(
        NodePath.join(d, "machines.json"),
        JSON.stringify({
          version: 1,
          machines: [{ alias: "s", id: kernel.id, url, level: "read-only", pairedAt: 0 }],
        }),
        { mode: 0o600 },
      );
      const command = running(d, "run", "--machine", "s", "themes.list");
      await arrived();
      command.child.kill("SIGTERM");

      expect({ asked, ran: await command.exited }).toEqual({ asked: 130, ran: 130 });
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it("says it can't reach a closed port, not that the device isn't paired", async () => {
    const closed = NodeNet.createServer();
    await new Promise<void>((resolve) => closed.listen(0, "127.0.0.1", resolve));
    const port = (closed.address() as NodeNet.AddressInfo).port;
    await new Promise((resolve) => closed.close(resolve));
    const code = `un1-${"a".repeat(26)}-${"a".repeat(16)}`;
    const connecting = spawnUnblock(newHome("c"), ["connect", `127.0.0.1:${port}`], {
      env: { UNBLOCK_PAIRING_CODE: code },
    });

    expect(await finished(connecting)).toEqual({
      code: 1,
      stdout: "",
      stderr: `Can't reach ws://127.0.0.1:${port}/ws.\n`,
    });
  });

  it("issues one shared invite code at an explicit level that pairs a client, stays single-use, keeps fingerprint pinning, and keeps default, auto, remote-issued and explicit client codes client-only", async () => {
    const a = await startKernel("a");
    await a.run(listenOn(0));
    const { listen } = await a.run(status);
    const url = listen._tag === "Listening" ? listen.url : "";

    const shared = await un(a.home, "pair", "--level", "auto-accept-edits");
    const [code = "", summary = "", deviceLine = "", machineLine = ""] = shared.stdout
      .trim()
      .split("\n");
    const pairResult = (await a.run(invoke("machines.pair", { level: "auto-accept-edits" }))) as {
      code: string;
      kinds?: ReadonlyArray<string>;
    };

    const middle = Effect.runSync(
      Identity.load(NodePath.join(newHome("middle"), "k", "relay.key")),
    );
    const relay = await terminating(url, middle);
    let throughRelay: Ran;
    let sentToRelay = -1;
    try {
      throughRelay = await connectWith(newHome("relay-client"), relay.url, code);
      sentToRelay = relay.fromDevice.length;
    } finally {
      await relay.close();
    }

    const b = newHome("b");
    const connected = await connectWith(b, url, code, "--as", "a");
    const reused = await connectWith(newHome("c"), url, code, "--as", "a");
    const listed = (await a.run(invoke("machines.devices"))) as {
      devices: ReadonlyArray<{ level: string; kind?: string }>;
    };

    const defaultPair = (await a.run(invoke("machines.pair", {}))) as {
      code: string;
      kinds?: ReadonlyArray<string>;
    };
    const autoPair = (await a.run(invoke("machines.pair", { level: "auto" }))) as {
      code: string;
      kinds?: ReadonlyArray<string>;
    };
    const explicitClient = (await a.run(
      invoke("machines.pair", { level: "full-access", kind: "client" }),
    )) as { code: string; kinds?: ReadonlyArray<string> };

    const fullClient = newHome("full-client");
    const fullInvite = await un(a.home, "pair", "--level", "full-access");
    const fullCode = fullInvite.stdout.trim().split("\n")[0] ?? "";
    await connectWith(fullClient, url, fullCode, "--as", "a");
    const remotePair = JSON.parse(
      (
        await un(
          fullClient,
          "run",
          "--machine",
          "a",
          "machines.pair",
          "--input",
          '{"level":"full-access"}',
        )
      ).stdout,
    ) as { code: string; kinds?: ReadonlyArray<string> };

    expect({
      sharedPrefix: code.slice(0, 4),
      summary,
      deviceLine,
      machineLine,
      pairResult: [pairResult.code.slice(0, 4), pairResult.kinds],
      throughRelay: throughRelay.code,
      sentToRelay,
      connected: connected.code,
      reused: [reused.code, reused.stderr],
      listed: listed.devices.map(({ level, kind }) => ({ level, kind })),
      defaultPair: [defaultPair.code.slice(0, 4), defaultPair.kinds],
      autoPair: [autoPair.code.slice(0, 4), autoPair.kinds],
      explicitClient: [explicitClient.code.slice(0, 4), explicitClient.kinds],
      remotePair: [remotePair.code.slice(0, 4), remotePair.kinds],
    }).toEqual({
      sharedPrefix: "ui1-",
      summary: expect.stringMatching(
        /^Pairs one client or machine at auto-accept-edits until \d\d:\d\d:\d\d\.$/,
      ),
      deviceLine: `On a device: un connect ${url}`,
      machineLine: `On another machine: un link ${url}`,
      pairResult: ["ui1-", ["client", "link"]],
      throughRelay: 1,
      sentToRelay: 0,
      connected: 0,
      reused: [1, "This pairing code isn't valid. Make a new one with `un pair` on the machine.\n"],
      listed: [{ level: "auto-accept-edits", kind: "client" }],
      defaultPair: ["un1-", ["client"]],
      autoPair: ["un1-", ["client"]],
      explicitClient: ["un1-", ["client"]],
      remotePair: ["un1-", ["client"]],
    });
  });

  it("returns an opaque invitationId only to a local full-access person, revokes pending invitations via machines.revokeInvitation, and refuses agents and remote callers", async () => {
    const a = await startKernel("a");
    await a.run(listenOn(0));
    const { listen } = await a.run(status);
    const url = listen._tag === "Listening" ? listen.url : "";

    const shared = (await a.run(invoke("machines.pair", { level: "auto-accept-edits" }))) as {
      code: string;
      invitationId?: string;
    };
    const revoked = await un(
      a.home,
      "run",
      "machines.revokeInvitation",
      "--input",
      JSON.stringify({ invitationId: shared.invitationId }),
    );
    const revokedAgain = (await a.run(
      invoke("machines.revokeInvitation", { invitationId: shared.invitationId }),
    )) as { revoked: boolean };
    const redeemRevoked = await connectWith(newHome("revoked"), url, shared.code, "--as", "a");

    const fullInvite = (await a.run(invoke("machines.pair", { level: "full-access" }))) as {
      code: string;
      invitationId?: string;
    };
    const revokeByCode = (await a.run(
      invoke("machines.revokeInvitation", { invitationId: fullInvite.code }),
    )) as { revoked: boolean };
    const fullClient = newHome("full-client");
    const pairedFull = await connectWith(fullClient, url, fullInvite.code, "--as", "a");
    const revokeAfterRedeem = (await a.run(
      invoke("machines.revokeInvitation", { invitationId: fullInvite.invitationId }),
    )) as { revoked: boolean };
    const stillWorks = await un(fullClient, "run", "--machine", "a", "themes.list");

    const pending = (await a.run(invoke("machines.pair", { level: "read-only" }))) as {
      code: string;
      invitationId?: string;
    };
    const remotePair = JSON.parse(
      (
        await un(
          fullClient,
          "run",
          "--machine",
          "a",
          "machines.pair",
          "--input",
          '{"level":"full-access"}',
        )
      ).stdout,
    ) as { code: string; invitationId?: string };
    const remoteRevoke = await un(
      fullClient,
      "run",
      "--machine",
      "a",
      "machines.revokeInvitation",
      "--input",
      JSON.stringify({ invitationId: pending.invitationId }),
    );

    const protocolChecks = await a.run(
      Effect.gen(function* () {
        const client = yield* KernelClient.KernelClient;
        const listed = yield* client["command.list"]();
        const descriptor = listed.find((each) => each.id === "machines.revokeInvitation");
        const agentPair = (yield* client["command.invoke"]({
          id: "machines.pair",
          input: { level: "read-only" },
          caller: { who: "agent", level: "full-access" },
        })) as { code: string; invitationId?: string };
        const agentRevoke = yield* Effect.flip(
          client["command.invoke"]({
            id: "machines.revokeInvitation",
            input: { invitationId: pending.invitationId },
            caller: { who: "agent", level: "full-access" },
          }),
        );
        const lowerLevelRevoke = yield* Effect.flip(
          client["command.invoke"]({
            id: "machines.revokeInvitation",
            input: { invitationId: pending.invitationId },
            caller: { who: "person", level: "auto" },
          }),
        );
        return {
          descriptor: descriptor
            ? { access: descriptor.access, expose: descriptor.expose }
            : undefined,
          agentPairHasId: agentPair.invitationId !== undefined,
          agentRevoke: agentRevoke._tag,
          lowerLevelRevoke: lowerLevelRevoke._tag,
        };
      }),
    );

    const redeemPendingAfterRefusals = await connectWith(
      newHome("pending-ok"),
      url,
      pending.code,
      "--as",
      "a",
    );
    const saved = NodeFS.readFileSync(NodePath.join(a.home, "access", "devices.json"), "utf8");

    expect(typeof shared.invitationId).toBe("string");
    expect(shared.invitationId).not.toBe(shared.code);
    expect(shared.invitationId).not.toContain(shared.code.split("-")[2] ?? "");
    expect({
      revoked: [revoked.code, JSON.parse(revoked.stdout)],
      revokedAgain,
      redeemRevoked: [redeemRevoked.code, redeemRevoked.stderr],
      revokeByCode,
      pairedFull: pairedFull.code,
      revokeAfterRedeem,
      stillWorks: stillWorks.code,
      remotePairHasId: remotePair.invitationId !== undefined,
      remoteRevokeCode: remoteRevoke.code,
      remoteRevokeLeaks:
        remoteRevoke.stderr.includes(pending.code) ||
        remoteRevoke.stderr.includes(pending.invitationId ?? "missing"),
      protocolChecks,
      redeemPendingAfterRefusals: redeemPendingAfterRefusals.code,
      savedLeaks:
        saved.includes(shared.invitationId ?? "missing") ||
        saved.includes(fullInvite.invitationId ?? "missing") ||
        saved.includes(pending.invitationId ?? "missing"),
    }).toEqual({
      revoked: [0, { revoked: true }],
      revokedAgain: { revoked: false },
      redeemRevoked: [
        1,
        "This pairing code isn't valid. Make a new one with `un pair` on the machine.\n",
      ],
      revokeByCode: { revoked: false },
      pairedFull: 0,
      revokeAfterRedeem: { revoked: false },
      stillWorks: 0,
      remotePairHasId: false,
      remoteRevokeCode: 1,
      remoteRevokeLeaks: false,
      protocolChecks: {
        descriptor: { access: "admin", expose: ["cli"] },
        agentPairHasId: false,
        agentRevoke: "CommandNotExposed",
        lowerLevelRevoke: "CommandNotAllowed",
      },
      redeemPendingAfterRefusals: 0,
      savedLeaks: false,
    });
  });
});

const MARKER = "monodrive-marker-5e1f";
const LARGE = 6000;

/** Kernel `a` listening, and a pairing code it made at `level`. */
const listeningWithCode = async (level: string) => {
  const a = await startKernel("a");
  await a.run(listenOn(0));
  const { listen } = await a.run(status);
  const { code } = (await a.run(invoke("machines.pair", { level }))) as { code: string };
  return { a, url: listen._tag === "Listening" ? listen.url : "", code };
};

const launchArguments = (value: string) =>
  JSON.stringify({ id: "agent-claude.launchArguments", value });

const savedLaunchArguments = Effect.map(
  invoke("settings.get", { id: "agent-claude.launchArguments" }),
  (state) => (state as { value: unknown }).value,
);

const pairedDevices = Effect.map(
  invoke("machines.devices"),
  (output) => (output as { devices: ReadonlyArray<unknown> }).devices.length,
);

describe("a relay in the middle", () => {
  it("carries the channel without seeing what it carries, and a replay of what it recorded pairs nothing", async () => {
    const { a, url, code } = await listeningWithCode("full-access");
    const relay = await forwarding(url);
    try {
      const b = newHome("b");
      const connected = await connectWith(b, relay.url, code, "--as", "a");
      const value = `${MARKER}${"x".repeat(LARGE)}`;
      const set = await un(
        b,
        "run",
        "--machine",
        "a",
        "settings.set",
        "--input",
        launchArguments(value),
      );
      const seen = Buffer.concat([...relay.recorded.toKernel, ...relay.recorded.toDevice]).toString(
        "latin1",
      );

      expect({
        connected: connected.code,
        set: set.code,
        saved: (await a.run(savedLaunchArguments)) === value,
        markerSeen: seen.includes(MARKER),
        codeSeen: seen.includes(code),
      }).toEqual({ connected: 0, set: 0, saved: true, markerSeen: false, codeSeen: false });
    } finally {
      await relay.close();
    }

    const before = await a.run(pairedDevices);
    const replay = new WebSocket(url, "unblock.1");
    const closed = new Promise<void>((resolve) => replay.once("close", () => resolve()));
    const answered: Array<Buffer> = [];
    replay.on("message", (data: Buffer) => answered.push(data));
    await new Promise((resolve) => replay.once("open", resolve));
    for (const message of relay.recorded.toKernel) replay.send(message);
    await closed;

    expect({
      before,
      after: await a.run(pairedDevices),
      answeredBytes: Buffer.concat(answered).length < Buffer.concat(relay.recorded.toDevice).length,
    }).toEqual({ before: 1, after: 1, answeredBytes: true });
  });

  it("ends the connection when one byte of a request is changed, and the request changes nothing", async () => {
    const { a, url, code } = await listeningWithCode("full-access");
    let flipped = 0;
    const relay = await forwarding(url, (message) => {
      if (message.length < LARGE / 2 || flipped > 0) return message;
      flipped += 1;
      const changed = Buffer.from(message);
      changed[changed.length - 20]! ^= 1;
      return changed;
    });
    try {
      const b = newHome("b");
      await connectWith(b, relay.url, code, "--as", "a");
      const set = await un(
        b,
        "run",
        "--machine",
        "a",
        "settings.set",
        "--input",
        launchArguments(`${MARKER}${"x".repeat(LARGE)}`),
      );

      expect({
        flipped,
        failed: set.code,
        stdout: set.stdout,
        saved: await a.run(savedLaunchArguments),
      }).toEqual({
        flipped: 1,
        failed: 1,
        stdout: "",
        saved: "",
      });
    } finally {
      await relay.close();
    }
  });

  it("never sends a code to a kernel whose key doesn't match it, so the real code still pairs", async () => {
    const { a, url, code } = await listeningWithCode("read-only");
    const middle = Effect.runSync(
      Identity.load(NodePath.join(newHome("middle"), "k", "relay.key")),
    );
    const relay = await terminating(url, middle);
    try {
      const [, fingerprint = ""] = code.split("-");
      const altered = code.replace(
        fingerprint,
        `${fingerprint[0] === "a" ? "b" : "a"}${fingerprint.slice(1)}`,
      );
      const b = newHome("b");
      const wrongFingerprint = await connectWith(b, url, altered);
      const throughRelay = await connectWith(b, relay.url, code);
      const sentToRelay = relay.fromDevice.length;
      const pairedBefore = await a.run(pairedDevices);
      const real = await connectWith(b, url, code, "--as", "a");
      const again = await connectWith(newHome("c"), url, code);

      expect({
        wrongFingerprint,
        throughRelay,
        sentToRelay,
        pairedBefore,
        real: real.code,
        again,
      }).toEqual({
        wrongFingerprint: {
          code: 1,
          stdout: "",
          stderr: expect.stringMatching(
            new RegExp(
              `^The machine at ${url} is not the one you paired with \\(key ed25519:\\S+, expected the code's [a-z2-7]{26}\\)\\. Someone may be in the middle, or it was reinstalled\\.\\n$`,
            ),
          ),
        },
        throughRelay: {
          code: 1,
          stdout: "",
          stderr: expect.stringContaining(`key ${middle.id}, expected the code's ${fingerprint}`),
        },
        sentToRelay: 0,
        pairedBefore: 0,
        real: 0,
        again: {
          code: 1,
          stdout: "",
          stderr: "This pairing code isn't valid. Make a new one with `un pair` on the machine.\n",
        },
      });
    } finally {
      await relay.close();
    }
  });

  it("refuses a relay that ends TLS with its own key for a paired machine, before sending it anything", async () => {
    const { b } = await paired("full-access");
    const middle = Effect.runSync(
      Identity.load(NodePath.join(newHome("middle"), "k", "relay.key")),
    );
    const file = NodePath.join(b, "machines.json");
    const known = JSON.parse(NodeFS.readFileSync(file, "utf8")) as {
      machines: Array<{ url: string; id: string; addresses?: Array<object> }>;
    };
    const relay = await terminating(known.machines[0]!.url, middle);
    try {
      known.machines[0]!.url = relay.url;
      known.machines[0]!.addresses = [{ url: relay.url, route: "direct", order: 0 }];
      NodeFS.writeFileSync(file, JSON.stringify(known), { mode: 0o600 });
      const ran = await un(b, "run", "--machine", "a", "themes.list");

      expect({ ran, sent: relay.fromDevice.length }).toEqual({
        ran: {
          code: 1,
          stdout: "",
          stderr: `The machine at ${relay.url} is not the one you paired with (key ${middle.id}, expected ${known.machines[0]!.id}). Someone may be in the middle, or it was reinstalled.\n`,
        },
        sent: 0,
      });
    } finally {
      await relay.close();
    }
  });

  it("shows the device a different phrase than the kernel when a relay ends TLS in the middle of a request", async () => {
    const { a, url } = await listeningWithCode("read-only");
    const middle = Effect.runSync(
      Identity.load(NodePath.join(newHome("middle"), "k", "relay.key")),
    );
    const relay = await terminating(url, middle);
    try {
      const asking = running(newHome("c"), "connect", relay.url, "--request", "--name", "vorea");
      const shown = (await asking.stderr()).split(": ")[1];
      const listed = Option.getOrThrow(await a.run(firstAccess)).item as {
        requests: ReadonlyArray<{ phrase: string; device: string }>;
      };

      expect(listed.requests).toEqual([expect.objectContaining({ device: middle.id })]);
      expect(shown).toMatch(new RegExp(`^${PHRASE}$`));
      expect(listed.requests[0]?.phrase).toMatch(new RegExp(`^${PHRASE}$`));
      expect(listed.requests[0]?.phrase).not.toBe(shown);
    } finally {
      await relay.close();
    }
  });
});
