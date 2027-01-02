import { type AccessLevel, type Caller, localPerson, rank } from "@unblock/contracts/caller";
import type { ExtensionId, ExtensionManifest } from "@unblock/contracts/extension";
import {
  type AccessEvent,
  base32,
  codeFingerprint,
  CodeProof,
  type Device,
  type DeviceGranter,
  type DeviceId,
  type DeviceKind,
  DeviceNotFound,
  DevicesFile,
  DevicesUnavailable,
  type DeviceState,
  KeyIsLinked,
  LevelTooHigh,
  LinkLevelRefused,
  LinkNeedsPerson,
  newShortCode,
  NotNarrower,
  type Open,
  OriginManagesNoDevice,
  type PendingRequest,
  phraseOf,
  type RefusalReason,
  type Reply,
  RequestId,
  RequestNotWaiting,
  type ShortCode,
  type ShortCodeState,
} from "@unblock/contracts/machine";
import { Machine } from "@unblock/sdk";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import * as CodeExchange from "./code-exchange.ts";
import { sameSecret } from "./credentials.ts";
import { MachineIdentity } from "./machine-identity.ts";
import { type RemoteConnection, RemoteListener } from "./remote-listener.ts";
import { SecretStore } from "./settings.ts";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const CODE_LIFE = 5 * MINUTE;
const REQUEST_LIFE = 5 * MINUTE;
const UNUSED_LIMIT = 30 * DAY;
const KEPT_AFTER_EXPIRY = 30 * DAY;
const WAITING_LIMIT = 8;
const WAITING_PER_ADDRESS = 2;
const FEED_BUFFER = 256;
const PER_DEVICE = 16;
const IN_ALL = 256;
/** Proofs of one short code that may start, right or wrong, from anywhere. */
const TRIES_PER_CODE = 5;
/** Tries that failed or are still open, across codes; a code is made only with room for all of its own. */
const TRIES_PER_HOUR = 20;
const PROOF_DEADLINE = "10 seconds";

export type Refused = Extract<Reply, { readonly _tag: "Refused" }>;
export type Waiting = Extract<Reply, { readonly _tag: "Waiting" }>;
export type Challenge = Extract<Reply, { readonly _tag: "Challenge" }>;
export type Left = Extract<Reply, { readonly _tag: "Left" }>;
/** An opening that asks to be let in, as every one but `Leave` does. */
export type Entry = Exclude<Open, { readonly _tag: "Leave" }>;

const MESSAGES: Record<RefusalReason, string> = {
  unpaired:
    "This device isn't paired with this machine. Pair it with a code from `un pair` there, or `un connect <address> --request`.",
  expired: "This device's link expired after thirty days unused. Pair it again.",
  "code-invalid": "This pairing code isn't valid. Make a new one with `un pair` on the machine.",
  denied: "The machine's owner denied this request.",
  "timed-out": "No one approved this request within five minutes. Ask again.",
  busy: "Too many devices are waiting for approval on this machine. Try again later.",
  self: "This is the machine's own key; a machine can't pair with itself.",
  malformed: "The machine didn't understand this device's opening. Update Unblock on this device.",
  unavailable:
    "This machine can't check its paired devices right now. Its owner needs to look at the kernel's log.",
};

export const refused = (reason: RefusalReason, message = MESSAGES[reason]): Refused => ({
  _tag: "Refused",
  reason,
  message,
});

/** Who is at the other end of a connection, as its transport proved. */
export interface Peer {
  readonly key: DeviceId;
  /** Exporter output of this connection's TLS session, for the pairing phrase. */
  readonly binding: Uint8Array;
  /** How the connection arrived, such as "direct". */
  readonly route: string;
  /** Where it came from, opaque, only to limit what one place may hold; never for trust. */
  readonly address: string;
}

/** What proving a short code needs of the connection beyond its opening. */
export interface Talk {
  /** This TLS session's `CODE_LABEL` exporter output. */
  readonly session: Uint8Array;
  /** Sends the challenge and gives the one line that answers it. */
  readonly ask: (challenge: Challenge) => Effect.Effect<string, "closed">;
}

/** A device let in, for as long as the scope it was admitted in stays open. */
export interface Admitted {
  readonly device: Device;
  /** Completes when the device's grant changes, which ends the connection. */
  readonly ended: Effect.Effect<void>;
  /** The kind of this key's pairing that the code it redeemed replaced. */
  readonly replaced?: DeviceKind | undefined;
}

export class DevicesConfig extends Context.Service<
  DevicesConfig,
  {
    /** The paired devices, kept through the `SecretStore`. */
    readonly file: string;
  }
>()("unblock/kernel/DevicesConfig") {}

/** What serves a remote connection once its transport has authenticated it. */
export type Accept = (connection: RemoteConnection) => Effect.Effect<void, never, Scope.Scope>;

interface ExtensionIdentity {
  readonly id: ExtensionId;
  readonly manifest: ExtensionManifest;
}

/**
 * The devices paired with this machine, the codes and requests that pair
 * more, and the connections each device has open. Every remote connection
 * passes `admit`.
 */
