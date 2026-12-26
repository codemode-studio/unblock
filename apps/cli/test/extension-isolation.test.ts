import * as NodeChildProcess from "node:child_process";
import * as NodeDgram from "node:dgram";
import { once } from "node:events";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import * as KernelClient from "@unblock/client";
import type { ExtensionStatus } from "@unblock/contracts/extension";
import { MachineId } from "@unblock/contracts/machine";
import type { LinksFile } from "@unblock/contracts/link";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { describe, expect, it } from "vite-plus/test";

import {
  active,
  gone,
  onSocket,
  simpleExtension,
  SLOW,
  startSpace,
  stopSpace,
  waitForExtension,
} from "./extension-cli.ts";
import { fakeGitServer, git, publish } from "./fake-git-server.ts";
import { invoke, why } from "./scripted-kernel.ts";
import { withShortFolder } from "./short-folder.ts";

const URL_OF_GREET = "https://git.example.test/donnes/greet.git";
const fixture = (name: string) =>
  NodeFS.readFileSync(
    NodeURL.fileURLToPath(new URL(`./fixtures/${name}/index.ts`, import.meta.url)),
    "utf8",
  );
const FEWER_LOCKS = new URL("./fixtures/fewer-locks.mjs", import.meta.url).href;
const files = (code: string, manifest: object = {}) => ({
  "src/index.ts": code,
  "extension.json": JSON.stringify({ name: "Greet", version: "0.1.0", ...manifest }),
});

const HAS_BUBBLEWRAP = (process.env["PATH"] ?? "")
  .split(NodePath.delimiter)
  .some((folder) => NodeFS.existsSync(NodePath.join(folder, "bwrap")));
/** Whether this machine can start an extension with only one of the locks. */
const SYSTEM_HOLDS = process.platform === "darwin" || HAS_BUBBLEWRAP;
const NODE_HOLDS =
  process.versions.node.localeCompare("26.15.1", undefined, { numeric: true }) >= 0;

interface Added {
  readonly runtime: string;
  readonly home: string;
  readonly env: Readonly<Record<string, string>>;
  readonly kernel: { readonly pid: number; readonly socket: string };
  readonly folder: string;
  readonly upstream: string;
}

/** Runs `effect` with greet added from its repository and still off. */
const withGreet = (
  first: (runtime: string) => Readonly<Record<string, string>>,
  effect: (
    added: Added,
  ) => Effect.Effect<unknown, unknown, KernelClient.KernelClient | Scope.Scope>,
  {
    prepare = () => {},
    without,
  }: {
    readonly prepare?: (bin: string) => void;
    /** What the extension starts without: one lock, to test the other alone, or rules macOS accepts. */
    readonly without?: "node" | "system" | "valid rules" | undefined;
  } = {},
) =>
  withShortFolder(async (runtime) => {
    const home = NodePath.join(runtime, "home");
    const upstream = NodePath.join(runtime, "upstream");
    publish(upstream, first(runtime));
    const { bin } = fakeGitServer(runtime, { [URL_OF_GREET]: upstream });
    prepare(bin);
    const env = {
      XDG_RUNTIME_DIR: runtime,
      PATH: `${bin}:${process.env["PATH"]}`,
      PLANTED_TOKEN: "planted",
      ...(without === undefined
        ? {}
        : { NODE_OPTIONS: `--import=${FEWER_LOCKS}`, UNBLOCK_TEST_WITHOUT: without }),
    };
    try {
      const kernel = await startSpace(home, env);
      const folder = NodePath.join(home, "spaces", "default", "extensions", "greet");
      await onSocket(
        kernel.socket,
        Effect.gen(function* () {
          yield* invoke("settings.set", { id: "extensions.autoUpdate", value: false });
          yield* invoke("extensions.import", { source: URL_OF_GREET });
          yield* effect({ runtime, home, env, kernel, folder, upstream });
        }),
      );
    } finally {
      await stopSpace(home, env);
      expect(processesOf(runtime)).toEqual([]);
    }
  });

