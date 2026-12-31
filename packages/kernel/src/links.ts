import { type Caller, localPerson, rank } from "@unblock/contracts/caller";
import type { ExtensionId, ExtensionManifest } from "@unblock/contracts/extension";
import {
  AnswerTooLarge,
  CallFailed,
  CallNotSent,
  CallOutcomeUnknown,
  CallRefused,
  type Link,
  LinkName,
  LinkNameTaken,
  LinkNotFound,
  LinkOutcomeUnknown,
  LinksFile,
  LinksUnavailable,
  type LinkState,
  type NotSentReason,
  type PendingUnlink,
  WatchFailed,
} from "@unblock/contracts/link";
import {
  codeFingerprint,
  DeviceName,
  InviteCode,
  LinkCode,
  LinkNeedsPerson,
  type MachineId,
  ShortCode,
} from "@unblock/contracts/machine";
import { Machine } from "@unblock/sdk";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as RcMap from "effect/RcMap";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import { MachineIdentity } from "./machine-identity.ts";
import {
  type Accepted,
  type Dialed,
  type DialFailed,
  RemoteDialer,
  STREAM_LINE_LIMIT,
  type Way,
} from "./remote-dialer.ts";
import { SecretStore } from "./settings.ts";

const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;
const UNUSED_LIMIT = 30 * DAY;
/** Connections open to one linked machine at once. */
export const OPEN_PER_LINK = 8;
export const INPUT_LIMIT = 256 * 1024;
const LINKS_LIMIT = 64;
const CANDIDATES_LIMIT = 8;
/** From writing a request to its answer: `threads.wait`'s 300 seconds fit. */
export const CALL_DEADLINE = "330 seconds";
const LEAVE_DEADLINE = "10 seconds";
/**
 * How long a call's connection waits for the next call to the same machine. A machine that vanishes
 * without a word meanwhile makes that call's outcome unknown, so it is kept short.
 */
export const KEPT_MOST = 5_000;
/** How often a machine that was away when it was unlinked is asked again to forget this one. */
export const UNLINK_RETRY = "5 minutes";
const NAME_DEADLINE = "10 seconds";
/** How soon a machine that went away is dialed again for its streams, doubling up to the most. */
const WATCH_RETRY = 1000;
const WATCH_RETRY_MOST = 30_000;
/** Chunks of one stream held for a reader before the other machine is asked to wait. */
const WATCH_BUFFER = 16;

export class LinksConfig extends Context.Service<
  LinksConfig,
  {
    /** The machines this one links to, kept through the `SecretStore`. */
    readonly file: string;
  }
>()("unblock/kernel/LinksConfig") {}

interface ExtensionIdentity {
  readonly id: ExtensionId;
  readonly manifest: ExtensionManifest;
}

/**
 * The machines this one links to, kept in `LinksConfig.file`, and the calls
 * to them, each alone on a connection dialed through `RemoteDialer`. A clean
 * answer leaves its connection for the next call, for `KEPT_MOST` at most.
 */
export class Links extends Context.Service<
  Links,
  {
    /** The SDK service one extension gets: everything needs the `links` capability. */
    readonly forExtension: (extension: ExtensionIdentity) => Machine.Links["Service"];
    /** For a trial activation: it lists nothing and dials nothing. */
    readonly forTrial: (extension: ExtensionIdentity) => Machine.Links["Service"];
  }
>()("unblock/kernel/Links") {}

const ADDRESS = /^wss?:\/\/(\[[0-9A-Fa-f:.]+\]|[A-Za-z0-9.-]+):[0-9]{1,5}\/ws$/;
const decodeFile = Schema.decodeUnknownEffect(Schema.fromJsonString(LinksFile));
const isLinkName = Schema.is(LinkName);
const isDeviceName = Schema.is(DeviceName);
const isInviteCode = Schema.is(InviteCode);
const isLinkCode = Schema.is(LinkCode);
const isShortCode = Schema.is(ShortCode);

const fingerprintOf = (key: string) =>
  Effect.promise(() =>
    crypto.subtle.digest(
      "SHA-256",
      Uint8Array.from(
        Result.getOrElse(Base64Url.decode(key.slice("ed25519:".length)), () => Uint8Array.of()),
      ),
    ),
  ).pipe(Effect.map((digest) => codeFingerprint(new Uint8Array(digest))));

const nameFrom = (label: string) => {
  const slug = label
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 63);
  return isLinkName(slug) ? slug : "machine";
};

