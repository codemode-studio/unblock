import * as Equal from "effect/Equal";
import * as Schema from "effect/Schema";

/** Names one write: the copy of a home that made it, and when. */
export const Stamp = Schema.Struct({ by: Schema.String, at: Schema.Int });
export type Stamp = typeof Stamp.Type;

/** A write nobody has replaced yet. Without a value it took the value away. */
export const Sibling = Schema.Struct({
  ...Stamp.fields,
  /** The copy whose person gave the value, and what its computer calls itself. */
  of: Schema.String,
  from: Schema.String,
  value: Schema.optionalKey(Schema.Unknown),
});
export type Sibling = typeof Sibling.Type;

/**
 * Every value of a key that nobody has replaced, and the newest write of each copy it has taken
 * in. It travels whole, so a late, repeated or reordered one does no harm.
 */
export const Entry = Schema.Struct({
  context: Schema.Record(Schema.String, Schema.Int),
  siblings: Schema.Array(Sibling),
});
export type Entry = typeof Entry.Type;

export const empty: Entry = { context: {}, siblings: [] };

export const valued = (value: unknown) => (value === undefined ? {} : { value });

const same = (a: Stamp, b: Stamp) => a.by === b.by && a.at === b.at;
const covers = (entry: Entry, write: Stamp) => (entry.context[write.by] ?? 0) >= write.at;
const inOrder = (a: Stamp, b: Stamp) => a.at - b.at || (a.by < b.by ? -1 : a.by > b.by ? 1 : 0);

/** A value stays when both sides have it, or when the side without it has never seen it. */
export const merge = (a: Entry, b: Entry): Entry => {
  const context = { ...a.context };
  for (const [copy, at] of Object.entries(b.context)) {
    context[copy] = Math.max(context[copy] ?? 0, at);
  }
  const siblings = [
    ...a.siblings.filter(
      (mine) => b.siblings.some((theirs) => same(mine, theirs)) || !covers(b, mine),
    ),
    ...b.siblings.filter((theirs) => !covers(a, theirs)),
  ].toSorted(inOrder);
  return { context, siblings };
};

export interface Author {
  readonly copy: string;
  readonly name: string;
  readonly now: number;
  /** Whose value it is, when a person here prefers another computer's. */
  readonly origin?: Pick<Sibling, "of" | "from">;
}

/** A new write. It replaces `replaced`, what its author had in front of them, and nothing else. */
export const write = (entry: Entry, by: Author, value: unknown, replaced: ReadonlyArray<Stamp>) => {
  const at = Math.max(1, by.now, ...Object.values(entry.context).map((seen) => seen + 1));
  const { of, from } = by.origin ?? { of: by.copy, from: by.name };
  const mine: Sibling = { by: by.copy, at, of, from, ...valued(value) };
  const kept = entry.siblings.filter((each) => !replaced.some((old) => same(old, each)));
  return {
    mine,
    entry: {
      context: { ...entry.context, [by.copy]: at },
      siblings: [...kept, mine].toSorted(inOrder),
    } satisfies Entry,
  };
};

/** The write in force everywhere: a value before a removal, then the latest. */
export const winner = ({ siblings }: Entry): Sibling | undefined =>
  siblings.findLast((each) => "value" in each) ?? siblings.at(-1);

/** Whether two computers that swap `a` and `b` must choose between the value each has. */
export const differ = (a: Entry, b: Entry) => {
  const [first, second] = [winner(a), winner(b)];
  return (
    first !== undefined &&
    second !== undefined &&
    !Equal.equals(first.value, second.value) &&
    choices(merge(a, b)).length > 1
  );
};

export const idOf = ({ by, at }: Stamp) => `${at}@${by}`;

export const withValue = (entry: Entry, value: unknown) =>
  entry.siblings.filter((each) => Equal.equals(each.value, value));

/** The different values in the running, latest first, each as the latest write that has it. */
export const choices = ({ siblings }: Entry) =>
  siblings
    .toReversed()
    .filter(
      (each, index, all) =>
        all.findIndex((other) => Equal.equals(other.value, each.value)) === index,
    );