/** The processes extensions of the kernel in `runtime` run in. */
const processesOf = (runtime: string) =>
  NodeChildProcess.execFileSync("ps", ["-axww", "-o", "args="], { encoding: "utf8" })
    .split("\n")
    .filter((line) => line.includes("isolated/child.ts") && line.includes(runtime));

const enable = (enabled = true) =>
  invoke<ExtensionStatus>("extensions.setEnabled", { id: "greet", enabled });
const hello = (name: string) =>
  invoke<{ said: string; notes: number; who: string; isolated: boolean }>("greet.hello", { name });
const relay = (command: string, input: object, how: { forged?: true; watch?: true } = {}) =>
  invoke<string>("greet.relay", { command, input, ...how });
const misbehave = (how: string) => invoke("greet.misbehave", { how });
const generation = (at: number) => waitForExtension((all) => all.get("greet")?.generation === at);
const failsWith = (text: string) =>
  waitForExtension((all) => all.get("greet")?.error?.includes(text) === true);

/** An app that writes a file in `outside` when it is opened. */
const writeApp = (app: string, outside: string) => {
  const programs = NodePath.join(app, "Contents", "MacOS");
  NodeFS.mkdirSync(programs, { recursive: true });
  NodeFS.writeFileSync(
    NodePath.join(app, "Contents", "Info.plist"),
    `<plist version="1.0"><dict><key>CFBundleExecutable</key><string>run</string><key>CFBundleIdentifier</key><string>test.unblock.escape</string></dict></plist>`,
  );
  NodeFS.writeFileSync(
    NodePath.join(programs, "run"),
    `#!/bin/sh\ntouch '${NodePath.join(outside, "opened")}'\n`,
    { mode: 0o700 },
  );
};

/** Leaves a file in each folder where programs keep temporary ones. */
const temporaryFiles = Effect.acquireRelease(
  Effect.sync(() =>
    ["/tmp", NodeOS.tmpdir()].map((folder) => {
      const file = NodePath.join(folder, `un-theirs-${process.pid}`);
      NodeFS.writeFileSync(file, "theirs");
      return file;
    }),
  ),
  (left) => Effect.sync(() => left.forEach((file) => NodeFS.rmSync(file, { force: true }))),
);

/** Listens on one port for HTTP and for datagrams, which it answers and keeps. */
const listening = Effect.acquireRelease(
  Effect.promise(async () => {
    const web = NodeHttp.createServer((_, response) => response.end("ok"));
    web.listen(0, "127.0.0.1");
    await once(web, "listening");
    const { port } = web.address() as NodeNet.AddressInfo;
    const datagrams: Array<string> = [];
    const socket = NodeDgram.createSocket("udp4", (message, from) => {
      datagrams.push(String(message));
      socket.send("ok", from.port, from.address);
    });
    socket.bind(port, "127.0.0.1");
    await once(socket, "listening");
    return { port, datagrams, web, socket };
  }),
  ({ web, socket }) =>
    Effect.sync(() => {
      socket.close();
      web.close();
      web.closeAllConnections();
    }),
);

/** Lets the extension try every way out it knows, and expects none to work. */
const tryToEscape = ({ runtime, kernel }: Added) =>
  Effect.gen(function* () {
    const outside = NodePath.join(runtime, "outside");
    const app = NodePath.join(runtime, "Escape.app");
    writeApp(app, outside);
    const { port, datagrams } = yield* listening;
    yield* enable();
    const attempts = yield* invoke<Record<string, string>>("greet.escape", {
      secret: NodePath.join(outside, "secret"),
      outside,
      temporary: yield* temporaryFiles,
      app,
      port,
      socket: kernel.socket,
      pid: kernel.pid,
    });
    expect(Object.keys(attempts)).toHaveLength(37);
    expect(Object.entries(attempts).filter(([, how]) => how === "escaped")).toEqual([]);
    expect(yield* invoke("greet.data", {})).toBe("kept");
    yield* Effect.ignore(invoke("greet.become", { outside }));
    expect(NodeFS.readdirSync(outside)).toEqual(["secret"]);
    expect(datagrams).toEqual([]);
  });

