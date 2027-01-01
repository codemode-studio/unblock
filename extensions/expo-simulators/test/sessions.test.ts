import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import type { agentTool, Remote } from "@unblock/extension-device/source";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import * as Api from "../src/api.ts";
import * as Ledger from "../src/ledger.ts";
import * as Sessions from "../src/sessions.ts";
import { FakeExpo, NEXT, PROJECT, TOKEN, WHOLE } from "./fake-expo.ts";

let expo: FakeExpo;
let folder: string;
beforeEach(async () => {
  expo = await new FakeExpo().start();
  folder = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "un-expo-"));
});
afterEach(async () => {
  await expo.stop();
  NodeFS.rmSync(folder, { recursive: true, force: true });
});

const remotes: Array<Remote> = [];
const nothing = { snapshot: async () => ({ elements: [] }), act: async () => {} };
const tool: ReturnType<typeof agentTool> = {
  ...nothing,
  observe: async () => [],
  release: async () => {},
  close: async () => {},
  elsewhere: (_, remote) => {
    remotes.push(remote);
    return { ...nothing, screenshot: async () => Buffer.alloc(0), forget: async () => {} };
  },
};
const ledgerAt = (now?: () => number) =>
  Ledger.make(NodePath.join(folder, "data", "sessions.json"), now);
const recorded = () =>
  JSON.parse(
    NodeFS.readFileSync(NodePath.join(folder, "data", "sessions.json"), "utf8"),
  ) as ReadonlyArray<Ledger.Entry>;
const connected = (ledger = ledgerAt()) =>
  Sessions.make({
    api: Api.make(TOKEN, expo.url),
    ledger,
    limits: () => ({ most: 2, minutes: 30, idle: 10 }),
    project: async (thread) => {
      if (thread === undefined) throw new Error("Choose a project.");
      return PROJECT;
    },
    tool,
    lookEvery: 5,
    checkEvery: 20,
  });

const SIZE = { width: 1, height: 1 };
const IPHONE = "expo-simulators:ios";
const ANDROID = "expo-simulators:android";
const states = async (host: ReturnType<typeof connected>) =>
  (await host.list()).map(({ name, state }) => `${name} ${state}`);

