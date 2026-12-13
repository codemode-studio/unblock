/**
 * A tear model of `ThreadMoves` against two linked machines kept in memory: moves of two
 * threads to either machine, each machine answering, refusing, losing its answer, not taking
 * the call or holding it, an import that fails after making its thread, held calls released,
 * this machine's kernel restarting, cancels with and without force, and the clock moving, with
 * up to two actions overlapping. Every check reads what this machine recorded, what each other
 * machine holds and what each cancel answered.
 *
 * Run it with `vp run tear`; it needs Bun on PATH.
 */
import {
  ChatAttachmentId,
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
} from "@unblock/orchestration-contracts";
import * as NodeCrypto from "node:crypto";

import { EffectHostScheduler } from "@anomaly/tear/host/effect";
import { assert, type Choice, g, generated, host, test } from "@anomaly/tear/mbt";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";

import * as ThreadMoves from "../src/host/thread-moves.ts";

const MACHINES = ["ed25519:bot-box", "ed25519:vorea"] as const;
const NAMES = ["bot-box", "vorea"] as const;
const THREADS = [ThreadId.make("thread:search"), ThreadId.make("thread:sync")] as const;
const ATTACHED_BYTES = 99;
const MODES = ["answer", "refuse", "lose", "notSent", "hang", "failAfter"] as const;
type Mode = (typeof MODES)[number];
const FORCED = "Cancelled without word from";

type Act =
  | { readonly op: "start"; readonly thread: number; readonly machine: number }
  | { readonly op: "mode"; readonly machine: number; readonly mode: number }
  | { readonly op: "importMode"; readonly machine: number; readonly mode: number }
  | { readonly op: "release"; readonly machine: number }
  | { readonly op: "cancel"; readonly thread: number; readonly force: boolean }
  | { readonly op: "restart" }
  | { readonly op: "advance"; readonly ms: number };

const Reply = Schema.Struct({ op: Schema.Literal("done") });
type Reply = typeof Reply.Type;
const decodeReply = Schema.decodeUnknownSync(Reply);
const done: Reply = { op: "done" };

interface Upload {
  readonly handoffId: string;
  readonly kind: ThreadMoves.UploadKind;
  readonly size: number;
  readonly sha256: string;
  readonly chunks: Set<number>;
  finished: boolean;
}

interface Imported {
  readonly source: ThreadId;
  readonly threadId: ThreadId;
  /** It came with a finished upload of the attachments. */
  readonly attachments: boolean;
}

/** A linked machine: its uploads, the threads moves made there and the moves it refused for good. */
class There {
  mode: Mode = "answer";
  /** How imports end, apart from every other call. */
  importMode: Mode = "answer";
  readonly uploads = new Map<string, Upload>();
  readonly imports = new Map<string, Imported>();
  readonly cancelled = new Set<string>();
  /** Every digest a move's bundle was begun with, by handoff id. */
  readonly begun = new Map<string, Set<string>>();
  readonly held = new Set<Deferred.Deferred<void>>();
  readonly foreign: Array<string> = [];
  next = 0;

  readonly name: string;

  constructor(name: string) {
    this.name = name;
  }

  call<A>(run: () => A, importing = false): Effect.Effect<A, ThreadMoves.CallError> {
    return Effect.gen({ self: this }, function* () {
      yield* Effect.yieldNow;
      const mode = importing ? this.importMode : this.mode;
      const attempt = Effect.try({
        try: run,
        catch: (error) =>
          new ThreadMoves.Refused({ reason: error instanceof Error ? error.message : "refused" }),
      });
      switch (mode) {
        case "notSent":
          return yield* new ThreadMoves.NotSent({ reason: "unreachable", transient: true });
        case "refuse":
          return yield* new ThreadMoves.Refused({ reason: `${this.name} refused.` });
        case "lose":
          yield* attempt;
          return yield* new ThreadMoves.Unknown({ reason: "lost" });
        case "failAfter":
          yield* attempt;
          return yield* new ThreadMoves.Refused({ reason: `${this.name} failed after it ran.` });
        case "hang": {
          const gate = Deferred.makeUnsafe<void>();
          this.held.add(gate);
          yield* Deferred.await(gate);
          yield* attempt;
          return yield* new ThreadMoves.Unknown({ reason: "lost after a hold" });
        }
        case "answer":
          return yield* attempt;
      }
    });
  }

