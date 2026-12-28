/**
 * A tear model of the real engine on three computers with fake settings and storage: people edit,
 * choose, undo and keep keys separate while entries travel late, twice and in any order, extensions
 * turn off, computers crash halfway and databases are put back, with two actions overlapping.
 *
 * The check doesn't trust the merge. Every value a person writes is a new token, and it replaces
 * the token they had in front of them. While they are shown a choice, it replaces only the one from
 * their own computer, and the others must stay. Once everyone has talked, exactly the tokens nobody replaced
 * must be left.
 *
 * Run it with `vp run tear`; it needs Bun on PATH.
 */
import { Store } from "@unblock/sdk";
import { EffectHostScheduler } from "@anomaly/tear/host/effect";
import { assert, type Choice, g, generated, host, test } from "@anomaly/tear/mbt";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Fiber from "effect/Fiber";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";

import * as Engine from "../src/engine.ts";
import * as Entry from "../src/entry.ts";
import type { Keyed, State } from "../src/model.ts";
import { kind, storage } from "./memory.ts";

const IDS = ["theme", "rules"];
const DAY = 86_400_000;
const EVERYONE = 100;

interface Act {
  readonly op: (typeof OPS)[number][0];
  readonly at: number;
  readonly to: number;
  readonly pick: number;
  /** How far whatever overlaps this gets before a person acts or the power goes. */
  readonly wait: number;
}
/** What can happen, and how often. */
const OPS = [
  ["edit", 6],
  ["remove", 1],
  ["look", 2],
  ["send", 8],
  ["resend", 1],
  ["meet", 1],
  ["choose", 2],
  ["undo", 2],
  ["separate", 1],
  ["share", 1],
  ["turn", 1],
  ["crash", 2],
  ["backup", 1],
  ["settle", 1],
] as const;

interface Computer {
  readonly name: string;
  readonly skew: number;
  readonly settings: Map<string, unknown>;
  readonly off: Set<string>;
  readonly running: Set<Fiber.Fiber<unknown, unknown>>;
  /** Whether a person here is shown a choice for a key, unknown while that is changing. */
  readonly choosing: Map<string, boolean>;
  /** Keys a crash left half done. */
  readonly left: Set<string>;
  db: Map<string, unknown>;
  copies: number;
  engine: Deferred.Deferred<Engine.Engine>;
  backup: Map<string, unknown> | undefined;
  /** A person is choosing or undoing here, which replaces these tokens. */
  picking: Array<string | undefined> | undefined;
  /** What another computer sent, of which the person here prefers one side. */
  meeting: ReadonlyArray<Keyed>;
  restored: boolean;
}

const tokenOf = (value: unknown) => (typeof value === "string" ? value : undefined);
const by = (token: string) => token.slice(token.indexOf("@") + 1);

const step = <A>(run: () => A) => Effect.andThen(Effect.yieldNow, Effect.sync(run));

class World {
  readonly sched = new EffectHostScheduler();
  readonly scope = Effect.runSync(Scope.make());
  readonly ops = Semaphore.makeUnsafe(EVERYONE);
  readonly computers: ReadonlyArray<Computer>;
  /** Every token shared, whether nobody has replaced it, and how often it was written. */
  readonly tokens = new Map<string, { readonly key: string; live: boolean; writes: number }>();
  /** Tokens written while their key was separate, by the computer they must not leave. */
  readonly apart = new Map<string, string>();
  /** Keys where a replaced token may come back as a choice, since nobody recorded what it replaced. */
  readonly loose = new Set<string>();
  readonly wires: Array<ReadonlyArray<Keyed>> = [];
  readonly problems: Array<string> = [];
  puts = 0;
  count = 0;

  constructor() {
    this.computers = [
      ["pc", 0],
      ["mac", -400 * DAY],
      ["box", 3 * DAY],
    ].map(([name, skew]) => ({
      name: String(name),
      skew: Number(skew),
      settings: new Map(),
      off: new Set(),
      running: new Set(),
      choosing: new Map(),
      left: new Set(),
      db: new Map(),
      copies: 0,
      engine: Deferred.makeUnsafe(),
      backup: undefined,
      picking: undefined,
      meeting: [],
      restored: false,
    }));
  }

  state(at: Computer, key: string) {
    return at.db.get(`states/${key}`) as State | undefined;
  }

