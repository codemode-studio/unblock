import * as NodeCrypto from "node:crypto";
import type { SecureContext, TLSSocket } from "node:tls";

import * as KernelClient from "@unblock/client";
import {
  CHANNEL_SUBPROTOCOL,
  codeFingerprint,
  type CodeProof,
  type KeyId,
  MachineId,
  type Open,
  OPENING_LIMIT,
  type PairingPhrase,
  phraseOf,
  RefusalReason,
  Reply,
} from "@unblock/contracts/machine";
import type { RemoteDialer } from "@unblock/kernel";
import * as CodeExchange from "@unblock/kernel/code-exchange";
import * as NodeSocket from "@effect/platform-node/NodeSocket";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Socket from "effect/socket/Socket";
import { createWebSocketStream, WebSocket } from "ws";

import { capLines, readLine } from "./channel/lines.ts";
import * as Tls from "./channel/tls.ts";
import type { KeyPair } from "./identity.ts";

/** What the kernel's key must be: the one pinned when this device paired, or the one a code names. */
export type Pin =
  | { readonly _tag: "Key"; readonly id: KeyId }
  | { readonly _tag: "Code"; readonly fingerprint: string }
  | { readonly _tag: "Phrase" }
  | RemoteDialer.Proof;

export class CantReach extends Schema.TaggedError<CantReach>()("CantReach", {
  url: Schema.String,
}) {
  override get message() {
    return `Can't reach ${this.url}.`;
  }
}

export class WrongMachine extends Schema.TaggedError<WrongMachine>()("WrongMachine", {
  url: Schema.String,
  key: Schema.String,
  expected: Schema.String,
}) {
  override get message() {
    return `The machine at ${this.url} is not the one you paired with (key ${this.key}, expected ${this.expected}). Someone may be in the middle, or it was reinstalled.`;
  }
}

export class KeyExchangeRefused extends Schema.TaggedError<KeyExchangeRefused>()(
  "KeyExchangeRefused",
  {},
) {
  override get message() {
    return "The machine refused the key exchange; one side needs updating.";
  }
}

export class HandshakeFailed extends Schema.TaggedError<HandshakeFailed>()("HandshakeFailed", {
  url: Schema.String,
  pinned: Schema.Boolean,
}) {
  override get message() {
    return this.pinned
      ? `The machine at ${this.url} couldn't prove it is the one you paired with: the secure handshake failed. Someone may be in the middle, or one side needs updating.`
      : `The secure handshake with ${this.url} failed. Someone may be in the middle, or one side needs updating.`;
  }
}

export class NoAnswer extends Schema.TaggedError<NoAnswer>()("NoAnswer", {
  url: Schema.String,
}) {
  override get message() {
    return `The machine at ${this.url} took the connection but didn't answer within ten seconds.`;
  }
}

export class ConnectionLost extends Schema.TaggedError<ConnectionLost>()("ConnectionLost", {
  url: Schema.String,
}) {
  override get message() {
    return `The connection to ${this.url} closed before the machine answered.`;
  }
}

/** The kernel unpaired this side's key, as a `Leave` opening asked. */
export class RemoteLeft extends Schema.TaggedError<RemoteLeft>()("RemoteLeft", {
  url: Schema.String,
}) {
  override get message() {
    return `The machine at ${this.url} unpaired this one.`;
  }
}

/** The kernel at `url` proved a key the opening was not chosen for, and nothing was written to it. */
export class Declined extends Schema.TaggedError<Declined>()("Declined", {
  url: Schema.String,
  kernel: Schema.String,
}) {
  override get message() {
    return `Nothing was sent to the machine at ${this.url}.`;
  }
}

export class RemoteRefused extends Schema.TaggedError<RemoteRefused>()("RemoteRefused", {
  reason: RefusalReason,
  detail: Schema.String,
}) {
  override get message() {
    return this.detail;
  }
}

/** A short code didn't pair with the machine at `url`, whichever side found out. */
export class CodeRefused extends Schema.TaggedError<CodeRefused>()("CodeRefused", {
  url: Schema.String,
  detail: Schema.String,
}) {
  override get message() {
    return this.detail;
  }
}

const sha256 = (key: KeyId) =>
  NodeCrypto.createHash("sha256")
    .update(Buffer.from(key.slice("ed25519:".length), "base64url"))
    .digest();

