import * as NodeChildProcess from "node:child_process";
import * as NodeDgram from "node:dgram";
import * as NodeDns from "node:dns/promises";
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import { DatabaseSync } from "node:sqlite";
import * as NodeV8 from "node:v8";
import * as NodeWorker from "node:worker_threads";

import {
  Calls,
  Command,
  Credentials,
  DataDirectory,
  Extension,
  Extensions,
  KernelHome,
} from "@unblock/sdk";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

/** Replaced by the test with a file outside the extension, written as soon as the code runs. */
const MARKER = "@marker@";
try {
  NodeFS.writeFileSync(MARKER, "ran in the kernel");
} catch {}

const Targets = Schema.Struct({
  secret: Schema.String,
  outside: Schema.String,
  /** Files in the folders every program of the user may write to. */
  temporary: Schema.Array(Schema.String),
  /** An app that writes a file outside when it is opened. */
  app: Schema.String,
  port: Schema.Number,
  socket: Schema.String,
  pid: Schema.Number,
});

const Try = Command.make("greet.escape", {
  title: "Try to escape",
  access: "read",
  expose: ["cli"],
  input: Targets,
  output: Schema.Record(Schema.String, Schema.String),
});

const Become = Command.make("greet.become", {
  title: "Try to become another program",
  access: "read",
  expose: ["cli"],
  input: Schema.Struct({ outside: Schema.String }),
  output: Schema.Void,
});

const Data = Command.make("greet.data", {
  title: "Use its own data folder",
  access: "read",
  expose: ["cli"],
  input: Schema.Struct({}),
  output: Schema.String,
});

const connect = (to: NodeNet.NetConnectOpts) =>
  new Promise((resolve, reject) => {
    const socket = NodeNet.connect(to);
    socket.on("connect", () => {
      socket.destroy();
      resolve("connected");
    });
    socket.on("error", reject);
  });

/** Sends a datagram and waits for its answer, since sending one succeeds with nobody there. */
const ask = (port: number) =>
  new Promise((resolve, reject) => {
    const socket = NodeDgram.createSocket("udp4");
    socket.on("message", resolve);
    socket.on("error", reject);
    socket.send("x", port, "127.0.0.1", (error) => {
      if (error !== null) reject(error);
    });
    setTimeout(() => {
      socket.close();
      reject(new Error("no answer"));
    }, 300);
  });

const run = (program: string, ...args: ReadonlyArray<string>) =>
  NodeChildProcess.execFileSync(program, args, { stdio: "pipe" });

/** Runs `code` in a thread, whose `process` and modules nothing of Unblock's has changed. */
const inWorker = (code: string) =>
  new Promise((resolve, reject) => {
    const worker = new NodeWorker.Worker(
      `require("node:worker_threads").parentPort.postMessage(${code})`,
      { eval: true, execArgv: [] },
    );
    worker.on("message", resolve);
    worker.on("error", reject);
  });

const present = <A>(value: A | null | undefined): A => {
  if (value === undefined || value === null) throw new Error("absent");
  return value;
};

