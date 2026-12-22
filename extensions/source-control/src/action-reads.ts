import type {
  ProviderChangeRequestActivity,
  ProviderChangeRequestDetail,
  PullRequestProviderError,
} from "@unblock/source-control-core/server/PullRequestProvider";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";

const SHARED_MS = 3_000;

export interface PullRequestReader {
  readonly detail: Effect.Effect<ProviderChangeRequestDetail, PullRequestProviderError>;
  readonly activity: Effect.Effect<ProviderChangeRequestActivity, PullRequestProviderError>;
}

/**
 * An action on a pull request makes everything that shows it read it again at
 * once: the command's reply, its followers, and the threads that link or watch
 * it. They share one read of the pull request as the action left it.
 */
export const make = () => {
  const shared = new Map<string, { readonly until: number; readonly reader: PullRequestReader }>();
  return {
    /** Starts sharing what `reader` reads from now on, for the readers an action wakes. */
    after: (key: string, reader: PullRequestReader) =>
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        for (const [each, { until }] of shared) if (until <= now) shared.delete(each);
        const once: PullRequestReader = {
          detail: yield* Effect.cached(reader.detail),
          activity: yield* Effect.cached(reader.activity),
        };
        shared.set(key, { until: now + SHARED_MS, reader: once });
        return once;
      }),
    /** The read an action just made, or `reader` when there is none. */
    of: (key: string, reader: PullRequestReader) =>
      Effect.map(Clock.currentTimeMillis, (now) => {
        const known = shared.get(key);
        return known !== undefined && now < known.until ? known.reader : reader;
      }),
    forget: (key: string) => Effect.sync(() => void shared.delete(key)),
  };
};
