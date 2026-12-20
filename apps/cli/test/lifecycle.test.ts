import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeReadline from "node:readline";
import * as NodeURL from "node:url";

import * as KernelClient from "@unblock/client";
import type { Caller } from "@unblock/contracts/caller";
import * as NodeSocket from "@effect/platform-node/NodeSocket";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";
import * as SocketServer from "effect/socket/SocketServer";
import * as Stream from "effect/Stream";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vite-plus/test";

import { parse as releaseVersion } from "../../../scripts/release-tags.ts";
import * as Identity from "../src/identity.ts";
import * as KnownMachines from "../src/known-machines.ts";
import * as LocalSocketServer from "../src/local-socket-server.ts";
import { socketPaths } from "../src/paths.ts";
import * as Remote from "../src/remote.ts";
import { isListening } from "../src/serving.ts";
import "./fake-claude.ts";
import "./fake-codex.ts";
import { makeFakeGitHub } from "./fake-github.ts";
import { connect } from "./http-mcp.ts";
import { repository } from "./scripted-kernel.ts";
import "./fake-tailscale.ts";
import { withShortFolder } from "./short-folder.ts";
import { overMcp } from "./stdio-mcp.ts";

const REPO = NodeURL.fileURLToPath(new URL("../../../", import.meta.url));
const MAIN = NodePath.join(REPO, "apps/cli/src/main.ts");
const SCRATCH = NodePath.join(REPO, ".scratch", "tmp");
const SCRIPTED = NodePath.join(REPO, "apps/cli/test/fixtures/scripted");
/** How long `NodeHttpServer` lets requests in flight run on once it is asked to close, unless told not to. */
const HTTP_GRACE_MS = 20_000;