  release() {
    for (const gate of this.held) Deferred.doneUnsafe(gate, Effect.void);
    this.held.clear();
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

  destination(): Omit<ThreadMoves.Destination, "links"> {
    return {
      targets: () =>
        this.call(() => ({
          targets: [
            {
              projectId: ProjectId.make(`project:/home/${this.name}/monodrive`),
              folder: `/home/${this.name}/monodrive`,
              title: "monodrive",
            },
          ],
          agent: { available: true, modelListed: true },
        })),
      uploadBegin: (_, input) =>
        this.call(() => {
          if (input.kind === "bundle") {
            const digests = this.begun.get(input.handoffId) ?? new Set();
            this.begun.set(input.handoffId, digests.add(input.sha256));
          }
          for (const [uploadId, upload] of this.uploads) {
            if (upload.handoffId === input.handoffId && upload.kind === input.kind) {
              if (upload.sha256 === input.sha256) return this.stateOf(uploadId);
              this.uploads.delete(uploadId);
            }
          }
          const uploadId = `${this.name}-upload-${this.next++}`;
          this.uploads.set(uploadId, {
            handoffId: input.handoffId,
            kind: input.kind,
            size: input.size,
            sha256: input.sha256,
            chunks: new Set(),
            finished: false,
          });
          return this.stateOf(uploadId);
        }),
      uploadChunk: (_, input) =>
        this.call(() => {
          const upload = this.uploads.get(input.uploadId);
          if (upload === undefined) {
            if (!input.uploadId.startsWith(this.name)) this.foreign.push(input.uploadId);
            throw new Error(`There is no upload ${input.uploadId}. Begin it again.`);
          }
          upload.chunks.add(input.index);
          return { missing: this.stateOf(input.uploadId).missing.length };
        }),
      uploadFinish: (_, input) =>
        this.call(() => {
          const upload = this.uploads.get(input.uploadId);
          if (upload === undefined) throw new Error(`There is no upload ${input.uploadId}.`);
          upload.finished = this.stateOf(input.uploadId).missing.length === 0;
          return this.stateOf(input.uploadId);
        }),
      uploadCancel: (_, input) =>
        this.call(() => {
          for (const [uploadId, upload] of this.uploads) {
            if (upload.handoffId === input.handoffId) this.uploads.delete(uploadId);
          }
          return {};
        }),
      importThread: (_, input) =>
        this.call(() => {
          const key = input.source.handoffId;
          const existing = this.imports.get(key);
          if (existing !== undefined) {
            return { threadId: existing.threadId, created: false, runId: null };
          }
          if (this.cancelled.has(key)) throw new Error("This move was cancelled.");
          const used = [
            input.bundle.uploadId,
            input.history.uploadId,
            ...(input.attachments === undefined ? [] : [input.attachments.uploadId]),
          ];
          for (const uploadId of used) {
            if (this.uploads.get(uploadId)?.finished !== true) {
              throw new Error(`There is no upload ${uploadId}. Begin it again.`);
            }
          }
          const threadId = ThreadId.make(`thread:import:${this.name}-${this.next++}`);
          this.imports.set(key, {
            source: input.source.threadId,
            threadId,
            attachments: input.attachments !== undefined,
          });
          for (const uploadId of used) this.uploads.delete(uploadId);
          return { threadId, created: true, runId: null };
        }, true),
      importCancel: (_, input) =>
        this.call(() => {
          const existing = this.imports.get(input.handoffId);
          if (existing !== undefined) return { arrived: existing.threadId };
          this.cancelled.add(input.handoffId);
          for (const [uploadId, upload] of this.uploads) {
            if (upload.handoffId === input.handoffId) this.uploads.delete(uploadId);
          }
          return { cancelled: true as const };
        }),
    };
  }
}

interface Kept {
  readonly files: Map<string, Uint8Array>;
  state: ThreadMoves.Outgoing | null;
}

class MovesApp {
  readonly sched = new EffectHostScheduler({ autoAdvance: false });
  readonly theres = MACHINES.map((_, index) => new There(NAMES[index]!));
  readonly handoffs = new Map<ThreadId, ThreadMoves.Handoff | null>(
    THREADS.map((threadId) => [threadId, null]),
  );
  /** Every move each thread started, and the ones released by force. */
  readonly moves = new Map<string, ThreadId>();
  readonly forced = new Set<string>();
  readonly outbox = new Map<string, Kept>();
  /** The moves whose attachments were packed. */
  readonly gathered = new Set<string>();
  /** What each cancel answered, with the move it saw when it began. */
  readonly answers: Array<{
    readonly thread: number;
    readonly handoffId: string | undefined;
    readonly outcome: string;
    readonly arrived: ThreadId | undefined;
  }> = [];
  ids = 0;
  packs = 0;
  life!: { readonly scope: Scope.Closeable; readonly moves: ThreadMoves.ThreadMoves };

