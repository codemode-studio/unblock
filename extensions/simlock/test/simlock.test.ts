import type { agentTool, Remote } from "@unblock/extension-device/source";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import * as Gateway from "../src/gateway.ts";
import * as Simlock from "../src/simlock.ts";
import { FakeGateway, TOKEN } from "./fake-gateway.ts";

let pool: FakeGateway;
beforeEach(async () => {
  pool = await new FakeGateway().start();
});
afterEach(() => {
  vi.useRealTimers();
  pool.stop();
});

const remotes: Array<Remote> = [];
const tool: ReturnType<typeof agentTool> = {
  snapshot: async () => ({ elements: [] }),
  observe: async () => [],
  act: async () => {},
  release: async () => {},
  close: async () => {},
  elsewhere: (_, remote) => {
    remotes.push(remote);
    return {
      snapshot: async () => ({ elements: [] }),
      act: async () => {},
      screenshot: async () => Buffer.alloc(0),
      forget: async () => {},
    };
  },
};
const gateway = (token = TOKEN) => Gateway.make({ url: pool.url, token });
const connected = (limits = { most: 2, minutes: 60 }, renewEvery?: number) =>
  Simlock.make({
    gateway: Gateway.make({ url: `${pool.url}/`, token: TOKEN }),
    limits: () => limits,
    tool,
    ...(renewEvery === undefined ? {} : { renewEvery }),
  });
const phone = (model: string, change: object = {}) => ({
  spec: { platform: "ios", model, osVersion: "26.1" },
  state: "ready",
  physical: true,
  class: "phone",
  workerId: "w1",
  ...change,
});
const names = async (host: ReturnType<typeof connected>) =>
  (await host.list()).map(({ name, state }) => `${name} ${state}`);

describe("Simlock", () => {
  it("lends a phone, shows its screen, takes touches and Android's back, and gives it back", async () => {
    const host = connected();
    expect(await names(host)).toEqual(["iPhone 17 Pro off", "Pixel 9 off"]);
    await host.start("simlock:android:Pixel 9");
    const [found] = await host.list();
    const [[id, asked]] = [...pool.leases] as [[string, Record<string, unknown>]];
    expect(found).toMatchObject({ name: "Pixel 9", state: "on", serial: id, kind: "emulator" });
    expect(asked).toMatchObject({ platform: "android", device: "Pixel 9", leaseId: id });
    expect(remotes.at(-1)).toMatchObject({
      url: `${pool.url}/v1/agent-device`,
      target: { platform: "android", leaseId: id, deviceKey: "android:mobile:one" },
    });

    const watching = new AbortController();
    const session = await host.screen(id, watching.signal);
    const whole = Promise.withResolvers<boolean>();
    const over = session.run({ size: () => {}, picture: whole.resolve });
    expect(await whole.promise).toBe(true);
    const size = { width: 1320, height: 2868 };
    session.input({ type: "touch", phase: "down", x: 0.5, y: 0.5 }, size);
    session.input({ type: "key", key: "back" }, size);
    await vi.waitFor(() =>
      expect(pool.screens.sent).toEqual([
        [3, { type: "begin", x: 0.5, y: 0.5, edge: 0 }],
        [4, { button: "back" }],
      ]),
    );
    expect(pool.screens.asked.map(({ url }) => url)).toEqual([
      `/v1/leases/${id}/input`,
      `/v1/leases/${id}/stream`,
    ]);
    watching.abort();
    await over;

    await host.stop(found!.id, id);
    expect(pool.leases.size).toBe(0);
    expect(await names(host)).toEqual(["iPhone 17 Pro off", "Pixel 9 off"]);
  });

  it("offers the phones a worker can lend now, and asks for one as the phone it is", async () => {
    pool.platforms = [];
    pool.devices = [
      phone("iPhone 15"),
      phone("iPhone 13", { state: "absent" }),
      phone("iPhone 14", { workerId: "w2" }),
      phone("Apple Watch", { class: "watch" }),
      phone("iPhone 16", { physical: false }),
    ];
    const host = connected();
    const [found, ...others] = await host.list();
    expect(others).toEqual([]);
    expect(found).toMatchObject({ name: "iPhone 15 (iOS 26.1)", kind: "phone" });
    await host.start(found!.id);
    expect([...pool.leases.values()]).toMatchObject([
      { device: "iPhone 15", physical: true, osVersion: "26.1" },
    ]);
    await host.close();
  });

  it("hangs up on a request that is turned off while it waits, so the gateway drops it", async () => {
    const free = Promise.withResolvers<void>();
    pool.busy = free.promise;
    const host = connected();
    const starting = host.start("simlock:ios:iPhone 17 Pro");
    await vi.waitFor(() => expect(pool.calls).toContain("POST /v1/agent-device/rpc"));
    const [found] = await host.list();
    await host.stop(found!.id, found!.serial!);
    await starting;
    await vi.waitFor(() => expect(pool.hungUp).toBe(1));
    expect(await names(host)).toEqual(["iPhone 17 Pro off", "Pixel 9 off"]);
    free.resolve();
  });

  it("tells why the gateway lends nothing", async () => {
    pool.refusal = "No worker can boot iPhone 17 Pro.";
    await expect(connected().start("simlock:ios:iPhone 17 Pro")).rejects.toThrow(
      "No worker can boot iPhone 17 Pro.",
    );
  });

  it("notices a lease the gateway ended, and ends one itself when its time is up", async () => {
    const lost = connected(undefined, 10);
    await lost.start("simlock:android:Pixel 9");
    await vi.waitFor(() => expect(pool.calls.at(-1)).toMatch(/\/renew$/));
    pool.leases.clear();
    await vi.waitFor(async () => expect((await names(lost)).at(-1)).toBe("Pixel 9 off"));

    const short = connected({ most: 2, minutes: 0.001 }, 10_000);
    await short.start("simlock:android:Pixel 9");
    expect(pool.leases.size).toBe(1);
    await vi.waitFor(() => expect(pool.leases.size).toBe(0));
    expect((await names(short)).at(-1)).toBe("Pixel 9 off");
  });
});

describe("a gateway being connected", () => {
  it("names the commands for what is off on the gateway and on its workers", async () => {
    expect(await gateway().missing()).toEqual({ gateway: [], workers: [] });
    pool.off.gateway.add("stream").add("agent-device");
    pool.off.worker.add("input");
    expect(await gateway().missing()).toEqual({
      gateway: [
        "simlock --gateway config set capabilities.stream.enabled true",
        "simlock --gateway config set capabilities.agent-device.enabled true",
      ],
      workers: ["simlock config set capabilities.input.enabled true"],
    });
  });

  it("refuses a wrong token, one that can't borrow, and an address that is something else", async () => {
    await gateway().check();
    await expect(gateway("slk_other").check()).rejects.toThrow("refused the agent token");
    pool.role = "viewer";
    await expect(gateway().check()).rejects.toThrow("Make one with the agent role.");
    const gone = gateway();
    pool.stop();
    await expect(gone.check()).rejects.toThrow("can't be reached");
  });
});
