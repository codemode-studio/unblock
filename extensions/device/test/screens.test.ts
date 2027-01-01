import * as NodeFS from "node:fs";

import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import * as Android from "../src/android.ts";
import type { Host } from "../src/host.ts";
import * as Scrcpy from "../src/scrcpy.ts";
import * as Screens from "../src/screens.ts";
import { FakeAndroid } from "./fake-android.ts";

let fake: FakeAndroid;
let screens: Screens.Screens;
let android: Host;
let before: NodeJS.ProcessEnv;

beforeEach(async () => {
  fake = await new FakeAndroid().start();
  fake.attach("emulator-5554", "Pixel_9");
  before = { ...process.env };
  Object.assign(process.env, fake.env);
  android = Android.make(fake.helpers)!;
  screens = Screens.make();
});
afterEach(async () => {
  await screens.close();
  fake.stop();
  process.env = before;
});

const watch = (serial: string, watcher?: string) =>
  screens.watch("Pixel_9", { serial, open: (signal) => android.screen(serial, signal) }, watcher);
const text = ({ data }: Screens.Picture) => Buffer.from(data, "base64").toString();
const next = async (viewer: AsyncIterator<Screens.Picture>) => {
  const { value, done } = await viewer.next();
  return done === true ? undefined : text(value);
};
const UP = 1;

/** Opens the first viewer of Pixel 9 and shows it a whole picture. */
const watching = async (watcher?: string) => {
  const viewer = watch("emulator-5554", watcher);
  const first = next(viewer);
  await fake.until(() => fake.encoders.at(-1)?.video !== undefined);
  const encoder = fake.encoders.at(-1)!;
  encoder.send("config", "[sps]");
  encoder.send("key", "one");
  expect(await first).toBe("[sps]one");
  return { viewer, encoder };
};

