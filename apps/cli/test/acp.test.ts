import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeReadline from "node:readline";
import * as NodeURL from "node:url";

import * as KernelClient from "@unblock/client";
import type { Caller } from "@unblock/contracts/caller";
import type { ExtensionStatus } from "@unblock/contracts/extension";
import * as NodeSocket from "@effect/platform-node/NodeSocket";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";

import { socketPaths } from "../src/paths.ts";
import {
  acpCalls,
  acpInstructions,
  acpLogs,
  ageOpenCode,
  breakAcp,
  holdAcp,
  signOutAcp,
} from "./fake-acp.ts";
import "./fake-claude.ts";
import "./fake-codex.ts";
import "./fake-tailscale.ts";
import { overMcp } from "./stdio-mcp.ts";

const REPO = NodeURL.fileURLToPath(new URL("../../../", import.meta.url));
const MAIN = NodePath.join(REPO, "apps/cli/src/main.ts");
const OFF = NodeURL.fileURLToPath(new URL("./fixtures/agent-claude-off", import.meta.url));
const FAKE_MCP = NodeURL.fileURLToPath(new URL("./fixtures/fake-mcp/server.mjs", import.meta.url));
const SLOW = { timeout: 60_000 };

const KNOWN = [
  "gemini",
  "claude-acp",
  "copilot",
  "opencode",
  "goose",
  "qwen",
  "kimi",
  "mistral-vibe",
  "auggie",
  "kiro",
  "fx",
];

let home: string;
let kernel: NodeChildProcess.ChildProcess;
let whileOff: { readonly listed: ReadonlyArray<Agent>; readonly started: ReadonlyArray<string> };
const extensions = () => NodePath.join(home, "spaces", "default", "extensions");
const folder = () => NodePath.join(home, "project");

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
  );

type Extensions = ReadonlyMap<string, ExtensionStatus>;

