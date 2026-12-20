import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as TestClock from "effect/testing/TestClock";
import { describe, expect, it } from "vite-plus/test";

import * as Runtime from "../src/runtime.ts";

const SERVER = NodeURL.fileURLToPath(
  new URL("../../../apps/cli/test/fixtures/fake-mcp/server.mjs", import.meta.url),
);
const HTTP_SERVER = NodeURL.fileURLToPath(
  new URL("../../../apps/cli/test/fixtures/fake-mcp/http-server.mjs", import.meta.url),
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
  generation: 0,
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

const lines = (state: string) => {
  const file = NodePath.join(state, "log");
  return NodeFS.existsSync(file) ? NodeFS.readFileSync(file, "utf8").split("\n") : [];
};

/** Resolves once the HTTP fake logged `line` `times` times, as its folder reports changes. */
const loggedLine = (state: string, line: string, times = 1) =>
  Effect.promise(
    () =>
      new Promise<void>((resolve) => {
        const done = () => lines(state).filter((each) => each === line).length >= times;
        const watcher = NodeFS.watch(state, () => {
          if (done()) {
            watcher.close();
            resolve();
          }
        });
        if (done()) {
          watcher.close();
          resolve();
        }
      }),
  );

const httpFake = (state: string) => {
  const child = NodeChildProcess.spawn(process.execPath, [HTTP_SERVER, state], {
    stdio: ["ignore", "pipe", "inherit"],
  });
  const port = new Promise<string>((resolve) => {
    let printed = "";
    child.stdout.on("data", (chunk: Buffer) => {
      printed += chunk.toString("utf8");
      if (printed.includes("\n")) resolve(printed.trim());
    });
  });
  return { child, port };
};

const LIMIT = Duration.seconds(1);

/**
 * Opens an HTTP session, makes `hang` hang with the session's end held, runs `work` with a limit as
 * the commands do, and reports what its caller had while the end was held and after its release.
 */
const heldEnd = async (
  hang: "hang" | "hang-list",
  work: (runtime: Runtime.Runtime, spec: Runtime.Spec) => Effect.Effect<unknown, unknown>,
) => {
  NodeFS.mkdirSync(SCRATCH, { recursive: true });
  const state = NodeFS.mkdtempSync(NodePath.join(SCRATCH, "mcp-held-end-"));
  const fake = httpFake(state);
  try {
    const port = await fake.port;
    const spec: Runtime.Spec = {
      server: "remote",
      threadId: "thread-monodrive",
      generation: 0,
      secrets: [],
      transport: { kind: "http", url: `http://127.0.0.1:${port}/mcp`, headers: {} },
    };
    return await Effect.gen(function* () {
      const runtime = yield* Runtime.make(() => 0);
      yield* runtime.call(spec, "echo", { text: "warm" });
      NodeFS.writeFileSync(NodePath.join(state, "mode"), `${hang} hang-close`);
      const caller = yield* Effect.forkChild(
        work(runtime, spec).pipe(
          Effect.timeoutOrElse({
            duration: LIMIT,
            orElse: () => Effect.as(runtime.hung(spec.server, spec.threadId), "at its limit"),
          }),
        ),
      );
      yield* hang === "hang"
        ? loggedLine(state, "call echo session-1", 2)
        : loggedLine(state, "list session-1", 2);
      yield* TestClock.adjust(LIMIT);
      yield* loggedLine(state, "end session-1");
      const joined = yield* Effect.forkChild(
        Fiber.join(caller).pipe(Effect.timeoutOption(Duration.seconds(1))),
      );
      yield* TestClock.adjust(Duration.seconds(1));
      const answered = yield* Fiber.join(joined);
      const whileHeld = {
        running: runtime.running(spec.server),
        ends: lines(state).filter((line) => /^(end|released) /.test(line)),
      };
      yield* Effect.promise(() => fetch(`http://127.0.0.1:${port}/release`, { method: "POST" }));
      yield* loggedLine(state, "released 1");
      NodeFS.rmSync(NodePath.join(state, "mode"));
      const next = yield* runtime.call(spec, "echo", { text: "next" });
      return {
        answered: Option.getOrUndefined(answered),
        whileHeld,
        next: next.text,
        sessions: lines(state).filter((line) => line.startsWith("start ")),
      };
    }).pipe(
      Effect.scoped,
      Effect.provide(TestClock.layer()),
      Effect.provide(NodeServices.layer),
      Effect.runPromise,
    );
  } finally {
    fake.child.kill();
    NodeFS.rmSync(state, { recursive: true, force: true });
  }
};

const heldEndAnswer = {
  answered: "at its limit",
  whileHeld: { running: 0, ends: ["end session-1"] },
  next: "next",
  sessions: ["start session-1", "start session-2"],
};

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
            const runtime = yield* Runtime.make(() => 0);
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
            const runtime = yield* Runtime.make(() => 0);
            const busy = states.slice(0, Runtime.RUNNING_MOST);
            const calls = yield* Effect.forEach(
              busy,
              (state, index) =>
                Effect.gen(function* () {
                  NodeFS.writeFileSync(NodePath.join(state, "mode"), "hang");
                  const call = yield* Effect.forkScoped(
                    runtime.call(specOf(`notes-${index}`, state), "echo", {}),
                  );
                  yield* Effect.raceFirst(logged(state, "call"), Fiber.join(call));
                  return call;
                }),
              { concurrency: "unbounded" },
            );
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

  it(
    "never starts a program its server changed away from while its start waited for another's end",
    { timeout: 30_000 },
    async () => {
      NodeFS.mkdirSync(SCRATCH, { recursive: true });
      const root = NodeFS.mkdtempSync(NodePath.join(SCRATCH, "mcp-room-"));
      const remote = NodePath.join(root, "remote");
      const late = NodePath.join(root, "late");
      for (const state of [remote, late]) NodeFS.mkdirSync(state);
      const fake = httpFake(remote);
      try {
        const port = await fake.port;
        let generation = 0;
        const result = await Effect.gen(function* () {
          const runtime = yield* Runtime.make((server) => (server === "late" ? generation : 0));
          for (let index = 0; index < Runtime.RUNNING_MOST; index += 1) {
            yield* runtime.call(
              {
                server: `remote-${index}`,
                threadId: "thread-monodrive",
                generation: 0,
                secrets: [],
                transport: { kind: "http", url: `http://127.0.0.1:${port}/mcp`, headers: {} },
              },
              "echo",
              { text: "warm" },
            );
            yield* TestClock.adjust(1);
          }
          NodeFS.writeFileSync(NodePath.join(remote, "mode"), "hang-close");
          const start = yield* Effect.forkChild(
            Effect.flip(runtime.call(specOf("late", late), "echo", { text: "old" })),
          );
          yield* loggedLine(remote, "end session-1");
          generation = 1;
          NodeFS.rmSync(NodePath.join(remote, "mode"));
          yield* Effect.promise(() =>
            fetch(`http://127.0.0.1:${port}/release`, { method: "POST" }),
          );
          const refused = yield* Fiber.join(start);
          return { refused: refused.reason, starts: pids(late, "start").length };
        }).pipe(
          Effect.scoped,
          Effect.provide(TestClock.layer()),
          Effect.provide(NodeServices.layer),
          Effect.runPromise,
        );

        expect(result).toEqual({
          refused: "late changed before it started. Call it again.",
          starts: 0,
        });
      } finally {
        fake.child.kill();
        NodeFS.rmSync(root, { recursive: true, force: true });
      }
    },
  );

  it(
    "answers a call that hangs past its limit while the session's end is still held, and starts a new session once it ends",
    { timeout: 30_000 },
    async () => {
      const result = await heldEnd("hang", (runtime, spec) =>
        runtime.call(spec, "echo", { text: "never" }),
      );

      expect(result).toEqual(heldEndAnswer);
    },
  );

  it(
    "answers a listing that hangs past its limit while the session's end is still held, and starts a new session once it ends",
    { timeout: 30_000 },
    async () => {
      const result = await heldEnd("hang-list", (runtime, spec) => runtime.tools(spec));

      expect(result).toEqual(heldEndAnswer);
    },
  );
});
