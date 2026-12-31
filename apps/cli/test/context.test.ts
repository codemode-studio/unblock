import * as NodePath from "node:path";

import * as Effect from "effect/Effect";
import { afterAll, beforeAll, expect, it } from "vite-plus/test";

import { invoke, repository, scripted, start, why } from "./scripted-kernel.ts";

const SLOW = { timeout: 60_000 };
const MOST = 1_000_000;

let kernel: Awaited<ReturnType<typeof start>>;

beforeAll(async () => {
  kernel = await start("context-");
}, SLOW.timeout);

afterAll(async () => {
  await kernel?.stop();
});

interface Context {
  readonly usedTokens: number | null;
  readonly maxTokens: number | null;
  readonly compactsAt?: number;
  readonly cacheExpiresAt?: string;
  readonly compacted?: true;
  readonly turns: ReadonlyArray<{ readonly itemId: string | null; readonly text: string }>;
  readonly parts: ReadonlyArray<object> | null;
}

const parts = [
  { id: "tool:Bash", group: "tools", name: "Bash", tokens: 30_000 },
  {
    id: "skills",
    group: "setup",
    name: "Skills",
    tokens: 10_000,
    items: [{ name: "verify", tokens: 6_000, path: "/skills/verify/SKILL.md" }],
    more: 3,
  },
];

const expires = "2100-01-01T00:00:00.000Z";

/** One finished turn that leaves `used` tokens in the context, `cached` of its `input` from the cache. */
const turn = (
  threadId: string,
  text: string,
  used: number,
  spent: { readonly input: number; readonly cached?: number },
) =>
  Effect.gen(function* () {
    const { sequence } = yield* invoke<{ sequence: number }>("threads.send", { threadId, text });
    const next = yield* invoke<{ turn: number }>("scripted.next-turn", { threadId });
    yield* invoke("scripted.tokens", {
      turn: next.turn,
      tokenUsage: {
        usedTokens: used,
        maxTokens: MOST,
        autoCompactThreshold: 900_000,
        promptCacheExpiresAt: expires,
        updatedAt: new Date().toISOString(),
      },
      turnTokenUsage: {
        usageScope: "main_agent",
        usageStatus: "complete",
        hasSubagents: false,
        inputTokens: spent.input,
        outputTokens: 10,
        ...(spent.cached === undefined ? {} : { cachedInputTokens: spent.cached }),
      },
    });
    yield* invoke("scripted.complete", { turn: next.turn });
    yield* invoke("threads.wait", { threadId, afterSequence: sequence, timeoutSeconds: 60 });
  });

it(
  "tells how full a context is, what each turn added and read from the cache, and starts over at a compaction",
  SLOW,
  async () => {
    const repo = repository(NodePath.join(kernel.home, "vorea"));
    const read = await kernel.run(
      Effect.gen(function* () {
        const { threadId } = yield* invoke<{ threadId: string }>("threads.create", {
          folder: repo,
          workspace: { type: "folder" },
          modelSelection: scripted,
          accessMode: "full-access",
        });
        const context = invoke<Context>("threads.context", { threadId });
        const empty = yield* context;
        yield* turn(threadId, "Look around", 40_000, { input: 100_000, cached: 90_000 });
        yield* invoke("scripted.context", { parts });
        yield* turn(threadId, "Now fix it", 65_000, { input: 50_000 });
        const two = yield* context;
        const { sequence } = yield* invoke<{ sequence: number }>("threads.send", {
          threadId,
          text: "Compact now",
        });
        const next = yield* invoke<{ turn: number }>("scripted.next-turn", { threadId });
        yield* invoke("scripted.tokens", {
          turn: next.turn,
          tokenUsage: { usedTokens: 65_000, maxTokens: MOST, updatedAt: new Date().toISOString() },
          turnTokenUsage: {
            usageScope: "main_agent",
            usageStatus: "unavailable",
            hasSubagents: false,
            localCommand: true,
          },
        });
        yield* invoke("scripted.items", {
          turn: next.turn,
          items: [{ kind: "compaction", itemId: "compacted", afterTokenCount: 9_000 }],
        });
        yield* invoke("scripted.complete", { turn: next.turn });
        yield* invoke("threads.wait", { threadId, afterSequence: sequence, timeoutSeconds: 60 });
        const compacted = yield* context;
        yield* turn(threadId, "Go on", 12_000, { input: 20_000, cached: 5_000 });
        const after = yield* context;
        yield* turn(threadId, "Read it all", 950_000, { input: 950_000, cached: 0 });
        return {
          empty,
          two,
          compacted,
          after,
          broken: yield* context,
          missing: yield* why(invoke("threads.context", { threadId: "thread:none" })),
        };
      }),
    );
    expect(read.empty).toEqual({ usedTokens: null, maxTokens: null, turns: [], parts: null });
    expect(read.two).toMatchObject({
      usedTokens: 65_000,
      maxTokens: MOST,
      compactsAt: 900_000,
      cacheExpiresAt: expires,
      parts,
    });
    expect(read.two.turns).toEqual([
      {
        runId: expect.any(String),
        itemId: expect.any(String),
        text: "Look around",
        usedTokens: 40_000,
        addedTokens: 40_000,
        inputTokens: 100_000,
        cachedTokens: 90_000,
      },
      {
        runId: expect.any(String),
        itemId: expect.any(String),
        text: "Now fix it",
        usedTokens: 65_000,
        addedTokens: 25_000,
      },
    ]);
    expect(read.compacted).toMatchObject({ usedTokens: 9_000, compacted: true });
    expect(read.compacted.cacheExpiresAt).toBeUndefined();
    expect(read.compacted.turns).toHaveLength(2);
    expect(read.after.compacted).toBeUndefined();
    expect(read.after.turns.at(-1)).toMatchObject({
      text: "Go on",
      usedTokens: 12_000,
      addedTokens: 3_000,
      compacted: true,
    });
    expect(read.broken).toMatchObject({ usedTokens: 950_000, parts: null });
    expect(read.broken.turns).toHaveLength(4);
    expect(read.missing).toBe("threads.context failed: There is no thread thread:none.");
  },
);
