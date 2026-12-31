import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as Effect from "effect/Effect";
import { describe, expect, it } from "vite-plus/test";

import {
  SLOW,
  un,
  invoke,
  why,
  type Kernel,
  serve,
  mark,
  loggedSince,
  endsOf,
  startsOf,
  gate,
  inLog,
  open,
  type Move,
  type Moved,
  fsearch,
  botBox,
  newThread,
  handoff,
  read,
  finishRun,
  movedHere,
} from "./handoff-kernels.ts";

const CHUNK = 160 * 1024;

const stop = async (kernel: Kernel) => {
  const stopped = await un(kernel.home, ["stop"]);
  expect(stopped.code, stopped.stderr).toBe(0);
};

/** The chunks the kernel wrote after `from`, by upload. */
const chunksSince = (kernel: Kernel, from: number) => {
  const byUpload = new Map<string, Array<number>>();
  for (const line of loggedSince(kernel, from, "threads.upload.chunk")) {
    const uploadId = /([0-9a-f]{32})/.exec(line)?.[1] ?? "";
    const index = Number(/index\D{0,8}(\d+)/.exec(line)?.[1]);
    byUpload.set(uploadId, [...(byUpload.get(uploadId) ?? []), index]);
  }
  return byUpload;
};

/** Passes on nothing bot-box says from when it begins the next import, cuts the connection once it ended, then refuses all. */
const loseImportReply = () => {
  const from = mark(botBox);
  let cut = false;
  gate.cut = async () => {
    if (startsOf(botBox, from, "threads.import").length === 0) return false;
    await inLog(botBox, () => endsOf(botBox, from, "threads.import").length > 0);
    gate.cut = () => false;
    gate.refuse = true;
    cut = true;
    return true;
  };
  return () => cut;
};

