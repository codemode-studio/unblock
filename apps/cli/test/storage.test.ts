import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as KernelClient from "@unblock/client";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Stream from "effect/Stream";
import { afterAll, beforeAll, expect, it } from "vite-plus/test";

import { type Client, invoke, repository, scripted, start } from "./scripted-kernel.ts";

const SLOW = { timeout: 180_000 };
const CHUNK_BYTES = 160 * 1024;

let kernel: Awaited<ReturnType<typeof start>>;

beforeAll(async () => {
  kernel = await start("storage-");
});

afterAll(async () => {
  await kernel.stop();
});

const userdata = () =>
  NodePath.join(kernel.home, "spaces", "default", "data", "threads", "userdata");
const attachmentsDir = () => NodePath.join(userdata(), "attachments");

interface Report {
  readonly database: { readonly bytes: number; readonly freeBytes: number };
  readonly attachments: { readonly files: number; readonly bytes: number };
  readonly cleanup: {
    readonly threadsToPurge: number;
    readonly threadsKept: number;
    readonly orphanedFiles: number;
    readonly orphanedBytes: number;
    readonly reclaimableBytes: number;
  };
}

interface Cleaned {
  readonly purgedThreads: number;
  readonly removedFiles: number;
  readonly removedBytes: number;
  readonly reclaimedBytes: number;
  readonly finished: boolean;
  readonly failures: ReadonlyArray<string>;
}

const sha256 = (bytes: Buffer) => NodeCrypto.createHash("sha256").update(bytes).digest("hex");

const upload = (bytes: Buffer) =>
  Effect.gen(function* () {
    const begun = yield* invoke<{ attachmentId: string; missing: ReadonlyArray<number> }>(
      "threads.attachmentBegin",
      { name: "notes.txt", mimeType: "text/plain", size: bytes.length, sha256: sha256(bytes) },
    );
    for (const index of begun.missing) {
      yield* invoke("threads.attachmentChunk", {
        attachmentId: begun.attachmentId,
        index,
        data: bytes.subarray(index * CHUNK_BYTES, (index + 1) * CHUNK_BYTES).toString("base64"),
      });
    }
    const finished = yield* invoke<{ attachment: { id: string } }>("threads.attachmentFinish", {
      attachmentId: begun.attachmentId,
    });
    return finished.attachment.id;
  });

/** One scripted turn that writes `file`, prints a long tool output and streams an answer. */
const turn = (threadId: string, file: string, attachments: ReadonlyArray<string> = []) =>
  Effect.gen(function* () {
    const sent = yield* invoke<{ sequence: number }>("threads.send", {
      threadId,
      text: `Write ${file}`,
      ...(attachments.length === 0 ? {} : { attachments }),
    });
    const next = yield* invoke<{ turn: number }>("scripted.next-turn", { threadId });
    yield* invoke("scripted.write", { turn: next.turn, path: file, content: `${file}\n` });
    yield* invoke("scripted.items", {
      turn: next.turn,
      items: [
        {
          kind: "command",
          itemId: `command-${next.turn}`,
          command: "ls -la",
          output: `${threadId} ${file} `.repeat(4_000),
        },
      ],
    });
    yield* invoke("scripted.text-deltas", {
      turn: next.turn,
      itemId: `answer-${next.turn}`,
      count: 6,
      paragraphChars: 400,
    });
    yield* invoke("scripted.complete", { turn: next.turn });
    return yield* invoke<{ status: string }>("threads.wait", {
      threadId,
      afterSequence: sent.sequence,
      timeoutSeconds: 60,
    });
  });

/** Rolls the thread back to `toTurn` and returns once the kernel reports a run rolled back. */
const rollBack = (threadId: string, toTurn: number) =>
  Effect.gen(function* () {
    const rolledBack = yield* invoke<{ sequence: number; beforeRollback: string }>(
      "threads.rollback",
      { threadId, turn: toTurn },
    );
    const client = yield* KernelClient.KernelClient;
    yield* client["stream.subscribe"]({
      id: "threads.thread",
      input: { threadId },
      after: rolledBack.sequence,
    }).pipe(
      Stream.filter(({ item }) => {
        // `threads.thread` declares its items' Schemas.
        const event = (item as { event?: { type?: string; payload?: { status?: string } } }).event;
        return event?.type === "run.updated" && event.payload?.status === "rolled_back";
      }),
      Stream.runHead,
    );
    return rolledBack;
  });

const createIn = (folder: string) =>
  invoke<{ threadId: string; worktreePath: string }>("threads.create", {
    folder,
    modelSelection: scripted,
    accessMode: "full-access",
  });

