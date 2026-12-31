import * as NodeNet from "node:net";

import type { RouteProblem, RouteStatus } from "@unblock/contracts/machine";
import type * as Route from "@unblock/extension-machines/route";
import type { TailscaleCommandError } from "@unblock/tailscale";

export interface Problem {
  readonly reason: RouteProblem;
  readonly message: string;
}

export interface Peer {
  readonly id: string;
  readonly name: string;
  readonly dnsName?: string;
  readonly addresses: ReadonlyArray<string>;
  readonly online: boolean;
  readonly lastSeen?: number;
  readonly sameUser: boolean;
  readonly os?: string;
  readonly tags: ReadonlyArray<string>;
}

/** What `tailscale status --json` says, read without trusting its shape. */
export interface Tailnet {
  readonly backendState: string;
  readonly dnsName: string | undefined;
  readonly addresses: ReadonlyArray<string>;
  readonly userId: number | undefined;
  /** Undefined when Tailscale couldn't be asked. */
  readonly magicDns: boolean | undefined;
  readonly peers: ReadonlyArray<Peer>;
}

type Json = { readonly [key: string]: unknown };

const objectOf = (value: unknown): Json | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Json)
    : undefined;
const stringOf = (value: unknown) =>
  typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
const numberOf = (value: unknown) => (typeof value === "number" ? value : undefined);
const stringsOf = (value: unknown) =>
  Array.isArray(value) ? value.flatMap((item) => (typeof item === "string" ? [item] : [])) : [];

const parseJson = (text: string) => {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
};

/** `text` as an IP literal in its usual form, or undefined when it is anything else. */
const ipOf = (text: string) => {
  const family = NodeNet.isIP(text);
  if (family === 4) return text.split(".").map(Number).join(".");
  if (family !== 6 || text.includes("%")) return undefined;
  return new URL(`http://[${text}]/`).hostname.slice(1, -1);
};

export const isIPv4 = (address: string) => NodeNet.isIPv4(address);

const inRange = (ip: string) => {
  if (NodeNet.isIPv4(ip)) {
    const [first = 0, second = 0] = ip.split(".").map(Number);
    return first === 100 && second >= 64 && second <= 127;
  }
  return ip.startsWith("fd7a:115c:a1e0:");
};

const isLoopback = (ip: string) => ip === "::1" || (NodeNet.isIPv4(ip) && ip.startsWith("127."));

/**
 * `text` as an address Tailscale may hand out: an IP literal inside
 * Tailscale's ranges, or loopback, in its usual form. Anything else,
 * including a wildcard or a LAN address, is undefined.
 */
export const addressOf = (text: string) => {
  const ip = ipOf(text);
  return ip !== undefined && (inRange(ip) || isLoopback(ip)) ? ip : undefined;
};

const addressesOf = (value: unknown) =>
  stringsOf(value).flatMap((text) => {
    const address = addressOf(text);
    return address === undefined ? [] : [address];
  });

/** This computer's network interfaces, as `os.networkInterfaces` gives them. */
export type Interfaces = Readonly<
  Record<
    string,
    ReadonlyArray<{ readonly address: string; readonly internal: boolean }> | undefined
  >
>;

/**
 * The addresses Tailscale gave this computer, read without asking Tailscale. Internet providers
 * hand out its IPv4 range too, so an interface counts only with an address in its IPv6 range.
 */
export const addressesOn = (interfaces: Interfaces) =>
  Object.values(interfaces).flatMap((entries = []) => {
    const addresses = addressesOf(
      entries.flatMap(({ address, internal }) => (internal ? [] : [address])),
    );
    return addresses.some((address) => !isIPv4(address)) ? addresses : [];
  });

/** `text` as a DNS name, lowercase and without its trailing dot, or undefined when it isn't one. */
export const dnsNameOf = (text: string | undefined) => {
  const name = text?.toLowerCase().replace(/\.$/, "");
  return name !== undefined && /^[a-z0-9-]+(\.[a-z0-9-]+)*$/.test(name) ? name : undefined;
};

const lastSeenOf = (value: unknown) => {
  const text = stringOf(value);
  if (text === undefined || text.startsWith("0001-")) return undefined;
  const at = Date.parse(text);
  return Number.isNaN(at) ? undefined : at;
};

