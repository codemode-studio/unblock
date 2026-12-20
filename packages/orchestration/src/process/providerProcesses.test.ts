import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeReadline from "node:readline";
import * as NodeURL from "node:url";

import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { afterEach, beforeEach, expect, it } from "vite-plus/test";

import * as ServerConfig from "../config.ts";
import * as ProviderProcesses from "./providerProcesses.ts";

const PACKAGE = NodeURL.fileURLToPath(new URL("../../", import.meta.url));
const SCRATCH = NodeURL.fileURLToPath(new URL("../../../../.scratch/tmp/", import.meta.url));
const HARMLESS = ["-e", "setTimeout(() => {}, 60_000)"];
const OUTLIVES_THE_TEST = ["-e", "setTimeout(() => {}, 300_000)"];

let base: string;
beforeEach(() => {
  NodeFS.mkdirSync(SCRATCH, { recursive: true });
  base = NodeFS.mkdtempSync(NodePath.join(SCRATCH, "provider-processes-"));
});
afterEach(() => NodeFS.rmSync(base, { recursive: true, force: true }));

const startKernel = () =>
  Effect.runPromise(
    Effect.void.pipe(
      Effect.provide(
        ProviderProcesses.layer.pipe(
          Layer.provide(ServerConfig.layer(base, base)),
          Layer.provide(NodeServices.layer),
        ),
      ),
    ),
  );

const isRunning = (pid: number) => {
  const state = NodeChildProcess.spawnSync("ps", ["-o", "stat=", "-p", `${pid}`], {
    encoding: "utf8",
  }).stdout.trim();
  return state !== "" && !state.startsWith("Z");
};

/**
 * A kernel in its own process that records one harmless provider, and is then killed. The
 * provider shares the kernel's stdout, so `gone` resolves once the provider has exited too.
 */
const deadKernelWithProvider = async () => {
  const owner = NodeChildProcess.spawn(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `
import * as NodeChildProcess from "node:child_process";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ServerConfig from "./src/config.ts";
import * as ProviderProcesses from "./src/process/providerProcesses.ts";

const base = ${JSON.stringify(base)};
await Effect.runPromise(
  Effect.gen(function* () {
    const { register } = yield* ProviderProcesses.ProviderProcesses;
    const provider = NodeChildProcess.spawn(process.execPath, ${JSON.stringify(OUTLIVES_THE_TEST)}, {
      detached: true,
      stdio: ["ignore", "inherit", "ignore"],
    });
    register(provider.pid);
    console.log(\`provider \${provider.pid}\`);
    yield* Effect.never;
  }).pipe(
    Effect.scoped,
    Effect.provide(
      ProviderProcesses.layer.pipe(
        Layer.provide(ServerConfig.layer(base, base)),
        Layer.provide(NodeServices.layer),
      ),
    ),
  ),
);
`,
    ],
    { cwd: PACKAGE, stdio: ["ignore", "pipe", "inherit"] },
  );
  const gone = new Promise<void>((resolve) => owner.stdout!.once("close", resolve));
  const provider = await new Promise<number>((resolve, reject) => {
    NodeReadline.createInterface({ input: owner.stdout! }).on("line", (line) => {
      const pid = /^provider (\d+)$/.exec(line)?.[1];
      if (pid !== undefined) resolve(Number(pid));
      else process.stderr.write(`${line}\n`);
    });
    owner.once("exit", (code) => reject(new Error(`The kernel exited with code ${code}.`)));
  });
  const exited = new Promise((resolve) => owner.once("exit", resolve));
  owner.kill("SIGKILL");
  await exited;
  return { provider, gone };
};

it("stops a provider that a killed kernel recorded when the next kernel starts", async () => {
  const { provider, gone } = await deadKernelWithProvider();
  const leftRunning = isRunning(provider);

  await startKernel();
  await gone;

  expect(leftRunning).toBe(true);
  expect(isRunning(provider)).toBe(false);
});

it("never signals a recorded PID whose process started at another time", async () => {
  const stranger = NodeChildProcess.spawn(process.execPath, HARMLESS, { stdio: "ignore" });
  try {
    const pid = stranger.pid ?? 0;
    const directory = NodePath.join(base, "userdata", "provider-processes");
    NodeFS.mkdirSync(directory, { recursive: true });
    NodeFS.writeFileSync(
      NodePath.join(directory, "reused.json"),
      JSON.stringify({
        version: 1,
        instanceId: "reused",
        hostname: NodeOS.hostname(),
        stateDir: NodePath.join(base, "userdata"),
        owner: { pid, startTime: "before" },
        processes: [{ pid, startTime: "before", pgid: pid }],
      }),
    );

    await startKernel();

    expect(isRunning(pid)).toBe(true);
  } finally {
    stranger.kill();
  }
});
