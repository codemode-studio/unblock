import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { linkConnection } from "@unblock/contracts/caller";
import { type EnvironmentId, ModelSelection, ThreadId } from "@unblock/orchestration-contracts";
import * as KeyedLock from "@unblock/orchestration-shared/KeyedLock";
import * as ArchivedParcel from "@unblock/orchestration/host/parcel";
import * as ThreadArrivals from "@unblock/orchestration/host/thread-arrivals";
import * as ThreadMoves from "@unblock/orchestration/host/thread-moves";
import * as WholeChats from "@unblock/orchestration/host/whole-chats";
import {
  Collection,
  Command,
  ExtensionPoint,
  Extensions,
  Machine,
  Registry,
  Store,
} from "@unblock/sdk";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { refuse } from "./commands.ts";
import { type callOver, CHUNK_BYTES, Sha256, UploadChunk, UploadId } from "./handoff.ts";
import * as Moving from "./moving.ts";

const SWEEP_EVERY = "6 hours";
const UNCONFIRMED_KEPT_MS = 7 * 24 * 60 * 60 * 1000;
const LOADING_AT_MOST = "10 seconds";
const LIMITS = {
  bytesPerLink: ThreadArrivals.PARCEL_BYTES_MAX,
  bytesInAll: 4 * ThreadArrivals.PARCEL_BYTES_MAX,
  expiryMs: 24 * 60 * 60 * 1000,
};
const PARCEL = "parcel";
const SENT = "sent.json";
const MANIFEST = "manifest.json";
const FOLDER = "folder";

const { Key, Outcome, Place, Standing } = Moving;
type Key = Moving.Key;
type Outcome = Moving.Outcome;
type Standing = Moving.Standing;

const Index = Schema.Int.check(
  Schema.isBetween({
    minimum: 0,
    maximum: Math.ceil(ThreadArrivals.PARCEL_BYTES_MAX / CHUNK_BYTES) - 1,
  }),
);
const Sent = Schema.Struct({
  size: Schema.Int.check(
    Schema.isBetween({ minimum: 1, maximum: ThreadArrivals.PARCEL_BYTES_MAX }),
  ),
  sha256: Sha256,
});
const Packed = Schema.Struct({ key: Key, sent: Sent });
const decodePacked = Schema.decodeUnknownOption(Schema.fromJsonString(Packed));
const ManifestJson = Schema.fromJsonString(Schema.Json);

const Receiving = Schema.Struct({
  /** Null when all of it was taken in already. */
  uploadId: Schema.NullOr(UploadId),
  missing: Schema.Array(Schema.Int),
});

const Arrival = Schema.Struct({
  id: Schema.String,
  key: Key,
  at: Schema.Number,
  outcome: Schema.optional(Outcome),
});
const Arrivals = Collection.make("chat-arrivals", { schema: Arrival, key: "id" });

const linkOnly = { access: "admin", expose: ["link"] } as const;
const Empty = Schema.Struct({});
const Keyed = Schema.Struct({ key: Key });

