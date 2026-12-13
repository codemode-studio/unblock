import { gen, property } from "@anomaly/tear/pbt";
import { createVitestPropTest } from "@anomaly/tear/pbt/vitest";
import {
  EventId,
  MessageId,
  NodeId,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2ThreadStreamItem,
  type OrchestrationV2TurnItem,
  ProviderDriverKind,
  RunAttemptId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@unblock/orchestration-contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Stream from "effect/Stream";
import { describe, expect, it } from "vite-plus/test";

import { makeThreadLiveEventCoalescer } from "../orchestration-v2/ThreadLiveEventCoalescer.ts";
import { withLiveTextDeltas } from "../orchestration-v2/ThreadStream.ts";
import * as AssistantTextHub from "./assistant-text-hub.ts";

const propTest = createVitestPropTest(it);

const NOW = DateTime.makeUnsafe("2026-12-11T10:00:00.000Z");
const THREAD = ThreadId.make("thread:live");
const RUN = RunId.make("run:live");
const NODE = NodeId.make("node:answer");
const MESSAGE = MessageId.make("message:answer");
const ITEM = TurnItemId.make("item:answer");
const ATTEMPT = RunAttemptId.make("attempt:live");
const DRIVER = ProviderDriverKind.make("scripted");

const message = (text: string, streaming: boolean): OrchestrationV2ConversationMessage => ({
  id: MESSAGE,
  threadId: THREAD,
  runId: RUN,
  nodeId: NODE,
  role: "assistant",
  text,
  attachments: [],
  streaming,
  createdBy: "agent",
  creationSource: "provider",
  createdAt: NOW,
  updatedAt: NOW,
});

const turnItem = (text: string, streaming: boolean): OrchestrationV2TurnItem => ({
  id: ITEM,
  type: "assistant_message",
  threadId: THREAD,
  runId: RUN,
  nodeId: NODE,
  providerThreadId: null,
  providerTurnId: null,
  nativeItemRef: null,
  parentItemId: null,
  ordinal: 1,
  status: streaming ? "running" : "completed",
  title: null,
  startedAt: NOW,
  completedAt: streaming ? null : NOW,
  updatedAt: NOW,
  messageId: MESSAGE,
  text,
  streaming,
});

const projection = (
  messages: ReadonlyArray<OrchestrationV2ConversationMessage>,
  turnItems: ReadonlyArray<OrchestrationV2TurnItem>,
) =>
  ({
    thread: { id: THREAD },
    runs: [],
    attempts: [],
    nodes: [],
    subagents: [],
    providerSessions: [],
    providerThreads: [],
    providerTurns: [],
    runtimeRequests: [],
    messages,
    plans: [],
    turnItems,
    checkpointScopes: [],
    checkpoints: [],
    contextHandoffs: [],
    contextTransfers: [],
    visibleTurnItems: [],
    updatedAt: NOW,
  }) as unknown as OrchestrationV2ThreadProjection;

type Input = OrchestrationV2ThreadStreamItem | AssistantTextHub.LiveTextFrame;
type Output = OrchestrationV2ThreadStreamItem;
type Step = () => ReadonlyArray<Input>;

const MARK: Output = { kind: "synchronized" };

const answer = () => {
  const hub = Effect.runSync(AssistantTextHub.make);
  let sequence = 0;
  const stored = (text: string, streaming: boolean): ReadonlyArray<Output> => [
    {
      kind: "event",
      sequence: ++sequence,
      event: {
        id: EventId.make(`event:${sequence}`),
        threadId: THREAD,
        occurredAt: NOW,
        type: "message.updated",
        payload: message(text, streaming),
      },
    },
    {
      kind: "event",
      sequence: ++sequence,
      event: {
        id: EventId.make(`event:${sequence}`),
        threadId: THREAD,
        occurredAt: NOW,
        type: "turn-item.updated",
        payload: turnItem(text, streaming),
      },
    },
  ];
  const deliver = (text: string, streaming = true) => {
    Effect.runSync(
      Effect.all([
        hub.deliver({
          attemptId: ATTEMPT,
          event: { type: "message.updated", driver: DRIVER, message: message(text, streaming) },
          occurredAt: NOW,
        }),
        hub.deliver({
          attemptId: ATTEMPT,
          event: { type: "turn_item.updated", driver: DRIVER, turnItem: turnItem(text, streaming) },
          occurredAt: NOW,
        }),
      ]),
    );
    return stored(text, streaming);
  };
  const live = (): ReadonlyArray<Input> => {
    const texts = [
      hub.latest(THREAD, "message", MESSAGE),
      hub.latest(THREAD, "turn-item", ITEM),
    ].filter((text) => text !== undefined);
    return texts.length === 0 ? [] : [{ kind: "live-text", texts: [texts[0]!, ...texts.slice(1)] }];
  };
  const encode = (steps: ReadonlyArray<Step>) => {
    const sent = Effect.runSync(
      Stream.runCollect(
        withLiveTextDeltas(
          Stream.fromIterable(steps).pipe(
            Stream.flatMap((step) => Stream.fromArrays(step(), [MARK])),
          ),
          (target, id) => hub.latest(THREAD, target, id),
        ),
      ),
    );
    const perStep: Array<Array<Output>> = [[]];
    for (const item of sent) {
      if (item === MARK) perStep.push([]);
      else perStep.at(-1)!.push(item);
    }
    return perStep.slice(0, steps.length);
  };
  return { hub, stored, deliver, live, encode };
};

interface Shown {
  readonly text: string;
  readonly streaming: boolean;
  readonly phase?: string | undefined;
}

const client = () => {
  const records = new Map<string, Shown>();
  const applyText = (
    key: string,
    delta: { offset: number; chunk: string; done?: true },
    live: boolean,
  ) => {
    const record = records.get(key);
    if (record === undefined || !record.streaming || record.text.length !== delta.offset) {
      if (live) return;
      throw new Error(
        `A stored delta for ${key} at ${delta.offset} does not fit ${JSON.stringify(record)}`,
      );
    }
    records.set(key, {
      ...record,
      text: record.text + delta.chunk,
      streaming: delta.done === true ? false : record.streaming,
    });
  };
  const apply = (item: Output) => {
    if (item.kind === "snapshot") {
      records.clear();
      for (const each of item.projection.messages) {
        records.set(`message:${each.id}`, { text: each.text, streaming: each.streaming });
      }
      for (const each of item.projection.turnItems) {
        if (each.type === "assistant_message") {
          records.set(`turn-item:${each.id}`, { text: each.text, streaming: each.streaming });
        }
      }
      return;
    }
    if (item.kind === "event") {
      const { event } = item;
      if (event.type === "message.updated") {
        records.set(`message:${event.payload.id}`, event.payload);
      } else if (event.type === "turn-item.updated" && event.payload.type === "assistant_message") {
        records.set(`turn-item:${event.payload.id}`, event.payload);
      }
      return;
    }
    if (item.kind !== "text-delta") return;
    const live = "live" in item && item.live === true;
    if (item.target === "message") {
      applyText(`message:${item.id}`, item, live);
      if (item.mirrorItemId !== undefined) applyText(`turn-item:${item.mirrorItemId}`, item, live);
    } else if (item.target === "turn-item") {
      applyText(`turn-item:${item.id}`, item, live);
    }
  };
  return {
    apply: (items: ReadonlyArray<Output>) => items.forEach(apply),
    text: () => ({
      message: records.get(`message:${MESSAGE}`)?.text,
      turnItem: records.get(`turn-item:${ITEM}`)?.text,
    }),
    streaming: () => records.get(`message:${MESSAGE}`)?.streaming,
    item: () => records.get(`turn-item:${ITEM}`),
  };
};

const both = (text: string) => ({ message: text, turnItem: text });

const textDeltas = (items: ReadonlyArray<Output>) =>
  items.flatMap((item): ReadonlyArray<string | object> =>
    item.kind === "text-delta"
      ? [
          {
            target: item.target,
            offset: item.offset,
            chunk: item.chunk,
            live: "live" in item && item.live === true,
            mirrored: "mirrorItemId" in item && item.mirrorItemId !== undefined,
          },
        ]
      : [item.kind],
  );

describe("live text on the thread stream", () => {
  it("a live text that arrives before the item's first stored event is sent once the item is known, and the provider pauses there", () => {
    const one = answer();
    const viewer = client();
    let firstStored: ReadonlyArray<Output> = [];
    const steps = one.encode([
      () => {
        firstStored = one.deliver("A\n\n");
        one.deliver("A\n\nB\n\n");
        return one.live();
      },
      () => firstStored,
    ]);
    steps.forEach(viewer.apply);
    expect(textDeltas(steps[0]!)).toEqual([]);
    expect(textDeltas(steps[1]!)).toEqual([
      "event",
      "event",
      { target: "message", offset: 3, chunk: "B\n\n", live: true, mirrored: true },
    ]);
    expect(viewer.text()).toEqual(both("A\n\nB\n\n"));
  });

  it("a live text after the item's first stored event is sent live, and its own stored event then adds nothing", () => {
    const one = answer();
    const viewer = client();
    let second: ReadonlyArray<Output> = [];
    const steps = one.encode([
      () => one.deliver("A\n\n"),
      () => {
        second = one.deliver("A\n\nB\n\n");
        return one.live();
      },
      () => second,
    ]);
    steps.forEach(viewer.apply);
    expect(textDeltas(steps[1]!)).toEqual([
      { target: "message", offset: 3, chunk: "B\n\n", live: true, mirrored: true },
    ]);
    expect(textDeltas(steps[2]!)).toEqual([
      { target: "message", offset: 6, chunk: "", live: false, mirrored: true },
    ]);
    expect(viewer.text()).toEqual(both("A\n\nB\n\n"));
  });

  it("a stored snapshot older than the text sent live becomes an empty delta, and the final ends it", () => {
    const one = answer();
    const viewer = client();
    let second: ReadonlyArray<Output> = [];
    const steps = one.encode([
      () => one.deliver("A\n\n"),
      () => {
        second = one.deliver("A\n\nB\n\n");
        one.deliver("A\n\nB\n\nC\n\n");
        return one.live();
      },
      () => second,
      () => one.deliver("A\n\nB\n\nC\n\nD", false),
    ]);
    steps.forEach(viewer.apply);
    expect(textDeltas(steps[2]!)).toEqual([
      { target: "message", offset: 9, chunk: "", live: false, mirrored: true },
    ]);
    expect(textDeltas(steps[3]!)).toEqual([
      { target: "message", offset: 9, chunk: "D", live: false, mirrored: true },
    ]);
    expect(viewer.text()).toEqual(both("A\n\nB\n\nC\n\nD"));
    expect(viewer.streaming()).toBe(false);
  });

  it("a live text that arrives after the final is dropped", () => {
    const one = answer();
    const viewer = client();
    let stale: ReadonlyArray<Input> = [];
    const steps = one.encode([
      () => one.deliver("A\n\n"),
      () => {
        one.deliver("A\n\nB\n\n");
        stale = one.live();
        return one.deliver("A\n\nB\n\nC", false);
      },
      () => stale,
    ]);
    steps.forEach(viewer.apply);
    expect(steps[2]).toEqual([]);
    expect(viewer.text()).toEqual(both("A\n\nB\n\nC"));
  });

  it("a provider rewrite is sent as the full stored event, also after the client was sent more live", () => {
    const one = answer();
    const viewer = client();
    let truncated: ReadonlyArray<Output> = [];
    const steps = one.encode([
      () => one.deliver("A\n\n"),
      () => {
        one.deliver("A\n\nB\n\n");
        return one.live();
      },
      () => {
        truncated = one.deliver("A\n\n");
        return one.live();
      },
      () => truncated,
    ]);
    steps.slice(0, 3).forEach(viewer.apply);
    expect(viewer.text()).toEqual(both("A\n\nB\n\n"));
    expect(textDeltas(steps[2]!)).toEqual([]);
    viewer.apply(steps[3]!);
    expect(textDeltas(steps[3]!)).toEqual(["event", "event"]);
    expect(viewer.text()).toEqual(both("A\n\n"));
  });

  it("a stored snapshot the client was sent past is told apart from a rewrite back to the same text", () => {
    const checkpoint = answer();
    const rewrite = answer();
    const runs = [checkpoint, rewrite].map((one, index) => {
      const viewer = client();
      let first: ReadonlyArray<Output> = [];
      const steps = one.encode([
        () => one.deliver("A\n\n"),
        () => {
          first = one.deliver("A\n\nB\n\n");
          one.deliver("A\n\nB\n\nC\n\n");
          if (index === 1) one.deliver("A\n\nB\n\n");
          return [];
        },
        () => {
          one.deliver(index === 1 ? "A\n\nB\n\nX\n\n" : "A\n\nB\n\nC\n\nD\n\n");
          return one.live();
        },
        () => first,
      ]);
      steps.forEach(viewer.apply);
      return { steps, viewer };
    });
    expect(runs[0]!.viewer.text()).toEqual(both("A\n\nB\n\nC\n\nD\n\n"));
    expect(textDeltas(runs[0]!.steps[3]!)).toEqual([
      { target: "message", offset: 12, chunk: "", live: false, mirrored: true },
    ]);
    expect(runs[1]!.viewer.text()).toEqual(both("A\n\nB\n\nX\n\n"));
  });

  it("two subscribers at different positions both end with the stored text", () => {
    const one = answer();
    const ahead = client();
    const behind = client();
    let pending: Array<Output> = [];
    const aheadSteps = one.encode([
      () => one.deliver("A\n\n"),
      () => {
        pending = [...one.deliver("A\n\nB\n\n"), ...one.deliver("A\n\nB\n\nC\n\n")];
        return one.live();
      },
      () => pending,
    ]);
    const behindSteps = one.encode([() => [...one.stored("A\n\n", true), ...pending]]);
    aheadSteps.forEach(ahead.apply);
    behindSteps.forEach(behind.apply);
    expect(ahead.text()).toEqual(both("A\n\nB\n\nC\n\n"));
    expect(behind.text()).toEqual(ahead.text());
  });

  it("a subscriber that joins mid-answer gets the snapshot, then the live text", () => {
    const one = answer();
    const viewer = client();
    one.deliver("A\n\n");
    one.deliver("A\n\nB\n\n");
    const steps = one.encode([
      () => [
        {
          kind: "snapshot",
          snapshotSequence: 40,
          projection: projection([message("A\n\n", true)], [turnItem("A\n\n", true)]),
        },
      ],
      () => one.stored("A\n\nB\n\n", true),
    ]);
    steps.forEach(viewer.apply);
    expect(textDeltas(steps[0]!)).toEqual([
      "snapshot",
      { target: "message", offset: 3, chunk: "B\n\n", live: true, mirrored: true },
    ]);
    expect(steps[0]![1]).toMatchObject({ sequence: 40 });
    expect(viewer.text()).toEqual(both("A\n\nB\n\n"));
  });

  it("a subscriber that resumes with after mid-answer gets the replay, then the live text", () => {
    const one = answer();
    const viewer = client();
    viewer.apply([
      {
        kind: "snapshot",
        snapshotSequence: 0,
        projection: projection([message("", true)], [turnItem("", true)]),
      },
    ]);
    const replay = one.deliver("A\n\n");
    one.deliver("A\n\nB\n\n");
    const steps = one.encode([() => replay]);
    steps.forEach(viewer.apply);
    expect(viewer.text()).toEqual(both("A\n\nB\n\n"));
  });

  const plans = gen.record({
    rewrites: gen.constantFrom(false, true),
    actions: gen.array(
      gen.tuple(gen.constantFrom("deliver", "deliver", "live", "flush", "coalesce"), gen.int(0, 3)),
      { maxLength: 40 },
    ),
  });

  propTest(
    "with live text the client converges to the stored text, is never behind it, and shrinks only at a rewrite",
    property(plans, (plan, cx) => {
      const one = answer();
      const viewer = client();
      const deliveries: Array<string> = [];
      const pending: Array<{ readonly index: number; readonly items: ReadonlyArray<Output> }> = [];
      const rewrites = new Set<number>();
      let flushed = 0;
      let storedRewriteAfter: string | undefined;
      let text = "";
      const deliver = (streaming: boolean, choice: number) => {
        if (plan.rewrites && streaming && choice === 0 && text.length > 0) {
          text = text.slice(0, Math.max(0, text.length - 4)) + "R\n\n";
          rewrites.add(deliveries.length);
        } else {
          text += `P${deliveries.length}.\n\n`;
        }
        deliveries.push(text);
        pending.push({ index: deliveries.length - 1, items: one.deliver(text, streaming) });
      };
      const release = (count: number, coalesce: boolean) => {
        const released = pending.splice(0, Math.max(1, Math.min(count, pending.length)));
        const last = released.at(-1);
        if (last === undefined) return [];
        if (released.some((each) => rewrites.has(each.index))) {
          storedRewriteAfter = deliveries[flushed];
        }
        flushed = last.index;
        return coalesce ? last.items : released.flatMap((each) => each.items);
      };
      const after: Array<{
        readonly current: ReadonlyArray<string>;
        readonly caughtUp: boolean;
        readonly storedRewriteAfter: string | undefined;
      }> = [];
      const step =
        (act: () => ReadonlyArray<Input>): Step =>
        () => {
          storedRewriteAfter = undefined;
          const items = act();
          after.push({
            current: deliveries.slice(flushed),
            caughtUp: pending.length === 0,
            storedRewriteAfter,
          });
          return items;
        };
      const steps: Array<Step> = [step(() => (deliver(true, 1), release(1, false)))];
      for (const [action, choice] of plan.actions) {
        steps.push(
          step(() => {
            if (action === "deliver") return (deliver(true, choice), []);
            if (action === "live") return one.live();
            return release(choice + 1, action === "coalesce");
          }),
        );
      }
      steps.push(step(() => (deliver(false, 1), release(pending.length, false))));

      let before = viewer.text();
      one.encode(steps).forEach((sent, index) => {
        viewer.apply(sent);
        const now = viewer.text();
        const { current, caughtUp, storedRewriteAfter: stored } = after[index]!;
        if (stored !== undefined && before.message !== stored) {
          cx.collect("a rewrite reached a client sent more live");
        }
        for (const shown of [now.message, now.turnItem]) {
          expect(current).toContain(shown);
          if (!plan.rewrites) expect(shown?.startsWith(before.message ?? "")).toBe(true);
        }
        if (caughtUp) expect(now).toEqual(both(current.at(-1)!));
        before = now;
      });
      expect(viewer.text()).toEqual(both(deliveries.at(-1)!));
      expect(viewer.streaming()).toBe(false);
      cx.collect(plan.rewrites ? "rewrites" : "appends only");
    }).cover("a rewrite reached a client sent more live", 1),
  );
});

const finalPair = (finalItem: (item: OrchestrationV2TurnItem) => OrchestrationV2TurnItem) =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const one = answer();
        const events = (items: ReadonlyArray<Output>) =>
          items.flatMap((item) => (item.kind === "event" ? [item] : []));
        const coalescer = yield* makeThreadLiveEventCoalescer();
        const pull = yield* Stream.toPull(coalescer.stream);
        yield* coalescer.offerAll([...events(one.stored("A\n\n", true)), MARK]);
        const streaming: Array<Output> = [];
        while (!streaming.some((item) => item.kind === "synchronized")) {
          streaming.push(...(yield* pull));
        }
        const [finalMessage, finalTurnItem] = events(one.stored("A\n\nB", false));
        if (finalMessage === undefined || finalTurnItem?.event.type !== "turn-item.updated") {
          throw new Error("Expected the final message and turn item");
        }
        yield* coalescer.offerAll([finalMessage]);
        const waiting = yield* Effect.forkChild(pull, { startImmediately: true });
        yield* coalescer.offerAll([
          {
            ...finalTurnItem,
            event: { ...finalTurnItem.event, payload: finalItem(finalTurnItem.event.payload) },
          },
        ]);
        const final = yield* Fiber.join(waiting);
        const sent = yield* Stream.runCollect(
          withLiveTextDeltas(Stream.fromArrays(streaming, [...final])),
        );
        const viewer = client();
        viewer.apply(Array.from(sent));
        return {
          final: textDeltas(sent.slice(sent.findIndex((item) => item.kind === "synchronized") + 1)),
          viewer,
        };
      }),
    ),
  );

