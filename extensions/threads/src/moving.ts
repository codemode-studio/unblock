import type { AccessLevel } from "@unblock/contracts/caller";
import { ExtensionPoint } from "@unblock/sdk";
import type * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import type { Descriptor } from "./workspaces.ts";

/** One move of something that lives on one machine and has a chat, such as a bot. */
export const Key = Schema.Struct({
  /** The machine it leaves. */
  source: Schema.String,
  /** The extension that keeps it, on both machines. */
  extension: Schema.String,
  /** What the extension calls it on the machine it leaves. */
  reference: Schema.String,
  moveId: Schema.String.check(Schema.isPattern(/^[0-9a-f]{32}$/)),
});
export type Key = typeof Key.Type;

export const Place = Schema.Struct({ machine: Schema.String, label: Schema.String });
export type Place = typeof Place.Type;

/** Where a move stands on a machine: what the extension's own record there says. */
export const Standing = Schema.Union([
  Schema.TaggedStruct("Sending", {}),
  Schema.TaggedStruct("Confirming", {}),
  Schema.TaggedStruct("Left", { reference: Schema.String }),
  Schema.TaggedStruct("Incoming", {}),
  Schema.TaggedStruct("Arrived", { reference: Schema.String }),
  /** Never begun, given up or dropped. */
  Schema.TaggedStruct("None", {}),
]);
export type Standing = typeof Standing.Type;

export const Outcome = Schema.Union([
  /** It lives at the destination now, where it is called `reference`. */
  Schema.TaggedStruct("Arrived", { reference: Schema.String }),
  /** It stays where it was. `why` is there when the move failed rather than was cancelled. */
  Schema.TaggedStruct("Released", { why: Schema.optional(Schema.String) }),
]);
export type Outcome = typeof Outcome.Type;

export interface ImportedChat {
  readonly threadId: string;
  readonly projectId: string;
  /** A position in the old chat as one in this chat: its last message up to there, or null. */
  readonly positionOf: (old: number) => number | null;
}

/** What was sent, whole, with every file checked against its digest as it is read. */
export interface Parcel {
  readonly manifest: Schema.Json;
  /** Writes the folder that was sent to `folder`, whole or not at all; a repeat finds it there. */
  readonly writeFolder: (folder: string) => Effect.Effect<void, string>;
  /** Makes the chat that was sent, starting nothing. A repeat gives the same thread. */
  readonly importChat?: (input: {
    /** What the extension calls its owner here. */
    readonly reference: string;
    readonly folder: string;
    readonly title: string;
    readonly modelSelection: {
      readonly instanceId: string;
      readonly model: string;
      readonly options?: ReadonlyArray<{ readonly id: string; readonly value: string | boolean }>;
    };
    readonly accessMode: Exclude<AccessLevel, "read-only">;
  }) => Effect.Effect<ImportedChat, string>;
}

/** What an extension does as something it keeps moves. Each may be called again with the same key. */
export interface Movable {
  readonly standing: (key: Key) => Effect.Effect<Standing, string>;

  /** At the source: refuses new work, lets admitted work finish, then stands at Sending. */
  readonly leave: (key: Key, to: Place) => Effect.Effect<void, string>;
  /** What travels, read while nothing changes it. */
  readonly contents: (key: Key) => Effect.Effect<
    {
      readonly threadId: string | null;
      readonly folder: string;
      readonly manifest: Schema.Json;
    },
    string
  >;
  /** From Sending to Confirming, after which only the destination says how it ends. */
  readonly confirm: (key: Key) => Effect.Effect<void, string>;
  /** Back to work here, refused when it stands elsewhere than `from`. */
  readonly release: (
    key: Key,
    from: "Sending" | "Confirming",
    why: string | undefined,
  ) => Effect.Effect<void, string>;
  /** From Confirming to Left, then removes what is still here. */
  readonly left: (
    key: Key,
    to: Place & { readonly reference: string },
  ) => Effect.Effect<void, string>;

  /** At the destination: keeps it as Incoming, or refuses. */
  readonly arrive: (key: Key, parcel: Parcel) => Effect.Effect<void, string>;
  /** From Incoming to Arrived, in one write. Answers what it is called here. */
  readonly commit: (key: Key) => Effect.Effect<string, string>;
  /** Removes what an unfinished `arrive` or an Incoming one left, if anything. */
  readonly drop: (key: Key) => Effect.Effect<void, string>;
}

export const movable = ExtensionPoint.make<Descriptor, Movable>("threads/movable");

/** Carries a move between two machines, over this one's own links. Machines are named by their id. */
export interface Carrier {
  /** Answers once the source has stopped its work; the rest goes on in the background. */
  readonly start: (key: Key, to: string) => Effect.Effect<void, string>;
  /** Goes on with a move that this machine or another began. */
  readonly resume: (key: Key, to: string) => Effect.Effect<void, string>;
  /**
   * At once before the source confirms. After, the destination says how it ended, and this fails
   * while it doesn't answer.
   */
  readonly cancel: (key: Key, to: string) => Effect.Effect<Outcome, string>;
  /** How a move carried here ended, waited for up to `seconds`; undefined while it goes on. */
  readonly settled: (key: Key, seconds: number) => Effect.Effect<Outcome | undefined>;
}

export const carrier = ExtensionPoint.make<Descriptor, Carrier>("threads/carrier");
