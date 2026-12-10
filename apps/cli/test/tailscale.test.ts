import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodePath from "node:path";
import * as NodeReadline from "node:readline";
import * as NodeURL from "node:url";

import * as KernelClient from "@unblock/client";
import type { ExtensionStatus } from "@unblock/contracts/extension";
import { Reply } from "@unblock/contracts/machine";
import * as NodeSocket from "@effect/platform-node/NodeSocket";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { afterEach, describe, expect, it } from "vite-plus/test";

import * as Tls from "../src/channel/tls.ts";
import * as Identity from "../src/identity.ts";
import { socketPaths } from "../src/paths.ts";
import { dial } from "./channelClient.ts";
import "./fakeClaude.ts";
import { tailnetOf } from "./fakeTailscale.ts";

const REPO = NodeURL.fileURLToPath(new URL("../../../", import.meta.url));
const MAIN = NodePath.join(REPO, "apps/cli/src/main.ts");
const SCRATCH = NodePath.join(REPO, ".scratch", "tmp");

const children: Array<NodeChildProcess.ChildProcess> = [];
const homes: Array<string> = [];
const servers: Array<NodeNet.Server> = [];

afterEach(async () => {
  await Promise.all(
    children.splice(0).map((child) => {
      if (child.exitCode !== null || child.signalCode !== null) return undefined;
      const exited = new Promise((resolve) => child.once("exit", resolve));
      child.kill();
      return exited;
    }),
  );
  await Promise.all(
    servers.splice(0).map((server) => new Promise((resolve) => server.close(resolve))),
  );
  for (const home of homes.splice(0)) NodeFS.rmSync(home, { recursive: true, force: true });
});

const newHome = (name: string) => {
  NodeFS.mkdirSync(SCRATCH, { recursive: true });
  const home = NodeFS.mkdtempSync(NodePath.join(SCRATCH, `tailscale-${name}-`));
  homes.push(home);
  return home;
};

/** Writes `files` into the fake tailnet of the kernel on `home`, JSON unless given as text. */
const tailnet = (home: string, files: Record<string, unknown>) => {
  for (const [name, contents] of Object.entries(files)) {
    const path = NodePath.join(tailnetOf(home), name);
    if (contents === undefined) {
      NodeFS.rmSync(path, { force: true });
      continue;
    }
    NodeFS.mkdirSync(NodePath.dirname(path), { recursive: true });
    NodeFS.writeFileSync(path, typeof contents === "string" ? contents : JSON.stringify(contents));
  }
};

/** Every `tailscale` call the kernel on `home` made, one argument list per line. */
const callsOf = (home: string) => {
  const log = NodePath.join(tailnetOf(home), "calls.log");
  return NodeFS.existsSync(log) ? NodeFS.readFileSync(log, "utf8").trim().split("\n") : [];
};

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
          KernelClient.layerSocket.pipe(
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

interface RouteAddress {
  readonly route: string;
  readonly url: string;
  readonly order: number;
}

type RouteStatus =
  | { readonly _tag: "Off" }
  | { readonly _tag: "Unavailable"; readonly reason: string; readonly message: string }
  | {
      readonly _tag: "Ready";
      readonly addresses: ReadonlyArray<RouteAddress>;
      readonly note?: string;
    };

interface RouteState {
  readonly id: string;
  readonly status: RouteStatus;
}

const tailscaleOf = (routes: ReadonlyArray<RouteState>) =>
  routes.find((route) => route.id === "tailscale")?.status;

/** The tailscale route's status, once `machines.routes` reports one `predicate` accepts. */
const routeWhen = (predicate: (status: RouteStatus) => boolean) =>
  Effect.gen(function* () {
    const client = yield* KernelClient.KernelClient;
    const found = yield* client["stream.subscribe"]({ id: "machines.routes", input: {} }).pipe(
      Stream.map(({ item }) => tailscaleOf(item as ReadonlyArray<RouteState>)),
      Stream.filter((status): status is RouteStatus => status !== undefined && predicate(status)),
      Stream.runHead,
    );
    return Option.getOrThrow(found);
  });

const expose = (port: number, enabled = true) =>
  invoke("settings.set", { id: "tailscale.expose", value: { enabled, port } });

/** The extension statuses the kernel reports, once they satisfy `predicate`. */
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
      Stream.filter(predicate),
      Stream.runHead,
    );
  });

