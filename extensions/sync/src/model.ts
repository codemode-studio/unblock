import { MachineId } from "@unblock/contracts/machine";
import { Collection } from "@unblock/sdk";
import * as Schema from "effect/Schema";

import { Entry, Sibling, Stamp } from "./entry.ts";
import { Approval, Needs } from "./kind.ts";

/** Raised when an older Unblock could misread what this one sends. */
export const FORMAT = 1;

/**
 * The kinds of setup there are, each with the extension that shares it. One whose extension isn't
 * loaded is still kept and passed on.
 */
export const KINDS: ReadonlyMap<string, string> = new Map([
  ["settings", "sync"],
  ["extensions", "extensions"],
  ["projects", "projects"],
  ["project-scripts", "projects"],
  ["automations", "automations"],
  ["bots", "bots"],
  ["mcp-servers", "mcp-servers"],
]);

export const Keyed = Schema.Struct({ key: Schema.String, entry: Entry });
export type Keyed = typeof Keyed.Type;

/** A write put in place on this computer, with the value it took the place of. */
const Change = Schema.Struct({
  ...Sibling.fields,
  before: Schema.optionalKey(Schema.Unknown),
  undone: Schema.optionalKey(Schema.Literal(true)),
});

/** One shared key. Only its entry travels. The rest says how this computer stands to it. */
export const State = Schema.Struct({
  ...Keyed.fields,
  /** The value here when we last looked. Any other value is an edit made here since. */
  base: Schema.optionalKey(Schema.Unknown),
  /** The writes that value came from, which an edit here replaces. */
  on: Schema.Array(Stamp),
  /** The write being put in place. Found after a crash, it tells our own work from an edit. */
  doing: Schema.optionalKey(Sibling),
  /** Why the value in force isn't in place here. */
  held: Schema.optionalKey(Schema.String),
  approval: Schema.optionalKey(Approval),
  separate: Schema.optionalKey(Schema.Literal(true)),
  /** Which thing here it was at the last look, for one each computer has or hasn't by itself. */
  here: Schema.optionalKey(Schema.NullOr(Schema.String)),
  /** That thing came here since, and what is shared isn't in place in it yet. */
  isNew: Schema.optionalKey(Schema.Literal(true)),
  changes: Schema.Array(Change),
});
export type State = typeof State.Type;

export const States = Collection.make("states", { schema: State, key: "key" });

/** A computer sync is on with. */
export const Peer = Schema.Struct({
  machine: MachineId,
  name: Schema.String,
  /** This computer holds the link and does both directions over it. */
  drives: Schema.Boolean,
});
export type Peer = typeof Peer.Type;

export const Peers = Collection.make("peers", { schema: Peer, key: "machine" });

/** Which copy of a home a database is, and the file it was in when it was named. */
export const Copy = Schema.Struct({ id: Schema.String, file: Schema.String });

const Row = Schema.Struct({ key: Schema.String, title: Schema.String });

export const Side = Schema.Literals(["here", "there"]);
export type Side = typeof Side.Type;

export const Preview = Schema.Struct({
  machine: MachineId,
  name: Schema.String,
  /** How many things of each kind, such as `settings`, each computer has to share. */
  here: Schema.Record(Schema.String, Schema.Int),
  there: Schema.Record(Schema.String, Schema.Int),
  /** What both have with different values. Turning sync on needs `prefer` when there are any. */
  differing: Schema.Array(
    Schema.Struct({
      ...Row.fields,
      here: Schema.optionalKey(Schema.Unknown),
      there: Schema.optionalKey(Schema.Unknown),
    }),
  ),
});

export const Status = Schema.Struct({
  machines: Schema.Array(
    Schema.Struct({
      machine: MachineId,
      name: Schema.String,
      state: Schema.Literals(["on", "away", "stopped"]),
      /** Why it stopped. */
      reason: Schema.optionalKey(Schema.String),
    }),
  ),
  choices: Schema.Array(
    Schema.Struct({
      ...Row.fields,
      /** The value in force first. One without a value is a removal. */
      choices: Schema.Array(
        Schema.Struct({
          id: Schema.String,
          /** Tells computers with the same name apart. */
          of: Schema.String,
          from: Schema.String,
          at: Schema.Int,
          here: Schema.Boolean,
          inForce: Schema.Boolean,
          value: Schema.optionalKey(Schema.Unknown),
        }),
      ),
    }),
  ),
  /** What isn't put in place here or sent for now, with the reason. */
  held: Schema.Array(
    Schema.Struct({
      ...Row.fields,
      reason: Schema.String,
      /** Set when it waits for a person to approve it, with the computer it came from. */
      approval: Schema.optionalKey(
        Schema.Struct({ ...Approval.fields, from: Schema.String, at: Schema.Int }),
      ),
      /** Set when it is in place and only misses values, which a person here can give it. */
      needs: Schema.optionalKey(Needs),
    }),
  ),
  /** What other computers have and this one doesn't, which someone here can add. */
  offers: Schema.Array(
    Schema.Struct({
      ...Row.fields,
      from: Schema.String,
      at: Schema.Int,
      value: Schema.Unknown,
      /** Where a copy can be had, which this computer may reach another way. */
      address: Schema.String,
    }),
  ),
  separate: Schema.Array(Row),
  /** Newest first. */
  changes: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      ...Row.fields,
      from: Schema.String,
      at: Schema.Int,
      here: Schema.Boolean,
      before: Schema.optionalKey(Schema.Unknown),
      after: Schema.optionalKey(Schema.Unknown),
      /** It is the latest change of its key and its value is still in place. */
      undoable: Schema.Boolean,
      undone: Schema.Boolean,
    }),
  ),
});
export type Status = typeof Status.Type;