/** `status --json`'s fields Unblock uses, or undefined when it isn't a status. */
export const parseStatus = (text: string): Tailnet | undefined => {
  const status = objectOf(parseJson(text));
  const backendState = stringOf(status?.["BackendState"]);
  if (status === undefined || backendState === undefined) return undefined;
  const self = objectOf(status["Self"]);
  const userId = numberOf(self?.["UserID"]);
  const seen = new Set<string>();
  const peers = Object.values(objectOf(status["Peer"]) ?? {}).flatMap((value): Array<Peer> => {
    const peer = objectOf(value);
    const addresses = addressesOf(peer?.["TailscaleIPs"]);
    const dnsName = dnsNameOf(stringOf(peer?.["DNSName"]));
    const name =
      (dnsName === undefined ? undefined : dnsName.split(".")[0]) || stringOf(peer?.["HostName"]);
    const id = stringOf(peer?.["ID"]) ?? name;
    if (peer === undefined || addresses.length === 0 || name === undefined || id === undefined) {
      return [];
    }
    if (seen.has(id)) return [];
    seen.add(id);
    const lastSeen = lastSeenOf(peer["LastSeen"]);
    const os = stringOf(peer["OS"]);
    const peerUser = numberOf(peer["UserID"]);
    return [
      {
        id,
        name,
        ...(dnsName === undefined ? {} : { dnsName }),
        addresses,
        online: peer["Online"] === true,
        ...(lastSeen === undefined ? {} : { lastSeen }),
        sameUser: userId !== undefined && peerUser === userId,
        ...(os === undefined ? {} : { os }),
        tags: stringsOf(peer["Tags"]),
      },
    ];
  });
  return {
    backendState,
    dnsName: dnsNameOf(stringOf(self?.["DNSName"])),
    addresses: addressesOf(self?.["TailscaleIPs"]),
    userId,
    magicDns: objectOf(status["CurrentTailnet"])?.["MagicDNSEnabled"] === true,
    peers,
  };
};

/** Whether `debug prefs` says Shields Up is on; anything unreadable says no. */
export const shieldsUp = (text: string) => objectOf(parseJson(text))?.["ShieldsUp"] === true;

/** Whether `serve status --json` has a TCP or web entry on `port`. */
export const serves = (text: string, port: number) => {
  const status = objectOf(parseJson(text));
  const web = Object.keys(objectOf(status?.["Web"]) ?? {});
  return (
    Object.hasOwn(objectOf(status?.["TCP"]) ?? {}, String(port)) ||
    web.some((hostPort) => hostPort.slice(hostPort.lastIndexOf(":") + 1) === String(port))
  );
};

/**
 * What `whois --json` says about a node, for display: its name, then whose
 * it is. `userId` is this machine's user, to say "your Tailscale account".
 */
export const describeWhois = (text: string, userId: number | undefined) => {
  const whois = objectOf(parseJson(text));
  const node = objectOf(whois?.["Node"]);
  const nodeName = stringOf(node?.["ComputedName"]) ?? stringOf(node?.["Name"])?.split(".")[0];
  if (node === undefined || nodeName === undefined) return undefined;
  const tags = stringsOf(node["Tags"]);
  const profile = objectOf(whois?.["UserProfile"]);
  const login = stringOf(profile?.["LoginName"]);
  const owner =
    tags.length > 0
      ? `tagged ${tags.join(", ")}`
      : userId !== undefined && numberOf(profile?.["ID"]) === userId
        ? "your Tailscale account"
        : login === undefined
          ? undefined
          : `signed in as ${login}`;
  return owner === undefined ? nodeName : `${nodeName}, ${owner}`;
};

/**
 * Whether `whois` may be asked about `address`: it is inside Tailscale's
 * ranges, or the tailnet last read lists it as a peer's.
 */
export const isTailnetAddress = (address: string, tailnet: Tailnet | undefined) => {
  const ip = ipOf(address);
  return (
    ip !== undefined &&
    (inRange(ip) || (tailnet?.peers.some((peer) => peer.addresses.includes(ip)) ?? false))
  );
};

/** The channel's URL on `host`, a checked DNS name or IP address, and `port`. */
const urlOf = (host: string, port: number) => {
  const url = new URL("ws://unblock.invalid/ws");
  url.hostname = NodeNet.isIPv6(host) ? `[${host}]` : host;
  url.port = String(port);
  return url.href;
};

/** Where devices dial a machine on the tailnet: its MagicDNS name first, then its IPv4. */
const dialable = (
  dnsName: string | undefined,
  magicDns: boolean | undefined,
  addresses: ReadonlyArray<string>,
  port: number,
) => {
  const ipv4 = addresses.filter(isIPv4);
  return [
    ...(magicDns && dnsName !== undefined ? [urlOf(dnsName, port)] : []),
    ...(ipv4.length > 0 ? ipv4 : addresses).map((address) => urlOf(address, port)),
  ];
};

