import * as Equal from "effect/Equal";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as Entry from "./entry.ts";
import type { Listed } from "./kind.ts";
import { Keyed, KINDS, type State, type Status } from "./model.ts";

type Change = State["changes"][number];
type Known = ReadonlyMap<string, Listed>;

const CHANGES_PER_KEY = 20;
const CHANGES_LISTED = 200;
/** Under the 256 KiB a call over a link may take. */
const BATCH_MOST = 200 * 1024;

const sizeOf = (value: unknown) => Buffer.byteLength(JSON.stringify(value));

export const fresh = (key: string): State => ({ key, entry: Entry.empty, on: [], changes: [] });

export const without = <A extends object, K extends keyof A>(
  value: A,
  ...keys: ReadonlyArray<K>
): Omit<A, K> => {
  const copy = { ...value };
  for (const key of keys) delete copy[key];
  return copy;
};

export const stampsOf = (writes: ReadonlyArray<Entry.Stamp>) =>
  writes.map(({ by, at }) => ({ by, at }));

/**
 * What an edit here replaces once `value` is in place: what its author has in front of them, or,
 * while a choice is open, only what came from this computer, so the others stay beside the edit.
 */
const replaceable = (entry: Entry.Entry, value: unknown, copy: string) =>
  stampsOf(
    Entry.choices(entry).length > 1
      ? entry.siblings.filter((each) => each.of === copy)
      : Entry.withValue(entry, value),
  );

/** `state` with a new `entry`. What it asked a person to approve was for the value in force before. */
export const entered = (state: State, entry: Entry.Entry): State => ({
  ...(Equal.equals(Entry.winner(entry)?.value, Entry.winner(state.entry)?.value)
    ? state
    : without(state, "approval")),
  entry,
});

/** `state` once the value in force is known to be here. */
export const settled = (state: State, value: unknown, copy: string): State => ({
  ...without(state, "held", "approval"),
  on: replaceable(state.entry, value, copy),
});

/** `state` once `write` is in place here. */
export const placed = (state: State, write: Entry.Sibling, copy: string): State => ({
  ...settled(without(state, "base", "doing", "isNew"), write.value, copy),
  ...("value" in write ? { base: write.value } : {}),
  changes: state.isNew
    ? state.changes
    : [
        ...state.changes.filter((each) => Entry.idOf(each) !== Entry.idOf(write)),
        { ...write, ...("base" in state ? { before: state.base } : {}) },
      ].slice(-CHANGES_PER_KEY),
});

/**
 * Settles what a crash left half done, now that `value` is here. Any third value is an edit of one
 * of the two, and nobody knows which, so it replaces neither but this computer's own.
 */
const recovered = (seen: State, value: unknown, copy: string): State => {
  if (seen.doing === undefined) return seen;
  if (Equal.equals(seen.doing.value, value)) return placed(seen, seen.doing, copy);
  const state = without(seen, "doing");
  return Equal.equals(state.base, value) ? state : settled(state, value, copy);
};

/** `seen` after seeing `value` here, which is an edit unless we put it there. */
const noticed = (seen: State, value: unknown, author: Entry.Author, joining: boolean): State => {
  const state = recovered(seen, value, author.copy);
  if (state.separate === true || Equal.equals(state.base, value)) return state;
  const { entry, mine } = Entry.write(state.entry, author, value, state.on);
  const next = placed(without({ ...state, entry }, "isNew"), mine, author.copy);
  return joining ? { ...next, changes: state.changes } : next;
};

const isForgotten = ({ entry }: State, { stays }: Listed) => {
  const first = Entry.winner(entry);
  return stays === true && first !== undefined && !("value" in first);
};

/** Whether what is in force has no say here: the thing isn't here, or is here but forgotten. */
export const isApart = (state: State, item: Listed) =>
  item.here === null || isForgotten(state, item);

/** `seen` without what it remembers of a thing that was here. */
const parted = (seen: State): State => ({
  ...without(seen, "base", "doing", "held", "approval", "isNew"),
  on: [],
});