describe("the end of an answer on the thread stream", () => {
  it("the final message waits for its turn item, and the two arrive as one delta", async () => {
    const { final, viewer } = await finalPair((item) => item);
    expect(final).toEqual([
      { target: "message", offset: 3, chunk: "B", live: false, mirrored: true },
    ]);
    expect(viewer.text()).toEqual(both("A\n\nB"));
    expect(viewer.item()).toMatchObject({ text: "A\n\nB", streaming: false });
  });

  it("a final turn item with a phase a delta cannot carry arrives whole, phase included", async () => {
    const { final, viewer } = await finalPair((item) => ({ ...item, phase: "final_answer" }));
    expect(final).toEqual([
      { target: "message", offset: 3, chunk: "B", live: false, mirrored: false },
      "event",
    ]);
    expect(viewer.text()).toEqual(both("A\n\nB"));
    expect(viewer.item()).toMatchObject({
      text: "A\n\nB",
      streaming: false,
      phase: "final_answer",
    });
  });
});

describe("AssistantTextHub", () => {
  it("a subscriber gets what is delivered after it subscribed, forgets a final item, and an attempt's end forgets its items", () =>
    Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const hub = yield* AssistantTextHub.make;
          const frames = yield* hub.subscribe(THREAD);
          const first = yield* Stream.runHead(frames).pipe(Effect.forkChild);
          yield* hub.deliver({
            attemptId: ATTEMPT,
            event: { type: "message.updated", driver: DRIVER, message: message("A", true) },
            occurredAt: NOW,
          });
          const frame = yield* Fiber.join(first);
          expect(frame._tag === "Some" && frame.value.texts.map((each) => each.text)).toEqual([
            "A",
          ]);
          expect(hub.holds(THREAD)).toBe(true);
          yield* hub.deliver({
            attemptId: ATTEMPT,
            event: { type: "message.updated", driver: DRIVER, message: message("AB", false) },
            occurredAt: NOW,
          });
          expect(hub.holds(THREAD)).toBe(false);
          expect(hub.latest(THREAD, "message", MESSAGE)?.text).toBe("AB");
          yield* hub.deliver({
            attemptId: ATTEMPT,
            event: { type: "turn_item.updated", driver: DRIVER, turnItem: turnItem("A", true) },
            occurredAt: NOW,
          });
          expect(hub.holds(THREAD)).toBe(true);
          yield* hub.release(ATTEMPT);
          expect(hub.holds(THREAD)).toBe(false);
        }),
      ),
    ));

  it("keeps 64 live items and evicts the least recently delivered, which it returns", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const hub = yield* AssistantTextHub.make;
        const evicted: Array<string | undefined> = [];
        for (let n = 0; n <= 64; n++) {
          const id = MessageId.make(`message:${n}`);
          const lost = yield* hub.deliver({
            attemptId: ATTEMPT,
            event: {
              type: "message.updated",
              driver: DRIVER,
              message: { ...message(`text ${n}`, true), id },
            },
            occurredAt: NOW,
          });
          evicted.push(lost?.id);
        }
        expect(evicted.filter((id) => id !== undefined)).toEqual(["message:0"]);
      }),
    ));
});
