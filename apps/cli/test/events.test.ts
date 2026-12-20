import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeReadline from "node:readline";
import * as NodeURL from "node:url";

import * as KernelClient from "@unblock/client";
import type { Caller } from "@unblock/contracts/caller";
import type { StreamItem } from "@unblock/contracts/stream";
import * as NodeSocket from "@effect/platform-node/NodeSocket";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";

import { socketPaths } from "../src/paths.ts";
import "./fake-claude.ts";
import "./fake-codex.ts";
import "./fake-tailscale.ts";
import { connect } from "./http-mcp.ts";
import { runOptions } from "./test-signal.ts";

const REPO = NodeURL.fileURLToPath(new URL("../../../", import.meta.url));
const MAIN = NodePath.join(REPO, "apps/cli/src/main.ts");
const SCRIPTED = NodeURL.fileURLToPath(new URL("./fixtures/scripted", import.meta.url));
const MODEL = { instanceId: "scripted", model: "scripted-model" };
const SLOW = { timeout: 20_000 };

let home: string;
let kernel: NodeChildProcess.ChildProcess;

const startKernel = async () => {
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
};

const stopKernel = async () => {
  const exited = new Promise((resolve) => kernel.once("exit", resolve));
  kernel.kill();
  await exited;
};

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

const invoke = (id: string, input: object) =>
  Effect.flatMap(KernelClient.KernelClient, (client) => client["command.invoke"]({ id, input }));

const invokeAs = (caller: Caller, id: string, input: object) =>
  Effect.flatMap(KernelClient.KernelClient, (client) =>
    client["command.invoke"]({ id, input, caller }),
  );

interface Published {
  readonly event: { readonly id: string; readonly seq: number; readonly source: string };
}

/** The events matching `pattern` from now on, in the order the bus sent them. */
const following = (pattern: string) =>
  Effect.gen(function* () {
    const client = yield* KernelClient.KernelClient;
    const received = yield* Queue.unbounded<StreamItem>();
    yield* client["stream.subscribe"]({ id: "events.stream", input: { pattern } }).pipe(
      Stream.runForEach((item) => Queue.offer(received, item)),
      Effect.forkScoped,
    );
    yield* Queue.take(received);
    return Effect.map(
      Queue.take(received),
      ({ item }) => (item as { event: { topic: string; source: string } }).event,
    );
  });

/** An automation that publishes `publishes` when an event on `topic` fires it, or by hand without one. */
const publisherOn = (
  projectId: string,
  name: string,
  accessMode: string,
  topic: string | undefined,
  publishes: string,
) =>
  Effect.map(
    invoke("automations.create", {
      name,
      projectId,
      accessMode,
      triggers: [topic === undefined ? { kind: "manual" } : { kind: "events.topic", topic }],
      action: { kind: "command", command: "events.publish", input: { topic: publishes } },
    }),
    (created) => (created as { automation: { id: string } }).automation.id,
  );

const runsOf = (automationId: string) =>
  Effect.map(
    invoke("automations.runs", { automationId }),
    (listed) => (listed as { runs: ReadonlyArray<{ depth: number }> }).runs,
  );

const waitAutomations = (ids: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const client = yield* KernelClient.KernelClient;
    yield* client["stream.subscribe"]({ id: "automations.all", input: {} }).pipe(
      Stream.scan(
        (): ReadonlySet<string> => new Set(),
        (seen, { item }) => {
          const doc = item as {
            _tag?: string;
            documents?: ReadonlyArray<{ id: string }>;
            document?: { id: string };
          };
          const next = new Set(seen);
          if (doc._tag === "Snapshot") {
            for (const entry of doc.documents ?? []) next.add(entry.id);
          } else if (doc._tag === "Put" && doc.document !== undefined) {
            next.add(doc.document.id);
          }
          return next;
        },
      ),
      Stream.filter((seen) => ids.every((id) => seen.has(id))),
      Stream.runHead,
    );
  });