/** `seen` after a look at `item` here. */
export const looked = (seen: State, item: Listed, author: Entry.Author, joining = false): State => {
  const { here, value } = item;
  if (here === undefined) return noticed(seen, value, author, joining);
  // One that sync never looked at counts as new where it was forgotten, so it is shared again.
  const isKnown = seen.here !== undefined || isForgotten(seen, item);
  const comes = here !== null && isKnown && seen.here !== here;
  const first = Entry.winner(seen.entry);
  if (comes && first?.value !== undefined) {
    return { ...parted(seen), here, isNew: true, ...(value === undefined ? {} : { base: value }) };
  }
  if (comes) {
    const on = stampsOf(seen.entry.siblings);
    return noticed({ ...parted(seen), here, on }, value, author, joining);
  }
  // An edit from before this computer heard that it was forgotten still counts.
  const isEdited = here !== null && "base" in seen && !Equal.equals(seen.base, value);
  const state =
    isApart(seen, item) && !isEdited ? parted(seen) : noticed(seen, value, author, joining);
  const next = { ...state, here };
  return Equal.equals(next, seen) ? seen : next;
};

const decodeKeyed = Schema.decodeUnknownOption(Schema.toCodecJson(Keyed));
const KEY = /^([a-z][a-z0-9-]*)(?:\/[\w.~%!*'()-]+)+$/;
const KEY_MOST = 256;
const COPY = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
/** The last date there is. A later time would leave the writes after it no room. */
const LATEST = 8.64e15;
const isStamp = ([by, at]: readonly [string, number]) => COPY.test(by) && at >= 1 && at <= LATEST;

const BotAction = Schema.Struct({
  action: Schema.Struct({
    kind: Schema.Literal("command"),
    command: Schema.Literals(["bots.send", "bots.consolidate"]),
  }),
});
const runsBot = Schema.is(BotAction);

/** Whether it is a bot or what runs one, which stay on one computer. Older versions share them. */
export const staysHome = ({ key, entry }: Keyed) =>
  key.startsWith("bots/") || entry.siblings.some(({ value }) => runsBot(value));

/** Those of `sent` that an engine like this one could have made. */
export const sound = (sent: ReadonlyArray<unknown>): ReadonlyArray<Keyed> =>
  sent.flatMap((each) => {
    const keyed = Option.getOrUndefined(decodeKeyed(each));
    if (keyed === undefined) return [];
    const { context, siblings } = keyed.entry;
    const isSound =
      keyed.key.length <= KEY_MOST &&
      KINDS.has(KEY.exec(keyed.key)?.[1] ?? "") &&
      !staysHome(keyed) &&
      Object.entries(context).every(isStamp) &&
      siblings.length > 0 &&
      siblings.every(
        ({ by, at, of }) => COPY.test(of) && isStamp([by, at]) && at <= (context[by] ?? 0),
      ) &&
      new Set(siblings.map(Entry.idOf)).size === siblings.length;
    return isSound ? [keyed] : [];
  });

/** The entries to send, in batches one call over a link can take. */
export const batchesOf = (all: Iterable<Keyed>) => {
  const batches: Array<Array<Keyed>> = [];
  let room = 0;
  for (const { key, entry } of all) {
    const size = sizeOf({ key, entry });
    if (size > room) {
      batches.push([]);
      room = BATCH_MOST;
    }
    batches.at(-1)?.push({ key, entry });
    room -= size;
  }
  return batches;
};

const fits = ({ entry }: Keyed) => sizeOf(entry) <= BATCH_MOST;

export const sendable = (all: Iterable<State>): ReadonlyArray<Keyed> =>
  [...all].flatMap(({ key, entry }) =>
    entry.siblings.length > 0 && fits({ key, entry }) ? [{ key, entry }] : [],
  );

/** What whoever holds `theirs` lacks of `ours`. */
export const lacking = (ours: ReadonlyArray<Keyed>, theirs: ReadonlyMap<string, Entry.Entry>) =>
  ours.filter(({ key, entry }) => {
    const known = theirs.get(key) ?? Entry.empty;
    return !Equal.equals(Entry.merge(known, entry), known);
  });

const rowOf = ({ key }: State, known: Known) => ({ key, title: known.get(key)?.title ?? key });

const countOf = (all: ReadonlyArray<Keyed>) => {
  const counts: Record<string, number> = {};
  for (const { key, entry } of all) {
    if (Entry.winner(entry)?.value === undefined) continue;
    const kind = key.slice(0, key.indexOf("/"));
    counts[kind] = (counts[kind] ?? 0) + 1;
  }
  return counts;
};

/** What a person decides on before syncing with a computer that has `theirs`. */
export const compare = (ours: ReadonlyArray<State>, theirs: ReadonlyArray<Keyed>, known: Known) => {
  const there = new Map(theirs.map(({ key, entry }) => [key, entry] as const));
  return {
    here: countOf(sendable(ours)),
    there: countOf(theirs),
    differing: ours.flatMap((state) => {
      const entry = there.get(state.key);
      const listed = known.get(state.key);
      if (entry === undefined || state.separate === true || listed === undefined) return [];
      if (listed.here === null || listed.held !== undefined || !Entry.differ(state.entry, entry))
        return [];
      const [here, value] = [state.entry, entry].map((each) => Entry.winner(each)?.value);
      return [
        {
          ...rowOf(state, known),
          ...(here === undefined ? {} : { here }),
          ...(value === undefined ? {} : { there: value }),
        },
      ];
    }),
  };
};

export const changeId = (state: State, change: Change) => `${state.key}#${Entry.idOf(change)}`;

export const undoable = (state: State, change: Change) =>
  state.changes.at(-1) === change &&
  change.undone !== true &&
  state.separate !== true &&
  Equal.equals(state.base, change.value);

/** What a person sees of `all`, with the choices of what is shared on this computer now. */
export const describe = (all: ReadonlyArray<State>, known: Known, copy: string) => ({
  choices: all.flatMap((state) => {
    const first = Entry.winner(state.entry);
    const values = Entry.choices(state.entry);
    const listed = known.get(state.key);
    if (values.length < 2 || state.separate === true || listed === undefined) return [];
    if (listed.here === null) return [];
    const choices = values
      .map((each) => ({
        id: Entry.idOf(each),
        of: each.of,
        from: each.from,
        at: each.at,
        here: each.of === copy,
        inForce: Equal.equals(each.value, first?.value),
        ...Entry.valued(each.value),
      }))
      .toSorted((a, b) => Number(b.inForce) - Number(a.inForce));
    return [{ ...rowOf(state, known), choices }];
  }),
  held: [
    ...all.flatMap((state): Status["held"] => {
      const { held: listed, needs } = known.get(state.key) ?? {};
      const reason = fits(state)
        ? (listed ??
          state.held ??
          (needs && `It doesn't start here without ${needs.values.join(", ")}.`))
        : "It is too large to send.";
      const first = Entry.winner(state.entry);
      if (reason === undefined || state.separate === true) return [];
      const approval =
        listed === undefined && state.approval !== undefined && first !== undefined
          ? { approval: { ...state.approval, from: first.from, at: first.at } }
          : {};
      const missing = listed === undefined && state.held === undefined && needs ? { needs } : {};
      return [{ ...rowOf(state, known), reason, ...approval, ...missing }];
    }),
    ...[...known].flatMap(([key, { title, held }]): Status["held"] =>
      held === undefined || all.some((state) => state.key === key)
        ? []
        : [{ key, title, reason: held }],
    ),
  ],
  offers: all.flatMap((state): Status["offers"] => {
    const listed = known.get(state.key);
    const first = Entry.winner(state.entry);
    if (listed?.here !== null || listed.address === undefined || state.separate === true) return [];
    if (first?.value === undefined) return [];
    const { from, at, value } = first;
    return [{ ...rowOf(state, known), from, at, value, address: listed.address }];
  }),
  separate: all.filter((state) => state.separate).map((state) => rowOf(state, known)),
  changes: all
    .flatMap((state) =>
      state.changes.map((change) => ({
        id: changeId(state, change),
        ...rowOf(state, known),
        from: change.from,
        at: change.at,
        here: change.of === copy,
        ...("before" in change ? { before: change.before } : {}),
        ...("value" in change ? { after: change.value } : {}),
        undoable: undoable(state, change),
        undone: change.undone === true,
      })),
    )
    .toSorted((a, b) => b.at - a.at)
    .slice(0, CHANGES_LISTED),
});
