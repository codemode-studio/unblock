import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  TrimmedNonEmptyString,
} from "@unblock/orchestration-contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as TestClock from "effect/testing/TestClock";
import { vi } from "vite-plus/test";

import { resolveAttachmentPath, resolveAttachmentPathById } from "../attachmentStore.ts";
import * as ServerConfig from "../config.ts";
import { CodexProviderCapabilities } from "../orchestration/Adapters/CodexAdapterSupport.ts";
import * as ThreadImportService from "../orchestration/ThreadImportService.ts";
import * as ThreadManagementService from "../orchestration/ThreadManagementService.ts";
import * as HandoffGit from "../peer/handoff/HandoffGit.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as OrchestrationRuntime from "./OrchestrationRuntime.ts";
import * as ScriptedProvider from "./testing/scripted-provider.ts";
import { unservedMcp } from "./testing/unserved-mcp.ts";
import * as ThreadArrivals from "./thread-arrivals.ts";
import * as ThreadWorkspaces from "./thread-workspaces.ts";

const SCRATCH = NodeURL.fileURLToPath(new URL("../../../../.scratch/tmp/", import.meta.url));
const MiB = 1024 * 1024;
const LINK = "ed25519:fsearch";
const OTHER = "ed25519:vorea";

const scratchFolder = (prefix: string) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      NodeFS.mkdirSync(SCRATCH, { recursive: true });
      return NodeFS.realpathSync(NodeFS.mkdtempSync(NodePath.join(SCRATCH, prefix)));
    }),
    (folder) => Effect.sync(() => NodeFS.rmSync(folder, { recursive: true, force: true })),
  );

const handoffId = () => NodeCrypto.randomBytes(16).toString("hex");
const sha256 = (bytes: Uint8Array) => NodeCrypto.createHash("sha256").update(bytes).digest("hex");
const chunkOf = (bytes: Buffer, index: number) =>
  bytes
    .subarray(index * ThreadArrivals.CHUNK_BYTES, (index + 1) * ThreadArrivals.CHUNK_BYTES)
    .toString("base64");
const plenty = () => Effect.succeed(1024 * 1024 * MiB);

const sendAll = (
  uploads: ThreadArrivals.Uploads,
  link: string,
  move: string,
  kind: ThreadArrivals.UploadKind,
  bytes: Buffer,
) =>
  Effect.gen(function* () {
    const begun = yield* uploads.begin({
      link,
      handoffId: move,
      kind,
      size: bytes.length,
      sha256: sha256(bytes),
    });
    for (const index of begun.missing) {
      yield* uploads.chunk({ link, uploadId: begun.uploadId, index, data: chunkOf(bytes, index) });
    }
    yield* uploads.finish({ link, uploadId: begun.uploadId });
    return begun.uploadId;
  });

const refusal = <A>(effect: Effect.Effect<A, ThreadArrivals.ArrivalRefused>) =>
  Effect.map(Effect.flip(effect), (error) => error.reason);

it.effect("takes chunks in any order and once each, and resumes from what is missing", () =>
  Effect.gen(function* () {
    const folder = yield* scratchFolder("arrivals-chunks-");
    const bytes = NodeCrypto.randomBytes(ThreadArrivals.CHUNK_BYTES * 2 + 100);
    const move = handoffId();
    const begin = {
      link: LINK,
      handoffId: move,
      kind: "history" as const,
      size: bytes.length,
      sha256: sha256(bytes),
    };
    const first = yield* Effect.scoped(
      Effect.gen(function* () {
        const uploads = yield* ThreadArrivals.makeUploads({ folder, freeBytes: plenty });
        const begun = yield* uploads.begin(begin);
        const { uploadId } = begun;
        const send = (index: number) =>
          uploads.chunk({ link: LINK, uploadId, index, data: chunkOf(bytes, index) });
        const last = yield* send(2);
        const repeated = [yield* send(0), yield* send(0)];
        const early = yield* uploads.finish({ link: LINK, uploadId });
        return { begun, last, repeated, early, resumed: yield* uploads.begin(begin) };
      }),
    );
    assert.deepStrictEqual(first.begun.missing, [0, 1, 2]);
    assert.deepStrictEqual(first.last, { missing: 2 });
    assert.deepStrictEqual(first.repeated, [{ missing: 1 }, { missing: 1 }]);
    assert.deepStrictEqual(first.early.missing, [1]);
    assert.isFalse(first.early.finished);
    assert.deepStrictEqual(first.resumed, first.early);

    const afterRestart = yield* Effect.scoped(
      Effect.gen(function* () {
        const uploads = yield* ThreadArrivals.makeUploads({ folder, freeBytes: plenty });
        const resumed = yield* uploads.begin(begin);
        yield* uploads.chunk({
          link: LINK,
          uploadId: resumed.uploadId,
          index: 1,
          data: chunkOf(bytes, 1),
        });
        return {
          resumed,
          finished: yield* uploads.finish({ link: LINK, uploadId: resumed.uploadId }),
        };
      }),
    );
    assert.deepStrictEqual(afterRestart.resumed.missing, [1]);
    assert.isTrue(afterRestart.finished.finished);
    assert.isTrue(
      NodeFS.readFileSync(NodePath.join(folder, "uploads", first.begun.uploadId, "data")).equals(
        bytes,
      ),
    );
    const modeOf = (...parts: Array<string>) =>
      NodeFS.statSync(NodePath.join(folder, "uploads", ...parts)).mode & 0o777;
    assert.deepStrictEqual(
      [
        modeOf(),
        modeOf(first.begun.uploadId),
        modeOf(first.begun.uploadId, "data"),
        modeOf(first.begun.uploadId, "meta.json"),
      ],
      [0o700, 0o700, 0o600, 0o600],
    );
  }),
);

