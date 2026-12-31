import { ConnectionBusy, type KernelStarting, KernelStopping } from "@unblock/contracts/kernel";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

/** The most calls one connection may have waiting for the kernel to start. */
export const WAITING_PER_CONNECTION = 64;
/** The most calls all connections together may have waiting for the kernel to start. */
export const WAITING_IN_ALL = 1024;
/** The longest what nobody waits for is put off for the streams held at start. */
const ANSWERED_WITHIN = "1 second";

/**
 * Whether the kernel has started: every extension found at start has loaded
 * or failed. The protocol answers from the moment it accepts connections,
 * and what reads extensions' commands and streams goes through `gate`, which
 * holds it until then.
 */
export class Start extends Context.Service<
  Start,
  {
    /** How far the start is, or undefined once the kernel has started. */
    readonly progress: Effect.Effect<KernelStarting | undefined>;
    /** Completes once the kernel has started, or fails once it stops before that. */
    readonly started: Effect.Effect<void, KernelStopping>;
    /**
     * Completes once the kernel has started and every stream it held has sent its first item, so
     * what a window shows comes before work nobody waits for. A stream that stays silent puts it
     * off by a second at most.
     */
    readonly answered: Effect.Effect<void, KernelStopping>;
    /**
     * `self` after the kernel has started, and at once when it already has.
     * A call waits as one of `connection`'s, and is refused past the caps.
     */
    readonly gate: <A, E, R>(
      connection: unknown,
      self: Effect.Effect<A, E, R>,
    ) => Effect.Effect<A, E | ConnectionBusy | KernelStopping, R>;
    readonly gateStream: <A, E, R>(
      connection: unknown,
      self: Stream.Stream<A, E, R>,
    ) => Stream.Stream<A, E | ConnectionBusy | KernelStopping, R>;
    /** For the extension host: how many extensions the start loads. */
    readonly expect: (extensions: number) => Effect.Effect<void>;
    /** For the extension host: one more has loaded or failed. */
    readonly loadedOne: Effect.Effect<void>;
    /** For the extension host: the kernel has started. */
    readonly finish: Effect.Effect<void>;
    /** The kernel is stopping: what still waits for the start fails with `KernelStopping`. */
    readonly stop: Effect.Effect<void>;
  }
>()("unblock/kernel/Start") {}

export const make = Effect.gen(function* () {
  const done = yield* Deferred.make<void, KernelStopping>();
  let open = false;
  let stopped = false;
  let extensions = 0;
  let loaded = 0;
  let waitingInAll = 0;
  const waitingBy = new Map<unknown, number>();
  const unanswered = new Set<object>();
  const allAnswered = yield* Deferred.make<void>();
  const answer = (stream: object) =>
    Effect.suspend(() =>
      unanswered.delete(stream) && open && unanswered.size === 0
        ? Deferred.succeed(allAnswered, undefined)
        : Effect.void,
    );

  const wait = (connection: unknown) =>
    Effect.suspend((): Effect.Effect<void, ConnectionBusy | KernelStopping> => {
      if (open) return Effect.void;
      if (stopped) return Effect.fail(new KernelStopping());
      if (waitingInAll >= WAITING_IN_ALL) {
        return Effect.fail(new ConnectionBusy({ limit: "starting", count: waitingInAll }));
      }
      const mine = waitingBy.get(connection) ?? 0;
      if (mine >= WAITING_PER_CONNECTION) {
        return Effect.fail(new ConnectionBusy({ limit: "starting", count: mine }));
      }
      waitingInAll += 1;
      waitingBy.set(connection, mine + 1);
      return Deferred.await(done).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            waitingInAll -= 1;
            const left = (waitingBy.get(connection) ?? 1) - 1;
            if (left === 0) waitingBy.delete(connection);
            else waitingBy.set(connection, left);
          }),
        ),
      );
    });

  return Start.of({
    progress: Effect.sync(() => (open ? undefined : { extensions, loaded })),
    started: Deferred.await(done),
    answered: Effect.andThen(
      Deferred.await(done),
      Effect.asVoid(Effect.timeoutOption(Deferred.await(allAnswered), ANSWERED_WITHIN)),
    ),
    gate: (connection, self) => (open ? self : Effect.andThen(wait(connection), self)),
    gateStream: (connection, self) =>
      open
        ? self
        : Stream.suspend(() => {
            const stream = {};
            unanswered.add(stream);
            return Stream.unwrap(Effect.as(wait(connection), self)).pipe(
              Stream.onFirst(() => answer(stream)),
              Stream.ensuring(answer(stream)),
            );
          }),
    expect: (count) =>
      Effect.sync(() => {
        extensions = count;
      }),
    loadedOne: Effect.sync(() => {
      loaded += 1;
    }),
    finish: Effect.flatMap(Deferred.succeed(done, undefined), (finished) => {
      if (finished) open = true;
      return open && unanswered.size === 0 ? Deferred.succeed(allAnswered, undefined) : Effect.void;
    }),
    stop: Effect.map(Deferred.fail(done, new KernelStopping()), (failed) => {
      if (failed) stopped = true;
    }),
  });
});

export const layer = Layer.effect(Start, make);

/**
 * Fails the calls still waiting for a start once the kernel stops. Built
 * after the transports, so it runs before they close and each waiting call
 * gets `KernelStopping` rather than a closed connection.
 */
export const stopsWaiting = Layer.effectDiscard(
  Effect.flatMap(Start, (start) => Effect.addFinalizer(() => start.stop)),
);
