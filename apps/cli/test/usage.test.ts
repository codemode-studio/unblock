import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeReadline from "node:readline";
import * as NodeURL from "node:url";

import * as NodeSocket from "@effect/platform-node/NodeSocket";
import * as KernelClient from "@unblock/client";
import type { Caller } from "@unblock/contracts/caller";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { afterAll, beforeAll, expect, it } from "vite-plus/test";

import { socketPaths } from "../src/paths.ts";
import "./fake-claude.ts";
import "./fake-codex.ts";
import { runOptions } from "./test-signal.ts";

const MAIN = NodeURL.fileURLToPath(new URL("../src/main.ts", import.meta.url));
const SLOW = { timeout: 30_000 };
const PERSON: Caller = { level: "full-access", who: "person" };
const CLAUDE = "claudeAgent";
const AGENT: Caller = { level: "full-access", who: "agent", thread: "thread:one" };

let folder: string;
let person: string;
let saved: string;
let kernel: NodeChildProcess.ChildProcess;

const put = (path: string, contents: string) => {
  NodeFS.mkdirSync(NodePath.dirname(path), { recursive: true });
  NodeFS.writeFileSync(path, contents);
};

const claudeLine = (id: string, output: number, at = Date.now()) =>
  `${JSON.stringify({
    type: "assistant",
    timestamp: new Date(at).toISOString(),
    requestId: `req_${id}`,
    sessionId: "session-1",
    message: {
      id: `msg_${id}`,
      model: "claude-test",
      usage: { input_tokens: 100, cache_read_input_tokens: 1000, output_tokens: output },
    },
  })}\n`;

const codexLines = () =>
  [
    { type: "session_meta", payload: { id: "codex-1" } },
    { type: "turn_context", payload: { model: "gpt-test" } },
    {
      type: "event_msg",
      payload: {
        type: "token_count",
        info: { last_token_usage: { input_tokens: 30, output_tokens: 7 } },
      },
    },
  ]
    .map((line) => `${JSON.stringify({ timestamp: new Date().toISOString(), ...line })}\n`)
    .join("");

const session = (name: string) => NodePath.join(person, ".claude/projects/app", name);

beforeAll(async () => {
  folder = NodeFS.mkdtempSync(NodePath.join(process.env.XDG_RUNTIME_DIR || "/tmp", "un-test-"));
  person = NodePath.join(folder, "person");
  const home = NodePath.join(folder, "un");
  saved = NodePath.join(home, "spaces/default/data/usage");
  put(session("one.jsonl"), claudeLine("1", 10));
  put(session("fork.jsonl"), claudeLine("1", 10) + claudeLine("2", 20));
  put(session("old.jsonl"), claudeLine("0", 5000, Date.now() - 20 * 86_400_000));
  put(NodePath.join(person, ".codex/sessions/2026/rollout.jsonl"), codexLines());
  const price = { input_cost_per_token: 1e-3, output_cost_per_token: 1e-2 };
  put(
    NodePath.join(saved, "prices.json"),
    JSON.stringify({
      at: Date.now(),
      document: { "claude-test": { ...price, cache_read_input_token_cost: 1e-4 } },
    }),
  );
  const {
    CLAUDE_CONFIG_DIR: _claude,
    CODEX_HOME: _codex,
    GROK_HOME: _grok,
    ...inherited
  } = process.env;
  kernel = NodeChildProcess.spawn(process.execPath, [MAIN, "serve"], {
    env: { ...inherited, HOME: person, UNBLOCK_HOME: home },
    stdio: ["ignore", "pipe", "inherit"],
  });
  await new Promise<void>((resolve, reject) => {
    NodeReadline.createInterface({ input: kernel.stdout! }).on("line", (line) => {
      if (line.includes("Kernel listening")) resolve();
    });
    kernel.once("exit", (code) => reject(new Error(`The kernel exited with code ${code}.`)));
  });
}, 60_000);

afterAll(async () => {
  const exited = new Promise((resolve) => kernel.once("exit", resolve));
  kernel.kill();
  await exited;
  NodeFS.rmSync(folder, { recursive: true, force: true });
});

const run = <A, E>(effect: Effect.Effect<A, E, KernelClient.KernelClient | Scope.Scope>) =>
  Effect.runPromise(
    effect.pipe(
      Effect.provide(
        KernelClient.layerLocalSocket.pipe(
          Layer.provide(
            NodeSocket.layerNet({ path: socketPaths(NodePath.join(folder, "un")).socket }),
          ),
        ),
      ),
      Effect.scoped,
    ),
    runOptions(),
  );

const invoke = (id: string, input: object, caller = PERSON) =>
  run(
    Effect.flatMap(KernelClient.KernelClient, (client) =>
      client["command.invoke"]({ id, input, caller }),
    ),
  );