it.effect("keeps a chunk whose connection drops while it is recorded, and the one after it", () =>
  Effect.gen(function* () {
    const folder = yield* scratchFolder("arrivals-dropped-");
    const bytes = NodeCrypto.randomBytes(ThreadArrivals.CHUNK_BYTES * 2 + 100);
    const begin = {
      link: LINK,
      handoffId: handoffId(),
      kind: "history" as const,
      size: bytes.length,
      sha256: sha256(bytes),
    };
    const uploads = yield* ThreadArrivals.makeUploads({ folder, freeBytes: plenty });
    const { uploadId } = yield* uploads.begin(begin);
    const send = (index: number) =>
      uploads.chunk({ link: LINK, uploadId, index, data: chunkOf(bytes, index) });

    const recording = Promise.withResolvers<void>();
    const recorded = Promise.withResolvers<void>();
    const { rename } = NodeFS.promises;
    const held = vi.spyOn(NodeFS.promises, "rename").mockImplementationOnce(async (from, to) => {
      recording.resolve();
      await recorded.promise;
      await rename(from, to);
    });
    yield* Effect.addFinalizer(() => Effect.sync(() => held.mockRestore()));

    const dropped = yield* Effect.forkChild(send(0));
    yield* Effect.promise(() => recording.promise);
    const next = yield* Effect.forkChild(send(1));
    const dropping = yield* Effect.forkChild(Fiber.interrupt(dropped));
    yield* Effect.repeat(Effect.yieldNow, { times: 20 });
    recorded.resolve();
    yield* Fiber.join(dropping);
    yield* Fiber.join(next);
    assert.deepStrictEqual((yield* uploads.begin(begin)).missing, [2]);
  }).pipe(Effect.scoped),
);

it.effect("drops an upload whose chunks or digest don't match what it was begun with", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const folder = yield* scratchFolder("arrivals-lies-");
      const uploads = yield* ThreadArrivals.makeUploads({ folder, freeBytes: plenty });
      const bytes = NodeCrypto.randomBytes(ThreadArrivals.CHUNK_BYTES + 10);
      const begin = (sent: Buffer, kind: ThreadArrivals.UploadKind = "history") =>
        uploads.begin({
          link: LINK,
          handoffId: handoffId(),
          kind,
          size: sent.length,
          sha256: sha256(sent),
        });
      const left = () => NodeFS.readdirSync(NodePath.join(folder, "uploads"));

      const pastEnd = yield* begin(bytes);
      const pastEndRefused = yield* refusal(
        uploads.chunk({ link: LINK, uploadId: pastEnd.uploadId, index: 2, data: "AAAA" }),
      );
      const shortChunk = yield* begin(bytes);
      const shortRefused = yield* refusal(
        uploads.chunk({ link: LINK, uploadId: shortChunk.uploadId, index: 0, data: "AAAA" }),
      );
      const afterDrop = yield* refusal(
        uploads.chunk({
          link: LINK,
          uploadId: shortChunk.uploadId,
          index: 1,
          data: chunkOf(bytes, 1),
        }),
      );
      const lying = yield* uploads.begin({
        link: LINK,
        handoffId: handoffId(),
        kind: "history",
        size: bytes.length,
        sha256: sha256(Buffer.from("something else")),
      });
      for (const index of [0, 1]) {
        yield* uploads.chunk({
          link: LINK,
          uploadId: lying.uploadId,
          index,
          data: chunkOf(bytes, index),
        });
      }
      const digestRefused = yield* refusal(
        uploads.finish({ link: LINK, uploadId: lying.uploadId }),
      );
      const notBundle = Buffer.from("not a git bundle at all\n");
      const fake = yield* begin(notBundle, "bundle");
      yield* uploads.chunk({
        link: LINK,
        uploadId: fake.uploadId,
        index: 0,
        data: chunkOf(notBundle, 0),
      });
      const bundleRefused = yield* refusal(uploads.finish({ link: LINK, uploadId: fake.uploadId }));
      const tooLong = yield* refusal(
        uploads.begin({
          link: LINK,
          handoffId: handoffId(),
          kind: "history",
          size: ThreadArrivals.MAX_HISTORY_BYTES + 1,
          sha256: sha256(bytes),
        }),
      );

      assert.include(pastEndRefused, "doesn't fit the");
      assert.include(shortRefused, "doesn't fit the");
      assert.include(afterDrop, `There is no upload ${shortChunk.uploadId}`);
      assert.include(digestRefused, "sha256 is not the one it was begun with");
      assert.include(bundleRefused, "not a git bundle");
      assert.include(tooLong, "at most 4 MiB");
      assert.deepStrictEqual(left(), []);
    }),
  ),
);

