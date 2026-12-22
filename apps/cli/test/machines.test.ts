import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import * as KernelClient from "@unblock/client";
import type { ExtensionStatus } from "@unblock/contracts/extension";
import { Reply } from "@unblock/contracts/machine";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { describe, expect, it } from "vite-plus/test";
import { WebSocket } from "ws";

import * as Tls from "../src/channel/tls.ts";
import * as Identity from "../src/identity.ts";
import { dial } from "./channel-client.ts";
import { forwarding, terminating } from "./relay.ts";
import { steadyPort } from "./steady-port.ts";
import {
  newHome,
  startKernel,
  invoke,
  type Status,
  status,
  listenOn,
  portOf,
  un,
  connectWith,
  running,
  pairedKernels,
  firstAccess,
  PHRASE,
} from "./machines-kernel.ts";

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
    const { a, b } = await pairedKernels("read-only");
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
    const { b } = await pairedKernels("full-access");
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
