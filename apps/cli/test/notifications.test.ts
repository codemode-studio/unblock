import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as KernelClient from "@unblock/client";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";

import { invoke, repository, scripted, start, type ScriptedKernel } from "./scripted-kernel.ts";

const SLOW = { timeout: 120_000 };

const NotificationItem = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("ready") }),
  Schema.Struct({
    kind: Schema.Literal("notify"),
    id: Schema.String,
    category: Schema.Literals(["approval", "completed", "failed"]),
    threadId: Schema.String,
    title: Schema.String,
    body: Schema.String,
    urgency: Schema.Literals(["normal", "time-sensitive"]),
    sound: Schema.Boolean,
    tone: Schema.optional(Schema.String),
    onlyWhenUnfocused: Schema.Boolean,
  }),
  Schema.Struct({
    kind: Schema.Literal("dismiss"),
    id: Schema.String,
    threadId: Schema.String,
  }),
]);
type NotificationItem = typeof NotificationItem.Type;
const decodeItem = Schema.decodeUnknownSync(NotificationItem);

let kernel: ScriptedKernel;
const work = () => NodePath.join(kernel.home, "work");

beforeAll(async () => {
  kernel = await start("notifications-");
  NodeFS.mkdirSync(work(), { recursive: true });
});

afterAll(async () => {
  await kernel.stop();
  NodeFS.rmSync(work(), { recursive: true, force: true });
});