export class Devices extends Context.Service<
  Devices,
  {
    /**
     * Decides on a connection's opening. A request calls `waiting` once it is
     * listed, then waits for a person to decide. A short code is proved over
     * `talk`. The device stays counted as connected until the scope closes.
     */
    readonly admit: (
      peer: Peer,
      open: Entry,
      waiting: (reply: Waiting) => Effect.Effect<void>,
      talk?: Talk,
    ) => Effect.Effect<Admitted, Refused, Scope.Scope>;
    /**
     * Unpairs the peer's key, whatever its kind, and ends every connection it has. With
     * `pairedAt`, a key paired again since is left alone.
     */
    readonly leave: (peer: Peer, pairedAt?: number) => Effect.Effect<Left, Refused>;
    /** This machine's name, as the extension that provides it reads it now. */
    readonly name: Effect.Effect<string | undefined>;
    /** A linked machine's level now, or undefined once it is no longer a link or has expired. */
    readonly linkLevelOf: (id: DeviceId) => Effect.Effect<AccessLevel | undefined>;
    /** Gives what completes when a device's grant next changes or ends, watching from now. */
    readonly grantChanged: (id: DeviceId) => Effect.Effect<Effect.Effect<void>>;
    /**
     * Sets what serves the connections `Machine.listen` accepts. Until it is
     * set, they wait.
     */
    readonly serveWith: (accept: Accept) => Effect.Effect<void>;
    /** The SDK service one extension gets: all but `id` need the `devices` capability. */
    readonly forExtension: (extension: ExtensionIdentity) => Machine.Machine["Service"];
    /** For a trial activation: it reads, and changes nothing. */
    readonly forTrial: (extension: ExtensionIdentity) => Machine.Machine["Service"];
  }
>()("unblock/kernel/Devices") {}

const PREFIX = { client: "un1", link: "ul1", invite: "ui1" };

interface Code {
  readonly id?: string | undefined;
  readonly kind: keyof typeof PREFIX;
  readonly secret: Uint8Array;
  readonly level: Device["level"];
  readonly forDevice: DeviceId | undefined;
  readonly expiresAt: number;
  readonly by: Caller;
}

/** The one short code that is open: the side that shows it must choose it before it sees a guess. */
interface OpenCode {
  readonly code: ShortCode;
  readonly invitation: Code & { readonly id: string };
  started: number;
  wrong: number;
}

interface Request {
  readonly request: PendingRequest;
  readonly decision: Deferred.Deferred<void, Refused>;
  readonly reserve: Effect.Effect<void, Refused>;
}

/** Who granted a device, as the device record keeps it. */
const granted = (by: Caller): Pick<Device, "grantedBy" | "granter"> => {
  const granter: DeviceGranter = {
    ...(by.who === undefined ? {} : { who: by.who }),
    ...(by.device === undefined ? {} : { device: by.device }),
    ...(by.thread === undefined ? {} : { thread: by.thread }),
  };
  return { grantedBy: by.device ?? "local", granter };
};

const encoder = new TextEncoder();

const notAbove = (level: Device["level"], granter: Device["level"]) =>
  rank(level) > rank(granter) ? Effect.fail(new LevelTooHigh({ level, granter })) : Effect.void;

const noOrigin = (by: Caller | undefined) =>
  by?.origin === undefined
    ? Effect.void
    : Effect.fail(new OriginManagesNoDevice({ link: by.origin.label }));

const isLocalHuman = (by: Caller) => localPerson(by) && by.thread === undefined;

const requireLocalHuman = (by: Caller) =>
  Effect.andThen(
    noOrigin(by),
    isLocalHuman(by) ? Effect.void : Effect.fail(new Machine.InvitationNeedsPerson()),
  );

/** Narrowing or forgetting a linked machine needs a person at this machine. */
const managing =
  (id: DeviceId, by: Caller | undefined, action: "narrow" | "forget") =>
  (current: ReadonlyMap<DeviceId, Device>) =>
    current.get(id)?.kind === "link" && (by === undefined || !localPerson(by))
      ? Effect.fail(new LinkNeedsPerson({ action }))
      : Effect.void;

const linkLevel = (level: AccessLevel) =>
  level === "auto" ? Effect.fail(new LinkLevelRefused({ level })) : Effect.void;

const kindOf = (device: Device) => device.kind ?? "client";

const allows = (extension: ExtensionIdentity) =>
  extension.manifest.capabilities?.includes("devices") === true;
const decodeProof = Schema.decodeUnknownEffect(Schema.fromJsonString(CodeProof));
const codeRefused = (message: string) => Effect.fail(refused("code-invalid", message));
const NOT_OPEN = "That machine has no code open now. Open Share there for a new one.";
const decodeFile = Schema.decodeUnknownEffect(Schema.fromJsonString(DevicesFile));
const newRequestId = () => Schema.decodeSync(RequestId)(crypto.randomUUID());

