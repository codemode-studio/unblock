import { Store } from "@unblock/sdk";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import * as Entry from "./entry.ts";
import { type Files, type Kind, type Listed, SyncFailed } from "./kind.ts";
import { Copy, type Side, type State, States } from "./model.ts";
import {
  batchesOf,
  changeId,
  compare,
  describe,
  entered,
  fresh,
  isApart,
  looked,
  placed,
  sendable,
  settled,
  sound,
  staysHome,
  undoable,
  without,
} from "./state.ts";

export const RETRY = "5 seconds";

interface Shared extends Listed {
  readonly kind: Kind;
  readonly id: string;
}

const partsOf = (key: string) => {
  const slash = key.indexOf("/");
  return [key.slice(0, slash), key.slice(slash + 1)] as const;
};

/** One computer's side: notices edits here, takes in what others send and puts it in place. */
export const make = Effect.fnUntraced(function* (options: {
  readonly kinds: Effect.Effect<Readonly<Record<string, Kind>>>;
  readonly name: Effect.Effect<string>;
  /** Tells one database file from another, so a restored or copied one gets a new copy id. */
  readonly file: string;
}) {
  const states = yield* Store.collection(States);
  const savedCopy = yield* Store.value("copy", Copy);
  const lock = yield* Semaphore.make(1);
  const unfinished = yield* Queue.sliding<void>(1);
  const again = Effect.asVoid(Queue.offer(unfinished, undefined));
  /** The files that entries name and aren't here, with whose they are. */
  const wanted = yield* SubscriptionRef.make<ReadonlyMap<string, Files>>(new Map());

  const last = Option.getOrUndefined(yield* savedCopy.get);
  const copy = last?.file === options.file ? last.id : crypto.randomUUID();
  if (copy !== last?.id) {
    // Files can be newer than a database that was put back, so nobody knows what they replaced.
    for (const state of yield* states.query()) yield* states.put({ ...state, on: [] });
    yield* savedCopy.set({ id: copy, file: options.file });
  }

  // Without them, going back to an older version can't take a bot that left here for one removed.
  for (const state of yield* states.query()) {
    if (staysHome(state)) yield* states.delete(state.key);
  }

  const author = Effect.all({
    copy: Effect.succeed(copy),
    name: options.name,
    now: Clock.currentTimeMillis,
  });

  const saved = Effect.map(
    states.query(),
    (all) => new Map(all.map((state) => [state.key, state] as const)),
  );

  /** Without `isOn`, only the settings, which are there anyway. Any other kind takes work to read. */
  const sharedNow = Effect.fnUntraced(function* (isOn: boolean, isKept = false) {
    const keys = [...(yield* saved).keys()].map(partsOf);
    const all = new Map<string, Shared>();
    for (const [name, kind] of Object.entries(yield* options.kinds)) {
      if (!isOn && name !== "settings") continue;
      const known = keys.flatMap(([of, id]) => (of === name ? [id] : []));
      for (const [id, item] of yield* kind.list(known, isKept)) {
        all.set(`${name}/${id}`, { ...item, kind, id });
      }
    }
    return all;
  });
  const shared = sharedNow(true);

  /** Makes the value here the one in force, or says why it isn't. */
  const settle = Effect.fnUntraced(function* (state: State, item: Shared) {
    const first = Entry.winner(state.entry);
    if (first === undefined || state.separate === true || item.held !== undefined) return;
    if (isApart(state, item)) return;
    if (Equal.equals(first.value, state.base)) {
      const next = settled(state, first.value, copy);
      if (!Equal.equals(next, state)) yield* states.put(next);
      return;
    }
    yield* states.put({ ...state, doing: first });
    const outcome = yield* item.kind
      .replace(item.id, state.base, first.value)
      .pipe(
        Effect.tapError(({ reason }) =>
          states.put({ ...without(state, "approval"), held: reason }),
        ),
      );
    if (outcome === "changed") yield* again;
    if (outcome === "saved") yield* states.put(placed(state, first, copy));
    else if (outcome === "changed") yield* states.put(state);
    else {
      const { held, approval } = outcome;
      const waits = approval === undefined ? {} : { approval };
      yield* states.put({ ...without(state, "approval"), held, ...waits });
    }
  });

  /** Every state after seeing what is here, without saving anything. */
  const seeing = Effect.fnUntraced(function* (joining: boolean, isKept = false) {
    const known = yield* sharedNow(true, isKept);
    const by = yield* author;
    const before = yield* saved;
    const now = new Map(before);
    for (const [key, item] of known) {
      if (item.held !== undefined) continue;
      const seen = before.get(key) ?? fresh(key);
      const state = looked(seen, item, by, joining);
      if (state !== seen) now.set(key, state);
    }
    return { known, before, now };
  });

  /** Asks for the files that `all` need, and ends work on any others. */
  const want = Effect.fnUntraced(function* (all: Iterable<State>) {
    const missing = new Map<string, Files>();
    for (const [name, { files }] of Object.entries(yield* options.kinds)) {
      if (files === undefined) continue;
      const values = [...all].flatMap(({ key, entry, separate }) => {
        const [of, id] = partsOf(key);
        return of === name && separate !== true
          ? entry.siblings.map(({ value }) => ({ id, value }))
          : [];
      });
      for (const hash of yield* files.want(values)) missing.set(hash, files);
    }
    yield* SubscriptionRef.set(wanted, missing);
  });

  /** Notices what changed here and puts what waits in place. What fails doesn't stop the rest. */
  const look = Effect.fnUntraced(function* (joining = false) {
    const { known, before, now } = yield* seeing(joining, true);
    for (const [key, state] of now) if (state !== before.get(key)) yield* states.put(state);
    yield* want((yield* saved).values());
    let failed: SyncFailed | undefined;
    for (const [key, item] of known) {
      const state = now.get(key);
      if (state === undefined) continue;
      yield* Effect.catchTag(settle(state, item), "SyncFailed", (error) =>
        Effect.sync(() => (failed ??= error)),
      );
    }
    if (failed !== undefined) return yield* failed;
  });
  const lookLater = Effect.catchTag(look(), "SyncFailed", ({ reason }) =>
    Effect.andThen(Effect.logWarning(`Sync looks again in ${RETRY}. ${reason}`), again),
  );

  const take = Effect.fnUntraced(function* (sent: ReadonlyArray<unknown>, prefer?: Side) {
    const entries = sound(sent);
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
        state.here !== null &&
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
      const next = entered(state, entry);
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
          readonly origin?: Entry.Sibling;
          /** Nothing here changes with it, so it is listed now. */
          readonly isListed?: true;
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
        const { state = found, value, replaced, origin, isListed } = next;
        const by = { ...(yield* author), ...(origin && { origin }) };
        const { entry, mine } = Entry.write(state.entry, by, value, replaced);
        const written = entered(state, entry);
        yield* states.put(isListed ? placed(written, mine, copy) : written);
        yield* lookLater;
      }),
    );

  const statusOf = (isOn: boolean) =>
    Effect.map(lock.withPermit(Effect.all([sharedNow(isOn), saved])), ([known, all]) =>
      describe([...all.values()], known, copy),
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
    compare: (theirs: ReadonlyArray<unknown>) =>
      Effect.map(lock.withPermit(seeing(true)), ({ known, now }) =>
        compare([...now.values()], sound(theirs), known),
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
                origin: chosen,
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
    /** Takes something that isn't on this computer off what is shared. Where it is, it stays. */
    forget: (key: string) =>
      rewrite(
        (state) => state.key === key,
        (state) => {
          const base = Entry.winner(state.entry)?.value;
          return state.here !== null || base === undefined
            ? "It isn't offered here anymore. Look again."
            : {
                state: { ...state, base },
                value: undefined,
                replaced: state.entry.siblings,
                isListed: true,
              };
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
            const state =
              isShared && item.held === undefined ? looked(seen, item, yield* author) : seen;
            return yield* states.put({ ...without(state, "held", "approval"), separate: true });
          }
          const base = isShared && item.value !== undefined ? { base: item.value } : {};
          const state = { ...without(seen, "separate", "base"), ...base };
          yield* states.put(settled(state, item.value, copy));
        }),
      ),
    /** Lets what each key waits with run here, all or none, and puts it in place. */
    approve: (approvals: ReadonlyArray<{ readonly key: string; readonly hash: string }>) =>
      lock.withPermit(
        Effect.gen(function* () {
          const [kinds, all, known] = yield* Effect.all([options.kinds, saved, shared]);
          const waiting = yield* Effect.forEach(approvals, ({ key, hash }) => {
            const [name, id] = partsOf(key);
            const allow = kinds[name]?.approve;
            const title = known.get(key)?.title ?? key;
            return allow === undefined || all.get(key)?.approval?.hash !== hash
              ? new SyncFailed({ reason: `${title} changed since. Look at it again.` })
              : Effect.succeed(allow(id, hash));
          });
          yield* Effect.all(waiting);
          yield* lookLater;
        }),
      ),
    /**
     * What the version a key waits with would change here, or, at a choice, what `choice` changes
     * against the one in force.
     */
    code: Effect.fnUntraced(function* (
      key: string,
      asked: { readonly hash?: string | undefined; readonly choice?: string | undefined },
    ) {
      const [name, id] = partsOf(key);
      const diff = (yield* options.kinds)[name]?.diff;
      const state = (yield* saved).get(key);
      const first = state && Entry.winner(state.entry);
      if (diff === undefined || state === undefined || first === undefined) {
        return yield* new SyncFailed({ reason: `${key} has no code to show.` });
      }
      if (asked.choice === undefined) {
        if (state.approval?.hash === asked.hash) return yield* diff(id, first.value);
        return yield* new SyncFailed({ reason: "It changed since. Look at it again." });
      }
      const other = state.entry.siblings.find((each) => Entry.idOf(each) === asked.choice);
      return other === undefined
        ? yield* new SyncFailed({ reason: "The choices changed. Look at them again." })
        : yield* diff(id, other.value, { value: first.value });
    }),
    /** Ends what is under way for other computers, once there are none. */
    rest: lock.withPermit(Effect.ignore(want([]))),
    wanted,
    fileOf: Effect.fnUntraced(function* (hash: string) {
      for (const { files } of Object.values(yield* options.kinds)) {
        const bytes = yield* files?.read(hash) ?? Effect.undefined;
        if (bytes !== undefined) return bytes;
      }
      return undefined;
    }),
    wants: (hash: string) =>
      Effect.map(SubscriptionRef.get(wanted), (missing) => missing.has(hash)),
    /** Keeps files another computer sent. Those nobody waits for anymore are dropped. */
    keep: Effect.fnUntraced(function* (hash: string, bytes: Uint8Array) {
      yield* (yield* SubscriptionRef.get(wanted)).get(hash)?.write(hash, bytes) ?? Effect.void;
    }),
    /** Waits for a look under way, which works on this computer's files alone. */
    status: statusOf(true),
    /** Without what only matters while a computer syncs. */
    statusAtRest: statusOf(false),
    entries: lock.withPermit(entries),
    changed: states.watch({ changesOnly: true }),
    /** Every entry in batches, at least one, then each entry that changes. */
    sent: Stream.suspend(() => {
      const known = new Map<string, Entry.Entry>();
      return states.watch().pipe(
        Stream.map(({ item }) => {
          const all =
            item._tag === "Snapshot" ? item.documents : item._tag === "Put" ? [item.document] : [];
          const moved = all.filter(({ key, entry }) => !Equal.equals(known.get(key), entry));
          for (const { key, entry } of moved) known.set(key, entry);
          const batches = batchesOf(sendable(moved));
          const first = item._tag === "Snapshot" && batches.length === 0;
          return (first ? [[]] : batches).map((batch) => ({ entries: batch }));
        }),
        Stream.flattenIterable,
      );
    }),
  };
});
export type Engine = Effect.Success<ReturnType<typeof make>>;
