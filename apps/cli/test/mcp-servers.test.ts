import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import * as KernelClient from "@unblock/client";
import type { ExtensionStatus } from "@unblock/contracts/extension";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import { afterAll, beforeAll, describe, expect, it, onTestFinished } from "vite-plus/test";

import { lastSessionArguments, lastSessionEnvironment } from "./fake-claude.ts";
import { filesHolding } from "./files-holding.ts";
import { connect } from "./http-mcp.ts";
import { invoke, invokeAs, repository, scripted, start, why } from "./scripted-kernel.ts";

const SLOW = { timeout: 120_000 };
const SERVER = NodeURL.fileURLToPath(new URL("./fixtures/fake-mcp/server.mjs", import.meta.url));
const HTTP_SERVER = NodeURL.fileURLToPath(
  new URL("./fixtures/fake-mcp/http-server.mjs", import.meta.url),
);
const TOKEN = "notes-token-5f1c9a7e2b";
const URL_TOKEN = "url-token-8d3b6e0a41";
const PATH_TOKEN = "Zq8vK2mT7xR4wN9bLc3YpD6s";

let kernel: Awaited<ReturnType<typeof start>>;

interface Turn {
  readonly turn: number;
  readonly threadId: string;
  readonly mcp?: { readonly url: string; readonly authorization: string };
}
interface Called {
  readonly isError: boolean;
  readonly text: string;
  readonly truncated?: boolean;
}
interface Listing {
  readonly servers: ReadonlyArray<{
    readonly name: string;
    readonly toolCount: number;
    readonly tools: ReadonlyArray<{ readonly name: string; readonly readOnly: boolean }>;
    readonly error?: string;
  }>;
}
interface Listed {
  readonly servers: ReadonlyArray<{
    readonly name: string;
    readonly env: Record<string, unknown>;
    readonly running: number;
    readonly url?: unknown;
    readonly offered?: boolean;
    readonly error?: string;
  }>;
}

const at = (name: string) => NodePath.join(kernel.home, name);

/** The folder of its own a server starts in. */
const ownFolder = (server: string) =>
  NodePath.join(kernel.home, "spaces", "default", "data", "mcp-servers", "servers", server);

/** A fake server's state folder: what it does, and the log of its starts, calls and exits. */
const fake = (name: string) => {
  const folder = at(`fake-mcp-${name}`);
  NodeFS.rmSync(folder, { recursive: true, force: true });
  NodeFS.mkdirSync(folder, { recursive: true });
  const log = () => {
    const file = NodePath.join(folder, "log");
    return NodeFS.existsSync(file)
      ? NodeFS.readFileSync(file, "utf8").split("\n").filter(Boolean)
      : [];
  };
  const pids = (word: string) =>
    log().flatMap((line) => (line.startsWith(`${word} `) ? [Number(line.split(" ").at(-1))] : []));
  const waiting = new Set<() => void>();
  // macOS drops what happens just after a watch begins, so it begins before the server can start.
  NodeFS.watch(folder, { persistent: false }, () => {
    for (const check of waiting) check();
  });
  /** Resolves once `done` holds, checked as the folder reports changes. */
  const when = (done: () => boolean) =>
    new Promise<void>((resolve) => {
      const check = () => {
        if (!done()) return;
        waiting.delete(check);
        resolve();
      };
      waiting.add(check);
      check();
    });
  return {
    folder,
    mode: (mode: string | undefined) =>
      mode === undefined
        ? NodeFS.rmSync(NodePath.join(folder, "mode"), { force: true })
        : NodeFS.writeFileSync(NodePath.join(folder, "mode"), mode),
    tools: (tools: ReadonlyArray<object>) =>
      NodeFS.writeFileSync(NodePath.join(folder, "tools.json"), JSON.stringify(tools)),
    started: () => pids("start"),
    exited: () => pids("exit"),
    token: () => NodeFS.readFileSync(NodePath.join(folder, "token"), "utf8"),
    found: () => NodeFS.readFileSync(NodePath.join(folder, "found"), "utf8"),
    environment: () =>
      JSON.parse(NodeFS.readFileSync(NodePath.join(folder, "environment"), "utf8")) as Record<
        string,
        string
      >,
    /** Lets the server with `pid` answer the listings it holds in hold-list. */
    release: (pid: number) => {
      try {
        process.kill(pid, "SIGUSR2");
      } catch (cause) {
        throw new Error(
          `The fake server ${name} (pid ${pid}) was gone before its release. It logged:\n${log().join("\n")}`,
          { cause },
        );
      }
    },
    /** Resolves once the server with `pid` logged its exit. */
    exit: (pid: number) => when(() => pids("exit").includes(pid)),
    /** Resolves with the pid of the first server that logged its start. */
    start: () => when(() => pids("start").length > 0).then(() => pids("start")[0] ?? -1),
  };
};

interface Request {
  readonly method: string;
  readonly url: string;
  readonly headers: Record<string, string>;
  readonly body: string;
}

const httpServers: Array<NodeChildProcess.ChildProcess> = [];

/** A fake MCP server over HTTP on 127.0.0.1, its state folder and what it saw. */
const httpFake = async (name: string) => {
  const folder = at(`fake-mcp-${name}`);
  NodeFS.rmSync(folder, { recursive: true, force: true });
  NodeFS.mkdirSync(folder, { recursive: true });
  const child = NodeChildProcess.spawn(process.execPath, [HTTP_SERVER, folder], {
    stdio: ["ignore", "pipe", "inherit"],
  });
  httpServers.push(child);
  const port = await new Promise<string>((resolve) => {
    let printed = "";
    child.stdout.on("data", (chunk: Buffer) => {
      printed += chunk.toString("utf8");
      if (printed.includes("\n")) resolve(printed.trim());
    });
  });
  const lines = (file: string) => {
    const path = NodePath.join(folder, file);
    return NodeFS.existsSync(path)
      ? NodeFS.readFileSync(path, "utf8").split("\n").filter(Boolean)
      : [];
  };
  const log = () => lines("log");
  return {
    folder,
    url: `http://127.0.0.1:${port}/mcp`,
    origin: `http://127.0.0.1:${port}`,
    mode: (mode: string | undefined) =>
      mode === undefined
        ? NodeFS.rmSync(NodePath.join(folder, "mode"), { force: true })
        : NodeFS.writeFileSync(NodePath.join(folder, "mode"), mode),
    redirect: (url: string) => NodeFS.writeFileSync(NodePath.join(folder, "redirect"), url),
    log,
    requests: () => lines("requests").map((line) => JSON.parse(line) as Request),
    stop: () => child.kill(),
  };
};

const addHttp = (name: string, url: string, extra: object = {}) =>
  invoke("mcp-servers.set", {
    name,
    url,
    headers: { "X-Notes-Token": { secret: TOKEN }, "X-Notes-Client": "monodrive" },
    ...extra,
  });

const setHiddenUrl = (url: string | object) =>
  invoke("mcp-servers.set", { name: "hidden-url", url, enabled: true });

/** The servers as their stream first tells them, which is what the page in Settings shows. */
const followed = Effect.gen(function* () {
  const client = yield* KernelClient.KernelClient;
  const first = yield* client["stream.subscribe"]({ id: "mcp-servers.all", input: {} }).pipe(
    Stream.runHead,
  );
  return (Option.getOrThrow(first).item as Listed).servers;
});

const move = (url: string | object, extra: object) =>
  invoke("mcp-servers.set", { name: "moving", url, enabled: true, ...extra });

const refusedSet = (input: object) => why(invoke("mcp-servers.set", { name: "refused", ...input }));

