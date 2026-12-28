import * as Effect from "effect/Effect";

import type { Ground, Placing } from "../src/placing.ts";

type Step = <A>(run: () => A) => Effect.Effect<A>;

/** One extension on a pretend computer. A tree stands for the files it is of. */
export interface Place {
  /** What is recorded, in the folder and staged. */
  head?: string | undefined;
  folder?: string | undefined;
  staged?: string | undefined;
  source?: string | undefined;
  on: boolean;
  /** Off for crashing, with the person's choice. */
  crashed?: { readonly on: boolean } | undefined;
  running?: string | undefined;
  placing?: Placing | undefined;
  /** The changes a person finds listed. */
  readonly listed: Set<string>;
}

export const empty = (): Place => ({ on: false, listed: new Set() });

/**
 * The real order of steps over a pretend computer. `starts` hears each time code would run and
 * says why it doesn't start.
 */
export const ground = (
  at: Place,
  step: Step,
  starts: (tree: string, source: string | undefined) => string | undefined,
): Ground => {
  const load = () => {
    const problem =
      at.on && at.folder !== undefined ? starts(at.folder, at.source) : "nothing is on";
    if (problem === undefined) at.running = at.folder;
    else if (!at.on || at.folder === undefined) at.running = undefined;
    return at.on ? problem : undefined;
  };
  const fallible = <A>(run: () => A | { readonly message: string }) =>
    Effect.flatMap(step(run), (made) =>
      typeof made === "object" && made !== null && "message" in made
        ? Effect.fail(made)
        : Effect.succeed(made as A),
    );
  const turn = (_: string, on: boolean) =>
    fallible(() => {
      const before = at.on;
      at.on = on;
      const message = on === before && at.running !== undefined ? undefined : load();
      if (message === undefined) return undefined;
      at.on = before;
      return { message };
    });
  return {
    note: (placing) => step(() => void (at.placing = placing)),
    forget: () =>
      Effect.andThen(
        step(() => void (at.staged = undefined)),
        step(() => void (at.placing = undefined)),
      ),
    recorded: () => step(() => at.head),
    present: () => step(() => at.folder),
    stageRecorded: () => step(() => void (at.staged = at.head)),
    swap: () =>
      Effect.gen(function* () {
        const aside = yield* step(() => {
          const old = at.folder;
          at.folder = undefined;
          return old;
        });
        yield* step(() => void (at.folder = at.staged));
        yield* step(() => void (at.staged = aside));
        return yield* step(load);
      }),
    moveIn: () =>
      Effect.andThen(
        step(() => void (at.on = false)),
        step(() => {
          at.folder = at.staged;
          at.staged = undefined;
        }),
      ),
    moveOut: () =>
      step(() => {
        at.folder = undefined;
        at.running = undefined;
      }),
    discard: () =>
      step(() => {
        at.folder = undefined;
        at.running = undefined;
        at.on = false;
      }),
    turn,
    leaveOff: (id, on) =>
      Effect.andThen(
        step(() => void (at.crashed = { on })),
        Effect.orDie(turn(id, false)),
      ),
    lift: () => step(() => void (at.crashed = undefined)),
    setSource: (_, source) => step(() => void (at.source = source?.url)),
    record: () => step(() => void (at.head = at.folder)),
    list: ({ tree, was }) =>
      step(() => {
        if (tree !== was.tree) at.listed.add(`${was.tree} to ${tree}`);
      }),
  };
};