  readonly threads: ThreadMoves.Threads = {
    subject: (threadId) =>
      Effect.sync(() => ({
        handoff: this.handoffs.get(threadId) ?? null,
        fenced: false,
        busy: null,
        title: "Make search faster",
        modelSelection: { instanceId: ProviderInstanceId.make("claude"), model: "opus" },
        runtimeMode: "auto" as const,
        interactionMode: "default" as const,
        group: null,
      })),
    handoff: (threadId) => Effect.sync(() => this.handoffs.get(threadId) ?? null),
    update: ({ threadId, expected, next }) =>
      Effect.gen({ self: this }, function* () {
        yield* Effect.yieldNow;
        const current = this.handoffs.get(threadId) ?? null;
        if ((current?.state ?? null) !== expected) {
          return yield* new ThreadMoves.MoveRefused({ reason: "not as expected" });
        }
        this.handoffs.set(threadId, next);
        if (next !== null) this.moves.set(next.handoffId, threadId);
        if (next?.state === "failed" && next.lastError.startsWith(FORCED)) {
          this.forced.add(next.handoffId);
        }
      }),
    departing: Effect.sync(() =>
      [...this.handoffs].flatMap(([threadId, handoff]) =>
        handoff?.state === "departing" ? [threadId] : [],
      ),
    ),
    family: (threadId) => Effect.succeed([threadId]),
    place: () =>
      Effect.succeed({
        cwd: "/home/fsearch/monodrive",
        repository: "example.invalid/donnes/monodrive",
        url: "https://git.example.invalid/donnes/monodrive.git",
        folderInRepository: "",
        name: "monodrive",
      }),
    disclose: () =>
      Effect.succeed({
        commits: 1,
        base: null,
        remotes: 1,
        staged: 0,
        unstaged: 1,
        untracked: 0,
        ignoredTracked: 0,
      }),
    conversation: () =>
      Effect.succeed({
        messages: [
          {
            role: "user",
            text: "Faster.",
            createdAt: "2026-12-01T10:00:00.000Z",
            attachments: [
              {
                type: "image",
                id: ChatAttachmentId.make("thread-search-00000000-0000-4000-8000-000000000001-png"),
                name: "screen.png",
                mimeType: "image/png",
                sizeBytes: ATTACHED_BYTES,
              },
            ],
          },
        ],
        cut: false,
        files: [{ path: "screen.png", size: ATTACHED_BYTES }],
        resumesLastMessage: false,
      }),
    pack: ({ handoffId }) =>
      Effect.sync(() => {
        this.packs += 1;
        this.outbox
          .get(handoffId)
          ?.files.set(
            "bundle",
            new Uint8Array(ThreadMoves.CHUNK_BYTES + 7).fill((this.packs % 255) + 1),
          );
        return {
          file: "bundle",
          branch: "un/3f2a",
          tip: "a".repeat(40),
          snapshot: "b".repeat(40),
          lfs: false,
        };
      }),
  };

  readonly memory: ThreadMoves.Outbox = {
    fresh: (handoffId) =>
      Effect.sync(() => {
        this.outbox.set(handoffId, { files: new Map(), state: null });
        return handoffId;
      }),
    write: (handoffId, file, bytes) =>
      Effect.sync(() => void this.outbox.get(handoffId)?.files.set(file, bytes)),
    gather: (handoffId, file) =>
      Effect.sync(() => {
        this.gathered.add(handoffId);
        this.outbox.get(handoffId)?.files.set(file, new Uint8Array(ATTACHED_BYTES).fill(7));
      }),
    digest: (handoffId, file) =>
      Effect.sync(() => {
        const bytes = this.outbox.get(handoffId)?.files.get(file) ?? new Uint8Array();
        return {
          size: bytes.length,
          sha256: NodeCrypto.createHash("sha256").update(bytes).digest("hex"),
        };
      }),
    slice: (handoffId, file, start, end) =>
      Effect.sync(() =>
        (this.outbox.get(handoffId)?.files.get(file) ?? new Uint8Array()).slice(start, end),
      ),
    state: (handoffId) => Effect.sync(() => this.outbox.get(handoffId)?.state ?? null),
    save: (outgoing) =>
      Effect.sync(() => {
        const kept = this.outbox.get(outgoing.handoffId);
        if (kept !== undefined) kept.state = outgoing;
      }),
    remove: (handoffId) => Effect.sync(() => void this.outbox.delete(handoffId)),
    kept: Effect.sync(() => [...this.outbox.keys()]),
  };

