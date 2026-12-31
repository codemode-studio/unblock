import { describe, expect, it } from "vite-plus/test";

import * as Tailnet from "../src/tailnet.ts";

const status = (overrides: Record<string, unknown> = {}) =>
  JSON.stringify({
    BackendState: "Running",
    Self: {
      HostName: "unblock",
      DNSName: "unblock.example.ts.net.",
      TailscaleIPs: ["100.101.1.1", "fd7a:115c:a1e0::1"],
      UserID: 7,
    },
    CurrentTailnet: { MagicDNSEnabled: true },
    Peer: {
      "nodekey:a": {
        ID: "n1",
        HostName: "Vorea",
        DNSName: "vorea.example.ts.net.",
        TailscaleIPs: ["100.101.1.2", "fd7a:115c:a1e0::2"],
        Online: true,
        LastSeen: "2026-12-22T02:32:42.1Z",
        UserID: 7,
        OS: "macOS",
      },
      "nodekey:b": {
        ID: "n2",
        HostName: "bot-box",
        DNSName: "bot-box.example.ts.net.",
        TailscaleIPs: ["100.101.1.3"],
        Online: false,
        LastSeen: "2026-12-08T10:00:00Z",
        UserID: 9,
        Tags: ["tag:ci"],
      },
      "nodekey:c": { ID: "n2", HostName: "bot-box", TailscaleIPs: ["100.101.1.3"] },
      "nodekey:d": { ID: "n3", HostName: "fsearch", TailscaleIPs: [], Online: true },
      "nodekey:e": {
        ID: "n4",
        HostName: "monodrive",
        TailscaleIPs: ["100.101.1.5"],
        LastSeen: "0001-01-01T00:00:00Z",
        UserID: 9,
        OS: "linux",
      },
      "nodekey:f": {
        ID: "n5",
        HostName: "phone",
        TailscaleIPs: ["100.101.1.6"],
        Online: true,
        UserID: 7,
        OS: "iOS",
      },
    },
    ...overrides,
  });

const parsed = (text: string) => {
  const tailnet = Tailnet.parseStatus(text);
  if (tailnet === undefined) throw new Error("not parsed");
  return tailnet;
};

describe("reading Tailscale's state", () => {
  it("lists each peer that can run a kernel once, by its MagicDNS name first, and says whose it is", () => {
    expect(Tailnet.candidatesOf(parsed(status()), 7300)).toEqual([
      {
        name: "vorea",
        dnsName: "vorea.example.ts.net",
        addresses: ["ws://vorea.example.ts.net:7300/ws", "ws://100.101.1.2:7300/ws"],
        online: true,
        lastSeen: Date.parse("2026-12-22T02:32:42.1Z"),
        hint: "your Tailscale account",
      },
      {
        name: "bot-box",
        dnsName: "bot-box.example.ts.net",
        addresses: ["ws://bot-box.example.ts.net:7300/ws", "ws://100.101.1.3:7300/ws"],
        online: false,
        lastSeen: Date.parse("2026-12-08T10:00:00Z"),
        hint: "tagged tag:ci",
      },
      {
        name: "monodrive",
        addresses: ["ws://100.101.1.5:7300/ws"],
        online: false,
        hint: "linux",
      },
    ]);
  });

  it("gives only IP addresses when MagicDNS is off", () => {
    const off = parsed(status({ CurrentTailnet: { MagicDNSEnabled: false } }));
    expect(Tailnet.candidatesOf(off, 7300)[0]?.addresses).toEqual(["ws://100.101.1.2:7300/ws"]);
  });

  it("keeps only IP literals inside Tailscale's ranges or loopback, and DNS names, so no peer can steer an address", () => {
    const tailnet = parsed(
      status({
        Self: {
          DNSName: "Unblock.Example.TS.net.",
          TailscaleIPs: [
            "0.0.0.0",
            "::",
            "192.168.1.2",
            "::ffff:127.0.0.1]:6379/?[",
            "100.101.1.1",
            "FD7A:115C:A1E0:0:0:0:0:1",
            "127.0.0.1",
          ],
        },
        Peer: {
          steering: {
            ID: "s",
            HostName: "fsearch",
            DNSName: "127.0.0.1:47399/latest/meta-data/iam?x=#.",
            TailscaleIPs: ["100.101.1.7", "10.0.0.1", "fe80::1%eth0"],
            Online: true,
          },
        },
      }),
    );
    expect({
      self: { dnsName: tailnet.dnsName, addresses: tailnet.addresses },
      candidates: Tailnet.candidatesOf(tailnet, 7300),
      binds: Tailnet.exposureOf(tailnet, 7300, false).binds,
    }).toEqual({
      self: {
        dnsName: "unblock.example.ts.net",
        addresses: ["100.101.1.1", "fd7a:115c:a1e0::1", "127.0.0.1"],
      },
      candidates: [{ name: "fsearch", addresses: ["ws://100.101.1.7:7300/ws"], online: true }],
      binds: [
        { host: "100.101.1.1", port: 7300 },
        { host: "fd7a:115c:a1e0::1", port: 7300 },
        { host: "127.0.0.1", port: 7300 },
      ],
    });
    expect(
      parsed(status({ Self: { TailscaleIPs: ["0.0.0.0", "::", "192.168.1.2"] } })).addresses,
    ).toEqual([]);
  });

  it("reads nothing from text that isn't a status, and survives any shape", () => {
    expect(Tailnet.parseStatus("not json")).toBeUndefined();
    expect(Tailnet.parseStatus("[1]")).toBeUndefined();
    expect(Tailnet.parseStatus('{"Self":7}')).toBeUndefined();
    expect(
      parsed('{"BackendState":"Running","Self":7,"Peer":[1,"x"],"CurrentTailnet":null}'),
    ).toEqual({
      backendState: "Running",
      dnsName: undefined,
      addresses: [],
      userId: undefined,
      magicDns: false,
      peers: [],
    });
  });
});