it.effect("keeps an upload to the link that began it", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const folder = yield* scratchFolder("arrivals-owner-");
      const uploads = yield* ThreadArrivals.makeUploads({ folder, freeBytes: plenty });
      const bytes = NodeCrypto.randomBytes(100);
      const move = handoffId();
      const begun = yield* uploads.begin({
        link: LINK,
        handoffId: move,
        kind: "history",
        size: bytes.length,
        sha256: sha256(bytes),
      });
      const notThere = `There is no upload ${begun.uploadId} from this machine. Begin it again.`;
      const chunk = yield* refusal(
        uploads.chunk({ link: OTHER, uploadId: begun.uploadId, index: 0, data: chunkOf(bytes, 0) }),
      );
      const finish = yield* refusal(uploads.finish({ link: OTHER, uploadId: begun.uploadId }));
      const cancel = yield* uploads.cancel({ link: OTHER, handoffId: move });
      const own = yield* uploads.chunk({
        link: LINK,
        uploadId: begun.uploadId,
        index: 0,
        data: chunkOf(bytes, 0),
      });
      const taken = yield* refusal(
        Effect.scoped(
          uploads.take({ link: OTHER, uploadId: begun.uploadId, handoffId: move, kind: "history" }),
        ),
      );
      assert.deepStrictEqual(
        { chunk, finish, cancel, own, taken },
        {
          chunk: notThere,
          finish: notThere,
          cancel: { removed: 0 },
          own: { missing: 0 },
          taken: notThere,
        },
      );
    }),
  ),
);

it.effect("limits what waits per link, in all and by the space free", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const folder = yield* scratchFolder("arrivals-limits-");
      let free = 1024 * 1024 * MiB;
      const uploads = yield* ThreadArrivals.makeUploads({
        folder,
        freeBytes: () => Effect.sync(() => free),
      });
      const begin = (link: string, size: number) =>
        uploads.begin({
          link,
          handoffId: handoffId(),
          kind: "bundle",
          size,
          sha256: sha256(Buffer.from(link)),
        });
      for (let index = 0; index < ThreadArrivals.UPLOADS_PER_LINK; index++) {
        yield* begin("ed25519:counted", 10);
      }
      const perLinkCount = yield* refusal(begin("ed25519:counted", 10));
      yield* begin("ed25519:bytes", 50 * MiB);
      yield* begin("ed25519:bytes", 50 * MiB);
      const perLinkBytes = yield* refusal(begin("ed25519:bytes", 11 * MiB));
      const bigLinks = ["a", "b", "c", "d", "e", "f", "g", "h"].map((name) => `ed25519:${name}`);
      for (const link of bigLinks) yield* begin(link, 50 * MiB);
      const inAllBytes = yield* refusal(begin("ed25519:i", 50 * MiB));
      const filled = ThreadArrivals.UPLOADS_PER_LINK + 2 + bigLinks.length;
      for (const link of bigLinks.slice(0, ThreadArrivals.UPLOADS_IN_ALL - filled)) {
        yield* begin(link, 1);
      }
      const inAllCount = yield* refusal(begin("ed25519:i", 1));
      yield* uploads.cancel({ link: "ed25519:counted", handoffId: "none" });
      const counted = NodeFS.readdirSync(NodePath.join(folder, "uploads")).length;

      const spaced = yield* scratchFolder("arrivals-space-");
      const tight = yield* ThreadArrivals.makeUploads({
        folder: spaced,
        freeBytes: () => Effect.sync(() => free),
      });
      free = ThreadArrivals.FREE_SPACE_FLOOR + 10;
      const fits = yield* tight.begin({
        link: LINK,
        handoffId: handoffId(),
        kind: "history",
        size: 10,
        sha256: sha256(Buffer.from("x")),
      });
      const noSpace = yield* refusal(
        tight.begin({
          link: LINK,
          handoffId: handoffId(),
          kind: "history",
          size: 11,
          sha256: sha256(Buffer.from("x")),
        }),
      );
      assert.include(
        perLinkCount,
        `This link already has ${ThreadArrivals.UPLOADS_PER_LINK} uploads`,
      );
      assert.include(perLinkBytes, "This link already has 2 uploads");
      assert.include(inAllBytes, "as many uploads as it holds at once");
      assert.include(inAllCount, "as many uploads as it holds at once");
      assert.strictEqual(counted, ThreadArrivals.UPLOADS_IN_ALL);
      assert.deepStrictEqual(fits.missing, [0]);
      assert.include(noSpace, "doesn't have the space free");
    }),
  ),
);

