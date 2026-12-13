import * as KernelClient from "@unblock/client";
import { THREAD_CREDENTIAL_ENV, THREAD_SOCKET_ENV } from "@unblock/contracts/kernel";
import * as NodeSocket from "@effect/platform-node/NodeSocket";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as Identity from "./identity.ts";
import * as KnownMachines from "./known-machines.ts";
import { resolvePaths, runDirectoryExists, socketFits } from "./paths.ts";
import { printable } from "./printable.ts";

export class KernelNotRunning extends Schema.TaggedError<KernelNotRunning>()(
  "KernelNotRunning",
  {},
) {
  override get message() {
    return "The kernel isn't running. Start it with `un serve`.";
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

/** The credential of the thread whose agent started this process, if one did and its kernel is this home's. */
const threadCredential = () =>
  process.env[THREAD_SOCKET_ENV] === resolvePaths().socket
    ? process.env[THREAD_CREDENTIAL_ENV] || undefined
    : undefined;

/** How long trying every saved address of a machine may take in all. */
const ALL_ADDRESSES = "30 seconds";

/** The paired machine `--machine` or `UNBLOCK_MACHINE` names, if either does. */
export const chosenMachine = (flag: Option.Option<string>) =>
  Option.orElse(flag, () => Option.fromUndefinedOr(process.env.UNBLOCK_MACHINE || undefined));

const local = Layer.unwrap(
  Effect.gen(function* () {
    const { runDirectory, socket } = resolvePaths();
    if (!(yield* runDirectoryExists(runDirectory))) return yield* new KernelNotRunning();
    yield* socketFits(socket);
    return KernelClient.layerLocalSocketPresenting(threadCredential()).pipe(
      Layer.provide(NodeSocket.layerNet({ path: socket })),
    );
  }),
);

/**
 * Connects as this home's device to the paired machine called `target`,
 * checking its pin, at each saved address in turn. It moves past an address
 * that can't be reached, and past one where another machine answers, which
 * it drops once a later address answers.
 */
const connectTo = (target: string) =>
  Effect.gen(function* () {
    const Remote = yield* Effect.promise(() => import("./remote.ts"));
    const paths = resolvePaths();
    const machine = yield* KnownMachines.find(paths.knownMachines, target);
    const key = yield* Identity.load(paths.clientKey);
    const urls = KnownMachines.addressesOf(machine).map((address) => address.url);
    const found = yield* Remote.firstOf(
      urls,
      (url, reachWithin) =>
        Remote.connect({
          url,
          key,
          pin: { _tag: "Key", id: machine.id },
          open: { _tag: "Connect" },
          reachWithin,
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
      yield* KnownMachines.drop(paths.knownMachines, machine.id, stale).pipe(Effect.ignore);
    }
    return { machine, ...found.value };
  });

/** A client for this machine's kernel, or for the paired machine `target` names. */
export const kernelClient = (
  target: Option.Option<string>,
): Layer.Layer<
  KernelClient.KernelClient,
  Layer.Error<typeof local> | Effect.Error<ReturnType<typeof connectTo>> | ThreadShellElsewhere
> =>
  Option.isNone(target)
    ? local
    : threadCredential() !== undefined
      ? Layer.unwrap(Effect.fail(new ThreadShellElsewhere()))
      : Layer.unwrap(
          Effect.map(connectTo(target.value), ({ client }) => Layer.succeedContext(client)),
        );

/**
 * Why the kernel stopped answering. A paired machine ends a connection when
 * the device's access changes, so it is asked once more to learn the new
 * level or why it refuses.
 */
export const lost = (target: Option.Option<string>) =>
  Effect.gen(function* () {
    if (Option.isNone(target)) return yield* new KernelNotRunning();
    const { machine, accepted } = yield* connectTo(target.value);
    return yield* new ConnectionEnded({ machine: machine.alias, level: accepted.level });
  }).pipe(Effect.scoped);
