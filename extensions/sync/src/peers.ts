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

import { type Engine, RETRY, SyncFailed } from "./engine.ts";
import * as Entry from "./entry.ts";
import { FORMAT, type Peer, Peers, type Status } from "./model.ts";
import { batchesOf, lacking } from "./state.ts";

type Links = Machine.Links["Service"];
type Reach = Pick<Status["machines"][number], "state" | "reason">;

const KERNEL: Caller = { level: "full-access", who: "kernel" };
const decodeItem = Schema.decodeUnknownEffect(
  Schema.Struct({ entries: Schema.Array(Schema.Unknown) }),
);

export const sameMachine =
  "Both computers have the same identity, as when a whole Unblock home was copied. Set one of them up with a home of its own to sync them.";
export const lowered = (name: string, level: string) =>
  `Sync stopped: ${name} allows only ${level} access now, and sync needs full access. Link the two again at full access, then turn sync on again.`;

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

  /** Follows what `machine` shares and sends what it lacks, until either can't go on. */
  const follow = Effect.fnUntraced(function* (machine: MachineId) {
    yield* linkTo(machine);
    const theirs = new Map<string, Entry.Entry>();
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
            const { entries } = yield* decodeItem(watched.item);
            for (const { key, entry } of engine.readable(entries)) theirs.set(key, entry);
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
    }).pipe(
      Effect.catch(() => Effect.andThen(Effect.sleep(RETRY), Queue.offer(wake, undefined))),
      Effect.forever,
    );
    const noticing = Stream.runForEach(engine.changed, () => Queue.offer(wake, undefined));
    return yield* Effect.raceFirst(
      taking,
      Effect.all([send, noticing], { concurrency: "unbounded" }),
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