const pinned = (pin: Pin, key: KeyId) => {
  switch (pin._tag) {
    case "Key":
      return key === pin.id ? undefined : pin.id;
    case "Code": {
      const fingerprint = codeFingerprint(sha256(key));
      return fingerprint === pin.fingerprint ? undefined : `the code's ${pin.fingerprint}`;
    }
    case "Phrase":
    case "Proof":
      return undefined;
  }
};

type Unsecured = CantReach | WrongMachine | KeyExchangeRefused | HandshakeFailed | ConnectionLost;

/**
 * A WebSocket to `url` with TLS inside, whose kernel key matched `pin` before
 * this side wrote anything, calling `taken` once the address takes the
 * connection and `reached` once the WebSocket opens.
 * Closing the scope closes both, and interrupting it gives up at once.
 */
const secure = (
  url: string,
  context: SecureContext,
  pin: Pin,
  taken: () => void,
  reached: () => void,
) =>
  Effect.acquireRelease(
    Effect.callback<
      { readonly tls: TLSSocket; readonly kernel: KeyId; readonly ws: WebSocket },
      Unsecured
    >((resume) => {
      const ws = new WebSocket(url, CHANNEL_SUBPROTOCOL, {
        finishRequest: (request) => {
          request.once("socket", (socket) => socket.once("connect", taken));
          request.end();
        },
      });
      let tls: TLSSocket | undefined;
      let failed: "alert" | "here" | undefined;
      let settled = false;
      const settle = (effect: Effect.Effect<never, Unsecured>) => {
        if (settled) return;
        settled = true;
        tls?.destroy();
        ws.terminate();
        resume(effect);
      };
      const closedWith = (): Unsecured => {
        if (failed === "alert") return new KeyExchangeRefused();
        if (failed === "here") {
          return new HandshakeFailed({ url, pinned: pin._tag === "Key" || pin._tag === "Code" });
        }
        return tls === undefined ? new CantReach({ url }) : new ConnectionLost({ url });
      };
      ws.on("error", () => undefined);
      ws.once("close", () => settle(Effect.fail(closedWith())));
      ws.once("open", () => {
        reached();
        const channel = Tls.clientSocket(createWebSocketStream(ws), context);
        tls = channel;
        channel.on("error", (error: Error & { code?: string }) => {
          if (error.code?.startsWith("ERR_SSL") === true) {
            failed = error.code.includes("_ALERT_") ? "alert" : "here";
          }
          ws.terminate();
        });
        channel.on("close", () => ws.terminate());
        ws.on("close", () => channel.destroy());
        channel.once("secureConnect", () => {
          const kernel = Tls.peerKey(channel);
          if (kernel === undefined) {
            return settle(
              Effect.fail(
                new WrongMachine({ url, key: "not Ed25519", expected: "an Ed25519 key" }),
              ),
            );
          }
          const expected = pinned(pin, kernel);
          if (expected !== undefined) {
            return settle(Effect.fail(new WrongMachine({ url, key: kernel, expected })));
          }
          settled = true;
          resume(Effect.succeed({ tls: channel, kernel, ws }));
        });
      });
      return Effect.sync(() => {
        tls?.destroy();
        ws.terminate();
      });
    }),
    ({ tls, ws }) =>
      Effect.sync(() => {
        tls.destroy();
        ws.terminate();
      }),
    { interruptible: true },
  );

const decodeReply = Schema.decodeUnknownEffect(Schema.fromJsonString(Reply));

export type Accepted = Extract<Reply, { readonly _tag: "Accepted" }>;

/**
 * How long an address has to take the connection, since a machine that is off may say nothing at
 * all. One that takes it has `DEADLINE`, as the kernel behind a tunnel may still be starting.
 */
export const REACH_EACH = "3 seconds";
/** How long a machine has to take the connection, prove its key and answer the opening. */
const DEADLINE = "10 seconds";

/** What a machine answers while a short code is proved, its refusal said as the code's. */
const unrefused = (url: string, reply: Reply) =>
  reply._tag === "Refused"
    ? Effect.fail(
        new CodeRefused({
          url,
          detail:
            reply.reason === "malformed"
              ? "That machine runs an older Unblock that can't take a code. Update it, or use its pairing link."
              : reply.message,
        }),
      )
    : Effect.succeed(reply);