  /** Books each write this computer makes: an edit's first appearance is already booked. */
  wrote(at: Computer, state: State) {
    const last = this.state(at, state.key);
    if (!Equal.equals(last?.entry, state.entry)) at.choosing.delete(state.key);
    const before = last?.entry.siblings ?? [];
    const known = new Set(before.map(Entry.idOf));
    const copy = (at.db.get("copy") as { id: string }).id;
    for (const each of state.entry.siblings) {
      if (each.by !== copy || known.has(Entry.idOf(each))) continue;
      for (const token of at.picking ?? []) this.replaced(token);
      const token = tokenOf(each.value);
      if (token === undefined) {
        // An edit is `on` right away. This removal was preferred, over every value of both sides.
        const theirs = at.meeting.find(({ key }) => key === state.key)?.entry.siblings;
        if (theirs !== undefined && !state.on.some((on) => Entry.idOf(on) === Entry.idOf(each))) {
          for (const { value } of [...before, ...theirs]) this.replaced(tokenOf(value));
        }
        continue;
      }
      // Undoing the arrival that ended a separation shares the value that was kept apart.
      if (at.picking?.length && this.apart.delete(token)) {
        this.tokens.set(token, { key: state.key, live: true, writes: 0 });
      }
      const booked = this.tokens.get(token);
      if (booked === undefined) {
        this.problems.push(`${at.name} shared ${token}, which nobody wrote to share`);
      } else if (booked.writes === 0) booked.writes = 1;
      else {
        booked.writes += 1;
        booked.live = true;
        if (at.picking === undefined && !at.restored && by(token) !== at.name) {
          this.problems.push(`${at.name} claims ${token} as its own edit`);
        }
      }
    }
  }

  /** Notes what a person sees here now that nothing is under way. */
  shows(at: Computer) {
    for (const id of IDS) {
      const state = this.state(at, `settings/${id}`);
      if (state === undefined || state.doing !== undefined) continue;
      const { siblings } = state.entry;
      if (!Equal.equals(Entry.winner(state.entry)?.value, state.base)) continue;
      at.choosing.set(state.key, new Set(siblings.map(({ value }) => value)).size > 1);
    }
  }

  /** The tokens of a key that are from this computer. */
  own(at: Computer, key: string) {
    return (this.state(at, key)?.entry.siblings ?? []).flatMap(({ from, value }) =>
      from === at.name ? [tokenOf(value)] : [],
    );
  }

  replaced(token: string | undefined) {
    const booked = token === undefined ? undefined : this.tokens.get(token);
    if (booked !== undefined) booked.live = false;
  }

  /** Runs `use` on a computer's engine until it ends or the computer crashes. */
  on<A, E>(at: Computer, use: (engine: Engine.Engine) => Effect.Effect<A, E>) {
    return Effect.gen({ self: this }, function* () {
      const clock = yield* Clock.Clock;
      const now = () => clock.currentTimeMillisUnsafe() + at.skew;
      const fiber = yield* Deferred.await(at.engine).pipe(
        Effect.flatMap(use),
        Effect.provideService(Clock.Clock, {
          ...clock,
          currentTimeMillisUnsafe: now,
          currentTimeMillis: Effect.sync(now),
        }),
        Effect.forkIn(this.scope),
      );
      at.running.add(fiber);
      const exit = yield* Fiber.await(fiber);
      at.running.delete(fiber);
      if (at.running.size === 0) this.shows(at);
      return exit._tag === "Success" ? exit.value : undefined;
    });
  }

  boot(at: Computer) {
    return Engine.make({
      kinds: { settings: kind(() => IDS.filter((id) => !at.off.has(id)), at.settings, step) },
      name: Effect.succeed(at.name),
      file: `${at.name} ${at.copies}`,
    }).pipe(
      Effect.provideService(
        Store.Storage,
        storage(at.db, step, (document) => {
          this.puts += 1;
          this.wrote(at, document as State);
        }),
      ),
      Effect.orDie,
      Effect.flatMap((engine) => Deferred.succeed(at.engine, engine)),
    );
  }

  crash(at: Computer, db: Map<string, unknown>) {
    return Effect.gen({ self: this }, function* () {
      const { running } = at;
      at.engine = Deferred.makeUnsafe();
      yield* Fiber.interruptAll([...running]);
      for (const id of IDS) {
        const state = this.state(at, `settings/${id}`);
        if (state?.doing === undefined) continue;
        at.left.add(id);
        const value = at.settings.get(id);
        if (value !== state.base && value !== state.doing.value) this.loose.add(state.key);
      }
      at.db = db;
      yield* this.boot(at);
    });
  }