it.effect("sweeps an upload ten minutes after its last chunk", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const folder = yield* scratchFolder("arrivals-expiry-");
      const uploads = yield* ThreadArrivals.makeUploads({ folder, freeBytes: plenty });
      const bytes = NodeCrypto.randomBytes(ThreadArrivals.CHUNK_BYTES + 1);
      const begun = yield* uploads.begin({
        link: LINK,
        handoffId: handoffId(),
        kind: "history",
        size: bytes.length,
        sha256: sha256(bytes),
      });
      const there = () => NodeFS.existsSync(NodePath.join(folder, "uploads", begun.uploadId));
      yield* TestClock.adjust("9 minutes");
      yield* uploads.chunk({
        link: LINK,
        uploadId: begun.uploadId,
        index: 0,
        data: chunkOf(bytes, 0),
      });
      yield* TestClock.adjust("9 minutes");
      const keptAfterChunk = there();
      yield* TestClock.adjust("2 minutes");
      const sweptLater = !there();
      const late = yield* refusal(
        uploads.chunk({ link: LINK, uploadId: begun.uploadId, index: 1, data: chunkOf(bytes, 1) }),
      );
      assert.isTrue(keptAfterChunk);
      assert.isTrue(sweptLater);
      assert.include(late, "There is no upload");
    }),
  ),
);

const sh = (cwd: string, args: ReadonlyArray<string>) =>
  VcsProcess.VcsProcess.pipe(
    Effect.flatMap((processes) =>
      processes.run({
        operation: "ThreadArrivals.test",
        command: "git",
        cwd,
        args,
        allowNonZeroExit: true,
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: "Test",
          GIT_AUTHOR_EMAIL: "test@example.com",
          GIT_COMMITTER_NAME: "Test",
          GIT_COMMITTER_EMAIL: "test@example.com",
        },
      }),
    ),
    Effect.map((result) => result.stdout.trim()),
    Effect.orDie,
    Effect.provide(VcsProcess.layer),
  );

const instanceId = ProviderInstanceId.make("scripted");
const modelSelection = { instanceId, model: "scripted-model" };

/** A runtime with the scripted agent, a laptop checkout to pack from and a box checkout to land in. */
const withArrivals = <A, E>(
  body: (setup: {
    readonly arrivals: ThreadArrivals.ThreadArrivals;
    readonly laptop: string;
    readonly box: string;
  }) => Effect.Effect<
    A,
    E,
    | HandoffGit.HandoffGit
    | ThreadImportService.ThreadImportService
    | ThreadManagementService.ThreadManagementService
    | ThreadWorkspaces.ThreadWorkspaces
    | ChildProcessSpawner.ChildProcessSpawner
    | ServerConfig.ServerConfig
  >,
  options: { readonly freeBytes?: (folder: string) => Effect.Effect<number> } = {},
) =>
  Effect.scoped(
    Effect.gen(function* () {
      const root = yield* scratchFolder("arrivals-import-");
      const provider = yield* ScriptedProvider.make({
        instanceId,
        driver: ProviderDriverKind.make("scripted"),
        capabilities: CodexProviderCapabilities,
      });
      const layer = OrchestrationRuntime.layer({
        baseDir: NodePath.join(root, "base"),
        kernelHome: root,
        cwd: root,
        environmentId: EnvironmentId.make("environment:box"),
        adapters: Effect.gen(function* () {
          const adapters = yield* OrchestrationRuntime.Adapters;
          yield* adapters.add(yield* provider.adapter, {});
          return [];
        }),
        settings: Effect.succeed(DEFAULT_SERVER_SETTINGS),
        mcp: unservedMcp(EnvironmentId.make("environment:box")),
      });
      const context = yield* Layer.build(layer);
      return yield* Effect.gen(function* () {
        const origin = NodePath.join(root, "origin.git");
        const seed = NodePath.join(root, "seed");
        NodeFS.mkdirSync(seed);
        yield* sh(root, ["init", "--quiet", "--bare", "--initial-branch=main", origin]);
        yield* sh(seed, ["init", "--quiet", "--initial-branch=main"]);
        NodeFS.writeFileSync(NodePath.join(seed, "app.ts"), "export const version = 1;\n");
        yield* sh(seed, ["add", "."]);
        yield* sh(seed, ["commit", "--quiet", "-m", "start"]);
        yield* sh(seed, ["push", "--quiet", origin, "main"]);
        const laptop = NodePath.join(root, "laptop");
        const box = NodePath.join(root, "box");
        yield* sh(root, ["clone", "--quiet", origin, laptop]);
        yield* sh(root, ["clone", "--quiet", origin, box]);
        const arrivals = yield* ThreadArrivals.make({
          folder: NodePath.join(root, "handoff"),
          freeBytes: options.freeBytes ?? plenty,
        });
        return yield* body({ arrivals, laptop, box });
      }).pipe(Effect.provideContext(context));
    }),
  ).pipe(Effect.provide(NodeServices.layer));

