import { describe, expect, it } from "vite-plus/test";

import * as Pool from "../src/pool.ts";

const phone = { id: "pool:iPhone", name: "iPhone", platform: "ios", kind: "simulator" } as const;
const pixel = { id: "pool:Pixel", name: "Pixel", platform: "android", kind: "emulator" } as const;

const pool = (most = 2) => {
  const asked: Array<{
    readonly model: string;
    readonly signal: AbortSignal;
    readonly give: () => void;
    readonly refuse: (error: Error) => void;
    readonly takeBack: () => void;
  }> = [];
  const ended: Array<string> = [];
  const state = { offline: false };
  const host = Pool.make({
    title: "The pool",
    most: () => most,
    models: async () => {
      if (state.offline) throw new Error("The pool can't be reached.");
      return [phone, pixel];
    },
    open: ({ id }, signal) => {
      const given = Promise.withResolvers<Pool.Held>();
      const taken = Promise.withResolvers<void>();
      const serial = `lease-${asked.length + 1}`;
      asked.push({
        model: id,
        signal,
        give: () =>
          given.resolve({
            serial,
            taken: taken.promise,
            end: async () => void ended.push(serial),
            screen: async () => ({ run: async () => {}, input: () => {}, refresh: () => {} }),
            snapshot: async () => ({ elements: [] }),
            act: async () => {},
            screenshot: async () => Buffer.from(serial),
          }),
        refuse: given.reject,
        takeBack: () => taken.resolve(),
      });
      return given.promise;
    },
  });
  const states = async () =>
    (await host.list()).map(({ id, name, state: is }) => [id, name, is].join());
  const started = async (id: string) => {
    const starting = host.start(id);
    await Promise.resolve();
    await new Promise(setImmediate);
    asked.at(-1)!.give();
    await starting;
  };
  return { host, asked, ended, state, states, started };
};

describe("a pool", () => {
  it("offers another of a model in use until as many as it gives are, and no more", async () => {
    const { host, asked, states, started } = pool();
    await started("pool:iPhone");
    expect(await states()).toEqual([
      "pool:iPhone,iPhone,on",
      "pool:iPhone#2,iPhone (2),off",
      "pool:Pixel,Pixel,off",
    ]);
    await started("pool:iPhone#2");
    expect(asked.map(({ model }) => model)).toEqual(["pool:iPhone", "pool:iPhone"]);
    expect(await states()).toEqual([
      "pool:iPhone,iPhone,on",
      "pool:iPhone#2,iPhone (2),on",
      "pool:Pixel,Pixel,off",
    ]);
    await expect(host.start("pool:Pixel")).rejects.toThrow("The pool gives 2 devices at once.");
  });

  it("starts one device for everyone who asks at once", async () => {
    const { host, asked } = pool();
    const both = [host.start("pool:Pixel"), host.start("pool:Pixel")];
    await new Promise(setImmediate);
    asked[0]!.give();
    await Promise.all(both);
    expect(asked).toHaveLength(1);
  });

  it("gives back a device that arrives after it was turned off, without an error", async () => {
    const { host, asked, ended, states } = pool();
    const starting = host.start("pool:iPhone");
    await new Promise(setImmediate);
    const [found] = await host.list();
    const stopping = host.stop(found!.id, found!.serial!);
    expect(asked[0]!.signal.aborted).toBe(true);
    asked[0]!.give();
    await Promise.all([starting, stopping]);
    expect(ended).toEqual(["lease-1"]);
    expect(await states()).toEqual(["pool:iPhone,iPhone,off", "pool:Pixel,Pixel,off"]);
  });

  it("says why one couldn't start and offers it again", async () => {
    const { host, asked, states } = pool();
    const starting = host.start("pool:iPhone");
    await new Promise(setImmediate);
    asked[0]!.refuse(new Error("Every device is taken."));
    await expect(starting).rejects.toThrow("Every device is taken.");
    expect((await states())[0]).toBe("pool:iPhone,iPhone,off");
  });

  it("gives a device back once its agent is done, unless a person watches it", async () => {
    const { host, ended, started } = pool();
    await started("pool:iPhone");
    const watching = new AbortController();
    await host.screen("lease-1", watching.signal);
    await host.release("lease-1");
    expect(ended).toEqual([]);
    watching.abort();
    await host.release("lease-1");
    expect(ended).toEqual(["lease-1"]);
  });

  it("keeps showing what is in use while it can't be reached, and forgets what was taken back", async () => {
    const { host, asked, state, started, states } = pool();
    await started("pool:iPhone");
    state.offline = true;
    expect(await states()).toEqual(["pool:iPhone,iPhone,on"]);
    asked[0]!.takeBack();
    await new Promise(setImmediate);
    await expect(host.list()).rejects.toThrow("can't be reached");
    await expect(host.snapshot("lease-1")).rejects.toThrow("The pool took this device back.");
  });
});
