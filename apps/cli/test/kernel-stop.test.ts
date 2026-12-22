import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodePath from "node:path";
import * as NodeReadline from "node:readline";

import * as KernelClient from "@unblock/client";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { socketPaths } from "../src/paths.ts";
import { connect } from "./http-mcp.ts";
import { repository } from "./scripted-kernel.ts";
import {
  REPO,
  newHome,
  spawnUn,
  un,
  stopAll,
  detach,
  attached,
  writeExtension,
  run,
} from "./lifecycle-kernel.ts";

const SCRIPTED = NodePath.join(REPO, "apps/cli/test/fixtures/scripted");

/** How long `NodeHttpServer` lets requests in flight run on once it is asked to close, unless told not to. */
const HTTP_GRACE_MS = 20_000;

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