describe("a device's screen", () => {
  it("has one encoder however many watch, starts each with a whole picture, and stops it after the last", async () => {
    const { viewer, encoder } = await watching();
    const second = watch("emulator-5554");
    const joined = next(second);
    await encoder.until(() => encoder.got(17).length === 1);
    encoder.send("delta", "two");
    encoder.send("key", "three");
    expect([await next(viewer), await next(viewer), await joined]).toEqual([
      "two",
      "[sps]three",
      "[sps]three",
    ]);
    expect(fake.encoders).toHaveLength(1);

    await viewer.return!();
    expect(encoder.running).toBe(true);
    await second.return!();
    await fake.until(() => !encoder.running && fake.forwards.size === 0);
  });

  it("stops the encoder of a still screen as soon as its viewer leaves", async () => {
    const { viewer, encoder } = await watching();
    const waiting = viewer.next();
    await viewer.return!();
    expect(await waiting).toEqual({ done: true, value: undefined });
    await fake.until(() => !encoder.running && fake.forwards.size === 0);
  });

  it("lifts a finger left down when its watcher goes, and not when another does", async () => {
    const { viewer, encoder } = await watching("a");
    const other = watch("emulator-5554", "b");
    const joined = next(other);
    await encoder.until(() => encoder.got(17).length === 1);
    encoder.send("key", "two");
    await joined;
    await screens.input("Pixel_9", [{ type: "touch", phase: "down", x: 0.5, y: 0.5 }], "a");
    await encoder.until(() => encoder.got(2).length === 1);
    await other.return!();
    await screens.input("Pixel_9", [{ type: "key", key: "home" }]);
    await encoder.until(() => encoder.got(0).length === 2);
    expect(encoder.got(2)).toHaveLength(1);

    const again = watch("emulator-5554", "c");
    const back = next(again);
    await viewer.return!();
    await encoder.until(() => encoder.got(2).length === 2);
    expect(encoder.got(2)[1]![1]).toBe(UP);
    encoder.send("key", "three");
    await back;
  });

  it("lifts a finger nobody said was theirs once the last watcher is gone", async () => {
    const { viewer, encoder } = await watching("a");
    await screens.input("Pixel_9", [{ type: "touch", phase: "down", x: 0.5, y: 0.5 }]);
    await viewer.return!();
    await encoder.until(() => encoder.got(2).length === 2);
    expect(encoder.got(2)[1]![1]).toBe(UP);
  });

  it("shows a still screen to a viewer that joins while the last one leaves with a finger down", async () => {
    const { viewer, encoder } = await watching("a");
    await screens.input("Pixel_9", [{ type: "touch", phase: "down", x: 0.5, y: 0.5 }], "a");
    const leaving = viewer.return!();
    const joined = next(watch("emulator-5554", "b"));
    await encoder.until(() => encoder.got(17).length === 1);
    expect(encoder.got(2).map((message) => message[1])).toEqual([0, UP]);
    encoder.send("key", "still");
    expect(await joined).toBe("[sps]still");
    await leaving;
    expect(encoder.running).toBe(true);
  });

  it("lifts a finger left down when the extension ends", async () => {
    const { encoder } = await watching("a");
    await screens.input("Pixel_9", [{ type: "touch", phase: "down", x: 0.5, y: 0.5 }], "a");
    await screens.close();
    await encoder.until(() => encoder.got(2).length === 2);
    expect(encoder.got(2)[1]![1]).toBe(UP);
  });

  it("follows a device to its new address after it started again", async () => {
    const { viewer } = await watching();
    fake.attach("emulator-5556", "Pixel_9");
    const again = next(watch("emulator-5556"));
    await fake.until(() => fake.encoders[1]?.video !== undefined);
    expect(fake.encoders[1]!.serial).toBe("emulator-5556");
    fake.encoders[1]!.send("key", "new");
    expect(await again).toBe("new");
    await expect(viewer.next()).rejects.toThrow("The device stopped.");
  });

  it("opens again only after the last encoder left the device", async () => {
    const stubborn = { release: () => {} };
    fake.stubborn = stubborn;
    const { viewer } = await watching();
    await viewer.return!();
    const again = watch("emulator-5554");
    const first = next(again);
    await fake.until(() => fake.ran("adb", "--remove").length === 1);
    await android.list();
    stubborn.release();
    await fake.until(() => fake.encoders[1]?.video !== undefined);
    fake.encoders[1]!.send("key", "new");
    expect(await first).toBe("new");
    const order = fake.runs.flatMap(([program, , , verb]) =>
      program === "ended" ? ["ended"] : verb === "push" ? ["push"] : [],
    );
    expect(order).toEqual(["push", "ended", "push"]);
  });

  it("takes back a start nobody waits for any more", async () => {
    const hold = Promise.withResolvers<void>();
    fake.hold = hold.promise;
    const viewer = watch("emulator-5554");
    const first = next(viewer).catch(() => undefined);
    await fake.until(() => fake.ran("adb", "forward", "tcp:0").length === 1);
    await screens.close();
    hold.resolve();
    await first;
    expect(fake.forwards.size).toBe(0);
  });

  it("lets a viewer that fell behind skip to a whole picture it asks for once, without costing the others", async () => {
    const { viewer, encoder } = await watching();
    const slow = watch("emulator-5554");
    const joined = next(slow);
    await encoder.until(() => encoder.got(17).length === 1);
    encoder.send("key", "whole");
    expect([await next(viewer), await joined]).toEqual(["[sps]whole", "[sps]whole"]);
    for (let index = 0; index < 100; index++) {
      encoder.send("delta", `${index}`);
      expect(await next(viewer)).toBe(`${index}`);
    }
    expect(encoder.got(17)).toHaveLength(1);
    const skipped = (async () => {
      while (true) {
        const picture = await next(slow);
        if (picture?.startsWith("[sps]")) return picture;
      }
    })();
    await encoder.until(() => encoder.got(17).length === 2);
    encoder.send("key", "latest");
    expect(await skipped).toBe("[sps]latest");
  });

  it.each([
    { auto: "1", turned: ["1", "0"], back: ["0", "1"] },
    { auto: "0", turned: ["1", "0"], back: ["0", "0"] },
  ])("turns a device and back, and leaves Auto-rotate at $auto", async ({ auto, turned, back }) => {
    const names = ["user_rotation", "accelerometer_rotation"];
    const now = () =>
      names.map((name) => NodeFS.readFileSync(fake.kept(`system.${name}`), "utf8").trim());
    names.forEach((name, at) =>
      NodeFS.writeFileSync(fake.kept(`system.${name}`), ["0", auto][at]!),
    );
    await watching();
    for (const wanted of [turned, back]) {
      screens.input("Pixel_9", [{ type: "key", key: "rotate" }]);
      await fake.until(() => `${now()}` === `${wanted}`);
    }
  });

  it("splits text into what scrcpy reads at once, between characters", () => {
    const messages = Scrcpy.text("é😀".repeat(100));
    const parts = messages.map((message) => message.subarray(5).toString());
    expect(parts.join("")).toBe("é😀".repeat(100));
    expect(Math.max(...messages.map((message) => message.readUInt32BE(1)))).toBeLessThanOrEqual(
      300,
    );
  });
});