describe("threads.notifications", () => {
  it(
    "emits live approval, dismissal, and completion notifications without replaying history and respects settings",
    SLOW,
    async () => {
      const repo = repository(NodePath.join(work(), "unblock-notify"));
      await kernel.run(invoke("projects.add", { folder: repo, title: "Unblock" }));

      // Pre-existing completed thread before subscribing must NOT trigger a notification.
      const prior = await kernel.run(
        invoke<{ threadId: string }>("threads.create", {
          folder: repo,
          title: "Old finished thread",
          modelSelection: scripted,
          accessMode: "auto-accept-edits",
        }),
      );
      const priorSend = await kernel.run(
        invoke<{ runId: string }>("threads.send", { threadId: prior.threadId, text: "Before" }),
      );
      const priorTurn = await kernel.run(
        invoke<{ turn: number }>("scripted.next-turn", { threadId: prior.threadId }),
      );
      await kernel.run(invoke("scripted.complete", { turn: priorTurn.turn }));
      await kernel.run(
        invoke("threads.wait", {
          threadId: prior.threadId,
          runId: priorSend.runId,
          timeoutSeconds: 30,
        }),
      );

      const events = await kernel.run(
        Effect.gen(function* () {
          const client = yield* KernelClient.KernelClient;
          const queue = yield* Queue.unbounded<NotificationItem>();
          const reader = yield* client["stream.subscribe"]({
            id: "threads.notifications",
            input: {},
          }).pipe(
            Stream.runForEach(({ item }) => Queue.offer(queue, decodeItem(item))),
            Effect.forkScoped,
          );
          const next = Queue.take(queue);

          const ready = yield* next;
          expect(ready).toEqual({ kind: "ready" });

          const { threadId } = yield* invoke<{ threadId: string }>("threads.create", {
            folder: repo,
            title: "Build release",
            modelSelection: scripted,
            accessMode: "approval-required",
          });

          const first = yield* invoke<{ runId: string }>("threads.send", {
            threadId,
            text: "Run release check",
          });
          const turn1 = yield* invoke<{ turn: number }>("scripted.next-turn", { threadId });

          const { requestId } = yield* invoke<{ requestId: string }>("scripted.approval", {
            turn: turn1.turn,
            nativeId: "cmd-1",
            prompt: "Run git status?",
          });
          const approval = yield* next;

          yield* invoke("threads.respond", { threadId, requestId, decision: "accept" });
          const dismissed = yield* next;

          yield* invoke("scripted.complete", { turn: turn1.turn });
          yield* invoke("threads.wait", { threadId, runId: first.runId, timeoutSeconds: 30 });
          const completed = yield* next;

          const waits = yield* invoke<{ runId: string }>("threads.send", {
            threadId,
            text: "Wait",
          });
          const waiting = yield* invoke<{ turn: number }>("scripted.next-turn", { threadId });
          yield* invoke("scripted.background", {
            turn: waiting.turn,
            tasks: [{ taskId: "suite", kind: "command", awaited: true }],
          });
          yield* invoke("scripted.complete", { turn: waiting.turn });
          yield* invoke("threads.wait", { threadId, runId: waits.runId, timeoutSeconds: 30 });
          const woken = yield* invoke<{ runId: string }>("threads.send", {
            threadId,
            text: "Go on",
          });
          const wokenTurn = yield* invoke<{ turn: number }>("scripted.next-turn", { threadId });
          yield* invoke("scripted.background", { turn: wokenTurn.turn, tasks: [] });
          yield* invoke("scripted.complete", { turn: wokenTurn.turn });
          yield* invoke("threads.wait", { threadId, runId: woken.runId, timeoutSeconds: 30 });
          const afterWaiting = yield* next;

          // Disable completed-run notifications and verify no completed alert is emitted.
          yield* invoke("settings.set", { id: "threads.notifyCompleted", value: false });
          const second = yield* invoke<{ runId: string }>("threads.send", {
            threadId,
            text: "Quiet run",
          });
          const turn2 = yield* invoke<{ turn: number }>("scripted.next-turn", { threadId });
          yield* invoke("scripted.complete", { turn: turn2.turn });
          yield* invoke("threads.wait", { threadId, runId: second.runId, timeoutSeconds: 30 });

          yield* invoke("settings.set", { id: "threads.notifyApprovalsSound", value: "none" });
          // Trigger a subsequent approval to act as a barrier proving the quiet completion emitted nothing.
          const third = yield* invoke<{ runId: string }>("threads.send", {
            threadId,
            text: "Check barrier",
          });
          const turn3 = yield* invoke<{ turn: number }>("scripted.next-turn", { threadId });
          const { requestId: barrierReq } = yield* invoke<{ requestId: string }>(
            "scripted.approval",
            { turn: turn3.turn, nativeId: "cmd-2", prompt: "Barrier?" },
          );
          const afterQuiet = yield* next;

          yield* invoke("threads.respond", {
            threadId,
            requestId: barrierReq,
            decision: "accept",
          });
          yield* invoke("scripted.complete", { turn: turn3.turn });
          yield* invoke("threads.wait", { threadId, runId: third.runId, timeoutSeconds: 30 });
          yield* invoke("settings.set", { id: "threads.notifyCompleted", value: true });

          yield* Fiber.interrupt(reader);
          return {
            threadId,
            approval,
            dismissed,
            completed,
            afterWaiting,
            wokenRunId: woken.runId,
            afterQuiet,
          };
        }),
      );

      expect(events.approval).toEqual({
        kind: "notify",
        id: `approval:${events.threadId}`,
        category: "approval",
        threadId: events.threadId,
        title: "Build release",
        body: "Waiting for your approval",
        urgency: "time-sensitive",
        sound: true,
        tone: "rise",
        onlyWhenUnfocused: true,
      });
      expect(events.dismissed).toEqual({
        kind: "dismiss",
        id: `approval:${events.threadId}`,
        threadId: events.threadId,
      });
      expect(events.completed).toMatchObject({
        kind: "notify",
        category: "completed",
        threadId: events.threadId,
        title: "Build release",
        body: "Finished working",
        urgency: "normal",
        sound: true,
        tone: "felt",
        onlyWhenUnfocused: true,
      });
      expect(events.afterWaiting).toMatchObject({
        category: "completed",
        id: `run:${events.threadId}:${events.wokenRunId}`,
      });
      expect(events.afterQuiet).toMatchObject({
        kind: "notify",
        category: "approval",
        threadId: events.threadId,
        sound: false,
      });
    },
  );
});
