import * as NodeOS from "node:os";

import * as ThreadMoves from "@unblock/orchestration/host/thread-moves";
import { Collection, ExtensionPoint, Extensions, Machine, Store } from "@unblock/sdk";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FiberMap from "effect/FiberMap";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { callOver } from "./handoff.ts";
import { idOf, type MoveEnd, over } from "./move-ends.ts";
import * as Moving from "./moving.ts";

const CHUNKS_IN_FLIGHT = 4;
const ASK_AGAIN = "30 seconds";
const INTERNAL_ERROR =
  "An internal error stopped the move before it was confirmed. The kernel's log has the details.";
const ENDED_KEPT_MS = 30 * 24 * 60 * 60 * 1000;

type Key = Moving.Key;
type Outcome = Moving.Outcome;

const Carried = Schema.Struct({
  id: Schema.String,
  key: Moving.Key,
  to: Moving.Place,
  at: Schema.Number,
  /** The move is given up, and the machine it leaves is still to be told. */
  ending: Schema.optional(Schema.Struct({ why: Schema.optional(Schema.String) })),
  outcome: Schema.optional(Moving.Outcome),
});
type Carried = typeof Carried.Type;
const Moves = Collection.make("chats-carried", { schema: Carried, key: "id", indexes: ["id"] });

type Ends = (machine: string) => MoveEnd;

const released = (why: string | undefined): Outcome => ({
  _tag: "Released",
  ...(why === undefined ? {} : { why }),
});

/** Asks again at once after a lost answer; one that stays lost is asked for again later. */
const twice = <A>(ask: () => Effect.Effect<A, ThreadMoves.CallError>) =>
  ask().pipe(Effect.catchTag("Unknown", ask));

/** Sends all of a move through this machine and has its source confirm it. */
const send = (ends: Ends, { key, to }: Carried) =>
  Effect.gen(function* () {
    const source = ends(key.source);
    const destination = ends(to.machine);
    let progressAt = yield* Clock.currentTimeMillis;
    const patient = <A>(ask: () => Effect.Effect<A, ThreadMoves.CallError>) =>
      ThreadMoves.retrying(ask, () => progressAt);
    const sent = yield* patient(() => source.parcel({ key }));
    const relay = Effect.gen(function* () {
      const { uploadId, missing } = yield* patient(() => destination.receive({ key, sent }));
      if (uploadId === null) return uploadId;
      yield* Effect.forEach(
        missing,
        (index) =>
          Effect.gen(function* () {
            const { data } = yield* patient(() => source.chunk({ key, index }));
            yield* patient(() => destination.receiveChunk({ key, uploadId, index, data }));
            progressAt = yield* Clock.currentTimeMillis;
          }),
        { concurrency: CHUNKS_IN_FLIGHT, discard: true },
      );
      return uploadId;
    });
    const uploadId = yield* relay.pipe(Effect.catchTag("Refused", () => relay));
    yield* patient(() => destination.stage({ key, uploadId }));
    yield* patient(() => source.confirm({ key }));
  });

/** Lets the destination say how a confirmed move ends, and tells its source. */
const decide = (ends: Ends, { key, to, ending }: Carried) =>
  Effect.gen(function* () {
    const destination = ends(to.machine);
    const outcome = yield* twice(() =>
      ending === undefined ? destination.commit({ key }) : destination.cancel({ key }),
    );
    const told = outcome._tag === "Arrived" ? outcome : released(ending?.why);
    yield* twice(() => ends(key.source).end({ key, to, from: "Confirming", outcome: told }));
    return told;
  });

/**
 * Takes a move from where its two ends say it stands to its end. Fails while a machine that has to
 * answer doesn't, having changed nothing that asking again won't find.
 */
const advance = (
  ends: Ends,
  move: Carried,
  options: {
    /** Remembers that the move is given up before either machine is told. */
    readonly giveUp: (why: string) => Effect.Effect<Carried, ThreadMoves.CallError>;
    /** Tells the destination, whose answer no longer matters. */
    readonly forget: (destination: MoveEnd) => Effect.Effect<unknown>;
  },
): Effect.Effect<Outcome, ThreadMoves.CallError> =>
  Effect.gen(function* () {
    const { key, to } = move;
    const source = ends(key.source);
    const destination = ends(to.machine);
    const standing = yield* twice(() => source.standing({ key }));
    switch (standing._tag) {
      case "Left":
        return { _tag: "Arrived", reference: standing.reference };
      case "Confirming":
        return yield* decide(ends, move);
      case "Sending": {
        if (move.ending === undefined) {
          const failed = yield* send(ends, move).pipe(
            Effect.as(undefined),
            Effect.catch((error) => Effect.succeed(error.message)),
            Effect.catchDefect((defect) =>
              Effect.logError("A move stopped", defect).pipe(Effect.as(INTERNAL_ERROR)),
            ),
          );
          return yield* failed === undefined
            ? decide(ends, move)
            : Effect.flatMap(options.giveUp(failed), (given) => advance(ends, given, options));
        }
        const outcome = released(move.ending.why);
        yield* twice(() => source.end({ key, to, from: "Sending", outcome }));
        yield* options.forget(destination);
        return outcome;
      }
      default: {
        const there = yield* Effect.option(twice(() => destination.cancel({ key })));
        return Option.isSome(there) && there.value._tag === "Arrived"
          ? there.value
          : released(move.ending?.why);
      }
    }
  });