const accepts = (port: number) =>
  new Promise<boolean>((resolve) => {
    const socket = NodeNet.connect(port, "127.0.0.1");
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("error", () => resolve(false));
  });

const listening = async (server: NodeNet.Server) => {
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return (server.address() as NodeNet.AddressInfo).port;
};

const freePort = async () => {
  const server = NodeNet.createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as NodeNet.AddressInfo;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
};

const portOf = (url: string) => Number(new URL(url).port);
const decodeReply = Schema.decodeUnknownSync(Schema.fromJsonString(Reply));

const USER = 7;
const fsearch = {
  ID: "n-fsearch",
  HostName: "fsearch",
  DNSName: "fsearch.example.ts.net.",
  TailscaleIPs: ["127.0.0.1"],
  Online: true,
  UserID: USER,
  OS: "linux",
};

/** A tailnet where this machine's Tailscale address is 127.0.0.1, so tests dial only loopback. */
const status = (overrides: Record<string, unknown> = {}) => ({
  BackendState: "Running",
  Self: {
    HostName: "unblock",
    DNSName: "unblock.example.ts.net.",
    TailscaleIPs: ["127.0.0.1"],
    UserID: USER,
  },
  CurrentTailnet: { MagicDNSEnabled: true },
  Peer: { "nodekey:fsearch": fsearch },
  ...overrides,
});

const keyOf = (home: string, name: string) =>
  Effect.runSync(
    Tls.secureContext(Effect.runSync(Identity.load(NodePath.join(home, "device", `${name}.key`)))),
  );

const said = (reason: string, message: string) => ({ _tag: "Unavailable", reason, message });

/** The machines B sees when the peers' Unblock port is `port`. */
const lookAt = (port: number, refresh = false) =>
  Effect.gen(function* () {
    yield* expose(port, false);
    const found = (yield* invoke("machines.nearby", refresh ? { refresh } : {})) as {
      routes: ReadonlyArray<RouteState>;
      machines: ReadonlyArray<{ name: string; answers: string; hint?: string }>;
    };
    return found.machines.map(({ name, answers, hint }) => ({ name, answers, hint }));
  });

const offline = { name: "bot-box", answers: "offline", hint: "tagged tag:ci" };
const asA = (answers: string) => ({ name: "unblock", answers, hint: "your Tailscale account" });

