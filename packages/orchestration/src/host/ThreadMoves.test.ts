import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import {
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
} from "@unblock/orchestration-contracts";
import { assert, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Scope from "effect/Scope";
import * as TestClock from "effect/testing/TestClock";

import * as ThreadMoves from "./ThreadMoves.ts";

const SCRATCH = NodeURL.fileURLToPath(new URL("../../../../.scratch/tmp/", import.meta.url));
const BOT_BOX = "ed25519:bot-box";
const VOREA = "ed25519:vorea";
const READER = "ed25519:reader";
const REPOSITORY = "example.invalid/donnes/monodrive";
const PROJECT = "project:/home/box/monodrive";

type Method =
  | "targets"
  | "uploadBegin"
  | "uploadChunk"
  | "uploadFinish"
  | "uploadCancel"
  | "importThread"
  | "importCancel";

/** How one call to the other machine ends: it runs and answers, or not. */
type Outcome =
  | "ok"
  | "lost"
  | "unknown"
  | "notSent"
  | "unreachable"
  | "hang"
  | { readonly refuse: string };

interface Upload {
  readonly handoffId: string;
  readonly kind: ThreadMoves.UploadKind;
  readonly size: number;
  readonly sha256: string;
  readonly chunks: Map<number, Buffer>;
  finished: boolean;
}

/** One linked machine as the move sees it: uploads, imports and cancelled moves, kept in memory. */
class There {
  readonly script = new Map<Method, Array<Outcome>>();
  readonly calls: Array<Method> = [];
  readonly uploads = new Map<string, Upload>();
  readonly imports = new Map<string, ThreadId>();
  readonly cancelled = new Set<string>();
  readonly hanging = new Map<Method, Deferred.Deferred<void>>();
  chunksOpen = 0;
  mostChunksOpen = 0;

  readonly machine: string;

  constructor(machine: string) {
    this.machine = machine;
  }

  expect(method: Method, ...outcomes: Array<Outcome>) {
    this.script.set(method, [...(this.script.get(method) ?? []), ...outcomes]);
    return this;
  }

  /** Completes once a call to `method` hangs. */
  hung(method: Method) {
    const found = this.hanging.get(method);
    if (found !== undefined) return found;
    const made = Deferred.makeUnsafe<void>();
    this.hanging.set(method, made);
    return made;
  }

  readonly counted: Array<{
    readonly method: Method;
    readonly count: number;
    readonly done: Deferred.Deferred<void>;
  }> = [];

  /** Completes once `method` was called `count` times. */
  calledTimes(method: Method, count: number) {
    const done = Deferred.makeUnsafe<void>();
    this.counted.push({ method, count, done });
    this.notice();
    return Deferred.await(done);
  }

  notice() {
    for (const each of this.counted) {
      if (this.calls.filter((call) => call === each.method).length >= each.count) {
        Deferred.doneUnsafe(each.done, Effect.void);
      }
    }
  }

  call<A>(method: Method, run: () => A): Effect.Effect<A, ThreadMoves.CallError> {
    return Effect.gen({ self: this }, function* () {
      this.calls.push(method);
      this.notice();
      const outcome = this.script.get(method)?.shift() ?? "ok";
      if (outcome === "notSent") {
        return yield* new ThreadMoves.NotSent({ reason: "unpaired", transient: false });
      }
      if (outcome === "unreachable") {
        return yield* new ThreadMoves.NotSent({ reason: "unreachable", transient: true });
      }
      if (outcome === "unknown") return yield* new ThreadMoves.Unknown({ reason: "no answer" });
      if (outcome === "hang") {
        Deferred.doneUnsafe(this.hung(method), Effect.void);
        return yield* Effect.never;
      }
      if (typeof outcome === "object")
        return yield* new ThreadMoves.Refused({ reason: outcome.refuse });
      const answer = yield* Effect.try({
        try: run,
        catch: (error) =>
          new ThreadMoves.Refused({
            reason: error instanceof Error ? error.message : String(error),
          }),
      });
      if (outcome === "lost") return yield* new ThreadMoves.Unknown({ reason: "lost" });
      return answer;
    });
  }

  stateOf(uploadId: string) {
    const upload = this.uploads.get(uploadId)!;
    const count = Math.ceil(upload.size / ThreadMoves.CHUNK_BYTES);
    return {
      uploadId,
      missing: Array.from({ length: count }, (_, index) => index).filter(
        (index) => !upload.chunks.has(index),
      ),
      finished: upload.finished,
    };
  }

  importedId = (threadId: string, handoffId: string) =>
    ThreadId.make(`thread:import:${threadId.length}-${handoffId}`);

  bytesOf(handoffId: string, kind: ThreadMoves.UploadKind) {
    const upload = [...this.uploads.values()].find(
      (each) => each.handoffId === handoffId && each.kind === kind,
    );
    return upload === undefined
      ? undefined
      : Buffer.concat([...upload.chunks].toSorted(([a], [b]) => a - b).map(([, bytes]) => bytes));
  }

  destination(): Omit<ThreadMoves.Destination, "links"> {
    return {
      targets: () =>
        this.call("targets", () => ({
          targets: [
            {
              projectId: ProjectId.make(PROJECT),
              folder: "/home/box/monodrive",
              title: "monodrive",
            },
          ],
          agent: { available: true, modelListed: true },
        })),
      uploadBegin: (_, input) =>
        this.call("uploadBegin", () => {
          const same = [...this.uploads].find(
            ([, upload]) => upload.handoffId === input.handoffId && upload.kind === input.kind,
          );
          if (same !== undefined && same[1].sha256 === input.sha256) return this.stateOf(same[0]);
          const uploadId = NodeCrypto.randomBytes(16).toString("hex");
          this.uploads.set(uploadId, { ...input, chunks: new Map(), finished: false });
          return this.stateOf(uploadId);
        }),
      uploadChunk: (_, input) =>
        Effect.gen({ self: this }, function* () {
          this.chunksOpen += 1;
          this.mostChunksOpen = Math.max(this.mostChunksOpen, this.chunksOpen);
          yield* Effect.yieldNow;
          return yield* this.call("uploadChunk", () => {
            const upload = this.uploads.get(input.uploadId);
            if (upload === undefined) throw new Error(`There is no upload ${input.uploadId}.`);
            upload.chunks.set(input.index, Buffer.from(input.data, "base64"));
            return { missing: this.stateOf(input.uploadId).missing.length };
          });
        }).pipe(Effect.ensuring(Effect.sync(() => (this.chunksOpen -= 1)))),
      uploadFinish: (_, input) =>
        this.call("uploadFinish", () => {
          const upload = this.uploads.get(input.uploadId);
          if (upload === undefined) throw new Error(`There is no upload ${input.uploadId}.`);
          const bytes = this.bytesOf(upload.handoffId, upload.kind)!;
          if (bytes.length === upload.size) {
            upload.finished =
              NodeCrypto.createHash("sha256").update(bytes).digest("hex") === upload.sha256;
          }
          return this.stateOf(input.uploadId);
        }),
      uploadCancel: (_, input) =>
        this.call("uploadCancel", () => {
          for (const [uploadId, upload] of this.uploads) {
            if (upload.handoffId === input.handoffId) this.uploads.delete(uploadId);
          }
          return {};
        }),
      importThread: (_, input) =>
        this.call("importThread", () => {
          const key = input.source.handoffId;
          const existing = this.imports.get(key);
          if (existing !== undefined) return answer(existing, false);
          if (this.cancelled.has(key)) throw new Error("This move was cancelled on fsearch.");
          for (const uploadId of [input.bundle.uploadId, input.history.uploadId]) {
            if (this.uploads.get(uploadId)?.finished !== true) {
              throw new Error(`There is no upload ${uploadId} from this machine. Begin it again.`);
            }
          }
          const threadId = this.importedId(input.source.threadId, key);
          this.imports.set(key, threadId);
          return answer(threadId, true);
        }),
      importCancel: (_, input) =>
        this.call("importCancel", () => {
          const existing = this.imports.get(input.handoffId);
          if (existing !== undefined) return { arrived: existing };
          this.cancelled.add(input.handoffId);
          return { cancelled: true as const };
        }),
    };
  }
}

/** This machine's threads, their handoffs and what was done to them, in order. */
class Here {
  readonly handoffs = new Map<ThreadId, ThreadMoves.Handoff | null>();
  readonly busy = new Map<ThreadId, string>();
  readonly fenced = new Set<ThreadId>();
  readonly children = new Map<ThreadId, ReadonlyArray<ThreadId>>();
  readonly log: Array<string> = [];
  readonly packs: Array<string> = [];
  readonly bundles = new Map<ThreadId, Buffer>();
  readonly packing = new Map<ThreadId, Deferred.Deferred<void>>();
  readonly waiters: Array<{
    readonly threadId: ThreadId;
    readonly matches: (handoff: ThreadMoves.Handoff | null) => boolean;
    readonly done: Deferred.Deferred<ThreadMoves.Handoff | null>;
  }> = [];

  readonly theres: ReadonlyMap<string, There>;

  constructor(theres: ReadonlyMap<string, There>) {
    this.theres = theres;
  }

  thread(name: string, bundleBytes = ThreadMoves.CHUNK_BYTES * 2 + 1234) {
    const threadId = ThreadId.make(`thread:${name}`);
    this.handoffs.set(threadId, null);
    this.bundles.set(threadId, NodeCrypto.randomBytes(bundleBytes));
    return threadId;
  }

  /** Completes when the thread's handoff matches, now or after a change. */
  when(threadId: ThreadId, matches: (handoff: ThreadMoves.Handoff | null) => boolean) {
    const done = Deferred.makeUnsafe<ThreadMoves.Handoff | null>();
    const now = this.handoffs.get(threadId) ?? null;
    if (matches(now)) Deferred.doneUnsafe(done, Effect.succeed(now));
    else this.waiters.push({ threadId, matches, done });
    return Deferred.await(done);
  }

  readonly threads: ThreadMoves.Threads = {
    subject: (threadId) =>
      Effect.sync(() => ({
        handoff: this.handoffs.get(threadId) ?? null,
        fenced: this.fenced.has(threadId),
        busy: this.busy.get(threadId) ?? null,
        title: "Make search faster",
        modelSelection: { instanceId: ProviderInstanceId.make("claude"), model: "opus" },
        runtimeMode: "auto" as const,
        interactionMode: "default" as const,
        group: null,
      })),
    handoff: (threadId) =>
      this.handoffs.has(threadId)
        ? Effect.sync(() => this.handoffs.get(threadId) ?? null)
        : Effect.fail(new ThreadMoves.MoveRefused({ reason: `There is no thread ${threadId}.` })),
    update: ({ threadId, expected, next, step }) =>
      Effect.suspend(() => {
        const current = this.handoffs.get(threadId) ?? null;
        if ((current?.state ?? null) !== expected) {
          return Effect.fail(new ThreadMoves.MoveRefused({ reason: "not as expected" }));
        }
        this.handoffs.set(threadId, next);
        this.log.push(`${threadId}:${step}`);
        for (const waiter of this.waiters.filter((each) => each.threadId === threadId)) {
          if (waiter.matches(next)) {
            this.waiters.splice(this.waiters.indexOf(waiter), 1);
            Deferred.doneUnsafe(waiter.done, Effect.succeed(next));
          }
        }
        return Effect.void;
      }),
    departing: Effect.sync(() =>
      [...this.handoffs].flatMap(([threadId, handoff]) =>
        handoff?.state === "departing" ? [threadId] : [],
      ),
    ),
    family: (threadId) => Effect.succeed([threadId, ...(this.children.get(threadId) ?? [])]),
    place: () =>
      Effect.succeed({
        cwd: "/home/fsearch/monodrive",
        repository: REPOSITORY,
        folderInRepository: "",
        name: "monodrive",
      }),
    disclose: () =>
      Effect.succeed({ commits: 2, staged: 1, unstaged: 1, untracked: 1, ignoredTracked: 0 }),
    conversation: () =>
      Effect.succeed({
        messages: [
          { role: "user", text: "Make search faster.", createdAt: "2026-12-01T10:00:00.000Z" },
        ],
        cut: false,
      }),
    pack: ({ handoffId, folder }) =>
      Effect.gen({ self: this }, function* () {
        const threadId = [...this.handoffs].find(
          ([, handoff]) => handoff?.handoffId === handoffId,
        )![0];
        this.packs.push(handoffId);
        const gate = this.packing.get(threadId);
        if (gate !== undefined) {
          this.packing.delete(threadId);
          Deferred.doneUnsafe(gate, Effect.void);
          return yield* Effect.never;
        }
        NodeFS.writeFileSync(
          NodePath.join(folder, `${handoffId}.bundle`),
          this.bundles.get(threadId)!,
        );
        return {
          file: `${handoffId}.bundle`,
          branch: "un/3f2a",
          tip: "a".repeat(40),
          snapshot: "b".repeat(40),
          lfs: false,
        };
      }),
  };

  destination(): ThreadMoves.Destination {
    const on = (machine: string) => this.theres.get(machine)!.destination();
    return {
      links: Effect.succeed([
        { name: "bot-box", machine: BOT_BOX, label: "bot-box", level: "auto-accept-edits" },
        { name: "vorea", machine: VOREA, label: "vorea", level: "full-access" },
        { name: "reader", machine: READER, label: "reader", level: "read-only" },
      ]),
      targets: (machine, input) => on(machine).targets(machine, input),
      uploadBegin: (machine, input) => on(machine).uploadBegin(machine, input),
      uploadChunk: (machine, input) => on(machine).uploadChunk(machine, input),
      uploadFinish: (machine, input) => on(machine).uploadFinish(machine, input),
      uploadCancel: (machine, input) => on(machine).uploadCancel(machine, input),
      importThread: (machine, input) => on(machine).importThread(machine, input),
      importCancel: (machine, input) => on(machine).importCancel(machine, input),
    };
  }
}

const answer = (threadId: ThreadId, created: boolean) => ({ threadId, created, runId: null });

const scratchFolder = Effect.acquireRelease(
  Effect.sync(() => {
    NodeFS.mkdirSync(SCRATCH, { recursive: true });
    return NodeFS.realpathSync(NodeFS.mkdtempSync(NodePath.join(SCRATCH, "moves-")));
  }),
  (folder) => Effect.sync(() => NodeFS.rmSync(folder, { recursive: true, force: true })),
);

/** This machine with bot-box and vorea linked, and a way to run its kernel and restart it. */
const world = Effect.gen(function* () {
  const folder = yield* scratchFolder;
  const theres = new Map([BOT_BOX, VOREA, READER].map((machine) => [machine, new There(machine)]));
  const here = new Here(theres);
  /** Starts the kernel's moves; closing the scope it returns stops them, as a restart does. */
  const boot = Effect.gen(function* () {
    const scope = yield* Scope.make();
    const moves = yield* ThreadMoves.make({
      threads: here.threads,
      destination: here.destination(),
      outbox: ThreadMoves.diskOutbox(folder),
      environmentId: EnvironmentId.make("environment:fsearch"),
    }).pipe(Scope.provide(scope));
    return { moves, stop: Scope.close(scope, Exit.void) };
  });
  return {
    here,
    botBox: theres.get(BOT_BOX)!,
    vorea: theres.get(VOREA)!,
    boot,
    kept: (handoffId: string) => NodeFS.existsSync(NodePath.join(folder, handoffId)),
  };
});

const handoffOf = (here: Here, threadId: ThreadId) => here.handoffs.get(threadId) ?? null;
const isState = (state: string) => (handoff: ThreadMoves.Handoff | null) =>
  handoff?.state === state;
const confirming = (handoff: ThreadMoves.Handoff | null) =>
  handoff?.state === "departing" && handoff.confirmingImport === true;

const refusal = <A>(effect: Effect.Effect<A, ThreadMoves.MoveRefused>) =>
  Effect.map(Effect.flip(effect), (error) => error.reason);

it.effect("moves a thread: packs once, uploads, confirms before importing, then departs", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { here, botBox, boot, kept } = yield* world;
      const { moves } = yield* boot;
      const threadId = here.thread("search");
      const { handoffId, sends } = yield* moves.start({ threadId, machine: "bot-box" });
      const departed = yield* moves.settled(threadId, handoffId, 300);
      assert.deepStrictEqual(departed, {
        state: "departed",
        handoffId,
        environmentId: EnvironmentId.make(BOT_BOX),
        label: "bot-box",
        threadId: botBox.importedId(threadId, handoffId),
      });
      assert.deepStrictEqual(here.log, [
        `${threadId}:departing`,
        `${threadId}:confirming-import`,
        `${threadId}:departed`,
      ]);
      const confirmedAt = botBox.calls.indexOf("importThread");
      assert.isTrue(confirmedAt > botBox.calls.lastIndexOf("uploadFinish"));
      assert.isTrue(botBox.bytesOf(handoffId, "bundle")!.equals(here.bundles.get(threadId)!));
      assert.deepStrictEqual(JSON.parse(botBox.bytesOf(handoffId, "history")!.toString()), [
        { role: "user", text: "Make search faster.", createdAt: "2026-12-01T10:00:00.000Z" },
      ]);
      assert.deepStrictEqual(here.packs, [handoffId]);
      assert.isFalse(kept(handoffId));
      assert.include(sends, "2 commits no remote has");
      assert.include(sends, "bot-box's owner can read all of it");
    }),
  ),
);