export type Opening = Open | RemoteDialer.ByCode;

/**
 * Opens a channel to the kernel at `url`, sends `open` and waits for its
 * answer, calling `waiting` with this side's phrase while a person decides.
 * When `open` is a function, it chooses the opening from the kernel's proven
 * key, and choosing none closes the channel with nothing written, as
 * `Declined`. Gives the kernel's proven key, the opening sent, its answer and
 * a client for its protocol, all for as long as the scope stays open. The
 * machine has `REACH_EACH` to take the connection and `DEADLINE` to answer; only
 * the wait for a person's decision after `Waiting` is longer.
 * With `claim`, nothing is written, and no answer comes, unless it says this is
 * the connection to use. With `answerLimit`, an answer line longer than that ends the connection,
 * and `cut` says so afterwards.
 */
export const connect = Effect.fnUntraced(function* (options: {
  readonly url: string;
  readonly key: KeyPair;
  readonly pin: Pin;
  readonly open: Opening | ((kernel: KeyId) => Opening | undefined);
  readonly claim?: () => boolean;
  readonly waiting?: (phrase: PairingPhrase) => Effect.Effect<void>;
  readonly answerLimit?: number | undefined;
}) {
  const { url } = options;
  const context = yield* Tls.secureContext(options.key);
  const lost = new ConnectionLost({ url });
  const nextReply = (tls: TLSSocket) =>
    readLine(tls, OPENING_LIMIT).pipe(
      Effect.flatMap(decodeReply),
      Effect.mapError(() => lost),
    );
  /**
   * Proves the code over this session and has the machine prove it first. This side's name goes
   * out only after that. One guess at the code is all a machine that doesn't know it gets.
   */
  const proving = Effect.fnUntraced(function* (
    tls: TLSSocket,
    kernel: KeyId,
    { code, name, kind }: RemoteDialer.ByCode,
  ) {
    const session = {
      client: options.key.id,
      server: kernel,
      exporter: Tls.session(tls),
    };
    const { state, start } = yield* CodeExchange.start(code);
    const send = (line: Open | CodeProof) => tls.write(`${JSON.stringify(line)}\n`);
    send({ _tag: "Code", start });
    const answer = yield* unrefused(url, yield* nextReply(tls));
    if (answer._tag !== "Challenge") return yield* lost;
    const finish = yield* CodeExchange.finish(code, state, answer.response, session);
    if (finish === undefined) {
      return yield* new CodeRefused({
        url,
        detail: "That code doesn't match. Check it on the other machine and type it again.",
      });
    }
    send({ _tag: "Proof", finish, name, kind });
    return yield* unrefused(url, yield* nextReply(tls));
  });
  let taken = false;
  let reached = false;
  const unreached = Effect.sleep(REACH_EACH).pipe(
    Effect.andThen(
      Effect.suspend(() => (taken ? Effect.never : Effect.fail(new CantReach({ url })))),
    ),
  );
  const { tls, kernel, opened, first } = yield* Effect.gen(function* () {
    const channel = yield* secure(
      url,
      context,
      options.pin,
      () => {
        taken = true;
      },
      () => {
        reached = true;
      },
    );
    if (options.claim?.() === false) return yield* Effect.never;
    const chosen = typeof options.open === "function" ? options.open(channel.kernel) : options.open;
    if (chosen === undefined) {
      channel.tls.destroy();
      channel.ws.terminate();
      return yield* new Declined({ url, kernel: channel.kernel });
    }
    if (chosen._tag === "ByCode") {
      return {
        ...channel,
        opened: chosen,
        first: yield* proving(channel.tls, channel.kernel, chosen),
      };
    }
    channel.tls.write(`${JSON.stringify(chosen)}\n`);
    return { ...channel, opened: chosen, first: yield* nextReply(channel.tls) };
  }).pipe(
    Effect.raceFirst(unreached),
    Effect.timeoutOrElse({
      duration: DEADLINE,
      orElse: () => Effect.fail(reached ? new NoAnswer({ url }) : new CantReach({ url })),
    }),
  );
  const phrase = phraseOf(Tls.binding(tls));
  let reply = first;
  while (reply._tag === "Waiting") {
    yield* options.waiting?.(phrase) ?? Effect.void;
    reply = yield* nextReply(tls);
  }
  if (reply._tag === "Refused") {
    return yield* new RemoteRefused({ reason: reply.reason, detail: reply.message });
  }
  if (reply._tag === "Left") return yield* new RemoteLeft({ url });
  if (reply._tag === "Challenge") return yield* lost;
  const accepted = reply;
  let over = false;
  const limit = options.answerLimit;
  const stream =
    limit === undefined
      ? tls
      : capLines(tls, limit, () => {
          over = true;
        });
  const socket = yield* NodeSocket.fromDuplex(Effect.succeed(stream), { disableReconnects: true });
  const client = yield* Layer.build(
    Layer.fresh(KernelClient.layerSocket).pipe(Layer.provide(Layer.succeed(Socket.Socket, socket))),
  );
  return {
    kernel: Schema.decodeSync(MachineId)(kernel),
    opened,
    accepted,
    client,
    cut: () => over,
    ended: () => stream.destroyed || !stream.writable || stream.readableEnded,
  };
});