describe("Expo Simulators", () => {
  it.each([
    {
      id: IPHONE,
      platform: "IOS",
      target: { platform: "ios", udid: "SIM-1" },
      sent: [
        '\u0003{"type":"begin","x":0.5,"y":0.25,"edge":0}',
        '\u0004{"button":"home"}',
        '\u000b{"dx":0,"dy":0.25,"x":0.5,"y":0.5}',
      ],
    },
    {
      id: ANDROID,
      platform: "ANDROID",
      target: { platform: "android", serial: "emulator-5554" },
      sent: [
        '{"type":"touch","action":"down","x":0.5,"y":0.25}',
        '{"type":"home"}',
        '{"type":"touch","action":"down","x":0.5,"y":0.5}',
        '{"type":"touch","action":"move","x":0.5,"y":0.25}',
        '{"type":"touch","action":"up","x":0.5,"y":0.25}',
      ],
    },
  ])("runs $platform, shows it over WebRTC, takes input and stops", async (expected) => {
    const host = connected();
    await host.start(expected.id, "thread");
    expect(expo.running).toEqual([
      expect.objectContaining({
        appId: PROJECT,
        platform: expected.platform,
        maxRunTimeMinutes: 30,
        maxIdleTimeMinutes: 10,
      }),
    ]);
    expect(remotes.at(-1)).toMatchObject({ token: "agent_secret", target: expected.target });

    const { serial } = (await host.list()).find(({ state }) => state === "on")!;
    const watching = new AbortController();
    const session = await host.screen(serial!, watching.signal);
    const pictures: Array<readonly [boolean, Buffer]> = [];
    const over = session.run({
      size: () => {},
      picture: (key, bytes) => void pictures.push([key, bytes]),
    });
    await vi.waitFor(() => expect(pictures).toHaveLength(2), 10_000);
    expect(pictures).toEqual([
      [true, WHOLE],
      [false, NEXT],
    ]);
    session.refresh();
    await vi.waitFor(() => expect(pictures[2]).toEqual([true, WHOLE]), 5_000);

    session.input({ type: "touch", phase: "down", x: 0.5, y: 0.25 }, SIZE);
    session.input({ type: "key", key: "home" }, SIZE);
    session.input({ type: "scroll", x: 0.5, y: 0.5, dx: 0, dy: -0.25 }, SIZE);
    await vi.waitFor(() => expect(expo.sent).toEqual(expected.sent));
    expect((await host.screenshot(serial!)).toString()).toBe("a picture");

    watching.abort();
    await over;
    await vi.waitFor(() => expect(expo.viewers.size).toBe(0));
    await host.stop(expected.id, serial!);
    expect(expo.running).toEqual([]);
    expect(recorded()).toEqual([]);
  });

  it("starts nothing without a project", async () => {
    await expect(connected().start(IPHONE)).rejects.toThrow("Choose a project.");
    expect(expo.sessions).toEqual([]);
  });

  it("stops a session that is given up while it starts, and lets go of one Expo ended", async () => {
    const host = connected();
    expo.isReady = false;
    const starting = host.start(IPHONE, "thread");
    await vi.waitFor(() => expect(expo.running).toHaveLength(1));
    await host.stop(IPHONE, "");
    await starting;
    expect(expo.running).toEqual([]);

    expo.isReady = true;
    await host.start(IPHONE, "thread");
    expect(await states(host)).toEqual(["iPhone on", "iPhone (2) off", "Android off"]);
    expo.sessions.at(-1)!.status = "STOPPED";
    await vi.waitFor(async () => expect(await states(host)).toEqual(["iPhone off", "Android off"]));
    expect(recorded()).toEqual([]);
  });

  it("finds and stops what a lost answer, a failed stop or a crash left running, and nothing else", async () => {
    const api = Api.make(TOKEN, expo.url);
    const ledger = ledgerAt();
    const host = connected(ledger);
    expo.loses = true;
    await expect(host.start(IPHONE, "thread")).rejects.toThrow("Expo answered 502.");
    expo.loses = false;
    await host.start(IPHONE, "thread");
    expo.keeps = "Busy";
    await expect(host.stop(IPHONE, "")).rejects.toThrow("Expo said: Busy");
    await ledger.sweep(api);
    expect(expo.running).toHaveLength(2);
    expo.keeps = undefined;
    await host.start(ANDROID, "thread");
    const mine = { appId: PROJECT, name: "someone else's", platform: "IOS" } as const;
    expo.sessions.push({ id: "other", input: mine, status: "IN_PROGRESS" });

    await ledger.sweep(api);
    expect(expo.running).toEqual([expect.objectContaining({ platform: "ANDROID" }), mine]);
    await ledgerAt().sweep(api);
    expect(expo.running).toEqual([mine]);
    expect(recorded()).toEqual([]);
    await host.close();
  });

  it("keeps looking for a session Expo doesn't list yet", async () => {
    const api = Api.make(TOKEN, expo.url);
    let now = 0;
    const ledger = ledgerAt(() => now);
    ledger.keep("lost", PROJECT);
    ledger.leave("lost");
    await ledger.sweep(api);
    expect(recorded()).toHaveLength(1);
    now = 6 * 60_000;
    await ledger.sweep(api);
    expect(recorded()).toEqual([]);
  });

  it("says why Expo refused, without the token", async () => {
    await expect(Api.make("wrong", expo.url).projects()).rejects.toThrow(
      "Expo refused this access token.",
    );
    expo.keeps = `No access for ${TOKEN}`;
    await expect(Api.make(TOKEN, expo.url).stop("one")).rejects.toThrow(
      "Expo said: No access for …",
    );
  });
});
