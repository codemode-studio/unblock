import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodePath from "node:path";
import * as NodeReadline from "node:readline";
import * as NodeURL from "node:url";

import * as KernelClient from "@unblock/client";
import type { Caller } from "@unblock/contracts/caller";
import { CREDENTIAL_HEADER } from "@unblock/contracts/kernel";
import type { ExtensionStatus } from "@unblock/contracts/extension";
import { pairingLink } from "@unblock/contracts/machine";
import type { SettingsUiSnapshot } from "@unblock/contracts/setting";
import * as NodeSocket from "@effect/platform-node/NodeSocket";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";

import * as Identity from "../src/identity.ts";
import { socketPaths } from "../src/paths.ts";
import * as Remote from "../src/remote.ts";
import "./fake-claude.ts";
import "./fake-codex.ts";
import "./fake-tailscale.ts";
import { connect } from "./http-mcp.ts";
import { forwarding } from "./relay.ts";
import { steadyPort } from "./steady-port.ts";
import { runOptions } from "./test-signal.ts";

const REPO = NodeURL.fileURLToPath(new URL("../../../", import.meta.url));
const MAIN = NodePath.join(REPO, "apps/cli/src/main.ts");
const SCRATCH = NodePath.join(REPO, ".scratch", "tmp");
const SCRIPTED = NodeURL.fileURLToPath(new URL("./fixtures/scripted", import.meta.url));
const SLOW = { timeout: 120_000 };

const children: Array<NodeChildProcess.ChildProcess> = [];
const homes: Array<string> = [];

afterAll(async () => {
  await Promise.all(
    children.splice(0).map((child) => {
      if (child.exitCode !== null || child.signalCode !== null) return undefined;
      const exited = new Promise((resolve) => child.once("exit", resolve));
      child.kill();
      return exited;
    }),
  );
  for (const home of homes.splice(0)) NodeFS.rmSync(home, { recursive: true, force: true });
});

const newHome = (name: string) => {
  NodeFS.mkdirSync(SCRATCH, { recursive: true });
  const home = NodeFS.mkdtempSync(NodePath.join(SCRATCH, `links-${name}-`));
  homes.push(home);
  return home;
};

const invoke = <A>(id: string, input: unknown = {}) =>
  Effect.gen(function* () {
    const client = yield* KernelClient.KernelClient;
    // The command's output Schema decided this shape on the kernel's side.
    return (yield* client["command.invoke"]({ id, input })) as A;
  });

const why = <A, E extends { readonly message: string }, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.map(Effect.flip(effect), (error) => error.message);

const active = (ids: ReadonlyArray<string>) =>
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
      Stream.filter((all) => ids.every((id) => all.get(id)?.state === "active")),
      Stream.runHead,
    );
  });

const NOTES = `import { Command, Extension } from "@unblock/sdk";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

const Write = Command.make("notes.write", {
  title: "Write a note",
  access: "write",
  expose: ["cli", "agent"],
  input: Schema.Struct({ text: Schema.String }),
  output: Schema.Struct({}),
});

export default Extension.make({ activate: Command.handle(Write, () => Effect.succeed({})) });
`;

/** The scripted agent, and `notes`: a space extension whose write command doesn't accept links. */
const installExtensions = (home: string) => {
  const notes = NodePath.join(home, "spaces", "default", "extensions", "notes");
  NodeFS.mkdirSync(NodePath.join(notes, "src"), { recursive: true });
  NodeFS.writeFileSync(NodePath.join(notes, "src", "index.ts"), NOTES);
  NodeFS.writeFileSync(
    NodePath.join(notes, "extension.json"),
    JSON.stringify({ name: "Notes", version: "0.1.0" }),
  );

  const target = NodePath.join(home, "spaces", "default", "extensions", "scripted");
  NodeFS.cpSync(NodePath.join(SCRIPTED, "src"), NodePath.join(target, "src"), { recursive: true });
  NodeFS.copyFileSync(
    NodePath.join(SCRIPTED, "extension.json"),
    NodePath.join(target, "extension.json"),
  );
};

/**
 * A kernel on a new home named `name`, logging at debug, with the scripted
 * agent, listening on 127.0.0.1 at `port` and calling itself `name`. With
 * `home`, it runs again there with the settings that home has.
 */
const startKernel = async (
  name: string,
  { home = newHome(name), port = 0 }: { readonly home?: string; readonly port?: number } = {},
) => {
  const again = NodeFS.existsSync(NodePath.join(home, "project"));
  if (!again) installExtensions(home);
  const child = NodeChildProcess.spawn(process.execPath, [MAIN, "serve", "--log-level", "debug"], {
    env: { ...process.env, UNBLOCK_HOME: home },
    stdio: ["ignore", "pipe", "inherit"],
  });
  children.push(child);
  const log: Array<string> = [];
  const waiters = new Set<(line: string) => void>();
  const lines = NodeReadline.createInterface({ input: child.stdout! });
  lines.on("line", (line) => {
    log.push(line);
    for (const waiter of waiters) waiter(line);
  });
  await new Promise<void>((resolve, reject) => {
    lines.on("line", (line) => {
      if (line.includes("Kernel listening")) resolve();
    });
    child.once("exit", (code) => reject(new Error(`The kernel exited with code ${code}.`)));
  });
  const run = <A, E>(effect: Effect.Effect<A, E, KernelClient.KernelClient | Scope.Scope>) =>
    Effect.runPromise(
      effect.pipe(
        Effect.provide(
          KernelClient.layerLocalSocket.pipe(
            Layer.provide(NodeSocket.layerNet({ path: socketPaths(home).socket })),
          ),
        ),
        Effect.scoped,
      ),
      runOptions(),
    );
  /** The next line the kernel logs that holds every one of `parts`. */
  const logged = (...parts: ReadonlyArray<string>) =>
    new Promise<string>((resolve) => {
      const waiter = (line: string) => {
        if (!parts.every((part) => line.includes(part))) return;
        waiters.delete(waiter);
        resolve(line);
      };
      waiters.add(waiter);
    });
  const url = await run(
    Effect.gen(function* () {
      yield* active(["threads", "scripted", "machines", "notes"]);
      if (!again) {
        yield* invoke("settings.set", { id: "machines.name", value: name });
        yield* invoke("settings.set", {
          id: "machines.listen",
          value: { enabled: true, host: "127.0.0.1", port },
        });
      }
      const { listen } = yield* invoke<{ listen: { url?: string } }>("machines.status");
      return listen.url ?? "";
    }),
  );
  const { machine } = await run(invoke<{ machine: string }>("machines.status"));
  const folder = NodePath.join(home, "project");
  NodeFS.mkdirSync(folder, { recursive: true });
  return { name, home, url, machine, folder, process: child, log, logged, run };
};

const rawRedeem = (target: Kernel, code: string, kind?: "client" | "link") =>
  Effect.runPromise(
    Effect.gen(function* () {
      const key = yield* Effect.orDie(
        Identity.load(
          NodePath.join(target.home, "raw-guard", `${Math.random().toString(36).slice(2)}.key`),
        ),
      );
      return yield* Remote.connect({
        url: target.url,
        key,
        pin: { _tag: "Key", id: target.machine },
        open: {
          _tag: "Redeem",
          code,
          name: "probe",
          ...(kind === undefined ? {} : { kind }),
        },
      }).pipe(
        Effect.map((connected) => connected.accepted.kind ?? "client"),
        Effect.catchTag("RemoteRefused", (refused) => Effect.succeed(refused.reason)),
        Effect.scoped,
      );
    }).pipe(Effect.orDie),
  );

type Kernel = Awaited<ReturnType<typeof startKernel>>;

