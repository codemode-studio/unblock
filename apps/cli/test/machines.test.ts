import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodePath from "node:path";
import * as NodeReadline from "node:readline";
import * as NodeURL from "node:url";

import * as KernelClient from "@ade/client";
import type { ExtensionStatus } from "@ade/contracts/extension";
import { Reply } from "@ade/contracts/machine";
import * as NodeSocket from "@effect/platform-node/NodeSocket";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { afterEach, describe, expect, it } from "vite-plus/test";

import * as Tls from "../src/channel/tls.ts";
import * as Identity from "../src/identity.ts";
import { socketPaths } from "../src/paths.ts";
import { dial } from "./channelClient.ts";
import "./fakeClaude.ts";

const REPO = NodeURL.fileURLToPath(new URL("../../../", import.meta.url));
const MAIN = NodePath.join(REPO, "apps/cli/src/main.ts");
const SCRATCH = NodePath.join(REPO, ".scratch", "tmp");

const started: Array<{ readonly process: NodeChildProcess.ChildProcess; readonly home: string }> =
  [];

afterEach(async () => {
  for (const { process: kernel, home } of started.splice(0)) {
    if (kernel.exitCode === null && kernel.signalCode === null) {
      const exited = new Promise((resolve) => kernel.once("exit", resolve));
      kernel.kill();
      await exited;
    }
    NodeFS.rmSync(home, { recursive: true, force: true });
  }
});

/** A kernel on a fresh home under `.scratch/tmp`, stopped and removed after the test. */
const startKernel = async (name: string) => {
  NodeFS.mkdirSync(SCRATCH, { recursive: true });
  const home = NodeFS.mkdtempSync(NodePath.join(SCRATCH, `machines-${name}-`));
  const kernel = NodeChildProcess.spawn(process.execPath, [MAIN, "serve"], {
    env: { ...process.env, ADE_HOME: home },
    stdio: ["ignore", "pipe", "inherit"],
  });
  started.push({ process: kernel, home });
  const lines = NodeReadline.createInterface({ input: kernel.stdout! });
  await new Promise<void>((resolve, reject) => {
    lines.on("line", (line) => {
      if (line.includes("Kernel listening")) resolve();
    });
    kernel.once("exit", (code) => reject(new Error(`The kernel exited with code ${code}.`)));
  });
  const run = <A, E>(effect: Effect.Effect<A, E, KernelClient.KernelClient | Scope.Scope>) =>
    Effect.runPromise(
      effect.pipe(
        Effect.provide(
          KernelClient.layerSocket.pipe(
            Layer.provide(NodeSocket.layerNet({ path: socketPaths(home).socket })),
          ),
        ),
        Effect.scoped,
      ),
    );
  return { home, process: kernel, run };
};

const invoke = (id: string, input: unknown = {}) =>
  Effect.gen(function* () {
    const client = yield* KernelClient.KernelClient;
    return yield* client["command.invoke"]({ id, input });
  });

interface Status {
  readonly machine: string;
  readonly name: string;
  readonly listen:
    | { readonly _tag: "Off" }
    | { readonly _tag: "Listening"; readonly url: string }
    | { readonly _tag: "Failed"; readonly reason: string; readonly message: string };
}

const status = Effect.map(invoke("machines.status"), (output) => output as Status);

const listenOn = (port: number, enabled = true) =>
  invoke("settings.set", {
    id: "machines.listen",
    value: { enabled, host: "127.0.0.1", port },
  });

/** Waits until the extension statuses the kernel reports satisfy `predicate`. */
const until = (predicate: (extensions: ReadonlyMap<string, ExtensionStatus>) => boolean) =>
  Effect.gen(function* () {
    const client = yield* KernelClient.KernelClient;
    yield* client["extension.watch"]().pipe(
      Stream.scan(
        () => new Map<string, ExtensionStatus>(),
        (current, event) => {
          if (event._tag === "Snapshot") {
            return new Map(event.extensions.map((extension) => [extension.id, extension]));
          }
          const next = new Map(current);
          if (event._tag === "Removed") next.delete(event.id);
          else next.set(event.status.id, event.status);
          return next;
        },
      ),
      Stream.drop(1),
      Stream.filter(predicate),
      Stream.runHead,
    );
  });