it.effect("persists confirmingImport before the import is written", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { here, botBox, boot } = yield* world;
      const { moves } = yield* boot;
      const threadId = here.thread("search");
      botBox.expect("importThread", "hang");
      yield* moves.start({ threadId, machine: "bot-box" });
      yield* Deferred.await(botBox.hung("importThread"));
      assert.isTrue(confirming(handoffOf(here, threadId)));
      const handoff = handoffOf(here, threadId);
      assert.isTrue(handoff?.state === "departing" && handoff.sentBundle !== undefined);
    }),
  ),
);

it.effect("refuses before anything is packed: fenced, read-only link, busy, already moving", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { here, botBox, boot } = yield* world;
      const { moves } = yield* boot;
      const fencedThread = here.thread("fenced");
      here.fenced.add(fencedThread);
      const busyThread = here.thread("busy");
      here.busy.set(busyThread, "The thread is running a turn. Stop it, then move it.");
      const plain = here.thread("plain");
      const reasons = [
        yield* refusal(moves.start({ threadId: fencedThread, machine: "bot-box" })),
        yield* refusal(moves.start({ threadId: plain, machine: "reader" })),
        yield* refusal(moves.start({ threadId: busyThread, machine: "bot-box" })),
        yield* refusal(moves.start({ threadId: plain, machine: "nowhere" })),
      ];
      assert.deepStrictEqual(reasons, [
        ThreadMoves.STILL_FENCED,
        "reader's link is read-only there, so nothing can be moved over it.",
        "The thread is running a turn. Stop it, then move it.",
        "No machine named nowhere is linked here. Linking needs a person: run `un link <its address>` here, with a code from `un pair --link` there.",
      ]);
      assert.deepStrictEqual(here.packs, []);
      assert.deepStrictEqual(botBox.calls, []);
      botBox.expect("importThread", "hang");
      yield* moves.start({ threadId: plain, machine: "bot-box" });
      assert.strictEqual(
        yield* refusal(moves.start({ threadId: plain, machine: "bot-box" })),
        "This thread's move is already departing.",
      );
    }),
  ),
);

