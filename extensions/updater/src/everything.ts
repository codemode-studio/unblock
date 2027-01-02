// Updating the linked machines first, this one last after a countdown, and saying how it went after
// the restart follow T3 Code (https://github.com/pingdotgg/t3code),
// apps/web/src/components/sidebar/updateEverythingRun.tsx and useUpdateEverything.ts at commit
// b8dbec2cb. Copyright (c) 2026 T3 Tools Inc. MIT License: see
// packages/orchestration-shared/LICENSE-T3CODE.

import type { Caller } from "@unblock/contracts/caller";
import type { LinkState } from "@unblock/contracts/link";
import { Command, type Machine, Store } from "@unblock/sdk";
import * as Deferred from "effect/Deferred";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as FiberMap from "effect/FiberMap";
import * as Option from "effect/Option";
import * as RcRef from "effect/RcRef";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import { type Everything, Outcome, type RunMachine, type State, Theirs } from "./model.ts";

const KERNEL: Caller = { level: "full-access", who: "kernel" };
const COUNTDOWN = 5_000;
const OUTCOME_LASTS = 10 * 60 * 1000;
const DOWNLOADS_WITHIN = "30 minutes";
const RETURNS_WITHIN = "3 minutes";
const decodeTheirs = Schema.decodeUnknownEffect(Theirs);

export interface Here {
  /** What this machine is called. */
  readonly name: Effect.Effect<string>;
  /** The version this copy came as, when its files say. */
  readonly running: string | undefined;
  readonly state: SubscriptionRef.SubscriptionRef<State>;
  /** Looks for a release without showing that it does. */
  readonly check: Effect.Effect<unknown>;
  readonly prepare: Effect.Effect<unknown, Command.Failure>;
  readonly restart: Effect.Effect<unknown, Command.Failure>;
}

/** What a linked machine's updater last said, "away" while it can't be reached. */
type Said = Theirs | "away" | "none";
type Run = NonNullable<Everything["run"]>;

interface Target {
  readonly name: string;
  readonly version: string;
}

interface Model {
  readonly here: string;
  readonly checking: boolean;
  /** Undefined until they are read. */
  readonly links: ReadonlyArray<LinkState> | undefined;
  readonly theirs: ReadonlyMap<string, Said>;
  readonly run?: Run;
  readonly outcome?: Outcome;
}

const offered = ({ phase, available }: Theirs | State) =>
  phase === "unsupported" || phase === "restarting" ? undefined : available?.version;

/** How much of its download a machine has. Unpacking comes after it and reports none. */
const downloaded = ({ step, percent }: Theirs) => (step === "unpack" ? 100 : percent);

const missing = ({ phase, current, available }: Theirs | State, release: string) =>
  (phase === "idle" || phase === "ready") &&
  current !== undefined &&
  current.version !== release &&
  available?.version !== release;

const isObject = (said: Said | undefined): said is Theirs => typeof said === "object";

const within =
  (duration: Duration.Input, reason: string) =>
  <A, E, R>(self: Effect.Effect<A, E, R>) =>
    Effect.timeoutOrElse(self, { duration, orElse: () => Effect.fail(reason) });

const machineOf = ({ name, label, level }: LinkState, said: Said | undefined) => {
  const skipped =
    said === "away"
      ? "Not connected"
      : said === "none"
        ? "It has no updater."
        : said?.phase === "unsupported"
          ? (said.reason ?? "It can’t update itself.")
          : level !== "full-access" && said && offered(said)
            ? "Its link here isn’t full access."
            : undefined;
  if (skipped !== undefined) return { name, label, skipped };
  const version = isObject(said) ? offered(said) : undefined;
  return { name, label, ...(version && { version }) };
};