const waitActive = Effect.gen(function* () {
  const client = yield* KernelClient.KernelClient;
  yield* client["extension.watch"]().pipe(
    Stream.scan(
      (): ReadonlyMap<string, string> => new Map(),
      (states, event) => {
        if (event._tag === "Snapshot") {
          return new Map(event.extensions.map((status) => [status.id, status.state]));
        }
        const next = new Map(states);
        if (event._tag === "Removed") next.delete(event.id);
        else next.set(event.status.id, event.status.state);
        return next;
      },
    ),
    Stream.filter((states) =>
      ["events", "automations", "bots", "threads", "scripted"].every(
        (id) => states.get(id) === "active",
      ),
    ),
    Stream.runHead,
  );
});

const runCli = (args: ReadonlyArray<string>) =>
  NodeChildProcess.execFileSync(process.execPath, [MAIN, ...args], {
    env: { ...process.env, UNBLOCK_HOME: home },
    encoding: "utf8",
  });

beforeAll(async () => {
  const scratch = NodePath.join(REPO, ".scratch", "tmp");
  NodeFS.mkdirSync(scratch, { recursive: true });
  home = NodeFS.mkdtempSync(NodePath.join(scratch, "events-"));
  const target = NodePath.join(home, "spaces", "default", "extensions", "scripted");
  NodeFS.cpSync(NodePath.join(SCRIPTED, "src"), NodePath.join(target, "src"), { recursive: true });
  NodeFS.copyFileSync(
    NodePath.join(SCRIPTED, "extension.json"),
    NodePath.join(target, "extension.json"),
  );
  await startKernel();
  await run(waitActive);
});

afterAll(async () => {
  await stopKernel();
  NodeFS.rmSync(home, { recursive: true, force: true });
});