it.effect("fails and releases on a failure before the import, and cancels the uploads there", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { here, botBox, boot, kept } = yield* world;
      const { moves } = yield* boot;
      const refusedBegin = here.thread("begin");
      const full = { refuse: "This machine doesn't have the space free to take the upload." };
      botBox.expect("uploadBegin", full, full);
      const first = yield* moves.start({ threadId: refusedBegin, machine: "bot-box" });
      const failed = yield* moves.settled(refusedBegin, first.handoffId, 300);
      assert.strictEqual(
        failed?.state === "failed" && failed.lastError,
        "This machine doesn't have the space free to take the upload.",
      );
      assert.isFalse(kept(first.handoffId));

      const unreachable = here.thread("unreachable");
      botBox.expect("uploadBegin", "unreachable", "unreachable", "unreachable", "unreachable");
      const begins = botBox.calls.filter((call) => call === "uploadBegin").length;
      yield* moves.start({ threadId: unreachable, machine: "bot-box" });
      for (const [index, delay] of (["1 second", "4 seconds", "16 seconds"] as const).entries()) {
        yield* botBox.calledTimes("uploadBegin", begins + index + 1);
        yield* TestClock.adjust(delay);
      }
      const stopped = yield* here.when(unreachable, isState("failed"));
      assert.match(
        stopped?.state === "failed" ? stopped.lastError : "",
        /stopped answering mid-upload/,
      );
      assert.isTrue(botBox.calls.includes("uploadCancel"));

      const refusedImport = here.thread("import");
      botBox.expect("importThread", { refuse: "bot-box doesn't offer this thread's agent." });
      yield* moves.start({ threadId: refusedImport, machine: "bot-box" });
      const definite = yield* here.when(refusedImport, isState("failed"));
      assert.strictEqual(
        definite?.state === "failed" && definite.lastError,
        "bot-box doesn't offer this thread's agent.",
      );
    }),
  ),
);

