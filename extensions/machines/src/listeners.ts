import * as NodeNet from "node:net";
import * as NodeOS from "node:os";

import {
  type ListenAddress,
  type ListenFailure,
  type ListenStatus,
  type RouteAddress,
  RouteProblem,
  type RouteState,
  type RouteStatus,
} from "@unblock/contracts/machine";
import type { ExtensionPoint, Machine } from "@unblock/sdk";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import * as Route from "./route.ts";

type Contribution = ExtensionPoint.Contribution<Route.Descriptor, Route.Implementation>;

interface Problem {
  readonly reason: RouteProblem;
  readonly message: string;
}

interface RouteEntry {
  readonly contribution: Contribution;
  readonly descriptor: Route.Descriptor;
  readonly scope: Scope.Closeable;
  exposure: Route.Exposure | undefined;
  problem: Problem | undefined;
  explained: { readonly exposure: Route.Exposure; readonly problem: Problem } | undefined;
  /** While the route's `explain` is asked why every bind failed, `shown` stays published. */
  explaining: boolean;
  shown: RouteState | undefined;
}

type Opened =
  | { readonly _tag: "Listening"; readonly url: string; readonly port: number }
  | { readonly _tag: "Failed"; readonly reason: ListenFailure; readonly message: string };

interface Wanted {
  readonly host: string;
  readonly port: number;
  label: string;
  readonly owners: Set<string>;
}

interface Listener extends Wanted {
  scope: Scope.Closeable;
  opened: Opened;
}

const DIRECT = "direct";
const EXPLAIN_DEADLINE = "15 seconds";
const HINT_DEADLINE = "5 seconds";
const HINT_LENGTH = 200;
/** How often a failed bind is tried again: a port frees up, and a network comes up after the kernel. */
const RETRY_INTERVAL = "5 seconds";
/** Bridges to containers and virtual machines on this computer, which no other machine can dial. */
const VIRTUAL_INTERFACE = /^(?:docker|br-|virbr|veth|podman|cni|vmnet|vmenet|bridge1\d\d)/;

const decodeDescriptor = Schema.decodeUnknownOption(Route.Descriptor);
const decodeExposure = Schema.decodeUnknownOption(Route.Exposure);
const decodeProblem = Schema.decodeUnknownOption(
  Schema.Struct({ reason: RouteProblem, message: Schema.String }),
);

const isWildcard = (host: string) => host === "0.0.0.0" || host === "::";

/**
 * `host` as one address of this machine a route may listen on, in its usual
 * form, or undefined for a name, a zone, or a wildcard that listens everywhere.
 */
const routeHost = (host: string) => {
  const family = NodeNet.isIP(host);
  if (family === 4) {
    const parts = host.split(".").map(Number);
    return parts.every((part) => part === 0) ? undefined : parts.join(".");
  }
  if (family !== 6 || host.includes("%")) return undefined;
  const normal = new URL(`http://[${host}]/`).hostname.slice(1, -1);
  return normal === "::" || normal === "::ffff:0:0" ? undefined : normal;
};
const isIPv4 = (host: string) => /^\d{1,3}(\.\d{1,3}){3}$/.test(host);
const hostOf = (url: URL) => url.hostname.replace(/^\[(.*)\]$/, "$1").toLowerCase();
const parsed = (url: string) => {
  try {
    return new URL(url);
  } catch {
    return undefined;
  }
};

/** Whether `url` names this computer, which only a local caller can dial. */
export const isLoopback = (url: string) => {
  const found = parsed(url);
  if (found === undefined) return false;
  const host = hostOf(found);
  return host === "localhost" || host === "::1" || host.startsWith("127.");
};

/** One listener per address and port; a bind on port 0 is its owner's alone. */
const keyOf = (owner: string, host: string, port: number) =>
  port === 0 ? `${owner} ${host.toLowerCase()} 0` : `${host.toLowerCase()} ${port}`;

const describe = (route: Route.Descriptor, bind: Route.Bind, opened: Opened | undefined) => {
  const where = `${bind.host}:${bind.port}`;
  if (routeHost(bind.host) === undefined) {
    return {
      reason: "other",
      message: `${route.title} asked to listen on ${bind.host}, which isn't one address of this machine. A route listens only on its own addresses; listening everywhere is the machines.listen setting.`,
    } as const;
  }
  const fix =
    route.setting === undefined
      ? `Choose another port for ${route.title}.`
      : `Choose another port in the ${route.setting} setting.`;
  if (opened === undefined || opened._tag === "Listening") {
    return { reason: "other", message: `${route.title} isn't listening on ${where}.` } as const;
  }
  switch (opened.reason) {
    case "in-use":
      return {
        reason: "port-taken",
        message: `${where} is used by another program. ${fix}`,
      } as const;
    case "not-permitted":
      return {
        reason: "no-permission",
        message: `This machine doesn't allow listening on ${where}. ${fix}`,
      } as const;
    case "no-address":
      return {
        reason: "no-address",
        message: `This machine has no address ${bind.host} for ${route.title} to listen on. Unblock tries again when ${route.title} reports a change.`,
      } as const;
    default:
      return { reason: "other", message: opened.message } as const;
  }
};