interface Ran {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

const homes: Array<string> = [];

/** An empty home under `.scratch/tmp`, its kernel stopped and the folder removed after the test. */
const newHome = (name: string) => {
  NodeFS.mkdirSync(SCRATCH, { recursive: true });
  const home = NodeFS.mkdtempSync(NodePath.join(SCRATCH, `lifecycle-${name}-`));
  homes.push(home);
  return home;
};

const spawnUn = (home: string, args: ReadonlyArray<string>, input?: string) => {
  const child = NodeChildProcess.spawn(process.execPath, [MAIN, ...args], {
    env: {
      ...process.env,
      UNBLOCK_HOME: home,
      UNBLOCK_SPACE: undefined,
      UNBLOCK_THREAD_CREDENTIAL: undefined,
      UNBLOCK_THREAD_SOCKET: undefined,
      UNBLOCK_THREAD_HOME: undefined,
      UNBLOCK_TEST_KERNEL: undefined,
      UNBLOCK_MACHINE: "",
      UNBLOCK_LOG_LEVEL: "",
    },
    stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
  });
  if (input !== undefined) child.stdin!.end(input);
  return child;
};

const un = (home: string, ...args: ReadonlyArray<string>) => unWith(home, undefined, ...args);

const unWith = (home: string, input: string | undefined, ...args: ReadonlyArray<string>) =>
  new Promise<Ran>((resolve) => {
    const child = spawnUn(home, args, input);
    let stdout = "";
    let stderr = "";
    child.stdout!.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
    child.stderr!.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
    child.once("close", (code) => resolve({ code, stdout, stderr }));
  });

/** Kernels a test started as its own children, each with the promise of its exit code. */
const attachedKernels: Array<{
  readonly kernel: NodeChildProcess.ChildProcess;
  readonly exited: Promise<number | null>;
}> = [];

const stopAll = async () => {
  await Promise.all(
    attachedKernels.splice(0).map(({ kernel, exited }) => {
      if (kernel.exitCode === null && kernel.signalCode === null) kernel.kill("SIGKILL");
      return exited;
    }),
  );
  await Promise.all(
    homes.splice(0).map(async (home) => {
      const stopped = await un(home, "stop");
      expect(stopped.code, stopped.stderr).toBe(0);
      NodeFS.rmSync(home, { recursive: true, force: true });
    }),
  );
};

interface Detached {
  readonly pid: number;
  readonly home: string;
  readonly socket: string;
  readonly log: string;
}

const detach = async (home: string, ...flags: ReadonlyArray<string>) => {
  const started = await un(home, "serve", "--detach", ...flags);
  expect(started.code, started.stderr).toBe(0);
  return JSON.parse(started.stdout) as Detached;
};

/** `home`'s kernel as a child of this process, writing to its log, once it answers. */
const attached = async (home: string) => {
  const log = NodePath.join(home, "logs", "kernel.log");
  NodeFS.mkdirSync(NodePath.dirname(log), { recursive: true });
  const fd = NodeFS.openSync(log, "a", 0o600);
  const kernel = NodeChildProcess.spawn(process.execPath, [MAIN, "serve"], {
    env: { ...process.env, UNBLOCK_HOME: home, UNBLOCK_LOG_FILE: log, UNBLOCK_LOG_LEVEL: "" },
    stdio: ["ignore", fd, fd, "ipc"],
  });
  NodeFS.closeSync(fd);
  const exited = new Promise<number | null>((resolve) => kernel.once("exit", resolve));
  await new Promise<void>((resolve) => kernel.once("message", () => resolve()));
  attachedKernels.push({ kernel, exited });
  return { exited };
};

/** A socket file whose kernel died: the process that listened on it was killed. */
const leftBehind = async (path: string) => {
  const holder = NodeChildProcess.spawn(
    process.execPath,
    [
      "-e",
      `require("node:net").createServer().listen(${JSON.stringify(path)}, () => console.log("up"))`,
    ],
    { stdio: ["ignore", "pipe", "inherit"] },
  );
  const exited = new Promise((resolve) => holder.once("exit", resolve));
  const up = await Promise.race([
    new Promise((resolve) => holder.stdout!.once("data", () => resolve(true))),
    exited.then(() => false),
  ]);
  if (!up) throw new Error(`Nothing could listen on ${path}.`);
  holder.kill("SIGKILL");
  await exited;
};

const writeExtension = (home: string, id: string, source: string, capabilities?: string[]) => {
  const root = NodePath.join(home, "spaces", "default", "extensions", id);
  NodeFS.mkdirSync(NodePath.join(root, "src"), { recursive: true });
  NodeFS.writeFileSync(NodePath.join(root, "src", "index.ts"), source);
  NodeFS.writeFileSync(
    NodePath.join(root, "extension.json"),
    JSON.stringify({ name: id, version: "0.1.0", ...(capabilities && { capabilities }) }),
  );
};

const run = <A, E>(
  home: string,
  effect: Effect.Effect<A, E, KernelClient.KernelClient | Scope.Scope>,
) =>
  Effect.runPromise(
    effect.pipe(
      Effect.provide(
        KernelClient.layerLocalSocket.pipe(
          Layer.provide(NodeSocket.layerNet({ path: socketPaths(home).socket })),
        ),
      ),
      Effect.scoped,
    ),
  );

const modeOf = (folder: string) => NodeFS.statSync(folder).mode & 0o777;

const stopAs = (caller: Caller) =>
  Effect.gen(function* () {
    const kernel = yield* KernelClient.KernelClient;
    const refused = yield* Effect.flip(kernel["kernel.stop"]({ caller }));
    return refused._tag === "StopRefused" ? refused.message : refused._tag;
  });

describe("a kernel in the background", () => {
  afterEach(stopAll);

  it("opens concurrent desktop windows on one kernel and recovers the same space after stopping", async () => {
    const home = newHome("desktop");
    const ensure = () => un(home, "serve", "--ensure");
    const launches = await Promise.all([ensure(), ensure()]);
    const target = { home, space: "default", socket: socketPaths(home).socket };
    for (const launch of launches) {
      expect(launch.code, launch.stderr).toBe(0);
      expect(JSON.parse(launch.stdout)).toMatchObject(target);
    }
    const started = launches.map((l) => JSON.parse(l.stdout)).filter((l) => l.pid !== undefined);
    expect(started).toHaveLength(1);
    const status = async () => JSON.parse((await un(home, "status", "--json")).stdout);
    const first = await status();
    expect(first.running).toBe(true);
    expect(started[0].pid).toBe(first.pid);
    const gitDir = NodePath.join(REPO, ".git");
    if (NodeFS.existsSync(gitDir)) {
      const git = (...args: ReadonlyArray<string>) =>
        NodeChildProcess.execFileSync("git", [`--git-dir=${gitDir}`, ...args], {
          encoding: "utf8",
        }).trim();
      const commit = git("rev-parse", "HEAD");
      const tags = git("tag", "--points-at", commit).split("\n").filter(releaseVersion);
      if (tags.length) expect(tags).toContain(`v${first.version}`);
      else expect(first.version).toBe(`dev+${commit.slice(0, 8)}`);
    } else expect(first.version).toBe("unknown");
    expect(started[0].version).toBe(first.version);
    const tag = `v${first.version}`;
    expect((await un(home, "--version")).stdout.trim()).toBe(
      `un ${releaseVersion(tag) ? tag : first.version}`,
    );
    expect((await ensure()).code).toBe(0);
    expect((await status()).pid).toBe(first.pid);
    expect((await un(home, "stop")).code).toBe(0);
    await leftBehind(target.socket);
    expect(JSON.parse((await ensure()).stdout)).toMatchObject(target);
    expect((await status()).pid).not.toBe(first.pid);
  }, 60_000);

  it("starts, closes its home to other users, reports itself past a links.json it can't read, stops in order through its extensions' scopes, and leaves the home free for the next", async () => {
    const home = newHome("cycle");
    NodeFS.chmodSync(home, 0o755);
    NodeFS.mkdirSync(NodePath.join(home, "access"), { mode: 0o700 });
    NodeFS.writeFileSync(NodePath.join(home, "access", "links.json"), "{", { mode: 0o600 });
    const unloaded = NodePath.join(home, "unloaded");
    writeExtension(
      home,
      "parting",
      `import { Extension } from "@unblock/sdk";
import * as Effect from "effect/Effect";
import * as NodeFS from "node:fs";

export default Extension.make({
  activate: Effect.addFinalizer(() =>
    Effect.sync(() => NodeFS.writeFileSync(${JSON.stringify(unloaded)}, "unloaded")),
  ),
});
`,
    );

    const started = await detach(home);
    const again = await un(home, "serve", "--detach");
    const running = await un(home, "status", "--json");
    const report = JSON.parse(running.stdout) as {
      running: boolean;
      pid: number;
      protocol: number;
      caller: unknown;
      extensions: { active: ReadonlyArray<string> };
      machines: { devices?: unknown; links?: { problem?: string } } | null;
    };
    const narrowed = modeOf(home);
    const line = await un(home, "status");
    const streams = await un(home, "watch");
    const hello = await run(home, KernelClient.hello());
    const stopped = await un(home, "stop");
    const unloadedBeforeStopReturned = NodeFS.existsSync(unloaded);
    const after = await un(home, "status", "--json");
    const stoppedAgain = await un(home, "stop");
    const restarted = await detach(home);
    NodeFS.mkdirSync(NodePath.join(home, "nested"));
    NodeFS.symlinkSync("nested", NodePath.join(home, "linked"));
    const fresh = NodePath.join(home, "linked", "home");
    const freshStarted = await detach(fresh);
    const freshAnswers = await Effect.runPromise(isListening(freshStarted.socket));
    const freshStopped = await un(fresh, "stop");

    expect({
      started: { home: started.home, socket: started.socket, log: started.log },
      again: { code: again.code, stderr: again.stderr },
      running: {
        code: running.code,
        running: report.running,
        samePid: report.pid === started.pid,
        parting: report.extensions.active.includes("parting"),
        protocol: report.protocol,
        caller: report.caller,
        devices: report.machines?.devices,
        links: report.machines?.links,
        line: line.stdout.includes(", protocol 1, as person at full-access, "),
        settingsStream: streams.stdout
          .split("\n")
          .some((each) => each.startsWith("settings.changes  ")),
      },
      machineName: hello.machine.name,
      stopped: stopped.code,
      stoppedSays: stopped.stdout,
      unloadedBeforeStopReturned,
      after: { code: after.code, report: JSON.parse(after.stdout) },
      stoppedAgain: { code: stoppedAgain.code, stdout: stoppedAgain.stdout },
      restartedElsewhere: restarted.pid !== started.pid,
      modes: { narrowed, fresh: modeOf(fresh), freshStopped: freshStopped.code },
      freshAnswers,
    }).toEqual({
      started: {
        home,
        socket: socketPaths(home).socket,
        log: NodePath.join(home, "logs", "kernel.log"),
      },
      again: { code: 1, stderr: `A kernel is already running on ${socketPaths(home).socket}.\n` },
      running: {
        code: 0,
        running: true,
        samePid: true,
        parting: true,
        protocol: 1,
        caller: { who: "person", level: "full-access", fenced: false },
        devices: { paired: 0, connected: 0, waitingForApproval: 0 },
        links: { problem: expect.stringContaining("links.json") },
        line: true,
        settingsStream: true,
      },
      machineName: NodeOS.hostname(),
      stopped: 0,
      stoppedSays: `Stopped the kernel (pid ${started.pid}) on ${home}.\n`,
      unloadedBeforeStopReturned: true,
      after: {
        code: 3,
        report: {
          running: false,
          home,
          space: "default",
          socket: socketPaths(home).socket,
          log: NodePath.join(home, "logs", "kernel.log"),
        },
      },
      stoppedAgain: { code: 0, stdout: `No kernel is running on ${home}.\n` },
      restartedElsewhere: true,
      modes: { narrowed: 0o700, fresh: 0o700, freshStopped: 0 },
      freshAnswers: true,
    });
  });

  it("ends the type checker of an extensions.check whose caller left, though it ignores SIGTERM, and still serves and stops", async () => {
    const home = newHome("check-left");
    const root = NodePath.join(home, "spaces", "default", "extensions", "stuck");
    NodeFS.mkdirSync(NodePath.join(root, "src"), { recursive: true });
    const types = NodePath.join(root, "src", "types.ts");
    NodeChildProcess.execFileSync("mkfifo", [types]);
    NodeFS.writeFileSync(
      NodePath.join(root, "src", "index.ts"),
      `import { Extension } from "@unblock/sdk";
import * as Effect from "effect/Effect";
import type { Stuck } from "./types.ts";

export const stuck: Stuck | undefined = undefined;
export default Extension.make({ activate: Effect.void });
`,
    );
    NodeFS.writeFileSync(
      NodePath.join(root, "extension.json"),
      JSON.stringify({ name: "stuck", version: "0.1.0" }),
    );
    await detach(home);

    const check = spawnUn(home, ["run", "extensions.check", "--input", '{"id":"stuck"}']);
    const checkExited = new Promise((resolve) => check.once("close", resolve));
    const writer = await NodeFS.promises.open(types, "w");
    try {
      process.kill(check.pid!, "SIGTERM");
      await checkExited;
      const after = await un(home, "run", "themes.list");
      const stopped = await un(home, "stop");
      const reader = await writer.write("export type Stuck = never;\n").then(
        () => "still reading",
        (error: NodeJS.ErrnoException) => error.code,
      );

      expect({ after: after.code, stopped: stopped.code, stderr: stopped.stderr, reader }).toEqual({
        after: 0,
        stopped: 0,
        stderr: "",
        reader: "EPIPE",
      });
    } finally {
      await writer.close();
    }
  });

  it("keeps on disk the lines it logs last, as it stops and as it crashes", async () => {
    const home = newHome("last-words");
    const log = NodePath.join(home, "logs", "kernel.log");
    writeExtension(
      home,
      "parting",
      `import { Command, Extension } from "@unblock/sdk";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

const Crash = Command.make("parting.crash", {
  title: "Crash",
  access: "read",
  expose: ["cli"],
  input: Schema.Struct({}),
  output: Schema.Struct({}),
});

const lines = (prefix: string) =>
  Effect.forEach(Array.from({ length: 500 }, (_, n) => n), (n) => Effect.logInfo(\`\${prefix} \${n}\`), {
    discard: true,
  });

export default Extension.make({
  activate: Effect.gen(function* () {
    yield* Effect.addFinalizer(() => lines("Stopping line"));
    yield* Command.handle(Crash, () =>
      lines("Crashing line").pipe(
        Effect.andThen(
          Effect.sync(() => {
            queueMicrotask(() => {
              throw new Error("Planned crash");
            });
            return {};
          }),
        ),
      ),
    );
  }),
});
`,
    );
    const has = (prefix: string) =>
      NodeFS.readFileSync(log, "utf8").includes(`message="${prefix} 499"`);

    const stopped = await attached(home);
    await un(home, "stop");
    const stopCode = await stopped.exited;
    const stoppingOnDisk = has("Stopping line");

    const crashed = await attached(home);
    await un(home, "run", "parting.crash");
    const crashCode = await crashed.exited;

    expect({
      stopCode,
      stoppingOnDisk,
      crashCode,
      crashingOnDisk: has("Crashing line"),
      crashOnDisk: NodeFS.readFileSync(log, "utf8").includes("Error: Planned crash"),
    }).toEqual({
      stopCode: 0,
      stoppingOnDisk: true,
      crashCode: 1,
      crashingOnDisk: true,
      crashOnDisk: true,
    });
  });

  it("removes the sockets dead kernels left beside its own, and neither a fresh one nor anything else", async () => {
    const home = newHome("sockets");
    await withShortFolder(async (runtime) => {
      const before = process.env.XDG_RUNTIME_DIR;
      process.env.XDG_RUNTIME_DIR = runtime;
      const live = NodeNet.createServer();
      try {
        const { runDirectory, socket } = socketPaths(home);
        NodeFS.mkdirSync(runDirectory, { recursive: true, mode: 0o700 });
        const at = (name: string) => NodePath.join(runDirectory, name);
        const longAgo = new Date(Date.now() - 60_000);
        for (const dead of ["00000000000000d1.sock", "00000000000000d2.sock"]) {
          await leftBehind(at(dead));
          NodeFS.utimesSync(at(dead), longAgo, longAgo);
        }
        await leftBehind(at("not-a-kernel.sock"));
        NodeFS.writeFileSync(at("00000000000000f1.sock"), "");
        await new Promise<void>((resolve) => live.listen(at("00000000000000a1.sock"), resolve));
        await leftBehind(at("00000000000000b1.sock"));
        const fresh = new Date(Date.now() + 60_000);
        NodeFS.utimesSync(at("00000000000000b1.sock"), fresh, fresh);

        await detach(home);
        const left = NodeFS.readdirSync(runDirectory).toSorted();
        const stopped = await un(home, "stop");

        expect({ left, stopped: stopped.code }).toEqual({
          left: [
            "00000000000000a1.sock",
            "00000000000000b1.sock",
            "00000000000000f1.sock",
            NodePath.basename(socket),
            "not-a-kernel.sock",
          ].toSorted(),
          stopped: 0,
        });
      } finally {
        live.close();
        if (before === undefined) delete process.env.XDG_RUNTIME_DIR;
        else process.env.XDG_RUNTIME_DIR = before;
      }
    });
  });

  it("requires an explicit isolated home for every test kernel launch", () => {
    const folder = newHome("test-env");
    for (const flags of [[], ["--detach"], ["--ensure"]]) {
      const ran = NodeChildProcess.spawnSync(
        process.execPath,
        [MAIN, "serve", ...flags, "--space", "missing"],
        {
          env: {
            ...process.env,
            HOME: folder,
            UNBLOCK_HOME: undefined,
            UNBLOCK_TEST_KERNEL: "1",
            UNBLOCK_SPACE: undefined,
          },
          encoding: "utf8",
        },
      );
      expect(ran.status).toBe(1);
      expect(ran.stderr).toContain("Set UNBLOCK_HOME");
      expect(NodeFS.existsSync(NodePath.join(folder, ".un"))).toBe(false);
    }
  });

  it("refuses an empty UNBLOCK_HOME, which would make the current folder the home", () => {
    const folder = NodeFS.mkdtempSync(NodePath.join(SCRATCH, "empty-home-"));
    try {
      const ran = NodeChildProcess.spawnSync(process.execPath, [MAIN, "status"], {
        cwd: folder,
        env: { ...process.env, UNBLOCK_HOME: "", NODE_COMPILE_CACHE: undefined },
        encoding: "utf8",
      });

      expect({ code: ran.status, stderr: ran.stderr, left: NodeFS.readdirSync(folder) }).toEqual({
        code: 1,
        stderr: "UNBLOCK_HOME is set but empty. Give it a folder, or unset it to use ~/.un.\n",
        left: [],
      });
    } finally {
      NodeFS.rmSync(folder, { recursive: true, force: true });
    }
  });

  it("fails with the kernel's own startup error, and leaves nothing running", async () => {
    const home = newHome("broken");
    NodeFS.mkdirSync(NodePath.join(home, "identity"), { mode: 0o755 });
    NodeFS.chmodSync(NodePath.join(home, "identity"), 0o755);

    const started = await un(home, "serve", "--detach");
    const status = await un(home, "status");

    expect({ code: started.code, stdout: started.stdout, status: status.code }).toEqual({
      code: 1,
      stdout: "",
      status: 3,
    });
    expect(started.stderr).toMatch(
      /^The kernel didn't start: .*identity can be reached by other users .* Its log is .*kernel\.log\.\n$/,
    );
  });
});

const STUBBORN = NodePath.join(REPO, "apps/cli/test/fixtures/stubborn");

/** `home`'s kernel, started in the background with the stubborn extension active. */
const withStubborn = async (home: string) => {
  const root = NodePath.join(home, "spaces", "default", "extensions", "stubborn");
  NodeFS.cpSync(NodePath.join(STUBBORN, "src"), NodePath.join(root, "src"), { recursive: true });
  NodeFS.copyFileSync(
    NodePath.join(STUBBORN, "extension.json"),
    NodePath.join(root, "extension.json"),
  );
  await detach(home);
  await run(
    home,
    Effect.gen(function* () {
      const kernel = yield* KernelClient.KernelClient;
      yield* kernel["extension.watch"]().pipe(
        Stream.filter(
          (event) =>
            (event._tag === "Snapshot" &&
              event.extensions.some((each) => each.id === "stubborn" && each.state === "active")) ||
            (event._tag === "Updated" &&
              event.status.id === "stubborn" &&
              event.status.state === "active"),
        ),
        Stream.runHead,
      );
    }),
  );
  return root;
};

const heldPipes: Array<string> = [];

/**
 * A named pipe the stubborn program holds open for writing while it runs: `started` once it opened
 * it, `gone` once every process that held it is gone. The program writes its pid beside it.
 */
const heldPipe = (home: string) => {
  const fifo = NodePath.join(home, "held");
  NodeChildProcess.execFileSync("mkfifo", [fifo]);
  heldPipes.push(fifo);
  const reader = NodeFS.createReadStream(fifo);
  reader.resume();
  return {
    fifo,
    started: new Promise<void>((resolve) => reader.once("open", () => resolve())),
    gone: new Promise<void>((resolve) => reader.once("close", () => resolve())),
  };
};

/** Kills the group of each stubborn program a test left running, by the pid it wrote itself. */
const killHeldPrograms = () => {
  for (const fifo of heldPipes.splice(0)) {
    const pidFile = `${fifo}.pid`;
    if (!NodeFS.existsSync(pidFile)) continue;
    try {
      process.kill(-Number(NodeFS.readFileSync(pidFile, "utf8")), "SIGKILL");
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ESRCH")) throw error;
    }
  }
};

describe("a kernel whose extension started a program that ignores SIGTERM", () => {
  afterEach(async () => {
    killHeldPrograms();
    await stopAll();
  });

  it("kills the program of a command whose caller left", async () => {
    const home = newHome("stubborn-left");
    await withStubborn(home);
    const held = heldPipe(home);
    const hold = spawnUn(home, [
      "run",
      "stubborn.hold",
      "--input",
      JSON.stringify({ fifo: held.fifo, holder: "command" }),
    ]);
    const holdExited = new Promise((resolve) => hold.once("close", resolve));
    await held.started;
    process.kill(hold.pid!, "SIGTERM");
    await holdExited;

    await held.gone;
  });

  it("finishes unloading an extension whose scope holds the program, and kills it", async () => {
    const home = newHome("stubborn-unload");
    const root = await withStubborn(home);
    const held = heldPipe(home);
    const hold = await un(
      home,
      "run",
      "stubborn.hold",
      "--input",
      JSON.stringify({ fifo: held.fifo, holder: "extension" }),
    );
    await held.started;
    const log = await followLog(home);
    const slow = log.lineWith("Extension stubborn has been unloading for").then(() => "slow");
    const removed = run(
      home,
      Effect.gen(function* () {
        const kernel = yield* KernelClient.KernelClient;
        yield* kernel["extension.watch"]().pipe(
          Stream.tap((event) =>
            Effect.sync(() => {
              if (event._tag === "Snapshot") NodeFS.rmSync(root, { recursive: true });
            }),
          ),
          Stream.filter((event) => event._tag === "Removed" && event.id === "stubborn"),
          Stream.runHead,
        );
      }),
    ).then(() => "removed");
    const unload = await Promise.race([removed, slow]);
    await log.stop();

    expect(unload).toBe("removed");
    await held.gone;
    expect(hold.code, hold.stderr).toBe(0);
  });

  it("stops with exit 0 while a command waits on the program, and kills it", async () => {
    const home = newHome("stubborn-stop");
    await withStubborn(home);
    const held = heldPipe(home);
    const hold = spawnUn(home, [
      "run",
      "stubborn.hold",
      "--input",
      JSON.stringify({ fifo: held.fifo, holder: "command" }),
    ]);
    const holdExited = new Promise((resolve) => hold.once("close", resolve));
    await held.started;
    const stopped = await un(home, "stop");

    expect({ code: stopped.code, stderr: stopped.stderr }).toEqual({ code: 0, stderr: "" });
    await held.gone;
    await holdExited;
  });
});

describe("a kernel's log and who may stop it", () => {
  const SECRET = "vault-token-that-must-stay-out-of-logs";
  const GITHUB_TOKEN = "gho_savedGitHubTokenThatMustStayOutOfLogs";
  let a: string;
  let b: string;
  let code: string;
  let linkCode: string;
  let url: string;
  let github: Awaited<ReturnType<typeof makeFakeGitHub>>;
  let tokenSent: boolean;

  beforeAll(async () => {
    github = await makeFakeGitHub();
    github.account("donnes-personal", GITHUB_TOKEN);
    const pull = github.pull(github.repository("donnes-personal", "monodrive"), {
      title: "Sync faster",
      head: "faster",
      author: "donnes-personal",
    });
    a = newHome("a");
    b = newHome("b");
    writeExtension(
      a,
      "vault",
      `import { Extension, Setting } from "@unblock/sdk";
import * as Schema from "effect/Schema";

export default Extension.make({
  activate: Setting.declare(
    Setting.make("vault.account", {
      title: "Account",
      schema: Schema.Struct({ token: Schema.optional(Setting.Secret) }),
      default: {},
    }),
  ),
});
`,
      ["secrets"],
    );
    await detach(a, "--log-level", "debug");
    const listen = await un(
      a,
      "run",
      "settings.set",
      "--input",
      JSON.stringify({
        id: "machines.listen",
        value: { enabled: true, host: "127.0.0.1", port: 0 },
      }),
    );
    expect(listen.code, listen.stderr).toBe(0);
    const secret = await un(
      a,
      "run",
      "settings.set",
      "--input",
      JSON.stringify({ id: "vault.account", value: { token: SECRET } }),
    );
    expect(secret.code, secret.stderr).toBe(0);
    const saved = await un(
      a,
      "run",
      "settings.set",
      "--input",
      JSON.stringify({
        id: "source-control.token",
        value: { host: "github.com", login: "donnes-personal", token: GITHUB_TOKEN },
      }),
    );
    expect(saved.code, saved.stderr).toBe(0);
    const apiUrl = await un(
      a,
      "run",
      "settings.set",
      "--input",
      JSON.stringify({ id: "github.apiUrl", value: github.url }),
    );
    expect(apiUrl.code, apiUrl.stderr).toBe(0);
    const work = NodePath.join(a, "monodrive");
    NodeFS.mkdirSync(work);
    const git = (...args: ReadonlyArray<string>) =>
      NodeChildProcess.execFileSync("git", args, { cwd: work, stdio: "ignore" });
    git("init", "-b", "main");
    git("commit", "--allow-empty", "-m", "Start monodrive");
    git("remote", "add", "origin", "https://github.com/donnes-personal/monodrive.git");
    const read = await un(
      a,
      "run",
      "source-control.read",
      "--input",
      JSON.stringify({ folder: work, number: pull.number }),
    );
    expect(read.code, read.stderr).toBe(0);
    tokenSent = github.requests.some((request) => request.token === GITHUB_TOKEN);
    const pairing = await un(a, "pair", "--level", "full-access");
    const [first = "", , ready = ""] = pairing.stdout.trim().split("\n");
    code = first;
    url = ready.split(" ").at(-1) ?? "";
    const connected = await unWith(b, `${code}\n`, "connect", url, "--as", "a");
    expect(connected.code, connected.stderr).toBe(0);
    const remote = await un(b, "run", "--machine", "a", "themes.list");
    expect(remote.code, remote.stderr).toBe(0);
    await detach(b, "--log-level", "debug");
    const linking = await un(a, "pair", "--link", "--level", "read-only");
    linkCode = linking.stdout.split("\n")[0] ?? "";
    const linked = await unWith(b, `${linkCode}\n`, "link", url, "--as", "a");
    expect(linked.code, linked.stderr).toBe(0);
  });

  afterAll(async () => {
    await stopAll();
    await github.close();
  });

  it("follows commands, extensions and remote connections at debug, never with a secret, a pairing code or a link code", async () => {
    await Promise.all([
      waitLogLines(a, [
        ['message="Remote connection admitted"', "level=read-only"],
        ['message="Command ended"', "command=settings.set", "outcome=ok"],
        ['message="Command ended"', "command=themes.list", "device="],
        ['message="Extension loaded"', "extension=vault"],
        ['message="Remote connection admitted"', "level=full-access"],
        ['message="Remote connection ended"'],
      ]),
      waitLogLines(b, [['message="Command ended"', "command=machines.link", "outcome=ok"]]),
    ]);
    const log = NodeFS.readFileSync(NodePath.join(a, "logs", "kernel.log"), "utf8");
    const linkingLog = NodeFS.readFileSync(NodePath.join(b, "logs", "kernel.log"), "utf8");
    const lines = log.split("\n");
    const has = (...parts: ReadonlyArray<string>) =>
      lines.some((line) => parts.every((part) => line.includes(part)));

    expect({
      tokenSent,
      secret: log.includes(SECRET) || log.includes(GITHUB_TOKEN),
      code: log.includes(code),
      linkCode: log.includes(linkCode) || linkingLog.includes(linkCode),
      linked: has('message="Remote connection admitted"', "level=read-only"),
      settingsSet: has('message="Command ended"', "command=settings.set", "outcome=ok"),
      remoteCommand: has('message="Command ended"', "command=themes.list", "device="),
      vaultLoaded: has('message="Extension loaded"', "extension=vault"),
      admitted: has('message="Remote connection admitted"', "level=full-access"),
      ended: has('message="Remote connection ended"'),
    }).toEqual({
      tokenSent: true,
      secret: false,
      code: false,
      linkCode: false,
      linked: true,
      settingsSet: true,
      remoteCommand: true,
      vaultLoaded: true,
      admitted: true,
      ended: true,
    });
  });

  it("prints the log's last lines at a level, and follows it until Ctrl-C", async () => {
    const last = await un(a, "logs", "--lines", "2");
    const warnings = await un(a, "logs", "--level", "warn");

    const follow = spawnUn(a, ["logs", "--follow", "--lines", "1"]);
    const exited = new Promise<number | null>((resolve) => follow.once("close", resolve));
    const lines = NodeReadline.createInterface({ input: follow.stdout! });
    const following = new Promise<void>((resolve) => lines.once("line", () => resolve()));
    const followed = new Promise<string>((resolve) =>
      lines.on("line", (line) => {
        if (line.includes("command=machines.devices")) resolve(line);
      }),
    );
    await following;
    await un(a, "run", "machines.devices");
    const line = await followed;
    follow.kill("SIGINT");

    expect({
      last: last.stdout.trim().split("\n").length,
      warningsOnly: warnings.stdout
        .split("\n")
        .filter(Boolean)
        .every((each) => !/level=(INFO|DEBUG)/.test(each)),
      followed: line.includes('message="Command'),
      exited: await exited,
    }).toEqual({ last: 2, warningsOnly: true, followed: true, exited: 130 });
  });

  it("logs a local client that goes away mid-stream at debug, and keeps serving", async () => {
    const follow = spawnUn(a, ["logs", "--follow", "--lines", "1"]);
    const followLines = NodeReadline.createInterface({ input: follow.stdout! });
    const following = new Promise((resolve) => followLines.once("line", resolve));
    const followed = new Promise<string>((resolve) => {
      let tail = true;
      followLines.on("line", (line) => {
        if (tail) tail = false;
        else if (
          line.includes('message="Local connection ended" reason=') ||
          /level=ERROR/.test(line)
        )
          resolve(line);
      });
    });
    const followExited = new Promise((resolve) => follow.once("close", resolve));
    await following;
    const watch = spawnUn(a, ["watch", "machines.access"]);
    const watchExited = new Promise((resolve) => watch.once("close", resolve));
    await new Promise((resolve) =>
      NodeReadline.createInterface({ input: watch.stdout! }).once("line", resolve),
    );
    process.kill(watch.pid!, "SIGTERM");
    await watchExited;
    const line = await followed;
    follow.kill("SIGINT");
    await followExited;
    const after = await un(a, "run", "themes.list");
    const errors = (await un(a, "logs", "--level", "error")).stdout.split("\n").filter(Boolean);

    expect({ line: line.replace(/^.*level=(\w+).*$/, "$1"), errors, after: after.code }).toEqual({
      line: "DEBUG",
      errors: [],
      after: 0,
    });
  });

  it("lets only a person at full access on this machine stop the kernel: never a paired device, a thread's agent, an agent or a lower level", async () => {
    const local = await run(
      a,
      Effect.all({
        thread: stopAs({ who: "agent", level: "full-access", thread: "thread:t1" }),
        agent: stopAs({ who: "agent", level: "full-access" }),
        lower: stopAs({ who: "person", level: "auto" }),
      }),
    );
    const remote = await Effect.runPromise(
      Effect.gen(function* () {
        const machine = yield* KnownMachines.find(NodePath.join(b, "machines.json"), "a");
        const { client } = yield* Remote.connect({
          url,
          key: yield* Identity.load(NodePath.join(b, "identity", "client.key")),
          pin: { _tag: "Key", id: machine.id },
          open: { _tag: "Connect" },
        });
        const kernel = Context.get(client, KernelClient.KernelClient);
        const refused = yield* Effect.flip(kernel["kernel.stop"]({}));
        return refused._tag === "StopRefused" ? refused.message : refused._tag;
      }).pipe(Effect.scoped),
    );
    const mcp = await overMcp(a, async (request) => {
      const listed = (await request("tools/list")) as { tools: ReadonlyArray<{ name: string }> };
      const called = (await request("tools/call", { name: "kernel_stop", arguments: {} })) as
        | { isError?: boolean }
        | undefined;
      return {
        stopTools: listed.tools.filter((tool) => /stop/.test(tool.name)).map((tool) => tool.name),
        called: called?.isError === true ? "error" : called === undefined ? "refused" : "ran",
      };
    });
    const status = await un(a, "status", "--json");

    expect({ local, remote, stillRunning: status.code, mcp }).toEqual({
      local: {
        thread:
          "A thread's agent cannot stop the kernel it runs in; the person using Unblock does, with `un stop`.",
        agent: "Only a person can stop the kernel, not an agent; run `un stop`.",
        lower: "Stopping the kernel needs the full-access level; this caller has auto.",
      },
      remote:
        "A paired device cannot stop this machine's kernel; run `un stop` on the machine itself.",
      stillRunning: 0,
      mcp: { stopTools: [], called: "refused" },
    });
  });
});

describe("the kernel's socket", () => {
  it("stops answering before it closes a client's connection, so a client that saw its connection closed never finds the kernel still answering", async () => {
    const answeredAfterClose = await withShortFolder((folder) => {
      const path = NodePath.join(folder, "kernel.sock");
      return Effect.runPromise(
        Effect.gen(function* () {
          const server = yield* SocketServer.SocketServer;
          const reading = yield* Deferred.make<void>();
          const serving = yield* Effect.forkScoped(
            server.run((socket) =>
              Effect.scoped(
                Effect.gen(function* () {
                  const { pull } = yield* socket.reader;
                  yield* Deferred.succeed(reading, undefined);
                  while (true) yield* pull;
                }),
              ).pipe(Effect.ignore),
            ),
          );
          const afterClose = yield* Effect.forkScoped(
            Effect.callback<boolean>((resume) => {
              const connection = NodeNet.connect(path);
              connection.once("close", () => resume(isListening(path)));
              connection.once("error", () => undefined);
            }),
          );
          yield* Deferred.await(reading);
          yield* Fiber.interrupt(serving);
          return yield* Fiber.join(afterClose);
        }).pipe(Effect.provide(LocalSocketServer.make(path).layer), Effect.scoped),
      );
    });

    expect(answeredAfterClose).toBe(false);
  });
});

/**
 * A kernel at debug on a new home with the scripted agent and two threads in
 * a turn, the first one's agent connected over its MCP credential.
 */
const agentAtWork = async (name: string) => {
  const home = newHome(name);
  const scripted = NodePath.join(home, "spaces", "default", "extensions", "scripted");
  NodeFS.cpSync(NodePath.join(SCRIPTED, "src"), NodePath.join(scripted, "src"), {
    recursive: true,
  });
  NodeFS.copyFileSync(
    NodePath.join(SCRIPTED, "extension.json"),
    NodePath.join(scripted, "extension.json"),
  );
  const folder = repository(NodePath.join(home, "monodrive"));
  await detach(home, "--log-level", "debug");
  const { other, mcp } = await run(
    home,
    Effect.gen(function* () {
      const kernel = yield* KernelClient.KernelClient;
      yield* kernel["extension.watch"]().pipe(
        Stream.filter(
          (event) =>
            (event._tag === "Snapshot" &&
              event.extensions.some((each) => each.id === "scripted" && each.state === "active")) ||
            (event._tag === "Updated" &&
              event.status.id === "scripted" &&
              event.status.state === "active"),
        ),
        Stream.runHead,
      );
      const working = Effect.gen(function* () {
        const { threadId } = (yield* kernel["command.invoke"]({
          id: "threads.create",
          input: {
            folder,
            modelSelection: { instanceId: "scripted", model: "scripted-model" },
            accessMode: "full-access",
            workspace: { type: "folder" },
          },
        })) as { threadId: string };
        yield* kernel["command.invoke"]({
          id: "threads.send",
          input: { threadId, text: "Plan the release" },
        });
        const turn = (yield* kernel["command.invoke"]({
          id: "scripted.next-turn",
          input: { threadId },
        })) as { mcp?: { url: string; authorization: string } };
        return { threadId, url: turn.mcp?.url ?? "", authorization: turn.mcp?.authorization ?? "" };
      });
      const first = yield* working;
      const second = yield* working;
      return { other: second.threadId, mcp: first };
    }),
  );
  return { home, other, agent: await connect(mcp.url, mcp.authorization) };
};

const waitLogLines = async (home: string, expected: ReadonlyArray<ReadonlyArray<string>>) => {
  const follow = spawnUn(home, ["logs", "--follow", "--lines", "10000"]);
  const exited = new Promise((resolve) => follow.once("close", resolve));
  const lines = NodeReadline.createInterface({ input: follow.stdout! });
  const remaining = new Set(expected.map((_, index) => index));
  try {
    await new Promise<void>((resolve, reject) => {
      lines.on("line", (line) => {
        for (const index of remaining) {
          if (expected[index]!.every((part) => line.includes(part))) remaining.delete(index);
        }
        if (remaining.size === 0) resolve();
      });
      follow.once("close", () => {
        if (remaining.size > 0) {
          reject(new Error("Log follower closed before expected lines appeared."));
        }
      });
    });
  } finally {
    follow.kill("SIGINT");
    await exited;
  }
};

/** Follows `home`'s kernel log from now, resolving each wait with the first new line that has every part. */
const followLog = async (home: string) => {
  const follow = spawnUn(home, ["logs", "--follow", "--lines", "1"]);
  const exited = new Promise((resolve) => follow.once("close", resolve));
  const lines = NodeReadline.createInterface({ input: follow.stdout! });
  const following = new Promise((resolve) => lines.once("line", resolve));
  await following;
  return {
    lineWith: (...parts: ReadonlyArray<string>) =>
      new Promise<string>((resolve) =>
        lines.on("line", (line) => {
          if (parts.every((part) => line.includes(part))) resolve(line);
        }),
      ),
    stop: async () => {
      follow.kill("SIGINT");
      await exited;
    },
  };
};

describe("un status with threads at work", () => {
  afterEach(stopAll);

  it("counts the threads with a run in progress", async () => {
    const { home } = await agentAtWork("status-threads");
    const status = await un(home, "status", "--json");

    expect((JSON.parse(status.stdout) as { threads: unknown }).threads).toEqual({
      runsInProgress: 2,
      waitingForInput: 0,
      steps: 0,
    });
  });
});

describe("a kernel stopping with an agent's request in flight", () => {
  afterEach(stopAll);

  it("interrupts a thread's agent's MCP request at once, instead of running on while the HTTP server waits for it", async () => {
    const { home, other, agent } = await agentAtWork("agent-request");
    const log = await followLog(home);
    const waitStarted = log.lineWith('message="Command started" command=threads.wait caller=agent');
    const waitEnded = log.lineWith('message="Command ended" command=threads.wait caller=agent');
    const waiting = agent
      .call("threads_wait", { threadId: other, timeoutSeconds: 300 })
      .catch(() => null);
    await waitStarted;
    const stopped = await un(home, "stop");
    const ended = await waitEnded;
    await Promise.all([log.stop(), waiting]);

    expect({
      stopped: stopped.code,
      outcome: /outcome=(\w+)/.exec(ended)?.[1],
      ranOnForTheGrace: Number(/durationMs=(\d+)/.exec(ended)?.[1]) >= HTTP_GRACE_MS,
    }).toEqual({ stopped: 0, outcome: "interrupted", ranOnForTheGrace: false });
  });
});

describe("a kernel stopping while a client holds a connection", () => {
  afterEach(stopAll);

  it("exits once stopped while a local client that stopped reading has an answer waiting", async () => {
    const home = newHome("unread");
    writeExtension(
      home,
      "flood",
      `import { Command, Extension } from "@unblock/sdk";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

const Flood = Command.make("flood.answer", {
  title: "Flood",
  access: "read",
  expose: ["cli"],
  input: Schema.Struct({}),
  output: Schema.String,
});

export default Extension.make({
  activate: Command.handle(Flood, () => Effect.succeed("x".repeat(16 * 1024 * 1024))),
});
`,
    );
    const kernel = await attached(home);
    const client = NodeNet.connect(socketPaths(home).socket);
    client.on("error", () => undefined);
    const answering = new Promise<void>((resolve) =>
      client.once("data", () => {
        client.pause();
        resolve();
      }),
    );
    client.write(
      `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "command.invoke", params: { id: "flood.answer", input: {} } })}\n`,
    );
    await answering;
    const stopped = await un(home, "stop");

    expect({ stopped: stopped.code, exited: await kernel.exited }).toEqual({
      stopped: 0,
      exited: 0,
    });
  });

  it("exits once stopped while an HTTP client sends each next request as soon as it is answered, always one request still arriving", async () => {
    const home = newHome("arriving");
    writeExtension(
      home,
      "address",
      `import { Command, Credentials, Extension } from "@unblock/sdk";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

const Address = Command.make("address.mcp", {
  title: "Address",
  access: "read",
  expose: ["cli"],
  input: Schema.Struct({}),
  output: Schema.String,
});

export default Extension.make({
  activate: Effect.gen(function* () {
    const credentials = yield* Credentials.Credentials;
    const { url } = yield* credentials.issue({ who: "agent", level: "read-only" });
    yield* Command.handle(Address, () => Effect.succeed(url));
  }),
});
`,
      ["credentials"],
    );
    const kernel = await attached(home);
    const url = new URL(JSON.parse((await un(home, "run", "address.mcp")).stdout) as string);
    const client = NodeNet.connect(Number(url.port), url.hostname);
    client.on("error", () => undefined);
    const request = `POST /mcp HTTP/1.1\r\nHost: ${url.host}\r\nContent-Type: application/json\r\nContent-Length: 2\r\n\r\n{`;
    let tail = "";
    const answered = new Promise((resolve) =>
      client.on("data", (chunk: Buffer) => {
        const text = tail + chunk.toString("latin1");
        tail = text.slice(-8);
        for (let answers = text.split("HTTP/1.1 ").length - 1; answers > 0; answers -= 1) {
          client.write(`}${request}`);
        }
        resolve(undefined);
      }),
    );
    client.write(request);
    await answered;
    const stopped = await un(home, "stop");

    expect({ stopped: stopped.code, exited: await kernel.exited }).toEqual({
      stopped: 0,
      exited: 0,
    });
  });
});