it.effect("asks again after a lost reply, and B holds one thread", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { here, botBox, boot } = yield* world;
      const { moves } = yield* boot;
      const threadId = here.thread("search");
      botBox.expect("importThread", "lost", "lost");
      const { handoffId } = yield* moves.start({ threadId, machine: "bot-box" });
      const settled = yield* moves.settled(threadId, handoffId, 300);
      assert.isTrue(confirming(settled));
      yield* TestClock.adjust("30 seconds");
      const departed = yield* here.when(threadId, isState("departed"));
      assert.strictEqual(
        departed?.state === "departed" && departed.threadId,
        botBox.importedId(threadId, handoffId),
      );
      assert.strictEqual(botBox.imports.size, 1);
      assert.strictEqual(botBox.calls.filter((call) => call === "importThread").length, 3);
    }),
  ),
);

it.effect("a refusal after a lost reply releases only once B says it cancelled the move", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { here, botBox, boot } = yield* world;
      const { moves } = yield* boot;
      const threadId = here.thread("search");
      const running = { refuse: "8 threads started through fsearch's link are running." };
      botBox
        .expect("importThread", "unknown", running, running)
        .expect("importCancel", "unreachable");
      const { handoffId } = yield* moves.start({ threadId, machine: "bot-box" });
      yield* moves.settled(threadId, handoffId, 300);
      assert.isTrue(botBox.calls.includes("importCancel"));
      assert.isTrue(confirming(handoffOf(here, threadId)));
      yield* TestClock.adjust("30 seconds");
      const failed = yield* here.when(threadId, isState("failed"));
      assert.strictEqual(
        failed?.state === "failed" && failed.lastError,
        "8 threads started through fsearch's link are running.",
      );
      assert.isTrue(botBox.cancelled.has(handoffId));
      assert.strictEqual(botBox.imports.size, 0);
    }),
  ),
);