const history = Buffer.from(
  JSON.stringify([
    { role: "user", text: "Make it faster.", createdAt: "2026-12-01T10:00:00.000Z" },
  ]),
);

/** Packs the laptop's work on `branch` and uploads it with the conversation, as the sender does. */
const sent = (
  arrivals: ThreadArrivals.ThreadArrivals,
  laptop: string,
  options: {
    readonly branch: string;
    readonly link?: string;
    /** The conversation, and its attachments' bytes one after another, sent in place of `history`. */
    readonly attached?: { readonly history: Buffer; readonly bytes: Buffer };
  },
) =>
  Effect.gen(function* () {
    const git = yield* HandoffGit.HandoffGit;
    const move = handoffId();
    const link = options.link ?? LINK;
    yield* sh(laptop, ["checkout", "--quiet", "-B", options.branch, "origin/main"]);
    NodeFS.writeFileSync(NodePath.join(laptop, "app.ts"), `export const version = "${move}";\n`);
    const outDir = NodePath.join(laptop, "..", `out-${move}`);
    NodeFS.mkdirSync(outDir);
    const packed = yield* git.pack({ cwd: laptop, handoffId: move, outDir });
    const bundle = yield* sendAll(
      arrivals.uploads,
      link,
      move,
      "bundle",
      NodeFS.readFileSync(packed.bundlePath),
    );
    const conversation = yield* sendAll(
      arrivals.uploads,
      link,
      move,
      "history",
      options.attached?.history ?? history,
    );
    const attachments =
      options.attached === undefined
        ? undefined
        : yield* sendAll(arrivals.uploads, link, move, "attachments", options.attached.bytes);
    return {
      move,
      request: {
        source: { threadId: ThreadId.make("thread:on-fsearch"), handoffId: move },
        title: TrimmedNonEmptyString.make("Make it faster"),
        modelSelection,
        runtimeMode: "auto" as const,
        continuationPrompt: TrimmedNonEmptyString.make("Continue where you left off."),
        bundle: {
          uploadId: bundle,
          branch: packed.branch,
          tip: packed.tip,
          snapshot: packed.snapshot,
        },
        history: { uploadId: conversation },
        ...(attachments === undefined ? {} : { attachments: { uploadId: attachments } }),
      },
    };
  });

const admitted = (box: string): ThreadArrivals.Admitted => ({
  folder: box,
  modelSelection,
  runtimeMode: "auto-accept-edits",
  protectedPaths: [".claude/", ".mcp.json"],
  submodules: "none",
});

it.live(
  "lands a move under the thread id the importer derives, once, framed as the other machine's account",
  () =>
    withArrivals(({ arrivals, laptop, box }) =>
      Effect.gen(function* () {
        const { move, request } = yield* sent(arrivals, laptop, { branch: "un/1a2b3c4d" });
        const arrival = {
          link: LINK,
          label: "fsearch",
          level: "auto-accept-edits" as const,
          fenced: true,
          request,
          admit: Effect.succeed(admitted(box)),
        };
        const first = yield* arrivals.importThread(arrival);
        const again = yield* arrivals.importThread({
          ...arrival,
          admit: Effect.die("an existing import is answered before anything is checked"),
        });
        const threads = yield* ThreadManagementService.ThreadManagementService;
        const shell = yield* threads.getThreadShell(first.threadId);
        const unprompted = yield* sent(arrivals, laptop, { branch: "un/5e6f7a8b" });
        const { continuationPrompt: _prompt, ...withoutPrompt } = unprompted.request;
        const bare = yield* arrivals.importThread({ ...arrival, request: withoutPrompt });
        const opening = (yield* threads.getThreadRecords(bare.threadId, ["messages"])).messages.map(
          (message) => message.text,
        );
        assert.strictEqual(
          first.threadId,
          ThreadArrivals.importedThreadId(LINK, "thread:on-fsearch", move),
        );
        assert.isTrue(first.created);
        assert.isNotNull(first.runId);
        assert.deepStrictEqual(
          { created: again.created, threadId: again.threadId, runId: again.runId },
          { created: false, threadId: first.threadId, runId: first.runId },
        );
        assert.deepStrictEqual(shell?.linkOrigin, {
          sessionId: LINK,
          label: "fsearch",
          access: "auto-accept-edits",
        });
        assert.strictEqual(shell?.runtimeMode, "auto-accept-edits");
        assert.strictEqual(shell?.branch, "un/1a2b3c4d");
        assert.isNotNull(bare.runId);
        assert.isTrue(opening.at(-1)?.startsWith("This thread moved here from fsearch."));
      }),
    ),
);

const arrivalAt = (folder: string, request: ThreadArrivals.Arrival["request"]) => ({
  link: LINK,
  label: "fsearch",
  level: "auto-accept-edits" as const,
  fenced: true,
  request,
  admit: Effect.succeed(admitted(folder)),
});

