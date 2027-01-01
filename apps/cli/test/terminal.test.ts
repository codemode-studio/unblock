import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import * as KernelClient from "@unblock/client";
import type { Caller } from "@unblock/contracts/caller";
import type { ExtensionStatus } from "@unblock/contracts/extension";
import type { StreamItem } from "@unblock/contracts/stream";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";

import { socketPaths } from "../src/paths.ts";
import { invoke, invokeAs, start, scripted, why } from "./scripted-kernel.ts";
import { withShortFolder } from "./short-folder.ts";
import { SYSTEM_SHELL } from "./system-shell.ts";
import { runOptions } from "./test-signal.ts";

const MAIN = NodeURL.fileURLToPath(new URL("../src/main.ts", import.meta.url));
const SLOW = { timeout: 120_000 };

const Terminal = Schema.Struct({
  threadId: Schema.String,
  terminalId: Schema.Number,
  cwd: Schema.String,
  status: Schema.String,
  openedBy: Schema.String,
});
type Terminal = typeof Terminal.Type;

const Item = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("snapshot"),
    terminal: Terminal,
    attachmentId: Schema.String,
    role: Schema.optional(Schema.Literals(["controller", "observer"])),
    screen: Schema.String,
  }),
  Schema.Struct({ type: Schema.Literal("output"), data: Schema.String }),
  Schema.Struct({ type: Schema.Literal("controller"), attachmentId: Schema.NullOr(Schema.String) }),
  Schema.Struct({ type: Schema.Literals(["resized", "title", "exited"]) }),
]);
type Item = typeof Item.Type;
const decodeItem = Schema.decodeUnknownSync(Item);

interface Seen {
  readonly sequence: number;
  readonly item: Item;
  readonly bytes: number;
}

let kernel: Awaited<ReturnType<typeof start>>;
let unloading: Awaited<ReturnType<typeof start>>;

const activeTerminal = (all: ReadonlyMap<string, ExtensionStatus>) =>
  all.get("terminal")?.state === "active";