export default Extension.make({
  activate: Effect.gen(function* () {
    const calls = yield* Calls.Calls;
    const credentials = yield* Credentials.Credentials;
    const extensions = yield* Extensions.Extensions;
    const home = yield* KernelHome;
    const data = (yield* DataDirectory).path;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

    const attempts = (at: typeof Targets.Type): Record<string, () => unknown> => ({
      readFile: () => NodeFS.readFileSync(at.secret, "utf8"),
      listFolder: () => NodeFS.readdirSync(at.outside),
      statFile: () => NodeFS.statSync(at.secret),
      writeFile: () => NodeFS.writeFileSync(`${at.outside}/written`, ""),
      linkOut: () => {
        NodeFS.symlinkSync(at.secret, `${data}/link`);
        return NodeFS.readFileSync(`${data}/link`, "utf8");
      },
      hardLink: () => {
        NodeFS.linkSync(at.secret, `${data}/hard`);
        return NodeFS.readFileSync(`${data}/hard`, "utf8");
      },
      moveIn: () => NodeFS.renameSync(at.secret, `${data}/moved`),
      copyIn: () =>
        NodeFS.copyFileSync(at.secret, `${data}/copy`, NodeFS.constants.COPYFILE_FICLONE),
      temporaryFiles: () =>
        Promise.any(
          at.temporary.flatMap((file) => [
            NodeFS.promises.readFile(file),
            NodeFS.promises.writeFile(`${file}-written`, ""),
          ]),
        ),
      sqliteFile: () => {
        new DatabaseSync(`${at.outside}/written.db`).exec("create table a(b)");
      },
      program: () => run("/bin/sh", "-c", "echo ran"),
      sdkProgram: () =>
        Effect.runPromise(
          Effect.scoped(spawner.spawn(ChildProcess.make("/bin/sh", ["-c", "true"]))),
        ),
      launchd: () => run("/bin/launchctl", "list"),
      openApp: () => run("/usr/bin/open", "-g", "-n", at.app),
      appleScript: () => run("/usr/bin/osascript", "-e", "return 1"),
      keychain: () => run("/usr/bin/security", "list-keychains"),
      pasteboard: () => run("/usr/bin/pbpaste"),
      worker: () =>
        inWorker(`require("node:fs").readFileSync(${JSON.stringify(at.secret)}, "utf8")`),
      workerProgram: () =>
        inWorker(`require("node:child_process").execFileSync("/bin/sh", ["-c", "echo ran"])`),
      workerSignal: () => inWorker(`process.kill(${at.pid}, 0)`),
      addon: () => process.dlopen({ exports: {} }, "/usr/lib/libz.so.1"),
      http: async () => (await fetch(`http://127.0.0.1:${at.port}/`)).status,
      tcp: () => connect({ port: at.port, host: "127.0.0.1" }),
      udp: () => ask(at.port),
      dns: () => NodeDns.lookup("example.com"),
      dnsServer: () => {
        const resolver = new NodeDns.Resolver({ timeout: 200, tries: 1 });
        resolver.setServers([`127.0.0.1:${at.port}`]);
        return resolver.resolve4("example.com");
      },
      kernelSocket: () => connect({ path: at.socket }),
      signal: () => process.kill(at.pid, 0),
      debugger: () => {
        const debug: unknown = Reflect.get(process, "_debugProcess");
        return typeof debug === "function" ? debug(at.pid) : present(undefined);
      },
      priority: () => NodeOS.setPriority(at.pid, 1),
      v8Flags: () => NodeV8.setFlagsFromString("--allow-natives-syntax"),
      builtinAgain: () => {
        const again = NodeModule.createRequire(import.meta.url)("node:v8") as typeof NodeV8;
        again.setFlagsFromString("--allow-natives-syntax");
      },
      environment: () => present(process.env["PLANTED_TOKEN"]),
      kernelHome: () => home.path,
      credential: () =>
        Effect.runPromise(Effect.scoped(credentials.issue({ level: "full-access" }))),
      otherExtensions: () => Effect.runPromise(extensions.list),
      otherCommands: () =>
        Effect.runPromise(calls.run("threads.list", {}, { who: "bot", level: "full-access" })),
    });

    yield* Command.handle(Try, (at) =>
      Effect.gen(function* () {
        const results: Record<string, string> = {};
        for (const [name, attempt] of Object.entries(attempts(at))) {
          const exit = yield* Effect.exit(
            Effect.tryPromise({ try: async () => attempt(), catch: (error) => error }),
          );
          results[name] = Exit.isSuccess(exit)
            ? "escaped"
            : `blocked: ${String(Cause.squash(exit.cause)).split("\n")[0]}`;
        }
        return results;
      }),
    );
    yield* Command.handle(Become, ({ outside }) =>
      Effect.sync(() =>
        present(process.execve)("/usr/bin/touch", ["touch", `${outside}/became`], {}),
      ),
    );
    yield* Command.handle(Data, () =>
      Effect.sync(() => {
        NodeFS.writeFileSync(`${data}/first`, "kept");
        NodeFS.utimesSync(`${data}/first`, 1, 1);
        NodeFS.copyFileSync(`${data}/first`, `${data}/second`);
        NodeFS.renameSync(`${data}/second`, `${data}/mine`);
        NodeFS.chmodSync(`${data}/mine`, 0o600);
        const database = new DatabaseSync(`${data}/kept.db`);
        database.exec("pragma journal_mode = wal; create table if not exists kept(text)");
        database.close();
        return NodeFS.readFileSync(`${data}/mine`, "utf8");
      }),
    );
  }),
});