/** What a person can read of a thread: its conversation, each turn's changes and its files. */
const everythingOf = (threadId: string, worktree: string) =>
  Effect.gen(function* () {
    return {
      read: yield* invoke("threads.read", { threadId }),
      first: yield* invoke("threads.diff", { threadId, turn: 1 }),
      all: yield* invoke("threads.diff", { threadId }),
      files: NodeFS.readdirSync(worktree)
        .filter((name) => name.endsWith(".md"))
        .toSorted(),
    };
  });

it(
  "threads.storage says what threads.cleanup removes, and a cleanup during a turn keeps every live and settled thread whole",
  SLOW,
  async () => {
    const repo = repository(NodePath.join(kernel.home, "monodrive"));
    const note = Buffer.from("kept with its thread\n".repeat(1_000));
    const threads = await kernel.run(
      Effect.gen(function* (): Effect.fn.Return<
        {
          live: string;
          liveWorktree: string;
          settled: string;
          settledWorktree: string;
          busy: string;
        },
        unknown,
        Client
      > {
        const live = yield* createIn(repo);
        const attachment = yield* upload(note);
        yield* turn(live.threadId, "first.md", [attachment]);
        yield* turn(live.threadId, "second.md");
        const settled = yield* createIn(repo);
        yield* turn(settled.threadId, "settled.md");
        yield* invoke("threads.settle", { threadId: settled.threadId });
        const busy = yield* createIn(repo);
        const doomed = yield* createIn(repo);
        for (const file of ["a.md", "b.md", "c.md"]) yield* turn(doomed.threadId, file);
        yield* invoke("threads.delete", { threadId: doomed.threadId, discardChanges: true });
        return {
          live: live.threadId,
          liveWorktree: live.worktreePath,
          settled: settled.threadId,
          settledWorktree: settled.worktreePath,
          busy: busy.threadId,
        };
      }),
    );
    const orphan = NodePath.join(
      attachmentsDir(),
      `thread-gone-${NodeCrypto.randomUUID()}-txt.txt`,
    );
    NodeFS.writeFileSync(orphan, "left when a delete was cut short\n");
    const twoDaysAgo = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
    NodeFS.utimesSync(orphan, twoDaysAgo, twoDaysAgo);
    const keptFiles = NodeFS.readdirSync(attachmentsDir()).filter(
      (name) => name !== NodePath.basename(orphan),
    );

    const quiet = await kernel.run(
      Effect.gen(function* () {
        const liveBefore = yield* everythingOf(threads.live, threads.liveWorktree);
        const settledBefore = yield* everythingOf(threads.settled, threads.settledWorktree);
        const report = yield* invoke<Report>("threads.storage", {});
        const cleaned = yield* invoke<Cleaned>("threads.cleanup", {});
        const after = yield* invoke<Report>("threads.storage", {});
        const doomed = yield* createIn(repo);
        for (const file of ["d.md", "e.md"]) yield* turn(doomed.threadId, file);
        yield* invoke("threads.delete", { threadId: doomed.threadId, discardChanges: true });
        return { report, cleaned, after, liveBefore, settledBefore };
      }),
    );

    expect(quiet.report.cleanup).toMatchObject({ orphanedFiles: 1, threadsKept: 0 });
    expect(quiet.cleaned).toMatchObject({
      removedFiles: 1,
      removedBytes: quiet.report.cleanup.orphanedBytes,
      finished: true,
      failures: [],
    });
    expect(quiet.after.cleanup).toMatchObject({ threadsToPurge: 0, orphanedFiles: 0 });
    expect(NodeFS.existsSync(orphan)).toBe(false);

    const busy = await kernel.run(
      Effect.gen(function* () {
        const answering = yield* Effect.forkChild(turn(threads.busy, "during.md"));
        const cleaned = yield* invoke<Cleaned>("threads.cleanup", {});
        const answered = yield* Fiber.join(answering);
        return {
          cleaned,
          answered,
          liveAfter: yield* everythingOf(threads.live, threads.liveWorktree),
          settledAfter: yield* everythingOf(threads.settled, threads.settledWorktree),
          rolledBack: yield* rollBack(threads.live, 1),
        };
      }),
    );

    expect(busy.answered.status).toBe("completed");
    expect(busy.cleaned.failures).toEqual([]);
    expect(NodeFS.readdirSync(attachmentsDir())).toEqual(expect.arrayContaining(keptFiles));
    expect(busy.liveAfter).toEqual(quiet.liveBefore);
    expect(busy.settledAfter).toEqual(quiet.settledBefore);
    expect(quiet.liveBefore.files).toEqual(["README.md", "first.md", "second.md"]);
    expect(busy.rolledBack).toHaveProperty("beforeRollback");
    expect(NodeFS.existsSync(NodePath.join(threads.liveWorktree, "second.md"))).toBe(false);
    expect(NodeFS.existsSync(NodePath.join(threads.liveWorktree, "first.md"))).toBe(true);
  },
);
