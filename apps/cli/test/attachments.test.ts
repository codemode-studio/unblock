import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as Effect from "effect/Effect";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";

import { invoke, invokeAs, start, why, scripted, type Client } from "./scripted-kernel.ts";

const SLOW = { timeout: 120_000 };
const CHUNK_BYTES = 160 * 1024;

let kernel: Awaited<ReturnType<typeof start>>;

beforeAll(async () => {
  kernel = await start("attachments-");
  NodeFS.mkdirSync(attachmentsDir(), { recursive: true });
  NodeFS.writeFileSync(
    NodePath.join(attachmentsDir(), `pending-${NodeCrypto.randomUUID()}.txt`),
    "left by an earlier run\n",
  );
  NodeFS.writeFileSync(
    NodePath.join(attachmentsDir(), `pending-${NodeCrypto.randomUUID()}.bin.part`),
    "",
  );
});

afterAll(async () => {
  await kernel.stop();
});

interface Attachment {
  readonly type: string;
  readonly id: string;
  readonly name: string;
  readonly mimeType: string;
  readonly sizeBytes: number;
}

const sha256 = (bytes: Buffer) => NodeCrypto.createHash("sha256").update(bytes).digest("hex");

/** Uploads `bytes` in chunks as threads.attachmentBegin asks, and finishes it. */
const upload = (name: string, mimeType: string, bytes: Buffer) =>
  Effect.gen(function* () {
    const begun = yield* invoke<{ attachmentId: string; missing: ReadonlyArray<number> }>(
      "threads.attachmentBegin",
      { name, mimeType, size: bytes.length, sha256: sha256(bytes) },
    );
    for (const index of begun.missing) {
      yield* invoke("threads.attachmentChunk", {
        attachmentId: begun.attachmentId,
        index,
        data: bytes.subarray(index * CHUNK_BYTES, (index + 1) * CHUNK_BYTES).toString("base64"),
      });
    }
    const finished = yield* invoke<{ attachment: Attachment; path: string }>(
      "threads.attachmentFinish",
      { attachmentId: begun.attachmentId },
    );
    expect(NodeFS.readFileSync(finished.path).equals(bytes)).toBe(true);
    return finished;
  });

const attachmentsDir = () =>
  NodePath.join(kernel.home, "spaces", "default", "data", "threads", "userdata", "attachments");
/** Resolves once nothing in the attachments folder starts with `prefix`, as the folder reports changes. */
const goneFrom = (folder: string, prefix: string) =>
  new Promise<void>((resolve, reject) => {
    const left = () => NodeFS.readdirSync(folder).some((name) => name.startsWith(prefix));
    const watcher = NodeFS.watch(folder, () => {
      if (!left()) {
        watcher.close();
        clearTimeout(timer);
        resolve();
      }
    });
    const timer = setTimeout(() => {
      watcher.close();
      reject(new Error(`Files starting with ${prefix} stayed in ${folder}.`));
    }, 60_000);
    if (!left()) {
      watcher.close();
      clearTimeout(timer);
      resolve();
    }
  });

const createThread = (name: string) =>
  Effect.suspend(() => {
    const folder = NodePath.join(kernel.home, name);
    NodeFS.mkdirSync(folder, { recursive: true });
    return invoke<{ threadId: string }>("threads.create", {
      folder,
      modelSelection: scripted,
      accessMode: "full-access",
    });
  });

/** Sends one file with no text to a new thread, and says its title and what the agent got. */
const sendAlone = (folder: string, name: string, mimeType: string) =>
  Effect.gen(function* (): Effect.fn.Return<unknown, unknown, Client> {
    const { threadId } = yield* createThread(folder);
    const { attachment } = yield* upload(name, mimeType, Buffer.from(name));
    yield* invoke("threads.send", { threadId, text: "", attachments: [attachment.id] });
    const { turn, attachments } = yield* invoke<{
      turn: number;
      attachments: ReadonlyArray<{ name: string }>;
    }>("scripted.next-turn", { threadId });
    const { projection } = yield* invoke<{ projection: { thread: { title: string } } }>(
      "threads.get",
      { threadId },
    );
    yield* invoke("scripted.complete", { turn });
    return {
      title: projection.thread.title,
      received: attachments.map((received) => received.name),
    };
  });