const picture = Buffer.from("not really a png, but bytes all the same");
const notes = Buffer.from("search ranks by name first\n");
const photo = Buffer.from("a photo, sent as a file");
const late = Buffer.from("one more thing\n");
const attachment = (name: string, id: string, type: string, mimeType: string, size: number) => ({
  type,
  id: `thread-on-fsearch-00000000-0000-4000-8000-00000000000${id}`,
  name,
  mimeType,
  sizeBytes: size,
});
const conversation = (
  attachments: ReadonlyArray<ReturnType<typeof attachment>>,
  later: ReadonlyArray<ReturnType<typeof attachment>> = [],
) =>
  Buffer.from(
    JSON.stringify([
      {
        role: "user",
        text: "Here is what it looks like.",
        createdAt: "2026-12-01T10:00:00.000Z",
        attachments,
      },
      { role: "assistant", text: "Looking.", createdAt: "2026-12-01T10:00:01.000Z" },
      {
        role: "user",
        text: "And this.",
        createdAt: "2026-12-01T10:00:02.000Z",
        ...(later.length === 0 ? {} : { attachments: later }),
      },
    ]),
  );
const attached = {
  history: conversation(
    [
      attachment("screen.png", "1", "image", "image/png", picture.length),
      attachment("notes.md", "2-png", "file", "text/markdown", notes.length),
      attachment("photo.png", "3", "file", "image/png", photo.length),
    ],
    [attachment("late.txt", "4", "file", "text/plain", late.length)],
  ),
  bytes: Buffer.concat([picture, notes, photo, late]),
};

it.live(
  "keeps the attachments sent as the arrived thread's, typed by MIME type, findable by id and named with where they are kept",
  () =>
    withArrivals(({ arrivals, laptop, box }) =>
      Effect.gen(function* () {
        const threads = yield* ThreadManagementService.ThreadManagementService;
        const { attachmentsDir } = yield* ServerConfig.ServerConfig;
        const resuming = yield* sent(arrivals, laptop, { branch: "un/8c9d0e1f", attached });
        const imported = yield* arrivals.importThread(
          arrivalAt(box, { ...resuming.request, resumesLastMessage: true }),
        );
        const plain = yield* sent(arrivals, laptop, { branch: "un/2b3c4d5e", attached });
        const notResuming = yield* arrivals.importThread(arrivalAt(box, plain.request));

        const { messages } = yield* threads.getThreadRecords(imported.threadId, ["messages"]);
        const [first, , last, continuation] = messages;
        const stored = [...(first?.attachments ?? []), ...(last?.attachments ?? [])];
        const pathOf = (each: (typeof stored)[number]) =>
          resolveAttachmentPath({ attachmentsDir, attachment: each }) ?? "";
        const other = yield* threads.getThreadRecords(notResuming.threadId, ["messages"]);

        assert.deepStrictEqual(
          stored.map((each) => [each.name, each.type]),
          [
            ["screen.png", "image"],
            ["notes.md", "file"],
            ["photo.png", "image"],
            ["late.txt", "file"],
          ],
        );
        assert.isFalse(stored.some((each) => each.id.startsWith("thread-on-fsearch")));
        assert.deepStrictEqual(
          stored.map((each) =>
            resolveAttachmentPathById({ attachmentsDir, attachmentId: each.id }),
          ),
          stored.map(pathOf),
        );
        assert.deepStrictEqual(
          stored.map((each) => NodeFS.readFileSync(pathOf(each))),
          [picture, notes, photo, late],
        );
        assert.deepStrictEqual(
          stored.map((each) => NodeFS.statSync(pathOf(each)).mode & 0o777),
          [0o600, 0o600, 0o600, 0o600],
        );
        assert.include(
          first?.text ?? "",
          `kept on this machine at: screen.png (${pathOf(stored[0]!)}), notes.md (${pathOf(stored[1]!)}), photo.png (${pathOf(stored[2]!)})]`,
        );
        assert.deepStrictEqual(continuation?.attachments, last?.attachments);
        assert.deepStrictEqual(other.messages.at(-1)?.attachments, []);
      }),
    ),
);