/** Whether anything accepts a TCP connection on `port`. */
const accepts = (port: number) =>
  new Promise<boolean>((resolve) => {
    const socket = NodeNet.connect(port, "127.0.0.1");
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("error", () => resolve(false));
  });

const portOf = (url: string) => Number(new URL(url).port);
const decodeReply = Schema.decodeUnknownSync(Schema.fromJsonString(Reply));

describe("the machines extension", () => {
  it("listens for no one until told to, and reports a taken port while the kernel and its socket keep working", async () => {
    const a = await startKernel("a");
    const taken = NodeNet.createServer();
    await new Promise<void>((resolve) => taken.listen(0, "127.0.0.1", resolve));
    const port = (taken.address() as NodeNet.AddressInfo).port;
    try {
      const result = await a.run(
        Effect.gen(function* () {
          const byDefault = (yield* status).listen;
          yield* listenOn(port);
          const whileTaken = (yield* status).listen;
          const themes = yield* invoke("themes.list");
          yield* listenOn(0);
          const freed = (yield* status).listen;
          return { byDefault, whileTaken, themesAnswer: Array.isArray(themes), freed };
        }),
      );

      expect(result).toEqual({
        byDefault: { _tag: "Off" },
        whileTaken: {
          _tag: "Failed",
          reason: "in-use",
          message: `127.0.0.1:${port} is already in use. Choose another port in the machines.listen setting.`,
        },
        themesAnswer: true,
        freed: { _tag: "Listening", url: expect.stringMatching(/^ws:\/\/127\.0\.0\.1:\d+\/ws$/) },
      });
    } finally {
      taken.close();
    }
  });

  it("closes its listener and every device's connection when it is unloaded, and listens again when it comes back", async () => {
    const a = await startKernel("a");
    const client = Effect.runSync(Identity.load(NodePath.join(a.home, "device", "client.key")));
    const context = Effect.runSync(Tls.secureContext(client));
    const override = NodePath.join(a.home, "spaces", "default", "extensions", "machines");

    const result = await a.run(
      Effect.gen(function* () {
        yield* listenOn(0);
        const before = yield* status;
        if (before.listen._tag !== "Listening") return yield* Effect.die(before.listen);
        const url = before.listen.url;
        const { code } = (yield* invoke("machines.pair")) as { code: string };
        const device = yield* Effect.orDie(dial(url, context));
        yield* device.send(`${JSON.stringify({ _tag: "Redeem", code, name: "fsearch" })}\n`);
        const paired = decodeReply(yield* Effect.orDie(device.reply))._tag;

        NodeFS.mkdirSync(NodePath.join(override, "src"), { recursive: true });
        NodeFS.writeFileSync(
          NodePath.join(override, "src", "index.ts"),
          'import { Extension } from "@ade/sdk";\nimport * as Effect from "effect/Effect";\n\nexport default Extension.make({ activate: Effect.void });\n',
        );
        NodeFS.writeFileSync(
          NodePath.join(override, "extension.json"),
          JSON.stringify({ name: "No machines", version: "9.9.9" }),
        );
        yield* until((all) => all.get("machines")?.version === "9.9.9");
        yield* Effect.promise(() => device.closed);
        const unloaded = {
          statusCommand: (yield* Effect.flip(status))._tag,
          listening: yield* Effect.promise(() => accepts(portOf(url))),
        };

        NodeFS.rmSync(override, { recursive: true });
        yield* until((all) => all.get("machines")?.source === "builtin");
        const after = yield* status;
        if (after.listen._tag !== "Listening") return yield* Effect.die(after.listen);
        const again = yield* Effect.orDie(dial(after.listen.url, context));
        yield* again.send('{"_tag":"Connect"}\n');
        const reconnected = decodeReply(yield* Effect.orDie(again.reply))._tag;
        again.ws.terminate();
        return { paired, unloaded, reconnected };
      }),
    );

    expect(result).toEqual({
      paired: "Accepted",
      unloaded: { statusCommand: "CommandNotFound", listening: false },
      reconnected: "Accepted",
    });
  });
});
