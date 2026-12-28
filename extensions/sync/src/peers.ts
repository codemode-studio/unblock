import type { Caller } from "@unblock/contracts/caller";
import type { MachineId } from "@unblock/contracts/machine";
import { type Machine, Store } from "@unblock/sdk";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as FiberMap from "effect/FiberMap";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import { type Engine, RETRY } from "./engine.ts";
import * as Entry from "./entry.ts";
import { FILES_MOST, SyncFailed } from "./kind.ts";
import { FORMAT, type Peer, Peers, type Status } from "./model.ts";
import { batchesOf, lacking, sound } from "./state.ts";

type Links = Machine.Links["Service"];
type Reach = Pick<Status["machines"][number], "state" | "reason">;

const KERNEL: Caller = { level: "full-access", who: "kernel" };
const decodeItem = Schema.decodeUnknownEffect(
  Schema.Struct({
    entries: Schema.Array(Schema.Unknown),
    wants: Schema.optionalKey(Schema.Array(Schema.String)),
  }),
);
/** Files move in pieces, so that as text each is under the 256 KiB a call over a link may take. */
const PIECE = 128 * 1024;
const ASK_AGAIN = "30 seconds";

/** Where in the files a piece starts. */
export const From = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
export const Piece = Schema.Struct({ data: Schema.String, more: Schema.Boolean });
/** Without a piece, the files aren't there. */
export const Sent = Schema.Struct({ piece: Schema.optionalKey(Piece) });
const decodeSent = Schema.decodeUnknownEffect(Sent);

export const pieceOf = (bytes: Uint8Array, from: number): typeof Piece.Type => ({
  data: Buffer.from(bytes.subarray(from, from + PIECE)).toString("base64"),
  more: from + PIECE < bytes.length,
});

/** Puts pieces together again, in order and never past what files may take. */
const gather = () => {
  const parts: Array<Buffer> = [];
  let size = 0;
  return {
    size: () => size,
    /** All of it once `piece` was the last one. */
    add: ({ data, more }: typeof Piece.Type) => {
      const part = Buffer.from(data, "base64");
      size += part.length;
      if (size > FILES_MOST || (more && part.length === 0)) {
        return Effect.fail(new SyncFailed({ reason: "The files are larger than any that sync." }));
      }
      parts.push(part);
      return Effect.succeed(more ? undefined : Buffer.concat(parts));
    },
  };
};

/** Takes in what computers send in pieces: only what is wanted, one at a time from each. */
export const receiving = (engine: Pick<Engine, "wants" | "keep">) => {
  const under = new Map<string, { hash: string; files: ReturnType<typeof gather> }>();
  const outOfOrder = new SyncFailed({ reason: "The files came in out of order. Send them again." });
  return {
    /** Forgets what `machine` was in the middle of. */
    drop: (machine: string) => Effect.sync(() => void under.delete(machine)),
    take: Effect.fnUntraced(function* (
      machine: string,
      { hash, from, piece }: { hash: string; from: number; piece: typeof Piece.Type },
    ) {
      const before = under.get(machine);
      under.delete(machine);
      if (!(yield* engine.wants(hash))) {
        return yield* new SyncFailed({ reason: "Nothing here waits for these files." });
      }
      const files = from === 0 ? gather() : before?.hash === hash ? before.files : undefined;
      if (files?.size() !== from) return yield* outOfOrder;
      const bytes = yield* files.add(piece);
      if (bytes === undefined) under.set(machine, { hash, files });
      else yield* engine.keep(hash, bytes);
    }),
  };
};

export const sameMachine =
  "Both computers have the same identity, as when a whole Unblock home was copied. Set one of them up with a home of its own to sync them.";
export const lowered = (name: string, level: string) =>
  `Sync stopped: ${name} allows only ${level} access now, and sync needs full access. Link the two again at full access, then turn sync on again.`;

/** One that doesn't get across is asked for again later and holds up no other. */
const alone = (hash: string) =>
  Effect.ignore({ log: "Debug", message: `The files ${hash} didn't get across` });

