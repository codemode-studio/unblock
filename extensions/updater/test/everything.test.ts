import type { LinkState } from "@unblock/contracts/link";
import { Command, type Machine, Store } from "@unblock/sdk";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as TestClock from "effect/testing/TestClock";
import { describe, expect, it } from "vite-plus/test";

import * as Everywhere from "../src/everything.ts";
import type { State } from "../src/model.ts";

const NEXT = { version: "0.2.0", tag: "v0.2.0", commit: "b" };
const person = { level: "full-access", who: "person" } as const;

const linked = (name: string) => ({ name, label: name, level: "full-access" }) as LinkState;

interface Their {
  readonly phase: string;
  readonly current: { readonly version: string };
  readonly available?: { readonly version: string };
  readonly error?: string;
}

/**
 * Two linked machines and this one, each with 0.2.0 to go to. `broken` can't download it, and those
 * `behind` haven't looked for it yet.
 */
const world = (
  stored: Map<string, unknown>,
  { broken, behind = [] }: { broken?: string; behind?: ReadonlyArray<string> } = {},
) =>
  Effect.gen(function* () {
    const did: Array<string> = [];
    const names = ["studio", "laptop"];
    const theirs = new Map<string, SubscriptionRef.SubscriptionRef<Their | "away">>();
    for (const name of names) {
      theirs.set(
        name,
        yield* SubscriptionRef.make<Their | "away">({
          phase: "idle",
          current: { version: "0.1.0" },
          ...(!behind.includes(name) && { available: NEXT }),
        }),
      );
    }
    const scope = yield* Effect.scope;
    const links = {
      changes: Stream.concat(Stream.make(names.map(linked)), Stream.never),
      watch: (name: string) =>
        SubscriptionRef.changes(theirs.get(name)!).pipe(
          Stream.map((said) =>
            said === "away" ? { away: "asleep" } : { sequence: 1, item: said },
          ),
        ),
      call: (name: string, { command }: { readonly command: string }) =>
        Effect.gen(function* () {
          const their = theirs.get(name)!;
          if (command !== "updater.check") did.push(`${name} ${command}`);
          const from = { current: { version: "0.1.0" }, available: NEXT };
          if (command === "updater.check" && behind.includes(name)) {
            yield* SubscriptionRef.set(their, { ...from, phase: "idle" });
          }
          if (command === "updater.prepare") {
            yield* SubscriptionRef.set(
              their,
              name === broken
                ? { ...from, phase: "idle", error: "The disk is full." }
                : { ...from, phase: "ready" },
            );
          }
          if (command === "updater.restart") {
            yield* SubscriptionRef.set(their, { ...from, phase: "restarting" });
            yield* Effect.gen(function* () {
              yield* Effect.sleep("1 second");
              yield* SubscriptionRef.set(their, "away");
              yield* Effect.sleep("1 second");
              yield* SubscriptionRef.set(their, { phase: "idle", current: { version: "0.2.0" } });
            }).pipe(Effect.forkIn(scope));
          }
          return yield* SubscriptionRef.get(their);
        }),
    } as unknown as Machine.Links["Service"];
    const state = yield* SubscriptionRef.make<State>({
      phase: behind.includes("desk") ? "idle" : "ready",
      track: "stable",
      current: { version: "0.1.0", commit: "a" },
      ...(!behind.includes("desk") && { available: NEXT }),
    });
    const everything = yield* Everywhere.make(
      {
        name: Effect.succeed("desk"),
        running: "0.1.0",
        state,
        check: SubscriptionRef.update(state, (now): State => ({ ...now, available: NEXT })),
        prepare: Effect.void,
        restart: Effect.gen(function* () {
          did.push("restart here");
          yield* SubscriptionRef.update(state, (now): State => ({ ...now, phase: "restarting" }));
        }),
      },
      links,
    ).pipe(
      Effect.provideService(Store.Storage, {
        getValue: (key: string) => Effect.sync(() => stored.get(key)),
        setValue: (key: string, value: unknown) => Effect.sync(() => void stored.set(key, value)),
        deleteValue: (key: string) => Effect.sync(() => void stored.delete(key)),
      } as unknown as Store.Storage["Service"]),
    );
    return { did, state, everything };
  });

const run = <A, E>(effect: Effect.Effect<A, E, Scope.Scope>) =>
  Effect.runPromise(effect.pipe(Effect.scoped, Effect.provide(Layer.fresh(TestClock.layer()))));

const THERE = ["updater.prepare", "updater.restart"];

