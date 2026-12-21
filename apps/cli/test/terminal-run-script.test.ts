import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import * as KernelClient from "@unblock/client";
import type { Caller } from "@unblock/contracts/caller";
import type { CommandEntry } from "@unblock/contracts/command";
import type { ExtensionStatus } from "@unblock/contracts/extension";
import * as Run from "../../../extensions/terminal/src/run.ts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";

import * as Identity from "../src/identity.ts";
import * as Remote from "../src/remote.ts";
import { connect } from "./http-mcp.ts";
import { invoke, invokeAs, repository, scripted, start, why } from "./scripted-kernel.ts";
import { overMcp } from "./stdio-mcp.ts";
import { SYSTEM_SHELL } from "./system-shell.ts";
import { runOptions } from "./test-signal.ts";

const MAIN = NodeURL.fileURLToPath(new URL("../src/main.ts", import.meta.url));
const SLOW = { timeout: 120_000 };

interface Terminal {
  readonly threadId: string;
  readonly terminalId: number;
  readonly cwd: string;
  readonly status: string;
  readonly openedBy: string;
}

interface RanScript {
  readonly terminalId: number;
  readonly scriptId: string;
  readonly scriptName: string;
  readonly exitCode: number | null;
  readonly output: string;
  readonly truncated: boolean;
  readonly timedOut: boolean;
  readonly controlTaken: boolean;
}

interface Project {
  readonly id: string;
  readonly workspaceRoot: string;
}

interface Turn {
  readonly turn: number;
  readonly environment: Record<string, string>;
  readonly mcp?: { readonly url: string; readonly authorization: string };
}

const WatchItem = Schema.Union([
  Schema.Struct({ type: Schema.Literal("snapshot"), attachmentId: Schema.String }),
  Schema.Struct({ type: Schema.Literal("output"), data: Schema.String }),
  Schema.Struct({ type: Schema.Literals(["controller", "resized", "title", "exited"]) }),
]);
const decodeWatchItem = Schema.decodeUnknownSync(WatchItem);

let kernel: Awaited<ReturnType<typeof start>>;
const work = () => `${kernel.home}-work`;
const at = (...parts: Array<string>) => NodePath.join(work(), ...parts);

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

const watch = (input: object) =>
  Effect.gen(function* () {
    const client = yield* KernelClient.KernelClient;
    const stream = client["stream.subscribe"]({ id: "terminal.output", input });
    const items = yield* Stream.toQueue(stream, { capacity: "unbounded" });
    let text = "";
    const next = Effect.map(Queue.take(items), ({ item }) => {
      const parsed = decodeWatchItem(item);
      if (parsed.type === "output") text += Buffer.from(parsed.data, "base64").toString();
      return parsed;
    });
    const waitFor = (predicate: (item: typeof WatchItem.Type) => boolean) =>
      Effect.gen(function* () {
        while (true) {
          const entry = yield* next;
          if (predicate(entry)) return entry;
        }
      });
    return {
      attachment: Effect.map(
        waitFor((item) => item.type === "snapshot"),
        (item) => (item.type === "snapshot" ? item.attachmentId : ""),
      ),
      shows: (needle: string) => waitFor(() => text.includes(needle)),
    };
  });

const script = (id: string, name: string, command: string) => ({
  id,
  name,
  command,
  icon: "play" as const,
  runOnWorktreeCreate: false,
});

const linkAs = (name: string, level: "auto-accept-edits" | "full-access") =>
  Effect.gen(function* () {
    yield* invoke("settings.set", {
      id: "machines.listen",
      value: { enabled: true, host: "127.0.0.1", port: 0 },
    });
    const { listen } = yield* invoke<{ listen: { url?: string } }>("machines.status", {});
    const { code } = yield* invoke<{ code: string }>("machines.pair", {
      kind: "link",
      level,
    });
    const key = yield* Effect.orDie(Identity.load(at("links", `${name}.key`)));
    const linked = yield* Effect.orDie(
      Remote.connect({
        url: listen.url ?? "",
        key,
        pin: { _tag: "Code", fingerprint: code.split("-")[1] ?? "" },
        open: { _tag: "Redeem", code, name },
      }),
    );
    const client = Context.get(linked.client, KernelClient.KernelClient);
    return {
      list: () => client["command.list"](),
      invoke: <A>(id: string, input: object) =>
        client["command.invoke"]({ id, input }) as Effect.Effect<
          A,
          Effect.Error<ReturnType<(typeof client)["command.invoke"]>>
        >,
    };
  });