it.live(
  "refuses attachments a local upload would refuse, or that the conversation does not name, and keeps none of a refused import",
  () =>
    withArrivals(({ arrivals, laptop, box }) =>
      Effect.gen(function* () {
        const { attachmentsDir } = yield* ServerConfig.ServerConfig;
        const kept = () =>
          NodeFS.existsSync(attachmentsDir) ? NodeFS.readdirSync(attachmentsDir) : [];
        const attempt = (
          branch: string,
          payload: { readonly history: Buffer; readonly bytes: Buffer },
          folder = box,
        ) =>
          Effect.gen(function* () {
            const { move, request } = yield* sent(arrivals, laptop, { branch, attached: payload });
            const reason = yield* refusal(
              arrivals.importThread({
                link: LINK,
                label: "fsearch",
                level: "auto-accept-edits",
                fenced: true,
                request,
                admit: Effect.succeed(admitted(folder)),
              }),
            );
            yield* arrivals.uploads.cancel({ link: LINK, handoffId: move });
            return { reason, kept: kept() };
          });
        const plain = NodePath.join(laptop, "..", "plain");
        NodeFS.mkdirSync(plain);
        const one = Buffer.from("x");
        const empty = (index: number) =>
          attachment(`blank-${index}.png`, `${index}`, "image", "image/png", 0);
        const tiny = (index: number) =>
          attachment(`tiny-${index}.txt`, `${index}`, "file", "text/plain", 1);

        const failing = yield* attempt("un/0a1b2c3d", attached, plain);
        const short = yield* attempt("un/4e5f6a7b", { ...attached, bytes: picture });
        const blank = yield* attempt("un/1c2d3e4f", {
          history: conversation([tiny(0), ...Array.from({ length: 4 }, (_, i) => empty(i + 1))]),
          bytes: one,
        });
        const tooMany = yield* attempt("un/5a6b7c8d", {
          history: conversation(
            Array.from({ length: 100 }, (_, i) => tiny(i)),
            [tiny(100)],
          ),
          bytes: Buffer.alloc(101, 1),
        });
        const tooBig = yield* attempt("un/9e0f1a2b", {
          history: conversation([attachment("huge.png", "1", "file", "image/png", 10 * MiB + 1)]),
          bytes: Buffer.alloc(10 * MiB + 1),
        });

        assert.include(failing.reason, "no longer in a Git repository");
        assert.strictEqual(
          short.reason,
          "The attachments sent are not the ones the conversation names.",
        );
        assert.strictEqual(
          blank.reason,
          "blank-1.png is 0 bytes; an image must be 1 byte to 10 MiB.",
        );
        assert.strictEqual(
          tooMany.reason,
          "A move carries at most 100 attachments, and this conversation names 101.",
        );
        assert.strictEqual(
          tooBig.reason,
          "huge.png is 10485761 bytes; an image must be 1 byte to 10 MiB.",
        );
        for (const each of [failing, short, blank, tooMany, tooBig]) {
          assert.deepStrictEqual(each.kept, []);
        }
      }),
    ),
);

it.live("an import whose request is cut off still lands with its attachments", () => {
  let holding: Deferred.Deferred<void> | undefined;
  const reached = Deferred.makeUnsafe<void>();
  return withArrivals(
    ({ arrivals, laptop, box }) =>
      Effect.gen(function* () {
        const { attachmentsDir } = yield* ServerConfig.ServerConfig;
        const { request } = yield* sent(arrivals, laptop, { branch: "un/6c7d8e9f", attached });
        holding = Deferred.makeUnsafe<void>();
        const importing = yield* Effect.forkChild(
          arrivals.importThread({
            link: LINK,
            label: "fsearch",
            level: "auto-accept-edits",
            fenced: true,
            request,
            admit: Effect.succeed(admitted(box)),
          }),
        );
        yield* Deferred.await(reached);
        const kept = NodeFS.readdirSync(attachmentsDir);
        const interrupting = yield* Effect.forkChild(Fiber.interrupt(importing));
        yield* Deferred.succeed(holding, undefined);
        yield* Fiber.join(interrupting);
        const landed = yield* arrivals.cancelImport({
          link: LINK,
          threadId: request.source.threadId,
          handoffId: request.source.handoffId,
        });
        assert.lengthOf(kept, 4);
        assert.deepStrictEqual(NodeFS.readdirSync(attachmentsDir), kept);
        assert.isTrue("arrived" in landed);
      }),
    {
      freeBytes: () =>
        holding === undefined
          ? plenty()
          : Deferred.succeed(reached, undefined).pipe(
              Effect.andThen(Deferred.await(holding)),
              Effect.as(1024 * 1024 * MiB),
            ),
    },
  );
});

it.live("a replay starts the continuation a restart cut off", () =>
  withArrivals(({ arrivals, laptop, box }) =>
    Effect.gen(function* () {
      const { move, request } = yield* sent(arrivals, laptop, { branch: "un/5e6f7a8b" });
      const imports = yield* ThreadImportService.ThreadImportService;
      const written = yield* imports.importThread({
        source: {
          environmentId: EnvironmentId.make(LINK),
          threadId: request.source.threadId,
          handoffId: move,
        },
        projectId: (yield* Effect.scoped(
          Effect.flatMap(ThreadWorkspaces.ThreadWorkspaces, (workspaces) =>
            workspaces.prepare({ folder: box, workspace: { type: "folder" } }),
          ),
        )).projectId,
        title: request.title,
        modelSelection,
        runtimeMode: "auto-accept-edits",
        interactionMode: "default",
        linkOrigin: {
          sessionId: TrimmedNonEmptyString.make(LINK),
          label: "fsearch",
          access: "auto-accept-edits",
        },
        messages: [],
      });
      const replayed = yield* arrivals.importThread({
        link: LINK,
        label: "fsearch",
        level: "auto-accept-edits",
        fenced: true,
        request,
        admit: Effect.die("an existing import is answered before anything is checked"),
      });
      assert.isNull(written.runId);
      assert.deepStrictEqual(
        { threadId: replayed.threadId, created: replayed.created },
        { threadId: written.threadId, created: false },
      );
      assert.isNotNull(replayed.runId);
    }),
  ),
);