export const texts = {
  missing:
    "Tailscale isn't installed here. Install it from tailscale.com/download, sign in, and Unblock will use it. If it is installed somewhere else, set the tailscale.program setting to its path.",
  notRunning:
    "Tailscale is installed but its service isn't running. Start it (`sudo systemctl start tailscaled`, or open the Tailscale app).",
  stopped:
    "Tailscale is turned off on this machine. Turn it on with `tailscale up` or the Tailscale app.",
  loggedOut: "Tailscale is signed out. Sign in with `tailscale login` or the Tailscale app.",
  needsApproval:
    "This machine is waiting for a tailnet admin to approve it in the Tailscale admin console.",
  noPermission:
    "This user can't read Tailscale's state. Run the kernel as a user who can, or ask an admin.",
  noAddress:
    "Tailscale has no address here that Unblock can listen on. It may still be starting; Unblock tries again every 30 seconds. On a container in userspace networking mode, this route can't work yet.",
  shieldsUp:
    "Tailscale's Shields Up is on, so this machine refuses connections from your tailnet. Turn it off with `tailscale set --shields-up=false` if you want devices to reach it.",
  servedPort: (port: number) =>
    `Port ${port} on this machine's Tailscale address is used by a Tailscale Serve entry of another app. Unblock leaves it alone; choose another port in the tailscale.expose setting.`,
  takenPort: (host: string, port: number) =>
    `Port ${port} on ${host} is used by another program. Choose another port in the tailscale.expose setting.`,
  magicDnsOff: (address: string) =>
    `MagicDNS is off on your tailnet, so devices reach this machine by its Tailscale IP ${address}. Pairing survives an IP change; run \`un connect <new IP>\` on the device if it changes.`,
  noAnswer: "Tailscale didn't answer in time. Unblock tries again every 30 seconds.",
  unreadable: "Tailscale answered in a form Unblock can't read.",
  failed: "Tailscale failed. Unblock tries again every 30 seconds.",
};

/** Why running `tailscale` failed, as a route's problem. Stderr is never quoted. */
export const problemOf = (error: TailscaleCommandError): Problem => {
  switch (error._tag) {
    case "TailscaleCommandSpawnError":
      return { reason: "missing", message: texts.missing };
    case "TailscaleCommandTimeoutError":
      return { reason: "other", message: texts.noAnswer };
    case "TailscaleCommandOutputError":
      return { reason: "other", message: texts.unreadable };
    case "TailscaleCommandExitError":
      switch (error.stderrDiagnostic) {
        case "not-running":
          return { reason: "not-running", message: texts.notRunning };
        case "permission-denied":
          return { reason: "no-permission", message: texts.noPermission };
        case "not-logged-in":
          return { reason: "logged-out", message: texts.loggedOut };
        default:
          return { reason: "other", message: texts.failed };
      }
    default:
      return { reason: "other", message: texts.failed };
  }
};

/** Why a tailnet in `backendState` can't take connections, or undefined when it can. */
export const problemOfState = (backendState: string): Problem | undefined => {
  switch (backendState) {
    case "Stopped":
      return { reason: "stopped", message: texts.stopped };
    case "NeedsLogin":
    case "NoState":
      return { reason: "logged-out", message: texts.loggedOut };
    case "NeedsMachineAuth":
      return { reason: "needs-approval", message: texts.needsApproval };
    default:
      return undefined;
  }
};

export const unavailable = (problem: Problem): Route.Exposure => ({
  status: { _tag: "Unavailable", ...problem },
  binds: [],
});

/** Where this machine listens on its tailnet on `port`, or why it can't. */
export const exposureOf = (tailnet: Tailnet, port: number, shielded: boolean): Route.Exposure => {
  const problem = problemOfState(tailnet.backendState);
  if (problem !== undefined) return unavailable(problem);
  if (tailnet.addresses.length === 0) {
    return unavailable({ reason: "no-address", message: texts.noAddress });
  }
  if (shielded) return unavailable({ reason: "shields-up", message: texts.shieldsUp });
  const named = tailnet.magicDns && tailnet.dnsName !== undefined;
  const addresses = dialable(tailnet.dnsName, tailnet.magicDns, tailnet.addresses, port).map(
    (url) => ({ route: "tailscale", url, order: 20 }),
  );
  const shown = tailnet.addresses.find(isIPv4) ?? tailnet.addresses[0] ?? "";
  const status: RouteStatus =
    named || tailnet.magicDns === undefined
      ? { _tag: "Ready", addresses }
      : { _tag: "Ready", addresses, note: texts.magicDnsOff(shown) };
  return { status, binds: tailnet.addresses.map((host) => ({ host, port })) };
};

const KERNELLESS = new Set(["iOS", "android", "tvOS"]);

/** The peers that might run a kernel, each with the URLs to probe on `port`. */
export const candidatesOf = (tailnet: Tailnet, port: number): ReadonlyArray<Route.Candidate> =>
  tailnet.peers
    .filter(({ os }) => os === undefined || !KERNELLESS.has(os))
    .map((peer) => {
      const hint = peer.sameUser
        ? "your Tailscale account"
        : peer.tags.length > 0
          ? `tagged ${peer.tags.join(", ")}`
          : peer.os;
      return {
        name: peer.name,
        ...(peer.dnsName === undefined ? {} : { dnsName: peer.dnsName }),
        addresses: dialable(peer.dnsName, tailnet.magicDns, peer.addresses, port),
        online: peer.online,
        ...(peer.lastSeen === undefined ? {} : { lastSeen: peer.lastSeen }),
        ...(hint === undefined ? {} : { hint }),
      };
    });