describe("a move that is interrupted", () => {
  it(
    "sends only the missing chunks again after a connection is cut mid-upload, attachments included",
    SLOW,
    async () => {
      const { threadId, worktreePath } = await newThread();
      const plan = NodeCrypto.randomBytes(CHUNK + 5);
      const planSha = NodeCrypto.createHash("sha256").update(plan).digest("hex");
      await fsearch.run(
        Effect.gen(function* () {
          const begun = yield* invoke<{ attachmentId: string }>("threads.attachmentBegin", {
            name: "plan.bin",
            mimeType: "application/octet-stream",
            size: plan.length,
            sha256: planSha,
          });
          for (const index of [0, 1]) {
            yield* invoke("threads.attachmentChunk", {
              attachmentId: begun.attachmentId,
              index,
              data: plan.subarray(index * CHUNK, (index + 1) * CHUNK).toString("base64"),
            });
          }
          yield* invoke("threads.attachmentFinish", { attachmentId: begun.attachmentId });
          yield* invoke("threads.send", {
            threadId,
            text: "Follow the plan.",
            attachments: [begun.attachmentId],
          });
        }),
      );
      await finishRun(fsearch, threadId);
      NodeFS.writeFileSync(
        NodePath.join(worktreePath, "index.bin"),
        NodeCrypto.randomBytes(CHUNK * 8),
      );
      const fromB = mark(botBox);
      let cut = false;
      let moved: Moved;
      try {
        gate.cut = () => {
          if (loggedSince(botBox, fromB, "threads.upload.chunk").length < 2) return false;
          gate.cut = () => false;
          cut = true;
          return true;
        };
        moved = await handoff(threadId);
      } finally {
        open();
      }
      expect(cut).toBe(true);
      await finishRun(botBox, moved.handoff.threadId ?? "");
      const chunks = chunksSince(botBox, fromB);
      const bundle = [...chunks.values()].find((indices) => indices.length > 1) ?? [];
      const calls = startsOf(botBox, fromB, "threads.uploadChunk").length;
      const data = NodePath.join(botBox.home, "spaces", "default", "data", "threads");
      const attachments = NodeFS.readdirSync(NodePath.join(data, "userdata", "attachments")).map(
        (name) => NodeFS.readFileSync(NodePath.join(data, "userdata", "attachments", name)),
      );
      const uploads = NodePath.join(data, "handoff", "uploads");
      const leftOfMove = NodeFS.readdirSync(uploads).filter((upload) =>
        NodeFS.readFileSync(NodePath.join(uploads, upload, "meta.json"), "utf8").includes(
          moved.handoff.handoffId,
        ),
      );

      expect(moved.handoff.state).toBe("departed");
      expect(chunks.size).toBe(3);
      expect(bundle.length).toBeGreaterThan(8);
      expect(bundle.toSorted((a, b) => a - b)).toEqual(bundle.map((_, index) => index));
      expect(calls - (bundle.length + 3)).toBeLessThanOrEqual(1);
      expect(attachments.filter((bytes) => bytes.equals(plan))).toHaveLength(1);
      expect(leftOfMove).toEqual([]);
    },
  );

  it(
    "cancels at once before the import is sent, and refuses delete and settle while the thread moves",
    SLOW,
    async () => {
      const { threadId, worktreePath } = await newThread();
      NodeFS.writeFileSync(NodePath.join(worktreePath, "notes.md"), "Cache the index.\n");
      const fromB = mark(botBox);
      let result: { moving: Moved; deletion: string; settle: string; cancelled: unknown };
      try {
        gate.hold = () => loggedSince(botBox, fromB, 'message="Command ended"').length > 0;
        result = await fsearch.run(
          Effect.gen(function* () {
            const moving = yield* invoke<Moved>("threads.handoff", {
              threadId,
              machine: "bot-box",
              timeoutSeconds: 0,
            });
            const deletion = yield* why(invoke("threads.delete", { threadId }));
            const settle = yield* why(invoke("threads.settle", { threadId }));
            const cancelled = yield* invoke("threads.handoffCancel", { threadId });
            return { moving, deletion, settle, cancelled };
          }),
        );
      } finally {
        open();
      }
      const after = (await read(fsearch, threadId)).thread.move;

      const departing = "This thread is moving to bot-box. Cancel the move first.";
      expect(result).toMatchObject({
        moving: { done: false, handoff: { state: "departing" } },
        deletion: departing,
        settle: departing,
        cancelled: { outcome: "released" },
      });
      expect(after).toBeUndefined();
      expect(startsOf(botBox, fromB, "threads.import")).toEqual([]);
    },
  );

  it(
    "settles a move whose answer was lost: bot-box's refusal releases it, and force releases it without an answer",
    SLOW,
    async () => {
      const { threadId: refused, worktreePath } = await newThread();
      const beforeRefused = await movedHere(botBox);
      NodeFS.mkdirSync(NodePath.join(worktreePath, ".claude"));
      NodeFS.writeFileSync(NodePath.join(worktreePath, ".claude", "settings.json"), "{}\n");
      const lost = loseImportReply();
      let waiting: Moved;
      let unanswered: string;
      try {
        waiting = await handoff(refused);
        expect(lost()).toBe(true);
        unanswered = await fsearch.run(why(invoke("threads.handoffCancel", { threadId: refused })));
      } finally {
        open();
      }
      const released = await fsearch.run(invoke("threads.handoffCancel", { threadId: refused }));
      const afterRelease = (await read(fsearch, refused)).thread.move;
      const heldAfterRelease = await movedHere(botBox);

      const { threadId: forced } = await newThread();
      const before = await movedHere(botBox);
      const lostAgain = loseImportReply();
      let waitingAgain: Moved;
      let forcedOut: unknown;
      try {
        waitingAgain = await handoff(forced);
        expect(lostAgain()).toBe(true);
        forcedOut = await fsearch.run(
          invoke("threads.handoffCancel", { threadId: forced, force: true }),
        );
      } finally {
        open();
      }
      const afterForce = (await read(fsearch, forced)).thread.move;
      const copies = (await movedHere(botBox)).filter((id) => !before.includes(id));
      expect(copies).toHaveLength(1);
      await finishRun(botBox, copies[0] ?? "");

      const confirming = { done: false, handoff: { state: "departing", confirmingImport: true } };
      expect(waiting).toMatchObject(confirming);
      expect(waitingAgain).toMatchObject(confirming);
      expect(unanswered).toBe(
        "bot-box isn't answering, so Unblock can't tell whether this thread arrived there. It stays read-only here until bot-box answers; cancel again then. To keep working here now, cancel with force: if it did arrive, there will be two copies.",
      );
      expect(released).toEqual({ outcome: "released" });
      expect(afterRelease).toBeUndefined();
      expect(heldAfterRelease).toEqual(beforeRefused);
      expect(forcedOut).toEqual({ outcome: "released" });
      expect(afterForce).toEqual({
        state: "failed",
        machine: "bot-box",
        error: "Cancelled without word from bot-box; it may hold a copy.",
      });
    },
  );

  it(
    "resumes a move after fsearch's kernel stops mid-upload, sending only what is missing",
    SLOW,
    async () => {
      const { threadId, worktreePath } = await newThread();
      NodeFS.writeFileSync(
        NodePath.join(worktreePath, "index.bin"),
        NodeCrypto.randomBytes(CHUNK * 20),
      );
      const fromB = mark(botBox);
      let moving: Moved;
      let fromRestart: number;
      try {
        const held = new Promise<void>((resolve) => {
          gate.hold = () => {
            if (loggedSince(botBox, fromB, "threads.upload.chunk").length < 3) return false;
            resolve();
            return true;
          };
        });
        moving = await handoff(threadId, 0);
        const outcome = await fsearch.run(
          Effect.raceFirst(
            Effect.promise(() => held).pipe(Effect.as("held")),
            invoke<{ move?: Move }>("threads.wait", { threadId, timeoutSeconds: 120 }).pipe(
              Effect.map((waited) => `ended:${waited.move?.state ?? "unknown"}`),
            ),
          ),
        );
        expect(outcome).toBe("held");
        await stop(fsearch);
        fromRestart = mark(botBox);
      } finally {
        open();
      }
      await serve(fsearch);
      const waited = await fsearch.run(
        invoke<{ move?: Move }>("threads.wait", { threadId, timeoutSeconds: 120 }),
      );
      const chunks = chunksSince(botBox, fromB);
      const bundle = [...chunks.values()].find((indices) => indices.length > 1) ?? [];
      const calls = startsOf(botBox, fromB, "threads.uploadChunk").length;
      const missingAfterRestart = loggedSince(botBox, fromRestart, "threads.upload.begin").map(
        (line) => Number(/missing\D{0,8}(\d+)/.exec(line)?.[1]),
      );
      const sentAfterRestart = startsOf(botBox, fromRestart, "threads.uploadChunk").length;
      await finishRun(botBox, waited.move?.threadId ?? "");

      expect(missingAfterRestart[0]).toBeGreaterThan(0);
      expect(missingAfterRestart[0]).toBeLessThan(bundle.length - 2);
      expect(sentAfterRestart).toBe(missingAfterRestart.reduce((sum, count) => sum + count, 0));
      expect(moving.handoff.state).toBe("departing");
      expect(waited.move).toMatchObject({ state: "departed" });
      expect(chunks.size).toBe(2);
      expect(bundle.length).toBeGreaterThan(20);
      expect(bundle.toSorted((a, b) => a - b)).toEqual(bundle.map((_, index) => index));
      expect(calls).toBe(bundle.length + 1);
      expect(startsOf(botBox, fromB, "threads.import")).toHaveLength(1);
    },
  );

  it(
    "keeps a move whose answer was lost departing until bot-box answers again after a restart, and lands it once",
    SLOW,
    async () => {
      const { threadId, worktreePath } = await newThread();
      NodeFS.writeFileSync(NodePath.join(worktreePath, "notes.md"), "Cache the index.\n");
      const before = await movedHere(botBox);
      const fromB = mark(botBox);
      const lost = loseImportReply();
      let waiting: Moved;
      let meanwhile: Move | undefined;
      try {
        waiting = await handoff(threadId);
        expect(lost()).toBe(true);
        meanwhile = (await read(fsearch, threadId)).thread.move;
        await stop(botBox);
        await serve(botBox);
      } finally {
        gate.target = botBox.url;
        open();
      }
      const waited = await fsearch.run(
        invoke<{ move?: Move }>("threads.wait", { threadId, timeoutSeconds: 120 }),
      );
      const landed = (await movedHere(botBox)).filter((id) => !before.includes(id));

      expect(waiting).toMatchObject({
        done: false,
        handoff: { state: "departing", confirmingImport: true },
      });
      expect(meanwhile).toEqual({ state: "departing", machine: "bot-box" });
      expect(landed).toHaveLength(1);
      expect(waited.move).toEqual({ state: "departed", machine: "bot-box", threadId: landed[0] });
      expect(startsOf(botBox, fromB, "threads.import").length).toBeGreaterThan(1);
    },
  );
});
