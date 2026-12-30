import * as NodeURL from "node:url";

import type { Caller } from "@unblock/contracts/caller";
import { Command, DataDirectory, Setting, Store } from "@unblock/sdk";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as EffectStream from "effect/Stream";

import * as Boot from "./boot.ts";
import * as Session from "./session.ts";

const TREE = NodeURL.fileURLToPath(new URL("../../../", import.meta.url));

const settingFor = (refusal: string | undefined, isNeeded: boolean) =>
  Setting.make("machines.startup", {
    title: "Start when this computer starts",
    description:
      "Starts this space with the computer, before anyone signs in. A Mac starts it once someone does.",
    schema: Schema.Boolean.check(Schema.makeFilter((on) => !on || (refusal ?? true))),
    default: isNeeded && refusal === undefined,
    ui: {
      page: "machines",
      sectionKey: "section.thisMachine",
      sectionOrder: 10,
      order: 30,
      scopes: ["user", "machine"],
      labelKey: "setting.startup.label",
      control: "switch",
      defaultChanges: true,
    },
  });
const { id } = settingFor(undefined, false);

const Need = Command.make("machines.needStartup", {
  title: "Start with the computer while something here needs it",
  description:
    "Says whether something in this space must be there after a restart, such as a bot that lives here. machines.startup is on by itself while it is, unless the person chose. Extensions call it, as often as they like.",
  access: "destructive",
  expose: [],
  input: Schema.Struct({ needed: Schema.Boolean }),
  output: Schema.Struct({}),
});

/** An extension's own call, not one it makes for an agent, an automation, a device or a link. */
const isItsOwn = (caller: Caller) =>
  caller.who === "bot" &&
  caller.extension !== undefined &&
  caller.thread === undefined &&
  caller.device === undefined &&
  caller.origin === undefined;

/** What starts this kernel with the computer, or why nothing can. */
const wayFor = (computer: Boot.Computer | undefined, tree: string, data: string) => {
  const space = computer && Boot.spaceOf(computer, data);
  if (computer === undefined || space === undefined) {
    return { refusal: "Only the Unblock in ~/.un can start with this computer." };
  }
  if (!computer.runsServices()) {
    return {
      refusal:
        "This computer has no systemd services of your own running, so nothing can start Unblock with it.",
    };
  }
  const launcher = Boot.launcherOf(tree, process.env.UNBLOCK_STABLE_CHECKOUT);
  return launcher === undefined
    ? { refusal: "This Unblock runs from a checkout. Only an installed one can start by itself." }
    : { refusal: undefined, computer, start: { space, launcher } };
};

const attempt = (run: () => Promise<void>) =>
  Effect.promise(() =>
    run().then(
      () => undefined,
      (error: unknown) => (error instanceof Error ? error.message : String(error)),
    ),
  );

/** Declares the setting and keeps what the computer starts as it says. */
export const make = Effect.fnUntraced(function* (
  computer = Boot.thisComputer(),
  tree: string = TREE,
) {
  const settings = yield* Setting.Settings;
  const scope = yield* Effect.scope;
  const { path: data } = yield* DataDirectory;
  const need = yield* Store.value("startupNeeded", Schema.Boolean);
  const isNeeded = Effect.map(
    need.get,
    Option.getOrElse(() => false),
  );
  const one = yield* Semaphore.make(1);
  const way = wayFor(computer, tree, data);
  const { refusal } = way;
  const followSession = yield* Effect.cached(
    way.refusal === undefined
      ? Effect.forkIn(Session.follow(way.computer, process.env), scope)
      : Effect.void,
  );
  let registration = yield* Scope.fork(scope);
  let problem: string | undefined;
  let settled: unknown;

  const declare = Effect.gen(function* () {
    yield* Scope.close(registration, Exit.void);
    registration = yield* Scope.fork(scope);
    const hint = refusal ?? problem;
    yield* Setting.declare(
      settingFor(refusal, (yield* isNeeded) && problem === undefined),
      hint !== undefined
        ? { hint }
        : computer?.platform === "darwin"
          ? { hintKey: "setting.startup.macHint" }
          : {},
    ).pipe(Scope.provide(registration));
  });

  /** Declares it again, which open windows see once it is saved as it was. */
  const declareAgain = Effect.gen(function* () {
    yield* declare;
    const saved = yield* settings.inspect(id, "user");
    const value = saved.layer === "default" ? undefined : saved.value;
    yield* settings.replace(id, "user", value, value);
  });

  const settle = (byPerson: boolean) =>
    one.withPermit(
      Effect.gen(function* () {
        if (way.refusal !== undefined) return;
        const { computer: here, start } = way;
        const { value, layer } = yield* settings.inspect(id);
        settled = value;
        if (value !== true) {
          const failed = yield* attempt(() => Boot.turnOff(here, start.space));
          if (failed !== undefined) yield* Effect.logWarning(failed);
          return;
        }
        const before = problem;
        problem = yield* attempt(() => Boot.turnOn(here, start));
        if (problem === undefined) {
          yield* followSession;
          if (before !== undefined) yield* declareAgain;
          return;
        }
        yield* Effect.logWarning(problem);
        yield* declareAgain;
        if (byPerson && layer !== "default") yield* settings.reset(id, layer);
      }).pipe(Effect.catch((error) => Effect.logWarning(error.message))),
    );

  yield* declare;
  yield* settings.changes(undefined).pipe(
    EffectStream.runForEach(({ item }) => {
      if (item._tag === "Snapshot") return settled === undefined ? settle(false) : Effect.void;
      const { setting } = item;
      return setting.id === id && setting.value !== settled ? settle(true) : Effect.void;
    }),
    Effect.catch((error) => Effect.logWarning(error.message)),
    Effect.forkScoped,
  );
  yield* Command.handle(Need, ({ needed }, caller) =>
    one.withPermit(
      Effect.gen(function* () {
        if (!isItsOwn(caller)) {
          return yield* new Command.Failure({
            reason:
              "Only an extension itself says whether it needs Unblock to start with this computer.",
          });
        }
        if ((yield* isNeeded) === needed) return {};
        yield* need.set(needed);
        problem = undefined;
        yield* declareAgain;
        return {};
      }).pipe(Effect.mapError((error) => new Command.Failure({ reason: error.message }))),
    ),
  );
});