interface Ran {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

/** Runs `un` on `home` to its end, with `input` on its stdin when given. */
const un = (home: string, args: ReadonlyArray<string>, input?: string) =>
  new Promise<Ran>((resolve) => {
    const child = NodeChildProcess.spawn(process.execPath, [MAIN, ...args], {
      env: {
        ...process.env,
        UNBLOCK_HOME: home,
        UNBLOCK_MACHINE: "",
        UNBLOCK_PAIRING_CODE: "",
        UNBLOCK_LOG_LEVEL: "",
      },
      stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
    });
    if (input !== undefined) child.stdin!.end(input);
    let stdout = "";
    let stderr = "";
    child.stdout!.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
    child.stderr!.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
    child.once("close", (code) => resolve({ code, stdout, stderr }));
  });

/** `un run` on `home`, its output parsed. */
const unRun = async <A>(home: string, id: string, input: unknown = {}) => {
  const ran = await un(home, ["run", id, "--input", JSON.stringify(input)]);
  if (ran.code !== 0) throw new Error(`un run ${id} failed: ${ran.stderr}`);
  return JSON.parse(ran.stdout) as A;
};

/** A link code from `un pair --link` on `to`. */
const linkCode = async (to: Kernel, level: string) => {
  const pairing = await un(to.home, ["pair", "--link", "--level", level]);
  expect(pairing.code, pairing.stderr).toBe(0);
  return { code: pairing.stdout.split("\n")[0] ?? "", pairing };
};

/** Links `from` to `to` at `level` as a person would, with `un pair --link` and `un link`. */
const link = async (from: Kernel, to: Kernel, level: string, name = to.name) => {
  const { code } = await linkCode(to, level);
  const linked = await un(from.home, ["link", to.url, "--as", name], `${code}\n`);
  expect(linked.code, linked.stderr).toBe(0);
  return linked;
};

const ensureLink = async (from: Kernel, to: Kernel, level: string, name = to.name) => {
  const { links } = await unRun<{
    links: ReadonlyArray<{ name: string; level: string; ended?: unknown }>;
  }>(from.home, "machines.links");
  const current = links.find((each) => each.name === name);
  if (current !== undefined && current.level === level && current.ended === undefined) return;
  await link(from, to, level, name);
};

const gitIn = (cwd: string, ...args: Array<string>) =>
  NodeChildProcess.execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

/** A Git repository with one commit at `<home>/repos/<name>`. */
const repository = (kernel: Kernel, name: string) => {
  const repo = NodePath.join(kernel.home, "repos", name);
  NodeFS.mkdirSync(repo, { recursive: true });
  gitIn(repo, "init", "-q");
  NodeFS.writeFileSync(NodePath.join(repo, "README.md"), "# readme\n");
  gitIn(repo, "add", ".");
  gitIn(repo, "commit", "-q", "-m", "first");
  return repo;
};

const allowRepos = (kernel: Kernel) =>
  kernel.run(
    invoke("settings.set", {
      id: "threads.linkFolders",
      value: [NodePath.join(kernel.home, "repos")],
    }),
  );

const scripted = { instanceId: "scripted", model: "scripted-model" };

interface Turn {
  readonly turn: number;
  readonly text: string;
  readonly runId: string;
  readonly mcp?: { readonly url: string; readonly authorization: string };
}

const nextTurn = (threadId: string) => invoke<Turn>("scripted.next-turn", { threadId });
const complete = (turn: number) => invoke("scripted.complete", { turn });

/** Runs `command` on the machine linked as `machine`, from this machine's local person. */
const call = <A>(machine: string, command: string, input: object = {}) =>
  Effect.map(
    invoke<{ output: A }>("machines.call", { machine, command, input }),
    ({ output }) => output,
  );

/** A thread on `kernel` at `accessMode` with a turn in progress, and an MCP session as its agent. */
const agentOn = (kernel: Kernel, accessMode: string) =>
  kernel.run(
    Effect.gen(function* () {
      const { threadId } = yield* invoke<{ threadId: string }>("threads.create", {
        folder: kernel.folder,
        modelSelection: scripted,
        accessMode,
      });
      yield* invoke("threads.send", { threadId, text: "Go" });
      const turn = yield* nextTurn(threadId);
      const agent = yield* Effect.promise(() =>
        connect(turn.mcp?.url ?? "", turn.mcp?.authorization ?? ""),
      );
      return { threadId, turn: turn.turn, agent };
    }),
  );

const fenced = (id: string, from: string) =>
  `${id} isn't open to work that came from ${from} through a link below full access. Its owner can run it on the machine this ran on.`;
const admitted = (kernel: Kernel) =>
  kernel.log.filter((line) => line.includes('message="Remote connection admitted"')).length;
const commandsRun = (kernel: Kernel) =>
  kernel.log.filter((line) => line.includes('message="Command started"')).length;

/** The protocol client of a new device, or a new link, paired with `kernel` at `level`. */
const pairedClient = (kernel: Kernel, kind: "client" | "link", level: string) =>
  Effect.gen(function* () {
    const { code } = yield* invoke<{ code: string }>("machines.pair", { kind, level });
    const key = yield* Effect.orDie(
      Identity.load(NodePath.join(kernel.home, "readers", `${kind}-${level}.key`)),
    );
    const reached = yield* Effect.orDie(
      Remote.connect({
        url: kernel.url,
        key,
        pin: { _tag: "Code", fingerprint: code.split("-")[1] ?? "" },
        open: { _tag: "Redeem", code, name: `reader-${kind}` },
      }),
    );
    return Context.get(reached.client, KernelClient.KernelClient);
  });

/** What `machines.links` on `kernel` shows a new client device, or a new full-access link, paired there. */
const linksSeenBy = (kernel: Kernel, kind: "client" | "link") =>
  kernel.run(
    Effect.gen(function* () {
      const remote = yield* pairedClient(
        kernel,
        kind,
        kind === "link" ? "full-access" : "read-only",
      );
      // machines.links declares this output's Schema on the kernel's side.
      return (yield* remote["command.invoke"]({ id: "machines.links", input: {} })) as {
        links: ReadonlyArray<object>;
      };
    }),
  );

const refusal = (stream: Stream.Stream<unknown, { readonly message: string }>) =>
  stream.pipe(Stream.runDrain, Effect.flip, Effect.map(String));

describe("links between kernels", () => {
  let a: Kernel;
  let b: Kernel;
  let c: Kernel;

  beforeAll(async () => {
    [a, b, c] = await Promise.all([
      startKernel("fsearch"),
      startKernel("bot-box"),
      startKernel("monodrive"),
    ]);
    await allowRepos(b);
  }, 120_000);

  it(
    "links by a code that only a person enters, and runs a thread on the other machine through it",
    SLOW,
    async () => {
      const repo = repository(b, "linked");
      await allowRepos(b);
      const noLevel = await un(b.home, ["pair", "--link"]);
      const atAuto = await un(b.home, ["pair", "--link", "--level", "auto"]);
      const { code, pairing } = await linkCode(b, "auto-accept-edits");
      const onCommandLine = await un(a.home, ["link", b.url, code]);
      const linked = await un(a.home, ["link", b.url, "--as", "bot-box"], `${code}\n`);

      const there = await b.run(
        invoke<{ devices: ReadonlyArray<{ id: string; name: string; kind?: string }> }>(
          "machines.devices",
        ),
      );
      const listed = await unRun<{
        links: ReadonlyArray<{ name: string; machine: string; label: string; level: string }>;
      }>(a.home, "machines.links");
      const links = await un(a.home, ["links"]);
      const callThere = (command: string, input: object) =>
        unRun<{ machine: string; output: Record<string, unknown> }>(a.home, "machines.call", {
          machine: "bot-box",
          command,
          input,
        });
      const created = await callThere("threads.create", {
        folder: repo,
        modelSelection: scripted,
        accessMode: "auto-accept-edits",
      });
      const threadId = String(created.output.threadId);
      await callThere("threads.send", { threadId, text: "Index the files" });
      const turn = await b.run(nextTurn(threadId));
      await b.run(complete(turn.turn));
      const waited = await callThere("threads.wait", { threadId, timeoutSeconds: 60 });
      const origin = await b.run(
        Effect.map(
          invoke<{ projection: { thread: { linkOrigin?: { sessionId: string } } } }>(
            "threads.get",
            { threadId },
          ),
          (got) => got.projection.thread.linkOrigin?.sessionId,
        ),
      );
      const status = JSON.parse((await un(a.home, ["status", "--json"])).stdout) as {
        machines: { links: unknown };
      };

      expect({
        noLevel: [noLevel.code, noLevel.stderr],
        atAuto: [atAuto.code, atAuto.stdout, atAuto.stderr],
        pairing: pairing.stdout.split("\n").slice(1),
        onCommandLine: [onCommandLine.code, onCommandLine.stderr],
        linked: linked.stdout,
        there: there.devices.map(({ id, name, kind }) => ({ id, name, kind })),
        listed: listed.links.map(({ name, machine, label, level }) => ({
          name,
          machine,
          label,
          level,
        })),
        links: links.stdout.startsWith("  bot-box  "),
        created: created.machine,
        waited: waited.output.status,
        noted: turn.text.startsWith("[Unblock: this message came through Unblock's tools"),
        origin,
        status: status.machines.links,
      }).toEqual({
        noLevel: [
          1,
          "Say what the other machine's agents may do here with --level, such as un pair --link --level auto-accept-edits.\n",
        ],
        atAuto: [
          1,
          "",
          "machines.pair failed: A link is at most auto-accept-edits, or full-access. Until agents run isolated, a link at auto could run shell commands here without anyone approving them.\n",
        ],
        pairing: [
          `On the other machine: un link ${b.url}`,
          "Its agents will run commands here at up to auto-accept-edits, on threads it starts in folders listed in threads.linkFolders.",
          "Below full access, a person here approves each shell command those agents run.",
          "Or run `un link -` there and paste this link:",
          pairingLink([b.url], code),
          "",
        ],
        onCommandLine: [1, `\nERROR\n  Unexpected positional argument: "${code}"\n`],
        linked:
          "Linked to bot-box at auto-accept-edits.\nEvery agent on this machine can now run commands on bot-box, up to the lower of its own level and auto-accept-edits.\n",
        there: [{ id: a.machine, name: "fsearch", kind: "link" }],
        listed: [
          { name: "bot-box", machine: b.machine, label: "bot-box", level: "auto-accept-edits" },
        ],
        links: true,
        created: b.machine,
        waited: "completed",
        noted: true,
        origin: a.machine,
        status: { count: 1, expired: 0 },
      });
    },
  );

  it(
    "shows a paired device and a linked machine only each link's name, label, level and whether it ended",
    SLOW,
    async () => {
      await ensureLink(a, b, "auto-accept-edits");
      const byDevice = await linksSeenBy(a, "client");
      const byLink = await linksSeenBy(a, "link");
      const summary = {
        name: "bot-box",
        label: "bot-box",
        level: "auto-accept-edits",
        ended: false,
      };

      expect({ byDevice: byDevice.links, byLink: byLink.links }).toEqual({
        byDevice: expect.arrayContaining([summary]),
        byLink: expect.arrayContaining([summary]),
      });
      for (const each of [...byDevice.links, ...byLink.links]) {
        expect(Object.keys(each).toSorted()).toEqual(["ended", "label", "level", "name"]);
      }
    },
  );

  it(
    "lets a thread's agent start a thread on a linked machine over MCP and wait for it",
    SLOW,
    async () => {
      await ensureLink(a, b, "auto-accept-edits");
      const repo = repository(b, "delegated");
      const here = await agentOn(a, "full-access");
      const tool = async <A>(command: string, input: object) => {
        const answer = await here.agent.call("machines_call", {
          machine: "bot-box",
          command,
          input,
        });
        if (answer.isError === true) throw new Error(answer.text);
        return (JSON.parse(answer.text) as { output: A }).output;
      };
      const { threadId } = await tool<{ threadId: string }>("threads.create", {
        folder: repo,
        modelSelection: scripted,
        accessMode: "auto-accept-edits",
      });
      await tool("threads.send", { threadId, text: "Fix the parser" });
      const turn = await b.run(nextTurn(threadId));
      await b.run(complete(turn.turn));
      const waited = await tool<{ status: string }>("threads.wait", {
        threadId,
        timeoutSeconds: 60,
      });
      await a.run(complete(here.turn));

      expect(waited.status).toBe("completed");
    },
  );

  it(
    "keeps a thread's agent below full access off a linked machine the person reaches",
    SLOW,
    async () => {
      const { pairing } = await linkCode(c, "full-access");
      const code = pairing.stdout.split("\n")[0] ?? "";
      await un(a.home, ["link", c.url, "--as", "monodrive"], `${code}\n`);
      const { threadId: person } = await c.run(
        invoke<{ threadId: string }>("threads.create", {
          folder: c.folder,
          modelSelection: scripted,
          accessMode: "full-access",
        }),
      );
      const read = await a.run(
        call<{ thread: { threadId: string } }>("monodrive", "threads.read", { threadId: person }),
      );
      const here = await agentOn(a, "auto");
      const byAgent = await here.agent.call("machines_call", {
        machine: "monodrive",
        command: "threads.read",
        input: { threadId: person },
      });
      await a.run(complete(here.turn));
      const listed = await unRun<{ links: ReadonlyArray<{ name: string; label: string }> }>(
        a.home,
        "machines.links",
      );

      expect({
        pairing: pairing.stdout.split("\n").slice(1),
        read: read.thread.threadId,
        byAgent,
        label: listed.links.find((each) => each.name === "monodrive")?.label,
      }).toEqual({
        pairing: [
          `On the other machine: un link ${c.url}`,
          "Its agents will run commands here at up to full-access, in any folder.",
          "At full-access those agents run shell commands here without asking, and a shell reaches Unblock and its home folder as you:",
          "link at full-access only a machine you trust as you trust this one.",
          "Or run `un link -` there and paste this link:",
          pairingLink([c.url], pairing.stdout.split("\n")[0] ?? ""),
          "",
        ],
        read: person,
        byAgent: {
          text: "machines.call failed: Only full-access work reaches other machines. Ask the user to switch this thread, or the bot, automation or workflow behind it, to full access.",
          isError: true,
        },
        label: "monodrive",
      });
    },
  );

  it(
    "shows a waiting request's phrase and address to the machine's own person, not to a full-access link",
    SLOW,
    async () => {
      await ensureLink(a, c, "full-access");
      const asking = NodeChildProcess.spawn(
        process.execPath,
        [MAIN, "connect", c.url, "--request", "--name", "vorea"],
        {
          env: {
            ...process.env,
            UNBLOCK_HOME: newHome("asking"),
            UNBLOCK_MACHINE: "",
            UNBLOCK_PAIRING_CODE: "",
            UNBLOCK_LOG_LEVEL: "",
          },
          stdio: ["ignore", "ignore", "pipe"],
        },
      );
      try {
        const shown = await new Promise<string>((resolve) =>
          NodeReadline.createInterface({ input: asking.stderr }).once("line", resolve),
        );
        type Listed = { readonly requests: ReadonlyArray<{ readonly phrase?: string }> };
        const local = await c.run(invoke<Listed>("machines.devices"));
        const linked = await a.run(call<Listed>("monodrive", "machines.devices"));

        expect({
          local: local.requests.map(({ phrase }) => phrase),
          linked: linked.requests.map((request) => Object.keys(request).toSorted()),
        }).toEqual({
          local: [shown.split(": ")[1]],
          linked: [["device", "expiresAt", "id", "name", "route"]],
        });
      } finally {
        asking.kill();
      }
    },
  );

  it(
    "holds a thread's agent to a thread's limits on the machine it calls through a full-access link",
    SLOW,
    async () => {
      await ensureLink(a, c, "full-access");
      const id = "settings.updateTrack";
      const here = await agentOn(a, "full-access");
      const agentUi = await here.agent.call("machines_call", {
        machine: "monodrive",
        command: "settings.ui",
        input: {},
      });
      const byAgent = await here.agent.call("machines_call", {
        machine: "monodrive",
        command: "settings.set",
        input: { id, value: "nightly" },
      });
      await a.run(complete(here.turn));
      const afterAgent = await c.run(invoke<{ value: string }>("settings.get", { id }));
      let byPerson: { value: string };
      try {
        byPerson = await a.run(
          call<{ value: string }>("monodrive", "settings.set", { id, value: "nightly" }),
        );
      } finally {
        await c.run(invoke("settings.reset", { id }));
      }

      expect(agentUi).toMatchObject({
        isError: true,
        text: expect.stringContaining("settings.ui is not available to agents"),
      });
      const layout = await a.run(call<SettingsUiSnapshot>("monodrive", "settings.ui"));
      expect(layout.pages.some((page) => page.id === "providers")).toBe(true);
      expect({ byAgent, afterAgent: afterAgent.value, byPerson: byPerson.value }).toEqual({
        byAgent: {
          text: "machines.call failed: settings.set failed on monodrive: A thread's agent can read settings but not change them. Ask the person to change it in Settings or with `un run`.",
          isError: true,
        },
        afterAgent: "stable",
        byPerson: "nightly",
      });
    },
  );

  it(
    "never chains: work through a link and a paired device can't call a machine linked to the one they reach",
    SLOW,
    async () => {
      await ensureLink(a, b, "auto-accept-edits");
      await ensureLink(a, c, "full-access");
      const repo = repository(b, "chained");
      const linked = c.logged('message="Remote connection admitted"');
      await link(b, c, "auto-accept-edits");
      await linked;
      const device = newHome("device");
      const pairing = await un(b.home, ["pair", "--level", "full-access"]);
      await un(device, ["connect", b.url, "--as", "b"], `${pairing.stdout.split("\n")[0]}\n`);
      const onward = { machine: "monodrive", command: "threads.providers", input: {} };
      const calledDirectly = c.logged('message="Command started"', "command=machines.call");
      const throughFull = await a.run(why(call("monodrive", "machines.call", onward)));
      await calledDirectly;
      const before = commandsRun(c);
      const throughLimited = await a.run(why(call("bot-box", "machines.call", onward)));
      const { threadId } = await a.run(
        call<{ threadId: string }>("bot-box", "threads.create", {
          folder: repo,
          modelSelection: scripted,
          accessMode: "auto-accept-edits",
        }),
      );
      await a.run(call("bot-box", "threads.send", { threadId, text: "Ask monodrive" }));
      const turn = await b.run(nextTurn(threadId));
      const agent = await connect(turn.mcp?.url ?? "", turn.mcp?.authorization ?? "");
      const byAgent = await agent.call("machines_call", onward);
      await b.run(complete(turn.turn));
      const byDevice = await un(device, [
        "run",
        "--machine",
        "b",
        "machines.call",
        "--input",
        JSON.stringify(onward),
      ]);

      const reached = c.logged('message="Command started"', "command=threads.providers");
      await b.run(call("monodrive", "threads.providers"));
      await reached;

      expect({
        throughLimited,
        throughFull,
        byAgent,
        byDevice: [byDevice.code, byDevice.stderr],
        commands: commandsRun(c) - before,
      }).toEqual({
        throughLimited: `machines.call failed: bot-box refused machines.call: ${fenced("machines.call", "fsearch")}`,
        throughFull:
          "machines.call failed: machines.call failed on monodrive: Work that came through a link can't call another machine: links don't chain. Ask the user on the machine it came from to link it to that machine directly.",
        byAgent: {
          text: `machines.call isn't open to work that came from fsearch through a link below full access. Its owner can run it on the machine this ran on.`,
          isError: true,
        },
        byDevice: [
          1,
          "machines.call failed: A paired device can't call other machines through this one. Pair with that machine directly: `un connect <its address>`.\n",
        ],
        commands: 1,
      });
    },
  );

  it(
    "keeps codes to their kind, and lets no agent make a link code, link or unlink",
    SLOW,
    async () => {
      await ensureLink(a, b, "auto-accept-edits");
      await ensureLink(a, c, "full-access");
      const toConnect = (await linkCode(b, "read-only")).code;
      const intoConnect = await un(
        newHome("connecting"),
        ["connect", b.url, "--as", "b"],
        `${toConnect}\n`,
      );
      const clientCode = (await un(b.home, ["pair"])).stdout.split("\n")[0] ?? "";
      const intoLink = await un(a.home, ["link", b.url, "--as", "bot-box"], `${clientCode}\n`);

      const raw = (await linkCode(b, "read-only")).code;
      const opening = (code: string) =>
        Effect.gen(function* () {
          const key = yield* Effect.orDie(
            Identity.load(NodePath.join(b.home, "raw", `${code.slice(4, 12)}.key`)),
          );
          return yield* Remote.connect({
            url: b.url,
            key,
            pin: { _tag: "Key", id: b.machine },
            open: { _tag: "Redeem", code, name: "stranger" },
          }).pipe(
            Effect.map((connected) => connected.accepted.kind ?? "client"),
            Effect.catchTag("RemoteRefused", (refused) => Effect.succeed(refused.reason)),
            Effect.scoped,
          );
        });
      const kinds = await Effect.runPromise(
        Effect.gen(function* () {
          return {
            notConsumed: yield* opening(toConnect),
            asClient: yield* opening(raw.replace(/^ul1-/, "un1-")),
            thenAsLink: yield* opening(raw),
          };
        }).pipe(Effect.orDie),
      );

      const here = await agentOn(a, "full-access");
      const tools = await here.agent.tools();
      const agentLinkCode = await here.agent.call("machines_pair", {
        kind: "link",
        level: "read-only",
      });
      const checked = await here.agent.call("machines_links", { refresh: true });
      expect(checked.isError).toBe(true);
      const agentClientCode = await here.agent.call("machines_pair", { level: "full-access" });
      await a.run(complete(here.turn));
      const asAgent = newHome("as-agent");
      const paired = await un(
        asAgent,
        ["connect", a.url, "--as", "a"],
        `${(JSON.parse(agentClientCode.text) as { code: string }).code}\n`,
      );
      const agentDevice = await un(asAgent, [
        "run",
        "--machine",
        "a",
        "machines.unlink",
        "--input",
        JSON.stringify({ name: "bot-box" }),
      ]);
      const personDevice = newHome("person");
      const pairing = await un(a.home, ["pair", "--level", "full-access"]);
      await un(personDevice, ["connect", a.url, "--as", "a"], `${pairing.stdout.split("\n")[0]}\n`);
      const remotePerson = await un(personDevice, [
        "run",
        "--machine",
        "a",
        "machines.unlink",
        "--input",
        JSON.stringify({ name: "bot-box" }),
      ]);
      const stillLinked = await unRun<{ links: ReadonlyArray<{ name: string }> }>(
        a.home,
        "machines.links",
      );

      expect({
        intoConnect: [intoConnect.code, intoConnect.stderr],
        intoLink: [intoLink.code, intoLink.stderr],
        kinds,
        tools: tools.filter((name) => name === "machines_link" || name === "machines_unlink"),
        agentLinkCode,
        paired: paired.code,
        agentDevice: agentDevice.stderr,
        remotePerson: remotePerson.stderr,
        stillLinked: stillLinked.links.map((each) => each.name).toSorted(),
      }).toEqual({
        intoConnect: [
          1,
          "That's a link code. On the machine that should call this one, run `un link <address>`.\n",
        ],
        intoLink: [
          1,
          "That's a code for pairing a device only. On bot-box, make a code with `un pair --level <level>` (at auto-accept-edits or lower, or full-access).\n",
        ],
        kinds: { notConsumed: "link", asClient: "code-invalid", thenAsLink: "code-invalid" },
        tools: [],
        agentLinkCode: {
          text: "machines.pair failed: Making a link code needs a person at the machine this ran on, not an agent, a paired device or a linked machine. Ask its owner to run `un pair --link --level <level>` there.",
          isError: true,
        },
        paired: 0,
        agentDevice: "machines.unlink is not available to agents.\n",
        remotePerson:
          "machines.unlink failed: Unlinking needs a person at the machine this ran on, not an agent, a paired device or a linked machine. Ask its owner to run `un unlink <name>` there.\n",
        stillLinked: ["bot-box", "monodrive"],
      });
    },
  );

  it(
    "talks to the machine it dialed even where a client for this machine's own kernel was built",
    SLOW,
    async () => {
      const answered = await b.run(
        Effect.gen(function* () {
          const { code } = yield* invoke<{ code: string }>("machines.pair", {
            kind: "link",
            level: "auto-accept-edits",
          });
          const key = yield* Effect.orDie(Identity.load(NodePath.join(b.home, "vorea.key")));
          const linked = yield* Effect.orDie(
            Remote.connect({
              url: b.url,
              key,
              pin: { _tag: "Code", fingerprint: code.split("-")[1] ?? "" },
              open: { _tag: "Redeem", code, name: "vorea" },
            }),
          );
          const remote = Context.get(linked.client, KernelClient.KernelClient);
          return yield* why(remote["command.invoke"]({ id: "machines.status", input: {} }));
        }),
      );

      expect(answered).toBe(fenced("machines.status", "vorea"));
    },
  );

  it(
    "links another machine with a shared invite from un pair --level, consumes it atomically across client and link, and keeps link fences and ceilings without escalation",
    SLOW,
    async () => {
      await allowRepos(b);
      const repo = repository(b, "shared-invite");
      const invite = await un(b.home, ["pair", "--level", "auto-accept-edits"]);
      const code = invite.stdout.split("\n")[0] ?? "";
      expect(invite.code, invite.stderr).toBe(0);
      expect(code).toMatch(/^ui1-/);

      const linked = await un(a.home, ["link", b.url, "--as", "bot-box"], `${code}\n`);
      const replayAsClient = await un(
        newHome("replay-client"),
        ["connect", b.url, "--as", "b"],
        `${code}\n`,
      );

      const inviteForClient = await un(b.home, ["pair", "--level", "auto-accept-edits"]);
      const clientFirstCode = inviteForClient.stdout.split("\n")[0] ?? "";
      const clientFirst = await un(
        newHome("client-first"),
        ["connect", b.url, "--as", "b"],
        `${clientFirstCode}\n`,
      );
      const replayAsLink = await un(
        a.home,
        ["link", b.url, "--as", "bot-box"],
        `${clientFirstCode}\n`,
      );

      const created = await unRun<{ machine: string; output: { threadId: string } }>(
        a.home,
        "machines.call",
        {
          machine: "bot-box",
          command: "threads.create",
          input: { folder: repo, modelSelection: scripted, accessMode: "auto-accept-edits" },
        },
      );
      const fencedStatus = await a.run(why(call("bot-box", "machines.status")));

      const roInvite = await un(b.home, ["pair", "--level", "read-only"]);
      const roCode = roInvite.stdout.split("\n")[0] ?? "";
      const roLinked = await un(a.home, ["link", b.url, "--as", "bot-box"], `${roCode}\n`);
      const roListed = await a.run(
        call<{ threads: ReadonlyArray<unknown> }>("bot-box", "threads.list"),
      );
      const roCreate = await a.run(
        why(
          call("bot-box", "threads.create", {
            folder: repo,
            modelSelection: scripted,
            accessMode: "approval-required",
          }),
        ),
      );

      const fullInvite = await un(c.home, ["pair", "--level", "full-access"]);
      const fullCode = fullInvite.stdout.split("\n")[0] ?? "";
      const fullLinked = await un(a.home, ["link", c.url, "--as", "monodrive"], `${fullCode}\n`);
      const noChain = await a.run(
        why(
          call("monodrive", "machines.call", {
            machine: "bot-box",
            command: "threads.list",
            input: {},
          }),
        ),
      );

      expect({
        linked: linked.code,
        replayAsClient: [replayAsClient.code, replayAsClient.stderr],
        clientFirst: clientFirst.code,
        replayAsLink: [replayAsLink.code, replayAsLink.stderr],
        created: [created.machine, typeof created.output.threadId],
        fencedStatus,
        roLinked: roLinked.code,
        roListed: Array.isArray(roListed.threads),
        roCreate,
        fullLinked: fullLinked.code,
        noChain,
      }).toEqual({
        linked: 0,
        replayAsClient: [
          1,
          "This pairing code isn't valid. Make a new one with `un pair` on the machine.\n",
        ],
        clientFirst: 0,
        replayAsLink: [
          1,
          "machines.link failed: Nothing was sent to bot-box: This pairing code isn't valid. Make a new one with `un pair` on the machine.\n",
        ],
        created: [b.machine, "string"],
        fencedStatus: `machines.call failed: bot-box refused machines.status: ${fenced("machines.status", "fsearch")}`,
        roLinked: 0,
        roListed: true,
        roCreate:
          "machines.call failed: bot-box refused threads.create: threads.create needs the auto-accept-edits level; this caller has read-only.",
        fullLinked: 0,
        noChain:
          "machines.call failed: machines.call failed on monodrive: Work that came through a link can't call another machine: links don't chain. Ask the user on the machine it came from to link it to that machine directly.",
      });
    },
  );

  it(
    "refuses link redemption for default, auto, agent-issued, remote-device-issued and client-only codes, and refuses prefix swaps or cross-kind raw redeems",
    SLOW,
    async () => {
      const defaultCode = (await un(b.home, ["pair"])).stdout.split("\n")[0] ?? "";
      const autoCode = (await un(b.home, ["pair", "--level", "auto"])).stdout.split("\n")[0] ?? "";
      const explicitClient = (
        await b.run(
          invoke<{ code: string }>("machines.pair", { level: "full-access", kind: "client" }),
        )
      ).code;
      const legacyLink = (await linkCode(b, "read-only")).code;
      const sharedToSwap =
        (await un(b.home, ["pair", "--level", "read-only"])).stdout.split("\n")[0] ?? "";

      const here = await agentOn(b, "full-access");
      const agentIssued = JSON.parse(
        (await here.agent.call("machines_pair", { level: "full-access" })).text,
      ) as { code: string; kinds?: ReadonlyArray<string> };
      const agentForSwap = JSON.parse(
        (await here.agent.call("machines_pair", { level: "full-access" })).text,
      ) as { code: string };
      await b.run(complete(here.turn));

      const remoteHome = newHome("remote-issuer");
      const fullForRemote =
        (await un(b.home, ["pair", "--level", "full-access"])).stdout.split("\n")[0] ?? "";
      await un(remoteHome, ["connect", b.url, "--as", "b"], `${fullForRemote}\n`);
      const remoteIssued = JSON.parse(
        (
          await un(remoteHome, [
            "run",
            "--machine",
            "b",
            "machines.pair",
            "--input",
            '{"level":"full-access"}',
          ])
        ).stdout,
      ) as { code: string; kinds?: ReadonlyArray<string> };

      const autoIntoLink = await un(a.home, ["link", b.url, "--as", "bot-box"], `${autoCode}\n`);
      const agentIntoLink = await un(
        a.home,
        ["link", b.url, "--as", "bot-box"],
        `${agentIssued.code}\n`,
      );
      const remoteIntoLink = await un(
        a.home,
        ["link", b.url, "--as", "bot-box"],
        `${remoteIssued.code}\n`,
      );

      expect({
        prefixes: [
          defaultCode.slice(0, 4),
          autoCode.slice(0, 4),
          explicitClient.slice(0, 4),
          agentIssued.code.slice(0, 4),
          remoteIssued.code.slice(0, 4),
        ],
        cliRefusals: [autoIntoLink.code, agentIntoLink.code, remoteIntoLink.code],
        defaultRawLink: await rawRedeem(b, defaultCode, "link"),
        defaultConsumed: await rawRedeem(b, defaultCode, "client"),
        autoRawLink: await rawRedeem(b, autoCode, "link"),
        explicitClientRawLink: await rawRedeem(b, explicitClient, "link"),
        agentRawLink: await rawRedeem(b, agentIssued.code, "link"),
        agentPrefixSwap: await rawRedeem(b, agentForSwap.code.replace(/^un1-/, "ui1-"), "link"),
        agentConsumedAfterSwap: await rawRedeem(b, agentForSwap.code, "client"),
        remoteRawLink: await rawRedeem(b, remoteIssued.code, "link"),
        legacyLinkAsClient: await rawRedeem(b, legacyLink, "client"),
        legacyLinkConsumed: await rawRedeem(b, legacyLink, "link"),
        sharedSwappedToUn1: await rawRedeem(b, sharedToSwap.replace(/^ui1-/, "un1-"), "client"),
        sharedConsumedAfterSwap: await rawRedeem(b, sharedToSwap, "link"),
      }).toEqual({
        prefixes: ["un1-", "un1-", "un1-", "un1-", "un1-"],
        cliRefusals: [1, 1, 1],
        defaultRawLink: "code-invalid",
        defaultConsumed: "code-invalid",
        autoRawLink: "code-invalid",
        explicitClientRawLink: "code-invalid",
        agentRawLink: "code-invalid",
        agentPrefixSwap: "code-invalid",
        agentConsumedAfterSwap: "code-invalid",
        remoteRawLink: "code-invalid",
        legacyLinkAsClient: "code-invalid",
        legacyLinkConsumed: "code-invalid",
        sharedSwappedToUn1: "code-invalid",
        sharedConsumedAfterSwap: "code-invalid",
      });
    },
  );
});

const nameMachine = (kernel: Kernel, value: string) =>
  kernel.run(invoke("settings.set", { id: "machines.name", value }));
/** Resolves once `kernel` calls a machine it links to `label`. */
const showsLabel = (kernel: Kernel, label: string) =>
  kernel.run(
    Effect.gen(function* () {
      const client = yield* KernelClient.KernelClient;
      yield* client["stream.subscribe"]({ id: "machines.linked", input: {} }).pipe(
        Stream.filter(({ item }) =>
          (item as { links: ReadonlyArray<{ label: string }> }).links.some(
            (each) => each.label === label,
          ),
        ),
        Stream.runHead,
      );
    }),
  );
const namesOn = async (kernel: Kernel) => {
  const { links } = await kernel.run(
    invoke<{ links: ReadonlyArray<{ name: string; label: string }> }>("machines.links"),
  );
  const { devices } = await kernel.run(
    invoke<{ devices: ReadonlyArray<{ name: string }> }>("machines.devices"),
  );
  return {
    links: links.map(({ name, label }) => [name, label]),
    devices: devices.map(({ name }) => name),
  };
};
const projectsOnBotBox = () =>
  call<{ projects: ReadonlyArray<{ id: string; title: string }> }>("bot-box", "projects.list");

describe("a link's life", () => {
  let a: Kernel;
  let b: Kernel;

  beforeAll(async () => {
    [a, b] = await Promise.all([startKernel("fsearch"), startKernel("bot-box")]);
    await allowRepos(b);
  }, 120_000);

  const linkedNames = async () =>
    (await unRun<{ links: ReadonlyArray<{ name: string }> }>(a.home, "machines.links")).links.map(
      (each) => each.name,
    );
  const linksThere = async () =>
    (
      await b.run(invoke<{ devices: ReadonlyArray<{ kind?: string }> }>("machines.devices"))
    ).devices.filter((device) => device.kind === "link").length;

  it(
    "holds calls to the level the other machine narrows the link to, and ends it when that machine forgets it",
    SLOW,
    async () => {
      const repo = repository(b, "narrowed");
      await link(a, b, "auto-accept-edits");
      const checked = await unRun<{ links: ReadonlyArray<{ status?: string }> }>(
        a.home,
        "machines.links",
        { refresh: true },
      );
      await b.run(invoke("machines.narrow", { device: a.machine, level: "read-only" }));
      const narrowed = await a.run(
        why(
          call("bot-box", "threads.create", {
            folder: repo,
            modelSelection: scripted,
            accessMode: "approval-required",
          }),
        ),
      );
      const listed = await a.run(
        call<{ threads: ReadonlyArray<unknown> }>("bot-box", "threads.list"),
      );
      const refreshed = await unRun<{ links: ReadonlyArray<{ level: string }> }>(
        a.home,
        "machines.links",
      );
      await b.run(invoke("machines.forget", { device: a.machine }));
      const forgotten = await a.run(why(call("bot-box", "threads.list")));
      const ended = await unRun<{
        links: ReadonlyArray<{ status?: string; ended?: { reason: string } }>;
      }>(a.home, "machines.links");
      const again = await link(a, b, "auto-accept-edits");

      expect({
        narrowed,
        level: refreshed.links[0]?.level,
        status: checked.links[0]?.status,
        listed: Array.isArray(listed.threads),
        forgotten,
        ended: ended.links.map((each) => [each.status, each.ended?.reason]),
        again: again.stdout.split("\n")[0],
      }).toEqual({
        narrowed:
          "machines.call failed: bot-box refused threads.create: threads.create needs the auto-accept-edits level; this caller has read-only.",
        level: "read-only",
        status: "reachable",
        listed: true,
        forgotten:
          "machines.call failed: Nothing was sent to bot-box: it no longer has this link. Link again with a code from `un pair --link` there.",
        ended: [["expired", "unpaired"]],
        again: "Linked again to bot-box, now at auto-accept-edits (was read-only).",
      });
    },
  );

  it(
    "shows, changes and removes a linked machine's projects only at full access",
    SLOW,
    async () => {
      const repo = repository(b, "retired");
      const { project } = await b.run(
        invoke<{ project: { id: string } }>("projects.add", { folder: repo }),
      );
      await b.run(
        invoke("threads.create", {
          folder: repo,
          modelSelection: scripted,
          accessMode: "full-access",
          workspace: { type: "folder" },
        }),
      );
      const projectId = project.id;
      await link(a, b, "auto-accept-edits");
      const below = await a.run(why(projectsOnBotBox()));

      await link(a, b, "full-access");
      const result = await a.run(
        Effect.gen(function* () {
          yield* call("bot-box", "projects.update", { projectId, title: "Renamed from afar" });
          const { projects } = yield* projectsOnBotBox();
          const read = yield* call<{ threadCount: number }>("bot-box", "projects.get", {
            projectId,
          });
          const check = yield* call("bot-box", "projects.checkRemove", { projectId });
          const removed = yield* call("bot-box", "projects.remove", {
            projectId,
            deleteThreads: true,
          });
          return {
            title: projects.find(({ id }) => id === projectId)?.title,
            threads: read.threadCount,
            check,
            removed,
            left: (yield* projectsOnBotBox()).projects.some(({ id }) => id === projectId),
          };
        }),
      );
      expect(below).toContain("projects.list");
      expect(result).toEqual({
        title: "Renamed from afar",
        threads: 1,
        check: { losses: [] },
        removed: { removed: true, threadsDeleted: 1 },
        left: false,
      });
    },
  );

  it("calls each linked machine what its settings call it now, on both sides", SLOW, async () => {
    await ensureLink(a, b, "full-access");
    await ensureLink(b, a, "full-access");

    const there = showsLabel(a, "Studio Mac");
    await nameMachine(b, "Studio Mac");
    await there;
    const here = showsLabel(b, "Gaming PC");
    await nameMachine(a, "Gaming PC");
    await here;

    expect(await namesOn(a)).toEqual({
      links: [["bot-box", "Studio Mac"]],
      devices: ["Studio Mac"],
    });
    expect(await namesOn(b)).toEqual({ links: [["fsearch", "Gaming PC"]], devices: ["Gaming PC"] });
    await nameMachine(a, "fsearch");
    await nameMachine(b, "bot-box");
    await un(b.home, ["unlink", "fsearch"]);
  });

  it("unlinks on both machines", SLOW, async () => {
    await ensureLink(a, b, "auto-accept-edits");
    const unlinked = await un(a.home, ["unlink", "bot-box"]);
    const none = await un(a.home, ["links"]);

    expect({
      unlinked: unlinked.stdout,
      here: await linkedNames(),
      there: await linksThere(),
      none: none.stderr,
    }).toEqual({
      unlinked: "Unlinked bot-box here and there.\n",
      here: [],
      there: 0,
      none: "No machine is linked here. Link one with `un link <address>`.\n",
    });
  });

  it("lists to a link only commands it may call", SLOW, async () => {
    for (const level of ["read-only", "auto-accept-edits", "full-access"]) {
      const commands = await b.run(
        Effect.flatMap(pairedClient(b, "link", level), (client) => client["command.list"]()),
      );
      expect(commands.map(({ id }) => id as string)).toContain("threads.list");
      expect(
        commands.filter(({ expose }) => !expose.includes("agent") && !expose.includes("link")),
      ).toEqual([]);
    }
  });

  it(
    "ends what the agent of a thread the link started is watching when the link is narrowed, and again when it is forgotten",
    SLOW,
    async () => {
      const repo = repository(b, "watched");
      await link(a, b, "auto-accept-edits");
      const threadId = await a.run(
        Effect.gen(function* () {
          const created = yield* call<{ threadId: string }>("bot-box", "threads.create", {
            folder: repo,
            modelSelection: scripted,
            accessMode: "auto-accept-edits",
          });
          yield* call("bot-box", "threads.send", { threadId: created.threadId, text: "Watch" });
          return created.threadId;
        }),
      );
      const ended = await b.run(
        Effect.gen(function* () {
          const turn = yield* nextTurn(threadId);
          const token = turn.mcp!.authorization.slice("Bearer ".length);
          const client = yield* KernelClient.KernelClient;
          const watching = Effect.gen(function* () {
            const first = yield* Deferred.make<void>();
            const watch = yield* Effect.forkScoped(
              client["stream.subscribe"](
                { id: "threads.shell", input: {} },
                { headers: { [CREDENTIAL_HEADER]: token } },
              ).pipe(
                Stream.runForEach(() => Deferred.succeed(first, undefined)),
                why,
              ),
            );
            yield* Deferred.await(first);
            return watch;
          });
          const beforeNarrowing = yield* watching;
          yield* invoke("machines.narrow", { device: a.machine, level: "read-only" });
          const narrowed = yield* Fiber.join(beforeNarrowing);
          const beforeForgetting = yield* watching;
          yield* invoke("machines.forget", { device: a.machine });
          return { narrowed, forgotten: yield* Fiber.join(beforeForgetting) };
        }),
      );

      expect(ended).toEqual({
        narrowed:
          "threads.shell ended because the access of the link behind it changed. Subscribe again.",
        forgotten: "The link from fsearch that started this work was removed.",
      });
    },
  );

  it(
    "says a call may have run when its connection ends while it is out, then that nothing was sent, and unlinks here alone once the other machine stops",
    SLOW,
    async () => {
      const repo = repository(b, "stopped");
      const relay = await forwarding(b.url);
      const { code } = await linkCode(b, "auto-accept-edits");
      const linked = await un(a.home, ["link", relay.url, "--as", "bot-box"], `${code}\n`);
      expect(linked.code, linked.stderr).toBe(0);
      const result = await a.run(
        Effect.gen(function* () {
          const { threadId } = yield* call<{ threadId: string }>("bot-box", "threads.create", {
            folder: repo,
            modelSelection: scripted,
            accessMode: "auto-accept-edits",
          });
          yield* call("bot-box", "threads.send", { threadId, text: "Take your time" });
          const started = b.logged('message="Command started"', "command=threads.wait");
          const waiting = yield* Effect.forkScoped(
            why(call("bot-box", "threads.wait", { threadId, timeoutSeconds: 300 })),
          );
          yield* Effect.promise(() => started);
          yield* Effect.promise(relay.close);
          const inFlight = yield* Fiber.join(waiting);
          const stopped = yield* Effect.promise(() => un(b.home, ["stop"]));
          if (stopped.code !== 0) return yield* Effect.die(stopped.stderr);
          const next = yield* why(call("bot-box", "threads.list"));
          const tooLarge = yield* why(
            call("bot-box", "threads.list", { padding: "x".repeat(256 * 1024) }),
          );
          return { inFlight, next, tooLarge };
        }),
      );
      const checked = await unRun<{ links: ReadonlyArray<{ status?: string }> }>(
        a.home,
        "machines.links",
        { refresh: true },
      );
      const unlinked = await un(a.home, ["unlink", "bot-box"]);
      expect(checked.links[0]?.status).toBe("unreachable");

      expect({ ...result, unlinked: unlinked.stdout, here: await linkedNames() }).toEqual({
        inFlight:
          "machines.call failed: bot-box may have run threads.wait: the connection ended before it answered. Don't send it again; check with threads.read or threads.list there first.",
        next: `machines.call failed: Nothing was sent to bot-box: it didn't answer at ${relay.url}. If it moved, link it again with a new code: \`un link <new address>\`.`,
        tooLarge: "machines.call failed: Nothing was sent to bot-box: the input is over 256 KiB.",
        unlinked:
          "Unlinked bot-box here. It didn't answer, so fsearch asks it again every few minutes, for thirty days.\n",
        here: [],
      });
    },
  );
});

describe("one pairing link", () => {
  it(
    "pairs a device or links a machine from one paste, past an address another machine has now, and keeps every address so a call takes the next when one goes",
    SLOW,
    async () => {
      const [a, b, other] = await Promise.all([
        startKernel("fsearch"),
        startKernel("bot-box"),
        startKernel("monodrive"),
      ]);
      const device = newHome("device");
      const relay = await forwarding(b.url);
      const shared = async (level: string, ...urls: ReadonlyArray<string>) => {
        const said = (await un(b.home, ["pair", "--level", level])).stdout.split("\n");
        expect(said.at(-2)).toBe(pairingLink([b.url], said[0]!));
        return pairingLink([...urls, b.url], said[0]!);
      };

      const invitation = await shared("read-only", other.url, relay.url);
      const linked = await un(a.home, ["link", "-"], `${invitation}\n`);
      const { links } = await unRun<{
        links: ReadonlyArray<{ name: string; addresses: ReadonlyArray<{ url: string }> }>;
      }>(a.home, "machines.links");
      await relay.close();
      const afterRelay = await a.run(
        call<{ threads: ReadonlyArray<unknown> }>("bot-box", "threads.list"),
      );
      const used = await un(device, ["connect", "-"], `${invitation}\n`);
      const connected = await un(
        device,
        ["connect", "-"],
        `${await shared("full-access", other.url)}\n`,
      );
      const ran = await un(device, ["run", "--machine", "bot-box", "machines.status"]);
      const onCommandLine = await un(device, ["connect", invitation]);
      const cut = await un(a.home, ["link", "-"], `${invitation.split("#")[0]}\n`);
      const { link: deviceOnly } = await b.run(
        invoke<{ link: string }>("machines.pair", { kind: "client", level: "read-only" }),
      );
      const refused = await a.run(why(invoke("machines.link", { link: deviceOnly })));

      expect({
        linked: linked.stdout.split("\n")[0],
        saved: links.map(({ name, addresses }) => [
          name,
          addresses.map(({ url }) => url).toSorted(),
        ]),
        afterRelay: Array.isArray(afterRelay.threads),
        used,
        connected: connected.stdout,
        ran: ran.code,
        onCommandLine,
        cut: cut.stderr,
        refused,
      }).toEqual({
        linked: "Linked to bot-box at read-only.",
        saved: [["bot-box", [other.url, relay.url, b.url].toSorted()]],
        afterRelay: true,
        used: {
          code: 1,
          stdout: "",
          stderr: "This pairing code isn't valid. Make a new one with `un pair` on the machine.\n",
        },
        connected:
          "Paired with bot-box as bot-box, at full-access. Use it with --machine bot-box.\n",
        ran: 0,
        onCommandLine: {
          code: 1,
          stdout: "",
          stderr:
            "A pairing link holds a one-use code, and other programs can read a command line. Put - in its place, and paste the link when asked or pipe it in.\n",
        },
        cut: "That isn't a whole pairing link. Copy it again from Share or `un pair` on the machine.\n",
        refused:
          "machines.link failed: That link pairs a device only. Share the other machine again with an access level that can link machines.",
      });
    },
  );
});

describe("a machine that stops and comes back", () => {
  it(
    "keeps its links and devices, and listens again once the program that took its port meanwhile lets go",
    SLOW,
    async () => {
      const port = await steadyPort(23_000);
      const [a, b] = await Promise.all([startKernel("fsearch"), startKernel("bot-box", { port })]);
      await link(a, b, "auto-accept-edits");
      const device = newHome("device");
      const { link: invitation } = await b.run(
        invoke<{ link: string }>("machines.pair", { level: "read-only" }),
      );
      expect((await un(device, ["connect", "-"], `${invitation}\n`)).code).toBe(0);

      await un(b.home, ["stop"]);
      const offline = await a.run(why(call("bot-box", "threads.list")));
      const taking = NodeNet.createServer((socket) => socket.destroy());
      await new Promise<void>((resolve) => taking.listen(port, "127.0.0.1", resolve));
      const back = await startKernel("bot-box", { home: b.home });
      const listen = () =>
        back.run(
          Effect.map(
            invoke<{ listen: { _tag: string } }>("machines.status"),
            (status) => status.listen._tag,
          ),
        );
      const whileTaken = await listen();
      await new Promise((resolve) => taking.close(resolve));
      const freed = await listen();
      const listed = await a.run(
        call<{ threads: ReadonlyArray<unknown> }>("bot-box", "threads.list"),
      );
      const fromDevice = await un(device, ["run", "--machine", "bot-box", "threads.list"]);

      expect({
        offline,
        whileTaken,
        freed,
        listed: Array.isArray(listed.threads),
        fromDevice: fromDevice.code,
      }).toEqual({
        offline: `machines.call failed: Nothing was sent to bot-box: it didn't answer at ${b.url}. If it moved, link it again with a new code: \`un link <new address>\`.`,
        whileTaken: "Failed",
        freed: "Listening",
        listed: true,
        fromDevice: 0,
      });
    },
  );

  it(
    "goes on with the streams followed there over one connection, says once that it is away, and ends them when it is unlinked",
    SLOW,
    async () => {
      const port = await steadyPort(27_000);
      const [a, b] = await Promise.all([startKernel("fsearch"), startKernel("bot-box", { port })]);
      await link(a, b, "full-access");
      const followed = await a.run(
        Effect.gen(function* () {
          const client = yield* KernelClient.KernelClient;
          const follow = Effect.fnUntraced(function* (stream: string, input: object = {}) {
            const seen = yield* Queue.unbounded<object>();
            const watch = yield* Effect.forkScoped(
              client["stream.subscribe"]({
                id: "machines.watch",
                input: { machine: "bot-box", stream, input },
              }).pipe(
                Stream.runForEach(({ item }) => Queue.offer(seen, item as object)),
                why,
              ),
            );
            return { seen, watch };
          });
          /** Reads on until an item says `text`, giving how many said the machine was away. */
          const until = Effect.fnUntraced(function* (seen: Queue.Dequeue<object>, text: string) {
            let away = 0;
            while (true) {
              const item = yield* Queue.take(seen);
              if ("away" in item) away += 1;
              if (JSON.stringify(item).includes(text)) return away;
            }
          });
          const create = (title: string) =>
            call<{ threadId: string }>("bot-box", "threads.create", {
              folder: b.folder,
              modelSelection: scripted,
              accessMode: "auto-accept-edits",
              title,
            });
          const thread = yield* create("Followed");
          const before = admitted(b);
          const sidebar = yield* follow("threads.sidebar");
          yield* until(sidebar.seen, "Followed");
          const timeline = yield* follow("threads.thread", { threadId: thread.threadId });
          yield* until(timeline.seen, thread.threadId);
          const connections = admitted(b) - before;
          yield* call("bot-box", "threads.send", { threadId: thread.threadId, text: "Typed here" });
          const { attachmentId } = yield* call<{ attachmentId: string }>(
            "bot-box",
            "threads.attachmentBegin",
            {
              name: "note.txt",
              mimeType: "text/plain",
              size: 9,
              sha256: "e46fea125442d9c9609bfb41b1473255fc235e47eb7b0b7f9454567d4cc6c0a4",
            },
          );
          yield* call("bot-box", "threads.attachmentChunk", {
            attachmentId,
            index: 0,
            data: "ZnJvbSBoZXJl",
          });
          yield* call("bot-box", "threads.attachmentFinish", { attachmentId });
          yield* call("bot-box", "threads.send", {
            threadId: thread.threadId,
            text: "With a file",
            attachments: [attachmentId],
          });
          const read = yield* call<{ projection: { thread: { title: string } } }>(
            "bot-box",
            "threads.get",
            { threadId: thread.threadId },
          );
          yield* call("bot-box", "threads.visit", { threadId: thread.threadId });
          const reopen = (after?: number) =>
            client["stream.subscribe"](
              {
                id: "machines.watch",
                input: {
                  machine: "bot-box",
                  stream: "threads.thread",
                  input: { threadId: thread.threadId },
                },
                ...(after === undefined ? {} : { after }),
              },
              { streamBufferSize: 256 },
            ).pipe(Stream.toPull, Effect.flatten, Effect.scoped);
          const [left] = yield* reopen();
          const renames = Array.from({ length: 20 }, (_, n) => `Followed ${n + 1}`);
          for (const title of renames)
            yield* call("bot-box", "threads.rename", { threadId: thread.threadId, title });
          const missed = JSON.stringify(yield* reopen(left.sequence));
          const typed = (yield* Effect.promise(() => b.run(nextTurn(thread.threadId)))).text;

          yield* Effect.promise(() => un(b.home, ["stop"]));
          yield* until(sidebar.seen, `"away"`);
          yield* Effect.promise(() => startKernel("bot-box", { home: b.home }));
          yield* until(timeline.seen, `"away"`);
          yield* until(timeline.seen, "Followed");
          yield* create("After the restart");
          const awayAgain = yield* until(sidebar.seen, "After the restart");
          const missing = yield* Effect.flatMap(follow("threads.nothing"), ({ watch }) =>
            Fiber.join(watch),
          );
          yield* Effect.promise(() => un(a.home, ["unlink", "bot-box"]));
          return {
            connections,
            typed,
            caughtUpAtOnce: renames.every((title) => missed.includes(`"${title}"`)),
            read: read.projection.thread.title,
            awayAgain,
            missing,
            unlinked: [yield* Fiber.join(sidebar.watch), yield* Fiber.join(timeline.watch)],
          };
        }),
      );

      expect(followed).toEqual({
        connections: 1,
        typed: "Typed here",
        caughtUpAtOnce: true,
        read: "Followed",
        awayAgain: 0,
        missing:
          "machines.watch failed: threads.nothing on bot-box stopped: No stream named threads.nothing.",
        unlinked: [
          "machines.watch failed: threads.sidebar on bot-box stopped: it was unlinked.",
          "machines.watch failed: threads.thread on bot-box stopped: it was unlinked.",
        ],
      });
    },
  );

  it(
    "runs a shell on the linked machine for the person here, and only over full access",
    SLOW,
    async () => {
      const [a, b, limited] = await Promise.all([
        startKernel("fsearch"),
        startKernel("bot-box"),
        startKernel("monodrive"),
      ]);
      await link(a, b, "full-access");
      await link(a, limited, "auto-accept-edits");
      const seen = await a.run(
        Effect.gen(function* () {
          const client = yield* KernelClient.KernelClient;
          const { threadId } = yield* call<{ threadId: string }>("bot-box", "threads.create", {
            folder: b.folder,
            modelSelection: scripted,
            accessMode: "auto-accept-edits",
          });
          const opened = yield* call<{ terminalId: number; cwd: string }>(
            "bot-box",
            "terminal.open",
            { threadId },
          );
          const key = { threadId, terminalId: opened.terminalId };
          const items = yield* client["stream.subscribe"]({
            id: "machines.watch",
            input: {
              machine: "bot-box",
              stream: "terminal.output",
              input: { ...key, claimIfFree: true },
            },
          }).pipe(Stream.toQueue({ capacity: "unbounded" }));
          const next = Effect.map(
            Queue.take(items),
            ({ item }) =>
              (item as { item: Record<"type" | "role" | "attachmentId" | "data", string> }).item,
          );
          const { role, attachmentId } = yield* next;
          yield* call("bot-box", "terminal.write", {
            ...key,
            attachmentId,
            data: "printf '%s-%s\\n' over there\n",
          });
          let text = "";
          while (!text.includes("over-there")) {
            const { type, data } = yield* next;
            if (type === "output") text += Buffer.from(data, "base64").toString();
          }
          yield* call("bot-box", "terminal.close", key);
          const refused = yield* why(call("monodrive", "terminal.list", { threadId }));
          return { cwd: opened.cwd, role, refused };
        }),
      );
      expect(seen).toEqual({
        cwd: NodeFS.realpathSync(b.folder),
        role: "controller",
        refused: expect.stringContaining("through a link below full access"),
      });
    },
  );

  it(
    "shows a linked machine's page in a window here, for the person and over full access alone",
    SLOW,
    async () => {
      const [a, b, limited] = await Promise.all([
        startKernel("fsearch"),
        startKernel("bot-box"),
        startKernel("monodrive"),
      ]);
      await link(a, b, "full-access");
      await link(a, limited, "auto-accept-edits");
      const agent: Caller = { who: "agent", level: "full-access" };
      const seen = await a.run(
        Effect.gen(function* () {
          const client = yield* KernelClient.KernelClient;
          const window = "window-here";
          const attach = (machine: string, caller?: Caller) =>
            client["stream.subscribe"]({
              id: "machines.watch",
              input: { machine, stream: "browser.window", input: { window } },
              ...(caller === undefined ? {} : { caller }),
            });
          const { threadId } = yield* call<{ threadId: string }>("bot-box", "threads.create", {
            folder: b.folder,
            modelSelection: scripted,
            accessMode: "auto-accept-edits",
          });
          const work = yield* attach("bot-box").pipe(Stream.toQueue({ capacity: "unbounded" }));
          const attached = yield* Queue.take(work);
          const { tab } = yield* call<{ tab: { tabId: string; openedBy: string } }>(
            "bot-box",
            "browser.open",
            { threadId, url: "http://127.0.0.1:3000/" },
          );
          const held = yield* call<{ tab: { window: string } }>("bot-box", "browser.hold", {
            threadId,
            tabId: tab.tabId,
            window,
          });
          return {
            attached: (attached.item as { item: { type: string } }).item.type,
            openedBy: tab.openedBy,
            window: held.tab.window,
            byAgent: yield* refusal(attach("bot-box", agent)),
            limited: yield* refusal(attach("monodrive")),
          };
        }),
      );
      expect(seen).toEqual({
        attached: "attached",
        openedBy: "person",
        window: "window-here",
        byAgent: expect.stringContaining("Only a person with full access"),
        limited: expect.stringContaining("full access"),
      });
    },
  );

  it("goes on with a stream its machine interrupted while it stopped", SLOW, async () => {
    const port = await steadyPort(27_100);
    const [a, b] = await Promise.all([startKernel("fsearch"), startKernel("bot-box", { port })]);
    await link(a, b, "full-access");
    const seen = await a.run(
      Effect.gen(function* () {
        const client = yield* KernelClient.KernelClient;
        const items = yield* Queue.unbounded<string>();
        yield* Effect.forkScoped(
          client["stream.subscribe"]({
            id: "machines.watch",
            input: { machine: "bot-box", stream: "machines.linked", input: {} },
          }).pipe(
            Stream.runForEach(({ item }) => Queue.offer(items, Object.keys(item as object)[0]!)),
            Effect.exit,
            Effect.andThen(({ _tag }) => Queue.offer(items, `ended: ${_tag}`)),
          ),
        );
        const first = yield* Queue.take(items);
        yield* Effect.promise(() => un(b.home, ["stop"]));
        expect(yield* Queue.take(items)).toBe("away");
        yield* Effect.promise(() => startKernel("bot-box", { home: b.home }));
        return [first, yield* Queue.take(items)];
      }),
    );
    expect(seen).toEqual(["item", "item"]);
  });

  it(
    "forgets this one when it returns, though this one restarted since unlinking it",
    SLOW,
    async () => {
      const port = await steadyPort(25_000);
      const [a, b] = await Promise.all([startKernel("fsearch"), startKernel("bot-box", { port })]);
      await link(a, b, "read-only");
      await un(b.home, ["stop"]);
      const unlinked = await unRun<{ there: string }>(a.home, "machines.unlink", {
        name: "bot-box",
      });
      await un(a.home, ["stop"]);
      const back = await startKernel("bot-box", { home: b.home });
      const removed = await back.run(
        Effect.gen(function* () {
          const client = yield* KernelClient.KernelClient;
          const listed = yield* Deferred.make<void>();
          const events = yield* Effect.forkScoped(
            client["stream.subscribe"]({ id: "machines.access", input: {} }).pipe(
              Stream.map(({ item }) => item as { _tag: string; id?: string }),
              Stream.tap(() => Deferred.succeed(listed, undefined)),
              Stream.filter(({ _tag }) => _tag === "DeviceRemoved"),
              Stream.runHead,
            ),
          );
          yield* Deferred.await(listed);
          yield* Effect.promise(() => startKernel("fsearch", { home: a.home }));
          return Option.getOrThrow(yield* Fiber.join(events)).id;
        }),
      );

      expect({ there: unlinked.there, removed }).toEqual({
        there: "unreachable",
        removed: a.machine,
      });
    },
  );
});