  edit(at: Computer, id: string, removes: boolean) {
    const key = `settings/${id}`;
    if (at.off.has(id) || at.picking !== undefined) return;
    const state = this.state(at, key);
    if (state?.doing !== undefined && at.left.has(id)) this.loose.add(key);
    const token = `t${this.count++}@${at.name}`;
    if (state?.separate === true) this.apart.set(token, at.name);
    else {
      const seen = tokenOf(at.settings.get(id));
      const booked = seen === undefined ? undefined : this.tokens.get(seen);
      const choosing = at.choosing.get(key);
      if (choosing === false || booked?.writes === 0) this.replaced(seen);
      else {
        for (const own of this.own(at, key)) this.replaced(own);
        if (choosing === undefined && booked !== undefined) {
          booked.live = false;
          booked.writes += 1;
        }
      }
      if (!removes) this.tokens.set(token, { key, live: true, writes: 0 });
    }
    if (removes) at.settings.delete(id);
    else at.settings.set(id, token);
  }

  /** `change` while nobody edits here, replacing the tokens it is told of. */
  pick(at: Computer, change: (engine: Engine.Engine) => Effect.Effect<unknown, unknown>) {
    if (at.picking !== undefined) return Effect.void;
    at.picking = [];
    return Effect.ensuring(
      this.on(at, change),
      Effect.sync(() => (at.picking = undefined)),
    );
  }

  send(from: Computer, to: Computer) {
    return Effect.gen({ self: this }, function* () {
      const entries = yield* this.on(from, (engine) => engine.entries);
      if (entries === undefined) return;
      this.wires.push(entries);
      yield* this.on(to, (engine) => engine.receive(entries));
    });
  }

  separate(at: Computer, id: string, on: boolean) {
    const key = `settings/${id}`;
    return Effect.gen({ self: this }, function* () {
      yield* this.pick(at, (engine) => engine.separate(key, on));
      const token = tokenOf(at.settings.get(id));
      const state = this.state(at, key);
      if (token === undefined || (state?.separate === true) !== on) return;
      if (on && this.tokens.get(token)?.writes === 0) {
        this.tokens.delete(token);
        this.apart.set(token, at.name);
      }
      if (!on && state?.entry.siblings.length === 0 && this.apart.delete(token)) {
        this.tokens.set(token, { key, live: true, writes: 0 });
      }
    });
  }

  run({ op, at: index, to: other, pick, wait }: Act): Effect.Effect<unknown, unknown> {
    const at = this.computers[index]!;
    const to = this.computers[(index + 1 + other) % this.computers.length]!;
    const id = IDS[pick % IDS.length]!;
    const meanwhile = Effect.forEach(Array.from({ length: wait }), () => Effect.yieldNow);
    switch (op) {
      case "edit":
      case "remove":
        return Effect.andThen(
          Effect.map(meanwhile, () => this.edit(at, id, op === "remove")),
          pick < 3 ? this.on(at, (engine) => engine.look) : Effect.void,
        );
      case "look":
        return this.on(at, (engine) => engine.look);
      case "send":
        return this.send(at, to);
      case "resend": {
        const wire = this.wires[pick * 7];
        return wire === undefined ? Effect.void : this.on(at, (engine) => engine.receive(wire));
      }
      case "meet":
        return Effect.flatMap(
          this.on(to, (engine) => engine.join),
          (entries = []) =>
            this.pick(at, (engine) => {
              at.meeting = entries;
              return Effect.ensuring(
                engine.meet(entries, pick % 2 === 0 ? "here" : "there"),
                Effect.sync(() => (at.meeting = [])),
              );
            }),
        );
      case "choose":
        return this.pick(at, (engine) =>
          Effect.gen({ self: this }, function* () {
            yield* engine.look;
            const [first] = (yield* engine.status).choices;
            if (first === undefined) return;
            const chosen = first.choices[pick % first.choices.length]!;
            const others = first.choices.filter((each) => each !== chosen);
            if (pick > 1) yield* this.send(to, at);
            at.picking = first.choices.map(({ value }) => tokenOf(value));
            yield* engine.choose(
              first.key,
              chosen.id,
              others.map((each) => each.id),
            );
          }),
        );
      case "undo":
        return this.pick(at, (engine) =>
          Effect.gen({ self: this }, function* () {
            yield* engine.look;
            const all = (yield* engine.status).changes.filter((each) => each.undoable);
            const change = all[pick % Math.max(1, all.length)];
            if (change === undefined) return;
            at.picking = [tokenOf(change.after)];
            if (at.choosing.get(change.key) !== false) at.picking.push(...this.own(at, change.key));
            yield* engine.undo(change.id);
          }),
        );
      case "separate":
      case "share":
        return at.off.has(id) ? Effect.void : this.separate(at, id, op === "separate");
      case "turn":
        return Effect.sync(() => void (at.off.delete(id) || at.off.add(id)));
      case "crash":
        return Effect.all(
          [
            this.send(to, at),
            Effect.andThen(
              meanwhile,
              Effect.suspend(() => this.crash(at, at.db)),
            ),
          ],
          { concurrency: "unbounded" },
        ).pipe(Effect.map(() => pick > 1 && this.edit(at, id, false)));
      case "backup":
        return this.alone(this.restore(at, to));
      case "settle":
        return this.alone(this.settle());
    }
  }

