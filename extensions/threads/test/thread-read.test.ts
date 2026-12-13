import { gen, property } from "@anomaly/tear/pbt";
import { createVitestPropTest } from "@anomaly/tear/pbt/vitest";
import {
  OrchestrationV2ProjectedTurnItem,
  OrchestratorMcpThreadRun,
} from "@unblock/orchestration-contracts";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import {
  readPage,
  RESULT_MAX_BYTES,
  ThreadDetail,
  type ThreadReadResult,
} from "../src/thread-read.ts";

const propTest = createVitestPropTest(it);

/** Text whose JSON size differs from its length: multi-byte, surrogate pairs, escaped characters. */
const UNITS = ["a", "é", "日", "😀", "\u0001", '"', "\n"];
const text = (sizes: ReadonlyArray<number>) =>
  gen
    .tuple(gen.constantFrom(...UNITS), gen.constantFrom(...UNITS), gen.constantFrom(...sizes))
    .map(([first, second, size]) => (first + second).repeat(Math.ceil(size / 2)).slice(0, size));

const AT = "2026-12-10T10:00:00.000Z";
const decodeRun = Schema.decodeUnknownSync(OrchestratorMcpThreadRun);
const decodeRow = Schema.decodeUnknownSync(OrchestrationV2ProjectedTurnItem);
const decodeThread = Schema.decodeUnknownSync(ThreadDetail);

const thread = (title: string, runCount: number) =>
  decodeThread({
    threadId: "thread-1",
    title,
    status: "idle",
    latestRunId: runCount === 0 ? null : `run-${runCount}`,
    providerInstanceId: "claude",
    model: "claude-opus",
    accessMode: "full-access",
    waitingForInput: false,
    branch: "un/thread-1",
    worktreePath: "/home/me/.un/worktrees/thread-1",
    itemCount: 0,
    createdAt: AT,
    updatedAt: AT,
    agentFolder: "/home/me/.un/worktrees/thread-1",
    settled: false,
    activeRunId: null,
    runCount,
  });

const run = (model: string, ordinal: number) =>
  decodeRun({
    runId: `run-${ordinal}`,
    ordinal,
    status: "completed",
    providerInstanceId: "claude",
    model,
    executedModel: model,
    requestedAt: AT,
    startedAt: AT,
    completedAt: AT,
  });

type Kind = "reasoning" | "assistant_message" | "command_execution";

const row = (position: number, kind: Kind, body: string, title: string | null) =>
  decodeRow({
    position,
    visibility: "local",
    sourceThreadId: "thread-1",
    sourceItemId: `item-${position}`,
    item: {
      id: `item-${position}`,
      threadId: "thread-1",
      runId: null,
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: position,
      status: "completed",
      title,
      startedAt: null,
      completedAt: null,
      updatedAt: DateTime.makeUnsafe(AT),
      type: kind,
      ...(kind === "command_execution"
        ? { input: "ls", output: body }
        : kind === "assistant_message"
          ? { messageId: `message-${position}`, text: body, streaming: false }
          : { text: body, streaming: false }),
    },
  });

type Row = ReturnType<typeof row>;

/**
 * The store's `getTimelinePage` over every row of one thread, as threads.read calls it: after a
 * position reading forward, or before one reading back.
 */
const timelinePage = (
  rows: ReadonlyArray<Row>,
  options: {
    readonly afterPosition?: number;
    readonly beforePosition?: number;
    readonly limit: number;
  },
) => {
  const after = options.afterPosition ?? -1;
  const before = options.beforePosition ?? Number.POSITIVE_INFINITY;
  const matching = rows.filter((each) => each.position > after && each.position < before);
  const page =
    options.beforePosition === undefined
      ? matching.slice(0, options.limit)
      : matching.slice(Math.max(0, matching.length - options.limit));
  const pageStart = page[0]?.position ?? after + 1;
  return {
    page,
    hasMore:
      options.beforePosition === undefined
        ? matching.length > page.length
        : (rows.at(-1)?.position ?? -1) >= before,
    hasEarlier: (rows[0]?.position ?? Number.POSITIVE_INFINITY) < pageStart,
  };
};

const sample = gen.record({
  title: text([1, 40, 200, 1_000]),
  models: gen.tuple(text([1, 30, 300]), gen.constantFrom(0, 1, 10, 40, 50)),
  items: gen.array(
    gen.tuple(
      gen.constantFrom<Kind>("reasoning", "assistant_message", "command_execution"),
      text([0, 1, 499, 500, 501, 7_000, 14_000, 20_000, 40_000]),
      gen.option(text([1, 80, 5_000])),
      gen.int(1, 3),
    ),
    { maxLength: 12 },
  ),
  limit: gen.constantFrom(1, 2, 3, 10, 100),
  maxChars: gen.constantFrom(1, 2, 3, 500, 20_000),
});

describe("threads.read", () => {
  propTest(
    "fits every page in its byte cap, and pages by position through every item once, either way",
    property(sample, (input, cx) => {
      const [model, runCount] = input.models;
      let position = -1;
      const rows = input.items.map(([kind, body, title, gap]) => {
        position += gap;
        return row(position, kind, body, title);
      });
      const detail = thread(input.title, runCount);
      const recentRuns = Array.from({ length: runCount }, (_, index) =>
        run(model, runCount - index),
      );
      const pages: Array<ThreadReadResult> = [];
      const read = (
        options: { readonly afterPosition?: number; readonly beforePosition?: number },
        newestFirst: boolean,
      ) => {
        const page = timelinePage(rows, { ...options, limit: input.limit });
        const result = readPage({
          thread: detail,
          recentRuns,
          rows: page.page,
          hasMore: page.hasMore,
          hasEarlier: page.hasEarlier,
          newestFirst,
          maxChars: input.maxChars,
          messages: new Map(),
        });
        pages.push(result);
        return result;
      };

      const forward: Array<number> = [];
      let after = -1;
      for (let guard = 0; guard <= rows.length; guard++) {
        const result = read({ afterPosition: after }, false);
        forward.push(...result.items.map((item) => item.position));
        if (!result.hasMore || result.nextPosition === null) break;
        after = result.nextPosition;
      }

      const backward: Array<number> = [];
      let before = Number.POSITIVE_INFINITY;
      for (let guard = 0; guard <= rows.length; guard++) {
        const result = read({ beforePosition: before }, true);
        backward.unshift(...result.items.map((item) => item.position));
        if (result.earlierPosition === null) break;
        before = result.earlierPosition;
      }

      cx.collect(
        pages.some((page) => page.recentRuns.length < runCount) ? "runs cut" : "runs kept",
      );
      cx.collect(
        pages.some((page) => page.items.some((item) => item.textTruncated))
          ? "text cut"
          : "text whole",
      );
      const largest = Math.max(
        ...pages.map((page) => Buffer.byteLength(JSON.stringify(page), "utf8")),
      );
      expect({
        largest: largest <= RESULT_MAX_BYTES ? "within the cap" : largest,
        forward,
        backward,
      }).toEqual({
        largest: "within the cap",
        forward: rows.map((each) => each.position),
        backward: rows.map((each) => each.position),
      });
    }),
  );
});