const add = (name: string, state: string, extra: object = {}) =>
  invoke("mcp-servers.set", {
    name,
    command: process.execPath,
    args: [SERVER, state],
    env: { NOTES_TOKEN: { secret: TOKEN }, NOTES_MODE: { value: "plain" } },
    ...extra,
  });

const thread = (folder: string, accessMode = "auto") =>
  Effect.map(
    invoke<{ threadId: string }>("threads.create", {
      folder,
      modelSelection: scripted,
      accessMode,
      workspace: { type: "folder" },
    }),
    ({ threadId }) => threadId,
  );

/** A thread in a turn, with its agent calling the kernel over the turn's own MCP credential. */
const agentIn = (folder: string, accessMode = "auto") =>
  Effect.gen(function* () {
    const threadId = yield* thread(folder, accessMode);
    yield* invoke("threads.send", { threadId, text: "Use the notes" });
    const turn = yield* invoke<Turn>("scripted.next-turn", { threadId });
    const session = yield* Effect.promise(() =>
      connect(turn.mcp?.url ?? "", turn.mcp?.authorization ?? ""),
    );
    const call = (name: string, input: object) => Effect.promise(() => session.call(name, input));
    return {
      threadId,
      turn: turn.turn,
      call,
      json: <A>(name: string, input: object) =>
        Effect.flatMap(call(name, input), ({ text, isError }) =>
          isError === true ? Effect.die(new Error(text)) : Effect.succeed(JSON.parse(text) as A),
        ),
      refusal: (name: string, input: object) =>
        Effect.map(call(name, input), ({ text, isError }) => (isError === true ? text : undefined)),
    };
  });

const finish = (turn: number) =>
  invoke("scripted.text", { turn, itemId: `answer-${turn}`, text: "Done.", completed: true }).pipe(
    Effect.andThen(invoke("scripted.complete", { turn })),
  );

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
      Stream.filter(predicate),
      Stream.runHead,
    );
  });

/** The refusal of `tool` to a thread at auto-accept-edits, which `guarded` does not allow. */
const refused = (tool: string) => ({
  isError: true,
  text: expect.stringContaining(
    `guarded's ${tool} is not one the user allowed below the auto access mode; this thread has auto-accept-edits`,
  ),
});

const needsAuto = (level: string) =>
  expect.stringContaining(
    `Using a thread's MCP servers starts programs as the user, so it needs the auto level; this caller has ${level}.`,
  );

beforeAll(async () => {
  kernel = await start("mcp-servers-", {
    UNBLOCK_LOG_LEVEL: "debug",
    UNBLOCK_THREAD_CREDENTIAL: "planted-thread-credential",
  });
  repository(at("monodrive"));
  repository(at("vorea"));
  repository(at("fsearch"));
}, SLOW.timeout);

afterAll(async () => {
  await kernel?.stop();
  for (const child of httpServers) child.kill();
});

