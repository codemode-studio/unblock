import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as KernelClient from "@unblock/client";
import type { Caller } from "@unblock/contracts/caller";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { FakeAndroid } from "../../../extensions/device/test/fake-android.ts";
import { FakeXcode } from "../../../extensions/device/test/fake-xcode.ts";
import {
  FakeExpo,
  PROJECT,
  TOKEN as EXPO_TOKEN,
} from "../../../extensions/expo-simulators/test/fake-expo.ts";
import { FakeGateway, TOKEN } from "../../../extensions/simlock/test/fake-gateway.ts";
import { FakeX86sim } from "../../../extensions/x86sim/test/fake-x86sim.ts";
import { invoke, listenOn, newHome, startKernel } from "./machines-kernel.ts";

const SLOW = { timeout: 120_000 };
const environment = { ...process.env };
const fakes: Array<FakeAndroid> = [];
const xcodes: Array<FakeXcode> = [];
const x86sims: Array<FakeX86sim> = [];
const gateways: Array<FakeGateway> = [];
const expos: Array<FakeExpo> = [];
const RUNS_X86SIM = process.platform === "linux" && process.arch === "x64";
const IOS_NEEDS = RUNS_X86SIM ? "x86sim" : process.platform === "darwin" ? "Xcode" : "a Mac";
afterEach(async () => {
  process.env = { ...environment };
  for (const fake of fakes.splice(0)) fake.stop();
  for (const xcode of xcodes.splice(0)) xcode.remove();
  for (const x86sim of x86sims.splice(0)) x86sim.remove();
  for (const gateway of gateways.splice(0)) gateway.stop();
  await Promise.all(expos.splice(0).map((expo) => expo.stop()));
});

/**
 * A kernel on a machine with a Pixel 9 running and a Small Phone off, or with no Android SDK, and
 * with the simulators of `xcode` and `x86sim` or none.
 */
const machine = async (name: string, sdk: boolean, xcode?: FakeXcode, x86sim?: FakeX86sim) => {
  let fake: FakeAndroid | undefined;
  if (sdk) {
    fake = await new FakeAndroid().start();
    fakes.push(fake);
    fake.attach("emulator-5554", "Pixel_9");
    fake.avds.push("Pixel_9", "Small_Phone");
    fake.broken = "Broken_Phone";
    fake.nextSerial = "emulator-5556";
  }
  Object.assign(
    process.env,
    {
      DEVELOPER_DIR: xcode?.folder ?? "/nowhere",
      UNBLOCK_X86SIM: x86sim?.program ?? "/nowhere",
    },
    fake?.env ?? { ANDROID_HOME: "", ANDROID_SDK_ROOT: "", HOME: newHome(`${name}-user`) },
  );
  const kernel = await startKernel(name);
  process.env = { ...environment };
  return { ...kernel, fake };
};
type Machine = Awaited<ReturnType<typeof machine>>;

const agent = (thread: string, level: Caller["level"] = "full-access"): Caller => ({
  who: "agent",
  thread,
  level,
});

/** What `id` answers `caller`, or the words it is refused with. */
const call = (on: Machine, id: string, input: object, caller?: Caller) =>
  on.run(
    Effect.gen(function* () {
      const client = yield* KernelClient.KernelClient;
      return yield* client["command.invoke"]({
        id,
        input,
        ...(caller === undefined ? {} : { caller }),
      });
    }).pipe(Effect.catch((error) => Effect.succeed(error.message))),
  );

const ask = (on: Machine, command: string, input: object, caller?: Caller) =>
  call(on, `device.${command}`, input, caller);

const firstOf = (on: Machine, id: string, input: object, caller?: Caller) =>
  on.run(
    Effect.gen(function* () {
      const client = yield* KernelClient.KernelClient;
      const item = yield* client["stream.subscribe"]({
        id,
        input,
        ...(caller === undefined ? {} : { caller }),
      }).pipe(Stream.runHead);
      return Option.getOrThrow(item).item as Record<string, unknown>;
    }).pipe(Effect.catch((error) => Effect.succeed(error.message))),
  );

