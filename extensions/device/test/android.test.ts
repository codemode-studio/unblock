import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import * as Android from "../src/android.ts";
import type { Host } from "../src/host.ts";
import { FakeAndroid } from "./fake-android.ts";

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
});
