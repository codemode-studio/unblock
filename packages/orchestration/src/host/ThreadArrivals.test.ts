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

import { resolveAttachmentPath } from "../attachmentStore.ts";
import * as ServerConfig from "../config.ts";
import { CodexProviderCapabilitiesV2 } from "../orchestration-v2/Adapters/CodexAdapterV2.ts";
import * as ThreadImportService from "../orchestration-v2/ThreadImportService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as HandoffGit from "../peer/handoff/HandoffGit.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as OrchestrationRuntime from "./OrchestrationRuntime.ts";
import * as ScriptedProvider from "./testing/ScriptedProvider.ts";
import { unservedMcp } from "./testing/unservedMcp.ts";
import * as ThreadArrivals from "./ThreadArrivals.ts";
import * as ThreadWorkspaces from "./ThreadWorkspaces.ts";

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
) =>
  Effect.scoped(
    Effect.gen(function* () {
      const root = yield* scratchFolder("arrivals-import-");
      const provider = yield* ScriptedProvider.make({
        instanceId,
        driver: ProviderDriverKind.make("scripted"),
        capabilities: CodexProviderCapabilitiesV2,
      });
      const layer = OrchestrationRuntime.layer({
        baseDir: NodePath.join(root, "base"),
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
          freeBytes: plenty,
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

const picture = Buffer.from("not really a png, but bytes all the same");
const notes = Buffer.from("search ranks by name first\n");
const attached = {
  history: Buffer.from(
    JSON.stringify([
      {
        role: "user",
        text: "Here is what it looks like.",
        createdAt: "2026-12-01T10:00:00.000Z",
        attachments: [
          {
            type: "image",
            id: "thread-on-fsearch-00000000-0000-4000-8000-000000000001",
            name: "screen.png",
            mimeType: "image/png",
            sizeBytes: picture.length,
          },
          {
            type: "file",
            id: "thread-on-fsearch-00000000-0000-4000-8000-000000000002-md",
            name: "notes.md",
            mimeType: "text/markdown",
            sizeBytes: notes.length,
          },
        ],
      },
      { role: "assistant", text: "Looking.", createdAt: "2026-12-01T10:00:01.000Z" },
    ]),
  ),
  bytes: Buffer.concat([picture, notes]),
};

it.live(
  "keeps the attachments sent as the arrived thread's, where its history and continuation point, and none of a refused import",
  () =>
    withArrivals(({ arrivals, laptop, box }) =>
      Effect.gen(function* () {
        const threads = yield* ThreadManagementService.ThreadManagementService;
        const { attachmentsDir } = yield* ServerConfig.ServerConfig;
        const arrival = (request: ThreadArrivals.Arrival["request"], folder = box) => ({
          link: LINK,
          label: "fsearch",
          level: "auto-accept-edits" as const,
          fenced: true,
          request,
          admit: Effect.succeed(admitted(folder)),
        });
        const kept = () =>
          NodeFS.existsSync(attachmentsDir) ? NodeFS.readdirSync(attachmentsDir) : [];

        const plain = NodePath.join(laptop, "..", "plain");
        NodeFS.mkdirSync(plain);
        const failing = yield* sent(arrivals, laptop, { branch: "un/0a1b2c3d", attached });
        const failed = yield* refusal(arrivals.importThread(arrival(failing.request, plain)));
        const afterFailure = kept();
        yield* arrivals.uploads.cancel({ link: LINK, handoffId: failing.move });

        const short = yield* sent(arrivals, laptop, {
          branch: "un/4e5f6a7b",
          attached: { ...attached, bytes: picture },
        });
        const mismatched = yield* refusal(arrivals.importThread(arrival(short.request)));
        yield* arrivals.uploads.cancel({ link: LINK, handoffId: short.move });

        const { request } = yield* sent(arrivals, laptop, { branch: "un/8c9d0e1f", attached });
        const imported = yield* arrivals.importThread(arrival(request));
        const { messages } = yield* threads.getThreadRecords(imported.threadId, ["messages"]);
        const first = messages.find((message) => message.text === "Here is what it looks like.");
        const continuation = messages.at(-1);
        const bytesOf = (attachment: (typeof messages)[number]["attachments"][number]) =>
          NodeFS.readFileSync(resolveAttachmentPath({ attachmentsDir, attachment }) ?? "");

        assert.include(failed, "no longer in a Git repository");
        assert.deepStrictEqual(afterFailure, []);
        assert.strictEqual(
          mismatched,
          "The attachments sent are not the ones the conversation names.",
        );
        assert.deepStrictEqual(
          first?.attachments.map((attachment) => attachment.name),
          ["screen.png", "notes.md"],
        );
        assert.isFalse(
          first?.attachments.some((attachment) => attachment.id.startsWith("thread-on-fsearch")),
        );
        assert.deepStrictEqual(first?.attachments.map(bytesOf), [picture, notes]);
        assert.deepStrictEqual(continuation?.attachments, first?.attachments);
        assert.lengthOf(kept(), 2);
      }),
    ),
);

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
        );
        yield* Effect.yieldNow;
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