describe("updating every machine", () => {
  it("has the others look once one of them finds a release", () =>
    run(
      Effect.gen(function* () {
        const { state, everything } = yield* world(new Map(), { behind: ["desk", "laptop"] });
        yield* everything.changes.pipe(Stream.runDrain, Effect.forkScoped);
        yield* TestClock.adjust("1 second");
        expect((yield* SubscriptionRef.get(state)).available).toEqual(NEXT);
        expect((yield* everything.view).machines).toMatchObject([
          { name: "studio", version: "0.2.0" },
          { name: "laptop", version: "0.2.0" },
        ]);
      }),
    ));

  it("restarts this one last, after its countdown, and says how it went once it is back", () =>
    run(
      Effect.gen(function* () {
        const stored = new Map<string, unknown>();
        const { did, everything } = yield* world(stored);
        yield* everything.update(undefined, person);
        yield* TestClock.adjust("4 seconds");
        const waiting = yield* everything.view;
        expect(did.toSorted()).toEqual(
          ["studio", "laptop"].flatMap((name) => THERE.map((id) => `${name} ${id}`)).toSorted(),
        );
        expect(waiting.run?.machines.map(({ status }) => status)).toEqual(["done", "done"]);
        expect(waiting.run?.restartAt).toBeTypeOf("number");
        yield* TestClock.adjust("5 seconds");
        expect(did.at(-1)).toBe("restart here");

        const back = yield* Everywhere.make(
          {
            name: Effect.succeed("desk"),
            running: "0.2.0",
            state: yield* SubscriptionRef.make<State>({ phase: "idle", track: "stable" }),
            check: Effect.void,
            prepare: Effect.void,
            restart: Effect.void,
          },
          {} as Machine.Links["Service"],
        ).pipe(
          Effect.provideService(Store.Storage, {
            getValue: (key: string) => Effect.sync(() => stored.get(key)),
            deleteValue: () => Effect.void,
          } as unknown as Store.Storage["Service"]),
        );
        expect((yield* back.view).outcome).toMatchObject({
          version: "0.2.0",
          updated: ["studio", "laptop"],
          failed: [],
        });
      }),
    ));

  it("keeps how it went when a restart cuts the countdown short", () =>
    run(
      Effect.gen(function* () {
        const stored = new Map<string, unknown>();
        const { did, state, everything } = yield* world(stored);
        yield* everything.update(undefined, person);
        yield* TestClock.adjust("4 seconds");
        expect(stored.size).toBe(0);
        yield* SubscriptionRef.update(state, (now): State => ({ ...now, phase: "restarting" }));
        yield* TestClock.adjust("1 millis");
        expect([...stored.values()]).toMatchObject([
          { version: "0.2.0", updated: ["studio", "laptop"], failed: [] },
        ]);
        yield* TestClock.adjust("1 minute");
        expect(did).not.toContain("restart here");
      }),
    ));

  it("stays on this version when Later is pressed, with the update still ready", () =>
    run(
      Effect.gen(function* () {
        const { did, state, everything } = yield* world(new Map());
        yield* everything.update(undefined, person);
        yield* TestClock.adjust("4 seconds");
        yield* everything.dismiss;
        yield* TestClock.adjust("1 minute");
        expect(did).not.toContain("restart here");
        expect((yield* SubscriptionRef.get(state)).phase).toBe("ready");
        expect((yield* everything.view).run).toBeUndefined();
      }),
    ));

  it("goes on without a machine that can’t update, and tries only that one again", () =>
    run(
      Effect.gen(function* () {
        const { did, everything } = yield* world(new Map(), { broken: "studio" });
        yield* everything.update(undefined, person);
        yield* TestClock.adjust("4 seconds");
        expect((yield* everything.view).run?.machines).toMatchObject([
          { name: "studio", status: "failed", error: "The disk is full." },
          { name: "laptop", status: "done" },
        ]);
        yield* everything.dismiss;
        yield* TestClock.adjust("1 second");
        expect((yield* everything.view).run).toMatchObject({
          active: false,
          machines: [{ name: "studio" }],
        });
        did.length = 0;
        yield* everything.update(["studio"], person);
        yield* TestClock.adjust("1 second");
        expect(did).toEqual(["studio updater.prepare"]);
      }),
    ));

  it("refuses a second run while one is going", () =>
    run(
      Effect.gen(function* () {
        const { everything } = yield* world(new Map());
        yield* everything.update(undefined, person);
        const refused = yield* Effect.flip(everything.update(undefined, person));
        expect(refused).toBeInstanceOf(Command.Failure);
      }),
    ));
});