/** The computers sync is on with, and the exchange with each one this computer holds a link to. */
export const make = Effect.fnUntraced(function* (engine: Engine, links: Links, self: MachineId) {
  const peers = yield* Store.collection(Peers);
  const reach = yield* SubscriptionRef.make<ReadonlyMap<string, Reach>>(new Map());
  const following = yield* FiberMap.make<MachineId>();

  const mark = (machine: string, now: Reach) =>
    SubscriptionRef.update(reach, (all) =>
      Equal.equals(all.get(machine), now) ? all : new Map(all).set(machine, now),
    );

  /** The link to `machine` when sync may run over it, or why it can't. */
  const linkTo = Effect.fnUntraced(function* (machine: string, name = machine) {
    const link = (yield* links.list).find(
      (each) => each.machine === machine || each.name === machine,
    );
    if (link === undefined) {
      return yield* new SyncFailed({ reason: `${name} isn't linked here.` });
    }
    if (link.machine === self) return yield* new SyncFailed({ reason: sameMachine });
    if (link.status === "expired") {
      return yield* new SyncFailed({ reason: link.problem ?? "The link ended." });
    }
    if (link.level !== "full-access") {
      return yield* new SyncFailed({ reason: lowered(link.label, link.level) });
    }
    return link;
  });

  const call = (machine: string, command: string, input: object) =>
    links.call(machine, { command, input: { format: FORMAT, ...input }, caller: KERNEL }).pipe(
      Effect.mapError(
        (error) =>
          new SyncFailed({
            reason:
              error._tag === "CallFailed" || error._tag === "CallRefused"
                ? error.detail
                : error._tag === "CallNotSent" && error.reason === "unreachable"
                  ? `${error.machine} can't be reached. Check that it is on and connected, then try again.`
                  : error.message,
          }),
      ),
    );

  const pull = Effect.fnUntraced(function* (machine: MachineId, hash: string) {
    const gathered = gather();
    for (;;) {
      const input = { hash, from: gathered.size() };
      const { piece } = yield* decodeSent(yield* call(machine, "sync.files", input));
      if (piece === undefined) return;
      const bytes = yield* gathered.add(piece);
      if (bytes !== undefined) return yield* engine.keep(hash, bytes);
    }
  });
  const push = Effect.fnUntraced(function* (machine: MachineId, hash: string, bytes: Uint8Array) {
    for (let from = 0; from < bytes.length; from += PIECE) {
      yield* call(machine, "sync.put", { hash, from, piece: pieceOf(bytes, from) });
    }
  });

  /** Follows what `machine` shares and sends what it lacks, until either can't go on. */
  const follow = Effect.fnUntraced(function* (machine: MachineId) {
    yield* linkTo(machine);
    const theirs = new Map<string, Entry.Entry>();
    let theyWant: ReadonlyArray<string> = [];
    let connected = false;
    const wake = yield* Queue.sliding<void>(1);
    const taking = links
      .watch(machine, { stream: "sync.entries", input: { format: FORMAT }, caller: KERNEL })
      .pipe(
        Stream.runForEach((watched) =>
          Effect.gen(function* () {
            if ("away" in watched) {
              connected = false;
              theirs.clear();
              return yield* mark(machine, { state: "away" });
            }
            const { entries, wants } = yield* decodeItem(watched.item);
            if (wants !== undefined) {
              theyWant = wants;
              return yield* Queue.offer(wake, undefined);
            }
            for (const { key, entry } of sound(entries)) theirs.set(key, entry);
            if (entries.length > 0) {
              yield* engine.receive(entries);
            }
            connected = true;
            yield* mark(machine, { state: "on" });
            yield* Queue.offer(wake, undefined);
          }),
        ),
        Effect.andThen(new SyncFailed({ reason: "Sync ended on the other computer." })),
      );
    const send = Effect.gen(function* () {
      yield* Queue.take(wake);
      if (!connected) return;
      for (const entries of batchesOf(lacking(yield* engine.entries, theirs))) {
        yield* call(machine, "sync.receive", { entries });
        for (const { key, entry } of entries) {
          theirs.set(key, Entry.merge(theirs.get(key) ?? Entry.empty, entry));
        }
      }
      const pushing = Effect.forEach(theyWant, (hash) =>
        Effect.gen(function* () {
          const bytes = yield* engine.fileOf(hash);
          if (bytes === undefined) return;
          yield* push(machine, hash, bytes);
          theyWant = theyWant.filter((each) => each !== hash);
        }).pipe(alone(hash)),
      );
      const wanted = [...(yield* SubscriptionRef.get(engine.wanted)).keys()];
      yield* pushing;
      yield* Effect.forEach(wanted, (hash) => alone(hash)(pull(machine, hash)));
    }).pipe(
      Effect.catch(() => Effect.andThen(Effect.sleep(RETRY), Queue.offer(wake, undefined))),
      Effect.forever,
    );
    const noticing = Stream.runForEach(
      Stream.merge(engine.changed, SubscriptionRef.changes(engine.wanted)),
      () => Queue.offer(wake, undefined),
    );
    // Another computer may get the files later than this one asks for them.
    const asking = Effect.gen(function* () {
      const wanted = yield* SubscriptionRef.get(engine.wanted);
      if (wanted.size + theyWant.length > 0) yield* Queue.offer(wake, undefined);
    }).pipe(Effect.delay(ASK_AGAIN), Effect.forever);
    return yield* Effect.raceFirst(
      taking,
      Effect.all([send, noticing, asking], { concurrency: "unbounded" }),
    );
  });

  const start = ({ machine, name }: Peer) =>
    FiberMap.run(
      following,
      machine,
      Effect.andThen(mark(machine, { state: "away" }), follow(machine)).pipe(
        Effect.catch((error) =>
          Effect.gen(function* () {
            const lost = yield* Effect.option(Effect.flip(linkTo(machine, name)));
            const said =
              error._tag === "WatchFailed"
                ? error.detail.replace("sync.entries failed: ", "")
                : error.message;
            yield* mark(machine, {
              state: "stopped",
              reason: Option.isSome(lost) ? lost.value.message : said,
            });
          }),
        ),
      ),
    );

  for (const peer of yield* peers.query()) if (peer.drives) yield* start(peer);

  const find = (machine: string) => Effect.map(peers.get(machine), Option.getOrUndefined);

  const remove = Effect.fnUntraced(function* (machine: MachineId) {
    yield* peers.delete(machine);
    yield* FiberMap.remove(following, machine);
  });

  return {
    all: peers.query(),
    find,
    linkTo,
    call,
    mark,
    remove,
    reach: SubscriptionRef.get(reach),
    listed: Stream.orDie(peers.watch({ changesOnly: true })),
    changed: Stream.merge(peers.watch({ changesOnly: true }), SubscriptionRef.changes(reach)),
    /** Keeps `peer` and, when this computer drives, starts over with it. */
    add: Effect.fnUntraced(function* (peer: Peer) {
      const known = yield* find(peer.machine);
      yield* peers.put({ ...peer, drives: peer.drives || known?.drives === true });
      if (peer.drives) yield* start(peer);
    }),
    /** Fails once sync with `machine` is off here. */
    untilRemoved: (machine: MachineId, error: SyncFailed) =>
      peers.watch({ changesOnly: true }).pipe(
        Stream.filter(({ item }) => item._tag === "Deleted" && item.key === machine),
        Stream.runHead,
        Effect.andThen(error),
      ),
  };
});