it.effect("re-uploads from the kept files when the uploads there expired, once", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { here, botBox, boot } = yield* world;
      const { moves } = yield* boot;
      const threadId = here.thread("search");
      botBox.expect("importThread", "unknown", "unknown");
      const { handoffId } = yield* moves.start({ threadId, machine: "bot-box" });
      yield* moves.settled(threadId, handoffId, 300);
      assert.isTrue(confirming(handoffOf(here, threadId)));
      botBox.uploads.clear();
      const beginsBefore = botBox.calls.filter((call) => call === "uploadBegin").length;
      yield* TestClock.adjust("30 seconds");
      const departed = yield* here.when(threadId, isState("departed"));
      assert.strictEqual(departed?.state, "departed");
      assert.deepStrictEqual(here.packs, [handoffId]);
      assert.strictEqual(
        botBox.calls.filter((call) => call === "uploadBegin").length,
        beginsBefore + 2,
      );
    }),
  ),
);

it.effect(
  "a restart resumes a move from what it persisted, never packing twice once recorded",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { here, botBox, boot } = yield* world;

        const whilePacking = here.thread("packing");
        const gate = Deferred.makeUnsafe<void>();
        here.packing.set(whilePacking, gate);
        const first = yield* boot;
        const packing = yield* first.moves.start({ threadId: whilePacking, machine: "bot-box" });
        yield* Deferred.await(gate);
        yield* first.stop;

        const second = yield* boot;
        yield* here.when(whilePacking, isState("departed"));
        assert.deepStrictEqual(here.packs, [packing.handoffId, packing.handoffId]);

        const whileUploading = here.thread("uploading");
        botBox.expect("uploadChunk", "ok", "hang");
        const uploading = yield* second.moves.start({
          threadId: whileUploading,
          machine: "bot-box",
        });
        yield* Deferred.await(botBox.hung("uploadChunk"));
        yield* second.stop;
        const third = yield* boot;
        yield* here.when(whileUploading, isState("departed"));
        assert.strictEqual(here.packs.filter((id) => id === uploading.handoffId).length, 1);
        assert.isTrue(
          botBox.bytesOf(uploading.handoffId, "bundle")!.equals(here.bundles.get(whileUploading)!),
        );

        const whileImporting = here.thread("importing");
        botBox.expect("importThread", "hang");
        const importing = yield* third.moves.start({
          threadId: whileImporting,
          machine: "bot-box",
        });
        yield* Deferred.await(botBox.hung("importThread"));
        yield* third.stop;
        yield* boot;
        const departed = yield* here.when(whileImporting, isState("departed"));
        assert.strictEqual(
          departed?.state === "departed" && departed.threadId,
          botBox.importedId(whileImporting, importing.handoffId),
        );
        assert.strictEqual(here.packs.filter((id) => id === importing.handoffId).length, 1);
        assert.strictEqual(botBox.imports.size, 3);
      }),
    ),
);