describe("the tailscale route", () => {
  it("runs no tailscale command in a kernel that never turns it on", async () => {
    const a = await startKernel("a");
    tailnet(a.home, { "status.json": status() });
    const shown = await a.run(
      Effect.gen(function* () {
        const route = yield* routeWhen(() => true);
        const machine = (yield* invoke("machines.status")) as {
          routes: ReadonlyArray<RouteState>;
        };
        return { route, listed: tailscaleOf(machine.routes) };
      }),
    );

    expect({ ...shown, calls: callsOf(a.home) }).toEqual({
      route: { _tag: "Off" },
      listed: { _tag: "Off" },
      calls: [],
    });
  });

  it("listens on this machine's Tailscale addresses, name first, labels what arrives with the route, and hints from whois to full access", async () => {
    const a = await startKernel("a");
    tailnet(a.home, {
      "status.json": status(),
      "whois/127.0.0.1.json": {
        Node: { Name: "fsearch.example.ts.net.", ComputedName: "fsearch" },
        UserProfile: { ID: USER, LoginName: "owner@example.com" },
      },
    });
    const result = await a.run(
      Effect.gen(function* () {
        yield* expose(0);
        const ready = yield* routeWhen((route) => route._tag === "Ready");
        const addresses = ready._tag === "Ready" ? ready.addresses : [];
        const byIp = addresses.find((address) => address.url.includes("127.0.0.1"))?.url ?? "";

        const { code } = (yield* invoke("machines.pair")) as { code: string };
        const device = yield* Effect.orDie(dial(byIp, keyOf(a.home, "client")));
        yield* device.send(`${JSON.stringify({ _tag: "Redeem", code, name: "fsearch" })}\n`);
        const paired = decodeReply(yield* Effect.orDie(device.reply))._tag;

        const asking = yield* Effect.orDie(dial(byIp, keyOf(a.home, "asking")));
        yield* asking.send('{"_tag":"Request","name":"vorea"}\n');
        yield* Effect.orDie(asking.reply);
        const listed = (yield* invoke("machines.devices")) as {
          devices: ReadonlyArray<{ lastRoute?: string }>;
          requests: ReadonlyArray<{ route: string; address?: string; hint?: string }>;
        };
        asking.ws.terminate();
        device.ws.terminate();
        return { ready, byIp, paired, listed };
      }),
    );

    const port = portOf(result.byIp);
    expect({
      ready: result.ready,
      paired: result.paired,
      lastRoute: result.listed.devices.map((device) => device.lastRoute),
      requests: result.listed.requests.map(({ route, address, hint }) => ({
        route,
        address,
        hint,
      })),
      calls: [...new Set(callsOf(a.home))],
    }).toEqual({
      ready: {
        _tag: "Ready",
        addresses: [
          { route: "tailscale", url: `ws://unblock.example.ts.net:${port}/ws`, order: 20 },
          { route: "tailscale", url: `ws://127.0.0.1:${port}/ws`, order: 20 },
        ],
      },
      paired: "Accepted",
      lastRoute: ["tailscale"],
      requests: [
        { route: "tailscale", address: "127.0.0.1", hint: "fsearch, your Tailscale account" },
      ],
      calls: ["status --json", "debug prefs", "whois --json 127.0.0.1"],
    });
    expect(port).toBeGreaterThan(0);
  });

  it("says why it can't listen in each state Tailscale can be in, and listens nowhere then", async () => {
    const a = await startKernel("a");
    const NOT_RUNNING = "failed to connect to local tailscaled; it doesn't appear to be running";
    const states: ReadonlyArray<readonly [string, Record<string, unknown>, string]> = [
      ["missing", { program: NodePath.join(a.home, "no-tailscale-here") }, "missing"],
      ["stopped", { "status.json": status({ BackendState: "Stopped" }) }, "stopped"],
      ["signed out", { "status.json": status({ BackendState: "NeedsLogin" }) }, "logged-out"],
      [
        "waiting for an admin",
        { "status.json": status({ BackendState: "NeedsMachineAuth" }) },
        "needs-approval",
      ],
      ["no daemon", { "fail-status": `1\n${NOT_RUNNING}\n` }, "not-running"],
      ["not allowed", { "fail-status": "1\nAccess denied: permission denied\n" }, "no-permission"],
      [
        "Shields Up",
        { "status.json": status(), "fail-status": undefined, "prefs.json": { ShieldsUp: true } },
        "shields-up",
      ],
      [
        "without an address",
        { "status.json": status({ Self: { TailscaleIPs: [] } }), "prefs.json": undefined },
        "no-address",
      ],
    ];
    const ports = await Promise.all(states.map(freePort));
    const seen = await a.run(
      Effect.forEach(states, ([state, { program, ...files }, reason], index) =>
        Effect.gen(function* () {
          tailnet(a.home, files);
          yield* invoke("settings.set", {
            id: "tailscale.program",
            value: typeof program === "string" ? program : "tailscale",
          });
          yield* expose(ports[index] ?? 0);
          const route = yield* routeWhen(
            (found) => found._tag === "Unavailable" && found.reason === reason,
          );
          const shown = (yield* invoke("machines.status")) as {
            addresses: ReadonlyArray<RouteAddress>;
          };
          return { state, route, addresses: shown.addresses };
        }),
      ),
    );
    const listened = await Promise.all(ports.map(accepts));

    expect(seen).toEqual([
      {
        state: "missing",
        route: said(
          "missing",
          "Tailscale isn't installed here. Install it from tailscale.com/download, sign in, and Unblock will use it. If it is installed somewhere else, set the tailscale.program setting to its path.",
        ),
        addresses: [],
      },
      {
        state: "stopped",
        route: said(
          "stopped",
          "Tailscale is turned off on this machine. Turn it on with `tailscale up` or the Tailscale app.",
        ),
        addresses: [],
      },
      {
        state: "signed out",
        route: said(
          "logged-out",
          "Tailscale is signed out. Sign in with `tailscale login` or the Tailscale app.",
        ),
        addresses: [],
      },
      {
        state: "waiting for an admin",
        route: said(
          "needs-approval",
          "This machine is waiting for a tailnet admin to approve it in the Tailscale admin console.",
        ),
        addresses: [],
      },
      {
        state: "no daemon",
        route: said(
          "not-running",
          "Tailscale is installed but its service isn't running. Start it (`sudo systemctl start tailscaled`, or open the Tailscale app).",
        ),
        addresses: [],
      },
      {
        state: "not allowed",
        route: said(
          "no-permission",
          "This user can't read Tailscale's state. Run the kernel as a user who can, or ask an admin.",
        ),
        addresses: [],
      },
      {
        state: "Shields Up",
        route: said(
          "shields-up",
          "Tailscale's Shields Up is on, so this machine refuses connections from your tailnet. Turn it off with `tailscale set --shields-up=false` if you want devices to reach it.",
        ),
        addresses: [],
      },
      {
        state: "without an address",
        route: said(
          "no-address",
          "Tailscale has no address here that Unblock can listen on. It may still be starting; Unblock tries again every 30 seconds. On a container in userspace networking mode, this route can't work yet.",
        ),
        addresses: [],
      },
    ]);
    expect(listened).toEqual(states.map(() => false));
  });

  it("hands out only its IP when MagicDNS is off, and says so", async () => {
    const a = await startKernel("a");
    tailnet(a.home, { "status.json": status({ CurrentTailnet: { MagicDNSEnabled: false } }) });
    const ready = await a.run(
      Effect.gen(function* () {
        yield* expose(0);
        return yield* routeWhen((route) => route._tag === "Ready");
      }),
    );
    const url = ready._tag === "Ready" ? (ready.addresses[0]?.url ?? "") : "";

    expect(ready).toEqual({
      _tag: "Ready",
      addresses: [
        {
          route: "tailscale",
          url: expect.stringMatching(/^ws:\/\/127\.0\.0\.1:\d+\/ws$/),
          order: 20,
        },
      ],
      note: "MagicDNS is off on your tailnet, so devices reach this machine by its Tailscale IP 127.0.0.1. Pairing survives an IP change; run `un connect <new IP>` on the device if it changes.",
    });
    expect(await accepts(portOf(url))).toBe(true);
  });

  it("names a Tailscale Serve entry that holds its port, never touching it, and another program otherwise", async () => {
    const a = await startKernel("a");
    const taken = await listening(NodeNet.createServer());
    tailnet(a.home, {
      "status.json": status(),
      "serve.json": { TCP: { [String(taken)]: { HTTPS: true } } },
    });
    const result = await a.run(
      Effect.gen(function* () {
        yield* expose(taken);
        const served = yield* routeWhen(
          (route) => route._tag === "Unavailable" && route.message.includes("Tailscale Serve"),
        );
        tailnet(a.home, { "serve.json": undefined });
        yield* expose(taken, false);
        yield* routeWhen((route) => route._tag === "Off");
        yield* expose(taken);
        const other = yield* routeWhen(
          (route) =>
            route._tag === "Unavailable" && route.message.startsWith(`Port ${taken} on 127.0.0.1`),
        );
        return { served, other };
      }),
    );

    expect({
      ...result,
      serveCalls: callsOf(a.home).filter((call) => call.startsWith("serve")),
    }).toEqual({
      served: {
        _tag: "Unavailable",
        reason: "port-taken",
        message: `Port ${taken} on this machine's Tailscale address is used by a Tailscale Serve entry of another app. Unblock leaves it alone; choose another port in the tailscale.expose setting.`,
      },
      other: {
        _tag: "Unavailable",
        reason: "port-taken",
        message: `Port ${taken} on 127.0.0.1 is used by another program. Choose another port in the tailscale.expose setting.`,
      },
      serveCalls: ["serve status --json", "serve status --json"],
    });
  });

  it("closes its listener when turned off, when its extension is removed, and when the kernel stops", async () => {
    const a = await startKernel("a");
    tailnet(a.home, { "status.json": status() });
    const override = NodePath.join(a.home, "spaces", "default", "extensions", "tailscale");
    const readyUrl = Effect.map(
      routeWhen((route) => route._tag === "Ready"),
      (route) => (route._tag === "Ready" ? (route.addresses.at(-1)?.url ?? "") : ""),
    );

    const result = await a.run(
      Effect.gen(function* () {
        yield* expose(0);
        const first = yield* readyUrl;
        const whileOn = yield* Effect.promise(() => accepts(portOf(first)));
        yield* expose(0, false);
        yield* routeWhen((route) => route._tag === "Off");
        const turnedOff = yield* Effect.promise(() => accepts(portOf(first)));

        yield* expose(0);
        const second = yield* readyUrl;
        NodeFS.mkdirSync(NodePath.join(override, "src"), { recursive: true });
        NodeFS.writeFileSync(
          NodePath.join(override, "src", "index.ts"),
          'import { Extension } from "@unblock/sdk";\nimport * as Effect from "effect/Effect";\n\nexport default Extension.make({ activate: Effect.void });\n',
        );
        NodeFS.writeFileSync(
          NodePath.join(override, "extension.json"),
          JSON.stringify({ name: "No Tailscale", version: "9.9.9" }),
        );
        yield* until((all) => all.get("tailscale")?.version === "9.9.9");
        const client = yield* KernelClient.KernelClient;
        const routes = yield* client["stream.subscribe"]({ id: "machines.routes", input: {} }).pipe(
          Stream.map(({ item }) => item as ReadonlyArray<RouteState>),
          Stream.filter((all) => tailscaleOf(all) === undefined),
          Stream.runHead,
        );
        const removed = yield* Effect.promise(() => accepts(portOf(second)));

        NodeFS.rmSync(override, { recursive: true });
        yield* until((all) => all.get("tailscale")?.source === "builtin");
        const third = yield* readyUrl;
        return { whileOn, turnedOff, routes: Option.getOrThrow(routes), removed, third };
      }),
    );
    const third = portOf(result.third);
    const reachable = await accepts(third);
    a.process.kill();
    await new Promise((resolve) => a.process.once("exit", resolve));

    expect({ ...result, third: undefined, reachable, stopped: await accepts(third) }).toEqual({
      whileOn: true,
      turnedOff: false,
      routes: [],
      removed: false,
      third: undefined,
      reachable: true,
      stopped: false,
    });
  });

  it("finds a peer running Unblock, one offline, one where something else answers and one where nothing does, probing each address once a minute", async () => {
    const a = await startKernel("a");
    tailnet(a.home, { "status.json": status({ CurrentTailnet: { MagicDNSEnabled: false } }) });
    const aUrl = await a.run(
      Effect.gen(function* () {
        yield* expose(0);
        const ready = yield* routeWhen((route) => route._tag === "Ready");
        return ready._tag === "Ready" ? (ready.addresses[0]?.url ?? "") : "";
      }),
    );
    let pages = 0;
    const web = await listening(
      NodeNet.createServer((socket) => {
        pages += 1;
        socket.once("data", () =>
          socket.end("HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\n\r\n"),
        );
      }),
    );
    const closed = await freePort();

    const b = await startKernel("b");
    tailnet(b.home, {
      "status.json": status({
        Self: { HostName: "monodrive", TailscaleIPs: ["127.0.0.1"], UserID: USER },
        CurrentTailnet: { MagicDNSEnabled: false },
        Peer: {
          "nodekey:a": {
            ...fsearch,
            ID: "n-a",
            HostName: "unblock",
            DNSName: "unblock.example.ts.net.",
          },
          "nodekey:gone": {
            ID: "n-gone",
            HostName: "bot-box",
            TailscaleIPs: ["127.0.0.1"],
            Online: false,
            LastSeen: "2026-12-08T10:00:00Z",
            Tags: ["tag:ci"],
          },
        },
      }),
    });
    const result = await b.run(
      Effect.gen(function* () {
        const unblock = yield* lookAt(portOf(aUrl));
        const other = yield* lookAt(web);
        const cached = yield* lookAt(web);
        const pagesWithin = pages;
        const refreshed = yield* lookAt(web, true);
        const none = yield* lookAt(closed);
        return { unblock, other, cached, pagesWithin, refreshed, none };
      }),
    );

    expect({ ...result, pages, calls: callsOf(b.home) }).toEqual({
      unblock: [asA("unblock"), offline],
      other: [asA("other"), offline],
      cached: [asA("other"), offline],
      pagesWithin: 1,
      refreshed: [asA("other"), offline],
      none: [asA("none"), offline],
      pages: 2,
      calls: Array.from({ length: 5 }, () => "status --json"),
    });
  });
});
