import { once } from "node:events";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as KernelClient from "@unblock/client";
import { pairingLink } from "@unblock/contracts/machine";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import { describe, expect, it } from "vite-plus/test";
import { WebSocketServer } from "ws";

import * as Identity from "../src/identity.ts";
import { terminating } from "./relay.ts";
import { steadyPort } from "./steady-port.ts";
import {
  newHome,
  startKernel,
  invoke,
  status,
  listenOn,
  portOf,
  type Ran,
  spawnUnblock,
  finished,
  un,
  connectWith,
  running,
  pairedKernels,
  firstAccess,
  PHRASE,
} from "./machines-kernel.ts";

/** A port outside every ephemeral range, which nothing here listens on or is ever given. */
const NEVER_ANSWERS = 1;

const UNPAIRED =
  "This device isn't paired with this machine. Pair it with a code from `un pair` there, or `un connect <address> --request`.\n";

const modeOf = (path: string) => NodeFS.statSync(path).mode & 0o777;

/** Changes a setting to `value`, for a watch of settings.changes to show. */
const mark = (value: string) => invoke("settings.set", { id: "tailscale.program", value });

/** An address that passes connections on to `url` once `ready`, and `left` once one of them has closed. */
const inFrontOf = async (url: string, ready: Promise<void> = Promise.resolve()) => {
  const left = Promise.withResolvers<void>();
  const server = NodeNet.createServer(async (socket) => {
    socket.on("error", () => undefined).on("close", () => left.resolve());
    socket.pause();
    await ready;
    const through = NodeNet.connect(portOf(url), "127.0.0.1").on("error", () => undefined);
    socket.pipe(through).pipe(socket);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return {
    url: `ws://127.0.0.1:${(server.address() as NodeNet.AddressInfo).port}/ws`,
    left: left.promise,
    close: () => server.close(),
  };
};

describe("the un command as a remote client", () => {
  it("pairs with a code, then runs and watches the machine's commands as a local run prints them", async () => {
    const { a, b, url, code, pairing, connected } = await pairedKernels("auto");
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
    const { a, b } = await pairedKernels("read-only");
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
    const { a, b, url } = await pairedKernels("full-access");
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
    const { a, b, url } = await pairedKernels("read-only");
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
    const { a, b } = await pairedKernels("full-access");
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

  it(
    "keeps a device's watch through a network that goes away and a kernel that restarts, resuming where it was",
    { timeout: 60_000 },
    async () => {
      const port = await steadyPort(26_000);
      const a = await startKernel("a");
      await a.run(listenOn(port));
      const pairing = await un(a.home, "pair", "--level", "full-access");
      const b = newHome("b");
      const url = `ws://127.0.0.1:${port}/ws`;
      await connectWith(b, url, pairing.stdout.split("\n")[0] ?? "", "--as", "a");

      const watch = running(b, "watch", "--machine", "a", "settings.changes");
      const ended = watch.exited.then((code) => `the watch ended with ${code}`);
      const seen: Array<number> = [];
      const until = async (value: string) => {
        for (;;) {
          const line = await Promise.race([watch.stdout(), ended]);
          if (!line.startsWith("{")) return line;
          seen.push((JSON.parse(line) as { sequence: number }).sequence);
          if (line.includes(value)) return value;
        }
      };
      await a.run(mark("/before"));
      const before = await until("/before");

      await a.run(listenOn(port, false));
      const gone = await Promise.race([watch.stderr(), ended]);
      await a.run(mark("/while-away"));
      await a.run(listenOn(port));
      const back = await Promise.race([watch.stderr(), ended]);
      const missed = await until("/while-away");
      const repeated = seen.length - new Set(seen).size;

      const stopped = new Promise((resolve) => a.process.once("exit", resolve));
      a.process.kill();
      await stopped;
      const again = await startKernel("a", a.home);
      await again.run(mark("/after-restart"));
      const restarted = await until("/after-restart");

      expect({ before, gone, back, missed, repeated, restarted }).toEqual({
        before: "/before",
        gone: "Lost the connection to a. Trying again until it answers.",
        back: "Connected to a again.",
        missed: "/while-away",
        repeated: 0,
        restarted: "/after-restart",
      });
    },
  );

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
    const { a, b, url } = await pairedKernels("read-only");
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
    const { b, url } = await pairedKernels("read-only");
    const c = await startKernel("c");
    await c.run(listenOn(0));
    const elsewhere = await c.run(status);
    const other = await inFrontOf(
      elsewhere.listen._tag === "Listening" ? elsewhere.listen.url : "",
    );
    const own = await inFrontOf(url, other.left);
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

    withAddresses([dead, other.url, own.url]);
    const ran = await un(b, "run", "--machine", "a", "themes.list");
    const kept = savedUrls();
    withAddresses([dead, alsoDead]);
    const unreached = await un(b, "run", "--machine", "a", "themes.list");
    other.close();
    own.close();

    expect({ ran: { code: ran.code, stderr: ran.stderr }, kept, unreached }).toEqual({
      ran: {
        code: 0,
        stderr: `Another machine answers at ${other.url} now, so it is no longer saved for a.\n`,
      },
      kept: [dead, own.url],
      unreached: {
        code: 1,
        stdout: "",
        stderr: `Can't reach a at any saved address (${dead}, ${alsoDead}). If its address changed, run \`un connect <new address>\`; the pairing is kept.\n`,
      },
    });
  });

  it("connects to a machine it already paired with at its new address, sending no code and not waiting on a pipe left open, and saves the address", async () => {
    const { a, b } = await pairedKernels("read-only");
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
