import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as KernelClient from "@unblock/client";
import {
  THREAD_CREDENTIAL_ENV,
  THREAD_HOME_ENV,
  THREAD_SOCKET_ENV,
} from "@unblock/contracts/kernel";
import * as NodeSocket from "@effect/platform-node/NodeSocket";
import * as Cause from "effect/Cause";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { DEFAULT_SPACE, InvalidSpaceId, isSpaceId } from "./home.ts";
import * as Identity from "./identity.ts";
import * as KnownMachines from "./known-machines.ts";
import { KERNEL_NOT_RUNNING } from "./local-kernel.ts";
import { resolvePaths, runDirectoryExists, socketFits, socketPaths } from "./paths.ts";
import { printable } from "./printable.ts";

export class KernelNotRunning extends Schema.TaggedError<KernelNotRunning>()(
  "KernelNotRunning",
  {},
) {
  override get message() {
    return KERNEL_NOT_RUNNING;
  }
}

export class ConnectionEnded extends Schema.TaggedError<ConnectionEnded>()("ConnectionEnded", {
  machine: Schema.String,
  level: Schema.String,
}) {
  override get message() {
    return `The connection to ${this.machine} ended. This device now has ${this.level} there; run the command again.`;
  }
}

export class NoSavedAddressAnswers extends Schema.TaggedError<NoSavedAddressAnswers>()(
  "NoSavedAddressAnswers",
  { machine: Schema.String, urls: Schema.Array(Schema.String) },
) {
  override get message() {
    return this.urls.length === 0
      ? `No address is saved for ${this.machine}; other machines answer at those it had. Run \`un connect <its address>\`; the pairing is kept.`
      : `Can't reach ${this.machine} at any saved address (${this.urls.join(", ")}). If its address changed, run \`un connect <new address>\`; the pairing is kept.`;
  }
}

export class ThreadShellElsewhere extends Schema.TaggedError<ThreadShellElsewhere>()(
  "ThreadShellElsewhere",
  {},
) {
  override get message() {
    return "This shell belongs to a thread, which reaches other machines only through links: run `un run machines.call` instead of --machine or UNBLOCK_MACHINE.";
  }
}

export class ThreadShellWrongSpace extends Schema.TaggedError<ThreadShellWrongSpace>()(
  "ThreadShellWrongSpace",
  {},
) {
  override get message() {
    return "This shell belongs to a thread in another space or home and cannot connect to a different space.";
  }
}

const activeThreadCredential = () => {
  const token = process.env[THREAD_CREDENTIAL_ENV];
  return token !== undefined && token !== "" ? token : undefined;
};

const canonicalPath = (target: string) => {
  try {
    return NodeFS.realpathSync(target);
  } catch {
    return NodePath.resolve(target);
  }
};

/**
 * Whether a thread credential came from any space in `home`, independent of
 * `XDG_RUNTIME_DIR` or whether the issuing space still exists on disk.
 */
const threadMatchesHome = (home: string, issuingSocket: string): boolean => {
  const issuingHome = process.env[THREAD_HOME_ENV];
  if (issuingHome !== undefined && issuingHome !== "") {
    if (canonicalPath(issuingHome) === canonicalPath(home)) return true;
  }
  const issuingBase = NodePath.basename(issuingSocket);
  const spaces = new Set<string>([DEFAULT_SPACE]);
  try {
    const parsed = JSON.parse(NodeFS.readFileSync(NodePath.join(home, "spaces.json"), "utf8")) as {
      readonly spaces?: ReadonlyArray<{ readonly id?: unknown }>;
    };
    for (const entry of parsed.spaces ?? []) {
      if (typeof entry.id === "string" && isSpaceId(entry.id)) spaces.add(entry.id);
    }
  } catch {}
  try {
    for (const entry of NodeFS.readdirSync(NodePath.join(home, "spaces"), {
      withFileTypes: true,
    })) {
      if (entry.isDirectory() && isSpaceId(entry.name)) spaces.add(entry.name);
    }
  } catch {}
  for (const id of spaces) {
    if (NodePath.basename(socketPaths(home, id).socket) === issuingBase) return true;
  }
  return false;
};

/** How long trying every saved address of a machine may take in all. */
const ALL_ADDRESSES = "30 seconds";