const until = (predicate: (extensions: Extensions) => boolean) =>
  Effect.gen(function* () {
    const client = yield* KernelClient.KernelClient;
    yield* client["extension.watch"]().pipe(
      Stream.scan(
        (): Extensions => new Map(),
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

const invoke = <A>(id: string, input: object, caller?: Caller) =>
  Effect.gen(function* () {
    const client = yield* KernelClient.KernelClient;
    // The command's output Schema decided this shape on the kernel's side.
    return (yield* client["command.invoke"]({ id, input, caller })) as A;
  });

const outcome = <A, E extends { readonly message: string }, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.match(effect, { onFailure: ({ message }) => message, onSuccess: () => "done" });

interface Agent {
  readonly id: string;
  readonly name: string;
  readonly driver: string;
  readonly capabilities: {
    readonly turns: { readonly supportsSteeringByInterruptRestart: boolean };
  };
  readonly available: boolean;
  readonly reason?: string;
  readonly installed?: boolean;
  readonly version?: string;
  readonly auth?: { readonly status: string };
  readonly unattended?: { readonly allowed: boolean; readonly notice: string };
  readonly models?: ReadonlyArray<{ readonly slug: string }>;
}

const brief = (agent: Agent | undefined) =>
  agent === undefined ? "none" : agent.available ? "available" : agent.reason;

const providers = invoke<ReadonlyArray<Agent>>("threads.providers", {});
const refresh = invoke<ReadonlyArray<Agent>>("agent-acp.refresh", {});
const listed = (id: string) => Effect.map(providers, (all) => all.find((agent) => agent.id === id));
const refreshed = (id: string) =>
  Effect.map(refresh, (all) => brief(all.find((agent) => agent.id === id)));

interface Waited {
  readonly status: string;
  readonly timedOut: boolean;
  readonly pendingRequestIds: ReadonlyArray<string>;
}

const wait = (threadId: string) =>
  Effect.tap(invoke<Waited>("threads.wait", { threadId, timeoutSeconds: 60 }), (waited) =>
    Effect.sync(() => {
      expect(waited.timedOut).toBe(false);
    }),
  );

const ACTIVE_RUN = new Set(["queued", "preparing", "starting", "running"]);

const threadEnded = (threadId: string) =>
  Effect.flatMap(KernelClient.KernelClient, (client) => {
    const runs = new Map<string, { readonly ordinal: number; readonly status: string }>();
    return client["stream.subscribe"]({ id: "threads.thread", input: { threadId } }).pipe(
      Stream.map(({ item }) => {
        const each = item as
          | {
              kind: "snapshot";
              projection: {
                runs: ReadonlyArray<{ id: string; ordinal: number; status: string }>;
              };
            }
          | {
              kind: "event";
              event: {
                type: string;
                payload: { id?: string; ordinal?: number; status?: string };
              };
            }
          | { kind: "other" };
        if (each.kind === "snapshot") {
          for (const one of each.projection.runs) runs.set(one.id, one);
        } else if (
          each.kind === "event" &&
          each.event.type === "run.updated" &&
          each.event.payload.id !== undefined &&
          each.event.payload.ordinal !== undefined &&
          each.event.payload.status !== undefined
        ) {
          runs.set(each.event.payload.id, {
            ordinal: each.event.payload.ordinal,
            status: each.event.payload.status,
          });
        }
        const latest = [...runs.values()].toSorted((a, b) => a.ordinal - b.ordinal).at(-1);
        return latest !== undefined && !ACTIVE_RUN.has(latest.status) ? latest.status : undefined;
      }),
      Stream.filter((status): status is string => status !== undefined),
      Stream.runHead,
      Effect.map(Option.getOrThrow),
    );
  });

const answers = (threadId: string) =>
  Effect.map(
    invoke<{ items: ReadonlyArray<{ type?: string; text?: string }> }>("threads.read", {
      threadId,
    }),
    (read) =>
      read.items.filter((item) => item.type === "assistant_message").map((item) => item.text),
  );

const thread = (instanceId: string, model = "fake-swift") =>
  Effect.map(
    invoke<{ threadId: string }>("threads.create", {
      folder: folder(),
      modelSelection: { instanceId, model },
      accessMode: "approval-required",
    }),
    ({ threadId }) => threadId,
  );

const send = (threadId: string, text: string) => invoke("threads.send", { threadId, text });

const ownAgent = (id: string, program: string) => ({
  id,
  name: id,
  program,
  arguments: ["acp"],
});

const swift = (instanceId: string) => ({ instanceId, model: "fake-swift" });

const setOwnAgents = (value: ReadonlyArray<ReturnType<typeof ownAgent>>) =>
  Effect.andThen(invoke("settings.set", { id: "agent-acp.agents", value }), refresh);

const botOn = (instanceId: string) =>
  invoke("bots.create", {
    name: `Bot on ${instanceId}`,
    modelSelection: swift(instanceId),
    accessMode: "approval-required",
  });

const startAs = (instanceId: string, who: Caller["who"]) =>
  invoke<{ threadId: string }>(
    "threads.create",
    { folder: folder(), modelSelection: swift(instanceId), accessMode: "approval-required" },
    { who, level: "full-access" },
  );

const inThread = (threadId: string) =>
  ({ who: "agent", thread: threadId, level: "full-access" }) as const;

const sendAs = (threadId: string, caller: Caller, input: object = {}) =>
  invoke("threads.send", { threadId, text: "hang until stopped", ...input }, caller);

const startFrom = (threadId: string, instanceId: string) =>
  invoke<{ threadId: string }>(
    "threads.create",
    { folder: folder(), modelSelection: swift(instanceId), accessMode: "approval-required" },
    inThread(threadId),
  );

const delegateFrom = (threadId: string) =>
  invoke("threads.delegate", { task: "hello", modelSelection: swift("kimi") }, inThread(threadId));

/** Waits until the thread's stream carries `text`, so the agent has the prompt. */
const shows = (threadId: string, text: string) =>
  Effect.gen(function* () {
    const client = yield* KernelClient.KernelClient;
    yield* client["stream.subscribe"]({
      id: "threads.thread",
      input: { threadId, acceptBoundedSnapshot: true, acceptTextDeltas: true },
    }).pipe(
      Stream.filter(({ item }) => JSON.stringify(item).includes(text)),
      Stream.runHead,
    );
  });

const helloOn = (id: string, model?: string) =>
  Effect.gen(function* () {
    const threadId = yield* thread(id, model);
    yield* send(threadId, "hello");
    return { status: (yield* wait(threadId)).status, answers: yield* answers(threadId) };
  });

const models = (id: string) =>
  Effect.map(listed(id), (agent) => agent?.models?.map((model) => model.slug));

/** The tools `instructions` names that the kernel doesn't serve to agents. */
const unservedIn = (instructions: string) =>
  Effect.gen(function* () {
    const client = yield* KernelClient.KernelClient;
    const served = new Set([
      "searchTools",
      "callTool",
      ...(yield* client["command.list"]())
        .filter((command) => command.expose.includes("agent"))
        .map((command) => command.id.replaceAll(".", "_")),
    ]);
    const named = [
      ...instructions
        .replaceAll(/<\/?[a-z_]+>/g, "")
        .matchAll(/\b[a-z]+(?:[-_][a-z]+)*_[A-Za-z]+\b/g),
      ...instructions.matchAll(/(?<=`)[a-z]+[A-Z][A-Za-z]*(?=[`(])/g),
    ].map(([name]) => name);
    return [...new Set(named)].filter((name) => !served.has(name));
  });

/** What an agent finds when asked to list its tools, and what Unblock told it. */
const toolsOf = (id: string) =>
  Effect.gen(function* () {
    const threadId = yield* thread(id);
    yield* send(threadId, "list your tools");
    yield* wait(threadId);
    const instructions = acpInstructions();
    return {
      answers: yield* answers(threadId),
      proxyNote: instructions.includes("`searchTools`"),
      unserved: yield* unservedIn(instructions),
    };
  });

const shellOf = (id: string) =>
  Effect.gen(function* () {
    const threadId = yield* thread(id, id === "opencode" ? "fake-swift" : "default");
    yield* send(threadId, "check your shell");
    yield* wait(threadId);
    return (yield* answers(threadId))[0];
  });

const setGrokInstances = (value: ReadonlyArray<{ id: string; name: string; home?: string }>) =>
  invoke("settings.set", { id: "agent-grok.instances", value });

const ours = (all: ReadonlyArray<Agent>) =>
  all.filter((agent) => ["acpRegistry", "kiro", "fx"].includes(agent.driver)).length;

beforeAll(async () => {
  const scratch = NodePath.join(REPO, ".scratch", "tmp");
  NodeFS.mkdirSync(scratch, { recursive: true });
  home = NodeFS.mkdtempSync(NodePath.join(scratch, "acp-"));
  NodeFS.mkdirSync(folder());
  NodeFS.mkdirSync(extensions(), { recursive: true });
  kernel = NodeChildProcess.spawn(process.execPath, [MAIN, "serve"], {
    env: { ...process.env, UNBLOCK_HOME: home },
    stdio: ["ignore", "pipe", "inherit"],
  });
  const lines = NodeReadline.createInterface({ input: kernel.stdout! });
  await new Promise<void>((resolve, reject) => {
    lines.on("line", (line) => {
      if (line.includes("Kernel listening")) resolve();
    });
    kernel.once("exit", (code) => reject(new Error(`The kernel exited with code ${code}.`)));
  });
  await run(until((all) => all.get("agent-acp")?.state === "active"));
  whileOff = await run(
    Effect.gen(function* () {
      const offList = yield* refresh;
      return { listed: offList, started: acpCalls() };
    }),
  );
  await run(
    Effect.andThen(invoke("settings.set", { id: "agent-acp.enabled", value: KNOWN }), refresh),
  );
});

afterAll(async () => {
  const exited = new Promise((resolve) => kernel.once("exit", resolve));
  kernel.kill();
  await exited;
  NodeFS.rmSync(home, { recursive: true, force: true });
});

const stopWhen = (threadId: string, reached: Promise<void>, held?: string) =>
  Effect.gen(function* () {
    yield* send(threadId, "hang until stopped");
    yield* Effect.promise(() => reached);
    const stopped = yield* invoke<{ status: string }>("threads.interrupt", { threadId });
    if (held !== undefined) holdAcp(held, false);
    const after = yield* threadEnded(threadId);
    return `${stopped.status} ${after}`;
  });

describe("ACP agents", () => {
  it("lists each known agent its program is found for as off, and starts none until it is on", () => {
    expect({
      listed: whileOff.listed.map((agent) => `${agent.id}: ${brief(agent)}`),
      steersByRestart: Object.fromEntries(
        whileOff.listed
          .filter((agent) => ["copilot", "opencode"].includes(agent.id))
          .map((agent) => [agent.id, agent.capabilities.turns.supportsSteeringByInterruptRestart]),
      ),
      started: whileOff.started,
    }).toEqual({
      steersByRestart: { copilot: false, opencode: true },
      listed: KNOWN.map(
        (id) =>
          `${id}: ${whileOff.listed.find((agent) => agent.id === id)?.name} is off. Add "${id}" to the agent-acp.enabled setting to turn it on.`,
      ),
      started: [],
    });
  });

  it(
    "offers each known agent its program is found for, with the models it lists, and says what to do when one is missing, signed out or broken",
    SLOW,
    async () => {
      const result = await run(
        Effect.gen(function* () {
          const all = yield* refresh;
          const gemini = yield* listed("gemini");

          yield* invoke("settings.set", {
            id: "agent-acp.programs",
            value: { gemini: "/nowhere/gemini" },
          });
          const unfound = yield* refreshed("gemini");
          yield* invoke("settings.set", { id: "agent-acp.programs", value: {} });

          yield* invoke("settings.set", {
            id: "agent-acp.agents",
            value: [
              { id: "mine", name: "My agent", program: "goose", arguments: ["acp"] },
              { id: "gone", name: "Gone", program: "/nowhere/agent" },
            ],
          });
          const mine = yield* refreshed("mine");
          const gone = brief(yield* listed("gone"));
          yield* invoke("settings.set", { id: "agent-acp.agents", value: [] });

          signOutAcp(true);
          const signedOut = yield* refreshed("gemini");
          signOutAcp(false);
          breakAcp(true);
          const broken = yield* refreshed("gemini");
          breakAcp(false);
          const mended = yield* refreshed("gemini");
          return {
            offered: all.map((agent) => agent.id),
            drivers: [...new Set(all.map((agent) => agent.driver))],
            gemini: {
              listed: brief(gemini),
              installed: gemini?.installed,
              version: gemini?.version,
              auth: gemini?.auth?.status,
              models: gemini?.models?.map((model) => model.slug),
            },
            unfound,
            mine,
            gone,
            signedOut,
            broken,
            mended,
            started: acpCalls().find((line) => line.startsWith("gemini ")),
          };
        }).pipe(
          Effect.ensuring(
            Effect.gen(function* () {
              signOutAcp(false);
              breakAcp(false);
              yield* Effect.ignore(invoke("settings.set", { id: "agent-acp.programs", value: {} }));
              yield* Effect.ignore(invoke("settings.set", { id: "agent-acp.agents", value: [] }));
            }),
          ),
        ),
      );

      expect(result).toEqual({
        offered: KNOWN,
        drivers: ["acpRegistry", "kiro", "fx"],
        gemini: {
          listed: "available",
          installed: true,
          version: "1.2.3",
          auth: "unknown",
          models: ["fake-swift", "fake-deep"],
        },
        unfound:
          "Gemini CLI (`/nowhere/gemini`) was not found. Install it, or set its program in agent-acp.programs.",
        mine: "available",
        gone: "Gone (`/nowhere/agent`) was not found. Install it, or set its program in agent-acp.agents.",
        signedOut:
          "Gemini CLI is not signed in. Sign in with `gemini` in a terminal, then agent-acp.refresh.",
        broken: "The ACP agent could not create a test session.",
        mended: "available",
        started: "gemini --acp",
      });
    },
  );

  it(
    "reaches the user's MCP server through the kernel's tools, handing the agent's program no server of its own",
    SLOW,
    async () => {
      const state = NodePath.join(home, "fake-mcp-acp");
      NodeFS.mkdirSync(state, { recursive: true });
      const result = await run(
        Effect.gen(function* () {
          yield* invoke("mcp-servers.set", {
            name: "notes",
            command: process.execPath,
            args: [FAKE_MCP, state],
            env: { NOTES_TOKEN: { secret: "acp-notes-token" } },
            readOnlyTools: ["echo"],
            enabled: true,
          });
          const threadId = yield* thread("opencode");
          yield* send(threadId, "use the notes");
          const status = (yield* wait(threadId)).status;
          const said = yield* answers(threadId);
          yield* invoke("mcp-servers.remove", { name: "notes" });
          return { status, said };
        }),
      );

      expect({
        ...result,
        sessionServers: [
          ...new Set(
            acpCalls().filter((line) => line.startsWith("servers ") && line !== "servers "),
          ),
        ],
        token: NodeFS.readFileSync(NodePath.join(state, "token"), "utf8"),
      }).toEqual({
        status: "completed",
        said: ["Notes said: from an ACP agent"],
        sessionServers: ["servers un"],
        token: "acp-notes-token",
      });
    },
  );

  it(
    "runs a turn that streams an answer, asks to approve a tool call, reaches the kernel's tools and stops when interrupted",
    SLOW,
    async () => {
      const result = await run(
        Effect.gen(function* () {
          const threadId = yield* thread("opencode");
          yield* send(threadId, "hello");
          const answered = (yield* wait(threadId)).status;

          yield* send(threadId, "use the tool");
          const asked = yield* wait(threadId);
          yield* invoke("threads.respond", {
            threadId,
            requestId: asked.pendingRequestIds[0],
            decision: "accept",
          });
          const approved = (yield* wait(threadId)).status;

          yield* send(threadId, "list your tools");
          const toolsListed = (yield* wait(threadId)).status;
          const instructions = acpInstructions();

          yield* send(threadId, "hang until stopped");
          yield* shows(threadId, "Working on it");
          yield* invoke("threads.interrupt", { threadId });
          const interrupted = (yield* wait(threadId)).status;
          return {
            answered,
            listed: toolsListed,
            proxyNote: instructions.includes("`searchTools`"),
            unserved: yield* unservedIn(instructions),
            asked: asked.pendingRequestIds.length,
            approved,
            interrupted,
            answers: yield* answers(threadId),
            permission: acpCalls().filter((line) => line.startsWith("permission")),
          };
        }),
      );

      expect(result).toEqual({
        answered: "completed",
        listed: "completed",
        proxyNote: false,
        unserved: [],
        asked: 1,
        approved: "completed",
        interrupted: "interrupted",
        answers: [
          "Fake ACP opencode answered.",
          "Wrote fake.txt.",
          "I found threads_list in my list and listed threads.",
          "Working on it",
        ],
        permission: ["permission allowed"],
      });
    },
  );

  it(
    "gives an agent that can't search tools itself a few, and the rest to find",
    SLOW,
    async () => {
      const result = await run(
        Effect.gen(function* () {
          const gemini = yield* toolsOf("gemini");
          ageOpenCode(true);
          yield* refresh;
          return { gemini, openCode1: yield* toolsOf("opencode") };
        }).pipe(
          Effect.ensuring(
            Effect.andThen(
              Effect.sync(() => ageOpenCode(false)),
              Effect.orDie(refresh),
            ),
          ),
        ),
      );

      const searched = {
        answers: ["I found threads_list by searching and listed threads."],
        proxyNote: true,
        unserved: [],
      };
      expect(result).toEqual({ gemini: searched, openCode1: searched });
    },
  );

  it(
    "stops a message as soon as it is sent, while its agent starts the session, before it reads the prompt and mid-prompt",
    SLOW,
    async () => {
      const result = await run(
        Effect.gen(function* () {
          holdAcp("session/new", true);
          const starting = yield* stopWhen(
            yield* thread("opencode"),
            acpLogs("held session/new"),
            "session/new",
          );
          const ready = yield* thread("opencode");
          yield* send(ready, "hello");
          yield* wait(ready);
          holdAcp("session/prompt", true);
          const unread = yield* stopWhen(ready, acpLogs("held session/prompt"), "session/prompt");
          const prompting = yield* stopWhen(ready, acpLogs("prompt hang"));
          return { starting, unread, prompting };
        }).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              holdAcp("session/new", false);
              holdAcp("session/prompt", false);
            }),
          ),
        ),
      );

      expect(result).toEqual({
        starting: "interrupt_requested interrupted",
        unread: "interrupt_requested interrupted",
        prompting: "interrupt_requested interrupted",
      });
    },
  );

  it(
    "keeps an agent whose terms allow only interactive use from automations and bots, under any id",
    SLOW,
    async () => {
      const automation = (instanceId: string) =>
        invoke<{ automation: { id: string } }>("automations.create", {
          name: `On ${instanceId}`,
          triggers: [{ kind: "schedule", timeOfDay: "03:00" }],
          prompt: "hello",
          modelSelection: swift(instanceId),
          accessMode: "approval-required",
          projectId,
        });
      let projectId = "";
      const result = await run(
        Effect.gen(function* () {
          yield* setOwnAgents([ownAgent("goose", "kimi"), ownAgent("later", "goose")]);
          const added = yield* invoke<{ project: { id: string } }>("projects.add", {
            folder: folder(),
          });
          projectId = added.project.id;
          const byPerson = yield* thread("kimi");
          const made = yield* automation("later");
          const { id: automationId } = made.automation;
          yield* setOwnAgents([ownAgent("goose", "kimi"), ownAgent("later", "kimi")]);
          return {
            saved: {
              automation: yield* outcome(automation("kimi")),
              bot: yield* outcome(botOn("kimi")),
              underAnotherId: yield* outcome(botOn("goose")),
            },
            started: {
              automation: yield* outcome(startAs("kimi", "automation")),
              bot: yield* outcome(startAs("goose", "bot")),
            },
            continued: yield* outcome(
              invoke(
                "threads.send",
                { threadId: byPerson, text: "hello" },
                { who: "automation", level: "full-access" },
              ),
            ),
            existing: {
              off: yield* outcome(invoke("automations.update", { automationId, enabled: false })),
              on: yield* outcome(invoke("automations.update", { automationId, enabled: true })),
              removed: yield* outcome(invoke("automations.remove", { automationId })),
            },
            warned: {
              notice: (yield* listed("qwen"))?.unattended,
              started: yield* outcome(startAs("qwen", "automation")),
            },
          };
        }).pipe(Effect.ensuring(Effect.ignore(setOwnAgents([])))),
      );

      const refused = expect.stringContaining("Kimi's terms allow only interactive use");
      expect(result).toEqual({
        saved: { automation: refused, bot: refused, underAnotherId: refused },
        started: { automation: refused, bot: refused },
        continued: refused,
        existing: { off: "done", on: refused, removed: "done" },
        warned: {
          notice: { allowed: true, notice: expect.stringContaining("Token Plan") },
          started: "done",
        },
      });
    },
  );

  it(
    "holds an automation's or bot's thread, and the threads its agent starts, to those terms until a person writes there",
    SLOW,
    async () => {
      const automation = { who: "automation", level: "full-access" } as const;
      const result = await run(
        Effect.gen(function* () {
          const { threadId: ofBot } = yield* startAs("opencode", "bot");
          const { threadId } = yield* startAs("opencode", "automation");
          yield* sendAs(threadId, automation);
          yield* shows(threadId, "Working on it");
          const { threadId: child } = yield* startFrom(threadId, "opencode");
          const unattended = {
            bot: yield* outcome(startFrom(ofBot, "kimi")),
            starts: yield* outcome(startFrom(threadId, "kimi")),
            sends: yield* outcome(
              sendAs(child, inThread(threadId), { modelSelection: swift("kimi") }),
            ),
            delegates: yield* outcome(delegateFrom(threadId)),
            child: yield* outcome(startFrom(child, "kimi")),
          };
          yield* send(threadId, "hang until stopped");
          const attended = {
            starts: yield* outcome(startFrom(threadId, "kimi")),
            delegates: yield* outcome(delegateFrom(threadId)),
          };
          yield* invoke("threads.interrupt", { threadId });

          const byPerson = yield* thread("kimi");
          const overLink = { who: "agent", level: "full-access" } as const;
          const fromAnotherMachine = {
            automation: yield* outcome(sendAs(byPerson, overLink, { unattended: true })),
            agent: yield* outcome(sendAs(byPerson, overLink)),
          };
          yield* invoke("threads.interrupt", { threadId: byPerson });
          return { unattended, attended, fromAnotherMachine };
        }),
      );

      const refused = expect.stringContaining("Kimi's terms allow only interactive use");
      expect(result).toEqual({
        unattended: {
          bot: refused,
          starts: refused,
          sends: refused,
          delegates: refused,
          child: refused,
        },
        attended: { starts: "done", delegates: "done" },
        fromAnotherMachine: { automation: refused, agent: "done" },
      });
    },
  );

  it(
    "runs Kiro and fx through their own adapters, with the models their own commands list",
    SLOW,
    async () => {
      const result = await run(
        Effect.gen(function* () {
          return {
            kiroModels: yield* models("kiro"),
            fxModels: yield* models("fx"),
            kiro: yield* helloOn("kiro", "fake-kiro-deep"),
            fx: yield* helloOn("fx", "default"),
            kiroModel: acpCalls().filter((line) => line.startsWith("config model=")),
          };
        }),
      );

      expect(result).toEqual({
        kiroModels: ["default", "fake-kiro-deep"],
        fxModels: ["default", "gateway:fake-fx", "gateway:fake-fx-deep"],
        kiro: { status: "completed", answers: ["Fake ACP kiro-cli answered."] },
        fx: { status: "completed", answers: ["Fake ACP fx answered."] },
        kiroModel: ["config model=fake-kiro-deep"],
      });
    },
  );

  it("gives each agent's processes its thread's credential and kernel socket", SLOW, async () => {
    const result = await run(
      Effect.all({ opencode: shellOf("opencode"), kiro: shellOf("kiro"), fx: shellOf("fx") }),
    );

    const both = "UNBLOCK_THREAD_CREDENTIAL set, UNBLOCK_THREAD_SOCKET set";
    expect(result).toEqual({ opencode: both, kiro: both, fx: both });
  });

  it("stops and fences sessions sharing a sign-in until it is cancelled", SLOW, async () => {
    await run(
      Effect.gen(function* () {
        const client = yield* KernelClient.KernelClient;
        const input = { instanceId: "grok" };
        yield* setGrokInstances([
          { id: "peer", name: "Peer" },
          { id: "other", name: "Other", home: NodePath.join(home, "other") },
        ]);
        yield* Effect.gen(function* () {
          yield* invoke("agent-grok.refresh", {});
          const model = (yield* listed("grok"))?.models?.[0]?.slug ?? "default";
          const running = yield* thread("peer", model);
          yield* send(running, "hang until stopped");
          yield* shows(running, "Working on it");
          const { flowId } = yield* invoke<{ flowId: string }>("threads.providerAuthStart", {
            ...input,
            methodId: "device",
          });
          try {
            yield* client["stream.subscribe"]({ id: "threads.providerAuth", input }).pipe(
              Stream.filter(({ item }) => JSON.stringify(item).includes("ABCDE-FGHIJ")),
              Stream.runHead,
            );
            for (const id of ["grok", "peer"]) {
              const blocked = yield* helloOn(id, model);
              expect(blocked.answers, id).toEqual([]);
              expect(blocked.status, id).toBe("failed");
            }
            expect((yield* wait(running)).status).toBe("interrupted");
            expect((yield* helloOn("other", model)).status).toBe("completed");
          } finally {
            yield* invoke("threads.providerAuthCancel", { ...input, flowId });
          }
          const resumed = yield* thread("peer", model);
          yield* send(resumed, "hang until stopped");
          yield* shows(resumed, "Working on it");
          const signedOut = yield* invoke<{ phase: string }>("threads.providerAuthLogout", input);
          expect(signedOut.phase).toBe("idle");
          expect((yield* wait(resumed)).status).toBe("interrupted");
        }).pipe(Effect.ensuring(Effect.ignore(setGrokInstances([]))));
      }),
    );
  });

  it(
    "runs Antigravity and Grok Build as first-class providers with usage limits and clean unload",
    SLOW,
    async () => {
      const result = await run(
        Effect.gen(function* () {
          yield* invoke("agent-antigravity.refresh", {});
          yield* invoke("agent-grok.refresh", {});
          const agy = yield* listed("antigravity");
          const grok = yield* listed("grok");
          const agyTurn = yield* helloOn("antigravity", agy?.models?.[0]?.slug ?? "default");
          const grokTurn = yield* helloOn("grok", grok?.models?.[0]?.slug ?? "default");

          const resetAt = "2099-12-18T01:00:00.000Z";
          const recoveryThread = yield* thread("antigravity", agy?.models?.[0]?.slug ?? "default");
          const { runId: limitedRunId } = yield* invoke<{ runId: string }>("threads.send", {
            threadId: recoveryThread,
            text: "simulate usage limit",
          });
          yield* wait(recoveryThread);
          const cliRes = yield* Effect.promise(
            () =>
              new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) => {
                const child = NodeChildProcess.spawn(
                  process.execPath,
                  [
                    MAIN,
                    "run",
                    "threads.setLimitRecovery",
                    "--input",
                    JSON.stringify({
                      threadId: recoveryThread,
                      runId: limitedRunId,
                      resetAt,
                      autoResume: true,
                    }),
                  ],
                  {
                    env: { ...process.env, UNBLOCK_HOME: home },
                    stdio: ["ignore", "pipe", "pipe"],
                  },
                );
                let stdout = "";
                let stderr = "";
                child.stdout!.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
                child.stderr!.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
                child.once("close", (code) => resolve({ code, stdout, stderr }));
              }),
          );
          const readRecovery = invoke<{
            projection: {
              thread: { limitRecovery?: unknown; snoozedUntil?: string | null };
            };
          }>("threads.get", { threadId: recoveryThread }).pipe(
            Effect.map(({ projection: { thread: stored } }) => ({
              limitRecovery: stored.limitRecovery,
              snoozedUntil: stored.snoozedUntil,
            })),
          );
          const afterCli = yield* readRecovery;
          const mcpRes = yield* Effect.promise(() =>
            overMcp(home, async (request) => {
              const called = (await request("tools/call", {
                name: "threads_setLimitRecovery",
                arguments: {
                  threadId: recoveryThread,
                  runId: limitedRunId,
                  resetAt,
                  snooze: true,
                },
              })) as { isError?: boolean; content: ReadonlyArray<{ text?: string }> };
              return { isError: Boolean(called.isError), text: called.content[0]?.text ?? "" };
            }),
          );
          const afterMcp = yield* readRecovery;
          const mcpRefused = yield* Effect.promise(() =>
            overMcp(
              home,
              async (request) => {
                const called = (await request("tools/call", {
                  name: "threads_setLimitRecovery",
                  arguments: {
                    threadId: recoveryThread,
                    runId: limitedRunId,
                    resetAt,
                    snooze: true,
                  },
                })) as { isError?: boolean; content?: ReadonlyArray<{ text?: string }> };
                return {
                  isError: called.isError,
                  text: called.content?.[0]?.text ?? "",
                };
              },
              "read-only",
            ),
          );

          const agyOff = NodePath.join(extensions(), "agent-antigravity");
          NodeFS.symlinkSync(OFF, agyOff, "dir");
          const { agyWhileOff, refusedAgyRefresh } = yield* Effect.gen(function* () {
            yield* until((all) => all.get("agent-antigravity")?.source === "space");
            return {
              agyWhileOff: yield* listed("antigravity"),
              refusedAgyRefresh: (yield* Effect.flip(invoke("agent-antigravity.refresh", {})))._tag,
            };
          }).pipe(
            Effect.ensuring(
              Effect.gen(function* () {
                NodeFS.rmSync(agyOff, { force: true });
                yield* Effect.ignore(
                  until(
                    (all) =>
                      all.get("agent-antigravity")?.source === "builtin" &&
                      all.get("agent-antigravity")?.state === "active",
                  ),
                );
              }),
            ),
          );

          return {
            agyDriver: agy?.driver,
            grokDriver: grok?.driver,
            agyAvailable: agy?.available,
            grokAvailable: grok?.available,
            agyUsageWindows: (agy as Agent & { usageLimits?: { windows?: unknown[] } })?.usageLimits
              ?.windows?.length,
            grokUsageWindows: (grok as Agent & { usageLimits?: { windows?: unknown[] } })
              ?.usageLimits?.windows?.length,
            agyTurn,
            grokTurn,
            cliCode: cliRes.code,
            afterCli,
            mcpError: mcpRes.isError,
            afterMcp,
            mcpRefused,
            limitedRunId,
            agyWhileOff: agyWhileOff === undefined,
            refusedAgyRefresh,
          };
        }),
      );

      expect(result).toEqual({
        agyDriver: "antigravity",
        grokDriver: "grok",
        agyAvailable: true,
        grokAvailable: true,
        agyUsageWindows: 1,
        grokUsageWindows: 1,
        agyTurn: { status: "completed", answers: ["Fake ACP agy answered."] },
        grokTurn: { status: "completed", answers: ["Fake ACP grok answered."] },
        cliCode: 0,
        afterCli: {
          limitRecovery: expect.objectContaining({
            runId: result.limitedRunId,
            resetAt: "2099-12-18T01:00:00.000Z",
            autoResume: true,
            snooze: false,
          }),
          snoozedUntil: null,
        },
        mcpError: false,
        afterMcp: {
          limitRecovery: expect.objectContaining({
            runId: result.limitedRunId,
            resetAt: "2099-12-18T01:00:00.000Z",
            autoResume: true,
            snooze: true,
          }),
          snoozedUntil: "2099-12-18T01:00:00.000Z",
        },
        mcpRefused: {
          isError: true,
          text: "threads.setLimitRecovery needs the auto-accept-edits level; this caller has read-only.",
        },
        limitedRunId: result.limitedRunId,
        agyWhileOff: true,
        refusedAgyRefresh: "CommandNotFound",
      });
    },
  );

  it("tells how much of each Antigravity turn came from the prompt cache", SLOW, async () => {
    const context = await run(
      Effect.gen(function* () {
        yield* invoke("agent-antigravity.refresh", {});
        const threadId = yield* thread(
          "antigravity",
          (yield* listed("antigravity"))?.models?.[0]?.slug,
        );
        yield* send(threadId, "hello");
        yield* wait(threadId);
        yield* send(threadId, "hello again");
        yield* wait(threadId);
        return yield* invoke<object>("threads.context", { threadId });
      }),
    );

    const spent = { inputTokens: 1000, cachedTokens: 900 };
    const ids = { runId: expect.any(String), itemId: expect.any(String) };
    expect(context).toEqual({
      usedTokens: 1234,
      maxTokens: 200_000,
      turns: [
        { ...ids, text: "hello", ...spent },
        { ...ids, text: "hello again", ...spent },
      ],
      parts: null,
    });
  });

  it("leaves no agent behind once the extension is off", SLOW, async () => {
    const override = NodePath.join(extensions(), "agent-acp");
    const result = await run(
      Effect.gen(function* () {
        yield* refresh;
        const before = ours(yield* providers);
        NodeFS.symlinkSync(OFF, override, "dir");
        const { off, refusedRefresh } = yield* Effect.gen(function* () {
          yield* until((all) => all.get("agent-acp")?.source === "space");
          return {
            off: ours(yield* providers),
            refusedRefresh: (yield* Effect.flip(refresh))._tag,
          };
        }).pipe(
          Effect.ensuring(
            Effect.gen(function* () {
              NodeFS.rmSync(override, { force: true });
              yield* Effect.ignore(
                until(
                  (all) =>
                    all.get("agent-acp")?.source === "builtin" &&
                    all.get("agent-acp")?.state === "active",
                ),
              );
            }),
          ),
        );
        return { before, off, refusedRefresh, on: (yield* refresh).length };
      }),
    );

    expect(result).toEqual({ before: 11, off: 0, refusedRefresh: "CommandNotFound", on: 11 });
  });
});