it.effect("cancel releases before the import, asks B after it, and forces only when told", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { here, botBox, boot, kept } = yield* world;
      const { moves } = yield* boot;

      const uploading = here.thread("uploading");
      botBox.expect("uploadChunk", "hang");
      const sending = yield* moves.start({ threadId: uploading, machine: "bot-box" });
      yield* Deferred.await(botBox.hung("uploadChunk"));
      assert.deepStrictEqual(yield* moves.cancel({ threadId: uploading }), { outcome: "released" });
      assert.isNull(handoffOf(here, uploading));
      assert.isFalse(kept(sending.handoffId));
      botBox.hanging.delete("uploadChunk");

      const landed = here.thread("landed");
      botBox.expect("importThread", "lost", "hang");
      const arrived = yield* moves.start({ threadId: landed, machine: "bot-box" });
      yield* Deferred.await(botBox.hung("importThread"));
      botBox.hanging.delete("importThread");
      assert.deepStrictEqual(yield* moves.cancel({ threadId: landed }), {
        outcome: "departed",
        threadId: botBox.importedId(landed, arrived.handoffId),
      });

      const unanswered = here.thread("unanswered");
      botBox
        .expect("importThread", "hang", "hang")
        .expect("importCancel", "unreachable", "unreachable");
      yield* moves.start({ threadId: unanswered, machine: "bot-box" });
      yield* Deferred.await(botBox.hung("importThread"));
      botBox.hanging.delete("importThread");
      assert.match(
        yield* refusal(moves.cancel({ threadId: unanswered })),
        /bot-box isn't answering, so Unblock can't tell whether this thread arrived there/,
      );
      assert.isTrue(confirming(handoffOf(here, unanswered)));
      assert.deepStrictEqual(yield* moves.cancel({ threadId: unanswered, force: true }), {
        outcome: "released",
      });
      const forced = handoffOf(here, unanswered);
      assert.strictEqual(
        forced?.state === "failed" && forced.lastError,
        "Cancelled without word from bot-box; it may hold a copy.",
      );
      assert.deepStrictEqual(yield* moves.cancel({ threadId: unanswered }), {
        outcome: "dismissed",
      });
      assert.isNull(handoffOf(here, unanswered));

      botBox.hanging.delete("importThread");
      const cancelledThere = here.thread("cancelled-there");
      botBox.expect("importThread", "hang");
      const cancelled = yield* moves.start({ threadId: cancelledThere, machine: "bot-box" });
      yield* Deferred.await(botBox.hung("importThread"));
      assert.deepStrictEqual(yield* moves.cancel({ threadId: cancelledThere }), {
        outcome: "released",
      });
      assert.isTrue(botBox.cancelled.has(cancelled.handoffId));
      assert.isNull(handoffOf(here, cancelledThere));
    }),
  ),
);