  alone<A, E>(effect: Effect.Effect<A, E>) {
    return Effect.andThen(this.ops.release(1), this.ops.withPermits(EVERYONE)(effect)).pipe(
      Effect.ensuring(this.ops.take(1)),
    );
  }

  /** Copies the database, or puts the copy back once another computer has all this one had. */
  restore(at: Computer, to: Computer) {
    return Effect.gen({ self: this }, function* () {
      const apart = [...at.db.values()].some((each) => (each as State).separate);
      if (at.backup === undefined) {
        if (!apart) at.backup = new Map(at.db);
        return;
      }
      if (apart) return;
      yield* this.on(at, (engine) => engine.look);
      yield* this.send(at, to);
      at.copies += 1;
      at.restored = true;
      for (const id of IDS) this.loose.add(`settings/${id}`);
      const { backup } = at;
      at.backup = undefined;
      yield* this.crash(at, backup);
    });
  }

  /** Everyone talks until nothing moves. Then the promises are checked. */
  settle() {
    return Effect.gen({ self: this }, function* () {
      const talk = Effect.gen({ self: this }, function* () {
        for (const at of this.computers) {
          at.off.clear();
          yield* this.on(at, (engine) => engine.look);
          for (const to of this.computers) if (to !== at) yield* this.send(at, to);
        }
      });
      yield* talk;
      yield* talk;
      yield* talk;
      const puts = this.puts;
      yield* talk;
      if (this.puts !== puts) this.problems.push("hearing the same things again changed something");
      for (const id of IDS) this.settled(`settings/${id}`, id);
    });
  }

  settled(key: string, id: string) {
    const [first = Entry.empty, ...others] = this.computers.map(
      (at) => this.state(at, key)?.entry ?? Entry.empty,
    );
    if (others.some((each) => !Equal.equals(each, first))) {
      this.problems.push(`the computers differ on ${key}`);
    }
    const have = new Set(first.siblings.map(({ value }) => value));
    for (const [token, booked] of this.tokens) {
      if (booked.key !== key) continue;
      if (booked.live && !have.has(token)) {
        this.problems.push(`${token} was lost: nobody replaced it`);
      }
      if (!booked.live && booked.writes < 2 && have.has(token) && !this.loose.has(key)) {
        this.problems.push(`${token} is back after somebody replaced it`);
      }
    }
    for (const at of this.computers) {
      const inForce = Entry.winner(first)?.value;
      const separate = this.state(at, key)?.separate === true;
      if (!separate && at.settings.get(id) !== inForce) {
        this.problems.push(`${at.name} has ${at.settings.get(id)} for ${key}, not ${inForce}`);
      }
      const everything = JSON.stringify([[...at.db], [...at.settings]]);
      for (const [token, owner] of this.apart) {
        if (owner !== at.name && everything.includes(`"${token}"`)) {
          this.problems.push(`${at.name} has ${token}, which ${owner} keeps separate`);
        }
      }
    }
  }

  async start() {
    for (const at of this.computers) await this.sched.run(this.boot(at));
    return this;
  }

  act(action: Act) {
    return this.sched.run(
      this.ops
        .withPermits(1)(Effect.ignore(this.run(action)))
        .pipe(Effect.as("done")),
    );
  }
}

const worldHost = host<World, Act, string, { readonly problems: ReadonlyArray<string> }>({
  open: () => new World().start(),
  act: (world, action) => world.act(action),
  observe: ({ problems }) => ({ problems: [...problems] }),
  scheduler: ({ sched }) => sched,
});

const decodeReply = Schema.decodeUnknownSync(Schema.Literal("done"));

export default test<Act, Record<string, never>, { world: typeof worldHost }>({
  id: "sync",
  maxSteps: 60,
  concurrency: 2,
  hosts: { world: worldHost },
  state: () => ({}),
  choices: (): Array<Choice<Act>> =>
    OPS.map(([op, weight]) =>
      generated(
        op,
        g.object({
          op: g.element([op]),
          at: g.int(0, 2),
          to: g.int(0, 1),
          pick: g.int(0, 3),
          wait: g.int(0, 40),
        }),
        weight,
      ),
    ),
  act(w, action) {
    w.hosts.world.send(action);
  },
  reply(_, __, raw) {
    decodeReply(raw);
  },
  check(w) {
    const [problem] = w.snapshots.world.problems;
    assert(problem === undefined, "sync-promises", problem ?? "");
  },
});
