import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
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

/** Resolves once the fake server logged `word` (`start`, `call`, `exit`), as its folder reports changes. */
const logged = (state: string, word: string) =>
  Effect.promise(
    () =>
      new Promise<void>((resolve) => {
        const watcher = NodeFS.watch(state, () => {
          if (pids(state, word).length > 0) {
            watcher.close();
            resolve();
          }
        });
        if (pids(state, word).length > 0) {
          watcher.close();
          resolve();
        }
      }),
  );

const exited = (state: string) => logged(state, "exit");

const specOf = (server: string, state: string): Runtime.Spec => ({
  server,
  threadId: "thread-monodrive",
  secrets: [],
  transport: {
    kind: "program",
    command: process.execPath,
    args: [SERVER, state],
    env: {},
    folder: state,
    threadFolder: state,
  },
});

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
            const echo = runtime.call(specOf("notes", state), "echo", { text: "hi" });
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

  it(
    "runs sixteen servers at once, refuses a seventeenth while all are busy and then stops the least recently used idle one for it",
    { timeout: 60_000 },
    async () => {
      NodeFS.mkdirSync(SCRATCH, { recursive: true });
      const root = NodeFS.mkdtempSync(NodePath.join(SCRATCH, "mcp-cap-"));
      const states = Array.from({ length: Runtime.RUNNING_MOST + 1 }, (_, index) => {
        const state = NodePath.join(root, `server-${index}`);
        NodeFS.mkdirSync(state);
        return state;
      });
      try {
        const result = await Effect.runPromise(
          Effect.gen(function* () {
            const runtime = yield* Runtime.make;
            const busy = states.slice(0, Runtime.RUNNING_MOST);
            const calls = [];
            for (const [index, state] of busy.entries()) {
              NodeFS.writeFileSync(NodePath.join(state, "mode"), "hang");
              const call = yield* Effect.forkChild(
                runtime.call(specOf(`notes-${index}`, state), "echo", {}),
              );
              calls.push(call);
              yield* Effect.raceFirst(logged(state, "call"), Fiber.join(call));
            }
            const last = states[Runtime.RUNNING_MOST]!;
            const seventeenth = runtime.call(specOf("notes-last", last), "echo", { text: "hi" });
            const refused = yield* Effect.flip(seventeenth);
            const [first, ...rest] = calls;
            yield* Fiber.interrupt(first!);
            yield* TestClock.adjust(Duration.seconds(1));
            yield* Fiber.interruptAll(rest);
            const answered = yield* seventeenth;
            yield* exited(busy[0]!);
            return {
              started: busy.filter((state) => pids(state, "start").length === 1).length,
              refused: refused.reason,
              answered: answered.text,
              stopped: states.filter((state) => pids(state, "exit").length > 0).length,
            };
          }).pipe(
            Effect.scoped,
            Effect.provide(TestClock.layer()),
            Effect.provide(NodeServices.layer),
          ),
        );

        expect(result).toEqual({
          started: Runtime.RUNNING_MOST,
          refused: `${Runtime.RUNNING_MOST} MCP servers are running for threads and every one is busy. Try again when a call ends.`,
          answered: "hi",
          stopped: 1,
        });
      } finally {
        NodeFS.rmSync(root, { recursive: true, force: true });
      }
    },
  );
});