const open = (
  machine: Machine.Machine["Service"],
  bind: Wanted,
  route: string | ((reached: string) => string),
  scope: Scope.Scope,
) =>
  machine.listen({ enabled: true, host: bind.host, port: bind.port }, { route }).pipe(
    Scope.provide(scope),
    Effect.map(({ url }): Opened => ({
      _tag: "Listening",
      url,
      port: Number(new URL(url).port),
    })),
    Effect.catch((error) => {
      const failed: Opened = {
        _tag: "Failed",
        reason: error._tag === "ListenFailed" ? error.reason : "other",
        message: error.message,
      };
      return Effect.succeed(failed);
    }),
  );

const logFailure = (bind: Wanted, opened: Opened) =>
  opened._tag === "Listening"
    ? Effect.void
    : bind.owners.has(DIRECT)
      ? Effect.logError(opened.message)
      : Effect.logWarning(`${bind.label}: ${opened.message}`);

/**
 * Every listener `machines` keeps: one for `machines.listen` when it is on,
 * and one for each distinct bind of each route that is Ready. A route's bind
 * on the port of a wildcard `machines.listen` of its family is served by that
 * listener; identical binds share one listener, named after its first owner,
 * so `machines.listen`'s keeps its label and stays open as routes come and go. A
 * wildcard one names each connection's route from the address it reached. A
 * route's listeners close when it withdraws its contribution, and a failed
 * bind is tried again on the route's next exposure and every `RETRY_INTERVAL`.
 */
