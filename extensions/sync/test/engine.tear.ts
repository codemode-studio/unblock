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
 * One key is an extension, put in place by the real steps over a pretend folder. Its files travel
 * apart from its entry, it waits for a person's approval, may not start and is turned off for
 * crashing. The same files can also run as something else, or be here while they are off. Files
 * that nobody here turned on or approved, as what they run, must never run.
 *
 * One key is a project, which people add, rename, remove and forget everywhere by themselves, with
 * a second checkout beside it. Removing it must stay a local matter, only forgetting may take it off
 * what is shared, and one that is added takes what is shared, not the reverse.
 *
 * Run it with `vp run tear`; it needs Bun on PATH.
 */
import { ExtensionId } from "@unblock/contracts/extension";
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
import * as SubscriptionRef from "effect/SubscriptionRef";

import {
  approvalOf,
  place,
  recordingAllows,
  recover,
  runsMore,
  standing,
} from "../../extensions/src/placing.ts";
import { empty, ground, type Place } from "../../extensions/test/ground.ts";
import { type Standing, standing as standIn } from "../../projects/src/standing.ts";
import * as Engine from "../src/engine.ts";
import * as Entry from "../src/entry.ts";
import type { Kind } from "../src/kind.ts";
import type { Keyed, State } from "../src/model.ts";
import { kind, storage } from "./memory.ts";

const IDS = ["theme", "rules"];
const COST = "extensions/cost";
const SEPARABLE = [...IDS.map((id) => `settings/${id}`), COST];
const VOREA = "projects/vorea";
const KEYS = [...SEPARABLE, VOREA];
const ID = Schema.decodeSync(ExtensionId)("cost");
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
  ["change", 4],
  ["flip", 2],
  ["take", 1],
  ["add", 3],
  ["rename", 3],
  ["drop", 2],
  ["forget", 1],
  ["approve", 3],
  ["fetch", 2],
  ["spoil", 1],
  ["stop", 1],
  ["lose", 1],
  ["crash", 4],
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
  /** The extension here, the files that arrived, and the approvals it goes by. */
  readonly cost: Place;
  readonly files: Set<string>;
  readonly allowed: Set<string>;
  /** What a person here really turned on or approved, with what it runs as. */
  readonly trusted: Set<string>;
  /** The checkouts of one repository here, oldest first. One is `beside` while another is shared. */
  projects: ReadonlyArray<{ readonly id: string; title: string; beside: boolean }>;
  /** Files that don't start here for now. */
  readonly spoiled: Set<string>;
  repository: Semaphore.Semaphore;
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