const link = async (from: Machine, to: Machine, level: string) => {
  await to.run(listenOn(0));
  const invitation = (await to.run(invoke("machines.pair", { level, kind: "link" }))) as {
    link: string;
  };
  await from.run(invoke("machines.link", { link: invitation.link, name: "studio" }));
};

const pixel = { deviceId: "Pixel_9" };
const home = { ...pixel, action: { do: "home" } };

describe("devices", () => {
  it(
    "lets an agent use only a device its thread opened, starts one that is off, and frees what couldn't start",
    SLOW,
    async () => {
      const here = await machine("devices", true);
      const [one, two] = [agent("t1"), agent("t2")];

      expect(await ask(here, "act", home, one)).toContain("Open Pixel 9 with device.open first.");
      expect(await ask(here, "screenshot", pixel, one)).toContain("Open Pixel 9 with device.open");
      expect(await ask(here, "open", pixel, agent("t1", "approval-required"))).toContain("level");
      expect(await ask(here, "open", pixel, one)).toEqual({});
      expect(await ask(here, "open", pixel, two)).toContain(
        "Another thread's agent is using Pixel 9",
      );
      expect(await ask(here, "act", home, one)).toEqual({});
      expect(await ask(here, "act", home, two)).toContain("Open Pixel 9 with device.open first.");
      expect(await ask(here, "input", { ...pixel, events: [] }, one)).toContain("not available");
      expect(await ask(here, "start", pixel, one)).toContain("not available to agents");
      expect(await firstOf(here, "device.screen", pixel, one)).toContain("Only a person does this");

      const full = { level: "full-access" } as const;
      const others = [
        { ...full, who: "bot" },
        { ...full, who: "automation" },
        { ...full, who: "person", thread: "t2" },
      ] as const;
      const answers = await Promise.all(
        others.flatMap((caller) => [
          ask(here, "start", pixel, caller),
          ask(here, "stop", pixel, caller),
          ask(here, "input", { ...pixel, events: [] }, caller),
        ]),
      );
      expect(new Set(answers.map((answer) => String(answer).split(": ")[1]))).toEqual(
        new Set(["Only a person does this. An agent uses device.open, then device.act."]),
      );
      expect(here.fake!.devices.has("emulator-5554")).toBe(true);

      const shot = (await ask(here, "screenshot", pixel, one)) as { path: string };
      expect(NodeFS.readFileSync(shot.path, "utf8")).toBe("a picture");

      expect(await ask(here, "open", { deviceId: "Small_Phone" }, two)).toEqual({});
      const part = { of: NodePath.basename(shot.path), from: 0 };
      expect(await ask(here, "screenshot", { ...pixel, part }, one)).toMatchObject({ bytes: 9 });
      expect(await ask(here, "screenshot", { deviceId: "Small_Phone", part }, two)).toContain(
        "isn't there any more",
      );
      expect(await ask(here, "close", pixel, two)).toEqual({});
      expect(here.fake!.ran("emulator", "-avd", "Small_Phone")).toHaveLength(1);

      const broken = { deviceId: "Broken_Phone" };
      here.fake!.avds.push(broken.deviceId);
      const stopped = "Broken Phone stopped while it was starting.";
      expect(await ask(here, "open", broken, one)).toContain(stopped);
      expect(await ask(here, "open", broken, two)).toContain(stopped);

      const seen = async (caller?: Caller) => {
        const { devices, opened } = (await firstOf(here, "device.changes", {}, caller)) as {
          devices: ReadonlyArray<{ deviceId: string; agentActing: boolean }>;
          opened: ReadonlyArray<{ threadId: string; deviceId: string }>;
        };
        return {
          acting: devices.filter((each) => each.agentActing).map((each) => each.deviceId),
          opened: opened.map((each) => [each.threadId, each.deviceId]),
        };
      };
      expect(await seen()).toEqual({
        acting: ["Pixel_9"],
        opened: [
          ["t1", "Pixel_9"],
          ["t2", "Small_Phone"],
        ],
      });
      expect(await seen(two)).toEqual({ acting: [], opened: [["t2", "Small_Phone"]] });

      expect(await ask(here, "close", pixel, one)).toEqual({});
      expect(await ask(here, "open", pixel, two)).toEqual({});

      const gone = Promise.withResolvers<void>();
      Object.assign(here.fake!, { turnsOff: gone.promise, nextSerial: "emulator-5558" });
      const stopping = ask(here, "stop", pixel);
      await here.fake!.until(() => here.fake!.ran("adb", "reboot").length === 1);
      const listed = here.fake!.ran("emulator", "-list-avds").length;
      const opening = ask(here, "open", pixel, one);
      await here.fake!.until(() => here.fake!.ran("emulator", "-list-avds").length > listed);
      gone.resolve();
      expect([await stopping, await opening]).toEqual([{}, {}]);
      expect(here.fake!.ran("emulator", "-avd", "Pixel_9")).toHaveLength(1);
      expect(await ask(here, "act", home, one)).toEqual({});
    },
  );

  it(
    "lets the machine that has a device decide who uses it, whichever way a linked one asks",
    SLOW,
    async () => {
      const [here, studio] = await Promise.all([machine("here", false), machine("studio", true)]);
      await link(here, studio, "full-access");
      const there = { ...pixel, machine: "studio" };
      const [one, two] = [agent("t1"), agent("t2")];
      const relayed = (command: string, input: object, caller?: Caller) =>
        here.run(
          Effect.gen(function* () {
            const client = yield* KernelClient.KernelClient;
            return yield* client["command.invoke"]({
              id: "machines.call",
              input: { machine: "studio", command: `device.${command}`, input },
              ...(caller === undefined ? {} : { caller }),
            });
          }).pipe(
            Effect.map((answer) => (answer as { output: unknown }).output),
            Effect.catch((error) => Effect.succeed(error.message)),
          ),
        );

      expect(await ask(here, "list", {}, one)).toEqual({
        devices: [
          {
            deviceId: "Pixel_9",
            name: "Pixel 9",
            platform: "android",
            kind: "emulator",
            state: "on",
            machine: "studio",
          },
          {
            deviceId: "Small_Phone",
            name: "Small Phone",
            platform: "android",
            kind: "emulator",
            state: "off",
            machine: "studio",
          },
        ],
        missing: [
          { platform: "ios", needs: IOS_NEEDS },
          { platform: "android", needs: "Android Studio" },
        ],
        unavailable: [],
      });
      expect(await ask(here, "open", there, one)).toEqual({});
      expect(await ask(here, "act", { ...home, machine: "studio" }, one)).toEqual({});
      expect(await ask(here, "act", { ...home, machine: "studio" }, two)).toBe(
        "device.act failed: Open Pixel 9 with device.open first.",
      );
      expect(await relayed("act", home, two)).toContain("Open Pixel 9 with device.open first.");
      expect(await relayed("open", pixel, two)).toContain("Another thread's agent is using");
      expect(await ask(studio, "open", pixel, one)).toContain("Another thread's agent is using");
      studio.fake!.picture = "wallpaper ".repeat(700_000);
      const shot = (await ask(here, "screenshot", there, one)) as { path: string };
      expect(NodeFS.readFileSync(shot.path, "utf8") === studio.fake!.picture).toBe(true);
      expect(shot.path.startsWith(here.home)).toBe(true);

      // The person at the linked window needs no claim, and holds the agent off by touching.
      expect(await relayed("input", { ...pixel, events: [] })).toContain("isn't showing yet");
      expect(await ask(here, "act", { ...home, machine: "studio" }, one)).toContain(
        "The person is using Pixel 9.",
      );

      const allow = (value: boolean) =>
        studio.run(invoke("settings.set", { id: "device.agents", value }));
      const off = "Agents can’t use devices.";
      await allow(false);
      for (const [command, input] of [
        ["open", pixel],
        ["act", home],
        ["snapshot", pixel],
        ["screenshot", pixel],
      ] as const) {
        expect(await ask(here, command, { ...input, machine: "studio" }, one)).toContain(off);
        expect(await ask(studio, command, input, one)).toContain(off);
      }
      expect(await ask(here, "list", {}, one)).toMatchObject({
        devices: [],
        unavailable: [{ machine: "studio", reason: expect.stringContaining(off) }],
      });
      expect(await ask(here, "close", there, one)).toEqual({});
      expect(await ask(here, "list", {})).toMatchObject({ devices: [{}, {}] });
      expect(await relayed("stop", pixel)).toEqual({});
      expect(studio.fake!.devices.has("emulator-5554")).toBe(false);
    },
  );

  it("starts and stops a Mac's simulators beside its emulators", SLOW, async () => {
    const xcode = new FakeXcode();
    xcodes.push(xcode);
    const here = await machine("mac", true, xcode);
    const states = async () => {
      const { devices, missing } = (await ask(here, "list", {})) as {
        devices: ReadonlyArray<{ name: string; platform: string; kind: string; state: string }>;
        missing: ReadonlyArray<unknown>;
      };
      expect(missing).toEqual([]);
      return devices.map(({ name, platform, kind, state }) => [name, platform, kind, state].join());
    };
    expect(await states()).toEqual([
      "Pixel 9,android,emulator,on",
      "Small Phone,android,emulator,off",
      "iPhone 18 Pro,ios,simulator,on",
      "iPad Air (iOS 27.0),ios,simulator,off",
      "iPad Air (iOS 26.5),ios,simulator,off",
    ]);
    expect(await ask(here, "start", { deviceId: "B" })).toEqual({});
    expect(await ask(here, "stop", { deviceId: "A" })).toEqual({});
    expect((await states()).slice(2)).toEqual([
      "iPad Air (iOS 27.0),ios,simulator,on",
      "iPhone 18 Pro,ios,simulator,off",
      "iPad Air (iOS 26.5),ios,simulator,off",
    ]);

    xcode.write("refuses", "You have not agreed to the Xcode license agreements.");
    expect(await ask(here, "list", {})).toMatchObject({
      devices: [{ name: "Pixel 9" }, { name: "Small Phone" }],
      unavailable: [
        { reason: "iOS Simulators: You have not agreed to the Xcode license agreements." },
      ],
    });
    expect(await ask(here, "stop", pixel)).toEqual({});
  });

  it(
    "lets an agent change only the simulator it opened, here or on a linked machine, and keeps what a person sees to people",
    SLOW,
    async () => {
      const xcode = new FakeXcode();
      xcodes.push(xcode);
      const [here, studio] = await Promise.all([
        machine("here", false),
        machine("studio", true, xcode),
      ]);
      await link(here, studio, "full-access");
      const one = agent("t1");
      const dark = { change: { do: "set", settings: { appearance: "dark" } } };
      const phone = { deviceId: "A", machine: "studio" };
      const changes = async () => await firstOf(studio, "device.changes", {});

      expect(await ask(here, "adjust", { ...phone, ...dark }, one)).toContain(
        "Open iPhone 18 Pro with device.open",
      );
      expect(await ask(here, "open", phone, one)).toEqual({});
      expect(await ask(here, "adjust", { ...phone, ...dark }, one)).toEqual({});
      expect(xcode.log).toContainEqual(["ui", "A", "appearance", "dark"]);
      expect(await ask(studio, "adjust", { deviceId: "A", ...dark }, agent("t2"))).toContain(
        "Open iPhone 18 Pro with device.open",
      );
      const larger = { do: "set", settings: { appearance: "dark", textSize: "extra-extra-large" } };
      expect(await ask(studio, "adjust", { ...pixel, change: larger })).toEqual({});
      expect(await firstOf(studio, "device.tools", pixel)).toMatchObject({
        app: "com.example.shop",
        settings: larger.settings,
        activity: [{ what: "Appearance: dark, Font size: 130%" }],
      });
      expect(await ask(studio, "frame", { deviceId: "A" }, one)).toContain(
        "not available to agents",
      );
      expect(await firstOf(studio, "device.tools", { deviceId: "A" }, one)).toContain("person");

      expect(await changes()).toMatchObject({
        showFrame: true,
        devices: [
          { name: "Pixel 9", can: ["lock", "rotate", "tools"] },
          { name: "Small Phone" },
          { name: "iPhone 18 Pro", can: ["lock", "rotate", "tools", "frame"], system: "iOS 27.0" },
          {},
          {},
        ],
      });
      await studio.run(invoke("settings.set", { id: "device.showFrame", value: false }));
      expect(await changes()).toMatchObject({ showFrame: false });
      await studio.run(invoke("spaces.create", { id: "work" }));
      const space = { id: "device.showFrame", value: true, layer: "space" };
      await studio.run(invoke("settings.set", space));
      expect(await changes()).toMatchObject({ showFrame: true, showFrameLayer: "space" });
    },
  );

  it.runIf(RUNS_X86SIM)(
    "brings x86sim's phones to this machine and the ones linked to it, until it is turned off",
    SLOW,
    async () => {
      const x86sim = await new FakeX86sim().start();
      x86sims.push(x86sim);
      const [here, studio] = await Promise.all([
        machine("here", false),
        machine("studio", false, undefined, x86sim),
      ]);
      await link(here, studio, "full-access");
      const phone = { deviceId: "one", machine: "studio" };
      const act = { ...phone, action: { do: "tap", ref: "e2" } };
      const one = agent("t1");
      const listed = async () => {
        const { devices, missing } = (await ask(here, "list", {}, one)) as {
          devices: ReadonlyArray<object>;
          missing: ReadonlyArray<object>;
        };
        return { devices, ios: missing.length };
      };

      expect((await listed()).devices[0]).toEqual({
        deviceId: "one",
        name: "iPhone 18 Pro",
        platform: "ios",
        kind: "simulator",
        state: "on",
        source: { id: "x86sim", title: "x86sim", pool: false },
        machine: "studio",
      });
      expect(await ask(studio, "list", {})).toMatchObject({ missing: [{ platform: "android" }] });
      expect(await ask(here, "act", act, one)).toContain("Open iPhone 18 Pro with device.open");
      expect(await ask(here, "open", phone, one)).toEqual({});
      expect(await ask(here, "act", act, one)).toEqual({});
      const change = { do: "set", settings: { appearance: "dark" } };
      expect(await ask(here, "adjust", { ...phone, change }, one)).toContain("has no settings");
      expect(await ask(here, "snapshot", phone, one)).toMatchObject({
        elements: [{ label: "General" }, { value: "Search" }],
      });
      expect(await firstOf(studio, "device.screen", { deviceId: "one" })).toMatchObject({
        key: true,
      });

      await studio.run(invoke("extensions.setEnabled", { id: "x86sim", enabled: false }));
      expect((await listed()).devices).toEqual([]);
      expect(await ask(here, "open", phone, one)).toContain("has no device one");
      expect(x86sim.log.at(-1)).toEqual(["ended"]);
      await studio.run(invoke("extensions.setEnabled", { id: "x86sim", enabled: true }));
      expect((await listed()).devices).toHaveLength(3);
    },
  );

  it(
    "lends a Simlock gateway's devices to this machine and the ones linked to it, until it is disconnected",
    SLOW,
    async () => {
      const gateway = await new FakeGateway().start();
      gateways.push(gateway);
      const [here, studio] = await Promise.all([machine("here", false), machine("studio", false)]);
      await link(here, studio, "full-access");
      const connect = { url: gateway.url, token: TOKEN };
      const names = async (on: Machine) => {
        const { devices } = (await ask(on, "list", {})) as {
          devices: ReadonlyArray<{ name: string; state: string }>;
        };
        return devices.map(({ name, state }) => `${name} ${state}`);
      };

      expect(await call(studio, "simlock.connect", connect, agent("t1"))).toContain(
        "not available to agents",
      );
      gateway.off.gateway.add("input");
      expect(await call(studio, "simlock.connect", connect)).toEqual({
        connected: false,
        turnOn: {
          gateway: ["simlock --gateway config set capabilities.input.enabled true"],
          workers: [],
        },
      });
      expect(await names(studio)).toEqual([]);

      gateway.off.gateway.clear();
      expect(await call(studio, "simlock.connect", connect)).toMatchObject({ connected: true });
      expect(await call(studio, "settings.get", { id: "simlock.gateway" })).toMatchObject({
        value: { url: gateway.url, token: "stored", most: 2, minutes: 60 },
      });
      expect(await names(studio)).toEqual(["iPhone 17 Pro off", "Pixel 9 off"]);
      const phone = { deviceId: "simlock:ios:iPhone 17 Pro" };
      expect(await ask(here, "open", { ...phone, machine: "studio" }, agent("t1"))).toEqual({});
      expect(await names(here)).toEqual([
        "iPhone 17 Pro on",
        "iPhone 17 Pro (2) off",
        "Pixel 9 off",
      ]);
      expect(await firstOf(studio, "device.screen", phone)).toMatchObject({ key: true });

      expect(await call(studio, "simlock.connect", { url: gateway.url, most: 1 })).toMatchObject({
        connected: true,
      });
      expect(await names(studio)).toEqual(["iPhone 17 Pro on", "Pixel 9 off"]);
      expect(gateway.leases.size).toBe(1);
      expect(
        await call(studio, "simlock.connect", { url: "http://127.0.0.1:1", most: 1 }),
      ).toContain("Enter an agent token for this gateway.");

      expect(await call(studio, "simlock.disconnect", {})).toEqual({});
      expect(await names(here)).toEqual([]);
      expect(gateway.leases.size).toBe(0);
    },
  );

  it(
    "runs Expo's simulators under the project chosen for them, until the account is disconnected",
    SLOW,
    async () => {
      const expo = await new FakeExpo().start();
      expos.push(expo);
      const here = await machine("expo", false);
      const expoOf = (command: string, input: object, caller?: Caller) =>
        call(here, `expo-simulators.${command}`, input, caller);
      const token = EXPO_TOKEN;
      await call(here, "settings.set", { id: "expo-simulators.apiUrl", value: expo.url });

      expect(await expoOf("connect", { token }, agent("t1"))).toContain("not available to agents");
      expect(await expoOf("connect", {})).toContain("Enter an access token.");
      expect(await expoOf("connect", { token: "old" })).toContain("Expo refused this access token");
      expect(await expoOf("connect", { token, idle: 40 })).toContain("idle for longer");
      expect(await expoOf("connect", { token, minutes: 20 })).toEqual({});
      const phone = { deviceId: "expo-simulators:ios" };
      expect(await ask(here, "start", phone)).toContain("Choose a project for Expo Simulators");
      expect(expo.sessions).toEqual([]);

      const project = { id: PROJECT, name: "donnes/unblock" };
      expect(await expoOf("projects", {})).toEqual({ projects: [project] });
      expect(await expoOf("connect", { project })).toEqual({});
      expect(await call(here, "settings.get", { id: "expo-simulators.account" })).toMatchObject({
        value: { token: "stored", project, minutes: 20, idle: 10 },
      });
      expect(await ask(here, "open", phone, agent("t1"))).toEqual({});
      expect(await firstOf(here, "device.screen", phone)).toMatchObject({ key: true });
      expect(expo.running).toMatchObject([{ appId: PROJECT, maxRunTimeMinutes: 20 }]);

      expect(await expoOf("connect", { project: null })).toEqual({});
      expect(expo.running).toHaveLength(1);
      expect(await expoOf("disconnect", { layer: "space" })).toEqual({});
      expect(expo.running).toEqual([]);
      expect(await ask(here, "list", {})).toMatchObject({ devices: [] });
      expect(await expoOf("connect", { layer: "space", token })).toEqual({});
      expect(await expoOf("disconnect", { layer: "space" })).toEqual({});
      expect(await expoOf("disconnect", {})).toEqual({});
      expect(await ask(here, "list", {})).toMatchObject({ devices: [] });
    },
  );

  it(
    "says that a device on another machine needs full access, of the thread and of the link",
    SLOW,
    async () => {
      const [here, studio] = await Promise.all([machine("here", false), machine("studio", true)]);
      await link(here, studio, "auto-accept-edits");
      const there = { ...pixel, machine: "studio" };
      const thread =
        "Using a device on another machine needs full access. Switch this thread to full access, or use a device on this machine.";
      const limited =
        "studio is linked with limited access. Link it again with full access to use its devices.";

      expect(await ask(here, "open", there, agent("t1", "auto"))).toContain(thread);
      expect(await ask(here, "open", there, agent("t1"))).toContain(limited);
      expect(await ask(here, "list", {}, agent("t1", "auto"))).toMatchObject({
        unavailable: [{ machine: "studio", reason: thread }],
      });
      expect(await ask(here, "list", {}, agent("t1"))).toMatchObject({
        unavailable: [{ machine: "studio", reason: limited }],
      });
    },
  );
});