it.live(
  "a cancel waits for the import in flight, and one before it refuses that import for good",
  () =>
    withArrivals(({ arrivals, laptop, box }) =>
      Effect.gen(function* () {
        const held = yield* sent(arrivals, laptop, { branch: "un/9c0d1e2f" });
        const gate = yield* Deferred.make<void>();
        const admitting = yield* Deferred.make<void>();
        const importing = yield* Effect.forkChild(
          arrivals.importThread({
            link: LINK,
            label: "fsearch",
            level: "auto-accept-edits",
            fenced: true,
            request: held.request,
            admit: Deferred.succeed(admitting, undefined).pipe(
              Effect.andThen(Deferred.await(gate)),
              Effect.as(admitted(box)),
            ),
          }),
        );
        yield* Deferred.await(admitting);
        const cancelling = yield* Effect.forkChild(
          arrivals.cancelImport({
            link: LINK,
            threadId: held.request.source.threadId,
            handoffId: held.move,
          }),
          { startImmediately: true },
        );
        const waited = cancelling.pollUnsafe() === undefined;
        yield* Deferred.succeed(gate, undefined);
        const imported = yield* Fiber.join(importing);
        const settled = yield* Fiber.join(cancelling);

        const early = yield* sent(arrivals, laptop, { branch: "un/3a4b5c6d" });
        const cancelled = yield* arrivals.cancelImport({
          link: LINK,
          threadId: early.request.source.threadId,
          handoffId: early.move,
        });
        const refused = yield* refusal(
          arrivals.importThread({
            link: LINK,
            label: "fsearch",
            level: "auto-accept-edits",
            fenced: true,
            request: early.request,
            admit: Effect.succeed(admitted(box)),
          }),
        );
        const unknown = yield* Effect.forEach(["a", "b", "c"], (suffix) =>
          arrivals.cancelImport({
            link: LINK,
            threadId: early.request.source.threadId,
            handoffId: `${early.move}-${suffix}`,
          }),
        );
        assert.isTrue(waited);
        assert.deepStrictEqual(settled, { arrived: imported.threadId });
        assert.deepStrictEqual(cancelled, { cancelled: true });
        assert.deepStrictEqual(unknown, [
          { cancelled: true },
          { cancelled: true },
          { cancelled: true },
        ]);
        assert.lengthOf(NodeFS.readdirSync(NodePath.join(laptop, "..", "handoff", "cancelled")), 1);
        assert.strictEqual(refused, "This move was cancelled on fsearch, so nothing was imported.");
      }),
    ),
);

it.live("a fenced move keeps only a un/<hex> branch this checkout lacks", () =>
  withArrivals(({ arrivals, laptop, box }) =>
    Effect.gen(function* () {
      const threads = yield* ThreadManagementService.ThreadManagementService;
      const land = (branch: string, fenced: boolean) =>
        Effect.gen(function* () {
          const { request } = yield* sent(arrivals, laptop, { branch });
          const arrived = yield* arrivals.importThread({
            link: LINK,
            label: "fsearch",
            level: fenced ? "auto-accept-edits" : "full-access",
            fenced,
            request,
            admit: Effect.succeed(admitted(box)),
          });
          return (yield* threads.getThreadShell(arrived.threadId))?.branch ?? null;
        });
      const free = yield* land("un/0a1b2c3d", true);
      const taken = yield* land("un/0a1b2c3d", true);
      const named = yield* land("feature/faster", true);
      const unfenced = yield* land("feature/kept", false);
      assert.strictEqual(free, "un/0a1b2c3d");
      assert.match(taken ?? "", /^un\/[0-9a-f]{8}$/);
      assert.notStrictEqual(taken, "un/0a1b2c3d");
      assert.match(named ?? "", /^un\/[0-9a-f]{8}$/);
      assert.strictEqual(unfenced, "feature/kept");
      assert.strictEqual(
        yield* sh(box, ["rev-parse", "--verify", "--quiet", "refs/heads/feature/faster"]),
        "",
      );
    }),
  ),
);

it.live("finds a checkout by the public host its remote names when Git fetches it elsewhere", () =>
  withArrivals(({ arrivals, box }) =>
    Effect.gen(function* () {
      const remote = "https://github.com/donnes/monodrive.git";
      yield* sh(box, ["remote", "set-url", "origin", remote]);
      yield* sh(box, ["config", `url.${NodePath.join(box, "..", "origin.git")}.insteadOf`, remote]);
      const found = yield* arrivals.targets({
        repository: "github.com/donnes/monodrive",
        folderInRepository: "",
        folders: [box],
        allow: (folder) => Effect.succeed(folder),
      });
      assert.deepStrictEqual(
        found.map((target) => target.folder),
        [box],
      );
    }),
  ),
);