/** The paired machine `--machine` or `UNBLOCK_MACHINE` names, if either does. */
export const chosenMachine = (flag: Option.Option<string>) =>
  Option.orElse(flag, () => Option.fromUndefinedOr(process.env.UNBLOCK_MACHINE || undefined));

const local = (space?: string) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const paths = resolvePaths(space);
      if (!isSpaceId(paths.space)) return yield* new InvalidSpaceId({ space: paths.space });
      const token = activeThreadCredential();
      const issuingSocket = process.env[THREAD_SOCKET_ENV];
      let presented: string | undefined;
      if (token !== undefined && issuingSocket !== undefined && issuingSocket !== "") {
        if (issuingSocket === paths.socket) {
          presented = token;
        } else if (threadMatchesHome(paths.home, issuingSocket)) {
          return yield* new ThreadShellWrongSpace();
        }
      }
      if (!(yield* runDirectoryExists(paths.runDirectory))) return yield* new KernelNotRunning();
      yield* socketFits(paths.socket);
      return KernelClient.layerLocalSocketPresenting(presented).pipe(
        Layer.provide(NodeSocket.layerNet({ path: paths.socket })),
      );
    }),
  );

/**
 * Connects as this home's device to the paired machine called `target`,
 * checking its pin, at each saved address in turn. It moves past an address
 * that can't be reached, and past one where another machine answers, which
 * it drops once a later address answers.
 */
const connectTo = (target: string, space?: string) =>
  Effect.gen(function* () {
    const Remote = yield* Effect.promise(() => import("./remote.ts"));
    const paths = resolvePaths(space);
    if (!isSpaceId(paths.space)) return yield* new InvalidSpaceId({ space: paths.space });
    const { machine, key } = yield* paths.space === DEFAULT_SPACE
      ? Effect.gen(function* () {
          const foundMachine = yield* KnownMachines.find(paths.knownMachines, target);
          const loadedKey = yield* Identity.load(paths.clientKey);
          return { machine: foundMachine, key: loadedKey };
        })
      : Effect.promise(() => import("./space-lock.ts")).pipe(
          Effect.flatMap((SpaceLock) =>
            SpaceLock.withExclusiveFileLock(
              SpaceLock.registryLockPath(paths.home),
              5_000,
              Effect.gen(function* () {
                if (!SpaceLock.spaceExists(paths)) {
                  return yield* new SpaceLock.SpaceNotFound({
                    space: paths.space,
                    home: paths.home,
                  });
                }
                const foundMachine = yield* KnownMachines.find(paths.knownMachines, target);
                const loadedKey = yield* Identity.load(paths.clientKey);
                return { machine: foundMachine, key: loadedKey };
              }),
            ).pipe(
              Effect.mapError((error) =>
                typeof error === "string"
                  ? new SpaceLock.SpaceLocked({ space: paths.space, reason: error })
                  : error,
              ),
            ),
          ),
        );
    const urls = KnownMachines.addressesOf(machine).map((address) => address.url);
    const found = yield* Remote.firstOf(
      urls,
      (url, turn) =>
        Remote.connect({
          url,
          key,
          pin: { _tag: "Key", id: machine.id },
          open: { _tag: "Connect" },
          ...turn,
        }),
      (error) => error._tag === "CantReach" || error._tag === "WrongMachine",
    ).pipe(
      Effect.timeoutOrElse({
        duration: ALL_ADDRESSES,
        orElse: () => Effect.fail(new NoSavedAddressAnswers({ machine: machine.alias, urls })),
      }),
    );
    const elsewhere = found.passed.flatMap(({ url, error }) =>
      error._tag === "WrongMachine" ? [{ url, error }] : [],
    );
    if (found._tag === "Unreached") {
      return yield* (
        elsewhere[0]?.error ?? new NoSavedAddressAnswers({ machine: machine.alias, urls })
      );
    }
    if (elsewhere.length > 0) {
      const stale = new Set(elsewhere.map(({ url }) => url));
      for (const { url } of elsewhere) {
        yield* Console.error(
          printable(
            `Another machine answers at ${url} now, so it is no longer saved for ${machine.alias}.`,
          ),
        );
      }
      yield* (
        paths.space === DEFAULT_SPACE
          ? KnownMachines.drop(paths.knownMachines, machine.id, stale)
          : Effect.promise(() => import("./space-lock.ts")).pipe(
              Effect.flatMap((SpaceLock) =>
                SpaceLock.withExclusiveFileLock(
                  SpaceLock.registryLockPath(paths.home),
                  5_000,
                  Effect.gen(function* () {
                    if (!SpaceLock.spaceExists(paths)) return;
                    yield* KnownMachines.drop(paths.knownMachines, machine.id, stale);
                  }),
                ),
              ),
            )
      ).pipe(Effect.ignore);
    }
    return { machine, ...found.value };
  });

