import { ExtensionId } from "@unblock/contracts/extension";
import {
  type ListenAddress,
  ListenFailed,
  type ListenFailure,
  MachineId,
  type RouteState,
} from "@unblock/contracts/machine";
import type { Machine } from "@unblock/sdk";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as TestClock from "effect/testing/TestClock";
import { describe, expect, it } from "vite-plus/test";

import * as Listeners from "../src/listeners.ts";
import * as Route from "../src/route.ts";

/**
 * A machine that records each listener asked for, as "host:port route", and
 * when it closes, without binding anything. A bind named in `failing` fails
 * with that reason.
 */
const machineWith = (failing: ReadonlyMap<string, ListenFailure> = new Map()) => {
  const opened: Array<string> = [];
  const closed: Array<string> = [];
  const routeAt: Array<(reached: string) => string> = [];
  const unused = Effect.die("not used by listeners");
  const service: Machine.Machine["Service"] = {
    id: Schema.decodeSync(MachineId)(`ed25519:${"A".repeat(43)}`),
    listen: (address, options) =>
      Effect.gen(function* () {
        const where = `${address.host}:${address.port}`;
        const route = options?.route ?? "direct";
        if (typeof route === "function") routeAt.push(route);
        const label = `${where} ${typeof route === "function" ? route(address.host) : route}`;
        opened.push(label);
        const failure = failing.get(where);
        if (failure !== undefined) {
          return yield* new ListenFailed({ reason: failure, address: where, detail: "test" });
        }
        yield* Effect.addFinalizer(() => Effect.sync(() => closed.push(label)));
        const host = address.host.includes(":") ? `[${address.host}]` : address.host;
        return { url: `ws://${host}:${address.port === 0 ? 40000 : address.port}/ws` };
      }),
    provideName: () => unused,
    devices: unused,
    requests: unused,
    access: Stream.die("not used by listeners"),
    shortCode: Stream.die("not used by listeners"),
    pair: () => unused,
    approve: () => unused,
    deny: () => unused,
    narrow: () => unused,
    forget: () => unused,
  };
  return { service, opened, closed, routeAt };
};

const OFF: Route.Exposure = { status: { _tag: "Off" }, binds: [] };

/** Listeners over `machine`, with `machines.listen` and one route's exposure the test sets. */
const listenersOn = (
  machine: Machine.Machine["Service"],
  implementation: Partial<Route.Implementation> = {},
) =>
  Effect.gen(function* () {
    const direct = yield* SubscriptionRef.make<ListenAddress>({
      enabled: false,
      host: "127.0.0.1",
      port: 7300,
    });
    const exposure = yield* SubscriptionRef.make(OFF);
    const listeners = yield* Listeners.make(machine, SubscriptionRef.get(direct));
    yield* listeners.follow;
    yield* listeners.sync([
      {
        extensionId: Schema.decodeSync(ExtensionId)("vorea"),
        descriptor: { id: "vorea", title: "Vorea", order: 30, setting: "vorea.expose" },
        implementation: {
          exposure: SubscriptionRef.changes(exposure),
          discover: Effect.succeed([]),
          ...implementation,
        },
      },
    ]);
    const setDirect = (value: ListenAddress) =>
      Effect.andThen(SubscriptionRef.set(direct, value), listeners.follow);
    return { listeners, exposure, setDirect };
  });

/** The route's state once `machines.routes` reports one `predicate` accepts. */
const routeWhen = (
  listeners: Effect.Success<ReturnType<typeof listenersOn>>["listeners"],
  predicate: (state: RouteState["status"]) => boolean,
) =>
  listeners.routeChanges.pipe(
    Stream.map((routes) => routes.find((route) => route.id === "vorea")?.status),
    Stream.filter((status): status is RouteState["status"] => status !== undefined),
    Stream.filter(predicate),
    Stream.runHead,
    Effect.map(Option.getOrThrow),
  );

const ready = (binds: ReadonlyArray<Route.Bind>): Route.Exposure => ({
  status: {
    _tag: "Ready",
    addresses: binds.map((bind) => ({
      route: "vorea",
      url: `ws://${bind.host.includes(":") ? `[${bind.host}]` : bind.host}:${bind.port}/ws`,
      order: 30,
    })),
  },
  binds,
});

