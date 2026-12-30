import * as NodeDns from "node:dns";
import * as NodeHttp from "node:http";
import * as NodeHttps from "node:https";
import * as NodeNet from "node:net";

import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { LOOPBACK } from "./servers.ts";

const TIMEOUT = 12_000;
const BODY_MOST = 256 * 1024;

/** Where an address is, as this computer sees it. Nothing asks for a `reserved` one. */
export type Place = "public" | "private" | "loopback" | "reserved";

export class Unreachable extends Schema.TaggedError<Unreachable>()("Unreachable", {
  reason: Schema.String,
}) {
  override get message() {
    return this.reason;
  }
}

const listOf = (v4: ReadonlyArray<string>, v6: ReadonlyArray<string>) => {
  const list = new NodeNet.BlockList();
  const add = (subnet: string, offset: number, family: "ipv4" | "ipv6", prefix = "") => {
    const [network = "", bits = ""] = subnet.split("/");
    list.addSubnet(prefix + network, offset + Number(bits), family);
  };
  for (const subnet of v4) {
    add(subnet, 0, "ipv4");
    // The same address through NAT64.
    add(subnet, 96, "ipv6", "64:ff9b::");
  }
  for (const subnet of v6) add(subnet, 0, "ipv6");
  return list;
};

const PLACES = [
  ["loopback", listOf(["127.0.0.0/8"], ["::1/128"])],
  [
    "private",
    listOf(["10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "100.64.0.0/10"], ["fc00::/7"]),
  ],
  [
    "reserved",
    listOf(
      [
        "0.0.0.0/8",
        "169.254.0.0/16",
        "192.0.0.0/24",
        "192.0.2.0/24",
        "198.18.0.0/15",
        "198.51.100.0/24",
        "203.0.113.0/24",
        "224.0.0.0/4",
        "240.0.0.0/4",
      ],
      [
        "::/96",
        "64:ff9b:1::/48",
        "2001:db8::/32",
        "2002::/16",
        "fe80::/10",
        "fec0::/10",
        "ff00::/8",
      ],
    ),
  ],
] as const;

export const placeOf = (address: string): Place => {
  const family = NodeNet.isIPv6(address) ? "ipv6" : "ipv4";
  return PLACES.find(([, list]) => list.check(address, family))?.[0] ?? "public";
};

const literalOf = (url: URL) => {
  const host = url.hostname.replace(/^\[|\]$/g, "");
  return NodeNet.isIP(host) === 0 ? undefined : host;
};

const addressesOf = (url: URL) => {
  const literal = literalOf(url);
  return literal !== undefined
    ? Effect.succeed([literal])
    : Effect.tryPromise({
        try: () => NodeDns.promises.lookup(url.hostname, { all: true }),
        catch: () => new Unreachable({ reason: `${url.host} can't be found.` }),
      }).pipe(Effect.map((found) => found.map(({ address }) => address)));
};

/** Where a server a person named is. Only a name typed as this computer's own counts as loopback. */
export const placeOfServer = (url: URL): Effect.Effect<Place, Unreachable> =>
  LOOPBACK.has(url.hostname)
    ? Effect.succeed("loopback")
    : Effect.map(addressesOf(url), (addresses) =>
        addresses.every((address) => placeOf(address) === "private") ? "private" : "public",
      );

const mayReach = (address: string, near: Place) => {
  const place = placeOf(address);
  return place === "public" || (place !== "reserved" && place === near);
};

const refusal = (url: URL) =>
  new Unreachable({
    reason: `${url.host} is on this computer or a private network, and the server is not, so it was not asked.`,
  });

/** An address a server at `near` gave, if it is one to use: never plain http off this computer. */
export const given = (text: string, near: Place): Effect.Effect<URL, Unreachable> => {
  const url = URL.parse(text);
  if (url === null || url.username !== "" || url.password !== "" || url.hash !== "") {
    return Effect.fail(
      new Unreachable({ reason: "It gave an address for signing in that is not a plain URL." }),
    );
  }
  const isHere = url.protocol === "http:" && LOOPBACK.has(url.hostname) && near === "loopback";
  if (url.protocol !== "https:" && !isHere) {
    return Effect.fail(
      new Unreachable({
        reason: `It signs in at ${url.protocol}//${url.host}, which is not https.`,
      }),
    );
  }
  const literal = literalOf(url);
  return literal === undefined || mayReach(literal, near)
    ? Effect.succeed(url)
    : Effect.fail(refusal(url));
};

/** As `given`, for an address a browser opens, so its name is looked up here first. */
export const opened = (text: string, near: Place) =>
  Effect.tap(given(text, near), (url) =>
    Effect.flatMap(addressesOf(url), (addresses) =>
      addresses.every((address) => mayReach(address, near))
        ? Effect.void
        : Effect.fail(refusal(url)),
    ),
  );

export interface Answer {
  readonly status: number;
  readonly headers: NodeHttp.IncomingHttpHeaders;
  readonly body: string;
}

/**
 * Asks `url` and never follows a redirect. The connection goes only to an address checked in the
 * lookup it uses, so a name can't change between the check and the request.
 */
export const ask = (
  url: URL,
  near: Place,
  options: {
    readonly method?: "GET" | "POST";
    readonly headers?: Readonly<Record<string, string>>;
    readonly body?: string;
  } = {},
): Effect.Effect<Answer, Unreachable> => {
  const literal = literalOf(url);
  if (literal !== undefined && !mayReach(literal, near)) return Effect.fail(refusal(url));
  let refused = false;
  const lookup: NodeNet.LookupFunction = (hostname, wanted, done) => {
    NodeDns.lookup(hostname, { ...wanted, all: true }, (error, found) => {
      if (error !== null) return done(error, "", 0);
      const allowed = found.filter(({ address }) => mayReach(address, near));
      const [first] = allowed;
      if (first === undefined) {
        refused = true;
        return done(new Error("Not an address to reach."), "", 0);
      }
      return wanted.all === true ? done(null, allowed) : done(null, first.address, first.family);
    });
  };
  return Effect.tryPromise({
    try: (signal) =>
      new Promise<Answer>((resolve, reject) => {
        const request = (url.protocol === "https:" ? NodeHttps : NodeHttp).request(
          url,
          {
            method: options.method ?? "GET",
            headers: { accept: "application/json", ...options.headers },
            agent: false,
            lookup,
            signal: AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT)]),
          },
          (response) => {
            const chunks: Array<Buffer> = [];
            let size = 0;
            response.on("data", (chunk: Buffer) => {
              size += chunk.length;
              if (size > BODY_MOST) response.destroy(new Error("Too long."));
              else chunks.push(chunk);
            });
            response.on("error", reject);
            response.on("end", () =>
              resolve({
                status: response.statusCode ?? 0,
                headers: response.headers,
                body: Buffer.concat(chunks).toString("utf8"),
              }),
            );
          },
        );
        request.on("error", reject);
        request.end(options.body);
      }),
    catch: () =>
      refused ? refusal(url) : new Unreachable({ reason: `${url.host} did not answer.` }),
  });
};
