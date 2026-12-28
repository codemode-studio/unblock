import { Store } from "@unblock/sdk";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as Entry from "./entry.ts";
import { Copy, type Side, type State, States } from "./model.ts";
import {
  batchesOf,
  changeId,
  compare,
  describe,
  fresh,
  noticed,
  placed,
  sendable,
  settled,
  sound,
  undoable,
  without,
} from "./state.ts";

export class SyncFailed extends Schema.TaggedError<SyncFailed>()("SyncFailed", {
  reason: Schema.String,
}) {
  override get message() {
    return this.reason;
  }
}

export const RETRY = "5 seconds";

/** What one feature shares. Its keys are `<kind>/<id>`. */
export interface Kind {
  /**
   * What this version can share, by id, with its value here. An id that is left out, as when its
   * extension is off, is kept and passed on but never put in place or taken for removed.
   */
  readonly list: Effect.Effect<
    ReadonlyMap<string, { readonly title: string; readonly value?: unknown }>,
    SyncFailed
  >;
  /**
   * Puts `value` in place only while `expected` is there. Undefined is nothing. It answers "changed"
   * when something else is, or why the value can't be here for now.
   */
  readonly replace: (
    id: string,
    expected: unknown,
    value: unknown,
  ) => Effect.Effect<"saved" | "changed" | { readonly held: string }, SyncFailed>;
}

interface Shared {
  readonly kind: Kind;
  readonly id: string;
  readonly title: string;
  readonly value?: unknown;
}

