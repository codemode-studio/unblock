import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";
import { describe, expect, it } from "vite-plus/test";

import * as Runtime from "../src/runtime.ts";

const SERVER = NodeURL.fileURLToPath(
  new URL("../../../apps/cli/test/fixtures/fake-mcp/server.mjs", import.meta.url),
);
const SCRATCH = NodeURL.fileURLToPath(new URL("../../../.scratch/tmp/", import.meta.url));

const pids = (state: string, word: string) => {
  const file = NodePath.join(state, "log");
  return NodeFS.existsSync(file)
    ? NodeFS.readFileSync(file, "utf8")
        .split("\n")
        .flatMap((line) => (line.startsWith(`${word} `) ? [Number(line.split(" ").at(-1))] : []))
    : [];
};

/** Resolves once the fake server logged its exit, as its folder reports changes. */
const exited = (state: string) =>
  Effect.promise(
    () =>
      new Promise<void>((resolve) => {
        const watcher = NodeFS.watch(state, () => {
          if (pids(state, "exit").length > 0) {
            watcher.close();
            resolve();
          }
        });
        if (pids(state, "exit").length > 0) {
          watcher.close();
          resolve();
        }
      }),
  );

describe("the servers' runtime", () => {
  it(
    "stops a thread's process once nobody called it for ten minutes, each call starting the wait again",
    { timeout: 30_000 },
    async () => {
      NodeFS.mkdirSync(SCRATCH, { recursive: true });
      const state = NodeFS.mkdtempSync(NodePath.join(SCRATCH, "mcp-idle-"));
      try {
        const result = await Effect.runPromise(
          Effect.gen(function* () {
            const runtime = yield* Runtime.make;
            const spec: Runtime.Spec = {
              server: "notes",
              threadId: "thread-monodrive",
              command: process.execPath,
              args: [SERVER, state],
              env: {},
              folder: state,
            };
            const echo = runtime.call(spec, "echo", { text: "hi" }, () => Effect.void);
            yield* echo;
            yield* TestClock.adjust(Duration.subtract(Runtime.IDLE, Duration.minutes(1)));
            yield* echo;
            yield* TestClock.adjust(Duration.subtract(Runtime.IDLE, Duration.minutes(1)));
            const kept = { running: runtime.running("notes"), exits: pids(state, "exit").length };
            yield* TestClock.adjust(Duration.minutes(1));
            yield* exited(state);
            return { kept, after: runtime.running("notes"), starts: pids(state, "start").length };
          }).pipe(
            Effect.scoped,
            Effect.provide(TestClock.layer()),
            Effect.provide(NodeServices.layer),
          ),
        );

        expect(result).toEqual({ kept: { running: 1, exits: 0 }, after: 0, starts: 1 });
      } finally {
        NodeFS.rmSync(state, { recursive: true, force: true });
      }
    },
  );
});
