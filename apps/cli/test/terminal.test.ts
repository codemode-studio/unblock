import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import * as KernelClient from "@unblock/client";
import type { Caller } from "@unblock/contracts/caller";
import type { ExtensionStatus } from "@unblock/contracts/extension";
import type { StreamItem } from "@unblock/contracts/stream";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";

import { invoke, invokeAs, start, scripted, why } from "./scriptedKernel.ts";

const MAIN = NodeURL.fileURLToPath(new URL("../src/main.ts", import.meta.url));
const SLOW = { timeout: 120_000 };

interface Terminal {
  readonly threadId: string;
  readonly terminalId: number;
  readonly cwd: string;
  readonly status: string;
  readonly openedBy: string;
}

type Item =
  | {
      readonly type: "snapshot";
      readonly terminal: Terminal;
      readonly attachmentId: string;
      readonly screen: string;
    }
  | { readonly type: "output"; readonly data: string }
  | { readonly type: "controller"; readonly attachmentId: string | null }
  | { readonly type: "resized" | "title" | "exited" };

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
  const started = await start(prefix);
  await started.run(until(activeTerminal));
  await started.run(invoke("settings.set", { id: "terminal.shell", value: "/bin/sh" }));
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

/** Subscribes to a terminal's output in the background, keeping what arrived and its decoded text. */
const watch = (input: object, after?: number) =>
  Effect.gen(function* () {
    const client = yield* KernelClient.KernelClient;
    const items = yield* Queue.unbounded<StreamItem>();
    yield* client["stream.subscribe"]({
      id: "terminal.output",
      input,
      ...(after === undefined ? {} : { after }),
    }).pipe(
      Stream.runForEach((item) => Queue.offer(items, item)),
      Effect.forkScoped,
    );
    const seen: Array<Seen> = [];
    let text = "";
    const next = Effect.map(Queue.take(items), ({ sequence, item }) => {
      // `terminal.output` declares this item's Schema.
      const entry = { sequence, item: item as Item, bytes: JSON.stringify(item).length };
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
    return { seen, waitFor, shows, text: () => text };
  });

const daemonPid = (home: string) => {
  const root = NodePath.join(home, "spaces", "default", "data", "terminal", "daemon");
  const [name] = NodeFS.readdirSync(root);
  const registration = JSON.parse(
    NodeFS.readFileSync(NodePath.join(root, name!, "service.json"), "utf8"),
  ) as { readonly pid: number };
  return registration.pid;
};

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

interface Ran {
  readonly terminalId: number;
  readonly exitCode: number | null;
  readonly output: string;
  readonly truncated: boolean;
  readonly timedOut: boolean;
}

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

          const first = yield* watch({ ...key, attachmentId: "first" });
          const snapshot = yield* first.waitFor(({ item }) => item.type === "snapshot");
          yield* invoke("terminal.write", { ...key, data: "printf '%s-%s\\n' alpha beta\n" });
          yield* first.shows("alpha-beta");

          const second = yield* watch({ ...key, attachmentId: "second" }, snapshot.sequence);
          yield* second.shows("alpha-beta");
          const fresh = yield* watch(key, snapshot.sequence + 1_000_000_000);
          const redrawn = yield* fresh.waitFor(() => true);

          yield* invoke("terminal.control", { ...key, attachmentId: "second", cols: 80, rows: 24 });
          yield* first.waitFor(
            ({ item }) => item.type === "controller" && item.attachmentId === "second",
          );
          const observer = yield* why(
            invoke("terminal.write", { ...key, data: "echo no\n", attachmentId: "first" }),
          );
          yield* invoke("terminal.write", {
            ...key,
            data: "printf '%s-%s\\n' gamma delta\n",
            attachmentId: "second",
          });
          yield* first.shows("gamma-delta");

          const ran = yield* invoke<Ran>("terminal.run", {
            threadId,
            command: "printf 'ran-%s\\n' ok; pwd; (exit 7)",
          });
          const read = yield* invoke<{ text: string }>("terminal.read", { threadId, rows: 4 });

          const before = first.seen.length;
          const raw = 30_000;
          yield* invoke<Ran>("terminal.run", {
            threadId,
            command: `head -c ${raw} /dev/zero | tr '\\0' a; printf 'zz-%s\\n' end`,
          });
          yield* first.shows("zz-end");
          const outputBytes = first.seen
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
            resumed: second.seen[0]!,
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
      expect(result.snapshot.item).toMatchObject({ type: "snapshot", attachmentId: "first" });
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
      });
      expect(result.read).toContain("ran-ok");
      expect(result.outputBytes).toBeLessThan(result.raw * 1.45);
      expect(result.afterClose).toEqual([]);
    },
  );

  it(
    "gives a shell the thread's credential only when its agent opened it, and fences agents to their own thread",
    SLOW,
    async () => {
      const result = await kernel.run(
        Effect.gen(function* () {
          const mine = yield* createThread(kernel.home, "monodrive");
          const other = yield* createThread(kernel.home, "vorea");
          const agent: Caller = { who: "agent", thread: mine.threadId, level: "auto" };
          const credential = `printf '[%s]' "\${UNBLOCK_THREAD_CREDENTIAL:+set}"`;
          const byAgent = yield* invokeAs<Ran>(agent, "terminal.run", {
            threadId: mine.threadId,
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
            byAgent,
            openedBy: listed.terminals.map((terminal) => terminal.openedBy),
            byPerson,
            otherThread,
            otherRun,
            belowLevel,
            watchedBelow: watchedBelow.text,
          };
        }),
      );

      expect(result.byAgent.output).toBe("[set]");
      expect(result.openedBy).toEqual(["agent"]);
      expect(result.byPerson.output).toBe("[]");
      expect(result.otherThread).toContain("can reach only its own thread's terminals");
      expect(result.otherRun).toContain("can reach only its own thread's terminals");
      expect(result.belowLevel).toContain("needs the auto level");
      expect(result.watchedBelow).toContain("[]");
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
    const stopped = NodeChildProcess.spawnSync(process.execPath, [MAIN, "stop"], {
      env: {
        ...process.env,
        UNBLOCK_HOME: kernel.home,
        UNBLOCK_MACHINE: "",
        UNBLOCK_LOG_LEVEL: "",
      },
      encoding: "utf8",
    });

    expect({ running, stopped: stopped.status, after: alive(pid) }).toEqual({
      running: true,
      stopped: 0,
      after: false,
    });
  });
});
