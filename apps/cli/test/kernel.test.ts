import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodePath from "node:path";
import * as NodeReadline from "node:readline";
import * as NodeURL from "node:url";

import * as KernelClient from "@ade/client";
import type { ExtensionStatus } from "@ade/contracts/extension";
import * as NodeSocket from "@effect/platform-node/NodeSocket";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";

const REPO = NodeURL.fileURLToPath(new URL("../../../", import.meta.url));
const MAIN = NodePath.join(REPO, "apps/cli/src/main.ts");

let home: string;
let kernel: NodeChildProcess.ChildProcess;
const socket = () => NodePath.join(home, "run", "kernel.sock");
const extensions = () => NodePath.join(home, "spaces", "default", "extensions");

beforeAll(async () => {
  const scratch = NodePath.join(REPO, ".scratch", "tmp");
  NodeFS.mkdirSync(scratch, { recursive: true });
  home = NodeFS.mkdtempSync(NodePath.join(scratch, "cli-"));
  kernel = NodeChildProcess.spawn(process.execPath, [MAIN, "serve"], {
    env: { ...process.env, ADE_HOME: home },
    stdio: ["ignore", "pipe", "inherit"],
  });
  const lines = NodeReadline.createInterface({ input: kernel.stdout! });
  await new Promise<void>((resolve, reject) => {
    lines.on("line", (line) => {
      if (line.includes("Kernel listening")) resolve();
    });
    kernel.once("exit", (code) => reject(new Error(`The kernel exited with code ${code}.`)));
  });
});

afterAll(() => {
  kernel.kill();
  NodeFS.rmSync(home, { recursive: true, force: true });
});

const run = <A, E>(effect: Effect.Effect<A, E, KernelClient.KernelClient>) =>
  Effect.runPromise(
    effect.pipe(
      Effect.provide(
        KernelClient.layerSocket.pipe(Layer.provide(NodeSocket.layerNet({ path: socket() }))),
      ),
      Effect.scoped,
    ),
  );

type Extensions = ReadonlyMap<string, ExtensionStatus>;
const none = (): Extensions => new Map();

const until = (predicate: (extensions: Extensions) => boolean) =>
  Effect.gen(function* () {
    const client = yield* KernelClient.KernelClient;
    yield* client["extension.watch"]().pipe(
      Stream.scan(none, (current, event) => {
        if (event._tag === "Snapshot") {
          return new Map(event.extensions.map((status) => [status.id, status]));
        }
        const next = new Map(current);
        if (event._tag === "Removed") next.delete(event.id);
        else next.set(event.status.id, event.status);
        return next;
      }),
      // `scan` emits its empty seed before the snapshot arrives.
      Stream.drop(1),
      Stream.filter(predicate),
      Stream.runHead,
    );
  });

const greet = Effect.gen(function* () {
  const client = yield* KernelClient.KernelClient;
  return yield* client["command.invoke"]({ id: "hello.greet", input: { name: "Ana" } });
});

/**
 * The manifest is written last, so a kernel that reports `version` has read
 * every other file of that version too.
 */
const writeHello = (version: string, greeting: string) => {
  const root = NodePath.join(extensions(), "hello");
  NodeFS.mkdirSync(NodePath.join(root, "src"), { recursive: true });
  NodeFS.writeFileSync(
    NodePath.join(root, "src", "greeting.ts"),
    `export const greeting: string = ${JSON.stringify(greeting)};\n`,
  );
  NodeFS.writeFileSync(
    NodePath.join(root, "src", "index.ts"),
    `import { Command, Extension } from "@ade/sdk";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { greeting } from "./greeting.ts";

const Greet = Command.make("hello.greet", {
  title: "Say hello",
  input: Schema.Struct({ name: Schema.String }),
  output: Schema.Struct({ message: Schema.String }),
});

export default Extension.make({
  activate: Command.handle(Greet, ({ name }) =>
    Effect.succeed({ message: \`\${greeting}, \${name}\` }),
  ),
});
`,
  );
  NodeFS.writeFileSync(
    NodePath.join(root, "extension.json"),
    JSON.stringify({ name: "Hello", version }),
  );
};

describe("ade serve", () => {
  it("runs an extension dropped into the space, reloads its edits and forgets it when deleted", async () => {
    const result = await run(
      Effect.gen(function* () {
        writeHello("0.1.0", "Hello");
        yield* until((all) => all.get("hello")?.version === "0.1.0");
        const first = yield* greet;

        writeHello("0.2.0", "Olá");
        yield* until((all) => all.get("hello")?.version === "0.2.0");
        const edited = yield* greet;

        NodeFS.rmSync(NodePath.join(extensions(), "hello"), { recursive: true });
        yield* until((all) => !all.has("hello"));
        const deleted = yield* Effect.flip(greet);

        return { first, edited, deleted: deleted._tag };
      }),
    );

    expect(result).toEqual({
      first: { message: "Hello, Ana" },
      edited: { message: "Olá, Ana" },
      deleted: "CommandNotFound",
    });
  });

  it("answers plain JSON-RPC 2.0, one message per line, to a client without Effect", async () => {
    const reply = await new Promise<string>((resolve, reject) => {
      const connection = NodeNet.connect(socket());
      connection.once("error", reject);
      NodeReadline.createInterface({ input: connection }).once("line", (line) => {
        connection.destroy();
        resolve(line);
      });
      connection.write(
        `{"jsonrpc":"2.0","id":7,"method":"command.invoke","params":{"id":"themes.list","input":{}}}\n`,
      );
    });

    const message = JSON.parse(reply) as {
      jsonrpc: string;
      id: number;
      result: Array<{ id: string }>;
    };
    expect({
      jsonrpc: message.jsonrpc,
      id: message.id,
      themes: message.result.map((t) => t.id),
    }).toEqual({
      jsonrpc: "2.0",
      id: 7,
      themes: ["dark"],
    });
  });
});
