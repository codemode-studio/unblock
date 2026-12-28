import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodePath from "node:path";

import * as KernelClient from "@unblock/client";
import * as Effect from "effect/Effect";
import { afterAll, beforeAll, expect, it } from "vite-plus/test";

import { active, simpleExtension } from "./extension-cli.ts";
import { fakeGitServer, publish } from "./fake-git-server.ts";
import { invoke, type ScriptedKernel, start } from "./scripted-kernel.ts";
import { withShortFolder } from "./short-folder.ts";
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

it("loads an extension from Git again too, which runs apart", { timeout: 60_000 }, () =>
  withShortFolder(async (runtime) => {
    const url = "https://git.example.test/donnes/greet.git";
    const upstream = NodePath.join(runtime, "upstream");
    const reads = simpleExtension("greet", "hi")
      .replace("{ Command, Extension }", "{ Command, Extension, Setting }")
      .replace(
        "activate: Command",
        "activate: Effect.andThen(Setting.declare(Loud), Setting.get(Loud)).pipe(Effect.andThen(Command",
      )
      .replace('succeed("hi")),', 'succeed("hi")))),')
      .replace(
        "export default",
        'const Loud = Setting.make("greet.loud", { title: "Loud", schema: Schema.Boolean, default: false });\nexport default',
      );
    publish(upstream, {
      "extension.json": JSON.stringify({ name: "Greet", version: "0.1.0" }),
      "src/index.ts": reads,
    });
    const { bin } = fakeGitServer(runtime, { [url]: upstream });
    const apart = await start("settings-apart-", { PATH: `${bin}:${process.env["PATH"]}` });
    try {
      await apart.run(invoke("extensions.import", { source: url }));
      await apart.run(invoke("extensions.setEnabled", { id: "greet", enabled: true }));
      await apart.run(invoke("settings.set", { id: "threads.projectOrder", value: "name" }));
      const file = NodePath.join(apart.home, "settings.json");
      const whole = NodeFS.readFileSync(file, "utf8");
      apart.kill();
      NodeFS.writeFileSync(file, whole.slice(0, -4));
      const restarted = apart.restart();
      await apart.logged("Extension greet failed to load");
      NodeFS.writeFileSync(file, whole);
      await restarted;
      await apart.run(active("greet"));
      expect(await apart.run(invoke<string>("greet.ping", {}))).toBe("hi");
    } finally {
      await apart.stop();
    }
  }),
);
