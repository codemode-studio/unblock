import { ExtensionPoint } from "@unblock/sdk";
import type * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as Stream from "effect/Stream";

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
   * removed.
   */
  readonly list: (
    known: ReadonlyArray<string>,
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
  readonly approve: (id: string, hash: string) => Effect.Effect<void, SyncFailed>;
  /** What `value` changes against another one, or against what is here, as a patch. */
  readonly diff: (
    id: string,
    value: unknown,
    against?: { readonly value: unknown },
  ) => Effect.Effect<string, SyncFailed>;
}

export const point = ExtensionPoint.make<{ readonly id: string }, Kind>("sync/kind");

/** The most one value's files may take, as they travel. */
export const FILES_MOST = 12 * 1024 * 1024;