  destination(): ThreadMoves.Destination {
    const on = (machine: string) =>
      this.theres[MACHINES.findIndex((each) => each === machine)]!.destination();
    return {
      links: Effect.succeed(
        MACHINES.map((machine, index) => ({
          name: NAMES[index]!,
          machine,
          label: NAMES[index]!,
          level: "auto-accept-edits" as const,
        })),
      ),
      targets: (machine, input) => on(machine).targets(machine, input),
      uploadBegin: (machine, input) => on(machine).uploadBegin(machine, input),
      uploadChunk: (machine, input) => on(machine).uploadChunk(machine, input),
      uploadFinish: (machine, input) => on(machine).uploadFinish(machine, input),
      uploadCancel: (machine, input) => on(machine).uploadCancel(machine, input),
      importThread: (machine, input) => on(machine).importThread(machine, input),
      importCancel: (machine, input) => on(machine).importCancel(machine, input),
    };
  }

  boot() {
    return Effect.gen({ self: this }, function* () {
      const scope = yield* Scope.make();
      const moves = yield* ThreadMoves.make({
        threads: this.threads,
        destination: this.destination(),
        outbox: this.memory,
        environmentId: EnvironmentId.make("environment:fsearch"),
        newId: () => `move${this.ids++}`,
      }).pipe(Scope.provide(scope));
      this.life = { scope, moves };
    });
  }

  async start() {
    await this.sched.run(this.boot());
    return this;
  }

  /** Runs `effect` in the kernel's life, replying once it has started. */
  background(effect: Effect.Effect<unknown, unknown>) {
    return this.sched.run(
      effect.pipe(Effect.ignore, Effect.forkIn(this.life.scope), Effect.as(done)),
    );
  }

  act(action: Act): Promise<Reply> {
    switch (action.op) {
      case "start":
        return this.background(
          this.life.moves.start({
            threadId: THREADS[action.thread]!,
            machine: NAMES[action.machine]!,
          }),
        );
      case "cancel": {
        const threadId = THREADS[action.thread]!;
        return this.background(
          Effect.suspend(() => {
            const handoffId = this.handoffs.get(threadId)?.handoffId;
            return this.life.moves.cancel({ threadId, force: action.force }).pipe(
              Effect.tap((answer) =>
                Effect.sync(() =>
                  this.answers.push({
                    thread: action.thread,
                    handoffId,
                    outcome: answer.outcome,
                    arrived: answer.outcome === "departed" ? answer.threadId : undefined,
                  }),
                ),
              ),
            );
          }),
        );
      }
      case "mode":
        return this.sched.run(
          Effect.sync(() => {
            this.theres[action.machine]!.mode = MODES[action.mode]!;
            return done;
          }),
        );
      case "importMode":
        return this.sched.run(
          Effect.sync(() => {
            this.theres[action.machine]!.importMode = MODES[action.mode]!;
            return done;
          }),
        );
      case "release":
        return this.sched.run(
          Effect.sync(() => {
            this.theres[action.machine]!.release();
            return done;
          }),
        );
      case "restart":
        return this.sched.run(
          Effect.gen({ self: this }, function* () {
            yield* Scope.close(this.life.scope, Exit.void);
            yield* this.boot();
            return done;
          }),
        );
      case "advance":
        return this.sched.run(
          Effect.as(
            Effect.sync(() => this.sched.runtime.advanceClockByMs(action.ms)),
            done,
          ),
        );
    }
  }