/** `wanted`, or with the first number after it that no other machine's link is named. */
const freeName = (wanted: LinkName, others: ReadonlyArray<Link>) => {
  const taken = new Set<string>(others.map((link) => link.name));
  if (!taken.has(wanted)) return wanted;
  let number = 2;
  while (taken.has(`${wanted.slice(0, 60)}-${number}`)) number += 1;
  return `${wanted.slice(0, 60)}-${number}`;
};

const hostOf = (url: string) => {
  const host = new URL(url).hostname;
  return isDeviceName(host) ? host : "machine";
};

const inputSize = (input: unknown) => {
  const text = JSON.stringify(input);
  return text === undefined ? 0 : new TextEncoder().encode(text).length;
};

const allows = (extension: ExtensionIdentity) =>
  extension.manifest.capabilities?.includes("links") === true;

const HELD_AS_AGENTS = new Set<Caller["who"]>(["agent", "automation", "bot"]);

/**
 * What a caller here is, said to the other machine, which holds it to the
 * link's level there: an agent, an automation or a bot is an agent there, and
 * a thread's stays a thread's.
 */
const sentAs = (caller: Caller): Caller => ({
  level: caller.level,
  ...(HELD_AS_AGENTS.has(caller.who) ? { who: "agent" } : {}),
  ...(caller.thread === undefined ? {} : { thread: caller.thread }),
});

const expired = (link: Link, now: number) =>
  link.ended !== undefined || now - link.lastReachedAt > UNUSED_LIMIT;

/** What ends a stream only until the machine behind it answers again. */
const passing = (error: { readonly _tag: string; readonly reason?: string }) =>
  error._tag === "DialLost" ||
  error._tag === "KernelStopping" ||
  error._tag === "StreamEnded" ||
  error._tag === "ConnectionBusy" ||
  (error._tag === "CallNotSent" && (error.reason === "unreachable" || error.reason === "stopping"));

const stateOf = (link: Link, now: number): LinkState =>
  expired(link, now)
    ? {
        ...link,
        status: "expired",
        problem:
          link.ended?.reason === "unpaired"
            ? `${link.name} no longer has this link. Link again with a code from \`un pair --link\` there.`
            : `The link to ${link.name} expired after thirty days unused. Link again with a code from \`un pair --link\` there.`,
      }
    : link;

const forbidden = (extension: ExtensionIdentity): Machine.Links["Service"] => {
  const no = Effect.fail(new Machine.MachineNotAllowed({ id: extension.id, capability: "links" }));
  return {
    list: no,
    changes: Stream.fromEffect(no),
    link: () => no,
    call: () => no,
    watch: () => Stream.fromEffect(no),
    unlink: () => no,
  };
};

