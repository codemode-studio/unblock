import * as Schema from "effect/Schema";

export const PERIODS = { "24h": 1, "7d": 7, "30d": 30, "90d": 90 } as const;
export const Period = Schema.Literals(["24h", "7d", "30d", "90d"]);
export type Period = typeof Period.Type;

const ByType = <A>(each: Schema.Codec<A>) =>
  Schema.Struct({ input: each, cacheRead: each, cacheWrite: each, output: each });

export const Row = Schema.Struct({
  /** The hour or day this is for, one of `starts`. */
  at: Schema.String,
  agent: Schema.String,
  model: Schema.String,
  tokens: ByType(Schema.Int),
  /** At API prices, in US dollars. */
  costUsd: Schema.Number,
  costByType: ByType(Schema.Number),
  /** What the same input would have cost more without the cache. */
  savedUsd: Schema.Number,
  /** Tokens of models without a known price, which `costUsd` leaves out. */
  unpricedTokens: Schema.Int,
});
export type Row = typeof Row.Type;

export const Read = Schema.Struct({
  readAt: Schema.Int,
  /** Each hour, as an instant, or each day of the period, oldest first. */
  starts: Schema.Array(Schema.String),
  rows: Schema.Array(Row),
  agents: Schema.Array(
    Schema.Struct({
      agent: Schema.String,
      /** Session files that could not be read, so its numbers are too low. */
      unreadFiles: Schema.Int,
    }),
  ),
  /** When the prices are from; missing when there are none. */
  pricesAt: Schema.optional(Schema.Int),
});
export type Read = typeof Read.Type;
