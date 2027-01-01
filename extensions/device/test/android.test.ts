import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import * as Android from "../src/android.ts";
import type { Host } from "../src/host.ts";
import type { Change, Permission } from "../src/tools.ts";
import { FakeAndroid } from "./fake-android.ts";

const AGENT_DEVICE = NodePath.join(import.meta.dirname, "fixtures", "agent-device.mjs");
let fake: FakeAndroid;
let android: Host;

beforeEach(async () => {
  fake = await new FakeAndroid().start();
  fake.avds.push("Pixel_9", "Small_Phone");
  android = Android.make({ ...fake.helpers, env: { ...process.env, ...fake.env } })!;
  Object.assign(process.env, { FAKE_ANDROID: fake.env.FAKE_ANDROID });
});
afterEach(() => {
  fake.stop();
  delete process.env.FAKE_ANDROID;
});

const states = async () =>
  Object.fromEntries((await android.list()).map(({ id, serial, state }) => [id, [state, serial]]));

const serial = "emulator-5554";
const kept = (name: string) => NodeFS.readFileSync(fake.kept(name), "utf8").trim().split("\n");
const change = (wanted: Change) => android.tools!.change(serial, wanted);
const permit = (permission: Permission, app = "com.example.shop") =>
  change({ do: "permit", app, permission, access: "revoke" });
/** What was done to the location of `gps`, without what was only said again. */
const gps = () => [
  ...new Set(kept("location").filter((line) => line.includes("gps") && !line.includes("enabled"))),
];
const held = (at: string) => `set-test-provider-location gps --location ${at} --accuracy 5`;