const make = Effect.gen(function* () {
  const { id: machine } = yield* MachineIdentity;
  const { file } = yield* DevicesConfig;
  const store = yield* SecretStore;
  const listener = yield* RemoteListener;
  const acceptor = yield* Deferred.make<Accept>();
  const feeds = new Set<Queue.Queue<AccessEvent>>();
  const writing = yield* Semaphore.make(1);

  const rawKey = Uint8Array.from(
    Result.getOrElse(Base64Url.decode(machine.slice("ed25519:".length)), () => Uint8Array.of()),
  );
  const fingerprint = codeFingerprint(
    new Uint8Array(yield* Effect.promise(() => crypto.subtle.digest("SHA-256", rawKey))),
  );

  const unavailable = (reason: string) => new DevicesUnavailable({ file, reason });
  const loaded = yield* store.read(file).pipe(
    Effect.mapError((error) => unavailable(error.reason)),
    Effect.flatMap((text) =>
      text === undefined
        ? Effect.succeed<DevicesFile>({ version: 1, devices: [] })
        : decodeFile(text).pipe(Effect.mapError((error) => unavailable(error.message))),
    ),
    Effect.result,
  );
  const broken = Result.isFailure(loaded) ? loaded.failure : undefined;
  if (broken !== undefined) {
    yield* Effect.logError(`Refusing every remote connection. ${broken.message}`);
  }
  let records = new Map(
    Result.isSuccess(loaded) ? loaded.success.devices.map((device) => [device.id, device]) : [],
  );

  const live = new Map<DeviceId, Set<Deferred.Deferred<void>>>();
  const grants = new Map<DeviceId, Deferred.Deferred<void>>();
  const slots = new Map<DeviceId, number>();
  let connections = 0;
  const codes = new Set<Code>();
  const lifetime = yield* Effect.scope;
  const codeState = yield* SubscriptionRef.make<ShortCodeState | undefined>(undefined);
  let openCode: OpenCode | undefined;
  let tries: ReadonlyArray<number> = [];
  const requests = new Map<RequestId, Request>();
  const announcedExpired = new Set<DeviceId>();

  const ready = broken === undefined ? Effect.void : Effect.fail(broken);

  const stateOf = (device: Device, now: number): DeviceState => {
    const count = live.get(device.id)?.size ?? 0;
    const expired = count === 0 && now - device.lastUsedAt > UNUSED_LIMIT;
    return { ...device, status: expired ? "expired" : "active", connections: count };
  };

  const snapshotAt = (now: number): AccessEvent => ({
    _tag: "Snapshot",
    machine,
    devices: [...records.values()].map((device) => stateOf(device, now)),
    requests: [...requests.values()].map((entry) => entry.request),
  });

  /** Sends `event` to every feed; one too far behind to take it gets a fresh snapshot instead. */
  const publish = (event: AccessEvent) =>
    Effect.gen(function* () {
      let fresh: AccessEvent | undefined;
      for (const feed of feeds) {
        if (Queue.offerUnsafe(feed, event)) continue;
        fresh ??= snapshotAt(yield* Clock.currentTimeMillis);
        yield* Queue.clear(feed);
        Queue.offerUnsafe(feed, fresh);
      }
    });

  const changed = (device: Device, invitationId?: string) =>
    Effect.flatMap(Clock.currentTimeMillis, (now) =>
      publish({
        _tag: "DeviceChanged",
        device: stateOf(device, now),
        ...(invitationId ? { invitationId } : {}),
      }),
    );

  /**
   * Writes the device list `change` makes, then makes it current, one change
   * at a time. `check` sees the list as it stands under the same lock.
   */
  const save = <E = never>(
    change: (next: Map<DeviceId, Device>) => void,
    check?: (current: ReadonlyMap<DeviceId, Device>) => Effect.Effect<void, E>,
  ) =>
    writing.withPermit(
      Effect.gen(function* () {
        yield* ready;
        if (check !== undefined) yield* check(records);
        const next = new Map(records);
        change(next);
        const contents: DevicesFile = { version: 1, devices: [...next.values()] };
        yield* store
          .write(file, `${JSON.stringify(contents, null, 2)}\n`)
          .pipe(Effect.mapError((error) => unavailable(error.reason)));
        records = next;
      }),
    );

  const revoke = (id: DeviceId) =>
    Effect.sync(() => {
      for (const ended of live.get(id) ?? []) Deferred.doneUnsafe(ended, Effect.void);
      const grant = grants.get(id);
      grants.delete(id);
      if (grant !== undefined) Deferred.doneUnsafe(grant, Effect.void);
    });

  const grantChanged = (id: DeviceId) =>
    Effect.sync(() => {
      const grant = grants.get(id) ?? Deferred.makeUnsafe<void>();
      grants.set(id, grant);
      return Deferred.await(grant);
    });

  /** Records `device`, ending any connection it had at its previous grant. */
  const pairDevice = <E = never>(
    device: Device,
    check?: (current: ReadonlyMap<DeviceId, Device>) => Effect.Effect<void, E>,
    invitationId?: string,
  ) =>
    Effect.gen(function* () {
      yield* save((next) => next.set(device.id, device), check);
      announcedExpired.delete(device.id);
      yield* revoke(device.id);
      yield* changed(device, invitationId);
    });

  const touch = (id: DeviceId, route: string) =>
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      const device = records.get(id);
      if (device === undefined) return;
      if (now - device.lastUsedAt < HOUR && device.lastRoute === route) return;
      yield* save((next) => {
        const current = next.get(id);
        if (current !== undefined) next.set(id, { ...current, lastUsedAt: now, lastRoute: route });
      });
    }).pipe(Effect.catch((error) => Effect.logWarning(error.message)));

  /** Calls a paired device what it says it is called now. */
  const rename = (device: Device, name: Device["name"]) =>
    device.name === name
      ? Effect.void
      : save((next) => {
          const current = next.get(device.id);
          if (current !== undefined) next.set(device.id, { ...current, name });
        }).pipe(
          Effect.andThen(
            Effect.suspend(() => {
              const current = records.get(device.id);
              return current === undefined ? Effect.void : changed(current);
            }),
          ),
          Effect.catch((error) => Effect.logWarning(error.message)),
        );

  const atCapacity = (id: DeviceId) => {
    const device = records.get(id);
    const ownMachine = device?.kind === "link" && device.level === "full-access";
    if (!ownMachine && (slots.get(id) ?? 0) >= PER_DEVICE) {
      return refused(
        "busy",
        "This device has too many connections to this machine. Close some and try again.",
      );
    }
    if (connections >= IN_ALL) {
      return refused("busy", "This machine has too many connections. Try again later.");
    }
    return undefined;
  };

  const reserve = (id: DeviceId) =>
    Effect.acquireRelease(
      Effect.suspend(() => {
        const busy = atCapacity(id);
        if (busy) return Effect.fail(busy);
        slots.set(id, (slots.get(id) ?? 0) + 1);
        connections += 1;
        return Effect.void;
      }),
      () =>
        Effect.sync(() => {
          const remaining = slots.get(id)! - 1;
          if (remaining === 0) slots.delete(id);
          else slots.set(id, remaining);
          connections -= 1;
        }),
    );

  const register = (id: DeviceId, route: string) =>
    Effect.gen(function* () {
      const ended = yield* Deferred.make<void>();
      const device = yield* Effect.acquireRelease(
        Effect.suspend(() => {
          const current = records.get(id);
          if (current === undefined) return Effect.fail(refused("unpaired"));
          const own = live.get(id) ?? new Set();
          own.add(ended);
          live.set(id, own);
          return Effect.as(changed(current), current);
        }),
        () =>
          Effect.suspend(() => {
            const own = live.get(id);
            own?.delete(ended);
            if (own?.size === 0) live.delete(id);
            const current = records.get(id);
            return current === undefined ? Effect.void : changed(current);
          }),
      );
      yield* touch(id, route);
      return { device, ended: Deferred.await(ended) } satisfies Admitted;
    });

  type Outcome = Extract<AccessEvent, { _tag: "RequestEnded" }>["outcome"];

  /** Announces how a request that was taken out of the waiting set ended, and tells its device. */
  const settle = (entry: Request, outcome: Outcome, decision?: Effect.Effect<void, Refused>) =>
    publish({ _tag: "RequestEnded", id: entry.request.id, outcome }).pipe(
      Effect.andThen(
        Effect.sync(() => {
          if (decision !== undefined) Deferred.doneUnsafe(entry.decision, decision);
        }),
      ),
    );

  /** Takes a request out of the waiting set, so only one outcome is ever decided for it. */
  const take = (id: RequestId) => {
    const entry = requests.get(id);
    requests.delete(id);
    return entry;
  };

  const endRequest = (id: RequestId, outcome: Outcome, decision?: Effect.Effect<void, Refused>) =>
    Effect.suspend(() => {
      const entry = take(id);
      return entry === undefined ? Effect.void : settle(entry, outcome, decision);
    });

  const stateOfCode = (
    { invitation, wrong }: OpenCode,
    status: ShortCodeState["status"],
  ): ShortCodeState => ({
    invitationId: invitation.id,
    status,
    wrongTries: wrong,
    maxTries: TRIES_PER_CODE,
    expiresAt: invitation.expiresAt,
  });

  /** Closes `entry` as it is called, when it is the code that is open; the effect only tells. */
  const closeCode = (entry: OpenCode | undefined, status: ShortCodeState["status"]) => {
    if (entry === undefined || openCode !== entry) return Effect.void;
    openCode = undefined;
    return SubscriptionRef.set(codeState, stateOfCode(entry, status));
  };

  /**
   * Takes an invitation out of use as it is called, its link and its short code at once, so no
   * other fiber runs between a check and this and it lets in one device.
   */
  const consume = (invitation: Code, status: ShortCodeState["status"] = "used") => {
    codes.delete(invitation);
    return openCode?.invitation === invitation ? closeCode(openCode, status) : Effect.void;
  };

  const openShortCode = (invitation: OpenCode["invitation"], now: number) =>
    Effect.gen(function* () {
      const replaced = closeCode(openCode, "replaced");
      tries = tries.filter((at) => now - at < HOUR);
      if (tries.length + TRIES_PER_CODE > TRIES_PER_HOUR) {
        yield* replaced;
        return undefined;
      }
      const entry: OpenCode = { code: newShortCode(), invitation, started: 0, wrong: 0 };
      openCode = entry;
      yield* SubscriptionRef.set(codeState, stateOfCode(entry, "open"));
      yield* Effect.forkIn(
        Effect.andThen(
          Effect.sleep(CODE_LIFE),
          Effect.suspend(() => closeCode(entry, "expired")),
        ),
        lifetime,
        { startImmediately: true },
      );
      return entry.code;
    });

  const wrongTry = (entry: OpenCode) =>
    Effect.suspend(() => {
      entry.wrong += 1;
      if (openCode !== entry) return Effect.void;
      return entry.wrong >= TRIES_PER_CODE
        ? closeCode(entry, "cancelled")
        : SubscriptionRef.set(codeState, stateOfCode(entry, "open"));
    });

  /**
   * Has the peer prove the open short code. A try is spent before the challenge goes out, since
   * the challenge alone tells the peer whether its guess was right, and comes back only when the
   * peer proves the code: closing, waiting or reconnecting saves none.
   */
  const prove = (peer: Peer, start: string, { session, ask }: Talk) =>
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      const entry = openCode;
      if (entry === undefined || entry.invitation.expiresAt <= now) {
        return yield* codeRefused(NOT_OPEN);
      }
      if (entry.started >= TRIES_PER_CODE) {
        return yield* codeRefused(
          "That code has had too many tries. Make a new one in Share there.",
        );
      }
      entry.started += 1;
      tries = [...tries, now];
      const ends = { client: peer.key, server: machine, exporter: session };
      const proof = yield* Effect.gen(function* () {
        const { state, response } = yield* CodeExchange.challenge(entry.code, start, ends);
        const answer = yield* ask({ _tag: "Challenge", response }).pipe(
          Effect.timeout(PROOF_DEADLINE),
          Effect.flatMap(decodeProof),
        );
        return (yield* CodeExchange.proves(state, answer.finish, ends))
          ? answer
          : yield* Effect.fail("wrong" as const);
      }).pipe(
        Effect.onError(() => wrongTry(entry)),
        Effect.catch(() => codeRefused("That code doesn't match.")),
      );
      tries = tries.toSpliced(tries.indexOf(now), 1);
      const at = yield* Clock.currentTimeMillis;
      const { invitation } = entry;
      if (openCode !== entry || invitation.expiresAt <= at) return yield* codeRefused(NOT_OPEN);
      if (invitation.kind !== "invite" && invitation.kind !== proof.kind) {
        entry.started -= 1;
        return yield* codeRefused(
          `That code is only for ${invitation.kind === "link" ? "linking a machine" : "pairing a device"}.`,
        );
      }
      yield* consume(invitation);
      return yield* grant(peer, invitation, proof.name, proof.kind);
    });

  const redeem = (peer: Peer, code: string, name: Device["name"], requestedKind?: DeviceKind) =>
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      const [prefix, mark, secret = ""] = code.split("-");
      const given = encoder.encode(secret);
      let found: Code | undefined;
      for (const entry of codes) {
        if (sameSecret(entry.secret, given)) found = entry;
      }
      if (found !== undefined) yield* consume(found);
      if (
        found === undefined ||
        prefix !== PREFIX[found.kind] ||
        mark !== fingerprint ||
        found.expiresAt <= now ||
        (found.forDevice !== undefined && found.forDevice !== peer.key)
      ) {
        return yield* Effect.fail(refused("code-invalid"));
      }
      const kind = requestedKind ?? (found.kind === "link" ? "link" : "client");
      if (found.kind !== "invite" && found.kind !== kind) {
        return yield* Effect.fail(refused("code-invalid"));
      }
      return yield* grant(peer, found, name, kind);
    });

  /** Pairs `peer` as `found`, an invitation already consumed, allows. */
  const grant = (peer: Peer, found: Code, name: Device["name"], kind: DeviceKind) =>
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      let replaced: DeviceKind | undefined;
      const sameKindUnlessPerson = (current: ReadonlyMap<DeviceId, Device>) => {
        const existing = current.get(peer.key);
        replaced = existing === undefined ? undefined : kindOf(existing);
        return replaced !== undefined && replaced !== kind && !localPerson(found.by)
          ? Effect.fail(refused("code-invalid"))
          : Effect.void;
      };
      yield* sameKindUnlessPerson(records);
      yield* pairDevice(
        {
          id: peer.key,
          name,
          level: found.level,
          pairedAt: now,
          pairedBy: "code",
          ...granted(found.by),
          lastUsedAt: now,
          lastRoute: peer.route,
          kind,
        },
        sameKindUnlessPerson,
        found.id,
      ).pipe(Effect.catchTag("DevicesUnavailable", () => Effect.fail(refused("unavailable"))));
      return replaced;
    });

  const request = (
    peer: Peer,
    name: Device["name"],
    waiting: (reply: Waiting) => Effect.Effect<void>,
  ) =>
    Effect.gen(function* () {
      const busy = atCapacity(peer.key);
      if (busy) return yield* Effect.fail(busy);
      const now = yield* Clock.currentTimeMillis;
      for (const [id, entry] of requests) {
        if (entry.request.device === peer.key) {
          yield* endRequest(
            id,
            "withdrawn",
            Effect.fail(refused("busy", "A newer request from this device replaced this one.")),
          );
        }
      }
      const fromAddress = [...requests.values()].filter(
        (entry) => entry.request.address === peer.address,
      ).length;
      if (requests.size >= WAITING_LIMIT || fromAddress >= WAITING_PER_ADDRESS) {
        return yield* Effect.fail(refused("busy"));
      }
      const id = newRequestId();
      const pending: PendingRequest = {
        id,
        device: peer.key,
        name,
        phrase: phraseOf(peer.binding),
        route: peer.route,
        expiresAt: now + REQUEST_LIFE,
        address: peer.address,
      };
      const decision = yield* Deferred.make<void, Refused>();
      const scope = yield* Effect.scope;
      requests.set(id, {
        request: pending,
        decision,
        reserve: reserve(peer.key).pipe(Scope.provide(scope)),
      });
      yield* publish({ _tag: "RequestAdded", request: pending });
      yield* Effect.gen(function* () {
        yield* Effect.forkScoped(
          Effect.andThen(
            Effect.sleep(REQUEST_LIFE),
            endRequest(id, "expired", Effect.fail(refused("timed-out"))),
          ),
          { startImmediately: true },
        );
        yield* waiting({ _tag: "Waiting", request: id, expiresAt: pending.expiresAt });
        yield* Deferred.await(decision);
      }).pipe(Effect.scoped, Effect.ensuring(endRequest(id, "withdrawn")));
    });

  const enter = (peer: Peer, open: Entry, talk: Talk | undefined) => {
    switch (open._tag) {
      case "Redeem":
        return redeem(peer, open.code, open.name, open.kind);
      case "Code":
        return talk === undefined
          ? Effect.fail(refused("malformed"))
          : prove(peer, open.start, talk);
      default:
        return Effect.undefined;
    }
  };

  const connect: Devices["Service"]["admit"] = (peer, open, waiting, talk) =>
    Effect.gen(function* () {
      if (broken !== undefined) return yield* Effect.fail(refused("unavailable"));
      if (peer.key === `${machine}`) return yield* Effect.fail(refused("self"));
      if (open._tag === "Connect") {
        const device = records.get(peer.key);
        if (device === undefined) return yield* Effect.fail(refused("unpaired"));
        const now = yield* Clock.currentTimeMillis;
        if (stateOf(device, now).status === "expired") {
          return yield* Effect.fail(refused("expired"));
        }
        if (open.name !== undefined) yield* rename(device, open.name);
      }
      if (open._tag === "Request") yield* request(peer, open.name, waiting);
      else yield* reserve(peer.key);
      const replaced = yield* enter(peer, open, talk);
      const admitted = yield* register(peer.key, peer.route);
      return replaced === undefined ? admitted : { ...admitted, replaced };
    });

  const admit: Devices["Service"]["admit"] = (peer, open, waiting, talk) =>
    Effect.gen(function* () {
      const scope = yield* Scope.fork(yield* Effect.scope);
      return yield* connect(peer, open, waiting, talk).pipe(
        Scope.provide(scope),
        Effect.onError((cause) => Scope.close(scope, Exit.failCause(cause))),
      );
    });

  const remove = <E = never>(
    id: DeviceId,
    check?: (current: ReadonlyMap<DeviceId, Device>) => Effect.Effect<void, E>,
  ) =>
    Effect.gen(function* () {
      yield* save((next) => next.delete(id), check);
      announcedExpired.delete(id);
      yield* revoke(id);
      yield* publish({ _tag: "DeviceRemoved", id });
    });

  const leave = (peer: Peer, pairedAt?: number) =>
    Effect.gen(function* () {
      if (broken !== undefined) return yield* Effect.fail(refused("unavailable"));
      if (peer.key === `${machine}`) return yield* Effect.fail(refused("self"));
      const paired = (current: ReadonlyMap<DeviceId, Device>) => {
        const device = current.get(peer.key);
        return device === undefined || (pairedAt !== undefined && device.pairedAt !== pairedAt)
          ? Effect.fail(refused("unpaired"))
          : Effect.void;
      };
      yield* paired(records);
      yield* remove(peer.key, paired).pipe(
        Effect.catchTag("DevicesUnavailable", () => Effect.fail(refused("unavailable"))),
      );
      return { _tag: "Left" } satisfies Left;
    });

  const linkLevelOf = (id: DeviceId) =>
    Effect.map(Clock.currentTimeMillis, (now) => {
      const device = records.get(id);
      return device?.kind !== "link" || stateOf(device, now).status === "expired"
        ? undefined
        : device.level;
    });

  const mint = (options: { level: AccessLevel; by: Caller; kind: DeviceKind | undefined }) =>
    Effect.gen(function* () {
      yield* noOrigin(options.by);
      const kind: Code["kind"] =
        options.kind ??
        (isLocalHuman(options.by) && options.level !== "auto" ? "invite" : "client");
      if (kind !== "client") {
        if (!isLocalHuman(options.by)) return yield* new LinkNeedsPerson({ action: "code" });
        yield* linkLevel(options.level);
      }
      yield* notAbove(options.level, options.by.level);
      const secret = base32(crypto.getRandomValues(new Uint8Array(10)));
      return { kind, secret, code: `${PREFIX[kind]}-${fingerprint}-${secret}` };
    });

  const devices = Effect.andThen(ready, Clock.currentTimeMillis).pipe(
    Effect.map((now) => [...records.values()].map((device) => stateOf(device, now))),
  );
  const pending = Effect.andThen(
    ready,
    Effect.sync(() => [...requests.values()].map((entry) => entry.request)),
  );

  let naming: Effect.Effect<string> | undefined;
  const provideName = (name: Effect.Effect<string>) =>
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

  const service: Machine.Machine["Service"] = {
    id: machine,
    provideName,
    listen: (address, options) =>
      listener.listen(
        address,
        (connection) => Effect.flatMap(Deferred.await(acceptor), (accept) => accept(connection)),
        options,
      ),
    devices,
    requests: pending,
    access: Stream.unwrap(
      Effect.gen(function* () {
        yield* ready;
        const feed = yield* Effect.acquireRelease(
          Effect.flatMap(Queue.bounded<AccessEvent>(FEED_BUFFER), (queue) =>
            Effect.sync(() => {
              feeds.add(queue);
              return queue;
            }),
          ),
          (queue) => Effect.sync(() => feeds.delete(queue)),
        );
        Queue.offerUnsafe(feed, snapshotAt(yield* Clock.currentTimeMillis));
        return Stream.fromQueue(feed);
      }),
    ),
    pair: ({ level, by, forDevice, kind }) =>
      Effect.gen(function* () {
        const minted = yield* mint({
          level,
          by,
          kind: kind ?? (forDevice === undefined ? undefined : "client"),
        });
        yield* ready;
        const now = yield* Clock.currentTimeMillis;
        for (const code of codes) {
          if (code.expiresAt <= now) codes.delete(code);
        }
        const expiresAt = now + CODE_LIFE;
        const invitation = {
          kind: minted.kind,
          secret: encoder.encode(minted.secret),
          level,
          forDevice,
          expiresAt,
          by,
        };
        const pairing = { code: minted.code, level, expiresAt };
        if (!isLocalHuman(by)) {
          codes.add(invitation);
          return pairing;
        }
        const shared = { ...invitation, id: crypto.randomUUID() };
        codes.add(shared);
        const shortCode = forDevice === undefined ? yield* openShortCode(shared, now) : undefined;
        return {
          ...pairing,
          invitationId: shared.id,
          ...(shortCode === undefined ? {} : { shortCode }),
        };
      }),
    shortCode: SubscriptionRef.changes(codeState),
    revokeInvitation: (invitationId, by, options) =>
      Effect.gen(function* () {
        yield* requireLocalHuman(by);
        if (options?.keepLink === true) {
          const revoked = openCode?.invitation.id === invitationId;
          if (revoked) yield* closeCode(openCode, "closed");
          return { revoked };
        }
        const now = yield* Clock.currentTimeMillis;
        let revoked = false;
        for (const code of codes) {
          if (code.expiresAt <= now) {
            codes.delete(code);
            continue;
          }
          if (code.id === invitationId) {
            yield* consume(code, "closed");
            revoked = true;
          }
        }
        return { revoked };
      }),
    approve: (id, { level, by }) =>
      Effect.gen(function* () {
        yield* noOrigin(by);
        yield* notAbove(level, by.level);
        yield* ready;
        const waiting = requests.get(id);
        const notLinked = (current: ReadonlyMap<DeviceId, Device>) => {
          const linked = waiting === undefined ? undefined : current.get(waiting.request.device);
          return linked?.kind === "link"
            ? Effect.fail(new KeyIsLinked({ name: linked.name }))
            : Effect.void;
        };
        yield* notLinked(records);
        const entry = take(id);
        if (entry === undefined) return yield* new RequestNotWaiting({ id });
        const reserved = yield* Effect.result(entry.reserve);
        if (Result.isFailure(reserved)) {
          yield* settle(entry, "withdrawn", Effect.fail(reserved.failure));
          return yield* new RequestNotWaiting({ id });
        }
        const now = yield* Clock.currentTimeMillis;
        const device: Device = {
          id: entry.request.device,
          name: entry.request.name,
          level,
          pairedAt: now,
          pairedBy: "approval",
          ...granted(by),
          lastUsedAt: now,
          lastRoute: entry.request.route,
          kind: "client",
        };
        yield* pairDevice(device, notLinked).pipe(
          Effect.tapError(() => settle(entry, "withdrawn", Effect.fail(refused("unavailable")))),
        );
        yield* settle(entry, "approved", Effect.void);
        return stateOf(device, now);
      }),
    deny: (id, by) =>
      Effect.andThen(
        noOrigin(by),
        Effect.suspend(() =>
          requests.has(id)
            ? endRequest(id, "denied", Effect.fail(refused("denied")))
            : Effect.fail(new RequestNotWaiting({ id })),
        ),
      ),
    narrow: (id, level, by) =>
      Effect.gen(function* () {
        yield* noOrigin(by);
        const needsPerson = managing(id, by, "narrow");
        yield* needsPerson(records);
        yield* ready;
        const device = records.get(id);
        if (device === undefined) return yield* new DeviceNotFound({ id });
        if (rank(level) >= rank(device.level)) {
          return yield* new NotNarrower({ id, level, current: device.level });
        }
        yield* save(
          (next) => {
            const current = next.get(id);
            if (current !== undefined && rank(level) < rank(current.level)) {
              next.set(id, { ...current, level });
            }
          },
          (current) =>
            Effect.gen(function* () {
              yield* needsPerson(current);
              const latest = current.get(id);
              if (!latest) return yield* new DeviceNotFound({ id });
              if (rank(level) >= rank(latest.level))
                return yield* new NotNarrower({ id, level, current: latest.level });
              if (kindOf(latest) === "link") yield* linkLevel(level);
            }),
        );
        yield* revoke(id);
        const narrowed = records.get(id) ?? { ...device, level };
        yield* changed(narrowed);
        return stateOf(narrowed, yield* Clock.currentTimeMillis);
      }),
    forget: (id, by) =>
      Effect.gen(function* () {
        yield* noOrigin(by);
        const needsPerson = managing(id, by, "forget");
        yield* needsPerson(records);
        yield* ready;
        if (!records.has(id)) return yield* new DeviceNotFound({ id });
        yield* remove(id, needsPerson);
      }),
  };

  /**
   * Hourly: a connected device counts as used, an unused one expires after
   * thirty days and is removed thirty days after that.
   */
  const sweep = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    const used: Array<DeviceId> = [];
    const expired: Array<Device> = [];
    const removed: Array<DeviceId> = [];
    for (const device of records.values()) {
      const unused = now - device.lastUsedAt;
      if (live.has(device.id)) {
        if (unused >= HOUR) used.push(device.id);
      } else if (unused > UNUSED_LIMIT + KEPT_AFTER_EXPIRY) {
        removed.push(device.id);
      } else if (unused > UNUSED_LIMIT && !announcedExpired.has(device.id)) {
        expired.push(device);
      }
    }
    if (used.length > 0 || removed.length > 0) {
      yield* save((next) => {
        for (const id of used) {
          const current = next.get(id);
          if (current !== undefined) next.set(id, { ...current, lastUsedAt: now });
        }
        for (const id of removed) next.delete(id);
      });
    }
    for (const device of expired) {
      announcedExpired.add(device.id);
      yield* revoke(device.id);
      yield* changed(device);
    }
    for (const id of removed) {
      announcedExpired.delete(id);
      yield* publish({ _tag: "DeviceRemoved", id });
    }
  }).pipe(Effect.catch((error) => Effect.logWarning(error.message)));

  if (broken === undefined) {
    yield* Effect.forkScoped(Effect.forever(Effect.andThen(Effect.sleep(HOUR), sweep)), {
      startImmediately: true,
    });
  }

  const forbidden = (extension: ExtensionIdentity): Machine.Machine["Service"] => {
    const no = Effect.fail(new Machine.MachineNotAllowed({ id: extension.id }));
    return {
      id: machine,
      devices: no,
      requests: no,
      access: Stream.fromEffect(no),
      shortCode: Stream.fromEffect(no),
      listen: () => no,
      provideName: () => no,
      pair: () => no,
      revokeInvitation: () => no,
      approve: () => no,
      deny: () => no,
      narrow: () => no,
      forget: () => no,
    };
  };

  return Devices.of({
    name: Effect.suspend(() => naming ?? Effect.undefined),
    admit,
    leave,
    linkLevelOf,
    grantChanged,
    serveWith: (accept) => Effect.asVoid(Deferred.succeed(acceptor, accept)),
    forExtension: (extension) => (allows(extension) ? service : forbidden(extension)),
    forTrial: (extension) =>
      allows(extension)
        ? {
            ...service,
            shortCode: Stream.empty,
            pair: ({ level, by, kind, forDevice }) =>
              Effect.gen(function* () {
                const { code } = yield* mint({
                  level,
                  by,
                  kind: kind ?? (forDevice === undefined ? undefined : "client"),
                });
                const now = yield* Clock.currentTimeMillis;
                return {
                  code,
                  level,
                  expiresAt: now + CODE_LIFE,
                  ...(isLocalHuman(by) ? { invitationId: crypto.randomUUID() } : {}),
                };
              }),
            revokeInvitation: (_id, by) => Effect.as(requireLocalHuman(by), { revoked: false }),
            provideName: () => Effect.void,
            listen: ({ host, port }) =>
              Effect.succeed({ url: `ws://${host.includes(":") ? `[${host}]` : host}:${port}/ws` }),
            approve: (id) => Effect.fail(new RequestNotWaiting({ id })),
            deny: (id) => Effect.fail(new RequestNotWaiting({ id })),
            narrow: (id) => Effect.fail(new DeviceNotFound({ id })),
            forget: (id) => Effect.fail(new DeviceNotFound({ id })),
          }
        : forbidden(extension),
  });
});

export const layer = Layer.effect(Devices, make);