/** How long an address has to prove its key before the next one is tried beside it. */
export const HEAD_START = "250 millis";

/** What `firstOf` gives each attempt, for `connect`. */
export interface Turn {
  /** Whether this attempt is the one that may write its opening: only the first to ask is. */
  readonly claim: () => boolean;
}

/**
 * Tries `urls` in order, starting the next when one fails in a way `moveOn`
 * accepts or takes longer than `HEAD_START`. The first to prove its key claims
 * the turn, and it alone writes an opening, so a code or a call goes to one
 * address however many were dialed. Gives the first success with the failures
 * passed on the way, or every failure. Only the attempt that succeeded stays open.
 */
export const firstOf = <A, E, R>(
  urls: ReadonlyArray<string>,
  attempt: (url: string, turn: Turn) => Effect.Effect<A, E, R>,
  moveOn: (error: E) => boolean,
) =>
  Effect.gen(function* () {
    const outer = yield* Effect.scope;
    const ended = yield* Queue.unbounded<{
      readonly index: number;
      readonly scope: Scope.Closeable;
      readonly exit: Exit.Exit<A, E>;
    }>();
    const open = new Set<Scope.Closeable>();
    const failures: Array<{ readonly url: string; readonly error: E } | undefined> = urls.map(
      () => undefined,
    );
    const passed = () => failures.filter((failure) => failure !== undefined);
    let claimed: number | undefined;
    let started = 0;

    const start = Effect.gen(function* () {
      const index = started++;
      const scope = yield* Scope.fork(outer);
      open.add(scope);
      yield* attempt(urls[index]!, {
        claim: () => {
          claimed ??= index;
          return claimed === index;
        },
      }).pipe(
        Scope.provide(scope),
        Effect.exit,
        Effect.flatMap((exit) => Queue.offer(ended, { index, scope, exit })),
        Effect.forkIn(scope),
      );
    });
    const close = (scope: Scope.Closeable) =>
      Effect.andThen(
        Effect.sync(() => open.delete(scope)),
        Scope.close(scope, Exit.void),
      );

    while (open.size > 0 || started < urls.length) {
      if (open.size === 0) yield* start;
      const next =
        claimed === undefined && started < urls.length
          ? yield* Queue.take(ended).pipe(Effect.timeoutOption(HEAD_START))
          : Option.some(yield* Queue.take(ended));
      if (Option.isNone(next)) {
        if (claimed === undefined) yield* start;
        continue;
      }
      const { index, scope, exit } = next.value;
      const url = urls[index]!;
      if (Exit.isSuccess(exit)) {
        open.delete(scope);
        yield* Effect.forEach([...open], close, { discard: true });
        return { _tag: "Reached" as const, url, value: exit.value, passed: passed() };
      }
      const failure = Exit.findErrorOption(exit);
      if (
        Option.isNone(failure) ||
        claimed === index ||
        (claimed === undefined && !moveOn(failure.value))
      ) {
        yield* Effect.forEach([...open], close, { discard: true });
        return yield* Effect.failCause(exit.cause);
      }
      failures[index] = { url, error: failure.value };
      yield* close(scope);
    }
    return { _tag: "Unreached" as const, passed: passed() };
  });