interface Usage {
  readonly starts: ReadonlyArray<string>;
  readonly rows: ReadonlyArray<{
    readonly at: string;
    readonly agent: string;
    readonly model: string;
    readonly tokens: {
      readonly input: number;
      readonly cacheRead: number;
      readonly output: number;
    };
    readonly costUsd: number;
    readonly savedUsd: number;
    readonly unpricedTokens: number;
  }>;
}

const read = (period: string) =>
  invoke("usage.read", { period, timeZone: "UTC", fresh: true }) as Promise<Usage>;
const allow = (agents: ReadonlyArray<string>, allowed: boolean, caller?: Caller) =>
  invoke("usage.allow", { agents, allowed }, caller);

const outputs = ({ rows }: Usage) => {
  const sums: Record<string, number> = {};
  for (const { agent, tokens } of rows) sums[agent] = (sums[agent] ?? 0) + tokens.output;
  return sums;
};

/** The agents as `usage.agents` lists them, once `ready` says so. */
const agentsOnce = (ready: (agents: ReadonlyArray<Record<string, unknown>>) => boolean) =>
  run(
    Effect.flatMap(KernelClient.KernelClient, (client) =>
      client["stream.subscribe"]({ id: "usage.agents", input: {} }).pipe(
        Stream.map(
          ({ item }) => (item as { agents: ReadonlyArray<Record<string, unknown>> }).agents,
        ),
        Stream.filter(ready),
        Stream.runHead,
      ),
    ),
  );

it("reads an agent's history only after a person allows it", SLOW, async () => {
  const asked = await agentsOnce((agents) => agents.length === 2);
  expect(asked).toMatchObject({
    value: [
      { agent: CLAUDE, folders: ["~/.claude/projects"] },
      { agent: "codex", folders: ["~/.codex/sessions"] },
    ],
  });
  expect(JSON.stringify(asked)).not.toContain("allowed");
  expect((await read("30d")).rows).toEqual([]);

  await expect(allow([CLAUDE], true, AGENT)).rejects.toThrow(/not available to agents/);
  expect((await read("30d")).rows).toEqual([]);

  const answered = agentsOnce((agents) => agents.some(({ allowed }) => allowed === true));
  await allow([CLAUDE], true);
  await allow(["codex"], false);
  expect(await answered).toMatchObject({ value: [{ agent: CLAUDE, allowed: true }, {}] });
  expect(outputs(await read("30d"))).toEqual({ [CLAUDE]: 5030 });
});

it("adds up a period by hour or day, counting a forked session once", SLOW, async () => {
  await allow([CLAUDE, "codex"], true);

  const month = await read("30d");
  expect(month.starts).toHaveLength(30);
  expect(outputs(month)).toEqual({ [CLAUDE]: 5030, codex: 7 });

  const week = await read("7d");
  expect(outputs(week)).toEqual({ [CLAUDE]: 30, codex: 7 });
  const day = await read("24h");
  expect(day.starts).toHaveLength(24);
  expect(outputs(day)).toEqual({ [CLAUDE]: 30, codex: 7 });
  for (const { at } of day.rows) expect(day.starts).toContain(at);

  const claude = week.rows.filter(({ agent }) => agent === CLAUDE);
  const sum = (of: (row: (typeof claude)[number]) => number) =>
    claude.reduce((total, row) => total + of(row), 0);
  expect(sum(({ costUsd }) => costUsd)).toBeCloseTo(0.2 + 0.2 + 0.3);
  expect(sum(({ savedUsd }) => savedUsd)).toBeCloseTo(1.8);
  expect(week.rows.find(({ agent }) => agent === "codex")).toMatchObject({
    costUsd: 0,
    unpricedTokens: 37,
  });
});

it("reads on where a session grew, and keeps one its agent deleted", SLOW, async () => {
  await allow([CLAUDE], true);
  const before = outputs(await read("7d"))[CLAUDE]!;

  NodeFS.appendFileSync(session("one.jsonl"), claudeLine("3", 400));
  expect(outputs(await read("7d"))[CLAUDE]).toBe(before + 400);

  NodeFS.rmSync(session("one.jsonl"));
  expect(outputs(await read("7d"))[CLAUDE]).toBe(before + 400);
});

it("deletes what it read when a person stops it", SLOW, async () => {
  await allow([CLAUDE], true);
  await read("7d");
  const history = NodePath.join(saved, "history-claudeAgent.json");
  expect(NodeFS.existsSync(history)).toBe(true);

  await allow([CLAUDE], false);
  expect(NodeFS.existsSync(history)).toBe(false);
  expect(outputs(await read("7d"))[CLAUDE]).toBeUndefined();
});