/** One computer's side: notices edits here, takes in what others send and puts it in place. */
export const make = Effect.fnUntraced(function* (options: {
  readonly kinds: Readonly<Record<string, Kind>>;
  readonly name: Effect.Effect<string>;
  /** Tells one database file from another, so a restored or copied one gets a new copy id. */
  readonly file: string;
}) {
  const states = yield* Store.collection(States);
  const savedCopy = yield* Store.value("copy", Copy);
  const lock = yield* Semaphore.make(1);
  const unfinished = yield* Queue.sliding<void>(1);
  const again = Queue.offer(unfinished, undefined);

  const last = Option.getOrUndefined(yield* savedCopy.get);
  const copy = last?.file === options.file ? last.id : crypto.randomUUID();
  if (copy !== last?.id) {
    // Files can be newer than a database that was put back, so nobody knows what they replaced.
    for (const state of yield* states.query()) yield* states.put({ ...state, on: [] });
    yield* savedCopy.set({ id: copy, file: options.file });
  }

  const author = Effect.all({
    copy: Effect.succeed(copy),
    name: options.name,
    now: Clock.currentTimeMillis,
  });

  const shared = Effect.map(
    Effect.forEach(Object.entries(options.kinds), ([name, kind]) =>
      Effect.map(kind.list, (all) =>
        [...all].map(([id, item]) => [`${name}/${id}`, { ...item, kind, id }] as const),
      ),
    ),
    (all) => new Map<string, Shared>(all.flat()),
  );

  const saved = Effect.map(
    states.query(),
    (all) => new Map(all.map((state) => [state.key, state] as const)),
  );

  /** Makes the value here the one in force, or says why it isn't. */
  const settle = Effect.fnUntraced(function* (state: State, item: Shared) {
    const first = Entry.winner(state.entry);
    if (first === undefined || state.separate === true) return;
    if (Equal.equals(first.value, state.base)) {
      const next = settled(state, first.value, copy);
      if (!Equal.equals(next, state)) yield* states.put(next);
      return;
    }
    yield* states.put({ ...state, doing: first });
    const outcome = yield* item.kind
      .replace(item.id, state.base, first.value)
      .pipe(Effect.tapError(({ reason }) => states.put({ ...state, held: reason })));
    if (outcome === "changed") yield* again;
    yield* states.put(
      outcome === "saved"
        ? placed(state, first, copy)
        : outcome === "changed"
          ? state
          : { ...state, ...outcome },
    );
  });

  /** Every state after seeing what is here, without saving anything. */
  const seeing = Effect.fnUntraced(function* (joining: boolean) {
    const known = yield* shared;
    const by = yield* author;
    const before = yield* saved;
    const now = new Map(before);
    for (const [key, item] of known) {
      const seen = before.get(key) ?? fresh(key);
      const state = noticed(seen, item.value, by, joining);
      if (state !== seen) now.set(key, state);
    }
    return { known, before, now };
  });

  /** Notices what changed here and puts what waits in place, until something fails. */
  const look = Effect.fnUntraced(function* (joining = false) {
    const { known, before, now } = yield* seeing(joining);
    for (const [key, state] of now) if (state !== before.get(key)) yield* states.put(state);
    for (const [key, item] of known) {
      const state = now.get(key);
      if (state !== undefined) yield* settle(state, item);
    }
  });
  const lookLater = Effect.catchTag(look(), "SyncFailed", ({ reason }) =>
    Effect.andThen(Effect.logWarning(`Sync looks again in ${RETRY}. ${reason}`), again),
  );

  const readable = (sent: ReadonlyArray<unknown>) => sound(sent, options.kinds);

  const take = Effect.fnUntraced(function* (sent: ReadonlyArray<unknown>, prefer?: Side) {
    const entries = readable(sent);
    if (entries.length < sent.length) {
      yield* Effect.logWarning(
        `Sync left out ${sent.length - entries.length} things that came in.`,
      );
    }
    const all = yield* saved;
    for (const { key, entry: theirs } of entries) {
      const state = all.get(key) ?? fresh(key);
      let entry = Entry.merge(state.entry, theirs);
      const preferred = Entry.winner(prefer === "there" ? theirs : state.entry);
      if (
        prefer !== undefined &&
        preferred !== undefined &&
        state.separate !== true &&
        Entry.differ(state.entry, theirs)
      ) {
        const { value } = preferred;
        // A value beats a removal, so a removal that was chosen leaves no value beside it.
        const replaced = value === undefined ? entry.siblings : Entry.withValue(entry, value);
        entry = Entry.write(
          entry,
          { ...(yield* author), origin: preferred },
          value,
          replaced,
        ).entry;
      }
      if (Equal.equals(entry, state.entry)) continue;
      const next = { ...state, entry };
      all.set(key, next);
      yield* states.put(next);
    }
  });

  const entries = Effect.map(saved, (all) => sendable(all.values()));

  /** A person's own write to a key: what it says now, and what it replaces. */
  const rewrite = (
    find: (state: State) => boolean,
    change: (state: State) =>
      | {
          readonly state?: State;
          readonly value: unknown;
          readonly replaced: ReadonlyArray<Entry.Stamp>;
        }
      | string,
  ) =>
    lock.withPermit(
      Effect.gen(function* () {
        yield* look();
        const found = [...(yield* saved).values()].find(find);
        const next =
          found === undefined
            ? "It isn't there anymore. Look again."
            : found.separate === true
              ? "It is kept separate on this computer."
              : change(found);
        if (found === undefined || typeof next === "string") {
          return yield* new SyncFailed({ reason: String(next) });
        }
        const { state = found, value, replaced } = next;
        const { entry } = Entry.write(state.entry, yield* author, value, replaced);
        yield* states.put({ ...state, entry });
        yield* lookLater;
      }),
    );

  return {
    /** Notices what changed here since the last look and puts in place what waits. */
    look: lock.withPermit(lookLater),
    /** Each time a look left something undone. The next one is due after `RETRY`. */
    unfinished: Stream.fromQueue(unfinished),
    /** Takes stock of what is here at the start, which is nobody's change, and answers it all. */
    join: lock.withPermit(Effect.andThen(look(true), entries)),
    /** What `join` would answer now. */
    preview: Effect.map(lock.withPermit(seeing(true)), ({ now }) => sendable(now.values())),
    /** Those of what another computer sent that this one can take in. */
    readable,
    compare: (theirs: ReadonlyArray<unknown>) =>
      Effect.map(lock.withPermit(seeing(true)), ({ known, now }) =>
        compare([...now.values()], readable(theirs), known),
      ),
    /** The first exchange with another computer: where the two differ, `prefer`'s value wins. */
    meet: (theirs: ReadonlyArray<unknown>, prefer: Side | undefined) =>
      lock.withPermit(Effect.andThen(look(true), Effect.andThen(take(theirs, prefer), lookLater))),
    receive: (theirs: ReadonlyArray<unknown>) =>
      lock.withPermit(Effect.andThen(take(theirs), lookLater)),
    choose: (key: string, id: string, over: ReadonlyArray<string>) =>
      rewrite(
        (state) => state.key === key,
        ({ entry }) => {
          const named = new Set([id, ...over]);
          const shown = Entry.choices(entry).filter((each) => named.has(Entry.idOf(each)));
          const chosen = shown.find((each) => Entry.idOf(each) === id);
          return chosen === undefined
            ? "The choices changed. Look at them again."
            : {
                value: chosen.value,
                replaced: shown.flatMap((each) => Entry.withValue(entry, each.value)),
              };
        },
      ),
    undo: (id: string) =>
      rewrite(
        (state) => state.changes.some((each) => changeId(state, each) === id),
        (state) => {
          const at = state.changes.findIndex((each) => changeId(state, each) === id);
          const change = state.changes[at]!;
          if (change.undone === true) return "That change was already undone.";
          if (!undoable(state, change)) {
            return "Something changed it later. Undo that change first.";
          }
          const changes = state.changes.with(at, { ...change, undone: true });
          const replaced = [...state.on, ...Entry.withValue(state.entry, state.base)];
          return { state: { ...state, changes }, value: change.before, replaced };
        },
      ),
    /** The next look puts the shared value in place of a key that is no longer separate. */
    separate: (key: string, on: boolean) =>
      lock.withPermit(
        Effect.gen(function* () {
          const item = (yield* shared).get(key);
          if (item === undefined) {
            return yield* new SyncFailed({ reason: `Nothing here shares ${key}.` });
          }
          const seen = (yield* saved).get(key) ?? fresh(key);
          if ((seen.separate === true) === on) return;
          const isShared = seen.entry.siblings.length > 0;
          if (on) {
            const state = isShared ? noticed(seen, item.value, yield* author) : seen;
            return yield* states.put({ ...without(state, "held"), separate: true });
          }
          const base = isShared && item.value !== undefined ? { base: item.value } : {};
          const state = { ...without(seen, "separate", "base"), ...base };
          yield* states.put(settled(state, item.value, copy));
        }),
      ),
    /** Waits for a look under way, which works on this computer's files alone. */
    status: Effect.map(lock.withPermit(Effect.all([shared, saved])), ([known, all]) =>
      describe([...all.values()], known, copy),
    ),
    entries: lock.withPermit(entries),
    changed: states.watch({ changesOnly: true }),
    /** Every entry in batches, at least one, then each entry that changes. */
    sent: Stream.suspend(() => {
      const known = new Map<string, Entry.Entry>();
      return states.watch().pipe(
        Stream.map(({ sequence, item }) => {
          const all =
            item._tag === "Snapshot" ? item.documents : item._tag === "Put" ? [item.document] : [];
          const moved = all.filter(({ key, entry }) => !Equal.equals(known.get(key), entry));
          for (const { key, entry } of moved) known.set(key, entry);
          const batches = batchesOf(sendable(moved));
          const first = item._tag === "Snapshot" && batches.length === 0;
          return (first ? [[]] : batches).map((batch) => ({ sequence, entries: batch }));
        }),
        Stream.flattenIterable,
      );
    }),
  };
});
export type Engine = Effect.Success<ReturnType<typeof make>>;
