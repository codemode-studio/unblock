import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import * as KernelClient from "@unblock/client";
import type { ExtensionStatus } from "@unblock/contracts/extension";
import * as NodeSocket from "@effect/platform-node/NodeSocket";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { expect } from "vite-plus/test";

import "./fake-claude.ts";
import "./fake-codex.ts";
import "./fake-tailscale.ts";
import { invoke } from "./scripted-kernel.ts";
import { runOptions } from "./test-signal.ts";

const REPO = NodeURL.fileURLToPath(new URL("../../../", import.meta.url));

const MAIN = NodePath.join(REPO, "apps/cli/src/main.ts");

export const SLOW = { timeout: 90_000 };

interface CliResult {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

interface StartedKernel {
  readonly pid: number;
  readonly space: string;
  readonly socket: string;
  readonly log: string;
}

export const un = (
  home: string,
  args: ReadonlyArray<string>,
  extraEnv?: Readonly<Record<string, string>>,
): Promise<CliResult> =>
  new Promise((resolve, reject) => {
    const child = NodeChildProcess.spawn(process.execPath, [MAIN, ...args], {
      env: { ...process.env, UNBLOCK_HOME: home, ...extraEnv },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString();
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    child.once("error", reject);
    child.once("exit", (code) => resolve({ code, stdout, stderr }));
  });

export const onSocket = <A, E>(
  socket: string,
  effect: Effect.Effect<A, E, KernelClient.KernelClient | Scope.Scope>,
) =>
  Effect.runPromise(
    effect.pipe(
      Effect.provide(
        KernelClient.layerLocalSocket.pipe(Layer.provide(NodeSocket.layerNet({ path: socket }))),
      ),
      Effect.scoped,
    ),
    runOptions(),
  );

export const startSpace = async (
  home: string,
  env: Readonly<Record<string, string>>,
  space?: string,
): Promise<StartedKernel> => {
  const args =
    space === undefined ? ["serve", "--detach"] : ["serve", "--detach", "--space", space];
  const started = await un(home, args, env);
  expect(started.code, started.stderr).toBe(0);
  return JSON.parse(started.stdout) as StartedKernel;
};

export const stopSpace = async (
  home: string,
  env: Readonly<Record<string, string>>,
  space?: string,
) => {
  const args = space === undefined ? ["stop"] : ["stop", "--space", space];
  await un(home, args, env);
};

export const writeSpaceExtension = (
  home: string,
  space: string,
  id: string,
  options: {
    readonly code: string;
    readonly requires?: ReadonlyArray<string>;
    readonly name?: string;
    readonly description?: string;
  },
) => {
  const root = NodePath.join(home, "spaces", space, "extensions", id);
  NodeFS.mkdirSync(NodePath.join(root, "src"), { recursive: true });
  NodeFS.writeFileSync(NodePath.join(root, "src", "index.ts"), options.code);
  NodeFS.writeFileSync(
    NodePath.join(root, "extension.json"),
    JSON.stringify(
      {
        name: options.name ?? id,
        version: "0.1.0",
        ...(options.description === undefined ? {} : { description: options.description }),
        ...(options.requires === undefined ? {} : { requires: options.requires }),
      },
      null,
      2,
    ),
  );
  return root;
};

export const waitForExtension = (
  predicate: (extensions: ReadonlyMap<string, ExtensionStatus>) => boolean,
) =>
  Effect.gen(function* () {
    const client = yield* KernelClient.KernelClient;
    yield* client["extension.watch"]().pipe(
      Stream.scan(
        (): ReadonlyMap<string, ExtensionStatus> => new Map(),
        (states, event) => {
          if (event._tag === "Snapshot") {
            return new Map(event.extensions.map((status) => [status.id, status]));
          }
          const next = new Map(states);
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

export const active = (id: string) => waitForExtension((all) => all.get(id)?.state === "active");

export const gone = (id: string) => waitForExtension((all) => !all.has(id));

export const sourceOf = (id: string) =>
  Effect.map(
    invoke<ReadonlyArray<ExtensionStatus>>("extensions.list", {}),
    (all) => all.find((each) => each.id === id)?.source,
  );

export const statusOf = (id: string) =>
  Effect.map(invoke<ReadonlyArray<ExtensionStatus>>("extensions.list", {}), (all) => {
    const status = all.find((each) => each.id === id);
    return { source: status?.source, state: status?.state };
  });

export const simpleExtension = (
  id: string,
  answer: string,
) => `import { Command, Extension } from "@unblock/sdk";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

const Ping = Command.make("${id}.ping", {
  title: "Ping ${id}",
  access: "read",
  expose: ["palette", "cli"],
  input: Schema.Struct({}),
  output: Schema.String,
});

export default Extension.make({
  activate: Command.handle(Ping, () => Effect.succeed(${JSON.stringify(answer)})),
});
`;