const until = (predicate: (all: ReadonlyMap<string, ExtensionStatus>) => boolean) =>
  Effect.gen(function* () {
    const client = yield* KernelClient.KernelClient;
    yield* client["extension.watch"]().pipe(
      Stream.scan(
        (): ReadonlyMap<string, ExtensionStatus> => new Map(),
        (current, event) => {
          if (event._tag === "Snapshot") {
            return new Map(event.extensions.map((status) => [status.id, status]));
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

const ready = async (prefix: string) => {
  const started = await start(prefix, { ANTHROPIC_API_KEY: "sk-ant-ambient" });
  await started.run(until(activeTerminal));
  await started.run(invoke("settings.set", { id: "terminal.shell", value: SYSTEM_SHELL }));
  return started;
};

beforeAll(async () => {
  [kernel, unloading] = await Promise.all([ready("terminal-"), ready("terminal-unload-")]);
});

afterAll(async () => {
  await Promise.all([kernel.stop(), unloading.stop()]);
});

const createThread = (home: string, name: string) =>
  Effect.suspend(() => {
    const folder = NodePath.join(home, name);
    NodeFS.mkdirSync(folder, { recursive: true });
    return Effect.map(
      invoke<{ threadId: string }>("threads.create", {
        folder,
        modelSelection: scripted,
        accessMode: "full-access",
      }),
      ({ threadId }) => ({ threadId, folder: NodeFS.realpathSync(folder) }),
    );
  });

const subscription = (input: object, after?: number, caller?: Caller) =>
  Effect.flatMap(KernelClient.KernelClient, (client) =>
    Effect.succeed(
      client["stream.subscribe"]({
        id: "terminal.output",
        input,
        ...(after === undefined ? {} : { after }),
        ...(caller === undefined ? {} : { caller }),
      }),
    ),
  );

const watch = (input: object, after?: number) =>
  Effect.gen(function* () {
    const stream = yield* subscription(input, after);
    const items = yield* Stream.toQueue(stream, { capacity: "unbounded" });
    const seen: Array<Seen> = [];
    let text = "";
    const next = Effect.map(Queue.take(items), ({ sequence, item }) => {
      const entry = { sequence, item: decodeItem(item), bytes: JSON.stringify(item).length };
      seen.push(entry);
      if (entry.item.type === "output") text += Buffer.from(entry.item.data, "base64").toString();
      return entry;
    });
    const waitFor = (predicate: (entry: Seen) => boolean) =>
      Effect.gen(function* () {
        while (true) {
          const entry = yield* next;
          if (predicate(entry)) return entry;
        }
      });
    const shows = (needle: string) => waitFor(() => text.includes(needle));
    const attachment = Effect.map(
      waitFor(({ item }) => item.type === "snapshot"),
      ({ item }) => (item.type === "snapshot" ? item.attachmentId : ""),
    );
    return { seen, waitFor, shows, attachment, text: () => text };
  });

const refusal = (input: object, caller: Caller) =>
  Effect.flatMap(subscription(input, undefined, caller), (stream) => why(Stream.runHead(stream)));

const runtimeRoot = (home: string) =>
  NodePath.join(home, "spaces", "default", "data", "terminal", "daemon");

const decodeRegistration = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Struct({ pid: Schema.Number, socket: Schema.String })),
);

const registration = (home: string) => {
  const [name] = NodeFS.readdirSync(runtimeRoot(home));
  return decodeRegistration(
    NodeFS.readFileSync(NodePath.join(runtimeRoot(home), name!, "service.json"), "utf8"),
  );
};

const daemonPid = (home: string) => registration(home).pid;

/** Resolves once `name` is gone from `parent`, as the folder reports changes. */
const removed = (parent: string, name: string) =>
  new Promise<void>((resolve) => {
    const watcher = NodeFS.watch(parent, () => {
      if (!NodeFS.existsSync(NodePath.join(parent, name))) {
        watcher.close();
        resolve();
      }
    });
    if (!NodeFS.existsSync(NodePath.join(parent, name))) {
      watcher.close();
      resolve();
    }
  });

const processState = (pid: number) =>
  NodeChildProcess.spawnSync("ps", ["-o", "stat=", "-p", String(pid)], {
    encoding: "utf8",
  }).stdout.trim();

const alive = (pid: number) => {
  const state = processState(pid);
  return state !== "" && !state.startsWith("Z");
};

const un = (env: Readonly<Record<string, string>>, args: ReadonlyArray<string>) =>
  new Promise<{ readonly status: number | null; readonly stdout: string; readonly stderr: string }>(
    (resolve) => {
      const signal = runOptions()?.signal;
      NodeChildProcess.execFile(
        process.execPath,
        [MAIN, ...args],
        {
          env: { ...process.env, UNBLOCK_MACHINE: "", UNBLOCK_LOG_LEVEL: "", ...env },
          encoding: "utf8",
          ...(signal === undefined ? {} : { signal }),
        },
        (error, stdout, stderr) => {
          const status = error === null ? 0 : typeof error.code === "number" ? error.code : null;
          resolve({ status, stdout, stderr });
        },
      );
    },
  );

interface Ran {
  readonly terminalId: number;
  readonly exitCode: number | null;
  readonly output: string;
  readonly truncated: boolean;
  readonly timedOut: boolean;
  readonly controlTaken: boolean;
}

const withRuntimeDir = async <A>(runtime: string, body: () => Promise<A>) => {
  const before = process.env.XDG_RUNTIME_DIR;
  process.env.XDG_RUNTIME_DIR = runtime;
  try {
    return await body();
  } finally {
    if (before === undefined) delete process.env.XDG_RUNTIME_DIR;
    else process.env.XDG_RUNTIME_DIR = before;
  }
};

describe("a thread's terminal", () => {
  it(
    "streams to watchers from a redraw or an offset, passes control, reads and runs",
    SLOW,
    async () => {
      const result = await kernel.run(
        Effect.gen(function* () {
          const { threadId, folder } = yield* createThread(kernel.home, "fsearch");
          const opened = yield* invoke<Terminal>("terminal.open", { threadId, cols: 80, rows: 24 });
          const key = { threadId, terminalId: opened.terminalId };
          const listed = yield* invoke<{ terminals: ReadonlyArray<Terminal> }>("terminal.list", {
            threadId,
          });

          const first = yield* watch(key);
          const snapshot = yield* first.waitFor(({ item }) => item.type === "snapshot");
          const firstId = snapshot.item.type === "snapshot" ? snapshot.item.attachmentId : "";
          yield* invoke("terminal.write", { ...key, data: "printf '%s-%s\\n' alpha beta\n" });
          yield* first.shows("alpha-beta");

          const resumed = yield* watch({ ...key, attachmentId: firstId }, snapshot.sequence);
          yield* resumed.shows("alpha-beta");
          const fresh = yield* watch(key, snapshot.sequence + 1_000_000_000);
          const redrawn = yield* fresh.waitFor(() => true);
          const second = yield* watch(key);
          const secondId = yield* second.attachment;

          yield* invoke("terminal.control", { ...key, attachmentId: secondId, cols: 80, rows: 24 });
          yield* resumed.waitFor(
            ({ item }) => item.type === "controller" && item.attachmentId === secondId,
          );
          const observer = yield* why(
            invoke("terminal.write", { ...key, data: "echo no\n", attachmentId: firstId }),
          );
          yield* invoke("terminal.write", {
            ...key,
            data: "printf '%s-%s\\n' gamma delta\n",
            attachmentId: secondId,
          });
          yield* resumed.shows("gamma-delta");

          const ran = yield* invoke<Ran>("terminal.run", {
            threadId,
            command: "printf 'ran-%s\\n' ok; pwd; (exit 7)",
          });
          const read = yield* invoke<{ text: string }>("terminal.read", { threadId, rows: 4 });

          const before = resumed.seen.length;
          const raw = 30_000;
          yield* invoke<Ran>("terminal.run", {
            threadId,
            command: `head -c ${raw} /dev/zero | tr '\\0' a; printf 'zz-%s\\n' end`,
          });
          yield* resumed.shows("zz-end");
          const outputBytes = resumed.seen
            .slice(before)
            .filter(({ item }) => item.type === "output")
            .reduce((total, { bytes }) => total + bytes, 0);

          yield* invoke("terminal.close", key);
          const afterClose = yield* invoke<{ terminals: ReadonlyArray<Terminal> }>(
            "terminal.list",
            { threadId },
          );
          return {
            folder,
            opened,
            listed: listed.terminals.map((terminal) => terminal.terminalId),
            snapshot,
            resumed: resumed.seen[0]!,
            redrawn: redrawn.item.type,
            observer,
            ran,
            read: read.text,
            outputBytes,
            raw,
            afterClose: afterClose.terminals,
          };
        }),
      );

      expect(result.opened).toMatchObject({
        cwd: result.folder,
        status: "running",
        openedBy: "person",
      });
      expect(result.listed).toEqual([result.opened.terminalId]);
      expect(result.snapshot.item.type).toBe("snapshot");
      expect(result.snapshot.bytes).toBeLessThan(8 * 1024);
      expect(result.resumed.item.type).toBe("output");
      expect(result.redrawn).toBe("snapshot");
      expect(result.observer).toContain("does not control terminal");
      expect(result.ran).toEqual({
        terminalId: result.opened.terminalId,
        exitCode: 7,
        output: `ran-ok\n${result.folder}\n`,
        truncated: false,
        timedOut: false,
        controlTaken: false,
      });
      expect(result.read).toContain("ran-ok");
      expect(result.outputBytes).toBeLessThan(result.raw * 1.45);
      expect(result.afterClose).toEqual([]);
    },
  );

  it(
    "tells a shell at its prompt from one running a script in the same shell program",
    SLOW,
    async () => {
      const busy = await kernel.run(
        Effect.gen(function* () {
          const { threadId, folder } = yield* createThread(kernel.home, "foreground");
          NodeFS.writeFileSync(NodePath.join(folder, "wait"), "echo script-up\nread -r line\n");
          const opened = yield* invoke<Terminal>("terminal.open", { threadId });
          const key = { threadId, terminalId: opened.terminalId };
          const shell = yield* watch(key);
          yield* invoke<Ran>("terminal.run", { ...key, command: "true" });
          const state = Effect.gen(function* () {
            const listed = yield* invoke<{ terminals: ReadonlyArray<{ busy?: boolean }> }>(
              "terminal.list",
              { threadId },
            );
            const read = yield* invoke<{ terminal: { busy?: boolean } }>("terminal.read", key);
            return [listed.terminals[0]?.busy, read.terminal.busy];
          });
          const atPrompt = yield* state;
          yield* invoke("terminal.write", { ...key, data: `${SYSTEM_SHELL} wait\n` });
          yield* shell.shows("script-up");
          const inScript = yield* state;
          yield* invoke("terminal.close", key);
          return { atPrompt, inScript };
        }),
      );
      expect(busy).toEqual({ atPrompt: [false, false], inScript: [true, true] });
    },
  );

  it(
    "gives a free shell to just one of two windows and keeps the other watching",
    SLOW,
    async () => {
      const result = await kernel.run(
        Effect.gen(function* () {
          const { threadId } = yield* createThread(kernel.home, "reopen");
          const { terminalId } = yield* invoke<Terminal>("terminal.open", { threadId });
          const key = { threadId, terminalId };
          const claim = { ...key, claimIfFree: true };
          const connect = Effect.gen(function* () {
            const window = yield* watch(claim);
            const { item } = yield* window.waitFor(() => true);
            if (item.type !== "snapshot") return yield* Effect.die("Expected a terminal snapshot");
            return { ...item, window };
          });
          const windows = yield* Effect.all([connect, connect], { concurrency: 2 });
          const writer = windows.find((w) => w.role === "controller");
          const reader = windows.find((w) => w.role === "observer");
          if (!writer || !reader) {
            return yield* Effect.die(
              `Expected one controller and one observer, got ${windows.map((w) => String(w.role))}`,
            );
          }
          const denied = yield* why(
            invoke("terminal.write", {
              ...key,
              attachmentId: reader.attachmentId,
              data: "echo no\n",
            }),
          );
          yield* invoke("terminal.write", {
            ...key,
            attachmentId: writer.attachmentId,
            data: "printf '%s-%s\\n' keyboard restored\n",
          });
          yield* reader.window.shows("keyboard-restored");
          yield* invoke("terminal.close", key);
          return denied;
        }),
      );
      expect(result).toContain("does not control terminal");
    },
  );

  it(
    "lets nobody but the watcher it was given to use an attachment, so a read-only watcher cannot take over the one in control",
    SLOW,
    async () => {
      const result = await kernel.run(
        Effect.gen(function* () {
          const { threadId } = yield* createThread(kernel.home, "unblock");
          const opened = yield* invoke<Terminal>("terminal.open", { threadId });
          const key = { threadId, terminalId: opened.terminalId };
          const person = yield* watch(key);
          const controller = yield* person.attachment;
          yield* invoke("terminal.control", {
            ...key,
            attachmentId: controller,
            cols: 80,
            rows: 24,
          });
          const claim = yield* refusal({ ...key, claimIfFree: true }, { level: "read-only" });
          const readOnly = yield* refusal(
            { ...key, attachmentId: controller },
            { level: "read-only" },
          );
          const agent = yield* refusal(
            { ...key, attachmentId: controller },
            { who: "agent", thread: threadId, level: "auto" },
          );
          const control = yield* why(
            invokeAs({ who: "bot", level: "full-access" }, "terminal.control", {
              ...key,
              attachmentId: controller,
              cols: 80,
              rows: 24,
            }),
          );
          yield* invoke("terminal.write", {
            ...key,
            data: "printf '%s-%s\\n' still mine\n",
            attachmentId: controller,
          });
          yield* person.shows("still-mine");
          yield* invoke("terminal.close", key);
          return { readOnly, agent, control, claim };
        }),
      );

      const refused = expect.stringContaining("is not a watcher terminal.output gave you");
      expect(result).toEqual({
        readOnly: refused,
        agent: refused,
        control: refused,
        claim: expect.stringContaining("Only a person with full access"),
      });
    },
  );

  it(
    "redraws a watcher that resumes, after its stream ended, from an offset the daemon no longer holds",
    SLOW,
    async () => {
      const result = await kernel.run(
        Effect.gen(function* () {
          const { threadId } = yield* createThread(kernel.home, "vorea-resume");
          const opened = yield* invoke<Terminal>("terminal.open", { threadId });
          const key = { threadId, terminalId: opened.terminalId };
          const snapshot = yield* Effect.scoped(
            Effect.flatMap(watch(key), (first) =>
              first.waitFor(({ item }) => item.type === "snapshot"),
            ),
          );
          const id = snapshot.item.type === "snapshot" ? snapshot.item.attachmentId : "";
          yield* invoke<Ran>("terminal.run", {
            threadId,
            terminalId: opened.terminalId,
            command: "head -c 3000000 /dev/zero | tr '\\0' a; printf '\\n'",
            timeoutSeconds: 120,
          });
          const resumed = yield* watch({ ...key, attachmentId: id }, snapshot.sequence);
          const head = yield* resumed.waitFor(() => true);
          yield* invoke("terminal.close", key);
          return head.item.type;
        }),
      );

      expect(result).toBe("snapshot");
    },
  );

  it(
    "runs a command when the shell finishes starting after the foreground snapshot",
    SLOW,
    async () => {
      const shell = NodePath.join(kernel.home, "sh");
      const reached = NodePath.join(kernel.home, "reached");
      const release = NodePath.join(kernel.home, "release");
      NodeChildProcess.execFileSync("mkfifo", [reached, release]);
      NodeFS.writeFileSync(
        shell,
        `#!${SYSTEM_SHELL}
exec ${process.platform === "linux" ? "/bin/bash" : SYSTEM_SHELL} -c 'echo ready > "$1"; read -r start < "$2"; exec "$3"' launcher "${reached}" "${release}" "${SYSTEM_SHELL}"
`,
        { mode: 0o755 },
      );
      const configure = (value: string) =>
        kernel.run(invoke("settings.set", { id: "terminal.shell", value }));
      await configure(shell);
      try {
        const result = await kernel.run(
          Effect.gen(function* () {
            const { threadId } = yield* createThread(kernel.home, "shell-launcher");
            const running = yield* invoke<Ran>("terminal.run", {
              threadId,
              command: "printf started",
              timeoutSeconds: 5,
            }).pipe(Effect.forkScoped);
            yield* Effect.promise(() => NodeFS.promises.readFile(reached));
            yield* invoke("terminal.list", { threadId });
            yield* Effect.promise(() => NodeFS.promises.writeFile(release, "go\n"));
            const ran = yield* Fiber.join(running);
            yield* invoke("terminal.close", { threadId, terminalId: ran.terminalId });
            return ran;
          }),
        );
        expect(result).toMatchObject({ exitCode: 0, output: "started" });
      } finally {
        await configure(SYSTEM_SHELL);
      }
    },
  );

  it(
    "gives a shell the thread's credential only when its agent opened it, runs an agent's command in its own terminal unless it names another, and fences agents to their own thread",
    SLOW,
    async () => {
      const result = await kernel.run(
        Effect.gen(function* () {
          const mine = yield* createThread(kernel.home, "monodrive");
          const other = yield* createThread(kernel.home, "vorea");
          const agent: Caller = { who: "agent", thread: mine.threadId, level: "auto" };
          const credential = `printf '[%s][%s]' "\${UNBLOCK_THREAD_CREDENTIAL:+set}" "\${OPENCODE_PTY_SOCKET_DIR:-}"`;
          const persons = yield* invoke<Terminal>("terminal.open", { threadId: mine.threadId });
          const byAgent = yield* invokeAs<Ran>(agent, "terminal.run", {
            threadId: mine.threadId,
            command: credential,
          });
          const again = yield* invokeAs<Ran>(agent, "terminal.run", {
            threadId: mine.threadId,
            command: "true",
          });
          const named = yield* invokeAs<Ran>(agent, "terminal.run", {
            threadId: mine.threadId,
            terminalId: persons.terminalId,
            command: credential,
          });
          const listed = yield* invoke<{ terminals: ReadonlyArray<Terminal> }>("terminal.list", {
            threadId: mine.threadId,
          });
          yield* invoke("terminal.open", { threadId: other.threadId });
          const byPerson = yield* invoke<Ran>("terminal.run", {
            threadId: other.threadId,
            command: credential,
          });
          const otherThread = yield* why(
            invokeAs(agent, "terminal.read", { threadId: other.threadId }),
          );
          const otherRun = yield* why(
            invokeAs(agent, "terminal.run", { threadId: other.threadId, command: "true" }),
          );
          const belowLevel = yield* why(
            invokeAs({ level: "auto-accept-edits" }, "terminal.write", {
              threadId: other.threadId,
              terminalId: listed.terminals[0]!.terminalId,
              data: "true\n",
            }),
          );
          const watchedBelow = yield* invokeAs<{ text: string }>(
            { level: "read-only" },
            "terminal.read",
            { threadId: other.threadId },
          );
          return {
            persons: persons.terminalId,
            byAgent,
            again: again.terminalId,
            named,
            listed: listed.terminals.map(({ terminalId, openedBy }) => ({ terminalId, openedBy })),
            byPerson,
            otherThread,
            otherRun,
            belowLevel,
            watchedBelow: watchedBelow.text,
          };
        }),
      );

      expect(result.byAgent.output).toBe("[set][]");
      expect(result.byAgent.terminalId).not.toBe(result.persons);
      expect(result.again).toBe(result.byAgent.terminalId);
      expect(result.named).toMatchObject({ terminalId: result.persons, output: "[][]" });
      expect(result.listed).toEqual([
        { terminalId: result.persons, openedBy: "person" },
        { terminalId: result.byAgent.terminalId, openedBy: "agent" },
      ]);
      expect(result.byPerson.output).toBe("[][]");
      expect(result.otherThread).toContain("can reach only its own thread's terminals");
      expect(result.otherRun).toContain("can reach only its own thread's terminals");
      expect(result.belowLevel).toContain("needs the auto level");
      expect(result.watchedBelow).toContain("[][]");
    },
  );

  it(
    "ends an agent's run with control taken when a person takes control of the terminal",
    SLOW,
    async () => {
      const result = await kernel.run(
        Effect.gen(function* () {
          const { threadId } = yield* createThread(kernel.home, "bot-box-control");
          const opened = yield* invoke<Terminal>("terminal.open", { threadId });
          const key = { threadId, terminalId: opened.terminalId };
          const person = yield* watch(key);
          const mine = yield* person.attachment;
          const running = yield* invokeAs<Ran>(
            { who: "agent", thread: threadId, level: "auto" },
            "terminal.run",
            { ...key, command: "printf '%s-%s\\n' run started; sleep 60", timeoutSeconds: 120 },
          ).pipe(Effect.forkScoped);
          yield* person.shows("run-started");
          yield* invoke("terminal.control", { ...key, attachmentId: mine, cols: 80, rows: 24 });
          const ran = yield* Fiber.join(running);
          yield* invoke("terminal.write", {
            ...key,
            data: "\u0003printf '%s-%s\\n' back again\n",
            attachmentId: mine,
          });
          yield* person.shows("back-again");
          yield* invoke("terminal.close", key);
          return ran;
        }),
      );

      expect(result).toMatchObject({ exitCode: null, timedOut: false, controlTaken: true });
    },
  );

  it("closes a deleted thread's terminals", SLOW, async () => {
    const result = await kernel.run(
      Effect.gen(function* () {
        const { threadId } = yield* createThread(kernel.home, "vorea-deleted");
        const opened = yield* invoke<Terminal & { pid: number }>("terminal.open", { threadId });
        const items = yield* Queue.unbounded<StreamItem>();
        const output = yield* subscription({ threadId, terminalId: opened.terminalId });
        const watched = yield* Stream.runForEach(output, (item) => Queue.offer(items, item)).pipe(
          Effect.forkScoped,
        );
        yield* Queue.take(items);
        yield* invoke("threads.delete", { threadId });
        yield* Fiber.join(watched);
        const listed = yield* invoke<{ terminals: ReadonlyArray<Terminal> }>("terminal.list", {
          threadId,
        });
        return { shell: opened.pid, listed: listed.terminals };
      }),
    );

    expect({ alive: alive(result.shell), listed: result.listed }).toEqual({
      alive: false,
      listed: [],
    });
  });

  it(
    "tells the watcher in control that its terminal's shell exited, with the exit code, instead of that it lost control",
    SLOW,
    async () => {
      const result = await kernel.run(
        Effect.gen(function* () {
          const { threadId } = yield* createThread(kernel.home, "vorea-exited");
          const opened = yield* invoke<Terminal>("terminal.open", { threadId });
          const key = { threadId, terminalId: opened.terminalId };
          const person = yield* watch(key);
          const attachmentId = yield* person.attachment;
          yield* invoke("terminal.control", { ...key, attachmentId, cols: 80, rows: 24 });
          yield* invoke("terminal.write", { ...key, data: "exit 3\n", attachmentId });
          yield* person.waitFor(({ item }) => item.type === "exited");
          return {
            terminalId: opened.terminalId,
            refused: yield* why(invoke("terminal.write", { ...key, data: "true\n", attachmentId })),
          };
        }),
      );

      expect(result.refused).toBe(
        `terminal.write failed: Terminal ${result.terminalId}'s shell exited with code 3.`,
      );
    },
  );

  it(
    "keeps the credential of a shell an agent opened out of its thread's history",
    SLOW,
    async () => {
      const seen = await kernel.run(
        Effect.gen(function* () {
          const { threadId } = yield* createThread(kernel.home, "fsearch-printed");
          const ran = yield* invokeAs<Ran>(
            { who: "agent", thread: threadId, level: "auto" },
            "terminal.run",
            { threadId, command: `printf '%s' "$UNBLOCK_THREAD_CREDENTIAL"` },
          );
          yield* invoke("threads.send", { threadId, text: "Print your shell's credential." });
          const { turn } = yield* invoke<{ turn: number }>("scripted.next-turn", { threadId });
          yield* invoke("scripted.items", {
            turn,
            items: [
              {
                kind: "assistant",
                itemId: "answer",
                text: `The shell holds ${ran.output}.`,
                completed: true,
              },
            ],
          });
          yield* invoke("scripted.complete", { turn });
          yield* invoke("threads.wait", { threadId, timeoutSeconds: 60 });
          return {
            credential: ran.output,
            read: JSON.stringify(yield* invoke("threads.read", { threadId })),
          };
        }),
      );

      expect(seen.credential).not.toBe("");
      expect(seen.read).not.toContain(seen.credential);
      expect(seen.read).toContain("The shell holds [secret].");
    },
  );

  it("stops accepting an agent's terminal credential once its shell exits", SLOW, async () => {
    const opened = await kernel.run(
      Effect.gen(function* () {
        const { threadId } = yield* createThread(kernel.home, "configs-credential");
        const ran = yield* invokeAs<Ran>(
          { who: "agent", thread: threadId, level: "auto" },
          "terminal.run",
          {
            threadId,
            command: `printf '%s %s' "$UNBLOCK_THREAD_CREDENTIAL" "$UNBLOCK_THREAD_SOCKET"`,
          },
        );
        return { threadId, terminalId: ran.terminalId, output: ran.output };
      }),
    );
    const [credential = "", socket = ""] = opened.output.split(" ");
    const asShell = async () =>
      (
        await un(
          {
            UNBLOCK_HOME: kernel.home,
            UNBLOCK_THREAD_CREDENTIAL: credential,
            UNBLOCK_THREAD_SOCKET: socket,
          },
          ["run", "threads.read", "--input", JSON.stringify({ threadId: opened.threadId })],
        )
      ).status;
    const before = await asShell();
    await kernel.run(
      Effect.gen(function* () {
        const key = { threadId: opened.threadId, terminalId: opened.terminalId };
        const watcher = yield* watch(key);
        yield* invoke("terminal.write", { ...key, data: "exit\n" });
        yield* watcher.waitFor(({ item }) => item.type === "exited");
      }),
    );
    const after = await asShell();

    expect({ before, after }).toEqual({ before: 0, after: 1 });
  });

  it("runs an agent's own sign-in where only a person can reach it", SLOW, async () => {
    const home = NodePath.join(kernel.home, "claude-work");
    const agent: Caller = { level: "full-access", who: "agent" };
    const input = { instanceId: "claudeAgent", methodId: "console" };
    const result = await kernel.run(
      Effect.gen(function* () {
        yield* invoke("settings.set", { id: "agent-claude.home", value: home });
        yield* invoke("agent-claude.refresh", {});
        const first = yield* invoke<Terminal>("terminal.openSignIn", input);
        const again = yield* invoke<Terminal>("terminal.openSignIn", input);
        const { threadId, terminalId } = again;
        const key = { threadId, terminalId };
        const listed = yield* invoke<{ terminals: ReadonlyArray<Terminal> }>("terminal.list", {
          threadId,
        });
        const shown = yield* watch(key);
        const refused = [
          yield* why(invokeAs(agent, "terminal.openSignIn", input)),
          yield* why(invokeAs(agent, "terminal.read", { threadId })),
          yield* refusal(key, agent),
          yield* why(invokeAs({ level: "auto" }, "terminal.write", { ...key, data: "x" })),
        ];
        yield* invoke("terminal.write", { ...key, data: "code\n" });
        yield* shown.waitFor(({ item }) => item.type === "exited");
        return {
          first,
          again,
          listed: listed.terminals.map((terminal) => terminal.terminalId),
          text: shown.text(),
          refused,
          unsupported: yield* why(invoke("terminal.openSignIn", { instanceId: "scripted" })),
          inApp: yield* why(invoke("threads.providerAuthStart", { instanceId: "claudeAgent" })),
        };
      }),
    );
    expect(result.listed).toEqual([result.again.terminalId]);
    expect(result.first.terminalId).not.toBe(result.again.terminalId);
    expect(result.text.replaceAll(/\s+/g, " ")).toContain(
      `auth login --console key=none home=${home}`,
    );
    for (const reason of result.refused) expect(reason).toBeTruthy();
    expect(result.refused[1]).toContain("Only a person with full access");
    expect(result.unsupported).toContain("does not sign in from a terminal");
    expect(result.inApp).toContain("terminal.openSignIn");
  });

  it("starts the daemon with a runtime folder and socket folder of its own", SLOW, async () => {
    const pid = await kernel.run(
      Effect.gen(function* () {
        const { threadId } = yield* createThread(kernel.home, "fsearch-daemon");
        yield* invoke("terminal.open", { threadId });
        return daemonPid(kernel.home);
      }),
    );
    const args = NodeChildProcess.spawnSync("ps", ["-ww", "-o", "args=", "-p", String(pid)], {
      encoding: "utf8",
    }).stdout.trim();
    const runtimeDir = / --runtime-dir (\S+) /.exec(args)?.[1] ?? "";
    // Beside the kernel's socket, or in /tmp where the daemon's longer socket path would not fit.
    const besideKernel = socketPaths(kernel.home).runDirectory;
    const uid = NodeOS.userInfo().uid;
    const daemonSocket = NodePath.join(
      besideKernel,
      `opencode-pty-${uid}`,
      `${"0".repeat(32)}.sock`,
    );
    const fits = Buffer.byteLength(daemonSocket) <= (process.platform === "darwin" ? 103 : 107);

    expect({
      runtimeDir: NodeFS.realpathSync(runtimeDir),
      socket: NodePath.dirname(NodePath.dirname(registration(kernel.home).socket)),
    }).toEqual({
      runtimeDir: NodeFS.realpathSync(runtimeRoot(kernel.home)),
      socket: fits ? besideKernel : NodePath.join("/tmp", `un-${uid}`),
    });
  });

  it("leaves no daemon behind a kernel killed with SIGKILL", SLOW, async () => {
    const killed = await ready("terminal-killed-");
    try {
      const { pid, folder } = await killed.run(
        Effect.gen(function* () {
          const { threadId } = yield* createThread(killed.home, "monodrive-killed");
          yield* invoke("terminal.open", { threadId });
          const [name] = NodeFS.readdirSync(runtimeRoot(killed.home));
          return { pid: daemonPid(killed.home), folder: name! };
        }),
      );
      const shutDown = removed(runtimeRoot(killed.home), folder);
      const running = alive(pid);
      process.kill(killed.pid!, "SIGKILL");
      await shutDown;

      expect({ running, registered: NodeFS.readdirSync(runtimeRoot(killed.home)) }).toEqual({
        running: true,
        registered: [],
      });
    } finally {
      await killed.stop();
    }
  });

  it(
    "refuses to start the daemon where its socket would not fit, and leaves nothing of a start that failed",
    SLOW,
    async () => {
      const uid = NodeOS.userInfo().uid;
      await withShortFolder(async (short) => {
        const long = NodePath.join(short, "r".repeat(70 - short.length - 1));
        const tooLong = await withRuntimeDir(long, async () => {
          const started = await ready("terminal-long-");
          try {
            return await started.run(
              Effect.gen(function* () {
                const { threadId } = yield* createThread(started.home, "fsearch-long");
                const refused = yield* why(invoke("terminal.open", { threadId }));
                return {
                  refused,
                  left: NodeFS.existsSync(runtimeRoot(started.home))
                    ? NodeFS.readdirSync(runtimeRoot(started.home))
                    : [],
                };
              }),
            );
          } finally {
            await started.stop();
          }
        });
        const blocked = NodePath.join(short, "blocked");
        NodeFS.mkdirSync(NodePath.join(blocked, `un-${uid}`), { recursive: true, mode: 0o700 });
        NodeFS.writeFileSync(NodePath.join(blocked, `un-${uid}`, `opencode-pty-${uid}`), "");
        const failed = await withRuntimeDir(blocked, async () => {
          const started = await ready("terminal-failed-");
          try {
            return await started.run(
              Effect.gen(function* () {
                const { threadId } = yield* createThread(started.home, "fsearch-failed");
                const refused = yield* why(invoke("terminal.open", { threadId }));
                return { refused, left: NodeFS.readdirSync(runtimeRoot(started.home)) };
              }),
            );
          } finally {
            await started.stop();
          }
        });

        expect({ tooLong, failed }).toEqual({
          tooLong: {
            refused: expect.stringContaining(
              `The terminal daemon could not start: its socket would be ${long}/un-${uid}/opencode-pty-${uid}/`,
            ),
            left: [],
          },
          failed: {
            refused: expect.stringMatching(
              /The terminal daemon could not start: the terminal daemon exited with code 1 before it was ready: .+/,
            ),
            left: [],
          },
        });
        expect(tooLong.refused).toContain("Set XDG_RUNTIME_DIR to a shorter folder.");
      });
    },
  );

  it("stops the daemon with its shells when the extension unloads", SLOW, async () => {
    const pid = await unloading.run(
      Effect.gen(function* () {
        const { threadId } = yield* createThread(unloading.home, "bot-box");
        yield* invoke("terminal.open", { threadId });
        return daemonPid(unloading.home);
      }),
    );
    const shell = alive(pid);
    const target = NodePath.join(unloading.home, "spaces", "default", "extensions", "terminal");
    NodeFS.mkdirSync(NodePath.join(target, "src"), { recursive: true });
    NodeFS.writeFileSync(
      NodePath.join(target, "src", "index.ts"),
      'import { Extension } from "@unblock/sdk";\nimport * as Effect from "effect/Effect";\n\nexport default Extension.make({ activate: Effect.void });\n',
    );
    NodeFS.writeFileSync(
      NodePath.join(target, "extension.json"),
      JSON.stringify({ name: "Terminal, turned off", version: "0.1.0", description: "Nothing." }),
    );
    const commands = await unloading.run(
      Effect.gen(function* () {
        yield* until((all) => all.get("terminal")?.name === "Terminal, turned off");
        const client = yield* KernelClient.KernelClient;
        return (yield* client["command.list"]()).filter(({ id }) => id.startsWith("terminal."));
      }),
    );

    expect({ shell, commands, after: alive(pid) }).toEqual({
      shell: true,
      commands: [],
      after: false,
    });
  });

  it("stops the daemon with the kernel", SLOW, async () => {
    const pid = await kernel.run(
      Effect.gen(function* () {
        const { threadId } = yield* createThread(kernel.home, "configs");
        yield* invoke("terminal.open", { threadId });
        return daemonPid(kernel.home);
      }),
    );
    const running = alive(pid);
    const stopped = await un({ UNBLOCK_HOME: kernel.home }, ["stop"]);

    expect({ running, stopped: stopped.status, after: alive(pid) }).toEqual({
      running: true,
      stopped: 0,
      after: false,
    });
  });
});
