import * as NodeCrypto from "node:crypto";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";

import type { MulticastDNS, ResponsePacket } from "multicast-dns";
import * as Effect from "effect/Effect";
import * as FiberSet from "effect/FiberSet";
import * as Result from "effect/Result";
import type * as Scope from "effect/Scope";

import * as Route from "./route.ts";

const SERVICE = "_unblock._tcp.local";
const BIND_DEADLINE = "2 seconds";
const SEARCH_TIME = "1200 millis";
const ASK_AGAIN = "500 millis";
/** RFC 6762 has a record multicast at most once a second. */
const ANSWER_EVERY_MS = 1_000;
const MOST_FOUND = 32;
/** Bridges to containers and virtual machines on this computer, which no other machine can dial. */
const VIRTUAL_INTERFACE = /^(?:docker|br-|virbr|veth|podman|cni|vmnet|vmenet|bridge1\d\d)/;
const PRIVATE_IPV4 = /^(?:10\.|192\.168\.|172\.(?:1[6-9]|2[0-9]|3[01])\.)/;
const PRIVATE_IPV6 = /^f[cd][a-f0-9]{2}:/i;

/** This computer's own addresses on private networks. */
export const addresses = () =>
  Object.entries(NodeOS.networkInterfaces()).flatMap(([name, entries]) =>
    VIRTUAL_INTERFACE.test(name)
      ? []
      : (entries ?? []).filter(
          ({ address, family, internal }) =>
            !internal && (family === "IPv4" ? PRIVATE_IPV4 : PRIVATE_IPV6).test(address),
        ),
  );

const NAMES = new Map([
  ["mac", "Mac"],
  ["windows", "Windows PC"],
  ["linux", "Linux computer"],
]);
const OS = { darwin: "mac", win32: "windows" }[process.platform as string] ?? "linux";

/** Whether an address is on the network `cidr` names, so a packet from elsewhere is passed over. */
const on = (cidr: string | null) => {
  const [network = "", bits] = cidr?.split("/") ?? [];
  const list = new NodeNet.BlockList();
  if (NodeNet.isIPv4(network)) list.addSubnet(network, Number(bits), "ipv4");
  return (address: string) => NodeNet.isIPv4(address) && list.check(address, "ipv4");
};

interface Socket {
  readonly mdns: MulticastDNS;
  readonly near: (address: string) => boolean;
}

/**
 * One multicast socket for each of `networks` that lets it, closed with the scope. It fails only
 * when none does.
 */
const open = (networks: ReturnType<typeof addresses>) =>
  Effect.gen(function* () {
    const { default: multicast } = yield* Effect.promise(() => import("multicast-dns"));
    const socket = ({ address, cidr }: (typeof networks)[number]) =>
      Effect.acquireRelease(
        Effect.callback<Socket, Error>((resume) => {
          const mdns = multicast({ interface: address, bind: "0.0.0.0" });
          mdns.on("warning", () => undefined);
          mdns.on("error", (error: Error) => {
            mdns.destroy();
            resume(Effect.fail(error));
          });
          mdns.once("ready", () => resume(Effect.succeed({ mdns, near: on(cidr) })));
          return Effect.sync(() => mdns.destroy());
        }).pipe(Effect.timeout(BIND_DEADLINE)),
        ({ mdns }) => Effect.sync(() => mdns.destroy()),
        { interruptible: true },
      );
    const opened = yield* Effect.forEach(
      networks.filter(({ family }) => family === "IPv4"),
      (network) => Effect.result(socket(network)),
      { concurrency: "unbounded" },
    );
    const sockets = opened.filter(Result.isSuccess).map(({ success }) => success);
    const failed = opened.find(Result.isFailure);
    return sockets.length === 0 && failed !== undefined
      ? yield* Effect.fail(failed.failure)
      : sockets;
  });

/** What stopped a packet or a socket. macOS says no route while a person hasn't let the app in. */
const problemOf = (error: Error & { readonly code?: string }) =>
  process.platform === "darwin" && (error.code === "EHOSTUNREACH" || error.code === "EPERM")
    ? new Route.RouteUnavailable({
        reason: "no-permission",
        message:
          "macOS isn't letting Unblock use the local network. Allow it in System Settings, under Privacy & Security, Local Network.",
      })
    : new Route.RouteUnavailable({
        reason: "other",
        message: `Unblock can't use the local network: ${error.message}`,
      });

