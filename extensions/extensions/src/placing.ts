import * as NodeCrypto from "node:crypto";

import { ExtensionId } from "@unblock/contracts/extension";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { Source } from "./updates.ts";

/** A version on its way in, noted before the first step so the next start can tell how far it got. */
export const Placing = Schema.Struct({
  extension: ExtensionId,
  /** The Git tree its files are recorded as. A removal has none. */
  tree: Schema.optionalKey(Schema.String),
  on: Schema.Boolean,
  source: Schema.optionalKey(Source),
  title: Schema.String,
  /** Where a removal keeps the folder. */
  aside: Schema.optionalKey(Schema.String),
  was: Schema.Struct({
    tree: Schema.optionalKey(Schema.String),
    on: Schema.Boolean,
    source: Schema.optionalKey(Source),
    /** It is off here for crashing, whatever the person chose. */
    crashed: Schema.Boolean,
  }),
});
export type Placing = typeof Placing.Type;

type Step<A = void> = Effect.Effect<A, { readonly message: string }>;

/** What can be done to an extension's folder and records, one step each. */
export interface Ground {
  readonly note: (placing: Placing) => Step;
  readonly forget: (id: ExtensionId) => Step;
  /** The trees of what is recorded and of what is in the folder. */
  readonly recorded: (id: ExtensionId) => Step<string | undefined>;
  readonly present: (id: ExtensionId) => Step<string | undefined>;
  /** Stages what is recorded. The new version was staged before it was noted. */
  readonly stageRecorded: (id: ExtensionId) => Step;
  /** Trades the staged folder for the one there and loads it. It answers why that didn't start. */
  readonly swap: (id: ExtensionId) => Step<string | undefined>;
  /** Puts the staged folder where none is, turned off. */
  readonly moveIn: (id: ExtensionId) => Step;
  readonly moveOut: (placing: Placing) => Step;
  readonly discard: (id: ExtensionId) => Step;
  readonly turn: (id: ExtensionId, on: boolean) => Step;
  /** Keeps the version here off for crashing, while the person's choice is `on`. */
  readonly leaveOff: (id: ExtensionId, on: boolean) => Step;
  /** Forgets the crash of a version that isn't here anymore. */
  readonly lift: (id: ExtensionId) => Step;
  readonly setSource: (id: ExtensionId, source: Source | undefined) => Step;
  /** Records the folder as it is, or fails when that isn't the noted tree. */
  readonly record: (placing: Placing) => Step;
  /** Lists the change that was recorded, once. */
  readonly list: (placing: Placing) => Step;
}

/** What an extension runs as: the person's own code, or that of one Git address, kept apart. */
export const OWN = "own";
export const asOf = (origin: Pick<Source, "url" | "ref"> | undefined) =>
  origin === undefined ? OWN : `git ${origin.url} ${origin.ref.kind} ${origin.ref.name}`;

/** What a person approves: exact files as what they run, so either one that changes asks again. */
export const approvalOf = (files: string, as: string) =>
  NodeCrypto.createHash("sha256")
    .update(JSON.stringify([files, as]))
    .digest("hex");

/** Whether `next` runs code that isn't running here. Turning on what is off does. */
export const runsMore = (
  here: { readonly on: boolean } | undefined,
  next: { readonly on: boolean },
  isSame: boolean,
) => !isSame || (next.on && here?.on !== true);

/** Whether recording a version lets it run here: only when a person did, and it was running. */
export const recordingAllows = (byPerson: boolean, on: boolean) => byPerson && on;

/**
 * What an extension's folder and record say about it. "unclear" is work under way, a lost folder
 * or one that hasn't loaded, which is neither an edit nor a removal.
 */
export const standing = (at: {
  readonly recorded: boolean;
  readonly folder: boolean;
  readonly loaded: boolean;
  readonly placing: boolean;
}) => {
  if (at.placing) return "unclear";
  if (at.recorded) return at.folder && at.loaded ? "here" : "unclear";
  return at.folder ? "unrecorded" : "none";
};

const forward = Effect.fnUntraced(function* (ground: Ground, placing: Placing) {
  yield* ground.setSource(placing.extension, placing.source);
  if (placing.tree !== placing.was.tree) yield* ground.lift(placing.extension);
  yield* ground.list(placing);
  yield* ground.forget(placing.extension);
});

/**
 * Puts back what was here, except where a person has changed the folder since. Unless `isTurned`,
 * nothing turned it on or off on the way, so if it changed, a person did.
 */
const back = Effect.fnUntraced(function* (
  ground: Ground,
  { extension: id, tree, was }: Placing,
  isTurned = true,
) {
  if (was.crashed) yield* Effect.ignore(ground.leaveOff(id, was.on));
  const now = yield* ground.present(id);
  if (was.tree === undefined) {
    if (now !== undefined && now === tree) yield* ground.discard(id);
  } else if (now === undefined || (now === tree && now !== was.tree)) {
    yield* ground.stageRecorded(id);
    if (!was.on) yield* ground.turn(id, false);
    yield* now === undefined ? ground.moveIn(id) : ground.swap(id);
  }
  yield* ground.setSource(id, was.source);
  // One that doesn't start again is off for that, not because the person said so.
  if (was.tree !== undefined && !was.crashed && isTurned) {
    yield* Effect.catch(ground.turn(id, was.on), () => ground.leaveOff(id, was.on));
  }
  yield* ground.forget(id);
});

/** Ends what a stopped kernel left half done: finished if it was recorded, taken back if not. */
export const recover = Effect.fnUntraced(function* (ground: Ground, placing: Placing) {
  const recorded = yield* ground.recorded(placing.extension);
  const isDone = recorded === placing.tree && recorded !== placing.was.tree;
  yield* (isDone ? forward : back)(ground, placing);
});

/** Puts a version in place, or leaves everything as it was and answers why. */
export const place = Effect.fnUntraced(function* (ground: Ground, placing: Placing) {
  const { extension: id, tree, on, source, was } = placing;
  yield* ground.note(placing);
  const placed = yield* Effect.result(
    Effect.gen(function* () {
      if (tree === undefined) {
        yield* ground.turn(id, false);
        yield* ground.moveOut(placing);
      } else {
        // Code from a Git server never loads before the kernel knows to keep it apart.
        yield* ground.setSource(id, source);
        if (was.tree === undefined) {
          yield* ground.moveIn(id);
          yield* ground.turn(id, on);
        } else {
          if (!on) yield* ground.turn(id, false);
          const problem = yield* ground.swap(id);
          if (problem !== undefined) return problem;
          // One that was running is on already, unless a person turned it off meanwhile.
          if (on && (!was.on || was.crashed)) yield* ground.turn(id, true);
        }
      }
      yield* ground.record(placing);
      return undefined;
    }),
  );
  const problem = placed._tag === "Failure" ? placed.failure.message : placed.success;
  if (problem === undefined) yield* forward(ground, placing);
  else yield* back(ground, placing, on !== was.on);
  return problem;
});