const threadBelongsToHome = (space?: string) => {
  const token = activeThreadCredential();
  const issuingSocket = process.env[THREAD_SOCKET_ENV];
  if (token === undefined || issuingSocket === undefined || issuingSocket === "") return false;
  const paths = resolvePaths(space);
  return issuingSocket === paths.socket || threadMatchesHome(paths.home, issuingSocket);
};

/** Connects to the paired machine `target`, which a thread's shell reaches only through links. */
const connectToPaired = (target: string, space?: string) =>
  Effect.gen(function* () {
    if (threadBelongsToHome(space)) return yield* new ThreadShellElsewhere();
    return yield* connectTo(target, space);
  });

/** A client for this machine's kernel, or for the paired machine `target` names. */
export const kernelClient = (
  target: Option.Option<string>,
  space?: string,
): Layer.Layer<
  KernelClient.KernelClient,
  Layer.Error<ReturnType<typeof local>> | Effect.Error<ReturnType<typeof connectToPaired>>
> =>
  Option.isNone(target)
    ? local(space)
    : Layer.unwrap(
        Effect.map(connectToPaired(target.value, space), ({ client }) =>
          Layer.succeedContext(client),
        ),
      );

/** How long `following` waits after a connection ends, and between dials while nothing answers. */
const REDIAL = "1 second";

/** Whether the same machine may answer, or answer differently, when it is dialed again. */
const passing = (error: { readonly _tag: string }) => {
  switch (error._tag) {
    case "RpcClientError":
    case "KernelStopping":
    case "CantReach":
    case "NoAnswer":
    case "ConnectionLost":
    case "NoSavedAddressAnswers":
    case "StreamEnded":
      return true;
    default:
      return false;
  }
};

/**
 * Runs `self`, which reads a stream from where it left off, against the paired machine `target`,
 * and again on a new connection each time one ends: a laptop slept, a network changed or the
 * kernel there restarted. It ends when the first dial fails, the machine refuses this device, or
 * the device's access there changed.
 */
export const following = <E extends { readonly _tag: string }, R>(
  target: string,
  space: string | undefined,
  self: Effect.Effect<void, E, R>,
) =>
  Effect.gen(function* () {
    let met: { readonly machine: string; readonly level: string } | undefined;
    let connected = false;
    let said = false;
    const once = Effect.gen(function* () {
      const { machine, accepted, client } = yield* connectToPaired(target, space);
      if (met !== undefined && met.level !== accepted.level) {
        return yield* new ConnectionEnded({ machine: machine.alias, level: accepted.level });
      }
      met = { machine: machine.alias, level: accepted.level };
      connected = true;
      if (said) yield* Console.error(printable(`Connected to ${machine.alias} again.`));
      said = false;
      return yield* Effect.provide(self, client);
    }).pipe(Effect.scoped);
    for (;;) {
      connected = false;
      const exit = yield* Effect.exit(once);
      if (Exit.isSuccess(exit)) return;
      const error = Option.getOrUndefined(Exit.findErrorOption(exit));
      const lost = error === undefined ? Cause.hasInterruptsOnly(exit.cause) : passing(error);
      if (met === undefined || !lost) return yield* Effect.failCause(exit.cause);
      if (!connected && !said) {
        said = true;
        yield* Console.error(
          printable(`Lost the connection to ${met.machine}. Trying again until it answers.`),
        );
      }
      yield* Effect.sleep(REDIAL);
    }
  });

/**
 * Why the kernel stopped answering. A paired machine ends a connection when
 * the device's access changes, so it is asked once more to learn the new
 * level or why it refuses.
 */
export const lost = (target: Option.Option<string>, space?: string) =>
  Effect.gen(function* () {
    if (Option.isNone(target)) return yield* new KernelNotRunning();
    const { machine, accepted } = yield* connectTo(target.value, space);
    return yield* new ConnectionEnded({ machine: machine.alias, level: accepted.level });
  }).pipe(Effect.scoped);