const textOf = (data: unknown) =>
  (Array.isArray(data) ? data : [data]).map((part) =>
    Buffer.isBuffer(part) ? part.toString("utf8") : String(part),
  );

const announcedIn = (packet: ResponsePacket) => {
  const records = [...(packet.answers ?? []), ...(packet.additionals ?? [])];
  return records.flatMap((record) => {
    if (record.type !== "SRV" || !record.name.endsWith(`.${SERVICE}`)) return [];
    const { port } = record.data;
    if (!(port > 0 && port <= 65535)) return [];
    const said = records.find((each) => each.type === "TXT" && each.name === record.name);
    const os = said?.type === "TXT" ? textOf(said.data) : [];
    const [, name = "Computer"] = [...NAMES].find(([id]) => os.includes(`os=${id}`)) ?? [];
    return [{ label: record.name, port, name }];
  });
};

/**
 * Finds computers that share a code on the same network, and lets this one be found, with
 * DNS-SD over multicast DNS, which default firewalls let in. An answer carries a random label, a
 * port and which system it is, and nothing that names the machine or its user.
 */
export const make = Effect.sync(() => {
  const own = new Set<string>();

  /** Answers whoever asks on `hosts`, this computer's addresses that listen on `port`, until the scope closes. */
  const announce = (hosts: ReadonlyArray<string>, port: number) =>
    Effect.gen(function* () {
      const label = `${NodeCrypto.randomBytes(8).toString("hex")}.${SERVICE}`;
      yield* Effect.acquireRelease(
        Effect.sync(() => own.add(label)),
        () => Effect.sync(() => own.delete(label)),
      );
      const run = yield* FiberSet.makeRuntime<Scope.Scope>();
      const sockets = yield* open(addresses().filter(({ address }) => hosts.includes(address)));
      for (const { mdns, near } of sockets) {
        let answeredAt = 0;
        mdns.on("query", ({ questions }, { address }) => {
          const now = Date.now();
          if (!near(address) || now - answeredAt < ANSWER_EVERY_MS) return;
          if (!questions?.some(({ name }) => name.toLowerCase() === SERVICE)) return;
          answeredAt = now;
          mdns.respond(
            {
              answers: [{ name: SERVICE, type: "PTR", ttl: 10, data: label }],
              additionals: [
                { name: label, type: "SRV", ttl: 10, data: { port, target: label } },
                { name: label, type: "TXT", ttl: 10, data: [`os=${OS}`] },
              ],
            },
            undefined,
            (error) => {
              if (error) run(Effect.logWarning(problemOf(error).message));
            },
          );
        });
      }
    });

  const discover = Effect.gen(function* () {
    const found = new Map<string, Route.Candidate>();
    const sockets = yield* open(addresses());
    for (const { mdns, near } of sockets) {
      mdns.on("response", (packet, { address }) => {
        if (!near(address)) return;
        for (const { label, port, name } of announcedIn(packet)) {
          if (own.has(label) || found.size >= MOST_FOUND) continue;
          const url = `ws://${address}:${port}/ws`;
          found.set(url, { name, addresses: [url], online: true });
        }
      });
    }
    /** Asks on every network, and fails only when none takes the question. */
    const ask = Effect.gen(function* () {
      const asked = yield* Effect.forEach(sockets, ({ mdns }) =>
        Effect.result(
          Effect.callback<void, Error>((resume) =>
            mdns.query(SERVICE, "PTR", undefined, (error) =>
              resume(error ? Effect.fail(error) : Effect.void),
            ),
          ),
        ),
      );
      const failed = asked.find(Result.isFailure);
      if (failed !== undefined && asked.every(Result.isFailure))
        return yield* Effect.fail(failed.failure);
    });
    yield* ask;
    yield* Effect.sleep(ASK_AGAIN);
    yield* ask;
    yield* Effect.sleep(SEARCH_TIME);
    return [...found.values()];
  }).pipe(Effect.scoped, Effect.mapError(problemOf));

  return { announce, discover };
});
