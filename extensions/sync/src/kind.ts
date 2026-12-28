import { ExtensionPoint } from "@unblock/sdk";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as Stream from "effect/Stream";
import * as Struct from "effect/Struct";

export class SyncFailed extends Schema.TaggedError<SyncFailed>()("SyncFailed", {
  reason: Schema.String,
}) {
  override get message() {
    return this.reason;
  }
}

export interface Listed {
  readonly title: string;
  readonly value?: unknown;
  /** Why what is here can't be shared. It is then neither an edit nor a removal. */
  readonly held?: string;
  /**
   * Which thing here this is, for one that each computer has or hasn't by itself, as a project is.
   * Null is none: that takes it away nowhere, and what is shared is offered. One that comes here
   * takes what is shared.
   */
  readonly here?: string | null;
  /** When it is taken away elsewhere it stays here, not shared anymore. */
  readonly stays?: true;
  /** Where one that isn't here can be had, which offers it to people here. */
  readonly address?: string;
  readonly needs?: typeof Needs.Type;
}

/** What a person has to let run first. */
export const Approval = Schema.Struct({
  /** Names the exact files, as what they run. Any other hash is something else to approve. */
  hash: Schema.String,
  /** The Git address and branch they come from, kept apart from the rest. Without it they run as the person's own code. */
  git: Schema.optionalKey(
    Schema.Struct({
      address: Schema.String,
      /** Where the version here comes from, when that is somewhere else. */
      before: Schema.optionalKey(Schema.String),
    }),
  ),
  /** The exact commands it runs, for one that has no files to look at. */
  runs: Schema.optionalKey(Schema.Array(Schema.String)),
  /** The address that agents send what they work on. */
  sends: Schema.optionalKey(Schema.String),
  /** The names of the variables or headers it takes, `+` and `-` before those that are new or gone. */
  takes: Schema.optionalKey(Schema.Array(Schema.String)),
  /** It is off where it comes from, so approving it doesn't turn it on. */
  isOff: Schema.optionalKey(Schema.Literal(true)),
});

/** The values that what is here doesn't start without, by name, and what exactly they are for. */
export const Needs = Schema.Struct({
  values: Schema.Array(Schema.String),
  ...Struct.pick(Approval.fields, ["hash", "runs", "sends"]),
});

/** Why a value can't be here for now, and what a person has to approve first. */
export interface Held {
  readonly held: string;
  readonly approval?: typeof Approval.Type | undefined;
}

/** What one feature shares. Its keys are `<kind>/<id>`. */
export interface Kind {
  /**
   * What this version can share, by id, with its value here. One of the `known` ids that is left
   * out, as when its extension is off, is kept and passed on but never put in place or taken for
   * removed. With `isKept` it is what sync goes by from now on, so what it depends on can be noted.
   */
  readonly list: (
    known: ReadonlyArray<string>,
    isKept?: boolean,
  ) => Effect.Effect<ReadonlyMap<string, Listed>, SyncFailed>;
  /**
   * Puts `value` in place only while `expected` is there. Undefined is nothing. It answers "changed"
   * when something else is, or why the value can't be here for now.
   */
  readonly replace: (
    id: string,
    expected: unknown,
    value: unknown,
  ) => Effect.Effect<"saved" | "changed" | Held, SyncFailed>;
  /** Each time `list` or `replace` may answer something else. */
  readonly changed?: Stream.Stream<unknown>;
  /** Lets what `hash` names run here, for a kind that has something to approve. */
  readonly approve?: (id: string, hash: string) => Effect.Effect<void, SyncFailed>;
  /** What `value` changes against another one, or against what is here, as a patch. */
  readonly diff?: (
    id: string,
    value: unknown,
    against?: { readonly value: unknown },
  ) => Effect.Effect<string, SyncFailed>;
  /** The files values name by hash, for a kind whose values are too large to travel in an entry. */
  readonly files?: Files;
}

export interface Files {
  /**
   * Says which values anyone here waits for or has. Work on any other ends. It answers the hashes
   * of the files that should come from another computer.
   */
  readonly want: (
    values: ReadonlyArray<{ readonly id: string; readonly value: unknown }>,
  ) => Effect.Effect<ReadonlyArray<string>, SyncFailed>;
  readonly read: (hash: string) => Effect.Effect<Uint8Array | undefined, SyncFailed>;
  /** Keeps `bytes` for those that miss it, or fails when they aren't what `hash` names. */
  readonly write: (hash: string, bytes: Uint8Array) => Effect.Effect<void, SyncFailed>;
}

export const point = ExtensionPoint.make<{ readonly id: string }, Kind>("sync/kind");

/** The most one value's files may take, as they travel. */
export const FILES_MOST = 12 * 1024 * 1024;

export const hold = (held: string, approval?: Held["approval"]): Held => ({ held, approval });
export const NEEDS_APPROVAL = "Needs approval before it runs here.";
export const unreadable = hold("This version of Unblock can't read it. Update Unblock here.");
export const missingAgent = (agent: string) =>
  `The agent ${agent} isn't on this computer. Add it here under that id.`;

/** Reads a value that arrived, or nothing when this version would lose a part of it. */
export const reader = <A, I>(schema: Schema.Codec<A, I>) => {
  const [decode, encode] = [Schema.decodeUnknownOption(schema), Schema.encodeSync(schema)];
  return (value: unknown) =>
    Option.getOrUndefined(
      Option.filter(decode(value), (read) => Equal.equals(encode(read), value)),
    );
};

/** `text` with nothing in it that a person who reads it wouldn't see. */
export const plainly = (text: string) =>
  text.replace(/[\p{C}\p{Zl}\p{Zp}]/gu, (each) => `\\u{${each.codePointAt(0)?.toString(16)}}`);

/**
 * Runs `effect` in a fiber of its own. Unloading an extension waits for the fibers it interrupts
 * and holds up every load meanwhile, so one that is loading something would never end.
 */
export const toItsEnd = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.flatMap(Effect.forkDetach(effect), Fiber.join);