describe("Android devices", () => {
  it("knows an emulator by its own name when another takes its old address", async () => {
    fake.attach("emulator-5554", "Pixel_9");
    expect(await states()).toEqual({
      Pixel_9: ["on", "emulator-5554"],
      Small_Phone: ["off", undefined],
    });
    fake.devices.delete("emulator-5554");
    fake.attach("emulator-5554", "Small_Phone");
    fake.attach("emulator-5556", "Pixel_9", false);
    expect(await states()).toEqual({
      Pixel_9: ["starting", "emulator-5556"],
      Small_Phone: ["on", "emulator-5554"],
    });
  });

  it("starts one emulator however often it is asked, and none for one already starting", async () => {
    await Promise.all([android.start("Pixel_9"), android.start("Pixel_9")]);
    expect(fake.ran("emulator", "-avd", "Pixel_9")).toHaveLength(1);

    fake.attach("emulator-5556", "Small_Phone", false);
    const waiting = android.start("Small_Phone");
    await fake.until(() => fake.ran("adb", "emulator-5556", "sys.boot_completed").length > 0);
    fake.devices.get("emulator-5556")!.booted = true;
    await waiting;
    expect(fake.ran("emulator", "-avd", "Small_Phone")).toHaveLength(0);
  });

  it("starts one asked for while it turns off only once it is gone", async () => {
    fake.attach("emulator-5554", "Pixel_9");
    const gone = Promise.withResolvers<void>();
    fake.turnsOff = gone.promise;
    const stopping = android.stop("Pixel_9", "emulator-5554");
    await fake.until(() => fake.ran("adb", "reboot").length === 1);
    const starting = android.start("Pixel_9");
    await android.list();
    expect(fake.ran("emulator", "-avd")).toHaveLength(0);
    gone.resolve();
    await stopping;
    await starting;
    expect(fake.ran("emulator", "-avd", "Pixel_9")).toHaveLength(1);
  });

  it("opens only an app's package or a link, and quotes the link for the device's shell", async () => {
    fake.attach("emulator-5554", "Pixel_9");
    await android.act("emulator-5554", {
      do: "open",
      app: "exp://127.0.0.1:8081/--/a'b;c",
    });
    expect(fake.runs.at(-1)!.at(-1)).toBe(`'exp://127.0.0.1:8081/--/a'\\''b;c'`);
    const before = fake.runs.length;
    const unsafe = android.act("emulator-5554", { do: "open", app: "com.a; reboot" });
    await expect(unsafe).rejects.toThrow("neither");
    expect(fake.runs).toHaveLength(before);
  });

  describe("settings", () => {
    beforeEach(() => fake.attach(serial, "Pixel_9"));

    it("reads back what it set, and leaves other accessibility services on", async () => {
      const service = "enabled_accessibility_services";
      const talkBack = "com.google.android.marvin.talkback";
      const others = `com.example/.Helper:${talkBack}/com.google.android.accessibility.selecttospeak.SelectToSpeakService`;
      NodeFS.writeFileSync(fake.kept(`secure.${service}`), `${others}\n`);
      const before = await android.tools!.settings(serial);
      expect(before).toEqual({
        appearance: "light",
        textSize: "large",
        colorFilter: "none",
        reduceMotion: false,
        increaseContrast: false,
        voiceOver: false,
      });
      const wanted = {
        appearance: "dark",
        textSize: "extra-extra-large",
        colorFilter: "blue-yellow",
        reduceMotion: true,
        increaseContrast: true,
        voiceOver: true,
      } as const;
      await change({ do: "set", settings: wanted });
      expect(await android.tools!.settings(serial)).toEqual(wanted);
      await change({ do: "set", settings: before });
      expect(await android.tools!.settings(serial)).toEqual(before);
      expect(kept(`secure.${service}`)).toEqual([others]);
    });

    it("says where elements are on its own display, not the one that shows it here", async () => {
      process.env.ANDROID_FAKE_LOG = fake.kept("agents");
      android = Android.make({
        ...fake.helpers,
        agentDevice: async () => AGENT_DEVICE,
        env: { ...process.env, ...fake.env },
      })!;
      expect(await android.tools!.look(serial, true)).toEqual({
        app: "com.example.shop",
        elements: [{ x: 0.1, y: 0.1, width: 0.3, height: 0.2 }],
      });
      await android.close();
      delete process.env.ANDROID_FAKE_LOG;
    });

    it("changes nothing when it can't change all that was asked", async () => {
      const both = change({ do: "set", settings: { appearance: "dark", liquidGlass: "clear" } });
      await expect(both).rejects.toThrow("no changing liquid glass on Android");
      expect(await android.tools!.settings(serial)).toMatchObject({ appearance: "light" });
    });

    it("gives an app only permissions it asks for, which Android itself wouldn't say", async () => {
      NodeFS.writeFileSync(
        fake.kept("com.example.shop.package"),
        [
          "    requested permissions:",
          "      android.permission.ACCESS_COARSE_LOCATION",
          "      android.permission.CAMERA: restricted=true",
          "    install permissions:",
          "      android.permission.READ_CONTACTS: granted=true",
          "",
        ].join("\n"),
      );
      await expect(permit("contacts")).rejects.toThrow("never asks for the contacts permission");
      await expect(permit("camera", "com.example.gone")).rejects.toThrow("isn't installed");
      await permit("camera");
      await permit("location");
      expect(kept("pm").filter((line) => line.startsWith("revoke"))).toEqual([
        "revoke --user 0 com.example.shop android.permission.CAMERA",
        "revoke --user 0 com.example.shop android.permission.ACCESS_COARSE_LOCATION",
      ]);

      NodeFS.writeFileSync(fake.kept("front"), "u10");
      await permit("camera");
      expect(kept("pm").at(-1)).toContain("--user 10 com.example.shop");
    });

    it("says so when a permission changed only in part, but not for one this Android lacks", async () => {
      NodeFS.writeFileSync(
        fake.kept("com.example.shop.package"),
        "    requested permissions:\n      android.permission.READ_CONTACTS\n      android.permission.WRITE_CONTACTS\n",
      );
      const refuses = (why: string) => NodeFS.writeFileSync(fake.kept("refuses"), why);
      refuses("SecurityException: android.permission.WRITE_CONTACTS is not changeable");
      await expect(permit("contacts")).rejects.toThrow("WRITE_CONTACTS is not changeable");
      refuses("IllegalArgumentException: Unknown permission android.permission.WRITE_CONTACTS");
      await permit("contacts");
      refuses(
        "Unknown permission android.permission.WRITE_CONTACTS android.permission.READ_CONTACTS",
      );
      await expect(permit("contacts")).rejects.toThrow("This Android has no contacts permission");
    });

    it("gives a device its own location back before it takes the next one, and when it is done", async () => {
      await change({ do: "locate", at: { latitude: 35.5, longitude: 139.5 } });
      await change({ do: "locate", at: { latitude: -23.5, longitude: -46.5 } });
      expect(gps()).toEqual(["add-test-provider gps", held("35.5,139.5"), held("-23.5,-46.5")]);

      NodeFS.rmSync(fake.kept("location"));
      const cleared = change({ do: "locate", at: null });
      await change({ do: "locate", at: { latitude: 51.5, longitude: 0 } });
      await cleared;
      expect(gps().slice(-3)).toEqual([
        "remove-test-provider gps",
        "add-test-provider gps",
        held("51.5,0"),
      ]);

      NodeFS.rmSync(fake.kept("location"));
      await android.close();
      expect(gps().at(-1)).toBe("remove-test-provider gps");
    });
  });
});
