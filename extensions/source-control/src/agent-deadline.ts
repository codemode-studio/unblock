import * as Effect from "effect/Effect";

const DEADLINE = "3 seconds";

/**
 * The variables `chosen` gives a thread's agent in `folder`, or `fallback`
 * when choosing them fails or takes over the deadline, so an agent never
 * waits on a code host's command to start.
 */
export const withinDeadline = <E, R>(
  folder: string,
  chosen: Effect.Effect<Readonly<Record<string, string>>, E, R>,
  fallback: Readonly<Record<string, string>>,
) =>
  chosen.pipe(
    Effect.timeoutOrElse({
      duration: DEADLINE,
      orElse: () =>
        Effect.logWarning(
          `A thread's agent in ${folder} acts as no account: choosing one took over ${DEADLINE}.`,
        ).pipe(Effect.as(fallback)),
    }),
    Effect.catchCause((cause) =>
      Effect.logWarning(
        `A thread's agent in ${folder} acts as no account: choosing one failed.`,
        cause,
      ).pipe(Effect.as(fallback)),
    ),
  );
