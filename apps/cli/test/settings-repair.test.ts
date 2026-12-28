import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodePath from "node:path";

import * as KernelClient from "@unblock/client";
import * as Effect from "effect/Effect";
import { afterAll, beforeAll, expect, it } from "vite-plus/test";

import { invoke, type ScriptedKernel, start } from "./scripted-kernel.ts";
import { steadyPort } from "./steady-port.ts";

const reached = (port: number) =>
  new Promise<string>((resolve) => {
    const socket = NodeNet.connect(port, "127.0.0.1");
    socket.once("error", (error) => resolve(error.message));
    socket.once("connect", () => {
      socket.destroy();
      resolve("connected");
    });
  });

let kernel: ScriptedKernel;
beforeAll(async () => {
  kernel = await start("settings-repair-");
}, 60_000);
afterAll(() => kernel.stop(), 30_000);

it(
  "loads what failed and follows settings again once a settings file broken at start is repaired",
  { timeout: 90_000 },
  async () => {
    const port = await steadyPort(19_400);
    const listen = { enabled: true, host: "127.0.0.1", port };
    await kernel.run(invoke("settings.set", { id: "machines.listen", value: listen }));
    const file = NodePath.join(kernel.home, "settings.json");
    const whole = NodeFS.readFileSync(file, "utf8");
    kernel.kill();
    NodeFS.writeFileSync(file, whole.slice(0, -4));

    const restarted = kernel.restart();
    await kernel.logged("Extension threads failed to load");
    NodeFS.writeFileSync(file, whole);
    await restarted;

    await expect.poll(() => reached(port), { interval: 100, timeout: 20_000 }).toBe("connected");
    const all = await kernel.run(
      Effect.flatMap(KernelClient.KernelClient, (client) => client["extension.list"]()),
    );
    expect(all.filter(({ state }) => state === "failed")).toEqual([]);
  },
);