const Leave = Command.make("threads.moveLeave", {
  title: "Stop something so it can move",
  description: "Pauses what the key names here, so another machine can take it with its chat.",
  ...linkOnly,
  input: Schema.Struct({ key: Key, to: Place }),
  output: Empty,
});
const Stands = Command.make("threads.moveStanding", {
  title: "Where a move stands",
  description: "What this machine's record says about a move, on either end of it.",
  ...linkOnly,
  input: Keyed,
  output: Standing,
});
const Pack = Command.make("threads.moveParcel", {
  title: "Pack a move",
  description: "Packs all that a paused move sends into one file, once, and says its digest.",
  ...linkOnly,
  input: Keyed,
  output: Sent,
});
const ReadChunk = Command.make("threads.moveChunk", {
  title: "Read a chunk of a move",
  description: `Reads one numbered chunk of ${CHUNK_BYTES} bytes of what a move packed, base64.`,
  ...linkOnly,
  input: Schema.Struct({ key: Key, index: Index }),
  output: Schema.Struct({ data: Schema.String }),
});
const Confirm = Command.make("threads.moveConfirm", {
  title: "Confirm a move",
  description: "Leaves how a move ends to the machine it goes to, which has all of it by now.",
  ...linkOnly,
  input: Keyed,
  output: Empty,
});
const End = Command.make("threads.moveEnd", {
  title: "End a move",
  description: "Puts what a move paused back to work here, or records where it lives now.",
  ...linkOnly,
  input: Schema.Struct({
    key: Key,
    to: Place,
    from: Schema.Literals(["Sending", "Confirming"]),
    outcome: Outcome,
  }),
  output: Empty,
});
const Receive = Command.make("threads.moveReceive", {
  title: "Begin to receive a move",
  description: "Begins, or resumes, taking in what a move packed, and says which chunks miss.",
  ...linkOnly,
  input: Schema.Struct({ key: Key, sent: Sent }),
  output: Receiving,
});
const WriteChunk = Command.make("threads.moveReceiveChunk", {
  title: "Send a chunk of a move",
  description: "Writes one numbered chunk of what a move packed; one sent again is kept once.",
  ...linkOnly,
  input: Schema.Struct({ key: Key, ...UploadChunk.fields, index: Index }),
  output: Schema.Struct({ missing: Schema.Int }),
});
const Stage = Command.make("threads.moveStage", {
  title: "Take in a move",
  description: "Makes what a move brought, chat included, without letting any of it run yet.",
  ...linkOnly,
  input: Schema.Struct({ key: Key, uploadId: Schema.NullOr(UploadId) }),
  output: Empty,
});
const Commit = Command.make("threads.moveCommit", {
  title: "Commit a move",
  description: "Lets what a move brought live here, unless the move was cancelled here before.",
  ...linkOnly,
  input: Keyed,
  output: Outcome,
});
const Cancel = Command.make("threads.moveCancel", {
  title: "Cancel a move here",
  description: "Makes sure a move never arrives here, or says that it did.",
  ...linkOnly,
  input: Keyed,
  output: Outcome,
});

const commands = {
  leave: Leave,
  standing: Stands,
  parcel: Pack,
  chunk: ReadChunk,
  confirm: Confirm,
  end: End,
  receive: Receive,
  receiveChunk: WriteChunk,
  stage: Stage,
  commit: Commit,
  cancel: Cancel,
};
type Commands = typeof commands;

/** One end of a move, on this machine or on a linked one. Every call may be repeated. */
export type MoveEnd = {
  readonly [Name in keyof Commands]: (
    input: Commands[Name]["input"]["Type"],
  ) => Effect.Effect<Commands[Name]["output"]["Type"], ThreadMoves.CallError>;
};

const no = (reason: string) => Effect.fail(new ThreadMoves.Refused({ reason }));
const explained = Effect.mapError(
  (error: string | { readonly message: string }) =>
    new ThreadMoves.Refused({ reason: typeof error === "string" ? error : error.message }),
);

/** The same for every machine that carries the move, whatever it calls the two ends. */
export const idOf = ({ source, extension, reference, moveId }: Key) =>
  NodeCrypto.createHash("sha256")
    .update(JSON.stringify([source, extension, reference, moveId]))
    .digest("hex");

const originOf = ({ source, ...key }: Key) => ({ machine: source, ...key });
const filesOf = (key: Key) => ({ link: idOf(key), handoffId: key.moveId });

const serve = <Input, Output>(
  command: Command.Command<Input, Output>,
  run: (input: Input) => Effect.Effect<Output, ThreadMoves.CallError>,
) =>
  Command.handle(command, (input, caller) =>
    linkConnection(caller)
      ? run(input).pipe(Effect.mapError((error) => new Command.Failure({ reason: error.message })))
      : refuse("Only a linked machine that carries a move does this."),
  );

/** The end on another machine, through this one's link to it. */
export const over = (call: ReturnType<typeof callOver>, machine: string): MoveEnd => {
  const ask =
    <Input, Output>(command: Command.Command<Input, Output>) =>
    (input: Input) =>
      call(machine, command.id, input, command.output);
  return {
    leave: ask(Leave),
    standing: ask(Stands),
    parcel: ask(Pack),
    chunk: ask(ReadChunk),
    confirm: ask(Confirm),
    end: ask(End),
    receive: ask(Receive),
    receiveChunk: ask(WriteChunk),
    stage: ask(Stage),
    commit: ask(Commit),
    cancel: ask(Cancel),
  };
};

/**
 * The implementation of `extension` in the point `threads/movable` or `threads/runs`. Until the
 * kernel has loaded its extensions, one that isn't there yet is waited for.
 */