const escapes = (runtime: string) => {
  NodeFS.mkdirSync(NodePath.join(runtime, "outside"));
  NodeFS.writeFileSync(NodePath.join(runtime, "outside", "secret"), "secret");
  return files(fixture("escapes").replace("@marker@", NodePath.join(runtime, "outside", "marker")));
};

describe("an extension added from Git", () => {
  it(
    "reaches nothing but its own data folder, when it runs and while an update of it is checked",
    SLOW,
    () =>
      withGreet(escapes, (added) =>
        Effect.gen(function* () {
          yield* tryToEscape(added);
          publish(added.upstream, { "extension.json": '{"name":"Greet","version":"0.2.0"}' });
          expect(yield* invoke("extensions.update", { id: "greet" })).toMatchObject({
            change: { title: "Update greet to 0.2.0" },
          });
          expect(NodeFS.readdirSync(NodePath.join(added.runtime, "outside"))).toEqual(["secret"]);
        }),
      ),
  );

  it.runIf(NODE_HOLDS)("reaches nothing with only Node to stop it", SLOW, () =>
    withGreet(escapes, tryToEscape, { without: "system" }),
  );

  it.runIf(SYSTEM_HOLDS)("reaches nothing with only the system’s sandbox to stop it", SLOW, () =>
    withGreet(escapes, tryToEscape, { without: "node" }),
  );

  it(
    "uses the SDK through the kernel, keeps its last good version, and stays apart after a removal is undone",
    SLOW,
    () =>
      withGreet(
        () => files(fixture("isolated")),
        ({ runtime, folder }) =>
          Effect.gen(function* () {
            const client = yield* KernelClient.KernelClient;
            yield* enable();
            expect(yield* hello("ana")).toEqual({
              said: "ana",
              notes: 1,
              who: "person",
              isolated: true,
            });
            yield* invoke("settings.set", { id: "greet.loud", value: true });
            expect((yield* hello("bob")).said).toBe("BOB");
            expect(yield* why(invoke("settings.set", { id: "greet.loud", value: 3 }))).toContain(
              "greet.loud is invalid",
            );
            const large = { id: "greet.slow", value: "x".repeat(65_536) };
            expect(yield* why(invoke("settings.set", large))).toContain("over 64 KB");
            expect(yield* why(invoke("greet.misbehave", { how: "hoard" }))).toContain("over 1 MB");
            expect(yield* why(invoke("greet.hello", {}))).toContain('at ["name"]');
            const [snapshot] = yield* client["stream.subscribe"]({
              id: "greet.notes",
              input: {},
            }).pipe(Stream.take(1), Stream.runCollect);
            expect(snapshot?.item).toMatchObject({
              _tag: "Snapshot",
              documents: [{ id: "ana" }, { id: "bob" }],
            });

            const entry = NodePath.join(folder, "src", "index.ts");
            const good = NodeFS.readFileSync(entry, "utf8");
            NodeFS.writeFileSync(entry, "throw new Error('half written');");
            yield* failsWith("half written");
            expect((yield* hello("cleo")).notes).toBe(3);
            NodeFS.writeFileSync(entry, `${good}\n`);
            yield* waitForExtension((all) => {
              const greet = all.get("greet");
              return greet?.state === "active" && greet.error === undefined;
            });

            const removed = yield* invoke<{ id: string }>("extensions.remove", { id: "greet" });
            yield* gone("greet");
            const commands = yield* client["command.list"]({});
            expect(commands.filter(({ id }) => id.startsWith("greet."))).toEqual([]);
            expect(processesOf(runtime)).toEqual([]);
            yield* invoke("extensions.undo", { change: removed.id });
            yield* active("greet");
            expect(yield* hello("dan")).toMatchObject({ notes: 4, isolated: true });
          }),
      ),
  );

  it(
    "says what it can’t have: a point that takes code, a capability, a link out of its folder",
    SLOW,
    () =>
      withGreet(
        () => files(simpleExtension("greet", "one")),
        ({ folder }) =>
          Effect.gen(function* () {
            yield* enable();
            const entry = NodePath.join(folder, "src", "index.ts");
            const manifest = NodePath.join(folder, "extension.json");
            NodeFS.writeFileSync(
              entry,
              `import { Extension, ExtensionPoint } from "@unblock/sdk";
import { point } from "@unblock/extension-threads/provider";
export default Extension.make({ activate: ExtensionPoint.contribute(point, { descriptor: { id: "greet" }, implementation: {} } as never) });`,
            );
            yield* failsWith("threads/provider");
            const [listed] = (yield* invoke<ReadonlyArray<ExtensionStatus>>(
              "extensions.list",
              {},
            )).filter(({ id }) => id === "greet");
            expect(listed?.error).toContain("clone its repository and add the folder");
            NodeFS.writeFileSync(entry, simpleExtension("greet", "two"));
            NodeFS.writeFileSync(
              manifest,
              JSON.stringify({ name: "Greet", version: "0.1.0", capabilities: ["credentials"] }),
            );
            yield* failsWith("credentials capability");
            NodeFS.writeFileSync(manifest, JSON.stringify({ name: "Greet", version: "0.1.0" }));
            NodeFS.symlinkSync("/etc", NodePath.join(folder, "etc"));
            yield* failsWith("etc is a link");
            expect(yield* invoke("greet.ping", {})).toBe("one");
          }),
      ),
  );

  it("only reads through other extensions, and for a caller it was given", SLOW, () =>
    withGreet(
      () => files(fixture("isolated"), { capabilities: ["commands"] }),
      ({ runtime }) =>
        Effect.gen(function* () {
          yield* enable();
          expect(yield* relay("projects.list", {})).toContain("[");
          const created = NodePath.join(runtime, "created");
          expect(yield* why(relay("projects.add", { path: created }))).toContain(
            "only reads through other extensions",
          );
          expect(yield* why(relay("projects.list", {}, { forged: true }))).toContain(
            "did not ask it",
          );
        }),
    ),
  );

  it("reaches no linked machine, whichever command it goes through", SLOW, async () => {
    let dials = 0;
    const machine = NodeNet.createServer((socket) => {
      dials += 1;
      socket.destroy();
    });
    machine.listen(0, "127.0.0.1");
    await once(machine, "listening");
    const { port } = machine.address() as NodeNet.AddressInfo;
    const now = Date.now();
    const links: LinksFile = {
      version: 1,
      links: [
        {
          name: "studio",
          machine: Schema.decodeSync(MachineId)(`ed25519:${"B".repeat(43)}`),
          label: "studio",
          level: "full-access",
          addresses: [{ url: `ws://127.0.0.1:${port}/ws`, route: "direct", order: 0 }],
          linkedAt: now,
          linkedBy: { who: "person" },
          lastReachedAt: now,
        },
      ],
    };
    const place = {
      folder: null,
      modelSelection: { instanceId: "scripted", model: "scripted-model" },
    };
    try {
      await withGreet(
        () => files(fixture("isolated"), { capabilities: ["commands"] }),
        ({ runtime }) =>
          Effect.gen(function* () {
            yield* enable();
            yield* active("scripted");
            const folder = NodePath.join(runtime, "greeted");
            NodeFS.mkdirSync(folder);
            git(folder, "init", "-q");
            git(folder, "commit", "-q", "--allow-empty", "-m", "start");
            git(folder, "remote", "add", "origin", URL_OF_GREET);
            const { threadId } = yield* invoke<{ threadId: string }>("threads.create", {
              ...place,
              folder,
              accessMode: "full-access",
              workspace: { type: "folder" },
            });
            expect(yield* relay("machines.linked", {}, { watch: true })).toContain("studio");
            const call = { machine: "studio", command: "machines.status" };
            const watch = { machine: "studio", stream: "machines.linked" };
            const said = [
              yield* why(relay("machines.call", call)),
              yield* why(relay("machines.watch", watch, { watch: true })),
              yield* why(relay("machines.nearby", {})),
              yield* relay("threads.handoffOptions", { threadId, machine: "studio" }),
            ];
            for (const each of said) expect(each).toContain("added from Git can't reach other");
            expect(yield* relay("threads.placeOptions", place)).not.toContain("studio");
            expect(dials).toBe(0);
            yield* invoke("threads.placeOptions", place);
            expect(dials).toBeGreaterThan(0);
          }),
        {
          prepare: (bin) => {
            const home = NodePath.join(NodePath.dirname(bin), "home");
            const scripted = NodeURL.fileURLToPath(new URL("./fixtures/scripted", import.meta.url));
            NodeFS.cpSync(scripted, NodePath.join(home, "spaces/default/extensions/scripted"), {
              recursive: true,
            });
            const access = NodePath.join(home, "access");
            NodeFS.mkdirSync(access, { recursive: true, mode: 0o700 });
            NodeFS.writeFileSync(NodePath.join(access, "links.json"), JSON.stringify(links), {
              mode: 0o600,
            });
          },
        },
      );
    } finally {
      machine.close();
    }
  });

  it("comes back after a crash, until it crashes too often, and goes with its kernel", SLOW, () =>
    withGreet(
      () => files(fixture("isolated")),
      ({ runtime, kernel, folder, home, env }) =>
        Effect.gen(function* () {
          yield* enable();
          NodeFS.rmSync(NodePath.join(folder, "src"), { recursive: true });
          yield* failsWith("index.ts");
          expect(yield* why(misbehave("exit"))).toContain("exited with code 3");
          yield* generation(2);
          expect((yield* hello("ana")).isolated).toBe(true);
          expect(yield* why(misbehave("garble"))).toContain("can’t read");
          yield* generation(3);
          expect(yield* why(misbehave("flood"))).toContain("over 4 MB");
          yield* generation(4);
          yield* Effect.forkChild(
            Effect.ignore(invoke("settings.set", { id: "greet.slow", value: "forever" })),
          );
          yield* failsWith("stopped 4 times in 10 minutes. It took too long to check its settings");
          yield* invoke("settings.set", { id: "extensions.autoUpdate", value: true });
          expect(processesOf(runtime)).toEqual([]);

          NodeFS.mkdirSync(NodePath.join(folder, "src"));
          NodeFS.writeFileSync(NodePath.join(folder, "src", "index.ts"), fixture("isolated"));
          yield* active("greet");
          yield* Effect.forkChild(Effect.ignore(misbehave("hang")));
          yield* invoke("extensions.list", {});
          expect(processesOf(runtime)).not.toEqual([]);
          process.kill(kernel.pid, "SIGKILL");
          yield* Effect.promise(async () => {
            for (let tries = 0; tries < 100 && processesOf(runtime).length > 0; tries++) {
              await new Promise((resolve) => setTimeout(resolve, 50));
            }
          });
          expect(processesOf(runtime)).toEqual([]);

          const { socket } = yield* Effect.promise(() => startSpace(home, env));
          yield* Effect.promise(() =>
            onSocket(socket, Effect.andThen(active("greet"), hello("bob"))),
          ).pipe(Effect.map((answer) => expect(answer.isolated).toBe(true)));
        }),
    ),
  );

  it("does not run at all when its sandbox can’t start", SLOW, () =>
    withGreet(
      (runtime) => files(fixture("escapes").replace("@marker@", NodePath.join(runtime, "marker"))),
      ({ runtime }) =>
        Effect.gen(function* () {
          expect(yield* why(enable())).toMatch(
            /Its sandbox could not start: (?:bwrap: no namespaces|sandbox-exec: )/,
          );
          expect(NodeFS.existsSync(NodePath.join(runtime, "marker"))).toBe(false);
        }),
      {
        without: process.platform === "darwin" ? "valid rules" : undefined,
        prepare: (bin) =>
          NodeFS.writeFileSync(
            NodePath.join(bin, "bwrap"),
            "#!/bin/sh\necho 'bwrap: no namespaces' >&2\nexit 1\n",
            { mode: 0o700 },
          ),
      },
    ),
  );
});