it.effect("one stalled move holds up no other, and chunks stay at 4 in flight per link", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { here, botBox, vorea, boot } = yield* world;
      const { moves } = yield* boot;
      const stalled = here.thread("stalled");
      botBox.expect("uploadBegin", "hang");
      yield* moves.start({ threadId: stalled, machine: "bot-box" });
      yield* Deferred.await(botBox.hung("uploadBegin"));
      const big = ThreadMoves.CHUNK_BYTES * 12;
      const first = here.thread("first", big);
      const second = here.thread("second", big);
      yield* moves.start({ threadId: first, machine: "vorea" });
      yield* moves.start({ threadId: second, machine: "vorea" });
      yield* here.when(first, isState("departed"));
      yield* here.when(second, isState("departed"));
      assert.isTrue(vorea.mostChunksOpen <= ThreadMoves.CHUNKS_IN_FLIGHT_PER_LINK);
      assert.isTrue(vorea.mostChunksOpen > 1);
      assert.strictEqual(handoffOf(here, stalled)?.state, "departing");
    }),
  ),
);

it.effect("deleting or settling refuses a thread, or a parent of one, while it departs", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { here, botBox, boot } = yield* world;
      const { moves } = yield* boot;
      const parent = here.thread("parent");
      const child = here.thread("child");
      here.children.set(parent, [child]);
      botBox.expect("importThread", "hang");
      yield* moves.start({ threadId: child, machine: "bot-box" });
      let deleted = 0;
      const deletion = Effect.sync(() => (deleted += 1));
      assert.strictEqual(
        yield* refusal(moves.guard([child], deletion)),
        "This thread is moving to bot-box. Cancel the move first.",
      );
      assert.strictEqual(
        yield* refusal(moves.guard(yield* moves.family(parent), deletion)),
        `Thread ${child} is moving to bot-box. Cancel its move first.`,
      );
      yield* moves.guard([here.thread("other")], deletion);
      assert.strictEqual(deleted, 1);
    }),
  ),
);