const run = <A, E>(effect: Effect.Effect<A, E, Scope.Scope>) =>
  Effect.runPromise(Effect.scoped(effect));

describe("the listeners machines keeps for routes", () => {
  it("offers a dialable local address instead of the wildcard after turning on network sharing", async () => {
    const machine = machineWith();
    const { local, remote } = await run(
      Effect.gen(function* () {
        const { listeners, setDirect } = yield* listenersOn(machine.service);
        yield* setDirect({ enabled: true, host: "0.0.0.0", port: 0 });
        return {
          local: yield* listeners.addresses(false),
          remote: yield* listeners.addresses(true),
        };
      }),
    );
    expect(local.map((entry) => entry.url)).toContain("ws://127.0.0.1:40000/ws");
    expect(
      remote.some((entry) => entry.url.includes("127.0.0.1") || entry.url.includes("0.0.0.0")),
    ).toBe(false);
  });

  it("names a connection to the wildcard listener after the route whose address it reached, and direct otherwise", async () => {
    const machine = machineWith();
    const named = await run(
      Effect.gen(function* () {
        const { listeners, exposure, setDirect } = yield* listenersOn(machine.service);
        yield* setDirect({ enabled: true, host: "0.0.0.0", port: 7300 });
        yield* SubscriptionRef.set(exposure, ready([{ host: "100.101.1.1", port: 7300 }]));
        yield* routeWhen(listeners, (status) => status._tag === "Ready");
        const routeOf = (reached: string) => machine.routeAt[0]?.(reached);
        const on = [routeOf("100.101.1.1"), routeOf("192.168.1.13")];
        yield* SubscriptionRef.set(exposure, OFF);
        yield* routeWhen(listeners, (status) => status._tag === "Off");
        return { on, off: routeOf("100.101.1.1") };
      }),
    );
    expect({ ...named, opened: machine.opened }).toEqual({
      on: ["vorea", "direct"],
      off: "direct",
      opened: ["0.0.0.0:7300 direct"],
    });
  });

  it("never listens everywhere for a route, nor on a name: such a bind is refused and the route says why", async () => {
    const machine = machineWith();
    const result = await run(
      Effect.gen(function* () {
        const { listeners, exposure } = yield* listenersOn(machine.service);
        yield* SubscriptionRef.set(
          exposure,
          ready([
            { host: "0.0.0.0", port: 7300 },
            { host: "::", port: 7300 },
            { host: "0:0::0", port: 7300 },
            { host: "0", port: 7300 },
            { host: "localhost", port: 7300 },
          ]),
        );
        const refused = yield* routeWhen(listeners, (status) => status._tag !== "Off");
        yield* SubscriptionRef.set(
          exposure,
          ready([
            { host: "0.0.0.0", port: 7301 },
            { host: "127.0.0.1", port: 7301 },
          ]),
        );
        const mixed = yield* routeWhen(listeners, (status) => status._tag === "Ready");
        return { refused, mixed };
      }),
    );

    expect({ ...result, opened: machine.opened }).toEqual({
      refused: {
        _tag: "Unavailable",
        reason: "other",
        message:
          "Vorea asked to listen on 0.0.0.0, which isn't one address of this machine. A route listens only on its own addresses; listening everywhere is the machines.listen setting.",
      },
      mixed: {
        _tag: "Ready",
        addresses: [{ route: "vorea", url: "ws://127.0.0.1:7301/ws", order: 30 }],
      },
      opened: ["127.0.0.1:7301 vorea"],
    });
  });

  it("keeps machines.listen's listener its own when a route binds the same address: never relabelled or reopened, and the route Ready on it", async () => {
    const machine = machineWith();
    const result = await run(
      Effect.gen(function* () {
        const { listeners, exposure, setDirect } = yield* listenersOn(machine.service);
        yield* setDirect({ enabled: true, host: "127.0.0.1", port: 7300 });
        yield* SubscriptionRef.set(exposure, ready([{ host: "127.0.0.1", port: 7300 }]));
        const shared = yield* routeWhen(listeners, (status) => status._tag === "Ready");
        yield* SubscriptionRef.set(exposure, OFF);
        yield* routeWhen(listeners, (status) => status._tag === "Off");
        return { shared, listen: yield* listeners.listenStatus, closed: [...machine.closed] };
      }),
    );

    expect({ ...result, opened: machine.opened }).toEqual({
      shared: {
        _tag: "Ready",
        addresses: [{ route: "vorea", url: "ws://127.0.0.1:7300/ws", order: 30 }],
      },
      listen: { _tag: "Listening", url: "ws://127.0.0.1:7300/ws" },
      opened: ["127.0.0.1:7300 direct"],
      closed: [],
    });
  });

  it("publishes a failed route once, in the route's words when explain answers and in machines' own when it doesn't within 15 seconds", async () => {
    const machine = machineWith(new Map([["127.0.0.1:7300", "in-use"]]));
    const result = await run(
      Effect.gen(function* () {
        const asked = yield* Deferred.make<void>();
        const answer = yield* Deferred.make<Route.RouteUnavailable | undefined>();
        const { listeners, exposure } = yield* listenersOn(machine.service, {
          explain: () => Effect.andThen(Deferred.succeed(asked, undefined), Deferred.await(answer)),
        });
        const states = (yield* listeners.routes).map((route) => route.status._tag);

        yield* SubscriptionRef.set(exposure, ready([{ host: "127.0.0.1", port: 7300 }]));
        yield* Deferred.await(asked);
        const whileAsking = (yield* listeners.routes)[0]?.status;
        yield* Deferred.succeed(
          answer,
          new Route.RouteUnavailable({ reason: "port-taken", message: "Vorea says it is taken." }),
        );
        const explained = yield* routeWhen(listeners, (status) => status._tag === "Unavailable");

        yield* SubscriptionRef.set(exposure, OFF);
        yield* routeWhen(listeners, (status) => status._tag === "Off");
        const silent = yield* Deferred.make<void>();
        const quiet = yield* listenersOn(machine.service, {
          explain: () => Effect.andThen(Deferred.succeed(silent, undefined), Effect.never),
        });
        yield* SubscriptionRef.set(quiet.exposure, ready([{ host: "127.0.0.1", port: 7300 }]));
        yield* Deferred.await(silent);
        const beforeDeadline = (yield* quiet.listeners.routes)[0]?.status;
        yield* TestClock.adjust("15 seconds");
        const ownWords = yield* routeWhen(
          quiet.listeners,
          (status) => status._tag === "Unavailable",
        );
        return { states, whileAsking, explained, beforeDeadline, ownWords };
      }).pipe(Effect.provide(TestClock.layer())),
    );

    expect(result).toEqual({
      states: ["Off"],
      whileAsking: { _tag: "Off" },
      explained: { _tag: "Unavailable", reason: "port-taken", message: "Vorea says it is taken." },
      beforeDeadline: { _tag: "Off" },
      ownWords: {
        _tag: "Unavailable",
        reason: "port-taken",
        message:
          "127.0.0.1:7300 is used by another program. Choose another port in the vorea.expose setting.",
      },
    });
  });

  it("opens a listener whose port was taken or whose network was down once that passes, with nothing asking", async () => {
    const failing = new Map<string, ListenFailure>([
      ["192.168.1.20:7300", "no-address"],
      ["127.0.0.1:7400", "in-use"],
    ]);
    const machine = machineWith(failing);
    const result = await run(
      Effect.gen(function* () {
        const { listeners, exposure, setDirect } = yield* listenersOn(machine.service);
        yield* setDirect({ enabled: true, host: "192.168.1.20", port: 7300 });
        yield* SubscriptionRef.set(exposure, ready([{ host: "127.0.0.1", port: 7400 }]));
        const route = yield* routeWhen(listeners, (status) => status._tag === "Unavailable");
        const direct = yield* listeners.listenStatus;
        yield* TestClock.adjust("5 seconds");
        const still = yield* listeners.listenStatus;
        failing.clear();
        yield* TestClock.adjust("5 seconds");
        yield* routeWhen(listeners, (status) => status._tag === "Ready");
        return {
          before: [direct._tag, route._tag],
          still: still._tag,
          after: yield* listeners.listenStatus,
        };
      }).pipe(Effect.provide(TestClock.layer())),
    );

    expect(result).toEqual({
      before: ["Failed", "Unavailable"],
      still: "Failed",
      after: { _tag: "Listening", url: "ws://192.168.1.20:7300/ws" },
    });
  });
});
