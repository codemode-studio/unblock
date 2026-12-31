import type { Host } from "@unblock/extension-device/source";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import * as X86sim from "../src/x86sim.ts";
import { FakeX86sim } from "./fake-x86sim.ts";

let fake: FakeX86sim;
let host: Host;
beforeEach(async () => {
  fake = await new FakeX86sim().start();
  host = X86sim.make(fake.env, 5);
});
afterEach(async () => {
  await host.close();
  fake.remove();
});
const states = async () => (await host.list()).map(({ id, name, state }) => [id, name, state]);

describe("x86sim", () => {
  it("lists installed iPhones and iPads, and has none without the program", async () => {
    expect(await states()).toEqual([
      ["one", "iPhone 18 Pro", "on"],
      ["two", "iPad Air (a)", "off"],
      ["three", "iPad Air (b)", "off"],
    ]);
    expect(host.needs?.()).toBeUndefined();
    const none = X86sim.make({ ...fake.env, UNBLOCK_X86SIM: "/nowhere" });
    expect(await none.list()).toEqual([]);
    expect(none.needs?.()).toBe("x86sim");
  });

  it("waits for the home screen of a phone that still counts as off when asked to start", async () => {
    fake.boot = ["off", "off", "starting", "running"];
    const started = host.start("two");
    await vi.waitFor(async () => expect((await states())[1]?.[2]).toBe("starting"));
    await started;
    expect((await states())[1]?.[2]).toBe("on");
    await host.stop("two", "two");
    expect((await states())[1]?.[2]).toBe("off");
  });

  it("says why a phone doesn't start", async () => {
    fake.boot = ["starting", "off"];
    await expect(host.start("two")).rejects.toThrow("stopped while it was starting");
    fake.refuses =
      "not starting a: host limit reached: load 61.2, a boot needs it under 48.0 (X86SIM_MAX_LOAD=2x, 24 CPUs) (x86sim limits set KEY=VALUE changes one; 0 turns it off)";
    await expect(host.start("three")).rejects.toThrow(
      /^x86sim can't start it now: host limit reached: load 61.2, a boot needs it under 48.0$/,
    );
  });

  it("ends the server it started, and leaves the person's own alone", async () => {
    await host.list();
    await host.close();
    await vi.waitFor(() => expect(fake.log).toEqual([["serve"], ["ended"]]));
    fake.write("own", "");
    fake.write("log", "");
    const second = X86sim.make(fake.env, 5);
    expect(await second.list()).toHaveLength(3);
    await second.close();
    expect(fake.log).toEqual([["serve"]]);
  });

  it("lets an agent read the screen and act, whatever the text starts with", async () => {
    expect(await host.snapshot("one")).toEqual({
      app: "com.apple.Preferences",
      elements: [
        { ref: "e2", role: "button", label: "General" },
        { ref: "e4", role: "searchfield", value: "Search" },
      ],
    });
    await host.act("one", { do: "fill", ref: "e4", text: "--a=b" });
    await host.act("one", { do: "type", text: "-x --clear" });
    await expect(host.act("one", { do: "tap", ref: "e9" })).rejects.toThrow(
      /^no element @e9 on screen now$/,
    );
    await expect(host.act("one", { do: "open", app: "com.none.app" })).rejects.toThrow("installed");
    await expect(host.act("one", { do: "open", app: "--console" })).rejects.toThrow("neither");
    expect((await host.screenshot("one")).toString()).toBe("a picture");
    expect(fake.log.map((args) => args.slice(2)).slice(1, 4)).toEqual([
      ["fill", "@e4=--a=b", "--after", "none"],
      ["key", "45"],
      ["type", "x --clear", "--after", "none"],
    ]);
  });
});