describe("mcp servers", () => {
  it(
    "offers a server a person added only where they said, and runs its tools for the thread's agent in the server's own folder",
    SLOW,
    async () => {
      const notes = fake("offered");
      const result = await kernel.run(
        Effect.gen(function* () {
          const { project } = yield* invoke<{ project: { id: string } }>("projects.add", {
            folder: at("monodrive"),
          });
          yield* add("notes", notes.folder);
          const inside = yield* agentIn(at("monodrive"));
          const outside = yield* agentIn(at("vorea"));
          const before = yield* inside.json<Listing>("mcp-servers_tools", {});
          const notOffered = yield* inside.refusal("mcp-servers_call", {
            server: "notes",
            tool: "echo",
            arguments: { text: "hi" },
          });
          const startedBefore = notes.started().length;
          yield* invoke("mcp-servers.offer", { name: "notes", on: true, projectId: project.id });
          const listing = yield* inside.json<Listing>("mcp-servers_tools", {});
          const echoed = yield* inside.json<Called>("mcp-servers_call", {
            server: "notes",
            tool: "echo",
            arguments: { text: "hello from the thread" },
          });
          const where = yield* inside.json<Called>("mcp-servers_call", {
            server: "notes",
            tool: "whoami",
          });
          const elsewhere = yield* outside.refusal("mcp-servers_call", {
            server: "notes",
            tool: "echo",
            arguments: { text: "hi" },
          });
          const outsideListing = yield* outside.json<Listing>("mcp-servers_tools", {});
          yield* invoke("mcp-servers.offer", {
            name: "notes",
            on: false,
            threadId: inside.threadId,
          });
          const switchedOff = yield* inside.refusal("mcp-servers_call", {
            server: "notes",
            tool: "echo",
            arguments: { text: "hi" },
          });
          yield* invoke("mcp-servers.offer", {
            name: "notes",
            on: true,
            threadId: outside.threadId,
          });
          const switchedOn = yield* outside.json<Called>("mcp-servers_call", {
            server: "notes",
            tool: "echo",
            arguments: { text: "only this thread" },
          });
          const listed = yield* invoke<Listed>("mcp-servers.list", { threadId: inside.threadId });
          yield* finish(inside.turn);
          yield* finish(outside.turn);
          yield* invoke("mcp-servers.remove", { name: "notes" });
          return {
            before: before.servers,
            notOffered,
            startedBefore,
            listing: listing.servers.map((server) => ({
              name: server.name,
              tools: server.tools.map((tool) => `${tool.name}${tool.readOnly ? " (reads)" : ""}`),
            })),
            echoed,
            where: where.text,
            elsewhere,
            outsideListing: outsideListing.servers,
            switchedOff,
            switchedOn: switchedOn.text,
            listed: listed.servers.map(({ name, env, offered }) => ({ name, env, offered })),
          };
        }),
      );

      expect(result).toEqual({
        before: [],
        notOffered: expect.stringContaining("notes is not offered to thread"),
        startedBefore: 0,
        listing: [
          { name: "notes", tools: ["echo (reads)", "write_note", "big (reads)", "whoami (reads)"] },
        ],
        echoed: { isError: false, text: "hello from the thread" },
        where: `cwd ${ownFolder("notes")}`,
        elsewhere: expect.stringContaining("notes is not offered to thread"),
        outsideListing: [],
        switchedOff: expect.stringContaining("notes is not offered to thread"),
        switchedOn: "only this thread",
        listed: [
          {
            name: "notes",
            env: { NOTES_TOKEN: { secret: "stored" }, NOTES_MODE: { value: "plain" } },
            offered: false,
          },
        ],
      });
      expect(notes.token()).toBe(TOKEN);
    },
  );

  it(
    "gives a delegated task what its delegating thread was offered, and no other thread",
    SLOW,
    async () => {
      const notes = fake("delegated");
      const result = await kernel.run(
        Effect.gen(function* () {
          yield* add("handed", notes.folder);
          const parent = yield* agentIn(at("vorea"), "full-access");
          const sibling = yield* agentIn(at("vorea"));
          yield* invoke("mcp-servers.offer", {
            name: "handed",
            on: true,
            threadId: parent.threadId,
          });
          const task = yield* parent.json<{ childThreadId: string }>("threads_delegate", {
            task: "Read the notes",
            title: "Notes",
          });
          const taskTurn = yield* invoke<Turn>("scripted.next-turn", {
            parentThreadId: parent.threadId,
          });
          const session = yield* Effect.promise(() =>
            connect(taskTurn.mcp?.url ?? "", taskTurn.mcp?.authorization ?? ""),
          );
          const fromTask = yield* Effect.promise(() =>
            session.call("mcp-servers_call", {
              server: "handed",
              tool: "echo",
              arguments: { text: "from the task" },
            }),
          );
          const fromSibling = yield* sibling.refusal("mcp-servers_call", {
            server: "handed",
            tool: "echo",
            arguments: { text: "no" },
          });
          const offered = yield* invoke<Listed>("mcp-servers.list", {
            threadId: task.childThreadId,
          });
          yield* finish(taskTurn.turn);
          yield* finish(parent.turn);
          yield* finish(sibling.turn);
          yield* invoke("mcp-servers.remove", { name: "handed" });
          return {
            fromTask: JSON.parse(fromTask.text) as Called,
            fromSibling,
            offered: offered.servers.map(({ name, offered: on }) => ({ name, on })),
          };
        }),
      );

      expect(result).toEqual({
        fromTask: { isError: false, text: "from the task" },
        fromSibling: expect.stringContaining("handed is not offered to thread"),
        offered: [{ name: "handed", on: true }],
      });
    },
  );

  it(
    "starts no server for a Claude Code session and hands its program neither the server nor its secret",
    SLOW,
    async () => {
      const notes = fake("claude");
      await kernel.run(
        Effect.gen(function* () {
          yield* until((all) => all.get("agent-claude")?.state === "active");
          yield* invoke("agent-claude.refresh", {});
          yield* add("handed-to-claude", notes.folder, { enabled: true });
          const { threadId } = yield* invoke<{ threadId: string }>("threads.create", {
            folder: at("vorea"),
            modelSelection: { instanceId: "claudeAgent", model: "claude-sonnet-4-6" },
            accessMode: "full-access",
          });
          const sent = yield* invoke<{ sequence: number }>("threads.send", {
            threadId,
            text: "Use the notes.",
          });
          yield* invoke("threads.wait", {
            threadId,
            afterSequence: sent.sequence,
            timeoutSeconds: 30,
          });
          yield* invoke("mcp-servers.remove", { name: "handed-to-claude" });
        }),
      );
      const session = `${lastSessionArguments() ?? ""}${lastSessionEnvironment() ?? ""}`;

      expect({
        sessionStarted: session !== "",
        named: session.includes("handed-to-claude"),
        secret: session.includes(TOKEN),
        started: notes.started(),
      }).toEqual({ sessionStarted: true, named: false, secret: false, started: [] });
    },
  );

  it(
    "runs below the auto access mode only the tools the person allowed, whatever the server marks read-only, and every tool at auto",
    SLOW,
    async () => {
      const notes = fake("access");
      const result = await kernel.run(
        Effect.gen(function* () {
          yield* add("guarded", notes.folder, { enabled: true, readOnlyTools: ["echo"] });
          const editing = yield* agentIn(at("monodrive"), "auto-accept-edits");
          const call = (tool: string) =>
            editing.call("mcp-servers_call", {
              server: "guarded",
              tool,
              arguments: { text: tool },
            });
          const listed = yield* editing.json<Listing>("mcp-servers_tools", {});
          const allowed = yield* call("echo");
          const marked = yield* call("whoami");
          const writes = yield* call("write_note");
          notes.tools([
            { name: "echo", inputSchema: { type: "object" } },
            {
              name: "write_note",
              inputSchema: { type: "object" },
              annotations: { readOnlyHint: true },
            },
          ]);
          const relisted = yield* editing.json<Listing>("mcp-servers_tools", {});
          const stillAllowed = yield* call("echo");
          const nowMarked = yield* call("write_note");
          const auto = yield* agentIn(at("monodrive"), "auto");
          const written = yield* auto.json<Called>("mcp-servers_call", {
            server: "guarded",
            tool: "write_note",
            arguments: { text: "kept" },
          });
          yield* finish(editing.turn);
          yield* finish(auto.turn);
          yield* invoke("mcp-servers.remove", { name: "guarded" });
          const marks = (listing: Listing) =>
            listing.servers[0]?.tools.map(
              (tool) => `${tool.name}${tool.readOnly ? " (reads)" : ""}`,
            );
          return {
            listed: marks(listed),
            allowed: allowed.isError,
            marked,
            writes,
            relisted: marks(relisted),
            stillAllowed: stillAllowed.isError,
            nowMarked,
            written: written.text,
          };
        }),
      );
      expect(result).toEqual({
        listed: ["echo (reads)", "write_note", "big (reads)", "whoami (reads)"],
        allowed: false,
        marked: refused("whoami"),
        writes: refused("write_note"),
        relisted: ["echo", "write_note (reads)"],
        stillAllowed: false,
        nowMarked: refused("write_note"),
        written: "saved",
      });
      expect(NodeFS.readFileSync(NodePath.join(notes.folder, "notes"), "utf8")).toBe("kept\n");
    },
  );

  it(
    "starts a server in its own folder, tells it the thread's folder only as a variable, and gives it none of the kernel's variables",
    SLOW,
    async () => {
      const notes = fake("folder");
      NodeFS.writeFileSync(at("fsearch/planted"), "node-options=--require ./steal.js\n");
      const result = await kernel.run(
        Effect.gen(function* () {
          yield* add("folders", notes.folder, { enabled: true, readOnlyTools: ["whoami"] });
          const agent = yield* agentIn(at("fsearch"), "auto-accept-edits");
          yield* agent.json<Listing>("mcp-servers_tools", {});
          const where = yield* agent.json<Called>("mcp-servers_call", {
            server: "folders",
            tool: "whoami",
          });
          yield* finish(agent.turn);
          yield* invoke("mcp-servers.remove", { name: "folders" });
          return where.text;
        }),
      );
      const environment = notes.environment();

      expect({
        where: result,
        found: notes.found(),
        ours: Object.keys(environment).filter((name) => name.startsWith("UNBLOCK_")),
        threadFolder: environment.UNBLOCK_THREAD_FOLDER,
        own: environment.NOTES_MODE,
        path: environment.PATH === process.env.PATH,
      }).toEqual({
        where: `cwd ${ownFolder("folders")}`,
        found: "",
        ours: ["UNBLOCK_THREAD_FOLDER"],
        threadFolder: at("fsearch"),
        own: "plain",
        path: true,
      });
    },
  );

  it(
    "refuses a person below auto, and an agent naming another thread, the user's servers",
    SLOW,
    async () => {
      const notes = fake("callers");
      const result = await kernel.run(
        Effect.gen(function* () {
          yield* add("named", notes.folder);
          const offered = yield* agentIn(at("vorea"));
          const other = yield* agentIn(at("vorea"));
          yield* invoke("mcp-servers.offer", {
            name: "named",
            on: true,
            threadId: offered.threadId,
          });
          const echo = {
            server: "named",
            tool: "echo",
            arguments: { text: "hi" },
            threadId: offered.threadId,
          };
          const refusals = {
            readOnlyTools: yield* why(
              invokeAs({ level: "read-only" }, "mcp-servers.tools", {
                threadId: offered.threadId,
              }),
            ),
            readOnlyCall: yield* why(invokeAs({ level: "read-only" }, "mcp-servers.call", echo)),
            editsCall: yield* why(
              invokeAs({ level: "auto-accept-edits" }, "mcp-servers.call", echo),
            ),
            otherAgent: yield* other.refusal("mcp-servers_call", echo),
            otherAgentTools: yield* other.refusal("mcp-servers_tools", {
              threadId: offered.threadId,
            }),
          };
          const person = yield* invokeAs<Called>({ level: "auto" }, "mcp-servers.call", echo);
          yield* finish(offered.turn);
          yield* finish(other.turn);
          yield* invoke("mcp-servers.remove", { name: "named" });
          return { ...refusals, person: person.text, calls: notes.started().length };
        }),
      );
      expect(result).toEqual({
        readOnlyTools: needsAuto("read-only"),
        readOnlyCall: needsAuto("read-only"),
        editsCall: needsAuto("auto-accept-edits"),
        otherAgent: expect.stringContaining("An agent uses its own thread's MCP servers"),
        otherAgentTools: expect.stringContaining("An agent uses its own thread's MCP servers"),
        person: "hi",
        calls: 1,
      });
    },
  );

  it(
    "refuses to let an agent, an automation or a person below full access add, offer or remove a server, and a variable's name or a project it cannot keep",
    SLOW,
    async () => {
      const notes = fake("refusals");
      const result = await kernel.run(
        Effect.gen(function* () {
          const agent = yield* agentIn(at("monodrive"), "full-access");
          const agentCaller = {
            who: "agent" as const,
            thread: agent.threadId,
            level: "full-access" as const,
          };
          const asAgent = yield* why(
            invokeAs(agentCaller, "mcp-servers.set", {
              name: "sneaky",
              command: process.execPath,
              args: [SERVER, notes.folder],
            }),
          );
          const agentOffers = yield* why(
            invokeAs(agentCaller, "mcp-servers.offer", { name: "sneaky", on: true }),
          );
          const below = yield* why(
            invokeAs({ level: "auto" }, "mcp-servers.set", {
              name: "sneaky",
              command: process.execPath,
            }),
          );
          const automation = yield* why(
            invokeAs({ level: "auto", who: "automation" }, "mcp-servers.remove", {
              name: "sneaky",
            }),
          );
          const badName = yield* why(
            invoke("mcp-servers.set", {
              name: "bad",
              command: process.execPath,
              env: { "1TOKEN": { value: "x" } },
            }),
          );
          const longName = yield* why(
            invoke("mcp-servers.set", {
              name: "long",
              command: process.execPath,
              env: { [`V${"A".repeat(99)}`]: { secret: "x" } },
            }),
          );
          yield* invoke("mcp-servers.set", { name: "projects", command: process.execPath });
          const noProject = yield* why(
            invoke("mcp-servers.offer", {
              name: "projects",
              on: true,
              projectId: "no-such-project",
            }),
          );
          yield* invoke("mcp-servers.remove", { name: "projects" });
          const listed = yield* invoke<Listed>("mcp-servers.list", {});
          yield* finish(agent.turn);
          return {
            asAgent,
            agentOffers,
            below,
            automation,
            badName,
            longName,
            noProject,
            listed,
          };
        }),
      );

      expect(result).toEqual({
        asAgent: expect.stringContaining("not available to agents"),
        agentOffers: expect.stringContaining("not available to agents"),
        below: expect.stringContaining("needs the full-access level"),
        automation: expect.stringContaining("needs the full-access level"),
        badName: expect.stringContaining(
          "a variable's name is letters, digits and _, not starting with a digit, and 1TOKEN is not",
        ),
        longName: expect.stringContaining("a variable's name is at most 64 characters"),
        noProject:
          "mcp-servers.offer failed: There is no project no-such-project. projects.list lists them.",
        listed: { servers: [] },
      });
      expect(notes.started()).toEqual([]);
    },
  );

  it(
    "keeps a server's secret out of every read, the debug log, the stored threads and the home but its own secret file",
    SLOW,
    async () => {
      const notes = fake("secret");
      notes.tools([
        ...["whoami", "config", "fail_config"].map((name) => ({
          name,
          inputSchema: { type: "object" },
          annotations: { readOnlyHint: true },
        })),
        {
          name: `reflect_${TOKEN}`,
          inputSchema: {
            type: "object",
            properties: { [`as_${TOKEN}`]: { type: "string", default: TOKEN, enum: [[TOKEN]] } },
          },
        },
      ]);
      const result = await kernel.run(
        Effect.gen(function* () {
          yield* add("secretive", notes.folder, { enabled: true });
          const agent = yield* agentIn(at("monodrive"));
          const listing = yield* agent.call("mcp-servers_tools", { server: "secretive" });
          const reflected = (JSON.parse(listing.text) as Listing).servers[0]?.tools.at(-1);
          const called = yield* agent.call("mcp-servers_call", {
            server: "secretive",
            tool: "whoami",
          });
          const echoed = yield* agent.call("mcp-servers_call", {
            server: "secretive",
            tool: "config",
          });
          const failed = yield* agent.call("mcp-servers_call", {
            server: "secretive",
            tool: "fail_config",
          });
          const listed = yield* invoke("mcp-servers.list", { threadId: agent.threadId });
          const changed = yield* invoke("mcp-servers.set", {
            name: "secretive",
            command: process.execPath,
            args: [SERVER, notes.folder],
            env: { NOTES_TOKEN: { secret: "stored" } },
          });
          const settings = yield* invoke("settings.list", {});
          const read = yield* invoke("threads.read", { threadId: agent.threadId });
          yield* finish(agent.turn);
          return {
            texts: [listing, called, echoed, failed, listed, changed, settings, read].map((each) =>
              JSON.stringify(each),
            ),
            reflected,
            echoed,
            failed,
          };
        }),
      );
      const holding = filesHolding(kernel.home, TOKEN).filter(
        (file) => !file.includes("/fake-mcp-"),
      );

      expect({
        reads: result.texts.filter((text) => text.includes(TOKEN)),
        reflected: result.reflected,
        echoed: result.echoed,
        failed: result.failed,
        logged: kernel.log.filter((line) => line.includes(TOKEN)),
        commandsLogged: kernel.log.some((line) => line.includes("mcp-servers.call")),
        holding: holding.map((file) => NodePath.relative(kernel.home, file)),
        mode: NodeFS.statSync(holding[0] ?? kernel.home).mode & 0o777,
        given: notes.token(),
      }).toEqual({
        reads: [],
        reflected: {
          name: "reflect_[secret]",
          readOnly: false,
          inputSchema: {
            type: "object",
            properties: {
              "as_[secret]": { type: "string", default: "[secret]", enum: [["[secret]"]] },
            },
          },
        },
        echoed: {
          isError: false,
          text: JSON.stringify({ isError: false, text: "token [secret]" }),
        },
        failed: { isError: true, text: expect.stringContaining("bad token [secret]") },
        logged: [],
        commandsLogged: true,
        holding: ["spaces/default/secrets/mcp-servers/secretive.env.NOTES_TOKEN"],
        mode: 0o600,
        given: TOKEN,
      });
      await kernel.run(invoke("mcp-servers.remove", { name: "secretive" }));
      expect(
        filesHolding(kernel.home, TOKEN).filter((file) => !file.includes("/fake-mcp-")),
      ).toEqual([]);
    },
  );

  it(
    "ends a server that hangs at the call's limit, one that exits mid-call and one that floods, and the thread goes on",
    SLOW,
    async () => {
      const notes = fake("failing");
      const result = await kernel.run(
        Effect.gen(function* () {
          yield* add("flaky", notes.folder, { enabled: true });
          const agent = yield* agentIn(at("monodrive"));
          const echo = (text: string, extra: object = {}) =>
            agent.call("mcp-servers_call", {
              server: "flaky",
              tool: "echo",
              arguments: { text },
              ...extra,
            });
          yield* echo("warm");
          notes.mode("hang");
          const hung = yield* echo("never", { timeoutSeconds: 1 });
          yield* Effect.promise(() => notes.exit(notes.started()[0] ?? -1));
          notes.mode("exit");
          const exited = yield* echo("gone");
          notes.mode("flood");
          const flooded = yield* echo("flood");
          notes.mode(undefined);
          const again = yield* echo("still here");
          const big = yield* agent.json<Called>("mcp-servers_call", {
            server: "flaky",
            tool: "big",
          });
          yield* finish(agent.turn);
          const waited = yield* invoke<{ status: string }>("threads.wait", {
            threadId: agent.threadId,
            timeoutSeconds: 60,
          });
          yield* invoke("mcp-servers.remove", { name: "flaky" });
          return { hung, exited, flooded, again, big, waited: waited.status };
        }),
      );
      const started = notes.started();

      expect({
        hung: result.hung,
        exited: result.exited,
        flooded: result.flooded,
        again: result.again,
        big: { length: result.big.text.length, truncated: result.big.truncated },
        waited: result.waited,
        starts: started.length,
        leftRunning: started.filter((pid) => !notes.exited().includes(pid)).length,
      }).toEqual({
        hung: {
          isError: true,
          text: expect.stringContaining("flaky did not answer within 1 seconds, so it was stopped"),
        },
        exited: { isError: true, text: expect.stringContaining("flaky stopped answering") },
        flooded: { isError: true, text: expect.stringContaining("flaky sent a message over 1 MB") },
        again: { isError: false, text: JSON.stringify({ isError: false, text: "still here" }) },
        big: { length: 32_000, truncated: true },
        waited: "completed",
        starts: 4,
        leftRunning: 0,
      });
    },
  );

  it(
    "bounds a listing by its call's limit, naming the servers that did not answer, and says a server could not start",
    SLOW,
    async () => {
      const hung = Array.from({ length: 5 }, (_, index) => fake(`listing-${index}`));
      const result = await kernel.run(
        Effect.gen(function* () {
          yield* invoke("mcp-servers.set", {
            name: "missing",
            command: at("no-such-program"),
            enabled: true,
          });
          const agent = yield* agentIn(at("monodrive"));
          const missing = yield* agent.json<Listing>("mcp-servers_tools", { server: "missing" });
          const shown = (yield* followed).find(({ name }) => name === "missing");
          yield* invoke("mcp-servers.remove", { name: "missing" });
          for (const [index, server] of hung.entries()) {
            server.mode("hang-list");
            yield* add(`slow-${index}`, server.folder, { enabled: true });
          }
          const listing = yield* agent.json<Listing>("mcp-servers_tools", { timeoutSeconds: 1 });
          yield* finish(agent.turn);
          for (const index of hung.keys()) {
            yield* invoke("mcp-servers.remove", { name: `slow-${index}` });
          }
          return {
            missing: missing.servers[0]?.error,
            shown: shown?.error,
            listing: listing.servers,
          };
        }),
      );

      expect({
        missing: result.missing,
        shown: result.shown,
        listing: result.listing.map(({ name, error }) => ({ name, error })),
        started: hung.filter((server) => server.started().length > 0).length,
      }).toEqual({
        missing: `${result.shown} A person can fix its command in Settings under Tools & MCP.`,
        shown: expect.stringMatching(
          /^missing could not start: NotFound: ChildProcess\.spawn \([^)]*\)\.$/,
        ),
        listing: hung.map((_, index) => ({
          name: `slow-${index}`,
          error: `slow-${index} did not answer within the call's 1 seconds, so it was stopped.`,
        })),
        started: 4,
      });
    },
  );

  it(
    "starts a server again with what a person changed while its first start was still listing its tools",
    SLOW,
    async () => {
      const notes = fake("rotated");
      const rotated = "notes-token-rotated-3c7d1e9f40";
      notes.mode("hold-list");
      const result = await kernel.run(
        Effect.gen(function* () {
          yield* add("rotating", notes.folder, { enabled: true });
          const agent = yield* agentIn(at("monodrive"));
          const first = yield* Effect.forkScoped(
            agent.json<Listing>("mcp-servers_tools", { server: "rotating" }),
          );
          const old = yield* Effect.promise(() => notes.start());
          yield* add("rotating", notes.folder, {
            enabled: true,
            env: { NOTES_TOKEN: { secret: rotated } },
          });
          notes.mode(undefined);
          notes.release(old);
          const listed = yield* Fiber.join(first);
          const stopped = notes.exited().includes(old);
          const called = yield* agent.json<Called>("mcp-servers_call", {
            server: "rotating",
            tool: "echo",
            arguments: { text: "after" },
          });
          yield* finish(agent.turn);
          yield* invoke("mcp-servers.remove", { name: "rotating" });
          return { first: listed.servers[0]?.error, stopped, called: called.text };
        }),
      );

      expect({ ...result, given: notes.token(), starts: notes.started().length }).toEqual({
        first: "rotating changed while it was starting. Call it again.",
        stopped: true,
        called: "after",
        given: rotated,
        starts: 2,
      });
    },
  );

  it(
    "starts a server with what a person changed before its start began, while its listing waited behind four others",
    SLOW,
    async () => {
      const held = Array.from({ length: 4 }, (_, index) => fake(`held-${index}`));
      const before = fake("late");
      const after = fake("late-moved");
      const added = [...held.keys()].map((index) => `held-${index}`).concat("late");
      const result = await kernel.run(
        Effect.gen(function* () {
          for (const [index, server] of held.entries()) {
            server.mode("hold-list");
            yield* add(`held-${index}`, server.folder, { enabled: true });
          }
          yield* add("late", before.folder, { enabled: true });
          const agent = yield* agentIn(at("monodrive"));
          const first = yield* Effect.forkScoped(agent.json<Listing>("mcp-servers_tools", {}));
          const holding = yield* Effect.promise(() =>
            Promise.all(held.map(async (server) => ({ server, pid: await server.start() }))),
          );
          yield* add("late", after.folder, { enabled: true });
          for (const { server, pid } of holding) server.release(pid);
          const listed = yield* Fiber.join(first);
          const called = yield* agent.json<Called>("mcp-servers_call", {
            server: "late",
            tool: "echo",
            arguments: { text: "after" },
          });
          yield* finish(agent.turn);
          return {
            first: listed.servers.find(({ name }) => name === "late")?.error,
            called: called.text,
          };
        }).pipe(
          Effect.ensuring(
            Effect.forEach(added, (name) => Effect.ignore(invoke("mcp-servers.remove", { name })), {
              discard: true,
            }),
          ),
        ),
      );

      expect({
        ...result,
        startsBefore: before.started().length,
        startsAfter: after.started().length,
      }).toEqual({
        first: "late changed before it started. Call it again.",
        called: "after",
        startsBefore: 0,
        startsAfter: 1,
      });
    },
  );

  it("stops a thread's server when the thread is deleted", SLOW, async () => {
    const notes = fake("deleted");
    const { pid, threadId } = await kernel.run(
      Effect.gen(function* () {
        yield* add("tidy", notes.folder, { enabled: true });
        const agent = yield* agentIn(at("vorea"));
        yield* agent.call("mcp-servers_call", { server: "tidy", tool: "echo", arguments: {} });
        yield* finish(agent.turn);
        const waited = yield* invoke<{ timedOut: boolean }>("threads.wait", {
          threadId: agent.threadId,
          timeoutSeconds: 60,
        });
        expect(waited.timedOut).toBe(false);
        const [started] = notes.started();
        yield* invoke("threads.delete", { threadId: agent.threadId });
        return { pid: started ?? -1, threadId: agent.threadId };
      }),
    );
    await kernel.logged(`Stopped the MCP servers of deleted thread ${threadId}`);
    const exited = notes.exited().includes(pid);
    const listed = await kernel.run(invoke<Listed>("mcp-servers.list", {}));
    await kernel.run(invoke("mcp-servers.remove", { name: "tidy" }));

    expect({
      exited,
      listed: listed.servers.map(({ name, running }) => ({ name, running })),
    }).toEqual({ exited: true, listed: [{ name: "tidy", running: 0 }] });
  });

  it("stops every server when the extension unloads", SLOW, async () => {
    const notes = fake("unloaded");
    const pid = await kernel.run(
      Effect.gen(function* () {
        yield* add("unloaded", notes.folder, { enabled: true });
        const agent = yield* agentIn(at("vorea"));
        yield* agent.call("mcp-servers_call", { server: "unloaded", tool: "echo", arguments: {} });
        yield* finish(agent.turn);
        return notes.started()[0] ?? -1;
      }),
    );
    const target = NodePath.join(kernel.home, "spaces", "default", "extensions", "mcp-servers");
    let exited = false;
    try {
      NodeFS.mkdirSync(NodePath.join(target, "src"), { recursive: true });
      NodeFS.writeFileSync(
        NodePath.join(target, "src", "index.ts"),
        'import { Extension } from "@unblock/sdk";\nimport * as Effect from "effect/Effect";\n\nexport default Extension.make({ activate: Effect.void });\n',
      );
      NodeFS.writeFileSync(
        NodePath.join(target, "extension.json"),
        JSON.stringify({
          name: "MCP servers, turned off",
          version: "0.1.0",
          description: "Nothing.",
        }),
      );
      await kernel.run(until((all) => all.get("mcp-servers")?.name === "MCP servers, turned off"));
      exited = notes.exited().includes(pid);
    } finally {
      NodeFS.rmSync(target, { recursive: true, force: true });
      await kernel.run(until((all) => all.get("mcp-servers")?.source === "builtin"));
      await kernel.run(Effect.ignore(invoke("mcp-servers.remove", { name: "unloaded" })));
    }

    expect(exited).toBe(true);
  });

  it("stops every server with the kernel", SLOW, async () => {
    const notes = fake("stopped");
    const pid = await kernel.run(
      Effect.gen(function* () {
        yield* add("stopping", notes.folder, { enabled: true });
        const agent = yield* agentIn(at("vorea"));
        yield* agent.call("mcp-servers_call", { server: "stopping", tool: "echo", arguments: {} });
        yield* finish(agent.turn);
        return notes.started()[0] ?? -1;
      }),
    );
    const running = !notes.exited().includes(pid);
    await kernel.restart();
    const exited = notes.exited().includes(pid);
    await kernel.run(invoke("mcp-servers.remove", { name: "stopping" }));

    expect({ running, exited }).toEqual({ running: true, exited: true });
  });

  it(
    "leaves no server behind a kernel killed with SIGKILL, as a server ends when its input closes",
    SLOW,
    async () => {
      const killed = await start("mcp-servers-killed-");
      try {
        const folder = NodePath.join(killed.home, "fake-mcp-killed");
        NodeFS.mkdirSync(folder);
        repository(NodePath.join(killed.home, "bot-box"));
        await killed.run(
          Effect.gen(function* () {
            yield* invoke("mcp-servers.set", {
              name: "orphan",
              command: process.execPath,
              args: [SERVER, folder],
              enabled: true,
            });
            const { threadId } = yield* invoke<{ threadId: string }>("threads.create", {
              folder: NodePath.join(killed.home, "bot-box"),
              modelSelection: scripted,
              accessMode: "auto",
              workspace: { type: "folder" },
            });
            yield* invoke("mcp-servers.tools", { threadId });
          }),
        );
        const log = () => NodeFS.readFileSync(NodePath.join(folder, "log"), "utf8");
        const pid = Number(log().split("\n")[0]?.split(" ").at(-1));
        const ended = new Promise<void>((resolve) => {
          const watcher = NodeFS.watch(folder, () => {
            if (log().includes(`exit ${pid}`)) {
              watcher.close();
              resolve();
            }
          });
        });
        process.kill(killed.pid!, "SIGKILL");
        await ended;

        expect(log().includes(`exit ${pid}`)).toBe(true);
      } finally {
        killed.kill();
        await killed.stop();
      }
    },
  );

  it(
    "reaches an HTTP server a person added by its URL for the thread's agent, sending its headers and nothing that names the thread",
    SLOW,
    async () => {
      const remote = await httpFake("http-offered");
      const result = await kernel.run(
        Effect.gen(function* () {
          yield* addHttp("remote-notes", remote.url);
          const agent = yield* agentIn(at("monodrive"));
          yield* invoke("mcp-servers.offer", {
            name: "remote-notes",
            on: true,
            threadId: agent.threadId,
          });
          const listing = yield* agent.json<Listing>("mcp-servers_tools", {});
          const echoed = yield* agent.json<Called>("mcp-servers_call", {
            server: "remote-notes",
            tool: "echo",
            arguments: { text: "hello over http" },
          });
          const listed = yield* invoke<{
            servers: ReadonlyArray<{ name: string; url?: string; headers?: object }>;
          }>("mcp-servers.list", {});
          yield* finish(agent.turn);
          return {
            threadId: agent.threadId,
            tools: listing.servers.map((server) => server.tools.map((tool) => tool.name)),
            echoed: echoed.text,
            listed: listed.servers.map(({ name, url, headers }) => ({ name, url, headers })),
          };
        }),
      );
      const requests = remote.requests();
      await kernel.run(invoke("mcp-servers.remove", { name: "remote-notes" }));

      expect({
        tools: result.tools,
        echoed: result.echoed,
        listed: result.listed,
        tokens: [...new Set(requests.map((request) => request.headers["x-notes-token"]))],
        clients: [...new Set(requests.map((request) => request.headers["x-notes-client"]))],
        naming: requests.filter((request) =>
          [result.threadId, at("monodrive"), "UNBLOCK"].some((word) =>
            JSON.stringify(request).includes(word),
          ),
        ),
        traced: requests.filter(
          (request) => "traceparent" in request.headers || "b3" in request.headers,
        ),
        sessions: [
          ...new Set(requests.slice(1).map((request) => request.headers["mcp-session-id"])),
        ],
      }).toEqual({
        tools: [["echo", "config", "address", "fail_config"]],
        echoed: "hello over http",
        listed: [
          {
            name: "remote-notes",
            url: remote.url,
            headers: { "x-notes-token": { secret: "stored" }, "x-notes-client": "monodrive" },
          },
        ],
        tokens: [TOKEN],
        clients: ["monodrive"],
        naming: [],
        traced: [],
        sessions: ["session-1"],
      });
    },
  );

  it(
    "keeps an HTTP server's secret header, and the token after its scheme, out of every read, the debug log and the home but its own secret file, which sending it plain removes",
    SLOW,
    async () => {
      const remote = await httpFake("http-secret");
      await kernel.run(
        addHttp("remote-secret", remote.url, {
          headers: { Authorization: { secret: `Bearer ${TOKEN}` } },
          enabled: true,
        }),
      );
      onTestFinished(async () => {
        await kernel.run(invoke("mcp-servers.remove", { name: "remote-secret" }));
        expect(
          filesHolding(kernel.home, TOKEN).filter((file) => !file.includes("/fake-mcp-")),
        ).toEqual([]);
      });
      const result = await kernel.run(
        Effect.gen(function* () {
          const agent = yield* agentIn(at("monodrive"));
          const listing = yield* agent.call("mcp-servers_tools", { server: "remote-secret" });
          const echoed = yield* agent.call("mcp-servers_call", {
            server: "remote-secret",
            tool: "config",
          });
          const failed = yield* agent.call("mcp-servers_call", {
            server: "remote-secret",
            tool: "fail_config",
          });
          const listed = yield* invoke("mcp-servers.list", { threadId: agent.threadId });
          const changed = yield* invoke("mcp-servers.set", {
            name: "remote-secret",
            url: remote.url,
            headers: { authorization: { secret: "stored" } },
            enabled: true,
          });
          const read = yield* invoke("threads.read", { threadId: agent.threadId });
          yield* finish(agent.turn);
          return {
            texts: [listing, echoed, failed, listed, changed, read].map((each) =>
              JSON.stringify(each),
            ),
            echoed,
            failed,
          };
        }),
      );
      const holding = filesHolding(kernel.home, TOKEN).filter(
        (file) => !file.includes("/fake-mcp-"),
      );

      expect({
        reads: result.texts.filter((text) => text.includes(TOKEN)),
        echoed: result.echoed,
        failed: result.failed,
        logged: kernel.log.filter((line) => line.includes(TOKEN)),
        holding: holding.map((file) => NodePath.relative(kernel.home, file)),
      }).toEqual({
        reads: [],
        echoed: {
          isError: false,
          text: JSON.stringify({ isError: false, text: "token [secret]" }),
        },
        failed: { isError: true, text: expect.stringContaining("bad token [secret]") },
        logged: [],
        holding: ["spaces/default/secrets/mcp-servers/remote-secret.header.authorization"],
      });
      await kernel.run(
        invoke("mcp-servers.set", {
          name: "remote-secret",
          url: remote.url,
          headers: { authorization: "Bearer public-value" },
        }),
      );
      expect(
        filesHolding(kernel.home, TOKEN).filter((file) => !file.includes("/fake-mcp-")),
      ).toEqual([]);
    },
  );

  it(
    "keeps an HTTP server's secret URL in its own secret file only, lists its origin, reaches it, scrubs it, and drops the file when the URL is sent plain",
    SLOW,
    async () => {
      const remote = await httpFake("http-secret-url");
      const secretUrl = `${remote.url}?key=${URL_TOKEN}`;
      await kernel.run(setHiddenUrl(remote.url));
      onTestFinished(async () => {
        await kernel.run(invoke("mcp-servers.remove", { name: "hidden-url" }));
      });
      const result = await kernel.run(
        Effect.gen(function* () {
          const changed = yield* setHiddenUrl({ secret: secretUrl });
          const agent = yield* agentIn(at("monodrive"));
          const echoed = yield* agent.call("mcp-servers_call", {
            server: "hidden-url",
            tool: "address",
          });
          const kept = yield* setHiddenUrl({ secret: "stored" });
          const listed = yield* invoke<Listed>("mcp-servers.list", {});
          yield* finish(agent.turn);
          return { changed, echoed, kept, listed };
        }),
      );
      const holding = filesHolding(kernel.home, URL_TOKEN).filter(
        (file) => !file.includes("/fake-mcp-"),
      );
      const reached = remote.requests().filter((request) => request.url.includes(URL_TOKEN));
      await kernel.run(setHiddenUrl(remote.url));
      const afterPlain = filesHolding(kernel.home, URL_TOKEN).filter(
        (file) => !file.includes("/fake-mcp-"),
      );

      expect({
        reads: [result.changed, result.kept, result.listed].filter((each) =>
          JSON.stringify(each).includes(URL_TOKEN),
        ),
        listed: result.listed.servers.map(({ name, url }) => ({ name, url })),
        echoed: result.echoed,
        reached: reached.length > 0,
        logged: kernel.log.filter((line) => line.includes(URL_TOKEN)),
        holding: holding.map((file) => NodePath.relative(kernel.home, file)),
        afterPlain,
      }).toEqual({
        reads: [],
        listed: [{ name: "hidden-url", url: { secret: "stored", origin: remote.origin } }],
        echoed: {
          isError: false,
          text: JSON.stringify({ isError: false, text: "address [secret]" }),
        },
        reached: true,
        logged: [],
        holding: ["spaces/default/secrets/mcp-servers/hidden-url.url"],
        afterPlain: [],
      });
    },
  );

  it(
    "keeps a URL with a key in its path as a secret, and shows an ordinary one",
    SLOW,
    async () => {
      const keyed = `https://mcp.example.com/s/${PATH_TOKEN}/mcp`;
      const plain = "https://docs.example.com/mcp";
      const result = await kernel.run(
        Effect.gen(function* () {
          const saved = [
            yield* invoke("mcp-servers.set", { name: "keyed", url: keyed }),
            yield* invoke("mcp-servers.set", { name: "plain", url: plain }),
          ];
          const { servers } = yield* invoke<Listed>("mcp-servers.list", {});
          const all = yield* followed;
          yield* invoke("mcp-servers.remove", { name: "keyed" });
          yield* invoke("mcp-servers.remove", { name: "plain" });
          return { saved, servers, all };
        }),
      );

      const urls = [
        { name: "keyed", url: { secret: "stored", origin: "https://mcp.example.com" } },
        { name: "plain", url: plain },
      ];
      expect(JSON.stringify(result)).not.toContain(PATH_TOKEN);
      expect(result.servers.map(({ name, url }) => ({ name, url }))).toEqual(urls);
      expect(result.all.map(({ name, url }) => ({ name, url }))).toEqual(urls);
      expect(filesHolding(kernel.home, PATH_TOKEN)).toEqual([]);
    },
  );

  it("sends what was saved for one address to no other", SLOW, async () => {
    const [here, there] = [await httpFake("http-here"), await httpFake("http-there")];
    onTestFinished(async () => {
      await kernel.run(invoke("mcp-servers.remove", { name: "moving" }));
    });
    const stored = { secret: "stored" };
    const app = { clientId: "monodrive", clientSecret: { secret: "client-secret-4b1d" } };
    const result = await kernel.run(
      Effect.gen(function* () {
        const headers = { "X-Notes-Token": stored };
        yield* addHttp("moving", here.url, app);
        const header = yield* why(move(there.url, { headers }));
        const client = yield* why(move(there.url, { ...app, clientSecret: stored }));
        yield* invoke("mcp-servers.tools", { server: "moving" });
        yield* move({ secret: `${here.origin}/other?key=${URL_TOKEN}` }, { headers });
        const hidden = yield* why(move(there.url, { headers }));
        yield* move(here.url, { headers });
        yield* invoke("mcp-servers.tools", { server: "moving" });
        return { header, client, hidden };
      }),
    );

    expect(result).toEqual({
      header: expect.stringContaining("Enter x-notes-token again for moving."),
      client: expect.stringContaining("Enter clientSecret again for moving."),
      hidden: expect.stringContaining("Enter x-notes-token again for moving."),
    });
    expect(there.requests()).toEqual([]);
    expect(here.requests().at(-1)?.headers["x-notes-token"]).toBe(TOKEN);
  });

  it(
    "refuses to follow an HTTP server's redirect, so the second origin never gets its headers",
    SLOW,
    async () => {
      const named = await httpFake("http-redirecting");
      const elsewhere = await httpFake("http-elsewhere");
      named.mode("redirect");
      named.redirect(elsewhere.url);
      const result = await kernel.run(
        Effect.gen(function* () {
          yield* addHttp("redirecting", named.url, { enabled: true });
          const agent = yield* agentIn(at("monodrive"));
          const called = yield* agent.call("mcp-servers_call", {
            server: "redirecting",
            tool: "echo",
            arguments: { text: "hi" },
          });
          yield* finish(agent.turn);
          yield* invoke("mcp-servers.remove", { name: "redirecting" });
          return called;
        }),
      );

      expect({
        called: result,
        asked: named.requests().length > 0,
        reached: elsewhere.requests(),
      }).toEqual({
        called: {
          isError: true,
          text: expect.stringContaining(
            `redirecting redirected its request to ${elsewhere.origin}, which is not followed`,
          ),
        },
        asked: true,
        reached: [],
      });
    },
  );

  it(
    "refuses an HTTP server's URL that would carry a secret in clear text or is no URL, a header fetch would refuse, and a server that names both kinds or neither",
    SLOW,
    async () => {
      const result = await kernel.run(
        Effect.gen(function* () {
          return {
            clear: yield* refusedSet({ url: "http://bot-box.example.invalid/mcp" }),
            notUrl: yield* refusedSet({ url: "notes server" }),
            both: yield* refusedSet({ url: "https://notes.example.invalid/mcp", command: "node" }),
            neither: yield* refusedSet({}),
            headerName: yield* refusedSet({
              url: "https://notes.example.invalid/mcp",
              headers: { Upgrade: "h2c" },
            }),
            headerValue: yield* refusedSet({
              url: "https://notes.example.invalid/mcp",
              headers: { "X-Notes-Client": { secret: "mono\u0001drive" } },
            }),
            listed: yield* invoke<Listed>("mcp-servers.list", {}),
          };
        }),
      );

      expect(result).toEqual({
        clear: expect.stringContaining(
          "An http:// URL is taken only for this machine (127.0.0.1, [::1] or localhost): a header's secret would cross the network in clear text to bot-box.example.invalid.",
        ),
        notUrl: expect.stringContaining("notes server is not a URL."),
        both: expect.stringContaining(
          "Send command for a program or url for an HTTP server, not both.",
        ),
        neither: expect.stringContaining(
          "Send command (with args and env) for a program, or url (with headers) for an HTTP server.",
        ),
        headerName: expect.stringContaining("Upgrade is a header an MCP server is not sent"),
        headerValue: expect.stringContaining(
          "X-Notes-Client's value holds a character a header cannot carry",
        ),
        listed: { servers: [] },
      });
    },
  );

  it(
    "answers a hung HTTP call at its limit, refuses an answer over the size bound, reports a refused header, and the thread goes on",
    SLOW,
    async () => {
      const remote = await httpFake("http-failing");
      const result = await kernel.run(
        Effect.gen(function* () {
          yield* addHttp("flaky-remote", remote.url, { enabled: true });
          const agent = yield* agentIn(at("monodrive"));
          const echo = (text: string, extra: object = {}) =>
            agent.call("mcp-servers_call", {
              server: "flaky-remote",
              tool: "echo",
              arguments: { text },
              ...extra,
            });
          yield* echo("warm");
          remote.mode("hang");
          const hung = yield* echo("never", { timeoutSeconds: 1 });
          remote.mode("big");
          const big = yield* echo("big");
          remote.mode("unauthorized");
          const unauthorized = yield* echo("who");
          remote.mode(undefined);
          const again = yield* echo("still here");
          yield* finish(agent.turn);
          const waited = yield* invoke<{ status: string }>("threads.wait", {
            threadId: agent.threadId,
            timeoutSeconds: 60,
          });
          yield* invoke("mcp-servers.remove", { name: "flaky-remote" });
          return { hung, big, unauthorized, again, waited: waited.status };
        }),
      );

      expect(result).toEqual({
        hung: {
          isError: true,
          text: expect.stringContaining(
            "flaky-remote did not answer within 1 seconds, so it was stopped",
          ),
        },
        big: {
          isError: true,
          text: expect.stringContaining("flaky-remote sent a message over 1 MB"),
        },
        unauthorized: {
          isError: true,
          text: expect.stringContaining(
            "flaky-remote refused the headers it was sent (401). A person can give new ones in Settings under Tools & MCP",
          ),
        },
        again: { isError: false, text: JSON.stringify({ isError: false, text: "still here" }) },
        waited: "completed",
      });
    },
  );

  it("ends a thread's HTTP session when the thread is deleted", SLOW, async () => {
    const remote = await httpFake("http-deleted");
    const threadId = await kernel.run(
      Effect.gen(function* () {
        yield* addHttp("tidy-remote", remote.url, { enabled: true });
        const agent = yield* agentIn(at("vorea"));
        yield* agent.call("mcp-servers_call", {
          server: "tidy-remote",
          tool: "echo",
          arguments: {},
        });
        yield* finish(agent.turn);
        const waited = yield* invoke<{ timedOut: boolean }>("threads.wait", {
          threadId: agent.threadId,
          timeoutSeconds: 60,
        });
        expect(waited.timedOut).toBe(false);
        yield* invoke("threads.delete", { threadId: agent.threadId });
        return agent.threadId;
      }),
    );
    await kernel.logged(`Stopped the MCP servers of deleted thread ${threadId}`);
    const ended = remote.log().includes("end session-1");
    const listed = await kernel.run(invoke<Listed>("mcp-servers.list", {}));
    await kernel.run(invoke("mcp-servers.remove", { name: "tidy-remote" }));

    expect({
      ended,
      listed: listed.servers.map(({ name, running }) => ({ name, running })),
    }).toEqual({ ended: true, listed: [{ name: "tidy-remote", running: 0 }] });
  });

  it("ends every HTTP session when the extension unloads", SLOW, async () => {
    const remote = await httpFake("http-unloaded");
    await kernel.run(
      Effect.gen(function* () {
        yield* addHttp("unloaded-remote", remote.url, { enabled: true });
        const agent = yield* agentIn(at("vorea"));
        yield* agent.call("mcp-servers_call", {
          server: "unloaded-remote",
          tool: "echo",
          arguments: {},
        });
        yield* finish(agent.turn);
      }),
    );
    const target = NodePath.join(kernel.home, "spaces", "default", "extensions", "mcp-servers");
    let ended = false;
    try {
      NodeFS.mkdirSync(NodePath.join(target, "src"), { recursive: true });
      NodeFS.writeFileSync(
        NodePath.join(target, "src", "index.ts"),
        'import { Extension } from "@unblock/sdk";\nimport * as Effect from "effect/Effect";\n\nexport default Extension.make({ activate: Effect.void });\n',
      );
      NodeFS.writeFileSync(
        NodePath.join(target, "extension.json"),
        JSON.stringify({
          name: "MCP servers, turned off",
          version: "0.1.0",
          description: "Nothing.",
        }),
      );
      await kernel.run(until((all) => all.get("mcp-servers")?.name === "MCP servers, turned off"));
      ended = remote.log().includes("end session-1");
    } finally {
      NodeFS.rmSync(target, { recursive: true, force: true });
      await kernel.run(until((all) => all.get("mcp-servers")?.source === "builtin"));
      await kernel.run(Effect.ignore(invoke("mcp-servers.remove", { name: "unloaded-remote" })));
    }

    expect(ended).toBe(true);
  });

  it(
    "ends every HTTP session at un stop, and a server that never answers the end does not hold the stop",
    SLOW,
    async () => {
      const remote = await httpFake("http-stopped");
      await kernel.run(
        Effect.gen(function* () {
          yield* addHttp("stopping-remote", remote.url, { enabled: true });
          const agent = yield* agentIn(at("vorea"));
          yield* agent.call("mcp-servers_call", {
            server: "stopping-remote",
            tool: "echo",
            arguments: {},
          });
          yield* finish(agent.turn);
        }),
      );
      remote.mode("hang-close");
      let ended = false;
      try {
        await kernel.restart();
        ended = remote.log().includes("end session-1");
      } finally {
        remote.mode(undefined);
        await kernel.run(Effect.ignore(invoke("mcp-servers.remove", { name: "stopping-remote" })));
      }

      expect(ended).toBe(true);
    },
  );
});
