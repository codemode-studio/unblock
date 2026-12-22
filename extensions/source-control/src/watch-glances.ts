import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";

/** What a host says in one small request about whether a pull request changed. */
export interface Fingerprint {
  readonly status: string;
  readonly remarks: string;
}

/** A full read is due this long after the last: an edited review comment moves no fingerprint. */
const FULL_READ_MS = 30 * 60 * 1_000;
const KEPT_MOST = 500;

interface Glance<A> extends Fingerprint {
  readonly readAt: number;
  readonly read: A;
}

/**
 * Reads a watched pull request in full only when its fingerprint moved. While
 * checks run it is read in full each time, since one can finish as another
 * starts and leave the counts as they were.
 */
export const make = <A extends { readonly open: boolean; readonly running: boolean }>() => {
  const glances = new Map<string, Glance<A>>();
  return {
    read: <E, R, R2>(input: {
      readonly key: string;
      readonly fresh: boolean;
      /** Null when the host could not say. */
      readonly fingerprint: Effect.Effect<Fingerprint | null, never, R>;
      readonly full: Effect.Effect<A, E, R2>;
    }): Effect.Effect<{ readonly read: A; readonly glanced: boolean }, E, R | R2> =>
      Effect.gen(function* () {
        const last = glances.get(input.key);
        const now = yield* Clock.currentTimeMillis;
        let asked: Fingerprint | null | undefined;
        if (
          last !== undefined &&
          !input.fresh &&
          !last.read.running &&
          now - last.readAt < FULL_READ_MS
        ) {
          asked = yield* input.fingerprint;
          if (asked?.status === last.status && asked.remarks === last.remarks) {
            return { read: last.read, glanced: true };
          }
        }
        // Asked for before the read is back, so a change made meanwhile moves the next fingerprint.
        const [current, read] = yield* Effect.all(
          [asked === undefined ? input.fingerprint : Effect.succeed(asked), input.full],
          { concurrency: 2 },
        );
        glances.delete(input.key);
        if (current !== null && read.open) {
          glances.set(input.key, { ...current, readAt: now, read });
          const oldest = glances.keys().next().value;
          if (glances.size > KEPT_MOST && oldest !== undefined) glances.delete(oldest);
        }
        return { read, glanced: current !== null };
      }),
  };
};