beforeAll(async () => {
  kernel = await start("terminal-run-script-");
  NodeFS.mkdirSync(work(), { recursive: true });
  await kernel.run(until(activeTerminal));
  await kernel.run(invoke("settings.set", { id: "terminal.shell", value: SYSTEM_SHELL }));
});

afterAll(async () => {
  await kernel.stop();
  NodeFS.rmSync(work(), { recursive: true, force: true });
});

describe("terminal.runScript", () => {
  it(
    "runs saved project scripts in project-root and dedicated worktree threads, reads updates on demand, and never executes caller-supplied commands, cwd, cross-project scripts, or unsaved project-file scripts",
    SLOW,
    async () => {
      const repoA = repository(at("unblock-a"), {
        ".un/project.json": JSON.stringify({
          scripts: [{ name: "FromFile", command: "printf 'from-file\\n'" }],
        }),
      });
      const repoB = repository(at("monodrive-b"));
      const decoyDir = at("decoy-dir");
      NodeFS.mkdirSync(decoyDir, { recursive: true });

      const result = await kernel.run(
        Effect.gen(function* () {
          const { project: projectA } = yield* invoke<{ project: Project }>("projects.add", {
            folder: repoA,
          });
          const { project: projectB } = yield* invoke<{ project: Project }>("projects.add", {
            folder: repoB,
          });
          yield* invoke("projects.update", {
            projectId: projectA.id,
            scripts: [
              script("where", "Where am I", "printf 'saved-v1\\n'; pwd; (exit 4)"),
              script("only-a", "Only A", "printf 'from-a\\n'"),
            ],
          });
          yield* invoke("projects.update", {
            projectId: projectB.id,
            scripts: [script("only-b", "Only B", "printf 'from-b\\n'")],
          });

          const rootThread = yield* invoke<{ threadId: string; worktreePath: string | null }>(
            "threads.create",
            {
              folder: repoA,
              modelSelection: scripted,
              accessMode: "full-access",
              workspace: { type: "folder" },
            },
          );
          const worktreeThread = yield* invoke<{ threadId: string; worktreePath: string | null }>(
            "threads.create",
            {
              folder: repoA,
              modelSelection: scripted,
              accessMode: "full-access",
            },
          );
          const otherProjectThread = yield* invoke<{ threadId: string }>("threads.create", {
            folder: repoB,
            modelSelection: scripted,
            accessMode: "full-access",
            workspace: { type: "folder" },
          });
          const scratchThread = yield* invoke<{ threadId: string }>("threads.create", {
            folder: null,
            modelSelection: scripted,
            accessMode: "full-access",
          });

          const rootRan = yield* invoke<RanScript>("terminal.runScript", {
            threadId: rootThread.threadId,
            scriptId: "where",
            command: "printf 'INJECTED\\n'",
            cwd: decoyDir,
            projectId: projectB.id,
          });
          const worktreeRan = yield* invoke<RanScript>("terminal.runScript", {
            threadId: worktreeThread.threadId,
            scriptId: "where",
          });

          const terminal = { threadId: rootThread.threadId, terminalId: rootRan.terminalId };
          yield* invoke("terminal.run", { ...terminal, command: "mkdir nested && cd nested" });
          yield* invoke("projects.update", {
            projectId: projectA.id,
            scripts: [script("where", "Where v2", "printf 'saved-v2\\n'; pwd")],
          });
          const updatedRan = yield* invoke<RanScript>("terminal.runScript", {
            threadId: rootThread.threadId,
            terminalId: rootRan.terminalId,
            scriptId: "where",
          });
          const afterScript = yield* invoke<{ output: string }>("terminal.run", {
            ...terminal,
            command: "pwd",
          });
          const removedScript = yield* why(
            invoke("terminal.runScript", { threadId: rootThread.threadId, scriptId: "only-a" }),
          );

          const crossProject = yield* why(
            invoke("terminal.runScript", {
              threadId: otherProjectThread.threadId,
              scriptId: "where",
              projectId: projectA.id,
            }),
          );
          const otherTerminalsAfterMiss = yield* invoke<{ terminals: ReadonlyArray<Terminal> }>(
            "terminal.list",
            { threadId: otherProjectThread.threadId },
          );
          const fromProjectFile = yield* why(
            invoke("terminal.runScript", { threadId: rootThread.threadId, scriptId: "FromFile" }),
          );
          const onScratch = yield* why(
            invoke("terminal.runScript", { threadId: scratchThread.threadId, scriptId: "where" }),
          );
          const scratchTerminals = yield* invoke<{ terminals: ReadonlyArray<Terminal> }>(
            "terminal.list",
            { threadId: scratchThread.threadId },
          );
          const missingThread = yield* why(
            invoke("terminal.runScript", { threadId: "thread-does-not-exist", scriptId: "where" }),
          );
          const blankScriptId = yield* why(
            invoke("terminal.runScript", { threadId: rootThread.threadId, scriptId: "   " }),
          );
          const crossTerminal = yield* why(
            invoke("terminal.runScript", {
              threadId: worktreeThread.threadId,
              terminalId: rootRan.terminalId,
              scriptId: "where",
            }),
          );

          const goneDir = at("gone-dir");
          NodeFS.mkdirSync(goneDir, { recursive: true });
          const { project: goneProject } = yield* invoke<{ project: Project }>("projects.add", {
            folder: goneDir,
          });
          yield* invoke("projects.update", {
            projectId: goneProject.id,
            scripts: [script("gone-script", "Gone", "printf 'never\\n'")],
          });
          const goneThread = yield* invoke<{ threadId: string }>("threads.create", {
            folder: goneDir,
            modelSelection: scripted,
            accessMode: "full-access",
          });
          NodeFS.rmSync(goneDir, { recursive: true, force: true });
          const missingFolder = yield* why(
            invoke("terminal.runScript", {
              threadId: goneThread.threadId,
              scriptId: "gone-script",
            }),
          );

          yield* invoke("terminal.close", {
            threadId: rootThread.threadId,
            terminalId: rootRan.terminalId,
          });
          yield* invoke("terminal.close", {
            threadId: worktreeThread.threadId,
            terminalId: worktreeRan.terminalId,
          });

          return {
            repoAReal: NodeFS.realpathSync(repoA),
            worktreeReal: NodeFS.realpathSync(worktreeThread.worktreePath!),
            rootWorktreePath: rootThread.worktreePath,
            rootRan,
            worktreeRan,
            updatedRan,
            afterScript,
            removedScript,
            crossProject,
            otherTerminalsAfterMiss: otherTerminalsAfterMiss.terminals,
            fromProjectFile,
            onScratch,
            scratchTerminals: scratchTerminals.terminals,
            missingThread,
            blankScriptId,
            crossTerminal,
            missingFolder,
          };
        }),
      );

      expect(result.rootWorktreePath).toBeNull();
      expect(result.worktreeReal).not.toBe(result.repoAReal);
      expect(result.rootRan).toEqual({
        terminalId: result.rootRan.terminalId,
        scriptId: "where",
        scriptName: "Where am I",
        exitCode: 4,
        output: `saved-v1\n${result.repoAReal}\n`,
        truncated: false,
        timedOut: false,
        controlTaken: false,
      });
      expect(result.worktreeRan).toEqual({
        terminalId: result.worktreeRan.terminalId,
        scriptId: "where",
        scriptName: "Where am I",
        exitCode: 4,
        output: `saved-v1\n${result.worktreeReal}\n`,
        truncated: false,
        timedOut: false,
        controlTaken: false,
      });
      expect(result.updatedRan).toMatchObject({
        terminalId: result.rootRan.terminalId,
        scriptId: "where",
        scriptName: "Where v2",
        exitCode: 0,
        output: `saved-v2\n${result.repoAReal}\n`,
      });
      expect(result.afterScript.output).toBe(`${result.repoAReal}/nested\n`);
      expect(result.removedScript).toContain("has no saved script only-a");
      expect(result.crossProject).toContain("has no saved script where");
      expect(result.otherTerminalsAfterMiss).toEqual([]);
      expect(result.fromProjectFile).toContain("has no saved script FromFile");
      expect(result.onScratch).toContain("has no saved script where");
      expect(result.scratchTerminals).toEqual([]);
      expect(result.missingThread).toContain("There is no thread thread-does-not-exist");
      expect(result.blankScriptId).not.toBe("");
      expect(result.crossTerminal).toContain(`has no terminal ${result.rootRan.terminalId}`);
      expect(result.missingFolder).toContain("is gone");
    },
  );

  it(
    "preserves terminal.run trust and caller boundaries for agents, non-person callers, links, and control handoff",
    SLOW,
    async () => {
      const repo = repository(at("fsearch-trust"));
      const result = await kernel.run(
        Effect.gen(function* () {
          const { project } = yield* invoke<{ project: Project }>("projects.add", { folder: repo });
          yield* invoke("projects.update", {
            projectId: project.id,
            scripts: [
              script(
                "cred",
                "Check credential",
                `printf '[%s][%s]' "\${UNBLOCK_THREAD_CREDENTIAL:+set}" "\${OPENCODE_PTY_SOCKET_DIR:-}"`,
              ),
              script("slow", "Long script", "printf '%s-%s\\n' script started; sleep 60"),
            ],
          });
          const mine = yield* invoke<{ threadId: string }>("threads.create", {
            folder: repo,
            modelSelection: scripted,
            accessMode: "auto",
            workspace: { type: "folder" },
          });
          const other = yield* invoke<{ threadId: string }>("threads.create", {
            folder: repo,
            modelSelection: scripted,
            accessMode: "auto",
            workspace: { type: "folder" },
          });

          const closeAll = Effect.gen(function* () {
            for (const threadId of [mine.threadId, other.threadId]) {
              const listed = yield* invoke<{ terminals: ReadonlyArray<Terminal> }>(
                "terminal.list",
                { threadId },
              ).pipe(Effect.orElseSucceed(() => ({ terminals: [] as ReadonlyArray<Terminal> })));
              for (const terminal of listed.terminals) {
                yield* invoke("terminal.close", {
                  threadId: terminal.threadId,
                  terminalId: terminal.terminalId,
                }).pipe(Effect.ignore);
              }
            }
            yield* invoke("settings.reset", { id: "machines.listen" }).pipe(Effect.ignore);
          });

          return yield* Effect.gen(function* () {
            const client = yield* KernelClient.KernelClient;
            const commands = yield* client["command.list"]();
            const descriptor = commands.find((entry) => entry.id === "terminal.runScript");

            const ownAgent: Caller = { who: "agent", thread: mine.threadId, level: "auto" };
            const ownAgentLow: Caller = {
              who: "agent",
              thread: mine.threadId,
              level: "auto-accept-edits",
            };
            const otherAgent: Caller = {
              who: "agent",
              thread: other.threadId,
              level: "full-access",
            };

            const persons = yield* invoke<Terminal>("terminal.open", { threadId: mine.threadId });
            const byOwnAgent = yield* invokeAs<RanScript>(ownAgent, "terminal.runScript", {
              threadId: mine.threadId,
              scriptId: "cred",
            });
            const againOwnAgent = yield* invokeAs<RanScript>(ownAgent, "terminal.runScript", {
              threadId: mine.threadId,
              scriptId: "cred",
            });
            const byOwnAgentLow = yield* why(
              invokeAs(ownAgentLow, "terminal.runScript", {
                threadId: mine.threadId,
                scriptId: "cred",
              }),
            );
            const byOtherAgent = yield* why(
              invokeAs(otherAgent, "terminal.runScript", {
                threadId: mine.threadId,
                scriptId: "cred",
              }),
            );
            const byPersonLow = yield* why(
              invokeAs({ who: "person", level: "auto-accept-edits" }, "terminal.runScript", {
                threadId: mine.threadId,
                scriptId: "cred",
              }),
            );
            const byBotLow = yield* why(
              invokeAs({ who: "bot", level: "auto-accept-edits" }, "terminal.runScript", {
                threadId: other.threadId,
                scriptId: "cred",
              }),
            );
            const byBotOtherThread = yield* why(
              invokeAs(
                { who: "bot", thread: other.threadId, level: "full-access" },
                "terminal.runScript",
                { threadId: mine.threadId, scriptId: "cred" },
              ),
            );
            const byBotFull = yield* invokeAs<RanScript>(
              { who: "bot", level: "full-access" },
              "terminal.runScript",
              { threadId: other.threadId, scriptId: "cred" },
            );

            const fencedLink = yield* linkAs("fenced-link", "auto-accept-edits");
            const fencedCommands = yield* fencedLink.list();
            const byFencedLink = yield* why(
              fencedLink.invoke("terminal.runScript", {
                threadId: other.threadId,
                scriptId: "cred",
              }),
            );
            const fullLink = yield* linkAs("full-link", "full-access");
            const byFullLink = yield* fullLink.invoke<RanScript>("terminal.runScript", {
              threadId: other.threadId,
              scriptId: "cred",
            });

            const key = { threadId: mine.threadId, terminalId: persons.terminalId };
            const watcher = yield* watch(key);
            const attachmentId = yield* watcher.attachment;
            const running = yield* invokeAs<RanScript>(ownAgent, "terminal.runScript", {
              ...key,
              scriptId: "slow",
              timeoutSeconds: 120,
            }).pipe(Effect.forkScoped);
            yield* watcher.shows("script-started");
            yield* invoke("terminal.control", { ...key, attachmentId, cols: 80, rows: 24 });
            const taken = yield* Fiber.join(running);
            yield* invoke("terminal.write", { ...key, data: "\u0003", attachmentId });

            const listedMine = yield* invoke<{ terminals: ReadonlyArray<Terminal> }>(
              "terminal.list",
              {
                threadId: mine.threadId,
              },
            );
            const listedOther = yield* invoke<{ terminals: ReadonlyArray<Terminal> }>(
              "terminal.list",
              { threadId: other.threadId },
            );

            return {
              descriptor: descriptor as CommandEntry | undefined,
              persons: persons.terminalId,
              byOwnAgent,
              againOwnAgent: againOwnAgent.terminalId,
              byOwnAgentLow,
              byOtherAgent,
              byPersonLow,
              byBotLow,
              byBotOtherThread,
              byBotFull,
              fencedListed: fencedCommands.some((entry) => entry.id === "terminal.runScript"),
              byFencedLink,
              byFullLink,
              taken,
              listedMine: listedMine.terminals.map(({ terminalId, openedBy }) => ({
                terminalId,
                openedBy,
              })),
              listedOther: listedOther.terminals.map(({ terminalId, openedBy }) => ({
                terminalId,
                openedBy,
              })),
            };
          }).pipe(Effect.ensuring(closeAll));
        }),
      );

      expect(result.descriptor).toMatchObject({
        id: "terminal.runScript",
        access: "destructive",
        expose: ["cli", "agent"],
      });
      expect(result.descriptor?.acceptsLinks).toBeUndefined();
      expect(result.descriptor?.acceptsAutomations).toBeUndefined();
      expect(result.descriptor?.listedToAgents).toBeUndefined();

      expect(result.byOwnAgent.output).toBe("[set][]");
      expect(result.byOwnAgent.terminalId).not.toBe(result.persons);
      expect(result.againOwnAgent).toBe(result.byOwnAgent.terminalId);
      expect(result.listedMine).toEqual([
        { terminalId: result.persons, openedBy: "person" },
        { terminalId: result.byOwnAgent.terminalId, openedBy: "agent" },
      ]);

      expect(result.byOwnAgentLow).toContain("needs the auto level");
      expect(result.byOtherAgent).toContain("can reach only its own thread's terminals");
      expect(result.byPersonLow).toContain("needs the auto level");
      expect(result.byBotLow).toContain("needs the auto level");
      expect(result.byBotOtherThread).toContain("can reach only its own thread's terminals");
      expect(result.byBotFull.output).toBe("[][]");
      expect(result.listedOther).toEqual([
        { terminalId: result.byBotFull.terminalId, openedBy: "person" },
      ]);

      expect(result.fencedListed).toBe(false);
      expect(result.byFencedLink).toContain("needs the auto level");
      expect(result.byFullLink.output).toBe("[][]");

      expect(result.taken).toMatchObject({
        terminalId: result.persons,
        scriptId: "slow",
        scriptName: "Long script",
        exitCode: null,
        timedOut: false,
        controlTaken: true,
      });
    },
  );

  it(
    "works over real CLI, stdio MCP, and thread-bound HTTP MCP with access-level and thread fencing",
    SLOW,
    async () => {
      const repo = repository(at("bot-box-mcp"));
      const setup = await kernel.run(
        Effect.gen(function* () {
          const { project } = yield* invoke<{ project: Project }>("projects.add", { folder: repo });
          yield* invoke("projects.update", {
            projectId: project.id,
            scripts: [
              script(
                "probe",
                "Probe env",
                `printf '%s|%s' "\${UNBLOCK_THREAD_CREDENTIAL:+set}" "$(pwd)"`,
              ),
            ],
          });
          const autoThread = yield* invoke<{ threadId: string; worktreePath: string }>(
            "threads.create",
            {
              folder: repo,
              modelSelection: scripted,
              accessMode: "auto",
            },
          );
          const lowThread = yield* invoke<{ threadId: string; worktreePath: string }>(
            "threads.create",
            {
              folder: repo,
              modelSelection: scripted,
              accessMode: "auto-accept-edits",
            },
          );
          yield* invoke("threads.send", { threadId: autoThread.threadId, text: "Run probe" });
          const autoTurn = yield* invoke<Turn>("scripted.next-turn", {
            threadId: autoThread.threadId,
          });
          yield* invoke("threads.send", { threadId: lowThread.threadId, text: "Try probe" });
          const lowTurn = yield* invoke<Turn>("scripted.next-turn", {
            threadId: lowThread.threadId,
          });
          return {
            autoThreadId: autoThread.threadId,
            autoWorktree: NodeFS.realpathSync(autoThread.worktreePath),
            autoTurn,
            lowThreadId: lowThread.threadId,
            lowWorktree: NodeFS.realpathSync(lowThread.worktreePath),
            lowTurn,
          };
        }),
      );

      let cliOk: Awaited<ReturnType<typeof un>>;
      let cliMissing: Awaited<ReturnType<typeof un>>;
      let cliAutoAgent: Awaited<ReturnType<typeof un>>;
      let cliAutoAgentCross: Awaited<ReturnType<typeof un>>;
      let cliLowAgent: Awaited<ReturnType<typeof un>>;
      let stdioAuto: {
        hasTool: boolean;
        called: { content: ReadonlyArray<{ text: string }>; isError?: boolean };
      };
      let stdioLow: { content?: ReadonlyArray<{ text: string }>; isError?: boolean } | undefined;
      let autoTools: ReadonlyArray<string>;
      let autoOwn: { text: string; isError?: boolean | undefined };
      let autoCross: { text: string; isError?: boolean | undefined };
      let lowOwn: { text: string; isError?: boolean | undefined };

      try {
        cliOk = await un({ UNBLOCK_HOME: kernel.home }, [
          "run",
          "terminal.runScript",
          "--input",
          JSON.stringify({ threadId: setup.lowThreadId, scriptId: "probe" }),
        ]);
        cliMissing = await un({ UNBLOCK_HOME: kernel.home }, [
          "run",
          "terminal.runScript",
          "--input",
          JSON.stringify({ threadId: setup.lowThreadId, scriptId: "missing" }),
        ]);
        cliAutoAgent = await un({ UNBLOCK_HOME: kernel.home, ...setup.autoTurn.environment }, [
          "run",
          "terminal.runScript",
          "--input",
          JSON.stringify({ threadId: setup.autoThreadId, scriptId: "probe" }),
        ]);
        cliAutoAgentCross = await un({ UNBLOCK_HOME: kernel.home, ...setup.autoTurn.environment }, [
          "run",
          "terminal.runScript",
          "--input",
          JSON.stringify({ threadId: setup.lowThreadId, scriptId: "probe" }),
        ]);
        cliLowAgent = await un({ UNBLOCK_HOME: kernel.home, ...setup.lowTurn.environment }, [
          "run",
          "terminal.runScript",
          "--input",
          JSON.stringify({ threadId: setup.lowThreadId, scriptId: "probe" }),
        ]);

        stdioAuto = await overMcp(
          kernel.home,
          async (request) => {
            const listed = (await request("tools/list")) as {
              tools: ReadonlyArray<{ name: string }>;
            };
            const called = (await request("tools/call", {
              name: "terminal_runScript",
              arguments: { threadId: setup.lowThreadId, scriptId: "probe" },
            })) as { content: ReadonlyArray<{ text: string }>; isError?: boolean };
            return {
              hasTool: listed.tools.some((tool) => tool.name === "terminal_runScript"),
              called,
            };
          },
          "auto",
        );
        stdioLow = await overMcp(
          kernel.home,
          async (request) =>
            (await request("tools/call", {
              name: "terminal_runScript",
              arguments: { threadId: setup.lowThreadId, scriptId: "probe" },
            })) as { content?: ReadonlyArray<{ text: string }>; isError?: boolean } | undefined,
          "auto-accept-edits",
        );

        const autoMcp = await connect(setup.autoTurn.mcp!.url, setup.autoTurn.mcp!.authorization);
        autoTools = await autoMcp.tools();
        autoOwn = await autoMcp.call("terminal_runScript", {
          threadId: setup.autoThreadId,
          scriptId: "probe",
        });
        autoCross = await autoMcp.call("terminal_runScript", {
          threadId: setup.lowThreadId,
          scriptId: "probe",
        });

        const lowMcp = await connect(setup.lowTurn.mcp!.url, setup.lowTurn.mcp!.authorization);
        lowOwn = await lowMcp.call("terminal_runScript", {
          threadId: setup.lowThreadId,
          scriptId: "probe",
        });
      } finally {
        await kernel.run(
          Effect.gen(function* () {
            yield* invoke("scripted.complete", { turn: setup.autoTurn.turn }).pipe(Effect.ignore);
            yield* invoke("scripted.complete", { turn: setup.lowTurn.turn }).pipe(Effect.ignore);
            for (const threadId of [setup.autoThreadId, setup.lowThreadId]) {
              const { terminals } = yield* invoke<{ terminals: ReadonlyArray<Terminal> }>(
                "terminal.list",
                { threadId },
              ).pipe(Effect.orElseSucceed(() => ({ terminals: [] as ReadonlyArray<Terminal> })));
              for (const terminal of terminals) {
                yield* invoke("terminal.close", { threadId, terminalId: terminal.terminalId }).pipe(
                  Effect.ignore,
                );
              }
            }
          }),
        );
      }

      expect(cliOk.status, cliOk.stderr).toBe(0);
      expect(JSON.parse(cliOk.stdout)).toMatchObject({
        scriptId: "probe",
        scriptName: "Probe env",
        exitCode: 0,
        output: `|${setup.lowWorktree}`,
      });
      expect(cliMissing.status).toBe(1);
      expect(cliMissing.stderr).toContain("has no saved script missing");
      expect(cliAutoAgent.status, cliAutoAgent.stderr).toBe(0);
      expect(JSON.parse(cliAutoAgent.stdout)).toMatchObject({
        scriptId: "probe",
        scriptName: "Probe env",
        exitCode: 0,
        output: `set|${setup.autoWorktree}`,
      });
      expect(cliAutoAgentCross.status).toBe(1);
      expect(cliAutoAgentCross.stderr).toContain("can reach only its own thread's terminals");
      expect(cliLowAgent.status).toBe(1);
      expect(cliLowAgent.stderr).toContain("needs the auto level");

      expect(stdioAuto.hasTool).toBe(true);
      expect(stdioAuto.called.isError).not.toBe(true);
      expect(JSON.parse(stdioAuto.called.content[0]!.text)).toMatchObject({
        scriptId: "probe",
        scriptName: "Probe env",
        exitCode: 0,
        output: `|${setup.lowWorktree}`,
      });
      expect(stdioLow === undefined || stdioLow.isError === true).toBe(true);

      expect(autoTools).toContain("terminal_runScript");
      expect(autoOwn.isError).not.toBe(true);
      expect(JSON.parse(autoOwn.text)).toMatchObject({
        scriptId: "probe",
        scriptName: "Probe env",
        exitCode: 0,
        output: `set|${setup.autoWorktree}`,
      });
      expect(autoCross.isError).toBe(true);
      expect(autoCross.text).toContain("can reach only its own thread's terminals");
      expect(lowOwn.isError).toBe(true);
      expect(lowOwn.text).toContain("needs the auto level");
    },
  );

  it("formats POSIX and fish command lines safely and parses OSC 6973 markers", () => {
    const posix = Run.commandLine(
      "/bin/bash",
      "abc123",
      "printf 'a' && echo \"$HOME\"",
      "/tmp/a'b",
    );
    expect(posix).toContain("(cd '/tmp/a'\\''b' && eval 'printf '\\''a'\\'' && echo \"$HOME\"')");
    expect(posix).toContain("printf '\\033]6973;end;%s;%s\\007' abc123 \"$?\"");

    const fish = Run.commandLine("/usr/bin/fish", "abc123", "echo 'hi\\there'", "/tmp/a\\b'c");
    expect(fish).toContain(
      "fish -c 'cd \"$argv[1]\"; and eval \"$argv[2]\"' '/tmp/a\\\\b\\'c' 'echo \\'hi\\\\there\\''",
    );
    expect(fish).toContain("printf '\\033]6973;end;%s;%s\\007' abc123 $status");

    const follow = Run.follower("abc123");
    expect(follow.push("noise\x1b]6973;start;")).toBeUndefined();
    expect(follow.push("abc123\x07\n\x1b[32mok\x1b[0m\r\n")).toBeUndefined();
    expect(follow.sofar()).toEqual({ output: "ok\n", truncated: false });
    expect(follow.push("\x1b]6973;end;abc123;7\x07trailing")).toEqual({
      exitCode: 7,
      output: "ok\n",
      truncated: false,
    });
  });

  it(
    "runs saved scripts with quoting, cwd isolation, non-zero exits, and immediate fresh-terminal attach across every installed shell",
    SLOW,
    async () => {
      const candidates = [
        "/bin/sh",
        "/usr/bin/sh",
        "/bin/dash",
        "/usr/bin/dash",
        "/bin/bash",
        "/usr/bin/bash",
        "/bin/zsh",
        "/usr/bin/zsh",
        "/usr/bin/fish",
        "/opt/homebrew/bin/fish",
      ];
      const seen = new Set<string>();
      const shells: Array<string> = [];
      for (const candidate of candidates) {
        if (!NodeFS.existsSync(candidate)) continue;
        const resolved = NodeFS.realpathSync(candidate);
        if (seen.has(resolved)) continue;
        seen.add(resolved);
        shells.push(candidate);
      }
      expect(shells.length).toBeGreaterThan(0);

      const repo = repository(at("unblock-shells"));
      const subDir = NodePath.join(repo, "sub");
      NodeFS.mkdirSync(subDir, { recursive: true });
      const { project } = await kernel.run(
        invoke<{ project: Project }>("projects.add", { folder: repo }),
      );
      await kernel.run(
        invoke("projects.update", {
          projectId: project.id,
          scripts: [
            script("quote", "Quote check", "cd sub && printf 'single' && printf \" double\\n\""),
            script("fail", "Non-zero exit", "printf 'boom\\n'; exit 9"),
          ],
        }),
      );
      const { threadId } = await kernel.run(
        invoke<{ threadId: string }>("threads.create", {
          folder: repo,
          modelSelection: scripted,
          accessMode: "full-access",
          workspace: { type: "folder" },
        }),
      );

      try {
        for (const shell of shells) {
          await kernel.run(invoke("settings.set", { id: "terminal.shell", value: shell }));
          const opened = await kernel.run(
            invoke<Terminal>("terminal.open", { threadId, cols: 100, rows: 30 }),
          );
          try {
            const first = await kernel.run(
              invoke<RanScript>("terminal.runScript", {
                threadId,
                scriptId: "quote",
                terminalId: opened.terminalId,
              }),
            );
            expect(first.exitCode, `${shell} quote`).toBe(0);
            expect(first.output.trim(), `${shell} quote output`).toBe("single double");

            const second = await kernel.run(
              invoke<RanScript>("terminal.runScript", {
                threadId,
                scriptId: "fail",
                terminalId: opened.terminalId,
              }),
            );
            expect(second.exitCode, `${shell} exit code`).toBe(9);
            expect(second.output.trim(), `${shell} fail output`).toBe("boom");
          } finally {
            await kernel.run(
              invoke("terminal.close", { threadId, terminalId: opened.terminalId }).pipe(
                Effect.ignore,
              ),
            );
          }
        }
      } finally {
        await kernel.run(invoke("settings.set", { id: "terminal.shell", value: SYSTEM_SHELL }));
      }
    },
  );
});
