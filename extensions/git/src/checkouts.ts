import type { Caller } from "@unblock/contracts/caller";
import type { Command } from "@unblock/sdk";
import { ExtensionPoint } from "@unblock/sdk";
import type * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

/** Git's rule for which repositories a caller may name, which git offers and no other extension can supply. */
export const Descriptor = Schema.Struct({ title: Schema.String });
export type Descriptor = typeof Descriptor.Type;

export interface Implementation {
  /**
   * The real path of `folder` and the top folder of its repository, when
   * `caller` may read that repository; otherwise why not.
   */
  readonly repository: (
    folder: string,
    caller: Caller,
  ) => Effect.Effect<{ readonly folder: string; readonly root: string }, Command.Failure>;
  /** The threads running now in `root`, a repository's top folder, or in a folder inside it. */
  readonly running: (root: string) => Effect.Effect<ReadonlyArray<string>>;
  /**
   * Runs `effect`, which changes the files of the checkout at `root`, as
   * git.switch does: holding the checkout's lease and refused while work
   * other than the caller's own thread runs there.
   */
  readonly exclusive: <A, E, R>(
    root: string,
    caller: Caller,
    action: string,
    effect: Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, E | Command.Failure, R>;
}

export const point = ExtensionPoint.make<Descriptor, Implementation>("git/checkouts");