export const make = Effect.fnUntraced(function* (here: Here, links: Machine.Links["Service"]) {
  const saved = yield* Store.value("outcome", Outcome);
  const scope = yield* Effect.scope;
  const model = yield* SubscriptionRef.make<Model>({
    here: yield* here.name,
    checking: false,
    links: undefined,
    theirs: new Map(),
  });
  const change = (edit: (now: Model) => Model) => SubscriptionRef.update(model, edit);
  const hear = (name: string, said: Said) =>
    change((now) => ({ ...now, theirs: new Map(now.theirs).set(name, said) }));

  const forget = Effect.ignore(saved.delete);
  const before = yield* Effect.orElseSucceed(
    Effect.map(saved.get, Option.getOrUndefined),
    () => undefined,
  );
  if (before !== undefined) {
    yield* forget;
    const { version, ...others } = before;
    const applied = !version || !here.running || here.running === version;
    if (Date.now() - before.at < OUTCOME_LASTS) {
      yield* change((now) => ({ ...now, outcome: applied ? before : others }));
    }
  }

  const call = (name: string, command: string, caller: Caller) =>
    links.call(name, { command, input: {}, caller }).pipe(
      Effect.flatMap(decodeTheirs),
      Effect.tap((said) => hear(name, said)),
      Effect.mapError((error) =>
        error._tag === "CallRefused"
          ? "Its version can’t be updated from here yet. Update it there once."
          : error._tag === "CallFailed"
            ? error.detail
            : error.message,
      ),
    );

  const follow = ({ name }: LinkState) =>
    links.watch(name, { stream: "updater.state", input: {}, caller: KERNEL }).pipe(
      Stream.runForEach((watched) =>
        "away" in watched
          ? hear(name, "away")
          : Effect.gen(function* () {
              const said = yield* decodeTheirs(watched.item);
              yield* hear(name, said);
              if (said.phase === "idle" && said.current === undefined) {
                yield* Effect.forkChild(Effect.ignore(call(name, "updater.check", KERNEL)));
              }
            }),
      ),
      Effect.catch(() => hear(name, "none")),
      Effect.repeat(Schedule.spaced("1 minute")),
    );

  const told = new Set<string>();
  /** Has each machine look for a release that another one found, as it looks by itself only hourly. */
  const tell = Effect.gen(function* () {
    const { theirs } = yield* SubscriptionRef.get(model);
    const mine = yield* SubscriptionRef.get(here.state);
    const all = [
      { name: "", said: mine, check: here.check },
      ...[...theirs].flatMap(([name, said]) =>
        isObject(said) ? [{ name, said, check: call(name, "updater.check", KERNEL) }] : [],
      ),
    ];
    for (const release of new Set(all.map(({ said }) => offered(said)))) {
      if (release === undefined) continue;
      for (const { name, said, check } of all) {
        const key = `${name} ${release}`;
        if (told.has(key) || !missing(said, release)) continue;
        told.add(key);
        yield* Effect.forkIn(Effect.ignore(check), scope, { startImmediately: true });
      }
    }
  });

  /** Linked machines are followed only while someone looks or a run needs them. */
  const following = yield* RcRef.make({
    acquire: Effect.gen(function* () {
      const called = yield* here.name;
      yield* change((now) => ({ ...now, here: called, links: undefined, theirs: new Map() }));
      const fibers = yield* FiberMap.make<string>();
      yield* links.changes.pipe(
        Stream.runForEach((all) =>
          Effect.gen(function* () {
            const live = all.filter(({ ended }) => ended === undefined);
            const names = new Set<string>(live.map(({ name }) => name));
            yield* change((now) => ({
              ...now,
              links: live,
              theirs: new Map([...now.theirs].filter(([name]) => names.has(name))),
            }));
            for (const [name] of fibers) {
              if (!names.has(name)) yield* FiberMap.remove(fibers, name);
            }
            for (const link of live) {
              yield* FiberMap.run(fibers, link.name, follow(link), { onlyIfMissing: true });
            }
          }),
        ),
        Effect.catch(() => change((now) => ({ ...now, links: [] }))),
        Effect.forkScoped,
      );
      yield* Stream.merge(SubscriptionRef.changes(model), SubscriptionRef.changes(here.state)).pipe(
        Stream.runForEach(() => tell),
        Effect.forkScoped,
      );
    }),
  });

  /** Follows the linked machines and waits a while for each to say something. */
  const met = Effect.andThen(
    RcRef.get(following),
    SubscriptionRef.changes(model).pipe(
      Stream.filter(({ links: all, theirs }) => !!all?.every(({ name }) => theirs.has(name))),
      Stream.runHead,
      Effect.timeoutOption("10 seconds"),
    ),
  );

  const viewOf = ({ links: linked, theirs, run, ...now }: Model): Everything => ({
    checking: now.checking,
    here: now.here,
    machines: (linked ?? []).map((link) => machineOf(link, theirs.get(link.name))),
    ...(run && {
      run: {
        ...run,
        machines: run.machines.map((each) => {
          const said = theirs.get(each.name);
          const percent = isObject(said) ? downloaded(said) : undefined;
          return each.status === "downloading" && percent !== undefined
            ? { ...each, percent }
            : each;
        }),
      },
    }),
    ...(now.outcome && { outcome: now.outcome }),
  });
  const view = Effect.map(SubscriptionRef.get(model), viewOf);

  const changeRun = (edit: (run: Run) => Run | undefined) =>
    change(({ run, ...now }) => {
      const next = run && edit(run);
      return next === undefined ? now : { ...now, run: next };
    });
  const progress = (name: string, edit: Partial<RunMachine>) =>
    changeRun((run) => ({
      ...run,
      machines: run.machines.map((each) => (each.name === name ? { ...each, ...edit } : each)),
    }));

  const heard = (name: string, enough: (said: Said) => boolean) =>
    SubscriptionRef.changes(model).pipe(
      Stream.map(({ theirs }) => theirs.get(name)),
      Stream.filter((said) => said !== undefined && enough(said)),
      Stream.runHead,
      Effect.map(Option.getOrUndefined),
    );

  const updateThere = ({ name, version }: Target, caller: Caller) =>
    Effect.gen(function* () {
      yield* call(name, "updater.prepare", caller);
      const prepared = yield* heard(
        name,
        (said) =>
          isObject(said) && (said.phase === "ready" || (said.phase === "idle" && !!said.error)),
      ).pipe(within(DOWNLOADS_WITHIN, "The download took more than 30 minutes."));
      if (isObject(prepared) && prepared.phase !== "ready") {
        return yield* Effect.fail(prepared.error ?? "");
      }
      const going = (isObject(prepared) && prepared.available?.version) || version;
      yield* progress(name, { status: "restarting" });
      yield* call(name, "updater.restart", caller);
      const after = yield* Effect.gen(function* () {
        const left = yield* heard(
          name,
          (said) => !isObject(said) || (said.phase !== "restarting" && !!said.error),
        );
        if (isObject(left)) return yield* Effect.fail(left.error ?? "");
        return yield* call(name, "updater.check", caller).pipe(
          Effect.retry(Schedule.spaced("2 seconds")),
        );
      }).pipe(within(RETURNS_WITHIN, "It didn’t come back within 3 minutes of restarting."));
      if (after.current?.version !== going) {
        return yield* Effect.fail(after.failed?.reason ?? after.error ?? "It kept its version.");
      }
    }).pipe(
      Effect.matchEffect({
        onSuccess: () => progress(name, { status: "done" }),
        onFailure: (error) => progress(name, { status: "failed", error }),
      }),
    );

  /** Why this machine has nothing to restart into, once its download ended. */
  const readyHere = Effect.gen(function* () {
    const settled = SubscriptionRef.changes(here.state).pipe(
      Stream.filter(({ phase }) => phase !== "checking" && phase !== "preparing"),
      Stream.runHead,
      Effect.map(Option.getOrThrow),
    );
    if ((yield* settled).phase === "ready") return undefined;
    yield* here.prepare;
    const { phase, error } = yield* settled;
    return phase === "ready" ? undefined : (error ?? "The update isn’t ready.");
  }).pipe(Effect.catch(({ reason }) => Effect.succeed(reason)));

  const restarting = SubscriptionRef.changes(here.state).pipe(
    Stream.filter(({ phase }) => phase === "restarting"),
    Stream.runHead,
  );

  let restarts: Deferred.Deferred<boolean> | undefined;
  /** Whether to restart: once the time is up or a restart began meanwhile, unless Later stops it. */
  const countdown = Effect.gen(function* () {
    restarts = yield* Deferred.make<boolean>();
    const restartAt = Date.now() + COUNTDOWN;
    yield* changeRun((run) => ({ ...run, restartAt }));
    return yield* Effect.raceAllFirst([
      Deferred.await(restarts),
      Effect.as(Effect.sleep(COUNTDOWN), true),
      Effect.as(restarting, true),
    ]);
  }).pipe(Effect.ensuring(Effect.sync(() => (restarts = undefined))));

  const run = (targets: ReadonlyArray<Target>, version: string | undefined, caller: Caller) =>
    Effect.gen(function* () {
      yield* RcRef.get(following);
      const [problem] = yield* Effect.all(
        [
          version === undefined ? Effect.succeed(undefined) : readyHere,
          Effect.forEach(targets, (target) => updateThere(target, caller), {
            concurrency: "unbounded",
          }),
        ],
        { concurrency: "unbounded" },
      );
      const machines = (yield* SubscriptionRef.get(model)).run?.machines ?? [];
      const failed = machines.flatMap(({ label, status, error }) =>
        status === "failed" ? [{ label, reason: error ?? "" }] : [],
      );
      const outcome = {
        updated: machines.flatMap(({ label, status }) => (status === "done" ? [label] : [])),
        failed:
          problem === undefined ? failed : [{ label: "This app", reason: problem }, ...failed],
      };
      if (version !== undefined && problem === undefined && (yield* countdown)) {
        yield* Effect.ignore(saved.set({ at: Date.now(), version, ...outcome }));
        const { phase } = yield* SubscriptionRef.get(here.state);
        const begin = phase === "restarting" ? Effect.void : here.restart;
        const refused = yield* Effect.flip(Effect.andThen(begin, stoppedHere));
        yield* forget;
        outcome.failed.unshift({ label: "This app", reason: refused.reason });
      }
      yield* changeRun(({ machines: all }) => {
        const left = all.filter(({ status }) => status === "failed");
        return left.length > 0 ? { active: false, machines: left } : undefined;
      });
      if (outcome.updated.length + outcome.failed.length > 0) {
        yield* change((now) => ({ ...now, outcome: { at: Date.now(), ...outcome } }));
      }
    }).pipe(Effect.scoped);

  /** Fails once a restart that began here went wrong. A restart that works ends this kernel. */
  const stoppedHere = SubscriptionRef.changes(here.state).pipe(
    Stream.filter(({ phase }) => phase !== "restarting"),
    Stream.runHead,
    Effect.flatMap((state) =>
      Effect.fail(
        new Command.Failure({
          reason: Option.getOrUndefined(state)?.error ?? "It didn’t restart.",
        }),
      ),
    ),
  );

  return {
    view,
    changes: Stream.unwrap(
      Effect.as(
        RcRef.get(following),
        SubscriptionRef.changes(model).pipe(Stream.map(viewOf), Stream.changesWith(Equal.equals)),
      ),
    ),
    check: Effect.gen(function* () {
      yield* met;
      yield* change((now) => ({ ...now, checking: true }));
      const { links: linked = [] } = yield* SubscriptionRef.get(model);
      yield* Effect.all(
        [
          here.check,
          Effect.forEach(
            linked,
            ({ name }) =>
              call(name, "updater.check", KERNEL).pipe(Effect.timeout("30 seconds"), Effect.ignore),
            { concurrency: "unbounded" },
          ),
        ],
        { concurrency: "unbounded" },
      ).pipe(Effect.ensuring(change((now) => ({ ...now, checking: false }))));
      return yield* view;
    }).pipe(Effect.scoped),
    update: Effect.fnUntraced(function* (only: ReadonlyArray<string> | undefined, caller: Caller) {
      yield* met;
      const now = yield* SubscriptionRef.get(model);
      if (now.run?.active) {
        return yield* new Command.Failure({ reason: "An update is already running." });
      }
      const targets = viewOf(now).machines.flatMap(({ name, label, version }) =>
        version !== undefined && (only === undefined || only.includes(name))
          ? [{ name, label, version }]
          : [],
      );
      const version =
        only === undefined ? offered(yield* SubscriptionRef.get(here.state)) : undefined;
      if (targets.length === 0 && version === undefined) {
        return yield* new Command.Failure({
          reason: "Nothing has an update. Check for updates first.",
        });
      }
      const startedAt = Date.now();
      yield* change(({ outcome: _outcome, ...rest }) => ({
        ...rest,
        run: {
          active: true,
          ...(version && { version }),
          machines: targets.map(({ name, label }) => ({
            name,
            label,
            status: "downloading",
            startedAt,
          })),
        },
      }));
      yield* Effect.forkIn(run(targets, version, caller), scope, { startImmediately: true });
      return yield* view;
    }, Effect.scoped),
    dismiss: Effect.gen(function* () {
      if (restarts) yield* Deferred.succeed(restarts, false);
      else {
        yield* changeRun((current) => (current.active ? current : undefined));
        yield* change(({ outcome: _outcome, ...rest }) => rest);
      }
      return yield* view;
    }),
  };
});
