import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

/** The most events one subscriber may be behind before a fresh snapshot replaces them. */
export const BUFFER = 256;

const BEHIND = Symbol("behind");

/**
 * Events for subscribers that each hold at most `BUFFER` of them, so a client that stops reading
 * holds a bounded queue. One too far behind to take an event loses the ones it holds and reads a
 * fresh snapshot in their place, then the events after it.
 */
export const make = <A>() => {
  const feeds = new Set<Queue.Queue<A | typeof BEHIND>>();

  const publish = (event: A) =>
    Effect.suspend(() => {
      let behind: Array<Queue.Queue<A | typeof BEHIND>> | undefined;
      for (const feed of feeds) {
        if (!Queue.offerUnsafe(feed, event)) (behind ??= []).push(feed);
      }
      return behind === undefined
        ? Effect.void
        : Effect.forEach(
            behind,
            (feed) =>
              Effect.andThen(
                Queue.clear(feed),
                Effect.sync(() => void Queue.offerUnsafe(feed, BEHIND)),
              ),
            { discard: true },
          );
    });

  /**
   * `first` of a snapshot read once the subscriber is listening, then `each` of every event since.
   * When the subscriber fell behind, the snapshot is read again and `again` of it comes instead of
   * what it missed.
   */
  const subscribe = <S, B, E, R>(options: {
    readonly snapshot: Effect.Effect<S, E, R>;
    readonly first: (snapshot: S) => ReadonlyArray<B>;
    readonly again: (snapshot: S) => ReadonlyArray<B>;
    readonly each: (event: A, snapshot: S) => ReadonlyArray<B>;
  }): Stream.Stream<B, E, R> =>
    Stream.unwrap(
      Effect.gen(function* () {
        const feed = yield* Effect.acquireRelease(
          Effect.map(Queue.bounded<A | typeof BEHIND>(BUFFER), (queue) => {
            feeds.add(queue);
            return queue;
          }),
          (queue) => Effect.sync(() => feeds.delete(queue)),
        );
        let snapshot = yield* options.snapshot;
        const live = Stream.fromQueue(feed).pipe(
          Stream.mapEffect((event) =>
            event === BEHIND
              ? Effect.map(options.snapshot, (fresh) => {
                  snapshot = fresh;
                  return options.again(fresh);
                })
              : Effect.succeed(options.each(event, snapshot)),
          ),
          Stream.flattenIterable,
        );
        return Stream.concat(Stream.fromIterable(options.first(snapshot)), live);
      }),
    );

  return { publish, subscribe };
};