export const loaded = <Implementation>(
  contributions: Effect.Effect<
    ReadonlyArray<{ readonly extensionId: string; readonly implementation: Implementation }>
  >,
  started: Effect.Effect<void>,
  extension: string,
) => {
  const find = Effect.map(
    contributions,
    (all) => all.find(({ extensionId }) => extensionId === extension)?.implementation,
  );
  return Effect.flatMap(find, (found) =>
    found === undefined
      ? Effect.andThen(Effect.timeoutOption(started, LOADING_AT_MOST), find)
      : Effect.succeed(found),
  );
};

/** This machine's end of moves, and the commands that let linked machines carry one to or from it. */
export const register = Effect.fnUntraced(function* (options: {
  /** Where moves keep their files. */
  readonly folder: string;
  readonly environmentId: EnvironmentId;
}) {
  const { id: machine } = yield* Machine.Machine;
  const registry = yield* Registry;
  const { started } = yield* Extensions.Extensions;
  const chats = yield* WholeChats.make;
  const arrivals = yield* Store.collection(Arrivals);
  const uploads = yield* ThreadArrivals.makeUploads({ folder: options.folder, limits: LIMITS });
  const outgoing = NodePath.join(options.folder, "outgoing");
  const outbox = ThreadMoves.diskOutbox(outgoing);
  /** Every change to a move here, one at a time. */
  const moves = yield* KeyedLock.make<string>();
  const packing = yield* KeyedLock.make<string>();
  const scope = yield* Effect.scope;
  /** Goes on when the link that asked for it is lost, so what was begun is never left half done. */
  const whole = <A, E>(key: Key, change: Effect.Effect<A, E>) =>
    moves.withLock(idOf(key), change).pipe(Effect.forkIn(scope), Effect.flatMap(Fiber.join));

  const movableOf = (key: Key) =>
    Effect.gen(function* () {
      const found = yield* loaded(
        ExtensionPoint.contributions(Moving.movable).pipe(
          Effect.provideService(Registry, registry),
        ),
        started,
        key.extension,
      );
      return found ?? (yield* no(`The extension ${key.extension} isn't running on this machine.`));
    });
  const standingOf = (key: Key) =>
    Effect.flatMap(movableOf(key), (movable) => explained(movable.standing(key)));

  const leaving = (key: Key) =>
    key.source === machine ? Effect.void : no("What this move names isn't kept on this machine.");
  const arriving = (key: Key) =>
    key.source === machine ? no("A move can't end on the machine it leaves.") : Effect.void;

  const leave: MoveEnd["leave"] = ({ key, to }) =>
    whole(
      key,
      Effect.gen(function* () {
        yield* leaving(key);
        const standing = yield* standingOf(key);
        if (standing._tag !== "Sending") {
          if (standing._tag !== "None") return yield* no("This move has already gone on.");
          yield* explained((yield* movableOf(key)).leave(key, to));
        }
        return {};
      }),
    );

  const packedOf = (id: string) => {
    const file = NodePath.join(outgoing, id, SENT);
    return NodeFS.existsSync(file)
      ? Option.getOrUndefined(decodePacked(NodeFS.readFileSync(file, "utf8")))
      : undefined;
  };

  const parcel: MoveEnd["parcel"] = ({ key }) => {
    const id = idOf(key);
    return packing.withLock(
      id,
      Effect.gen(function* () {
        yield* leaving(key);
        const stillSending = Effect.gen(function* () {
          if ((yield* standingOf(key))._tag !== "Sending") {
            return yield* no("This move no longer sends anything.");
          }
        });
        yield* stillSending;
        const kept = packedOf(id);
        if (kept !== undefined) return kept.sent;
        const { threadId, folder, manifest } = yield* explained(
          (yield* movableOf(key)).contents(key),
        );
        const chat = threadId === null ? [] : yield* explained(chats.pack(ThreadId.make(threadId)));
        yield* explained(outbox.fresh(id));
        yield* explained(
          ArchivedParcel.pack(NodePath.join(outgoing, id, PARCEL), [
            { path: MANIFEST, bytes: new TextEncoder().encode(JSON.stringify(manifest)) },
            ...chat,
            { path: FOLDER, folder },
          ]),
        );
        const sent = yield* explained(outbox.digest(id, PARCEL));
        if (sent.size > ThreadArrivals.PARCEL_BYTES_MAX) {
          return yield* no(
            `Its files and its chat's attachments come to more than the ${ThreadArrivals.PARCEL_BYTES_MAX / 1024 / 1024} MiB a move may carry.`,
          );
        }
        yield* explained(
          outbox.write(id, SENT, new TextEncoder().encode(JSON.stringify({ key, sent }))),
        );
        yield* stillSending;
        return sent;
      }).pipe(Effect.tapError(() => outbox.remove(id))),
    );
  };

  const chunk: MoveEnd["chunk"] = ({ key, index }) =>
    Effect.gen(function* () {
      yield* leaving(key);
      const id = idOf(key);
      const kept = packedOf(id);
      const start = index * CHUNK_BYTES;
      if (kept === undefined || start >= kept.sent.size) {
        return yield* no("This move has no such chunk packed here.");
      }
      const bytes = yield* explained(
        outbox.slice(id, PARCEL, start, Math.min(kept.sent.size, start + CHUNK_BYTES)),
      );
      return { data: Buffer.from(bytes).toString("base64") };
    });

  const confirm: MoveEnd["confirm"] = ({ key }) =>
    whole(
      key,
      Effect.gen(function* () {
        yield* leaving(key);
        const standing = yield* standingOf(key);
        if (standing._tag !== "Confirming") {
          if (standing._tag !== "Sending") return yield* no("This move was cancelled.");
          yield* explained((yield* movableOf(key)).confirm(key));
        }
        yield* outbox.remove(idOf(key));
        return {};
      }),
    );

  const end: MoveEnd["end"] = ({ key, to, from, outcome }) =>
    whole(
      key,
      Effect.gen(function* () {
        yield* leaving(key);
        const movable = yield* movableOf(key);
        const standing = yield* standingOf(key);
        const ended = outcome._tag === "Arrived" ? "Left" : "None";
        if (standing._tag !== ended) {
          if (standing._tag !== from) return yield* no("This move has already gone on.");
          yield* explained(
            outcome._tag === "Arrived"
              ? movable.left(key, { ...to, reference: outcome.reference })
              : movable.release(key, from, outcome.why),
          );
        }
        yield* outbox.remove(idOf(key));
        return {};
      }),
    );

  const recorded = (key: Key) =>
    explained(arrivals.get(idOf(key))).pipe(Effect.map(Option.getOrUndefined));
  const record = (key: Key, outcome?: Outcome) =>
    Effect.gen(function* () {
      const at = yield* Clock.currentTimeMillis;
      yield* explained(
        arrivals.put({ id: idOf(key), key, at, ...(outcome === undefined ? {} : { outcome }) }),
      );
    });

  /** How the move ended here, if it did: what was recorded, or what a crash kept from being. */
  const settled = (key: Key) =>
    Effect.gen(function* () {
      const before = yield* recorded(key);
      if (before?.outcome !== undefined) return before.outcome;
      const standing = yield* standingOf(key);
      if (standing._tag !== "Arrived") return undefined;
      yield* record(key, standing);
      return standing;
    });

  const receive: MoveEnd["receive"] = ({ key, sent }) =>
    Effect.gen(function* () {
      yield* arriving(key);
      const outcome = yield* settled(key);
      if (outcome?._tag === "Released") return yield* no("This move was cancelled.");
      if (outcome !== undefined || (yield* standingOf(key))._tag === "Incoming") {
        return { uploadId: null, missing: [] };
      }
      return yield* explained(uploads.begin({ ...filesOf(key), kind: "parcel", ...sent }));
    });

  const receiveChunk: MoveEnd["receiveChunk"] = ({ key, ...input }) =>
    explained(uploads.chunk({ link: idOf(key), ...input }));

  const stage: MoveEnd["stage"] = ({ key, uploadId }) =>
    whole(
      key,
      Effect.gen(function* () {
        yield* arriving(key);
        const movable = yield* movableOf(key);
        const outcome = yield* settled(key);
        if (outcome?._tag === "Released") return yield* no("This move was cancelled.");
        if (outcome !== undefined || (yield* standingOf(key))._tag === "Incoming") return {};
        if (uploadId === null) return yield* no("Nothing of this move is here.");
        yield* record(key);
        const upload = { link: idOf(key), uploadId };
        const { finished } = yield* explained(uploads.finish(upload));
        if (!finished) return yield* no("Parts of what was sent never arrived.");
        const file = yield* explained(uploads.take({ ...filesOf(key), kind: "parcel", uploadId }));
        const sent = yield* explained(ArchivedParcel.open(file));
        const manifest = yield* sent
          .text(MANIFEST)
          .pipe(Effect.flatMap(Schema.decodeUnknownEffect(ManifestJson)), explained);
        const said = Effect.mapError((error: { readonly message: string }) => error.message);
        yield* explained(
          movable.arrive(key, {
            manifest,
            writeFolder: (folder) => said(sent.folder(FOLDER, folder)),
            ...(sent.has(WholeChats.CHAT)
              ? {
                  importChat: ({ modelSelection, accessMode, ...input }) =>
                    Schema.decodeUnknownEffect(ModelSelection)(modelSelection).pipe(
                      Effect.flatMap((selection) =>
                        chats.unpack({
                          ...input,
                          origin: originOf(key),
                          parcel: sent,
                          environmentId: options.environmentId,
                          modelSelection: selection,
                          runtimeMode: accessMode,
                        }),
                      ),
                      said,
                    ),
                }
              : {}),
          }),
        );
        yield* uploads.cancel(filesOf(key));
        return {};
      }).pipe(Effect.scoped),
    );

  const cancelNow = (key: Key) =>
    Effect.gen(function* () {
      yield* arriving(key);
      const before = yield* settled(key);
      if (before !== undefined) return before;
      yield* explained((yield* movableOf(key)).drop(key));
      yield* explained(chats.discard(originOf(key)));
      yield* uploads.cancel(filesOf(key));
      const outcome: Outcome = { _tag: "Released" };
      yield* record(key, outcome);
      return outcome;
    });
  const cancel: MoveEnd["cancel"] = ({ key }) => whole(key, cancelNow(key));

  const commit: MoveEnd["commit"] = ({ key }) =>
    whole(
      key,
      Effect.gen(function* () {
        yield* arriving(key);
        const before = yield* settled(key);
        if (before !== undefined) return before;
        if ((yield* standingOf(key))._tag !== "Incoming") return yield* cancelNow(key);
        const reference = yield* explained((yield* movableOf(key)).commit(key));
        const outcome: Outcome = { _tag: "Arrived", reference };
        yield* record(key, outcome);
        return outcome;
      }),
    );

  const here: MoveEnd = {
    leave,
    standing: ({ key }) => moves.withLock(idOf(key), standingOf(key)),
    parcel,
    chunk,
    confirm,
    end,
    receive,
    receiveChunk,
    stage,
    commit,
    cancel,
  };

  yield* serve(Leave, here.leave);
  yield* serve(Stands, here.standing);
  yield* serve(Pack, here.parcel);
  yield* serve(ReadChunk, here.chunk);
  yield* serve(Confirm, here.confirm);
  yield* serve(End, here.end);
  yield* serve(Receive, here.receive);
  yield* serve(WriteChunk, here.receiveChunk);
  yield* serve(Stage, here.stage);
  yield* serve(Commit, here.commit);
  yield* serve(Cancel, here.cancel);

  /** Packed files whose move no longer sends, which a crash left. */
  const dropPacked = Effect.gen(function* () {
    for (const id of yield* outbox.kept) {
      const kept = packedOf(id);
      if (kept !== undefined) {
        const standing = yield* Effect.option(here.standing({ key: kept.key }));
        if (Option.isNone(standing) || standing.value._tag === "Sending") continue;
      }
      yield* packing.withLock(id, outbox.remove(id));
    }
  });
  /** What arrived and was never confirmed by the machine it left. */
  const dropUnconfirmed = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    for (const { key, at, outcome } of yield* arrivals.query()) {
      if (outcome === undefined && now - at > UNCONFIRMED_KEPT_MS) {
        yield* Effect.ignore(here.cancel({ key }));
      }
    }
  });
  yield* started.pipe(
    Effect.andThen(dropPacked),
    Effect.andThen(
      Effect.forever(Effect.andThen(Effect.ignore(dropUnconfirmed), Effect.sleep(SWEEP_EVERY))),
    ),
    Effect.forkScoped,
  );

  return { machine, here };
});