describe("events bus, topic triggers, @mentions and bot-to-bot chats", () => {
  it(
    "fires no automation above the publisher's access, names who published, and keeps a subscription its maker's",
    SLOW,
    async () => {
      const folder = NodePath.join(home, "spoof-repo");
      NodeFS.mkdirSync(folder, { recursive: true });

      const result = await run(
        Effect.gen(function* () {
          const { project } = (yield* invoke("projects.add", { folder })) as {
            project: { id: string };
          };
          const agent: Caller = { who: "agent", level: "auto-accept-edits", thread: "spoof-t1" };
          const high = yield* publisherOn(project.id, "High", "auto", "spoof.ping", "spoof.high");
          const low = yield* publisherOn(
            project.id,
            "Low",
            "auto-accept-edits",
            "spoof.ping",
            "spoof.low",
          );
          const marker = yield* publisherOn(
            project.id,
            "Marker",
            "auto-accept-edits",
            "spoof.marker",
            "spoof.marked",
          );
          yield* waitAutomations([high, low, marker]);
          const next = yield* following("spoof.*");

          const spoofed = (yield* invokeAs(agent, "events.publish", {
            topic: "spoof.ping",
            source: "inbox",
          })) as Published;
          yield* invoke("events.publish", { topic: "spoof.marker" });
          const seenAfterAgent: Array<string> = [];
          while (
            !seenAfterAgent.includes("spoof.low") ||
            !seenAfterAgent.includes("spoof.marked")
          ) {
            seenAfterAgent.push((yield* next).topic);
          }
          const highRunsAfterAgent = (yield* runsOf(high)).length;

          yield* invoke("events.publish", { topic: "spoof.ping" });
          let fromHigh = yield* next;
          while (fromHigh.topic !== "spoof.high") fromHigh = yield* next;
          const highRunsAfterPerson = (yield* runsOf(high)).length;

          const personSub = (yield* invoke("events.subscribe", { pattern: "spoof.*" })) as {
            subscription: { id: string };
          };
          const agentSub = (yield* invokeAs(agent, "events.subscribe", {
            pattern: "spoof.ping",
          })) as { subscription: { id: string } };
          const foreign = yield* invokeAs(agent, "events.unsubscribe", {
            id: personSub.subscription.id,
          }).pipe(
            Effect.as("removed"),
            Effect.catch((refused) => Effect.succeed(refused.message)),
          );
          const own = (yield* invokeAs(agent, "events.unsubscribe", {
            id: agentSub.subscription.id,
          })) as { removed: boolean };
          const byPerson = (yield* invoke("events.unsubscribe", {
            id: personSub.subscription.id,
          })) as { removed: boolean };

          return {
            spoofedSource: spoofed.event.source,
            afterAgent: seenAfterAgent.filter(
              (topic) => topic !== "spoof.marker" && topic !== "spoof.marked",
            ),
            highRunsAfterAgent,
            highRunsAfterPerson,
            automationSource: fromHigh.source,
            foreign,
            own: own.removed,
            byPerson: byPerson.removed,
          };
        }),
      );

      expect(result.highRunsAfterAgent).toBe(0);
      expect(result.highRunsAfterPerson).toBe(1);
      expect(result.afterAgent).toEqual(["spoof.ping", "spoof.low"]);
      expect(result.spoofedSource).toBe("agent:inbox");
      expect(result.automationSource).toBe("automations");
      expect(result.foreign).toContain("made by another caller");
      expect(result.own).toBe(true);
      expect(result.byPerson).toBe(true);
    },
  );

  it("stops a chain of automations that publish events after one generation", SLOW, async () => {
    const folder = NodePath.join(home, "chain-repo");
    NodeFS.mkdirSync(folder, { recursive: true });

    const result = await run(
      Effect.gen(function* () {
        const { project } = (yield* invoke("projects.add", { folder })) as {
          project: { id: string };
        };
        const on = (name: string, topic: string | undefined, publishes: string) =>
          publisherOn(project.id, name, "auto-accept-edits", topic, publishes);
        const first = yield* on("First", undefined, "chain.second");
        const second = yield* on("Second", "chain.second", "chain.third");
        const third = yield* on("Third", "chain.third", "chain.fourth");
        const marker = yield* on("Marker", "chain.end", "chain.ended");
        yield* waitAutomations([first, second, third, marker]);
        const next = yield* following("chain.*");

        yield* invoke("automations.run", { automationId: first });
        const chained = [yield* next, yield* next].map((event) => event.topic);
        yield* invoke("events.publish", { topic: "chain.end" });
        const ended = [yield* next, yield* next].map((event) => event.topic);
        return {
          chained,
          ended,
          depths: [yield* runsOf(first), yield* runsOf(second), yield* runsOf(third)].map((runs) =>
            runs.map((each) => each.depth),
          ),
        };
      }),
    );

    expect(result.chained).toEqual(["chain.second", "chain.third"]);
    expect(result.ended).toEqual(["chain.end", "chain.ended"]);
    expect(result.depths).toEqual([[0], [1], []]);
  });

  it(
    "resumes the stream with every event after the one given before it goes live",
    SLOW,
    async () => {
      const result = await run(
        Effect.gen(function* () {
          const client = yield* KernelClient.KernelClient;
          const published: Array<number> = [];
          for (let index = 0; index < 8; index++) {
            const { event } = (yield* invoke("events.publish", {
              topic: "resume.tick",
              payload: { index },
            })) as Published;
            published.push(event.seq);
          }
          const received = yield* Queue.unbounded<StreamItem>();
          yield* client["stream.subscribe"]({
            id: "events.stream",
            input: { pattern: "resume.*", afterSeq: published[0]! - 1, limit: 3 },
          }).pipe(
            Stream.runForEach((item) => Queue.offer(received, item)),
            Effect.forkScoped,
          );
          const snapshot = yield* Queue.take(received);
          const live = (yield* invoke("events.publish", { topic: "resume.live" })) as Published;
          const after: Array<number> = [];
          while (after.at(-1) !== live.event.seq)
            after.push((yield* Queue.take(received)).sequence);
          return {
            published,
            snapshotSequence: snapshot.sequence,
            inSnapshot: (snapshot.item as { events: ReadonlyArray<{ seq: number }> }).events.map(
              (event) => event.seq,
            ),
            after,
            live: live.event.seq,
          };
        }),
      );

      expect(result.inSnapshot).toEqual(result.published.slice(0, 3));
      expect(result.snapshotSequence).toBe(result.published[2]);
      expect(result.after).toEqual([...result.published.slice(3), result.live]);
    },
  );

  it("publishes and lists events via CLI", SLOW, async () => {
    const cliPublished = JSON.parse(
      runCli([
        "run",
        "events.publish",
        "--input",
        JSON.stringify({
          topic: "deploy.started",
          payload: { env: "staging", repo: "donnes/monodrive" },
          idempotencyKey: "cli-deploy-1",
        }),
      ]),
    ) as { event: { id: string; seq: number; topic: string }; duplicate: boolean };
    expect(cliPublished.duplicate).toBe(false);
    expect(cliPublished.event.topic).toBe("deploy.started");

    const cliListed = JSON.parse(
      runCli(["run", "events.list", "--input", JSON.stringify({ pattern: "deploy.*" })]),
    ) as { events: ReadonlyArray<{ id: string }> };
    expect(cliListed.events.some((e) => e.id === cliPublished.event.id)).toBe(true);
  });

  it("subscribes via RPC, streams live, and fires an events.topic bot routine", SLOW, async () => {
    const result = await run(
      Effect.gen(function* () {
        const client = yield* KernelClient.KernelClient;
        const received = yield* Queue.unbounded<StreamItem>();
        yield* client["stream.subscribe"]({
          id: "events.stream",
          input: { pattern: "ci.*", match: { repo: "donnes/monodrive" } },
        }).pipe(
          Stream.runForEach((item) => Queue.offer(received, item)),
          Effect.forkScoped,
        );
        const snapshot = yield* Queue.take(received);

        const sub = (yield* invoke("events.subscribe", {
          pattern: "ci.*",
          match: { repo: "donnes/monodrive" },
          subscriber: "chief",
        })) as { subscription: { id: string }; created: boolean };
        const subs = (yield* invoke("events.subscriptions", { subscriber: "chief" })) as {
          subscriptions: ReadonlyArray<{ id: string }>;
        };

        const { bot } = (yield* invoke("bots.create", {
          name: "Chief of Staff",
          instructions: "Triage CI failures concisely.",
          modelSelection: MODEL,
          accessMode: "auto-accept-edits",
        })) as { bot: { id: string } };

        const routine = (yield* invoke("bots.addRoutine", {
          bot: bot.id,
          name: "Triage CI failures",
          triggers: [
            { kind: "events.topic", topic: "ci.failed", match: { repo: "donnes/monodrive" } },
          ],
          prompt: "Inspect the failing CI event.",
        })) as { automationId: string };

        yield* waitAutomations([routine.automationId]);

        yield* invoke("events.publish", {
          topic: "ci.failed",
          payload: { repo: "donnes/other" },
        });

        const published = (yield* invoke("events.publish", {
          topic: "ci.failed",
          payload: { repo: "donnes/monodrive", runId: 901 },
        })) as { event: { id: string; seq: number } };

        const streamed = yield* Queue.take(received);

        const botThreadId = yield* client["stream.subscribe"]({ id: "bots.all", input: {} }).pipe(
          Stream.map(({ item }) => {
            const doc = item as {
              _tag?: string;
              documents?: ReadonlyArray<{ id: string; threadId: string | null }>;
              document?: { id: string; threadId: string | null };
            };
            if (doc._tag === "Snapshot") {
              return doc.documents?.find((d) => d.id === bot.id)?.threadId ?? null;
            }
            if (doc._tag === "Put" && doc.document?.id === bot.id) {
              return doc.document.threadId;
            }
            return null;
          }),
          Stream.filter((id): id is string => id !== null),
          Stream.runHead,
          Effect.map((opt) => (opt._tag === "Some" ? opt.value : "")),
        );

        const next = (yield* invoke("scripted.next-turn", { threadId: botThreadId })) as {
          turn: number;
          text: string;
        };
        yield* invoke("scripted.text", {
          turn: next.turn,
          itemId: `triage-${next.turn}`,
          text: "Triaged CI run 901.",
          completed: true,
        });
        yield* invoke("scripted.complete", { turn: next.turn });

        const unsub = (yield* invoke("events.unsubscribe", { id: sub.subscription.id })) as {
          removed: boolean;
        };

        return { snapshot, sub, subs, routine, published, streamed, next, unsub };
      }),
    );

    expect((result.snapshot.item as { kind: string }).kind).toBe("snapshot");
    expect(result.sub.created).toBe(true);
    expect(result.subs.subscriptions).toHaveLength(1);
    expect(result.unsub.removed).toBe(true);
    expect(result.streamed.item).toMatchObject({
      kind: "event",
      event: { id: result.published.event.id, topic: "ci.failed" },
    });
    expect(result.next.text).toContain("Inspect the failing CI event.");
    expect(result.next.text).toContain("donnes/monodrive");
    expect(result.next.text).toContain("901");
  });

  it(
    "enforces caller access over MCP for events_publish and bots_send mentions",
    SLOW,
    async () => {
      const repoDir = NodePath.join(home, "mcp-access-repo");
      NodeFS.mkdirSync(repoDir, { recursive: true });

      const result = await run(
        Effect.gen(function* () {
          const [{ threadId: codingThreadId }, { bot: peerBot }, { bot: rootBot }] =
            yield* Effect.all(
              [
                invoke("threads.create", {
                  folder: repoDir,
                  modelSelection: MODEL,
                  accessMode: "auto-accept-edits",
                  title: "Check MCP access",
                }) as Effect.Effect<{ threadId: string }, unknown, KernelClient.KernelClient>,
                invoke("bots.create", {
                  name: "PeerOps",
                  instructions: "Peer ops.",
                  modelSelection: MODEL,
                  accessMode: "auto-accept-edits",
                }) as Effect.Effect<{ bot: { id: string } }, unknown, KernelClient.KernelClient>,
                invoke("bots.create", {
                  name: "RootOps",
                  instructions: "High-privilege ops.",
                  modelSelection: MODEL,
                  accessMode: "full-access",
                }) as Effect.Effect<{ bot: { id: string } }, unknown, KernelClient.KernelClient>,
              ],
              { concurrency: "unbounded" },
            );

          yield* invoke("threads.send", {
            threadId: codingThreadId,
            text: "Check access.",
          });
          const codingTurn = (yield* invoke("scripted.next-turn", {
            threadId: codingThreadId,
          })) as {
            turn: number;
            mcp?: { url: string; authorization: string };
          };
          if (!codingTurn.mcp) throw new Error("Expected MCP session on scripted turn");
          const mcpClient = yield* Effect.promise(() =>
            connect(codingTurn.mcp!.url, codingTurn.mcp!.authorization),
          );
          const mcpPub = yield* Effect.promise(() =>
            mcpClient.call("events_publish", {
              topic: "agent.ping",
              payload: { from: "coding-thread" },
            }),
          );
          const mcpRefused = yield* Effect.promise(() =>
            mcpClient.call("bots_send", {
              bot: peerBot.id,
              text: "Trying to escalate",
              mentions: [{ kind: "bot", id: rootBot.id }],
            }),
          );
          yield* invoke("scripted.complete", { turn: codingTurn.turn });
          yield* invoke("threads.wait", { threadId: codingThreadId, timeoutSeconds: 10 });
          return { mcpPub, mcpRefused };
        }),
      );

      expect(result.mcpPub.isError).toBe(false);
      expect(result.mcpRefused.isError).toBe(true);
    },
  );

  it(
    "handles @thread and @bot mentions, records pair chat + activity, and emits events",
    SLOW,
    async () => {
      const repoDir = NodePath.join(home, "mention-repo");
      NodeFS.mkdirSync(repoDir, { recursive: true });

      const result = await run(
        Effect.gen(function* () {
          const [{ threadId: codingThreadId }, { bot: coordinator }, { bot: shipwright }] =
            yield* Effect.all(
              [
                invoke("threads.create", {
                  folder: repoDir,
                  modelSelection: MODEL,
                  accessMode: "auto-accept-edits",
                  title: "Fix checkout crash on resume",
                }) as Effect.Effect<{ threadId: string }, unknown, KernelClient.KernelClient>,
                invoke("bots.create", {
                  name: "Coordinator",
                  instructions: "Coordinate fixes.",
                  modelSelection: MODEL,
                  accessMode: "auto-accept-edits",
                }) as Effect.Effect<{ bot: { id: string } }, unknown, KernelClient.KernelClient>,
                invoke("bots.create", {
                  name: "Shipwright",
                  instructions: "Open focused fix PRs.",
                  modelSelection: MODEL,
                  accessMode: "auto-accept-edits",
                }) as Effect.Effect<{ bot: { id: string } }, unknown, KernelClient.KernelClient>,
              ],
              { concurrency: "unbounded" },
            );

          yield* invoke("threads.send", {
            threadId: codingThreadId,
            text: "Checkout crashes with EXC_BAD_ACCESS after resume.",
          });
          const codingTurn = (yield* invoke("scripted.next-turn", {
            threadId: codingThreadId,
          })) as { turn: number };
          yield* invoke("scripted.text", {
            turn: codingTurn.turn,
            itemId: `coding-${codingTurn.turn}`,
            text: "Found a dangling delegate in CheckoutSheet.",
            completed: true,
          });
          yield* invoke("scripted.complete", { turn: codingTurn.turn });
          yield* invoke("threads.wait", { threadId: codingThreadId, timeoutSeconds: 10 });

          const sent = (yield* invoke("bots.send", {
            bot: coordinator.id,
            text: "Loop in Shipwright and check this checkout crash.",
            mentions: [
              { kind: "thread", threadId: codingThreadId },
              { kind: "bot", id: shipwright.id },
            ],
          })) as {
            botId: string;
            threadId: string;
            deliveredTo?: ReadonlyArray<{ botId: string; threadId: string }>;
          };

          const peerThreadId = sent.deliveredTo?.[0]?.threadId;
          if (!peerThreadId) throw new Error("Expected auto-delivery to Shipwright");

          const [chiefTurn, shipTurn] = yield* Effect.all(
            [
              invoke("scripted.next-turn", { threadId: sent.threadId }) as Effect.Effect<
                { turn: number; text: string },
                unknown,
                KernelClient.KernelClient
              >,
              invoke("scripted.next-turn", { threadId: peerThreadId }) as Effect.Effect<
                { turn: number; text: string },
                unknown,
                KernelClient.KernelClient
              >,
            ],
            { concurrency: "unbounded" },
          );
          yield* Effect.all(
            [
              invoke("scripted.complete", { turn: chiefTurn.turn }),
              invoke("scripted.complete", { turn: shipTurn.turn }),
            ],
            { concurrency: "unbounded" },
          );

          const [chiefActivity, shipActivity, pair, busEvents] = yield* Effect.all(
            [
              invoke("bots.activity", { bot: coordinator.id }) as Effect.Effect<
                { activities: ReadonlyArray<{ kind: string; peerBotName?: string }> },
                unknown,
                KernelClient.KernelClient
              >,
              invoke("bots.activity", { bot: shipwright.id }) as Effect.Effect<
                { activities: ReadonlyArray<{ kind: string; peerBotName?: string }> },
                unknown,
                KernelClient.KernelClient
              >,
              invoke("bots.pairMessages", {
                botA: coordinator.id,
                botB: shipwright.id,
              }) as Effect.Effect<
                {
                  messages: ReadonlyArray<{ fromBotName: string; toBotName: string; text: string }>;
                },
                unknown,
                KernelClient.KernelClient
              >,
              invoke("events.list", { pattern: "bot.*" }) as Effect.Effect<
                { events: ReadonlyArray<{ topic: string }> },
                unknown,
                KernelClient.KernelClient
              >,
            ],
            { concurrency: "unbounded" },
          );

          return {
            sent,
            chiefTurn,
            shipTurn,
            chiefActivity,
            shipActivity,
            pair,
            busEvents,
          };
        }),
      );

      expect(result.sent.deliveredTo).toHaveLength(1);
      expect(result.chiefTurn.text).toContain("Fix checkout crash on resume");
      expect(result.chiefTurn.text).toContain("Found a dangling delegate in CheckoutSheet.");
      expect(result.shipTurn.text).toContain("Coordinator");
      expect(result.shipTurn.text).toContain("Fix checkout crash on resume");
      expect(
        result.chiefActivity.activities.some(
          (a) => a.kind === "messaged" && a.peerBotName === "Shipwright",
        ),
      ).toBe(true);
      expect(
        result.shipActivity.activities.some(
          (a) => a.kind === "message_from" && a.peerBotName === "Coordinator",
        ),
      ).toBe(true);
      expect(result.pair.messages).toHaveLength(1);
      expect(result.pair.messages[0]!.fromBotName).toBe("Coordinator");
      expect(result.pair.messages[0]!.toBotName).toBe("Shipwright");
      expect(result.busEvents.events.some((e) => e.topic === "bot.mentioned")).toBe(true);
      expect(result.busEvents.events.some((e) => e.topic === "bot.message.sent")).toBe(true);
    },
  );
});