/** `files` is new with each write, for the oracle. What would be hashed and run is `code`. */
interface Version {
  readonly files: string;
  readonly code: string;
  readonly as: string;
  readonly on: boolean;
}
const treeOf = ({ files, code, as }: Omit<Version, "on">) => [files, code, as].join(" ");
const versionIn = (tree: string) => {
  const [files = "", code = "", as = ""] = tree.split(" ");
  return { files, code, as };
};
const isVersion = (value: unknown): value is Version => typeof value === "object" && value !== null;
const tokenOf = (value: unknown) =>
  isVersion(value) ? value.files : typeof value === "string" ? value : undefined;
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
  /** Titles of projects as they were added where one was shared, which must stay there. */
  readonly firsts = new Set<string>();
  /** Titles given while nothing was shared. They may be shared once something is again. */
  readonly quiet = new Set<string>();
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
      cost: empty(),
      files: new Set(),
      allowed: new Set(),
      trusted: new Set(),
      projects: [],
      spoiled: new Set(),
      repository: Semaphore.makeUnsafe(1),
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
      if (state.key === VOREA) {
        if (token === undefined && at.picking === undefined) {
          this.problems.push(`${at.name} took the project away, which nobody forgot`);
        }
        const wasShared = last !== undefined && Entry.winner(last.entry)?.value !== undefined;
        if (token !== undefined && this.firsts.has(token) && wasShared && !at.restored) {
          this.problems.push(`${at.name} shared ${token} over the title that was shared`);
        }
        const isAgain = !at.picking?.length && last?.base === undefined;
        const isFree = this.quiet.has(token ?? "") || (this.firsts.has(token ?? "") && !wasShared);
        if (token !== undefined && (isAgain || isFree)) {
          const { writes } = this.tokens.get(token) ?? { writes: 0 };
          this.firsts.delete(token);
          this.tokens.set(token, { key: VOREA, live: true, writes: writes + 1 });
          continue;
        }
      }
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
    for (const key of KEYS) {
      const state = this.state(at, key);
      if (state === undefined || state.doing !== undefined) continue;
      if (!Equal.equals(Entry.winner(state.entry)?.value, state.base)) continue;
      at.choosing.set(state.key, Entry.choices(state.entry).length > 1);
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
      kinds: Effect.succeed({
        settings: kind(() => IDS.filter((id) => !at.off.has(id)), at.settings, step),
        extensions: this.extensions(at),
        projects: this.projects(at),
      }),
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

  starts(at: Computer, tree: string) {
    const { code, as } = versionIn(tree);
    if (!at.trusted.has(`${code} ${as}`)) {
      this.problems.push(`${at.name} ran ${tree}, which nobody there let run`);
    }
    return at.spoiled.has(code) ? "It doesn't start." : undefined;
  }

  steps(at: Computer) {
    return ground(at.cost, step, (tree) => this.starts(at, tree));
  }

  /** With the repository to itself, once what a crash left is settled, as the extension does. */
  repositoryFor<A, E>(at: Computer, effect: Effect.Effect<A, E>) {
    return Effect.suspend(() =>
      at.cost.placing === undefined ? Effect.void : recover(this.steps(at), at.cost.placing),
    ).pipe(Effect.orDie, Effect.andThen(effect), at.repository.withPermit);
  }

  extensions(at: Computer): Kind {
    const { cost } = at;
    const value = () => {
      const stands = standing({
        recorded: cost.head !== undefined,
        folder: cost.folder !== undefined,
        loaded: true,
        placing: cost.placing !== undefined,
      });
      if (stands === "unclear" || stands === "unrecorded") return undefined;
      return stands === "none"
        ? { title: "cost" }
        : { title: "cost", value: this.valueAt(at, COST) };
    };
    const list = step(() => {
      const now = value();
      return new Map(now === undefined ? [] : [["cost", now]]);
    });
    const put = Effect.fnUntraced({ self: this }, function* (expected: unknown, wanted: unknown) {
      const now = value();
      if (now === undefined || !Equal.equals(now.value, expected)) return "changed";
      const was = {
        on: isVersion(expected) && expected.on,
        crashed: cost.crashed !== undefined,
        ...(cost.head === undefined ? {} : { tree: cost.head }),
      };
      const placing = { extension: ID, title: "cost", was };
      if (!isVersion(wanted)) {
        yield* place(this.steps(at), { ...placing, on: false });
        return "saved";
      }
      const { code, as, on } = wanted;
      const tree = treeOf(wanted);
      const approval = approvalOf(code, as);
      const isAllowed = at.allowed.has(approval);
      if (isVersion(expected) && expected.code === code && expected.as === as) {
        if (cost.crashed === undefined && runsMore(expected, wanted, true) && !isAllowed) {
          return { held: "Needs approval.", approval: { hash: approval } };
        }
        const problem = yield* step(() => {
          const runs = on && cost.crashed === undefined;
          const why = runs && !cost.on ? this.starts(at, tree) : undefined;
          if (why !== undefined) return why;
          cost.head = cost.folder = tree;
          if (cost.crashed !== undefined) cost.crashed = { on };
          else cost.on = on;
          cost.running = runs ? tree : undefined;
          return undefined;
        });
        return problem === undefined ? "saved" : { held: problem };
      }
      if (!at.files.has(code)) return { held: "Waiting for its files." };
      if (!isAllowed) return { held: "Needs approval.", approval: { hash: approval } };
      yield* step(() => (cost.staged = tree));
      const problem = yield* place(this.steps(at), { ...placing, tree, on });
      if (problem !== undefined) return { held: problem };
      return "saved";
    });
    return {
      list: () => list,
      replace: (_, expected, wanted) => Effect.orDie(this.repositoryFor(at, put(expected, wanted))),
      files: {
        want: (values) =>
          step(() =>
            values.flatMap(({ value: each }) =>
              isVersion(each) && !at.files.has(each.code) ? [each.code] : [],
            ),
          ),
        read: (hash) =>
          step(() => (at.files.has(hash) ? new TextEncoder().encode(hash) : undefined)),
        write: (hash) => step(() => void at.files.add(hash)),
      },
      approve: (_, hash) => step(() => void at.allowed.add(hash)),
    };
  }

  /** The project here that is shared, which the real rule names. */
  vorea(at: Computer) {
    const last = at.db.get("checkouts") as Standing | undefined;
    const now = standIn(
      at.projects.map(({ id }) => id),
      last,
    );
    return { now, project: at.projects.find(({ id }) => id === now?.project) };
  }

  projects(at: Computer): Kind {
    return {
      list: (known) =>
        step(() => {
          if (at.off.has("vorea")) return new Map();
          const { now, project } = this.vorea(at);
          if (project?.beside) this.problems.push(`${at.name} shares its second checkout`);
          if (known.length > 0 && now !== undefined) {
            at.db.set("checkouts", now);
            for (const each of at.projects) each.beside = each !== project;
          }
          if (project === undefined && known.length === 0) return new Map();
          const here =
            project === undefined
              ? { here: null, address: "vorea" }
              : { here: project.id, stays: true as const, value: project.title };
          return new Map([["vorea", { title: "vorea", ...here }]]);
        }),
      replace: (_, expected, value) =>
        step(() => {
          const { project } = this.vorea(at);
          if (project === undefined || project.title !== expected) return "changed";
          if (typeof value !== "string") {
            this.problems.push(`${at.name} was asked to remove a project`);
            return "changed";
          }
          project.title = value;
          return "saved";
        }),
    };
  }

  /** A person adds a checkout, whose title is that of its folder. */
  add(at: Computer) {
    if (at.projects.length > 1) return;
    const { project } = this.vorea(at);
    const state = this.state(at, VOREA);
    // Sync that never looked can't tell this one from one that was here all along.
    const isKnown = state?.here !== undefined;
    const isShared = isKnown && Entry.winner(state.entry)?.value !== undefined;
    const title = `t${this.count++}@${at.name}`;
    at.projects = [...at.projects, { id: `p${title}`, title, beside: false }];
    if (isShared) this.firsts.add(title);
    else if (state !== undefined || project !== undefined) this.quiet.add(title);
    else this.tokens.set(title, { key: VOREA, live: true, writes: 0 });
  }

  rename(at: Computer) {
    const { project } = this.vorea(at);
    const state = this.state(at, VOREA);
    if (project === undefined || at.off.has("vorea")) return;
    const isApart = state !== undefined && Entry.winner(state.entry)?.value === undefined;
    if (isApart) this.quiet.add((project.title = `t${this.count++}@${at.name}`));
    else if (state?.here === project.id)
      project.title = this.edit(at, VOREA, false) ?? project.title;
  }

  /** A person removes a checkout here, with any title it was given that sync didn't see. */
  drop(at: Computer, last: boolean) {
    const gone = last ? at.projects.at(-1) : this.vorea(at).project;
    if (gone === undefined) return;
    at.projects = at.projects.filter((each) => each !== gone);
    if (this.tokens.get(gone.title)?.writes !== 0) return;
    this.tokens.delete(gone.title);
    this.quiet.add(gone.title);
    this.loose.add(VOREA);
  }

  /** Brings the files `to` still misses, whichever `from` has. */
  fetch(from: Computer, to: Computer) {
    return Effect.gen({ self: this }, function* () {
      const wanted = yield* this.on(to, (engine) => SubscriptionRef.get(engine.wanted));
      for (const hash of wanted?.keys() ?? []) {
        const bytes = yield* this.on(from, (engine) => engine.fileOf(hash));
        if (bytes !== undefined) yield* this.on(to, (engine) => engine.keep(hash, bytes));
      }
      yield* this.on(to, (engine) => engine.look);
    });
  }

  /** Waits until the extension here is on its way in, if it is, and `steps` more. */
  placing({ cost }: Computer, steps: number) {
    return Effect.gen(function* () {
      for (let most = 300; most > 0 && cost.placing === undefined; most--) yield* Effect.yieldNow;
      for (let more = 0; more < steps; more++) yield* Effect.yieldNow;
    });
  }

  /** A person puts a folder that got lost back. */
  find(at: Computer) {
    const { cost } = at;
    return this.repositoryFor(
      at,
      Effect.sync(() => {
        cost.folder ??= cost.head;
        if (cost.on && cost.crashed === undefined) cost.running = cost.folder;
      }),
    );
  }

  /** A person lets everything that waits here run. */
  approve(at: Computer) {
    return this.on(at, (engine) =>
      Effect.gen({ self: this }, function* () {
        const { held } = yield* engine.status;
        const shown = held.flatMap(({ key, approval }) => {
          const value = Entry.winner(this.state(at, key)?.entry ?? Entry.empty)?.value;
          if (approval === undefined || !isVersion(value)) return [];
          const { code, as } = value;
          if (approval.hash === approvalOf(code, as)) at.trusted.add(`${code} ${as}`);
          return [{ key, hash: approval.hash }];
        });
        yield* engine.approve(shown);
      }),
    );
  }

  /**
   * A person records another version of the extension here, or removes it. `how` makes it new code,
   * the code that is here as something else, or the version here turned on or off.
   */
  change(at: Computer, on: boolean, how: "new" | "other" | "flip" | "remove") {
    const { cost } = at;
    return this.repositoryFor(
      at,
      Effect.sync(() => {
        const last = cost.head === undefined ? undefined : versionIn(cost.head);
        if (how === "flip" && (last === undefined || cost.crashed !== undefined)) return;
        const files = this.edit(at, COST, how === "remove");
        if (files === undefined) return;
        const isOn = how === "flip" ? !cost.on : on && how !== "remove";
        const { code, as } =
          last === undefined || how === "new" ? { code: `of-${files}`, as: "own" } : last;
        const other = as === "own" ? "git" : "own";
        const version = { files, code, as: how === "other" ? other : as };
        const tree = how === "remove" ? undefined : treeOf(version);
        cost.crashed = undefined;
        cost.head = cost.folder = tree;
        cost.on = isOn;
        cost.running = isOn ? tree : undefined;
        if (tree === undefined) return;
        at.files.add(code);
        if (isOn) at.trusted.add(`${code} ${version.as}`);
        if (recordingAllows(true, isOn)) at.allowed.add(approvalOf(code, version.as));
      }),
    );
  }

  crash(at: Computer, db: Map<string, unknown>) {
    return Effect.gen({ self: this }, function* () {
      const { running } = at;
      at.engine = Deferred.makeUnsafe();
      yield* Fiber.interruptAll([...running]);
      at.repository = Semaphore.makeUnsafe(1);
      for (const key of KEYS) {
        const state = this.state(at, key);
        if (state?.doing === undefined) continue;
        at.left.add(key);
        const value = this.valueAt(at, key);
        if (!Equal.equals(value, state.base) && !Equal.equals(value, state.doing.value)) {
          this.loose.add(state.key);
        }
      }
      at.db = db;
      yield* this.boot(at);
      yield* this.on(at, (engine) => engine.look);
      yield* this.repositoryFor(at, Effect.void);
    });
  }

  valueAt(at: Computer, key: string) {
    const { cost, settings } = at;
    if (key === VOREA) return this.vorea(at).project?.title;
    if (key !== COST) return settings.get(key.slice("settings/".length));
    return cost.head === undefined
      ? undefined
      : { ...versionIn(cost.head), on: cost.crashed?.on ?? cost.on };
  }

  /** Books the token a person writes over what is here, for `save` to put there. */
  edit(at: Computer, key: string, removes: boolean) {
    if (at.off.has(key.slice(key.indexOf("/") + 1)) || at.picking !== undefined) return undefined;
    const state = this.state(at, key);
    if (state?.doing !== undefined && at.left.has(key)) this.loose.add(key);
    const token = `t${this.count++}@${at.name}`;
    if (state?.separate === true) this.apart.set(token, at.name);
    else {
      const seen = tokenOf(this.valueAt(at, key));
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
    return token;
  }

  set(at: Computer, id: string, removes: boolean) {
    const token = this.edit(at, `settings/${id}`, removes);
    if (token === undefined) return;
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

  separate(at: Computer, key: string, on: boolean) {
    return Effect.gen({ self: this }, function* () {
      yield* this.pick(at, (engine) => engine.separate(key, on));
      const token = tokenOf(this.valueAt(at, key));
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
          Effect.map(meanwhile, () => this.set(at, id, op === "remove")),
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
        return at.off.has(id)
          ? Effect.void
          : this.separate(at, SEPARABLE[pick % SEPARABLE.length]!, op === "separate");
      case "add":
        return Effect.map(meanwhile, () => this.add(at));
      case "rename":
        return Effect.map(meanwhile, () => this.rename(at));
      case "drop":
        return Effect.map(meanwhile, () => this.drop(at, pick === 0));
      case "forget":
        return this.pick(at, (engine) =>
          Effect.gen({ self: this }, function* () {
            yield* engine.look;
            if ((yield* engine.status).offers.length === 0) return;
            const siblings = this.state(at, VOREA)?.entry.siblings ?? [];
            at.picking = siblings.map(({ value }) => tokenOf(value));
            yield* engine.forget(VOREA);
          }),
        );
      case "change":
      case "take":
        return Effect.andThen(
          meanwhile,
          this.change(at, pick > 0, op === "take" ? "remove" : pick === 3 ? "other" : "new"),
        );
      case "flip":
        return Effect.andThen(meanwhile, this.change(at, true, "flip"));
      case "approve":
        return this.approve(at);
      case "fetch":
        return this.fetch(to, at);
      case "spoil":
        return Effect.sync(() => {
          const { code } = Object(this.state(at, COST)?.entry.siblings.at(-1)?.value);
          if (typeof code === "string") at.spoiled.add(code);
        });
      case "stop":
        return this.repositoryFor(
          at,
          Effect.sync(() => {
            const { cost } = at;
            if (cost.running === undefined) return;
            cost.crashed = { on: true };
            cost.on = false;
            cost.running = undefined;
          }),
        );
      case "lose":
        return this.repositoryFor(
          at,
          Effect.sync(() => {
            at.cost.folder = undefined;
            at.cost.running = undefined;
          }),
        );
      case "turn":
        return Effect.sync(() => {
          const what = pick === 3 ? "vorea" : id;
          if (!at.off.delete(what)) at.off.add(what);
        });
      case "crash":
        return Effect.all(
          [
            Effect.gen({ self: this }, function* () {
              yield* this.send(to, at);
              if (pick % 2 === 1) yield* this.fetch(to, at);
              yield* this.approve(at);
            }),
            Effect.andThen(
              pick % 2 === 1 ? this.placing(at, wait % 20) : meanwhile,
              Effect.suspend(() => this.crash(at, at.db)),
            ),
          ],
          { concurrency: "unbounded" },
        ).pipe(Effect.map(() => pick > 1 && this.set(at, id, false)));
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
      for (const key of KEYS) this.loose.add(key);
      for (const each of at.projects) each.beside = false;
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
          at.spoiled.clear();
          yield* this.find(at);
          yield* this.on(at, (engine) => engine.look);
          for (const to of this.computers) {
            if (to === at) continue;
            yield* this.send(at, to);
            yield* this.fetch(at, to);
            yield* this.approve(to);
          }
        }
      });
      yield* talk;
      yield* talk;
      yield* talk;
      const puts = this.puts;
      yield* talk;
      if (this.puts !== puts) this.problems.push("hearing the same things again changed something");
      for (const key of KEYS) this.settled(key);
      for (const { name, cost } of this.computers) {
        const meant = cost.crashed === undefined && cost.on ? cost.head : undefined;
        if (cost.folder !== cost.head || cost.running !== meant || cost.placing !== undefined) {
          this.problems.push(`${name} has a half-done extension: ${JSON.stringify(cost)}`);
        }
      }
    });
  }

  settled(key: string) {
    const [first = Entry.empty, ...others] = this.computers.map(
      (at) => this.state(at, key)?.entry ?? Entry.empty,
    );
    if (others.some((each) => !Equal.equals(each, first))) {
      this.problems.push(`the computers differ on ${key}`);
    }
    const have = new Set(first.siblings.map(({ value }) => tokenOf(value)));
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
      const value = this.valueAt(at, key);
      const isApart = key === VOREA && (value === undefined || inForce === undefined);
      if (!separate && !isApart && !Equal.equals(value, inForce)) {
        const [has, wants] = [value, inForce].map((each) => JSON.stringify(each));
        this.problems.push(`${at.name} has ${has} for ${key}, not ${wants}`);
      }
      const everything = JSON.stringify([[...at.db], [...at.settings], at.cost, [...at.files]]);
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