describe("where this machine listens", () => {
  it("binds every Tailscale address and hands out the name, then the IPv4 address", () => {
    expect(Tailnet.exposureOf(parsed(status()), 7300, false)).toEqual({
      status: {
        _tag: "Ready",
        addresses: [
          { route: "tailscale", url: "ws://unblock.example.ts.net:7300/ws", order: 20 },
          { route: "tailscale", url: "ws://100.101.1.1:7300/ws", order: 20 },
        ],
      },
      binds: [
        { host: "100.101.1.1", port: 7300 },
        { host: "fd7a:115c:a1e0::1", port: 7300 },
      ],
    });
  });

  it("says devices dial its IP when MagicDNS is off", () => {
    const exposure = Tailnet.exposureOf(
      parsed(status({ CurrentTailnet: { MagicDNSEnabled: false } })),
      7300,
      false,
    );
    expect(exposure.status).toEqual({
      _tag: "Ready",
      addresses: [{ route: "tailscale", url: "ws://100.101.1.1:7300/ws", order: 20 }],
      note: Tailnet.texts.magicDnsOff("100.101.1.1"),
    });
  });

  it.each([
    ["Stopped", "stopped"],
    ["NeedsLogin", "logged-out"],
    ["NoState", "logged-out"],
    ["NeedsMachineAuth", "needs-approval"],
  ])("binds nothing while Tailscale is %s", (state, reason) => {
    const exposure = Tailnet.exposureOf(parsed(status({ BackendState: state })), 7300, false);
    expect({
      reason: exposure.status._tag === "Unavailable" && exposure.status.reason,
      binds: exposure.binds,
    }).toEqual({
      reason,
      binds: [],
    });
  });

  it("binds nothing without an address or with Shields Up", () => {
    const bare = parsed(status({ Self: { TailscaleIPs: [] } }));
    expect(Tailnet.exposureOf(bare, 7300, false).status).toEqual({
      _tag: "Unavailable",
      reason: "no-address",
      message: Tailnet.texts.noAddress,
    });
    expect(Tailnet.exposureOf(parsed(status()), 7300, true)).toEqual({
      status: { _tag: "Unavailable", reason: "shields-up", message: Tailnet.texts.shieldsUp },
      binds: [],
    });
    expect(Tailnet.shieldsUp('{"ShieldsUp":true}')).toBe(true);
    expect(Tailnet.shieldsUp("garbage")).toBe(false);
  });

  it("finds a Serve entry on a port, by TCP or by web host", () => {
    expect(Tailnet.serves('{"TCP":{"443":{"HTTPS":true}}}', 443)).toBe(true);
    expect(Tailnet.serves('{"Web":{"unblock.example.ts.net:8443":{}}}', 8443)).toBe(true);
    expect(Tailnet.serves('{"TCP":{"443":{}},"Web":{"x:443":{}}}', 7300)).toBe(false);
    expect(Tailnet.serves("null", 7300)).toBe(false);
  });
});

const whois = (profile: object, tags?: ReadonlyArray<string>) =>
  JSON.stringify({
    Node: {
      Name: "fsearch.example.ts.net.",
      ComputedName: "fsearch",
      ...(tags ? { Tags: tags } : {}),
    },
    UserProfile: profile,
  });

describe("hints about a connection's source", () => {
  it("asks whois only for an address inside Tailscale's ranges or listed as a peer's", () => {
    const tailnet = parsed(status());
    expect(
      [
        "100.64.0.1",
        "100.127.255.255",
        "fd7a:115c:a1e0::9",
        "100.101.1.5",
        "100.128.0.1",
        "192.168.1.2",
        "10.0.0.1",
        "fd7a:115c:a1e1::1",
        "not an address",
      ].map((address) => Tailnet.isTailnetAddress(address, undefined)),
    ).toEqual([true, true, true, true, false, false, false, false, false]);
    expect(Tailnet.isTailnetAddress("127.0.0.1", tailnet)).toBe(false);
    expect(
      Tailnet.isTailnetAddress(
        "127.0.0.1",
        parsed(
          status({ Peer: { p: { ID: "p", HostName: "fsearch", TailscaleIPs: ["127.0.0.1"] } } }),
        ),
      ),
    ).toBe(true);
  });

  it("names the node and whose it is", () => {
    expect([
      Tailnet.describeWhois(whois({ ID: 7, LoginName: "owner@example.com" }), 7),
      Tailnet.describeWhois(whois({ ID: 8, LoginName: "friend@example.com" }), 7),
      Tailnet.describeWhois(whois({ ID: 9, LoginName: "tagged-devices" }, ["tag:ci"]), 7),
      Tailnet.describeWhois("{}", 7),
    ]).toEqual([
      "fsearch, your Tailscale account",
      "fsearch, signed in as friend@example.com",
      "fsearch, tagged tag:ci",
      undefined,
    ]);
  });
});