export const make = (
  machine: Machine.Machine["Service"],
  readDirect: Effect.Effect<ListenAddress, { readonly message: string }>,
) =>
  Effect.gen(function* () {
    const outer = yield* Effect.scope;
    const lock = yield* Semaphore.make(1);
    const listeners = new Map<string, Listener>();
    const routes = new Map<string, RouteEntry>();
    const states = yield* SubscriptionRef.make<ReadonlyArray<RouteState>>([]);
    let direct: {
      readonly key: string;
      readonly value: ListenAddress | undefined;
      readonly failure: string | undefined;
    } = { key: "", value: undefined, failure: undefined };

    const ordered = () =>
      [...routes.values()].toSorted(
        (a, b) =>
          a.descriptor.order - b.descriptor.order || a.descriptor.id.localeCompare(b.descriptor.id),
      );

    const covered = (bind: Route.Bind) => {
      const listen = direct.value;
      return (
        listen?.enabled === true &&
        isWildcard(listen.host) &&
        listen.port !== 0 &&
        listen.port === bind.port &&
        (listen.host === "::" || isIPv4(bind.host))
      );
    };

    /** The route a connection came by: on a wildcard listener, the one whose address it reached. */
    const routeOn = (bind: Wanted) =>
      bind.label === DIRECT && isWildcard(bind.host)
        ? (reached: string) =>
            ordered().find((entry) =>
              exposed(entry)?.binds.some(
                (each) => covered(each) && routeHost(each.host) === reached,
              ),
            )?.descriptor.id ?? DIRECT
        : bind.label;

    const directListener = () =>
      direct.value?.enabled === true
        ? listeners.get(keyOf(DIRECT, direct.value.host, direct.value.port))
        : undefined;

    const exposed = (entry: RouteEntry) =>
      entry.problem === undefined && entry.exposure?.status._tag === "Ready"
        ? entry.exposure
        : undefined;

    const wanted = () => {
      const out = new Map<string, Wanted>();
      const want = (owner: string, host: string, port: number) => {
        const key = keyOf(owner, host, port);
        const found = out.get(key);
        if (found === undefined) {
          out.set(key, { host, port, label: owner, owners: new Set([owner]) });
          return;
        }
        found.owners.add(owner);
      };
      if (direct.value?.enabled === true) want(DIRECT, direct.value.host, direct.value.port);
      for (const entry of ordered()) {
        for (const bind of exposed(entry)?.binds ?? []) {
          const host = routeHost(bind.host);
          if (host !== undefined && !covered(bind)) want(entry.descriptor.id, host, bind.port);
        }
      }
      return out;
    };

    /** Closes the listeners no one wants, and those `retry` owns that failed, then opens the rest. */
    const reconcile = (retry: ReadonlySet<string>) =>
      Effect.gen(function* () {
        const want = wanted();
        for (const [key, listener] of listeners) {
          const next = want.get(key);
          const retrying =
            listener.opened._tag === "Failed" && [...listener.owners].some((o) => retry.has(o));
          if (next === undefined || next.label !== listener.label || retrying) {
            listeners.delete(key);
            yield* Scope.close(listener.scope, Exit.void);
          } else {
            listener.owners.clear();
            for (const owner of next.owners) listener.owners.add(owner);
          }
        }
        for (const [key, next] of want) {
          if (listeners.has(key)) continue;
          const scope = yield* Scope.fork(outer);
          const opened = yield* open(machine, next, routeOn(next), scope);
          yield* logFailure(next, opened);
          listeners.set(key, { ...next, scope, opened });
        }
      });

    /** Tries every failed bind again, logging one that now fails differently. */
    const retryFailed = Effect.gen(function* () {
      for (const listener of listeners.values()) {
        const before = listener.opened;
        if (before._tag === "Listening") continue;
        const scope = yield* Scope.fork(outer);
        const opened = yield* open(machine, listener, routeOn(listener), scope);
        if (opened._tag === "Failed" && opened.reason === before.reason) {
          yield* Scope.close(scope, Exit.void);
          continue;
        }
        yield* logFailure(listener, opened);
        yield* Scope.close(listener.scope, Exit.void);
        listener.scope = scope;
        listener.opened = opened;
      }
    });

    const outcomes = (entry: RouteEntry, exposure: Route.Exposure) =>
      exposure.binds.map((bind) => {
        const host = routeHost(bind.host);
        return {
          bind,
          opened:
            host === undefined
              ? undefined
              : covered(bind)
                ? directListener()?.opened
                : listeners.get(keyOf(entry.descriptor.id, host, bind.port))?.opened,
        };
      });

    /** The first failed bind, when none of a Ready route's binds listen. */
    const allFailed = (entry: RouteEntry) => {
      const exposure = exposed(entry);
      if (exposure === undefined || exposure.binds.length === 0) return undefined;
      const results = outcomes(entry, exposure);
      if (results.some(({ opened }) => opened?._tag === "Listening")) return undefined;
      return { exposure, ...results[0]! };
    };

    const statusOf = (entry: RouteEntry): RouteStatus => {
      if (entry.problem !== undefined) return { _tag: "Unavailable", ...entry.problem };
      const exposure = entry.exposure;
      if (exposure === undefined) return { _tag: "Off" };
      if (exposure.status._tag !== "Ready") return exposure.status;
      const failure = allFailed(entry);
      if (failure !== undefined) {
        const problem =
          entry.explained?.exposure === exposure
            ? entry.explained.problem
            : describe(entry.descriptor, failure.bind, failure.opened);
        return { _tag: "Unavailable", ...problem };
      }
      const results = outcomes(entry, exposure);
      const failedHosts = new Set(
        results
          .filter(({ opened }) => opened?._tag !== "Listening")
          .map(({ bind }) => bind.host.toLowerCase()),
      );
      const listening = results.flatMap(({ bind, opened }) =>
        opened?._tag === "Listening" ? [{ host: bind.host.toLowerCase(), port: opened.port }] : [],
      );
      const addresses = exposure.status.addresses.flatMap((address): Array<RouteAddress> => {
        const url = parsed(address.url);
        if (url !== undefined && failedHosts.has(hostOf(url))) return [];
        if (url !== undefined && url.protocol === "ws:" && url.port === "0") {
          const port = (listening.find(({ host }) => host === hostOf(url)) ?? listening[0])?.port;
          if (port !== undefined) url.port = String(port);
        }
        return [{ ...address, route: entry.descriptor.id, url: url?.href ?? address.url }];
      });
      return { ...exposure.status, addresses };
    };

    const reading = Semaphore.withPermit(lock);
    /** Runs a change under the lock, then publishes the routes' states. */
    const published = () =>
      ordered().map((entry) => {
        if (!entry.explaining || entry.shown === undefined) entry.shown = stateOf(entry);
        return entry.shown;
      });
    const withLock = <A, E, R>(change: Effect.Effect<A, E, R>) =>
      reading(Effect.tap(change, () => SubscriptionRef.set(states, published())));

    /** The failure the route's `explain` can put in its own words, when every bind failed. */
    const toExplain = (entry: RouteEntry) => {
      const failure = allFailed(entry);
      const ask = entry.contribution.implementation.explain;
      const opened = failure?.opened;
      return failure === undefined || ask === undefined || opened?._tag !== "Failed"
        ? undefined
        : { ...failure, ask, reason: opened.reason };
    };

    const explain = (entry: RouteEntry) =>
      Effect.gen(function* () {
        const failure = yield* reading(Effect.sync(() => toExplain(entry)));
        if (failure === undefined) return;
        const said = yield* Effect.suspend(() => failure.ask(failure.bind, failure.reason)).pipe(
          Effect.timeoutOption(EXPLAIN_DEADLINE),
          Effect.map(Option.flatMap(decodeProblem)),
          Effect.catchCause(() => Effect.succeed(Option.none())),
        );
        yield* withLock(
          Effect.sync(() => {
            if (entry.exposure !== failure.exposure) return;
            if (Option.isSome(said)) {
              entry.explained = { exposure: failure.exposure, problem: said.value };
            }
            entry.explaining = false;
          }),
        );
      });

    const exposing = (entry: RouteEntry) => (item: unknown) =>
      Effect.gen(function* () {
        yield* withLock(
          Effect.gen(function* () {
            if (routes.get(entry.descriptor.id) !== entry) return;
            const exposure = decodeExposure(item);
            entry.exposure = Option.getOrUndefined(exposure);
            entry.explained = undefined;
            entry.explaining = false;
            entry.problem = Option.isSome(exposure)
              ? undefined
              : {
                  reason: "other",
                  message: `${entry.descriptor.title} reported where it listens in a form Unblock can't use.`,
                };
            yield* reconcile(new Set([entry.descriptor.id]));
            entry.explaining = toExplain(entry) !== undefined;
          }),
        );
        yield* explain(entry);
      });

    const start = (entry: RouteEntry) =>
      Stream.suspend(() => entry.contribution.implementation.exposure).pipe(
        Stream.runForEach(exposing(entry)),
        Effect.exit,
        Effect.flatMap((exit) =>
          withLock(
            Effect.gen(function* () {
              if (routes.get(entry.descriptor.id) !== entry) return;
              entry.exposure = undefined;
              entry.explaining = false;
              entry.problem = {
                reason: "other",
                message: Exit.isSuccess(exit)
                  ? `${entry.descriptor.title} stopped saying where it listens. Reload its extension.`
                  : `${entry.descriptor.title} failed: ${Cause.pretty(exit.cause).split("\n")[0]}`,
              };
              yield* reconcile(new Set());
            }),
          ),
        ),
        Effect.forkIn(entry.scope),
      );

    /** Follows the routes contributed now, starting new ones and closing withdrawn ones. */
    const sync = (contributions: ReadonlyArray<Contribution>) =>
      withLock(
        Effect.gen(function* () {
          const valid = new Map<
            string,
            { readonly contribution: Contribution; readonly descriptor: Route.Descriptor }
          >();
          for (const contribution of contributions) {
            const decoded = decodeDescriptor(contribution.descriptor);
            const owner = contribution.extensionId;
            if (Option.isNone(decoded)) {
              yield* Effect.logWarning(
                `Ignoring a route from ${owner}: its descriptor is invalid.`,
              );
              continue;
            }
            const descriptor = decoded.value;
            if (
              descriptor.id === DIRECT ||
              (descriptor.id !== owner && !descriptor.id.startsWith(`${owner}.`))
            ) {
              yield* Effect.logWarning(
                `Ignoring the route ${descriptor.id} from ${owner}: a route's id must be ${owner} or start with "${owner}.".`,
              );
              continue;
            }
            if (valid.has(descriptor.id)) {
              yield* Effect.logWarning(
                `Ignoring a second route ${descriptor.id} from ${owner}; the first is used.`,
              );
              continue;
            }
            valid.set(descriptor.id, { contribution, descriptor });
          }
          for (const [id, entry] of routes) {
            if (valid.get(id)?.contribution === entry.contribution) continue;
            routes.delete(id);
            yield* Scope.close(entry.scope, Exit.void);
          }
          for (const [id, { contribution, descriptor }] of valid) {
            if (routes.has(id)) continue;
            const entry: RouteEntry = {
              contribution,
              descriptor,
              scope: yield* Scope.fork(outer),
              exposure: undefined,
              problem: undefined,
              explained: undefined,
              explaining: false,
              shown: undefined,
            };
            routes.set(id, entry);
            yield* start(entry);
          }
          yield* reconcile(new Set());
        }),
      );

    /** Reads `machines.listen` and, when it changed, moves its listener. */
    const follow = withLock(
      Effect.gen(function* () {
        const chosen = yield* Effect.result(readDirect);
        const key = chosen._tag === "Success" ? JSON.stringify(chosen.success) : "";
        if (key === direct.key && key !== "") return yield* retryFailed;
        direct =
          chosen._tag === "Success"
            ? { key, value: chosen.success, failure: undefined }
            : { key, value: undefined, failure: chosen.failure.message };
        yield* reconcile(new Set([DIRECT]));
      }),
    );

    const listenStatus = (): ListenStatus => {
      if (direct.failure !== undefined) {
        return { _tag: "Failed", reason: "other", message: direct.failure };
      }
      const opened = directListener()?.opened;
      if (opened === undefined) return { _tag: "Off" };
      return opened._tag === "Listening"
        ? { _tag: "Listening", url: opened.url }
        : { _tag: "Failed", reason: opened.reason, message: opened.message };
    };

    const stateOf = (entry: RouteEntry): RouteState => {
      const { id, title, setting } = entry.descriptor;
      const status = statusOf(entry);
      return setting === undefined ? { id, title, status } : { id, title, setting, status };
    };

    yield* Effect.sleep(RETRY_INTERVAL).pipe(
      Effect.andThen(
        Effect.suspend(() =>
          [...listeners.values()].some(({ opened }) => opened._tag === "Failed")
            ? withLock(retryFailed)
            : Effect.void,
        ),
      ),
      Effect.forever,
      Effect.forkScoped,
    );

    /** Where a client can dial this machine, best first; `remote` leaves out loopback ones. */
    const addresses = (remote: boolean) => {
      const listen = listenStatus();
      const own: Array<RouteAddress> = [];
      if (listen._tag === "Listening") {
        const host = direct.value?.host ?? "";
        if (isWildcard(host)) {
          const port = directListener()?.opened;
          if (port?._tag === "Listening") {
            const loopback = host === "::" ? "[::1]" : "127.0.0.1";
            const localAddresses = new Set([loopback]);
            for (const [name, interfaces] of Object.entries(NodeOS.networkInterfaces())) {
              if (VIRTUAL_INTERFACE.test(name)) continue;
              for (const entry of interfaces ?? []) {
                if (
                  host === "0.0.0.0" &&
                  entry.family === "IPv4" &&
                  !entry.internal &&
                  /^(?:10\.|192\.168\.|172\.(?:1[6-9]|2[0-9]|3[01])\.)/.test(entry.address)
                )
                  localAddresses.add(entry.address);
                if (
                  host === "::" &&
                  entry.family === "IPv6" &&
                  !entry.internal &&
                  /^f[cd][a-f0-9]{2}:/i.test(entry.address)
                )
                  localAddresses.add("[" + entry.address + "]");
              }
            }
            for (const address of localAddresses)
              own.push({
                route: DIRECT,
                url: `ws://${address}:${port.port}/ws`,
                order: address === loopback ? 0 : 10,
              });
          }
        } else if (!isWildcard(host)) {
          own.push({ route: DIRECT, url: listen.url, order: isLoopback(listen.url) ? 0 : 10 });
        }
      }
      return [
        ...own,
        ...ordered().flatMap((entry) => {
          const status = statusOf(entry);
          return status._tag === "Ready" ? status.addresses : [];
        }),
      ]
        .filter((address) => !(remote && isLoopback(address.url)))
        .toSorted((a, b) => a.order - b.order);
    };

    /** What a request's route says about where it came from, for display only. */
    const hint = (route: string, address: string) =>
      Effect.gen(function* () {
        const ask = routes.get(route)?.contribution.implementation.hint;
        if (ask === undefined) return undefined;
        const said = yield* Effect.suspend(() => ask(address)).pipe(
          Effect.timeoutOption(HINT_DEADLINE),
          Effect.catchCause(() => Effect.succeed(Option.none())),
        );
        return Option.isSome(said) && typeof said.value === "string" && said.value !== ""
          ? said.value.slice(0, HINT_LENGTH)
          : undefined;
      });

    const discoverers = () =>
      ordered().map((entry) => ({
        state: stateOf(entry),
        discover: entry.contribution.implementation.discover,
      }));

    return {
      follow,
      sync,
      listenStatus: reading(Effect.sync(listenStatus)),
      routes: SubscriptionRef.get(states),
      /** The routes' states now, then each time one changes. */
      routeChanges: SubscriptionRef.changes(states).pipe(
        Stream.changesWith((a, b) => JSON.stringify(a) === JSON.stringify(b)),
      ),
      addresses: (remote: boolean) => reading(Effect.sync(() => addresses(remote))),
      discoverers: reading(Effect.sync(discoverers)),
      hint,
    };
  });