  observe() {
    return {
      handoffs: THREADS.map((threadId) => this.handoffs.get(threadId) ?? null),
      moves: [...this.moves],
      forced: [...this.forced],
      imports: this.theres.map((there) => [...there.imports]),
      begun: this.theres.flatMap((there) =>
        [...there.begun].map(([handoffId, digests]) => [handoffId, digests.size] as const),
      ),
      answers: [...this.answers],
      foreign: this.theres.flatMap((there) => there.foreign),
      gathered: [...this.gathered],
    };
  }
}

type Snapshot = ReturnType<MovesApp["observe"]>;

const movesHost = host<MovesApp, Act, Reply, Snapshot>({
  open: () => new MovesApp().start(),
  act: (app, action) => app.act(action),
  observe: (app) => app.observe(),
  scheduler: (app) => app.sched,
});

export default test<Act, Record<string, never>, { moves: typeof movesHost }>({
  id: "thread-moves",
  maxSteps: 24,
  concurrency: 2,
  hosts: { moves: movesHost },
  state: () => ({}),
  choices(): Array<Choice<Act>> {
    return [
      generated(
        "start",
        g.object({ op: "start" as const, thread: g.int(0, 1), machine: g.int(0, 1) }),
        3,
      ),
      generated(
        "mode",
        g.object({ op: "mode" as const, machine: g.int(0, 1), mode: g.int(0, MODES.length - 1) }),
        4,
      ),
      generated(
        "importMode",
        g.object({
          op: "importMode" as const,
          machine: g.int(0, 1),
          mode: g.int(0, MODES.length - 1),
        }),
        4,
      ),
      generated("release", g.object({ op: "release" as const, machine: g.int(0, 1) }), 2),
      generated(
        "cancel",
        g.object({ op: "cancel" as const, thread: g.int(0, 1), force: g.element([false, true]) }),
      ),
      generated("restart", g.object({ op: "restart" as const })),
      generated(
        "advance",
        g.object({ op: "advance" as const, ms: g.element([1_000, 5_000, 30_000, 60_000]) }),
        2,
      ),
    ];
  },
  act(w, action) {
    w.hosts.moves.send(action);
  },
  reply(_, __, raw) {
    decodeReply(raw);
  },
  check(w) {
    const snapshot = w.snapshots.moves;
    const owner = new Map(snapshot.moves);
    const forced = new Set(snapshot.forced);
    for (const [machine, imports] of snapshot.imports.entries()) {
      const live = imports.filter(([handoffId]) => !forced.has(handoffId));
      for (const source of THREADS) {
        const there = live.filter(([, imported]) => imported.source === source);
        assert(
          there.length <= 1,
          "one-thread-per-move",
          `${NAMES[machine]} holds ${there.length} threads moved from ${source}`,
        );
      }
      for (const [handoffId, { threadId: arrived }] of imports) {
        const threadId = owner.get(handoffId);
        const index = THREADS.findIndex((each) => each === threadId);
        const handoff = snapshot.handoffs[index] ?? null;
        const stillThat =
          handoff !== null &&
          handoff.handoffId === handoffId &&
          (handoff.state === "departing" || handoff.state === "departed");
        assert(
          stillThat || forced.has(handoffId),
          "never-released-while-there",
          `${threadId} is ${handoff?.state ?? "released"} here while ${NAMES[machine]} holds its move ${handoffId} as ${arrived}`,
        );
        if (handoff?.state === "departed" && handoff.handoffId === handoffId) {
          assert(
            handoff.threadId === arrived,
            "departed-points-there",
            `${threadId} points at ${handoff.threadId}, but ${NAMES[machine]} made ${arrived}`,
          );
        }
      }
    }
    for (const [index, handoff] of snapshot.handoffs.entries()) {
      if (handoff?.state !== "departed") continue;
      const machine = MACHINES.findIndex((each) => each === handoff.environmentId);
      const there = new Map(snapshot.imports[machine] ?? []);
      assert(
        there.get(handoff.handoffId)?.threadId === handoff.threadId,
        "departed-points-there",
        `${THREADS[index]} departed to a thread ${handoff.label} doesn't hold`,
      );
    }
    const gathered = new Set(snapshot.gathered);
    for (const imports of snapshot.imports) {
      for (const [handoffId, imported] of imports) {
        assert(
          !gathered.has(handoffId) || imported.attachments,
          "attachments-arrive",
          `the move ${handoffId} packed attachments, and ${imported.threadId} was imported without them`,
        );
      }
    }
    for (const [handoffId, digests] of snapshot.begun) {
      assert(
        digests <= 1,
        "one-snapshot-per-move",
        `the bundle of ${handoffId} was begun with ${digests} different digests`,
      );
    }
    for (const answer of snapshot.answers) {
      const handoff = snapshot.handoffs[answer.thread] ?? null;
      const departedThat = handoff?.state === "departed" && handoff.handoffId === answer.handoffId;
      assert(
        answer.outcome === "departed"
          ? departedThat && handoff.threadId === answer.arrived
          : answer.outcome !== "released" || !departedThat,
        "cancel-tells-what-happened",
        `a cancel of ${answer.handoffId} answered ${answer.outcome}, but ${THREADS[answer.thread]} is ${handoff?.state ?? "released"}`,
      );
    }
    assert(
      snapshot.foreign.length === 0,
      "no-chunk-into-another-link",
      `chunks went to uploads of another machine: ${snapshot.foreign.join(", ")}`,
    );
  },
});