const storeFailed = Effect.mapError(
  (error: Store.StoreError) => new ThreadMoves.Refused({ reason: error.message }),
);
const saying = Effect.mapError((error: { readonly message: string }) => error.message);

/** Offers `threads/carrier`, and goes on with the moves a restart left in flight. */
export const register = Effect.fnUntraced(function* (options: {
  readonly machine: string;
  readonly here: MoveEnd;
}) {
  const { machine, here } = options;
  const links = yield* Machine.Links;
  const { started } = yield* Extensions.Extensions;
  const call = callOver(links);
  const moves = yield* Store.collection(Moves);
  const scope = yield* Effect.scope;
  const fibers = yield* FiberMap.make<string>();
  const ends: Ends = (each) => (each === machine ? here : over(call, each));

  const labelOf = (each: string) =>
    each === machine
      ? Effect.succeed(NodeOS.hostname())
      : links.list.pipe(
          saying,
          Effect.flatMap((all) => {
            const link = all.find((candidate) => candidate.machine === each);
            return link === undefined
              ? Effect.fail("This machine has no link to the machine the move goes to.")
              : Effect.succeed(link.label);
          }),
        );

  const saved = (move: Carried) => storeFailed(moves.put(move)).pipe(Effect.as(move));
  const attempt = (move: Carried) =>
    advance(ends, move, {
      giveUp: (why) => saved({ ...move, ending: { why } }),
      forget: (destination) =>
        ThreadMoves.retrying(() => destination.cancel({ key: move.key })).pipe(
          Effect.ignore,
          Effect.forkIn(scope),
        ),
    }).pipe(Effect.tap((outcome) => saved({ ...move, outcome })));

  const carry = (id: string) =>
    Effect.gen(function* () {
      for (;;) {
        const move = Option.getOrUndefined(yield* moves.get(id));
        if (move === undefined || move.outcome !== undefined) return;
        const error = yield* attempt(move).pipe(Effect.as(undefined), Effect.catch(Effect.succeed));
        if (error === undefined) return;
        yield* Effect.logDebug("threads.chat-move.waiting", { id, why: error.message });
        yield* Effect.sleep(ASK_AGAIN);
      }
    }).pipe(
      Effect.catchCause((cause) => Effect.logError("A move stopped until the next start", cause)),
    );
  const launch = (id: string) => FiberMap.run(fibers, id, carry(id));

  const kept = (key: Key) => moves.get(idOf(key)).pipe(saying, Effect.map(Option.getOrUndefined));
  const begin = (key: Key, to: string) =>
    Effect.gen(function* () {
      if (to === key.source) return yield* Effect.fail("It is on that machine already.");
      return {
        id: idOf(key),
        key,
        to: { machine: to, label: yield* labelOf(to) },
        at: yield* Clock.currentTimeMillis,
      } satisfies Carried;
    });

  const implementation: Moving.Carrier = {
    start: (key, to) =>
      Effect.gen(function* () {
        const move = yield* begin(key, to);
        yield* saying(twice(() => ends(to).standing({ key })));
        yield* saying(moves.put(move));
        yield* ThreadMoves.retrying(() => ends(key.source).leave({ key, to: move.to })).pipe(
          Effect.tapError((error) =>
            Effect.ignore(
              error._tag === "Unknown"
                ? Effect.andThen(moves.put({ ...move, ending: {} }), launch(move.id))
                : moves.delete(move.id),
            ),
          ),
          saying,
        );
        yield* launch(move.id);
      }),
    resume: (key, to) =>
      Effect.gen(function* () {
        const move: Carried = (yield* kept(key)) ?? (yield* begin(key, to));
        if (move.outcome !== undefined) return;
        yield* saying(twice(() => ends(key.source).standing({ key })));
        yield* saying(moves.put(move));
        yield* launch(move.id);
      }),
    cancel: (key, to) =>
      Effect.gen(function* () {
        const before = yield* kept(key);
        if (before?.outcome !== undefined) return before.outcome;
        const move: Carried = before ?? (yield* begin(key, to));
        yield* FiberMap.remove(fibers, move.id);
        return yield* attempt({ ...move, ending: move.ending ?? {} }).pipe(
          Effect.tapError(() =>
            before === undefined ? Effect.void : Effect.asVoid(launch(move.id)),
          ),
          saying,
        );
      }),
    settled: (key, seconds) =>
      moves.watch({ where: { id: idOf(key) } }).pipe(
        Stream.flatMap(({ item }) => {
          const seen =
            item._tag === "Snapshot" ? item.documents : item._tag === "Put" ? [item.document] : [];
          return Stream.fromIterable(
            seen.flatMap(({ outcome }) => (outcome === undefined ? [] : [outcome])),
          );
        }),
        Stream.runHead,
        Effect.timeoutOption(`${seconds} seconds`),
        Effect.map((found) => Option.getOrUndefined(Option.flatten(found))),
        Effect.orElseSucceed(() => undefined),
      ),
  };
  yield* ExtensionPoint.offer(Moving.carrier, {
    descriptor: { title: "Threads" },
    implementation,
  });

  yield* started.pipe(
    Effect.andThen(
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        for (const { id, at, outcome } of yield* moves.query()) {
          if (outcome === undefined) yield* launch(id);
          else if (now - at > ENDED_KEPT_MS) yield* moves.delete(id);
        }
      }),
    ),
    Effect.catchCause((cause) => Effect.logError("Could not read the moves carried here", cause)),
    Effect.forkScoped,
  );
});