describe("attachments on threads.send", () => {
  it(
    "uploads an image and a file in chunks, hands both to the agent, and removes them with the thread",
    SLOW,
    async () => {
      const image = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
      const log = Buffer.from("x".repeat(CHUNK_BYTES * 2 + 7));
      const result = await kernel.run(
        Effect.gen(function* (): Effect.fn.Return<unknown, unknown, Client> {
          const { threadId } = yield* createThread("monodrive");
          const picture = yield* upload("screen.png", "image/png", image);
          const file = yield* upload("build.log", "text/plain", log);
          const sent = yield* invoke<{ messageId: string; sequence: number }>("threads.send", {
            threadId,
            text: "What failed?",
            attachments: [picture.attachment.id, file.attachment.id],
          });
          const turn = yield* invoke<{
            turn: number;
            attachments: ReadonlyArray<{
              type: string;
              name: string;
              sizeBytes: number;
              sha256: string | null;
            }>;
          }>("scripted.next-turn", { threadId });
          yield* invoke("scripted.complete", { turn: turn.turn });
          yield* invoke("threads.wait", {
            threadId,
            afterSequence: sent.sequence,
            timeoutSeconds: 60,
          });
          const all = NodeFS.readdirSync(attachmentsDir());
          const stored = all.filter((name) => !name.startsWith("pending-"));
          const pending = all.filter((name) => name.startsWith("pending-"));
          yield* invoke("threads.delete", { threadId });
          return { threadId, picture, file, turn, stored, pending };
        }),
      );
      const { threadId, picture, file, turn, stored, pending } = result as {
        threadId: string;
        picture: { attachment: Attachment };
        file: { attachment: Attachment };
        turn: {
          attachments: ReadonlyArray<{
            type: string;
            name: string;
            sizeBytes: number;
            sha256: string | null;
          }>;
        };
        stored: ReadonlyArray<string>;
        pending: ReadonlyArray<string>;
      };
      expect(picture.attachment).toMatchObject({
        type: "image",
        name: "screen.png",
        sizeBytes: 11,
      });
      expect(file.attachment).toMatchObject({
        type: "file",
        name: "build.log",
        sizeBytes: log.length,
      });
      expect(turn.attachments).toEqual([
        {
          type: "image",
          name: "screen.png",
          mimeType: "image/png",
          sizeBytes: 11,
          sha256: sha256(image),
        },
        {
          type: "file",
          name: "build.log",
          mimeType: "text/plain",
          sizeBytes: log.length,
          sha256: sha256(log),
        },
      ]);
      expect(stored).toHaveLength(2);
      expect(pending).toEqual([]);
      const segment = `${threadId.toLowerCase().replace(/[^a-z0-9_-]+/g, "-")}-`;
      expect(stored.every((name) => name.startsWith(segment))).toBe(true);
      await goneFrom(attachmentsDir(), segment);
    },
  );

  it(
    "refuses wrong bytes, an unfinished upload, a file too large, and another sender's upload, and finishes an upload twice at once",
    SLOW,
    async () => {
      const bytes = Buffer.from("hello\n");
      const result = await kernel.run(
        Effect.gen(function* () {
          const { threadId } = yield* createThread("vorea");
          const wrong = yield* invoke<{ attachmentId: string }>("threads.attachmentBegin", {
            name: "a.txt",
            mimeType: "text/plain",
            size: bytes.length,
            sha256: sha256(Buffer.from("other")),
          });
          yield* invoke("threads.attachmentChunk", {
            attachmentId: wrong.attachmentId,
            index: 0,
            data: bytes.toString("base64"),
          });
          const unfinished = yield* invoke<{ attachmentId: string }>("threads.attachmentBegin", {
            name: "b.txt",
            mimeType: "text/plain",
            size: bytes.length,
            sha256: sha256(bytes),
          });
          const mine = yield* upload("c.txt", "text/plain", bytes);
          const twice = yield* invoke<{ attachmentId: string }>("threads.attachmentBegin", {
            name: "d.txt",
            mimeType: "text/plain",
            size: bytes.length,
            sha256: sha256(bytes),
          });
          yield* invoke("threads.attachmentChunk", {
            attachmentId: twice.attachmentId,
            index: 0,
            data: bytes.toString("base64"),
          });
          const agent = { who: "agent", level: "full-access", thread: threadId } as const;
          return {
            mismatch: yield* why(
              invoke("threads.attachmentFinish", { attachmentId: wrong.attachmentId }),
            ),
            sendUnfinished: yield* why(
              invoke("threads.send", {
                threadId,
                text: "x",
                attachments: [unfinished.attachmentId],
              }),
            ),
            tooLarge: yield* why(
              invoke("threads.attachmentBegin", {
                name: "huge.bin",
                mimeType: "application/octet-stream",
                size: 50 * 1024 * 1024 + 1,
                sha256: sha256(bytes),
              }),
            ),
            imageTooLarge: yield* why(
              invoke("threads.attachmentBegin", {
                name: "huge.png",
                mimeType: "image/png",
                size: 10 * 1024 * 1024 + 1,
                sha256: sha256(bytes),
              }),
            ),
            finishedTwice: yield* Effect.all(
              [1, 2].map(() =>
                invoke<{ attachment: Attachment }>("threads.attachmentFinish", {
                  attachmentId: twice.attachmentId,
                }),
              ),
              { concurrency: "unbounded" },
            ),
            byAgent: yield* why(
              invokeAs(agent, "threads.send", { text: "x", attachments: [mine.attachment.id] }),
            ),
          };
        }),
      );
      expect(result.mismatch).toContain("do not match the sha256");
      expect(result.sendUnfinished).toContain("has not finished uploading");
      expect(result.tooLarge).toContain("must be 1 byte to 50 MiB");
      expect(result.imageTooLarge).toContain("must be 1 byte to 10 MiB");
      expect(result.byAgent).toContain("There is no upload");
      expect(result.finishedTwice.map(({ attachment }) => attachment.name)).toEqual([
        "d.txt",
        "d.txt",
      ]);
    },
  );

  it("adds files to a queued message and takes others off before it is sent", SLOW, async () => {
    const result = await kernel.run(
      Effect.gen(function* () {
        const { threadId } = yield* createThread("queued-files");
        yield* invoke("threads.send", { threadId, text: "Start" });
        const first = yield* invoke<{ turn: number }>("scripted.next-turn", { threadId });
        const [kept, dropped, added] = yield* Effect.forEach(["kept", "dropped", "added"], (name) =>
          upload(`${name}.txt`, "text/plain", Buffer.from(name)),
        );
        const { runId } = yield* invoke<{ runId: string }>("threads.send", {
          threadId,
          text: "Read these",
          attachments: [kept?.attachment.id, dropped?.attachment.id],
          mode: "queue",
        });
        const queued = Effect.map(
          invoke<{
            messages: ReadonlyArray<{
              text: string;
              attachments: ReadonlyArray<{ id: string; name: string }>;
            }>;
          }>("threads.queue", { threadId }),
          ({ messages }) => messages[0],
        );
        const files = (yield* queued)?.attachments ?? [];
        const edit = (text: string, attachments: ReadonlyArray<string | undefined>) =>
          invoke("threads.editQueued", { threadId, runId, text, attachments });
        const unknown = yield* why(edit("Read these", ["thread-other-file"]));
        const empty = yield* why(edit("", []));
        yield* edit("", [files[0]?.id, added?.attachment.id]);
        const edited = yield* queued;
        yield* invoke("scripted.complete", { turn: first.turn });
        const { turn, attachments } = yield* invoke<{
          turn: number;
          attachments: ReadonlyArray<{ name: string; sha256: string | null }>;
        }>("scripted.next-turn", { threadId });
        yield* invoke("scripted.complete", { turn });
        return { files, unknown, empty, edited, attachments, dropped: files[1]?.id };
      }),
    );
    expect(result.files.map(({ name }) => name)).toEqual(["kept.txt", "dropped.txt"]);
    expect(result.unknown).toContain("There is no upload");
    expect(result.empty).toContain("empty message");
    expect(result.edited).toMatchObject({
      text: "",
      attachments: [{ id: result.files[0]?.id, name: "kept.txt" }, { name: "added.txt" }],
    });
    expect(result.attachments).toMatchObject([
      { name: "kept.txt", sha256: sha256(Buffer.from("kept")) },
      { name: "added.txt", sha256: sha256(Buffer.from("added")) },
    ]);
    await goneFrom(attachmentsDir(), result.dropped ?? "");
  });

  it("starts a thread with only files and names it after them", SLOW, async () => {
    await kernel.run(invoke("scripted.hold-titles", { held: true }));
    expect(await kernel.run(sendAlone("image-alone", "screen.png", "image/png"))).toEqual({
      title: "Attached image",
      received: ["screen.png"],
    });
    expect(await kernel.run(sendAlone("file-alone", "recording.mp4", "video/mp4"))).toEqual({
      title: "File: recording.mp4",
      received: ["recording.mp4"],
    });
    await kernel.run(invoke("scripted.hold-titles", { held: false }));
  });

  it("stops counting uploads against the sender once they are sent", SLOW, async () => {
    const result = await kernel.run(
      Effect.gen(function* () {
        const { threadId } = yield* createThread("fsearch");
        const uploaded: Array<string> = [];
        let capReason = "";
        for (;;) {
          const bytes = Buffer.from(`${uploaded.length}\n`);
          const next = yield* Effect.result(upload(`${uploaded.length}.txt`, "text/plain", bytes));
          if (next._tag === "Failure") {
            capReason = next.failure.message;
            break;
          }
          uploaded.push(next.success.attachment.id);
        }
        const message = { threadId, text: "x", attachments: uploaded, messageId: "caps" };
        const sent = yield* invoke<{ messageId: string }>("threads.send", message);
        const resent = yield* invoke<{ messageId: string }>("threads.send", message);
        const next = yield* upload("next.txt", "text/plain", Buffer.from("next\n"));
        return { uploaded: uploaded.length, capReason, sent, resent, next };
      }),
    );
    expect(result.uploaded).toBeGreaterThan(0);
    expect(result.capReason).toBe(
      "threads.attachmentBegin failed: 100 uploads of yours are waiting to be sent. Send them, or wait a day for them to expire.",
    );
    expect(result.next.attachment.name).toBe("next.txt");
    expect(result.resent.messageId).toBe(result.sent.messageId);
  });
});
