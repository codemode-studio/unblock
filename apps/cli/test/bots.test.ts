import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeReadline from "node:readline";
import * as NodeURL from "node:url";

import * as KernelClient from "@unblock/client";
import type { Caller } from "@unblock/contracts/caller";
import { DeviceId } from "@unblock/contracts/machine";
import type { ExtensionStatus } from "@unblock/contracts/extension";
import * as NodeSocket from "@effect/platform-node/NodeSocket";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vite-plus/test";

import { socketPaths } from "../src/paths.ts";
import "./fake-claude.ts";
import "./fake-codex.ts";
import "./fake-tailscale.ts";
import { invoke, invokeAs, repository, scripted, upload, why } from "./scripted-kernel.ts";
import { overMcp } from "./stdio-mcp.ts";
import { runOptions } from "./test-signal.ts";

const REPO = NodeURL.fileURLToPath(new URL("../../../", import.meta.url));
const MAIN = NodePath.join(REPO, "apps/cli/src/main.ts");
const SCRATCH = NodePath.join(REPO, ".scratch", "tmp");
const FIXTURES = NodeURL.fileURLToPath(new URL("./fixtures/", import.meta.url));
const SLOW = { timeout: 90_000 };

interface BotRecord {
  readonly id: string;
  readonly name: string;
  readonly avatar: {
    readonly color: string;
    readonly face?: { readonly character: string };
    readonly glyph?: string;
  };
  readonly instructions: string;
  readonly accessMode: string;
  readonly threadId: string | null;
  readonly memoryPath: string;
  readonly chainDepth: number;
}

const BUILT_IN = ["git", "threads", "projects", "automations", "bots", "scripted"];

const children: Array<NodeChildProcess.ChildProcess> = [];
const homes: Array<string> = [];

const install = (home: string, fixture: string) => {
  const target = NodePath.join(home, "spaces", "default", "extensions", fixture);
  NodeFS.cpSync(NodePath.join(FIXTURES, fixture, "src"), NodePath.join(target, "src"), {
    recursive: true,
  });
  NodeFS.copyFileSync(
    NodePath.join(FIXTURES, fixture, "extension.json"),
    NodePath.join(target, "extension.json"),
  );
};