const make = Effect.gen(function* () {
  const { id: self } = yield* MachineIdentity;
  const { file } = yield* LinksConfig;
  const store = yield* SecretStore;
  const dialer = yield* RemoteDialer;
  const writing = yield* Semaphore.make(1);
  const ownFingerprint = yield* fingerprintOf(self);

  const unavailable = (reason: string) => new LinksUnavailable({ file, reason });
  const loaded = yield* store.read(file).pipe(
    Effect.mapError((error) => unavailable(error.reason)),
    Effect.flatMap((text) =>
      text === undefined
        ? Effect.succeed<LinksFile>({ version: 1, links: [] })
        : decodeFile(text).pipe(Effect.mapError((error) => unavailable(error.message))),
    ),
    Effect.result,
  );
  const broken = Result.isFailure(loaded) ? loaded.failure : undefined;
  if (broken !== undefined) {
    yield* Effect.logError(`Refusing every link call and change. ${broken.message}`);
  }
  const ready = broken === undefined ? Effect.void : Effect.fail(broken);
  let records: ReadonlyArray<Link> = Result.isSuccess(loaded) ? loaded.success.links : [];
  let unlinking: ReadonlyArray<PendingUnlink> = Result.isSuccess(loaded)
    ? (loaded.success.unlinking ?? [])
    : [];

  const changed = yield* PubSub.unbounded<void>();
  /** The machines a check just reached, for streams that wait to dial theirs again. */
  const justReached = yield* PubSub.sliding<MachineId>(LINKS_LIMIT);

  /** Each link's calls and streams, by its key: what tells each one its link was removed. */
  const calls = new Map<MachineId, Set<Deferred.Deferred<void>>>();
  const watches = new Map<MachineId, Set<Deferred.Deferred<void>>>();

  /**
   * Writes the links and pending unlinks the changes make, one change at a
   * time; `check` sees the links under the same lock.
   */
  const save = <E = never>(
    change: (links: ReadonlyArray<Link>) => ReadonlyArray<Link>,
    options: {
      readonly check?: (current: ReadonlyArray<Link>) => Effect.Effect<void, E>;
      readonly unlinking?: (pending: ReadonlyArray<PendingUnlink>) => ReadonlyArray<PendingUnlink>;
    } = {},
  ) =>
    writing.withPermit(
      Effect.gen(function* () {
        yield* ready;
        if (options.check !== undefined) yield* options.check(records);
        const next = change(records);
        const pending = options.unlinking?.(unlinking) ?? unlinking;
        const contents: LinksFile = {
          version: 1,
          links: next,
          ...(pending.length === 0 ? {} : { unlinking: pending }),
        };
        yield* store
          .write(file, `${JSON.stringify(contents, null, 2)}\n`)
          .pipe(Effect.mapError((error) => unavailable(error.reason)));
        records = next;
        unlinking = pending;
        yield* PubSub.publish(changed, undefined);
      }),
    );

  const update = (machine: MachineId, change: (link: Link) => Link) =>
    Effect.suspend(() =>
      records.some((link) => link.machine === machine)
        ? save((links) => links.map((link) => (link.machine === machine ? change(link) : link)))
        : Effect.void,
    ).pipe(Effect.catch((error) => Effect.logWarning(error.message)));

  const find = (name: string) =>
    records.find((link) => link.name === name || link.machine === name);

  /** The link as it stands now: one removed, ended or expired is not dialed. */
  const standing = (name: string, machine: MachineId) =>
    Effect.gen(function* () {
      const current = records.find((link) => link.machine === machine);
      if (current === undefined) return yield* new LinkNotFound({ name });
      const notSent = (reason: NotSentReason) =>
        new CallNotSent({ machine: current.name, reason, detail: "" });
      if (current.ended !== undefined) return yield* notSent(current.ended.reason);
      if (expired(current, yield* Clock.currentTimeMillis)) return yield* notSent("expired");
      return current;
    });

  /** Adds to `all` what tells its holder that the link to `machine` was removed. */
  const removal = (all: typeof calls, machine: MachineId) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        const open = all.get(machine) ?? new Set();
        const removed = Deferred.makeUnsafe<void>();
        open.add(removed);
        all.set(machine, open);
        return removed;
      }),
      (removed) =>
        Effect.sync(() => {
          const open = all.get(machine);
          open?.delete(removed);
          if (open?.size === 0) all.delete(machine);
        }),
    );

  /** Counts a call against its link's open connections, refusing past `OPEN_PER_LINK`. */
  const register = (name: string, machine: MachineId) =>
    Effect.gen(function* () {
      const link = yield* standing(name, machine);
      if ((calls.get(machine)?.size ?? 0) >= OPEN_PER_LINK) {
        return yield* new CallNotSent({ machine: link.name, reason: "busy", detail: "" });
      }
      return { link, removed: yield* removal(calls, machine) };
    });

  const notDialed = (name: string, failure: DialFailed, link?: Link) => {
    const notSent = (reason: NotSentReason, detail: string) =>
      new CallNotSent({ machine: name, reason, detail });
    return Effect.gen(function* () {
      switch (failure.reason) {
        case "wrong-machine":
          return yield* notSent("wrong-machine", failure.detail);
        case "code-refused":
          return yield* notSent("code", failure.detail);
        case "refused": {
          const refusal = failure.refusal;
          if (refusal === "expired" || refusal === "unpaired") {
            if (!link) return yield* notSent(refusal, failure.detail);
            const at = yield* Clock.currentTimeMillis;
            yield* update(link.machine, (current) =>
              current.linkedAt === link.linkedAt
                ? { ...current, ended: { reason: refusal, at } }
                : current,
            );
            return yield* notSent(refusal, failure.detail);
          }
          return yield* notSent("refused", failure.detail);
        }
        default:
          return yield* notSent("unreachable", failure.urls.join(", "));
      }
    });
  };

  const reached = (link: Link, { level, pairedAt }: Accepted) =>
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      if (level === link.level && pairedAt === link.pairedAt && now - link.lastReachedAt < HOUR)
        return;
      yield* update(link.machine, (current) =>
        current.linkedAt !== link.linkedAt || current.ended
          ? current
          : {
              ...current,
              level: rank(level) < rank(current.level) ? level : current.level,
              ...(pairedAt === undefined ? {} : { pairedAt }),
              lastReachedAt: Math.max(now, current.lastReachedAt),
            },
      );
    });

  let naming: Effect.Effect<DeviceName> | undefined;
  const introduce = (name: Effect.Effect<DeviceName>) =>
    Effect.asVoid(
      Effect.acquireRelease(
        Effect.sync(() => {
          naming = name;
        }),
        () =>
          Effect.sync(() => {
            if (naming === name) naming = undefined;
          }),
      ),
    );

  /** Keeps what the machine `dialed` reached is called now. */
  const learn = (met: Link, dialed: Dialed) =>
    dialed.name.pipe(
      Effect.timeoutOption(NAME_DEADLINE),
      Effect.flatMap((said) => {
        const label = Option.getOrUndefined(said);
        const saved = records.find((each) => each.machine === met.machine)?.label;
        return !isDeviceName(label) || label === saved
          ? Effect.void
          : update(met.machine, (current) =>
              current.linkedAt === met.linkedAt ? { ...current, label } : current,
            );
      }),
    );

  const connect = (current: Link, options: { readonly lineLimit?: number } = {}) =>
    Effect.gen(function* () {
      const name = naming === undefined ? undefined : yield* naming;
      const dialed = yield* dialer
        .dial({
          ...options,
          urls: current.addresses.map((address) => address.url),
          pin: { _tag: "Key", id: current.machine },
          open: { _tag: "Connect", ...(name === undefined ? {} : { name }) },
        })
        .pipe(Effect.catch((failure) => notDialed(current.name, failure, current)));
      if (dialed.accepted.kind !== "link")
        return yield* new CallNotSent({ machine: current.name, reason: "old-kernel", detail: "" });
      yield* reached(current, dialed.accepted);
      yield* Effect.forkScoped(learn(current, dialed));
      return dialed;
    });

  /** A connection calls use one at a time, and what the link it was dialed for looked like. */
  interface Connection {
    readonly dialed: Dialed;
    readonly scope: Scope.Closeable;
    readonly linkedAt: number;
    lastUsedAt: number;
  }
  /** What the last clean call to each machine left for the next one. */
  const kept = new Map<MachineId, Connection>();
  const drop = (machine: MachineId) =>
    Effect.suspend(() => {
      const idle = kept.get(machine);
      kept.delete(machine);
      return idle === undefined ? Effect.void : Scope.close(idle.scope, Exit.void);
    });
  const layerScope = yield* Effect.scope;
  let sweeping = false;
  /** Closes what no call took in time, for as long as anything is kept. */
  const sweep = Effect.gen(function* () {
    while (kept.size > 0) {
      yield* Effect.sleep(KEPT_MOST / 2);
      const now = yield* Clock.currentTimeMillis;
      for (const [machine, { lastUsedAt }] of kept) {
        if (now - lastUsedAt >= KEPT_MOST) yield* drop(machine);
      }
    }
    sweeping = false;
  });

  /**
   * Runs `use` alone on a connection to `link`'s machine: the one kept there, or a new one. Only
   * a clean answer keeps it for the next call. An unanswered one could still come, or be lost.
   */
  const alone = <A, E extends { readonly _tag: string }>(
    link: Link,
    use: (dialed: Dialed) => Effect.Effect<A, E>,
  ) =>
    Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const { machine, linkedAt } = link;
        const now = yield* Clock.currentTimeMillis;
        const idle = kept.get(machine);
        const usable =
          idle !== undefined &&
          idle.linkedAt === linkedAt &&
          now - idle.lastUsedAt < KEPT_MOST &&
          !idle.dialed.ended();
        if (usable) kept.delete(machine);
        else yield* drop(machine);
        const scope = usable ? idle.scope : yield* Scope.fork(layerScope);
        const dialed = usable
          ? idle.dialed
          : yield* restore(connect(link).pipe(Scope.provide(scope))).pipe(
              Effect.onError(() => Scope.close(scope, Exit.void)),
            );
        if (usable) yield* reached(link, dialed.accepted);
        const exit = yield* Effect.exit(restore(use(dialed)));
        const clean =
          Exit.isSuccess(exit) ||
          exit.cause.reasons.every(
            (reason) =>
              reason._tag === "Fail" &&
              (reason.error._tag === "CallFailed" || reason.error._tag === "CallRefused"),
          );
        const lastUsedAt = yield* Clock.currentTimeMillis;
        const stands = records.some(
          (each) => each.machine === machine && each.linkedAt === linkedAt,
        );
        if (clean && stands && !kept.has(machine) && !dialed.ended()) {
          kept.set(machine, { dialed, scope, linkedAt, lastUsedAt });
          if (!sweeping) {
            sweeping = true;
            yield* Effect.forkIn(sweep, layerScope);
          }
        } else yield* Scope.close(scope, Exit.void);
        return yield* exit;
      }),
    );

  const call: Machine.Links["Service"]["call"] = (name, { command, input, caller }) =>
    Effect.gen(function* () {
      const refusal = yield* Machine.refusalOf(caller);
      if (refusal !== undefined) return yield* refusal;
      yield* ready;
      const link = find(name);
      if (link === undefined) return yield* new LinkNotFound({ name });
      const notSent = (reason: NotSentReason, detail = "") =>
        new CallNotSent({ machine: link.name, reason, detail });
      if (inputSize(input) > INPUT_LIMIT) return yield* notSent("too-large");
      const unknown = (why: CallOutcomeUnknown["why"]) =>
        new CallOutcomeUnknown({ machine: link.name, command, why });
      return yield* Effect.gen(function* () {
        const { link: current, removed } = yield* register(name, link.machine);
        return yield* Effect.gen(function* () {
          return yield* alone(current, (dialed) =>
            dialed.invoke(command, input, sentAs(caller)).pipe(
              Effect.timeoutOrElse({
                duration: CALL_DEADLINE,
                orElse: () => Effect.fail(unknown("deadline")),
              }),
              Effect.mapError(
                (
                  error,
                ): CallOutcomeUnknown | AnswerTooLarge | CallFailed | CallRefused | CallNotSent => {
                  switch (error._tag) {
                    case "DialLost":
                      return unknown("lost");
                    case "KernelStopping":
                      return notSent("stopping");
                    case "DialAnswerTooLarge":
                      return new AnswerTooLarge({ machine: link.name, command });
                    case "CommandFailed":
                      return new CallFailed({ machine: link.name, command, detail: error.reason });
                    case "CallOutcomeUnknown":
                      return error;
                    default:
                      return new CallRefused({
                        machine: link.name,
                        command,
                        detail: error.message,
                      });
                  }
                },
              ),
            ),
          );
        }).pipe(
          Effect.raceFirst(
            Effect.andThen(Deferred.await(removed), Effect.fail(unknown("unlinked"))),
          ),
        );
      }).pipe(
        Effect.scoped,
        Effect.onExit((exit) =>
          Effect.logDebug("Link call ended").pipe(
            Effect.annotateLogs({
              link: link.name,
              command,
              outcome: Exit.isSuccess(exit)
                ? "ok"
                : (exit.cause.reasons.find((reason) => reason._tag === "Fail")?.error._tag ??
                  "interrupted"),
            }),
          ),
        ),
      );
    });

  /** One connection per machine for every stream followed there, open while any is. */
  const watching = yield* RcMap.make({
    lookup: (machine: MachineId) =>
      Effect.flatMap(standing(machine, machine), (current) =>
        connect(current, { lineLimit: STREAM_LINE_LIMIT }),
      ),
  });

  const watch: Machine.Links["Service"]["watch"] = (name, { stream: id, input, after, caller }) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const refusal = yield* Machine.refusalOf(caller);
        if (refusal !== undefined) return yield* refusal;
        yield* ready;
        const link = find(name);
        if (link === undefined) return yield* new LinkNotFound({ name });
        const { machine } = link;
        if (inputSize(input) > INPUT_LIMIT) {
          return yield* new CallNotSent({ machine: link.name, reason: "too-large", detail: "" });
        }
        const failed = (detail: string) =>
          new WatchFailed({ machine: link.name, stream: id, detail });
        const removed = yield* removal(watches, machine);
        const answers = Stream.fromSubscription(yield* PubSub.subscribe(justReached)).pipe(
          Stream.filter((each) => each === machine),
          Stream.runHead,
        );

        return Stream.callback<
          Arr.NonEmptyReadonlyArray<Machine.Watched>,
          LinkNotFound | CallNotSent | WatchFailed
        >(
          (queue) =>
            Effect.gen(function* () {
              let applied = after;
              let retry = WATCH_RETRY;
              let away = false;
              const follow = Effect.gen(function* () {
                yield* standing(name, machine);
                const dialed = yield* RcMap.get(watching, machine);
                yield* dialed
                  .subscribe(
                    { id, input, ...(applied === undefined ? {} : { after: applied }) },
                    sentAs(caller),
                  )
                  .pipe(
                    Stream.runForEachArray((items) => {
                      applied = Arr.lastNonEmpty(items).sequence;
                      retry = WATCH_RETRY;
                      away = false;
                      return Queue.offer(queue, items);
                    }),
                    Effect.tapErrorTag("DialLost", () => RcMap.invalidate(watching, machine)),
                  );
              }).pipe(Effect.scoped, Effect.result);
              while (true) {
                const outcome = yield* follow;
                if (Result.isSuccess(outcome)) return;
                const error = outcome.failure;
                const dropped = away && error._tag === "StreamNotFound";
                if (!passing(error) && !dropped) {
                  return yield* error._tag === "CallNotSent" || error._tag === "LinkNotFound"
                    ? error
                    : failed(error.message);
                }
                if (!away) {
                  away = true;
                  applied = undefined;
                  yield* Queue.offer(queue, [{ away: error.message }]);
                }
                yield* Effect.raceFirst(Effect.sleep(retry), answers);
                retry = Math.min(retry * 2, WATCH_RETRY_MOST);
              }
            }).pipe(
              Effect.raceFirst(
                Effect.flatMap(Deferred.await(removed), () => failed("it was unlinked.")),
              ),
              Effect.matchEffect({
                onFailure: (error) => Queue.fail(queue, error),
                onSuccess: () => Queue.end(queue),
              }),
            ),
          { bufferSize: WATCH_BUFFER, strategy: "suspend" },
        ).pipe(Stream.flattenArray);
      }),
    );

  const link: Machine.Links["Service"]["link"] = (options) =>
    Effect.gen(function* () {
      if (!localPerson(options.by)) return yield* new LinkNeedsPerson({ action: "link" });
      yield* ready;
      const candidates = options.candidates
        .filter(
          (candidate, index, all) =>
            ADDRESS.test(candidate.url) &&
            all.findIndex((other) => other.url === candidate.url) === index,
        )
        .slice(0, CANDIDATES_LIMIT);
      const first = options.candidates[0]?.url;
      const target =
        options.name ?? (first !== undefined && URL.canParse(first) ? hostOf(first) : "machine");
      const notSent = (reason: NotSentReason, detail: string) =>
        new CallNotSent({ machine: target, reason, detail });
      if (candidates.length === 0) {
        return yield* notSent(
          "refused",
          "none of its addresses is ws://host:port/ws or wss://host:port/ws.",
        );
      }
      const { code } = options;
      if (!isShortCode(code) && !isLinkCode(code) && !isInviteCode(code)) {
        return yield* notSent(
          "refused",
          "that code can't link another machine. Make an invite with `un pair --level <level>` there.",
        );
      }
      const way: Way = isShortCode(code)
        ? {
            pin: { _tag: "Proof" },
            open: { _tag: "ByCode", code, name: options.as, kind: "link" },
          }
        : {
            pin: { _tag: "Code", fingerprint: code.split("-")[1] ?? "" },
            open: {
              _tag: "Redeem",
              code,
              name: options.as,
              ...(isInviteCode(code) ? { kind: "link" } : {}),
            },
          };
      const fingerprint = way.pin._tag === "Code" ? way.pin.fingerprint : undefined;
      if (fingerprint === ownFingerprint) {
        return yield* notSent("refused", "that is this machine. A machine can't link to itself.");
      }
      const room = (
        current: ReadonlyArray<Link>,
        same: (link: Link) => boolean,
        name: string | undefined,
      ): Effect.Effect<void, LinkNameTaken | CallNotSent> =>
        name !== undefined && current.some((each) => each.name === name && !same(each))
          ? Effect.fail(new LinkNameTaken({ name }))
          : !current.some(same) && current.length >= LINKS_LIMIT
            ? Effect.fail(
                notSent(
                  "refused",
                  `this machine already links to ${LINKS_LIMIT} machines. Unlink one first.`,
                ),
              )
            : Effect.void;
      const fingerprints = yield* Effect.forEach(records, (each) =>
        Effect.map(fingerprintOf(each.machine), (print) => ({ link: each, print })),
      );
      const same = fingerprints.find((each) => each.print === fingerprint)?.link;
      if (fingerprint !== undefined) yield* room(records, (each) => each === same, options.name);
      return yield* Effect.gen(function* () {
        const dialed = yield* dialer
          .dial({
            urls: candidates.map((candidate) => candidate.url),
            ...way,
          })
          .pipe(
            Effect.catch((failure): Effect.Effect<never, CallNotSent | LinkOutcomeUnknown> =>
              failure.reason === "lost" || failure.reason === "no-answer"
                ? Effect.fail(new LinkOutcomeUnknown({ machine: target }))
                : notDialed(target, failure),
            ),
          );
        if (dialed.machine === self) {
          return yield* notSent("refused", "that is this machine. A machine can't link to itself.");
        }
        if (dialed.accepted.kind !== "link") return yield* notSent("old-kernel", "");
        const label = yield* dialed.name.pipe(
          Effect.timeoutOption(NAME_DEADLINE),
          Effect.map(Option.filter(isDeviceName)),
          Effect.map(Option.getOrElse(() => hostOf(dialed.url))),
        );
        const before = records.find((each) => each.machine === dialed.machine);
        const name = options.name ?? before?.name ?? freeName(nameFrom(label), records);
        const now = yield* Clock.currentTimeMillis;
        const answered = candidates.find((candidate) => candidate.url === dialed.url);
        const ordered = [
          ...(answered === undefined ? [] : [answered]),
          ...candidates.filter((candidate) => candidate !== answered),
        ];
        const record: Link = {
          name,
          machine: dialed.machine,
          label,
          level: dialed.accepted.level,
          addresses: ordered.map((candidate, order) => ({
            url: candidate.url,
            route: candidate.route,
            order,
          })),
          linkedAt: now,
          ...(dialed.accepted.pairedAt === undefined ? {} : { pairedAt: dialed.accepted.pairedAt }),
          linkedBy: options.by.who === undefined ? {} : { who: options.by.who },
          lastReachedAt: now,
        };
        yield* save(
          (links) =>
            links.some((each) => each.machine === record.machine)
              ? links.map((each) => (each.machine === record.machine ? record : each))
              : [...links, record],
          {
            check: (current) => room(current, (each) => each.machine === record.machine, name),
            unlinking: (pending) => pending.filter((each) => each.machine !== record.machine),
          },
        ).pipe(
          Effect.tapError(() =>
            records.some((each) => each.machine === record.machine)
              ? Effect.void
              : dialer
                  .leave([dialed.url], dialed.machine, dialed.accepted.pairedAt)
                  .pipe(Effect.timeoutOption(LEAVE_DEADLINE)),
          ),
        );
        return {
          link: stateOf(record, now),
          again: before !== undefined,
          ...(before === undefined ? {} : { was: before.level }),
          replacedDevice: dialed.accepted.replaced === "client",
        };
      }).pipe(Effect.scoped);
    });

  const leave = ({
    machine,
    addresses,
    pairedAt,
  }: Pick<Link, "machine" | "addresses" | "pairedAt">) =>
    dialer
      .leave(
        addresses.map((address) => address.url),
        machine,
        pairedAt,
      )
      .pipe(
        Effect.timeoutOrElse({
          duration: LEAVE_DEADLINE,
          orElse: () => Effect.succeed("unreachable" as const),
        }),
      );

  /** Stops asking about `pending`. */
  const told = ({ machine, pairedAt }: PendingUnlink) =>
    save((links) => links, {
      unlinking: (all) =>
        all.filter((each) => each.machine !== machine || each.pairedAt !== pairedAt),
    }).pipe(Effect.catch((error) => Effect.logWarning(error.message)));

  /**
   * Asks each machine that was away when it was unlinked to forget this one,
   * until it answers or its side expires. It names the pairing that ended, so
   * a link made again since is never the one removed.
   */
  const retryUnlinks = Effect.suspend(() =>
    Effect.forEach(
      unlinking,
      (pending) =>
        Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis;
          if (now - pending.unlinkedAt <= UNUSED_LIMIT && (yield* leave(pending)) === "unreachable")
            return;
          yield* told(pending);
        }),
      { concurrency: 4, discard: true },
    ),
  );
  yield* Effect.forkScoped(
    Effect.forever(Effect.andThen(retryUnlinks, Effect.sleep(UNLINK_RETRY))),
  );

  const unlink: Machine.Links["Service"]["unlink"] = (name, by) =>
    Effect.gen(function* () {
      if (!localPerson(by)) return yield* new LinkNeedsPerson({ action: "unlink" });
      yield* ready;
      const found = find(name);
      if (found === undefined) return yield* new LinkNotFound({ name });
      const unlinkedAt = yield* Clock.currentTimeMillis;
      const { machine, addresses, pairedAt } = found;
      const pending =
        pairedAt === undefined ? undefined : { machine, pairedAt, addresses, unlinkedAt };
      yield* save((links) => links.filter((each) => each.machine !== machine), {
        unlinking: (all) => [
          ...all.filter((each) => each.machine !== machine),
          ...(pending === undefined ? [] : [pending]),
        ],
      });
      for (const all of [calls, watches]) {
        for (const removed of all.get(found.machine) ?? []) {
          Deferred.doneUnsafe(removed, Effect.void);
        }
      }
      yield* drop(machine);
      const there = yield* leave({ machine, addresses, pairedAt });
      if (there !== "unreachable") {
        if (pending !== undefined) yield* told(pending);
        return { there: there === "left" ? "left" : "already-gone" } as const;
      }
      return pending === undefined
        ? ({ there } as const)
        : ({ there, retryUntil: unlinkedAt + UNUSED_LIMIT } as const);
    });

  const list = Effect.andThen(ready, Clock.currentTimeMillis).pipe(
    Effect.map((now) => records.map((each) => stateOf(each, now))),
  );

  const changes = Stream.unwrap(
    Effect.map(PubSub.subscribe(changed), (saved) =>
      Stream.concat(Stream.make(undefined), Stream.fromSubscription(saved)).pipe(
        Stream.mapEffect(() => list),
      ),
    ),
  );

  /** Connects once to each of the links `which` picks, and says which answered. */
  const meet = (which: (link: LinkState) => boolean) =>
    Effect.gen(function* () {
      const checked = new Map<MachineId, { linkedAt: number; reachable: boolean }>();
      yield* Effect.forEach(
        (yield* list).filter(which),
        (saved) =>
          Effect.gen(function* () {
            if (saved.status === "expired") return;
            const { link: current, removed } = yield* register(saved.name, saved.machine);
            const reachable = yield* connect(current).pipe(
              Effect.tap((dialed) => learn(current, dialed)),
              Effect.as(true),
              Effect.catch(() => Effect.succeed(false)),
              Effect.raceFirst(Effect.as(Deferred.await(removed), false)),
            );
            checked.set(current.machine, { linkedAt: current.linkedAt, reachable });
            if (reachable) yield* PubSub.publish(justReached, current.machine);
          }).pipe(Effect.scoped, Effect.ignore),
        { concurrency: 4, discard: true },
      );
      return checked;
    });

  const greet = (machine?: string) =>
    Effect.asVoid(meet((each) => machine === undefined || each.machine === machine));

  const refresh = (by: Caller) =>
    Effect.gen(function* () {
      if (!localPerson(by) || by.thread !== undefined)
        return yield* new LinkNeedsPerson({ action: "refresh" });
      const checked = yield* meet(() => true);
      const results: LinkState[] = [];
      for (const saved of yield* list) {
        const result = checked.get(saved.machine);
        results.push(
          saved.status === "expired" || result?.linkedAt !== saved.linkedAt
            ? saved
            : { ...saved, status: result.reachable ? "reachable" : "unreachable" },
        );
      }
      return results;
    });

  const service: Machine.Links["Service"] = {
    list,
    changes,
    refresh,
    introduce,
    greet,
    link,
    call,
    watch,
    unlink,
  };

  return Links.of({
    forExtension: (extension) => (allows(extension) ? service : forbidden(extension)),
    forTrial: (extension) =>
      allows(extension)
        ? {
            list: Effect.succeed([]),
            changes: Stream.succeed([]),
            link: (options) =>
              Effect.fail(
                new CallNotSent({
                  machine: options.name ?? "machine",
                  reason: "refused",
                  detail: "a trial activation links nothing.",
                }),
              ),
            call: (name) => Effect.fail(new LinkNotFound({ name })),
            watch: (name) => Stream.fail(new LinkNotFound({ name })),
            unlink: (name) => Effect.fail(new LinkNotFound({ name })),
          }
        : forbidden(extension),
  });
});

export const layer = Layer.effect(Links, make);