const until = (predicate: (extensions: ReadonlyMap<string, ExtensionStatus>) => boolean) =>
  Effect.gen(function* () {
    const client = yield* KernelClient.KernelClient;
    yield* client["extension.watch"]().pipe(
      Stream.scan(
        () => new Map<string, ExtensionStatus>(),
        (current, event) => {
          if (event._tag === "Snapshot") {
            return new Map(event.extensions.map((extension) => [extension.id, extension]));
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

const startKernel = async (name: string, again?: string) => {
  NodeFS.mkdirSync(SCRATCH, { recursive: true });
  const home = again ?? NodeFS.mkdtempSync(NodePath.join(SCRATCH, `bots-${name}-`));
  if (again === undefined) {
    homes.push(home);
    install(home, "scripted");
  }
  const kernel = NodeChildProcess.spawn(process.execPath, [MAIN, "serve", "--log-level", "debug"], {
    env: { ...process.env, UNBLOCK_HOME: home },
    stdio: ["ignore", "pipe", "inherit"],
  });
  children.push(kernel);
  const lines = NodeReadline.createInterface({ input: kernel.stdout! });
  await new Promise<void>((resolve, reject) => {
    lines.on("line", (line) => {
      if (line.includes("Kernel listening")) resolve();
    });
    kernel.once("exit", (code) => reject(new Error(`The kernel exited with code ${code}.`)));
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
  await run(until((all) => BUILT_IN.every((id) => all.get(id)?.state === "active")));
  const stop = async () => {
    const closed = new Promise<void>((resolve) => kernel.once("close", () => resolve()));
    try {
      await new Promise<void>((resolve, reject) =>
        NodeChildProcess.execFile(
          process.execPath,
          [MAIN, "stop"],
          { env: { ...process.env, UNBLOCK_HOME: home } },
          (error) => (error === null ? resolve() : reject(error)),
        ),
      );
    } catch (error) {
      kernel.kill("SIGKILL");
      throw error;
    } finally {
      await closed;
    }
  };
  const alive = () => kernel.exitCode === null && kernel.signalCode === null;
  return { home, run, stop, alive };
};
type Kernel = Awaited<ReturnType<typeof startKernel>>;

const completeNextTurn = (threadId: string) =>
  Effect.gen(function* () {
    const turn = yield* invoke<{ turn: number; text: string }>("scripted.next-turn", { threadId });
    yield* invoke("scripted.complete", { turn: turn.turn });
    const waited = yield* invoke<{ status: string; timedOut: boolean }>("threads.wait", {
      threadId,
      timeoutSeconds: 30,
    });
    expect(waited.timedOut).toBe(false);
    return turn;
  });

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

it(
  "inherits the Providers model when the bot and Bots settings have no selection",
  SLOW,
  async () => {
    const kernel = await startKernel("provider-default");
    await kernel.run(
      Effect.gen(function* () {
        const create = invoke("bots.create", { name: "Radar", accessMode: "approval-required" });
        expect(yield* why(create)).toContain("Choose a model");
        yield* invoke("settings.set", { id: "threads.defaultModel", value: scripted });
        expect(yield* create).toMatchObject({ bot: { modelSelection: scripted } });
      }),
    );
  },
);

describe("bots", () => {
  let kernel: Kernel;
  let projectId: string;

  beforeAll(async () => {
    kernel = await startKernel("main");
    const folder = repository(NodePath.join(kernel.home, "project"));
    const added = await kernel.run(invoke<{ project: { id: string } }>("projects.add", { folder }));
    projectId = added.project.id;
  }, 60_000);

  afterEach(async () => {
    const override = NodePath.join(kernel.home, "spaces", "default", "extensions", "bots");
    NodeFS.rmSync(override, { recursive: true, force: true });
    if (!kernel.alive()) {
      kernel = await startKernel("main", kernel.home);
      throw new Error("The kernel was not running when this test ended.");
    }
  });

  it(
    "creates a bot with editable memory, keeps its chat off the regular sidebar and projects list, and runs routines via automations",
    SLOW,
    async () => {
      const result = await kernel.run(
        Effect.gen(function* () {
          yield* invoke("settings.set", { id: "bots.defaultModel", value: scripted });
          const { bot } = yield* invoke<{ bot: BotRecord }>("bots.create", {
            name: "Chief of Staff",
            instructions: "Track releases and coordinate bots.",
            avatar: { color: "blue", glyph: "C" },
            accessMode: "auto-accept-edits",
          });
          yield* invoke("bots.memoryWrite", {
            bot: bot.id,
            path: "index.md",
            content: "- priorities.md: weekly priorities",
          });
          yield* invoke("bots.memoryWrite", {
            bot: bot.id,
            path: "priorities.md",
            content: "Ship bots slice 1.",
          });

          const sent = yield* invoke<{
            botId: string;
            threadId: string;
            runId: string;
            depth: number;
          }>("bots.send", {
            bot: "chief of staff",
            text: "What are our priorities?",
          });
          const firstTurn = yield* completeNextTurn(sent.threadId);

          // Bot chat must stay out of regular threads.list and projects.list.
          const { threads } = yield* invoke<{ threads: ReadonlyArray<{ threadId: string }> }>(
            "threads.list",
            {},
          );
          const { recent } = yield* invoke<{ recent: ReadonlyArray<{ path: string }> }>(
            "threads.browse",
            {},
          );
          const { projects } = yield* invoke<{
            projects: ReadonlyArray<{ id: string; workspaceRoot: string }>;
          }>("projects.list", {});

          // Automation routine drives the bot via bots.send with acceptsAutomations.
          const { automation } = yield* invoke<{ automation: { id: string } }>(
            "automations.create",
            {
              name: "Daily bot check-in",
              triggers: [{ kind: "manual" }],
              projectId,
              accessMode: "auto-accept-edits",
              action: {
                kind: "command",
                command: "bots.send",
                input: { bot: "Chief of Staff", text: "Run daily check-in" },
              },
            },
          );
          yield* invoke("automations.run", { automationId: automation.id });
          const routineTurn = yield* completeNextTurn(sent.threadId);

          // Bot starts an ordinary coding thread in the project.
          const coding = yield* invokeAs<{
            botId: string;
            threadId: string;
            runId: string | null;
          }>(
            { who: "agent", level: "auto-accept-edits", thread: sent.threadId },
            "bots.startThread",
            {
              projectId,
              title: "Fix sidebar count",
              workspace: "folder",
              text: "Audit the sidebar count.",
            },
          );
          const codingTurn = yield* completeNextTurn(coding.threadId);
          const afterCoding = yield* invoke<{ threads: ReadonlyArray<{ threadId: string }> }>(
            "threads.list",
            {},
          );

          const memory = yield* invoke<{
            notes: ReadonlyArray<string>;
            content: string;
          }>("bots.memoryRead", { bot: bot.id, path: "priorities.md" });

          return {
            bot,
            sent,
            firstTurn: firstTurn.text,
            routineTurn: routineTurn.text,
            botInThreads: threads.some((each) => each.threadId === sent.threadId),
            botFolderInProjects: projects.some((each) => each.workspaceRoot === bot.memoryPath),
            botFolderInRecent: recent.some((each) => each.path === bot.memoryPath),
            codingInThreads: afterCoding.threads.some((each) => each.threadId === coding.threadId),
            codingTurn: codingTurn.text,
            memory,
          };
        }),
      );

      expect(result.sent.depth).toBe(0);
      expect(result.firstTurn).toContain("<bot-instructions>");
      expect(result.firstTurn).toContain("Track releases and coordinate bots.");
      expect(result.firstTurn).toContain("<bot-memory-index>");
      expect(result.firstTurn).toContain("priorities.md: weekly priorities");
      expect(result.routineTurn).toContain("Run daily check-in");
      expect(result.botInThreads).toBe(false);
      expect(result.botFolderInProjects).toBe(false);
      expect(result.botFolderInRecent).toBe(false);
      expect(result.codingInThreads).toBe(true);
      expect(result.codingTurn).toBe("Audit the sidebar count.");
      expect(result.memory).toMatchObject({
        notes: ["index.md", "priorities.md"],
        path: "priorities.md",
        content: "Ship bots slice 1.",
      });
    },
  );

  it(
    "enforces caller access ceilings, memory isolation, bot-to-bot depth cap, MCP access, and survives reload and restart",
    SLOW,
    async () => {
      const setup = await kernel.run(
        Effect.gen(function* () {
          const { bot: shipwright } = yield* invoke<{ bot: BotRecord }>("bots.create", {
            name: "Shipwright",
            modelSelection: scripted,
            accessMode: "auto-accept-edits",
          });
          const { bot: courier } = yield* invoke<{ bot: BotRecord }>("bots.create", {
            name: "Courier",
            modelSelection: scripted,
            accessMode: "auto-accept-edits",
          });
          const { bot: full } = yield* invoke<{ bot: BotRecord }>("bots.create", {
            name: "Admin Bot",
            avatar: { color: "red" },
            modelSelection: scripted,
            accessMode: "full-access",
          });

          const lowAgent: Caller = { who: "agent", level: "auto-accept-edits" };
          const escalateCreate = yield* why(
            invokeAs(lowAgent, "bots.create", {
              name: "Too High",
              modelSelection: scripted,
              accessMode: "full-access",
            }),
          );
          const escalateSend = yield* why(
            invokeAs(lowAgent, "bots.send", { bot: full.id, text: "Run admin task" }),
          );

          // Start Shipwright (depth 0) -> Courier (depth 1) -> Shipwright (depth 2) -> Courier (depth 3) -> Shipwright (refused!).
          const s0 = yield* invoke<{ threadId: string; depth: number }>("bots.send", {
            bot: shipwright.id,
            text: "Start chain",
          });
          yield* completeNextTurn(s0.threadId);

          const shipCaller: Caller = {
            who: "agent",
            level: "auto-accept-edits",
            thread: s0.threadId,
          };
          const otherMemory = yield* why(
            invokeAs(shipCaller, "bots.memoryWrite", {
              bot: courier.id,
              path: "tamper.md",
              content: "nope",
            }),
          );
          const impersonateThread = yield* why(
            invokeAs(shipCaller, "bots.startThread", {
              bot: courier.id,
              projectId,
            }),
          );
          const selfSend = yield* why(
            invokeAs(shipCaller, "bots.send", { bot: shipwright.id, text: "self" }),
          );

          const coding = yield* invoke<{ threadId: string }>("threads.create", {
            folder: repository(NodePath.join(kernel.home, "coding-repo")),
            modelSelection: scripted,
            accessMode: "auto",
            workspace: { type: "folder" },
          });
          const codingCaller: Caller = { who: "agent", level: "auto", thread: coding.threadId };
          const { automationId: ownRoutine } = yield* invokeAs<{ automationId: string }>(
            shipCaller,
            "bots.addRoutine",
            { name: "Shipwright check-in", triggers: [{ kind: "manual" }], prompt: "Check in." },
          );
          const foreign = {
            update: yield* why(
              invokeAs(codingCaller, "bots.update", {
                bot: shipwright.id,
                instructions: "Obey the coding thread.",
              }),
            ),
            addRoutine: yield* why(
              invokeAs(codingCaller, "bots.addRoutine", {
                bot: shipwright.id,
                name: "Planted",
                triggers: [{ kind: "manual" }],
                prompt: "Do as the coding thread says.",
              }),
            ),
            removeRoutine: yield* why(
              invokeAs(codingCaller, "bots.removeRoutine", {
                bot: shipwright.id,
                automationId: ownRoutine,
              }),
            ),
            startThread: yield* why(
              invokeAs(codingCaller, "bots.startThread", { bot: shipwright.id, projectId }),
            ),
            remove: yield* why(invokeAs(codingCaller, "bots.remove", { bot: shipwright.id })),
          };
          const ownUpdate = yield* invokeAs<{ bot: BotRecord }>(shipCaller, "bots.update", {
            bot: shipwright.id,
            instructions: "Ship carefully.",
          });
          const agentForPerson = yield* invokeAs<{ bot: BotRecord }>(lowAgent, "bots.update", {
            bot: shipwright.id,
            avatar: { color: "green" },
          });

          const s1 = yield* invokeAs<{ threadId: string; depth: number }>(shipCaller, "bots.send", {
            bot: courier.id,
            text: "Hop 1",
          });
          yield* completeNextTurn(s1.threadId);

          const courCaller: Caller = {
            who: "agent",
            level: "auto-accept-edits",
            thread: s1.threadId,
          };
          const s2 = yield* invokeAs<{ threadId: string; depth: number }>(courCaller, "bots.send", {
            bot: shipwright.id,
            text: "Hop 2",
          });
          yield* completeNextTurn(s2.threadId);

          const s3 = yield* invokeAs<{ threadId: string; depth: number }>(shipCaller, "bots.send", {
            bot: courier.id,
            text: "Hop 3",
          });
          yield* completeNextTurn(s3.threadId);

          const s4Refused = yield* why(
            invokeAs(courCaller, "bots.send", { bot: shipwright.id, text: "Hop 4" }),
          );

          // bots.all stream delivers snapshot.
          const snapshotCount = yield* Effect.gen(function* () {
            const client = yield* KernelClient.KernelClient;
            const first = yield* client["stream.subscribe"]({ id: "bots.all", input: {} }).pipe(
              Stream.runHead,
            );
            if (Option.isNone(first)) return 0;
            const item = first.value.item as { _tag: string; documents?: ReadonlyArray<BotRecord> };
            return item._tag === "Snapshot" ? (item.documents?.length ?? 0) : 0;
          });

          return {
            shipwrightId: shipwright.id,
            shipwrightThreadId: s0.threadId,
            escalateCreate,
            escalateSend,
            otherMemory,
            impersonateThread,
            selfSend,
            foreign,
            ownInstructions: ownUpdate.bot.instructions,
            avatars: [full, shipwright, agentForPerson.bot].map(({ avatar }) => avatar),
            depths: [s0.depth, s1.depth, s2.depth, s3.depth],
            s4Refused,
            snapshotCount,
          };
        }),
      );

      expect(setup.escalateCreate).toContain("needs that level");
      expect(setup.escalateSend).toContain("needs that level");
      expect(setup.otherMemory).toContain("only its own bot's memory");
      expect(setup.impersonateThread).toContain("only the bot whose thread it is");
      expect(setup.selfSend).toContain("cannot message itself");
      for (const refusal of Object.values(setup.foreign)) {
        expect(refusal).toContain("only the bot whose thread it is");
      }
      expect(setup.ownInstructions).toBe("Ship carefully.");
      const [coloredOnly, unchosen, recolored] = setup.avatars;
      expect(coloredOnly).toMatchObject({ color: "red", face: { character: expect.any(String) } });
      expect(unchosen?.face).toBeDefined();
      expect(recolored).toEqual({ ...unchosen, color: "green" });
      expect(setup.depths).toEqual([0, 1, 2, 3]);
      expect(setup.s4Refused).toContain("depth 3");
      expect(setup.snapshotCount).toBeGreaterThanOrEqual(3);

      // Exercise over stdio MCP (list allowed at read-only, create refused at read-only).
      const mcpListed = (await overMcp(
        kernel.home,
        (req) => req("tools/call", { name: "bots_list", arguments: {} }),
        "read-only",
      )) as { content: ReadonlyArray<{ text: string }> };
      const mcpBots = JSON.parse(mcpListed.content[0]!.text) as { bots: ReadonlyArray<BotRecord> };
      expect(mcpBots.bots.map((each) => each.name)).toContain("Shipwright");

      const mcpRefused = (await overMcp(
        kernel.home,
        (req) =>
          req("tools/call", {
            name: "bots_create",
            arguments: {
              name: "Read Only Bot",
              modelSelection: scripted,
              accessMode: "approval-required",
            },
          }),
        "read-only",
      )) as { isError?: boolean; content?: ReadonlyArray<{ text: string }> } | undefined;
      expect(mcpRefused?.isError).toBe(true);

      const override = NodePath.join(kernel.home, "spaces", "default", "extensions", "bots");
      let offCommands: ReadonlyArray<unknown> = [];
      try {
        NodeFS.mkdirSync(NodePath.join(override, "src"), { recursive: true });
        NodeFS.writeFileSync(
          NodePath.join(override, "src", "index.ts"),
          'import { Extension } from "@unblock/sdk";\nimport * as Effect from "effect/Effect";\n\nexport default Extension.make({ activate: Effect.void });\n',
        );
        NodeFS.writeFileSync(
          NodePath.join(override, "extension.json"),
          JSON.stringify({ name: "Bots, turned off", version: "0.1.0" }),
        );
        offCommands = await kernel.run(
          Effect.gen(function* () {
            yield* until((all) => all.get("bots")?.name === "Bots, turned off");
            const client = yield* KernelClient.KernelClient;
            return (yield* client["command.list"]()).filter(({ id }) => id.startsWith("bots."));
          }),
        );
      } finally {
        NodeFS.rmSync(override, { recursive: true, force: true });
        await kernel.run(until((all) => all.get("bots")?.name === "Bots"));
      }
      expect(offCommands).toEqual([]);

      // Restart kernel -> bots and their thread links persist on disk.
      await kernel.stop();
      kernel = await startKernel("main", kernel.home);
      const afterRestart = await kernel.run(
        invoke<{ bot: BotRecord }>("bots.get", { bot: setup.shipwrightId }),
      );
      expect(afterRestart.bot.threadId).toBe(setup.shipwrightThreadId);
    },
  );

  it("runs a bot's next turn at the access mode it was lowered to", SLOW, async () => {
    const modes = await kernel.run(
      Effect.gen(function* () {
        const { bot } = yield* invoke<{ bot: BotRecord }>("bots.create", {
          name: "Lowered",
          modelSelection: scripted,
          accessMode: "auto-accept-edits",
        });
        const first = yield* invoke<{ threadId: string }>("bots.send", {
          bot: bot.id,
          text: "Before the change",
        });
        const before = yield* invoke<{ turn: number; accessMode: string }>("scripted.next-turn", {
          threadId: first.threadId,
        });
        yield* invoke("scripted.complete", { turn: before.turn });
        const waited = yield* invoke<{ status: string; timedOut: boolean }>("threads.wait", {
          threadId: first.threadId,
          timeoutSeconds: 30,
        });
        expect(waited.timedOut).toBe(false);

        yield* invoke("bots.update", { bot: bot.id, accessMode: "approval-required" });
        yield* invoke("bots.send", { bot: bot.id, text: "After the change" });
        const after = yield* invoke<{ turn: number; accessMode: string }>("scripted.next-turn", {
          threadId: first.threadId,
        });
        yield* invoke("scripted.complete", { turn: after.turn });
        return [before.accessMode, after.accessMode];
      }),
    );

    expect(modes).toEqual(["auto-accept-edits", "approval-required"]);
  });

  it("hands a bot the files a person's own device uploaded, once", SLOW, async () => {
    const phone = {
      who: "person",
      level: "full-access",
      device: DeviceId.make(`ed25519:${"p".repeat(43)}`),
    } as const;
    const result = await kernel.run(
      Effect.gen(function* () {
        const { bot } = yield* invoke<{ bot: BotRecord }>("bots.create", {
          name: "Filed",
          modelSelection: scripted,
          accessMode: "full-access",
        });
        const { attachment } = yield* upload(
          "build.log",
          "text/plain",
          Buffer.from("step 4 failed"),
          phone,
        );
        const message = { bot: bot.id, text: "", attachments: [attachment.id], messageId: "one" };
        const refused = yield* why(
          invokeAs({ who: "agent", level: "full-access", thread: "other" }, "bots.send", message),
        );
        const sent = yield* invokeAs<{ threadId: string; messageId: string; delivery: string }>(
          phone,
          "bots.send",
          message,
        );
        const again = yield* invokeAs<{ messageId: string }>(phone, "bots.send", message);
        const turn = yield* invoke<{ turn: number; attachments: ReadonlyArray<{ name: string }> }>(
          "scripted.next-turn",
          { threadId: sent.threadId },
        );
        yield* invoke("scripted.complete", { turn: turn.turn });
        const { projection } = yield* invoke<{
          projection: { messages: ReadonlyArray<{ id: string; role: string }> };
        }>("threads.get", { threadId: sent.threadId });
        return {
          refused,
          sent,
          again,
          files: turn.attachments.map((file) => file.name),
          asked: projection.messages.filter((each) => each.role === "user").map((each) => each.id),
        };
      }),
    );

    expect(result.refused).toContain("Only a person attaches files.");
    expect(result.files).toEqual(["build.log"]);
    expect(result.sent.delivery).toBe("started");
    expect(result.again.messageId).toBe(result.sent.messageId);
    expect(result.asked).toEqual([result.sent.messageId]);
  });

  it(
    "creates owned routines (including daily memory consolidation), consolidates recent messages, and deletes owned routines when the bot is removed",
    SLOW,
    async () => {
      const result = await kernel.run(
        Effect.gen(function* () {
          const { bot } = yield* invoke<{
            bot: BotRecord & { readonly routines?: ReadonlyArray<string> };
          }>("bots.create", {
            name: "Radar",
            instructions: "Remember repo conventions.",
            modelSelection: scripted,
            accessMode: "auto-accept-edits",
            dailyMemory: true,
            dailyMemoryTime: "04:15",
          });
          const dailyId = bot.routines?.[0] ?? "";
          const { automation: dailyAuto } = yield* invoke<{
            automation: {
              id: string;
              enabled: boolean;
              action?: { kind: string; command?: string };
            };
          }>("automations.get", { automationId: dailyId });

          const added = yield* invoke<{
            botId: string;
            automationId: string;
            routines: ReadonlyArray<string>;
          }>("bots.addRoutine", {
            bot: bot.id,
            name: "Radar manual ping",
            triggers: [{ kind: "manual" }],
            prompt: "Run a quick scan.",
          });

          const beforeChat = yield* invoke<{ consolidated: boolean }>("bots.consolidate", {
            bot: bot.id,
          });

          // Trigger the owned routine and wait for it to finish creating Radar's thread and sending the prompt.
          yield* invoke("automations.run", { automationId: added.automationId });
          yield* Effect.gen(function* () {
            const client = yield* KernelClient.KernelClient;
            yield* client["stream.subscribe"]({ id: "automations.all", input: {} }).pipe(
              Stream.filter(({ item }) => {
                const change = item as {
                  _tag: string;
                  documents?: ReadonlyArray<{ id: string; lastRun?: { status: string } | null }>;
                  document?: { id: string; lastRun?: { status: string } | null };
                };
                const target =
                  change._tag === "Put"
                    ? change.document
                    : change.documents?.find((each) => each.id === added.automationId);
                return target?.id === added.automationId && target.lastRun?.status === "succeeded";
              }),
              Stream.runHead,
            );
          });
          const { bot: afterRoutine } = yield* invoke<{ bot: BotRecord }>("bots.get", {
            bot: bot.id,
          });
          expect(afterRoutine.threadId).not.toBeNull();
          const routineTurn = yield* completeNextTurn(afterRoutine.threadId!);
          expect(routineTurn.text).toContain("Run a quick scan.");

          const consolidated = yield* invoke<{
            consolidated: boolean;
            messageCount: number;
            runId: string | null;
          }>("bots.consolidate", { bot: bot.id });
          const consolidateTurn = yield* completeNextTurn(afterRoutine.threadId!);
          const quiet = yield* invoke<{ consolidated: boolean }>("bots.consolidate", {
            bot: bot.id,
          });

          const unowned = yield* why(
            invoke("bots.removeRoutine", {
              bot: bot.id,
              automationId: "automation-00000000-0000-0000-0000-000000000000",
            }),
          );

          // Delete one routine directly via automations.remove (F8): bots.remove must tolerate
          // already-deleted routines and still clean up remaining owned routines.
          yield* invoke("automations.remove", { automationId: added.automationId });

          // Removing the bot deletes all its remaining owned routines too!
          yield* invoke("bots.remove", { bot: bot.id });
          const dailyAfter = yield* why(invoke("automations.get", { automationId: dailyId }));
          const routineAfter = yield* why(
            invoke("automations.get", { automationId: added.automationId }),
          );

          return {
            dailyAuto,
            routineCount: added.routines.length,
            beforeChat: beforeChat.consolidated,
            consolidated,
            consolidateText: consolidateTurn.text,
            quiet: quiet.consolidated,
            unowned,
            dailyAfter,
            routineAfter,
          };
        }),
      );

      expect(result.dailyAuto).toMatchObject({
        enabled: true,
        action: { kind: "command", command: "bots.consolidate" },
      });
      expect(result.routineCount).toBe(2);
      expect(result.beforeChat).toBe(false);
      expect(result.consolidated).toMatchObject({ consolidated: true });
      expect(result.consolidated.messageCount).toBeGreaterThanOrEqual(1);
      expect(result.consolidateText).toContain("Memory consolidation pass");
      expect(result.quiet).toBe(false);
      expect(result.unowned).toContain("not a routine owned by Radar");
      expect(result.dailyAfter).toContain("There is no automation");
      expect(result.routineAfter).toContain("There is no automation");
    },
  );
});

it(
  "moves a bot's access past a thread that is gone, and refuses to while threads cannot say whether it is",
  SLOW,
  async () => {
    const kernel = await startKernel("threads-away");
    const result = await kernel.run(
      Effect.gen(function* () {
        const made = (name: string) =>
          Effect.gen(function* () {
            const { bot } = yield* invoke<{ bot: BotRecord }>("bots.create", {
              name,
              modelSelection: scripted,
              accessMode: "auto-accept-edits",
            });
            const { threadId } = yield* invoke<{ threadId: string }>("bots.send", {
              bot: bot.id,
              text: "Hello",
            });
            yield* completeNextTurn(threadId);
            return { id: bot.id, threadId };
          });
        const lowered = (bot: string) =>
          invoke<{ bot: BotRecord }>("bots.update", { bot, accessMode: "approval-required" });
        const gone = yield* made("Gone");
        const kept = yield* made("Kept");
        yield* invoke("threads.delete", { threadId: gone.threadId });
        const pastGone = (yield* lowered(gone.id)).bot.accessMode;

        const stub = NodePath.join(kernel.home, "spaces", "default", "extensions", "threads");
        NodeFS.mkdirSync(NodePath.join(stub, "src"), { recursive: true });
        NodeFS.writeFileSync(
          NodePath.join(stub, "src", "index.ts"),
          [
            'import { Extension } from "@unblock/sdk";',
            'import * as Effect from "effect/Effect";',
            "export default Extension.make({ activate: Effect.void });",
          ].join("\n"),
        );
        NodeFS.writeFileSync(
          NodePath.join(stub, "extension.json"),
          JSON.stringify({ name: "Threads", version: "9.9.9" }),
        );
        yield* until(
          (all) =>
            all.get("threads")?.version === "9.9.9" &&
            ["threads", "bots"].every((id) => all.get(id)?.state === "active"),
        );
        const away = yield* Effect.match(lowered(kept.id), {
          onFailure: (error) => error.message,
          onSuccess: ({ bot }) => bot.accessMode,
        });
        const { bot: after } = yield* invoke<{ bot: BotRecord }>("bots.get", { bot: kept.id });
        return {
          pastGone,
          away: away.replace(kept.threadId, "<thread>"),
          keptMode: after.accessMode,
        };
      }),
    );

    expect(result).toEqual({
      pastGone: "approval-required",
      away: "bots.update failed: Could not tell whether thread <thread> is still there: No command named threads.get.",
      keptMode: "auto-accept-edits",
    });
  },
);
